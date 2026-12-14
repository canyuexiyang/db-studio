/**
 * 运行 SQL 脚本（库/表级别导入脚本 —— mysqldump / Navicat「运行 SQL 文件」同款）
 *
 * 用户场景：删掉库下所有表后，导入一份包含「建表 + 数据」的完整 .sql 脚本。
 *
 * 流程（与导入向导同族，执行跑在 utilityProcess，取消 = kill 真取消）：
 *  1. 选文件 + 选项（编码 / 遇错策略）→ scriptStart
 *  2. worker 先【扫描】（不执行）：语句数、DDL/DML 分布、DROP DATABASE 检出
 *  3. 摘要确认页：普通连接二次确认；生产连接 / 检出 DROP DATABASE 走第三层
 *     （confirmDanger 输库名）—— 「写操作先展示」红线在脚本场景的落地形态
 *  4. scriptConfirm 放行 → 流式逐条执行 → 进度 → 结果报告
 *
 * 边界：
 *  - 只读连接在入口就拒绝（主进程还会再兜一次）
 *  - 中途取消 / 失败时已执行语句不回滚（D3 语义，UI 明确提示）
 *  - 关闭弹窗即取消未完成任务（scanning/confirm 阶段 worker 在等确认，必须清掉）
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Backend } from '../backend';
import type { ScriptScanStats, ScriptErrorDetail } from '@dbstudio/shared-ipc';
import { IconAlert, IconCheck, IconX } from '../ui/icons';
import { useEscapeClose } from '../ui/useEscapeClose';
import type { TransferTasks } from './transferTasks';
import type { DangerConfirmRequest } from '../danger/DangerConfirmModal';

export interface SqlScriptModalProps {
  backend: Backend;
  connId: string;
  /** 脚本执行的默认库上下文（树节点所在库） */
  database: string;
  /** 生产环境（红色标签）→ 摘要确认升第三层（输库名） */
  isProduction: boolean;
  onClose: () => void;
  onToast: (msg: string) => void;
  /** 完成（或中止）后刷新 schema —— 树要跟上脚本建出来的新表 */
  onFinished: () => void;
  tasks?: TransferTasks;
  confirmDanger: (req: DangerConfirmRequest) => Promise<boolean>;
}

interface ScriptMsg {
  type: 'scan' | 'progress' | 'done' | 'error' | 'cancelled';
  jobId: string;
  stats?: ScriptScanStats;
  executed?: number;
  total?: number;
  /**
   * v0.6.0-hotfix：MySQL 实际写入行数。
   * 🔴 与 executed 背离 = 有数据没进去，必须显式告警而不是显示「全部成功」。
   *   （2026-10-13 数据丢失缺陷：executed=50004 / affectedRows=2002）
   */
  affectedRows?: number;
  elapsedMs?: number;
  currentSql?: string | null;
  failed?: number;
  errors?: ScriptErrorDetail[];
  aborted?: boolean;
  lastError?: string | null;
  message?: string;
}

type Stage = 'pick' | 'scanning' | 'confirm' | 'running' | 'done' | 'error';

function fmtBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}

export function SqlScriptModal({
  backend,
  connId,
  database,
  isProduction,
  onClose,
  onToast,
  onFinished,
  tasks,
  confirmDanger,
}: SqlScriptModalProps) {
  const [stage, setStage] = useState<Stage>('pick');
  const [filePath, setFilePath] = useState<string | null>(null);
  const [encoding, setEncoding] = useState<'utf8' | 'gbk'>('utf8');
  const [onError, setOnError] = useState<'stop' | 'continue'>('stop');
  const [stats, setStats] = useState<ScriptScanStats | null>(null);
  const [progress, setProgress] = useState({ executed: 0, total: 0, elapsedMs: 0 });
  /**
   * 执行结果。
   *
   * 🔴 affectedRows：MySQL 亲口报告的写入行数。executed 只是「我们发出了多少条」，
   *    二者可以严重背离（2026-10-13 数据丢失：50004 条 vs 2002 行）——
   *    所以必须留着做一致性核对，否则 UI 会显示「全部成功」而库里少 96% 数据。
   */
  const [result, setResult] = useState<{ executed: number; failed: number; affectedRows?: number; elapsedMs: number; errors: ScriptErrorDetail[]; aborted: boolean; lastError: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const jobIdRef = useRef<string | null>(null);
  const closedRef = useRef(false);
  /** done 时是否已经触发过 onFinished（刷新只做一次） */
  const finishedRef = useRef(false);

  // 订阅脚本事件（scan/progress/done/error）
  const receiveEvent = useCallback((msg: ScriptMsg) => {
      if (!jobIdRef.current || msg.jobId !== jobIdRef.current) return;
      if (msg.type === 'scan') {
        setStats(msg.stats ?? null);
        setStage('confirm');
      } else if (msg.type === 'progress') {
        setProgress({ executed: msg.executed ?? 0, total: msg.total ?? 0, elapsedMs: msg.elapsedMs ?? 0 });
      } else if (msg.type === 'done') {
        setResult({
          executed: msg.executed ?? 0,
          failed: msg.failed ?? 0,
          // 🔴 必须带下来：done 阶段的一致性核对靠它（executed ≠ affectedRows = 有数据没进去）
          affectedRows: msg.affectedRows,
          elapsedMs: msg.elapsedMs ?? 0,
          errors: msg.errors ?? [],
          aborted: !!msg.aborted,
          lastError: msg.lastError ?? null,
        });
        setStage('done');
        /**
         * 🔴 v0.6.0 缺陷修复：原来刷新只在【关弹窗】时触发（见 requestClose），
         *   用户跑完脚本只能盯着"已完成"面板，左侧树纹丝不动 ——
         *   这正是"脚本跑完刷新看不到新表"的直接体感。
         *   改为 done 到达即刷新；finishedRef 保证与关弹窗那次的去重。
         *
         * 判据从 `executed > 0` 放宽到 `executed + failed > 0`：
         * 全条失败时库结构**也可能**已被改动（如 DROP 成功、后续 INSERT 全失败），
         * 那种情况恰恰最需要刷新让用户看到真实状态。
         */
        if (!tasks && !finishedRef.current && (msg.executed ?? 0) + (msg.failed ?? 0) > 0) {
          finishedRef.current = true;
          onFinished();
        }
      } else if (msg.type === 'error') {
        setError(msg.message ?? '脚本执行失败');
        setStage('error');
      } else if (msg.type === 'cancelled') {
        setError('已取消');
        setStage('error');
      }
  }, [tasks, onFinished]);
  useEffect(() => backend.onTransferEvent('script', (payload) => receiveEvent(payload as ScriptMsg)), [backend, receiveEvent]);

  /** 关闭：未完结的任务必须清掉 worker（scanning/confirm 阶段它还在等确认） */
  const requestClose = useCallback(() => {
    closedRef.current = true;
    const jobId = jobIdRef.current;
    if (jobId && (stage === 'scanning' || stage === 'confirm' || stage === 'running')) {
      void backend.scriptCancel(jobId);
    }
    //兜底：done 事件已触发过刷新时 finishedRef 为 true，这里不会重复触发
    if (!tasks && (stage === 'done' || stage === 'error') && !finishedRef.current && result
      && result.executed + result.failed > 0) {
      finishedRef.current = true;
      onFinished();
    }
    onClose();
  }, [backend, stage, result, onFinished, onClose, tasks]);

  // ---------- 选文件并开始扫描 ----------
  const pickAndStart = useCallback(async () => {
    let path: string | null = null;
    try {
      path = await backend.scriptPickPath();
    } catch (e) {
      onToast(`选择文件失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!path) return; // 用户取消
    setFilePath(path);
    setStage('scanning');
    try {
      const r = await backend.scriptStart({ connId, filePath: path, database, encoding, onError });
      if (closedRef.current) {
        await backend.scriptCancel(r.jobId);
        return;
      }
      jobIdRef.current = r.jobId;
      const early = tasks?.register({
        jobId: r.jobId, kind: 'script', title: path.split('/').at(-1) ?? database,
        onTerminal: (event) => {
          if ((event.executed ?? 0) + (event.failed ?? 0) > 0) onFinished();
        },
      });
      if (early) receiveEvent(early as ScriptMsg);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStage('error');
    }
  }, [backend, connId, database, encoding, onError, onToast, tasks, onFinished, receiveEvent]);

  // ---------- 摘要确认 → 放行执行 ----------
  const confirmExecute = useCallback(async () => {
    if (!stats || !jobIdRef.current) return;
    const needThird = isProduction || stats.hasDropDatabase;
    if (needThird) {
      const ok = await confirmDanger({
        title: stats.hasDropDatabase ? '脚本包含 DROP DATABASE' : '生产环境执行脚本',
        statements: [
          `-- 目标库：${database}`,
          `-- 语句总数：${stats.statements.toLocaleString()}（DDL ${stats.ddl} · DML ${stats.dml} · 其他 ${stats.session + stats.other}）`,
          '-- 执行的是所选脚本文件的原文语句（详见文件内容）',
        ],
        reason: stats.hasDropDatabase
          ? '脚本中检出 DROP DATABASE/SCHEMA：将删除整个数据库，无法自动恢复'
          : '脚本将对生产库执行建表/写入等写操作',
        requireText: database,
      });
      if (!ok) {
        onToast('已取消执行');
        return;
      }
    }
    setProgress({ executed: 0, total: stats.statements, elapsedMs: 0 });
    setStage('running');
    const jobId = jobIdRef.current;
    try {
      if (!await backend.scriptConfirm(jobId)) throw new Error('脚本任务未能开始执行');
      tasks?.running(jobId);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      tasks?.fail(jobId, message);
      setError(message);
      setStage('error');
    }
  }, [backend, stats, isProduction, confirmDanger, database, onToast, tasks]);

  /** 完成/中止后的收尾：刷新 schema（只触发一次） */
  const finishAndClose = useCallback(() => {
    if (!tasks && !finishedRef.current) {
      finishedRef.current = true;
      onFinished();
    }
    onClose();
  }, [onFinished, onClose, tasks]);

  // Esc 关闭退路：与遮罩点击 /「取消」按钮共用 requestClose（含清 worker + 刷新 schema 守卫）；
  // running 阶段遮罩都不关，Esc 同样不绕过。
  useEscapeClose(requestClose, stage !== 'running');

  // ---------- 渲染 ----------

  return (
    <div className="modal-mask" onClick={stage === 'running' ? undefined : requestClose}>
      <div className="modal script-modal" onClick={(e) => e.stopPropagation()} data-testid="script-modal">
        <header>
          运行 SQL 脚本 — {database}
        </header>

        <div className="body">
          {stage === 'pick' ? (
            <div className="script-pick">
              <p className="export-hint">
                将所选 <b>.sql</b> 脚本逐条执行到库 <b>{database}</b>（mysqldump / 建表 + 数据脚本同款链路）。
                执行前会先扫描出语句摘要供确认。<b className="bad">已执行的语句不会因中途取消而回滚。</b>
              </p>
              <div className="script-options">
                <label className="script-opt">
                  <span>文件编码</span>
                  <select value={encoding} onChange={(e) => setEncoding(e.target.value as 'utf8' | 'gbk')}>
                    <option value="utf8">UTF-8</option>
                    <option value="gbk">GBK（国内旧导出常见）</option>
                  </select>
                </label>
                <label className="script-opt">
                  <span>遇到错误</span>
                  <select value={onError} onChange={(e) => setOnError(e.target.value as 'stop' | 'continue')}>
                    <option value="stop">停止执行</option>
                    <option value="continue">继续执行剩余语句</option>
                  </select>
                </label>
              </div>
              <button className="primary" onClick={() => void pickAndStart()} data-testid="script-pick-file">
                选择脚本文件…
              </button>
            </div>
          ) : null}

          {stage === 'scanning' ? (
            <div className="script-scanning">
              <p className="export-hint">
                正在扫描 {filePath?.split('/').pop()} …（大文件扫描需要几秒）
              </p>
            </div>
          ) : null}

          {stage === 'confirm' && stats ? (
            <div className="script-confirm" data-testid="script-confirm">
              <p className="export-hint">
                <span title={filePath ?? ''}>{filePath?.split('/').pop()}</span> · {fmtBytes(stats.fileBytes)}
              </p>
              <table className="script-stats" data-testid="script-stats">
                <tbody>
                  <tr>
                    <th>语句总数</th>
                    <td>{stats.statements.toLocaleString()}</td>
                    <th>建表/结构（DDL）</th>
                    <td>{stats.ddl.toLocaleString()}</td>
                  </tr>
                  <tr>
                    <th>写入/修改（DML）</th>
                    <td>{stats.dml.toLocaleString()}</td>
                    <th>会话/其他</th>
                    <td>{(stats.session + stats.other).toLocaleString()}</td>
                  </tr>
                </tbody>
              </table>
              {stats.hasDelimiter ? (
                <div className="ce-note">脚本含 DELIMITER 指令（存储过程/触发器），将按 mysql 客户端语义处理。</div>
              ) : null}
              {stats.hasDropDatabase ? (
                <div className="ce-note warn">
                  <IconAlert /> 检出 DROP DATABASE/SCHEMA 语句 —— 确认后将要求输入库名。
                </div>
              ) : null}
              <p className="export-hint">
                目标库 <b>{database}</b>。脚本按文件原文逐条执行，
                <b className="bad">不回滚、不撤消</b>；请确认这是预期要导入的脚本。
              </p>
            </div>
          ) : null}

          {stage === 'running' ? (
            <div className="export-progress" data-testid="script-progress">
              <div className="export-stat">
                已执行 {progress.executed.toLocaleString()} 条
                {progress.total > 0 ? ` / 共 ${progress.total.toLocaleString()} 条` : ''} ·{' '}
                {(progress.elapsedMs / 1000).toFixed(1)}s
              </div>
              <div className="export-bar">
                <div
                  className="export-bar-fill"
                  style={
                    progress.total > 0
                      ? { width: `${Math.min(100, (progress.executed / progress.total) * 100)}%` }
                      : undefined
                  }
                />
              </div>
            </div>
          ) : null}

          {stage === 'done' && result ? (
            <div className="export-done" data-testid="script-done">
              {result.executed > 0 ? (
                <p>
                  <IconCheck /> 已执行 {result.executed.toLocaleString()} 条（{(result.elapsedMs / 1000).toFixed(1)}s）
                </p>
              ) : null}
              {result.aborted ? (
                <p className="bad"><IconAlert /> 中途失败已停止（{result.lastError ?? '未知错误'}）</p>
              ) : null}
              {/*
                🔴 数据完整性核对（2026-10-13 缺陷的直接对策）。
                「已执行 N 条」是**我们认为发出了多少条**，不是数据库写进去多少行。
                两者背离就说明有语句被静默丢弃或整体回滚 —— 那时若还显示
                「已执行成功」，用户只会去怀疑自己的脚本，而不会怀疑工具。

                口径：只在「全部成功 + 有 affectedRows + 明显少」时报警。
                DDL 的 affectedRows 是 0，所以只在 affectedRows > 0 时才可能触发；
                UPDATE 改0 行也会让这个数偏小，故设一个宽松阈值（少 50% 以上且差 ≥50），
                避免正常场景误报 —— 误报的告警等于没有告警。
              */}
              {(() => {
                const ar = result.affectedRows;
                const missing = result.executed - (ar ?? result.executed);
                const suspicious =
                  typeof ar === 'number' &&
                  ar > 0 &&
                  result.failed === 0 &&
                  !result.aborted &&
                  missing >= 50 &&
                  missing > result.executed * 0.5;
                return suspicious ? (
                  <p className="bad" data-testid="script-row-mismatch">
                    <IconAlert /> 数据可能未完整写入：报告执行 {result.executed.toLocaleString()} 条，
                    但数据库只确认写入 {ar.toLocaleString()} 行（差 {missing.toLocaleString()}）。
                    请核对表内行数；这通常是脚本内的 SQL 本身有问题，而非执行中断。
                  </p>
                ) : null;
              })()}
              {result.failed > 0 ? (
                <div>
                  <p className="bad"><IconAlert /> {result.failed} 条执行失败：</p>
                  <ul className="script-errors">
                    {result.errors.slice(0, 20).map((x, i) => (
                      <li key={i} className="bad" title={x.sql}>
                        第 {x.no} 条：{x.message}
                      </li>
                    ))}
                  </ul>
                  {result.errors.length > 20 ? <p className="script-more">其余 {result.errors.length - 20} 条错误已省略</p> : null}
                </div>
              ) : null}
              {result.executed === 0 && result.failed === 0 ? (
                <p className="export-hint">脚本中没有可执行的语句。</p>
              ) : null}
            </div>
          ) : null}

          {stage === 'error' ? (
            <div className="export-error" data-testid="script-error">
              <p><IconX /> {error}</p>
            </div>
          ) : null}
        </div>

        <footer>
          {stage === 'pick' || stage === 'scanning' ? <button onClick={requestClose}>取消</button> : null}
          {stage === 'confirm' ? (
            <>
              <button onClick={requestClose}>取消</button>
              <button className="primary" disabled={!stats || stats.statements === 0} onClick={() => void confirmExecute()} data-testid="script-confirm-run">
                确认执行（{stats?.statements.toLocaleString() ?? 0} 条）
              </button>
            </>
          ) : null}
          {stage === 'running' ? (
            <>
              {tasks ? <button type="button" onClick={onClose}>转到后台</button> : null}
              <button onClick={() => {
                const id = jobIdRef.current;
                if (id) void (tasks ? tasks.cancel(id) : backend.scriptCancel(id));
              }} data-testid="script-cancel">取消执行</button>
            </>
          ) : null}
          {stage === 'done' || stage === 'error' ? (
            <button className="primary" onClick={finishAndClose} data-testid="script-finish">
              完成
            </button>
          ) : null}
        </footer>
      </div>
    </div>
  );
}
