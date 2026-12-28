/**
 * 导出弹窗（PRD §6.6.2-A：五格式导出 + E2 细化选项 + E4 整库备份）
 *
 * 流程：选范围/格式 →（高级选项）→ 主进程弹保存框 → exportStart（utilityProcess）
 *      → 订阅 event:export 进度 → done/error/cancelled 收口
 *
 * 数据源三形态（互斥，优先级从高到低）：
 *  - props.sql     —— B7 查询结果导出：编辑器已确认执行的自定义 SQL。危险确认由
 *                     App 的 onRunSql 体系负责，这里原样传给 worker，不重复守卫。
 *  - scope=database —— E4 整库备份（仅 sql/markdown，逐表 DDL + 数据 / 分节表格）。
 *  - 整表/筛选      —— 有筛选时重建 WHERE（所见即所导）。
 *
 * T40 范围口径（行从哪来，见 transfer/exportScope.ts）：
 *  - 选区 / 当前已加载 = **快照**（网格已有的行，不再查库）；
 *  - 全部匹配 / 整库   = **重查**（服务端再跑一次 SQL，NOW()/RAND() 与期间的数据
 *    变化都会进文件）。两种结果的差异必须写在选项说明里 —— 这是本弹窗的核心约束：
 *    用户点「导出」之前就该知道自己拿到的是快照还是重查结果。
 *  - 宿主没提供快照行（未选中 / 表未在网格打开 / 未上报可见列）时对应选项禁用，
 *    并给出中文原因，绝不偷偷降级成「重查」再声称是「当前结果」。
 *
 * options 的生效矩阵（worker 同口径）：
 *  - csv      ：delimiter / encoding / nullText / includeHeader 全部生效
 *  - markdown ：encoding / nullText / includeHeader 生效（分隔符固定为管道，不提供）
 *  - xlsx/json/sql：忽略 options（列名行是 Excel 结构必需 / JSON 自带键 / SQL 无表头概念）
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { Backend } from '../backend';
import { csvDelimiterError, type ExportResult } from '@dbstudio/core-export';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { toOpenTableFilter, type FilterModel } from '@dbstudio/core-filter';
import {
  describeColumnScope,
  describeScopeOptions,
  resolveRequery,
  tableInsertColumns,
  type ExportScopeId,
  type ScopeFacts,
} from './exportScope';
import type { GridSnapshotSource } from '../grid/exportSnapshot';
import { startTransferTask, xlsxCorrectionText, type TransferTasks } from './transferTasks';
import { IconCheck, IconGear, IconX } from '../ui/icons';
import { useEscapeClose } from '../ui/useEscapeClose';


export type ExportFormat = 'xlsx' | 'csv' | 'json' | 'sql' | 'markdown';

const FORMAT_LABELS: Record<ExportFormat, string> = {
  xlsx: 'Excel (.xlsx)',
  csv: 'CSV (.csv)',
  json: 'JSON (.json)',
  sql: 'SQL (.sql)',
  markdown: 'Markdown (.md)',
};

/** E2 分隔符预设（自定义直接在输入框里改） */
const DELIMITER_PRESETS: { label: string; value: string }[] = [
  { label: '逗号 ,', value: ',' },
  { label: '分号 ;', value: ';' },
  { label: 'Tab', value: '\t' },
  { label: '竖线 |', value: '|' },
];

interface ExportMsg extends Partial<ExportResult> {
  type: 'progress' | 'done' | 'error' | 'cancelled';
  jobId: string;
  message?: string;
  /** E4 整库进度扩展：当前表与表序号（单表导出不下发） */
  table?: string;
  tableIndex?: number;
  tableCount?: number;
}

export interface ExportModalProps {
  backend: Backend;
  connId: string;
  database: string;
  /**
   * 目标表元数据。B7 自定义 SQL 导出时可为 null（查询结果没有表上下文）——
   * 所有 table.* 访问都在非 hasSql 分支或已做兜底。
   */
  table: TableMeta | null;
  /** 当前筛选（导出所见即所导） */
  filter: FilterModel | null;
  /**
   * B7 查询结果导出：编辑器已确认执行的自定义 SQL（非空时导出该结果集，
   * 隐藏整库范围与筛选重建）。危险确认由 App 的 onRunSql 体系负责。
   */
  sql?: string | null;
  /** 自定义 SQL 的列定义（给 csv/xlsx 表头与 markdown 列名；缺省由 worker 从 fields 事件兜底） */
  columns?: { name: string; dataType: string }[] | null;
  /**
   * P0-1/T40：网格快照源（选区行 / 已加载行 / 可见列）。
   *
   * 不传 / null = 当前视图没有网格上下文（例如树右键导出未打开的表）→
   * 「选区」「当前已加载」禁用并说明原因，绝不偷偷降级成「重查」。
   * 🔴 传的是**取数能力**而不是行数组：行数即刻可读，行要等用户真的选了这个
   *    范围才物化 —— 否则打开导出弹窗就要解 5 万行（一卡一卡的白屏）。
   */
  snapshot?: GridSnapshotSource | null;
  locallyFiltered?: boolean;
  postgres?: boolean;
  limited?: boolean;
  snapshotQueryId?: string | null;
  tasks?: TransferTasks;
  onClose: () => void;
  onToast: (msg: string) => void;
}

export function ExportDone({ result }: { result: Partial<ExportResult> }) {
  const { rowsWritten = 0, elapsedMs = 0, bytes = 0, xlsxCorrections } = result;
  const size = bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes > 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
  return (
    <div className="export-done" data-testid="export-done">
      <p><IconCheck /> 导出完成</p>
      <p>共 {rowsWritten.toLocaleString()} 行 · {(elapsedMs / 1000).toFixed(1)}s · {size}</p>
      {xlsxCorrections ? <p>{xlsxCorrectionText(xlsxCorrections)}</p> : null}
    </div>
  );
}

export function ExportModal({
  backend,
  connId,
  database,
  table,
  filter,
  sql,
  columns,
  snapshot,
  locallyFiltered = false,
  postgres = false,
  limited = false,
  snapshotQueryId,
  tasks,
  onClose,
  onToast,
}: ExportModalProps) {
  const hasSql = Boolean(sql?.trim());
  const dbOnly = !table && !hasSql;
  const queryDatabaseMissing = hasSql && !database;
  const [format, setFormat] = useState<ExportFormat>(postgres ? 'csv' : dbOnly ? 'sql' : 'xlsx');
  // 默认「全部匹配」= 改造前的「当前表」口径（重查），老用户的操作路径不变。
  const [scope, setScope] = useState<ExportScopeId>(() => {
    if (postgres) return snapshot && !snapshot.loadedRowCount && snapshot.selectedRowCount ? 'selection' : 'loaded';
    if (dbOnly) return 'database';
    if (locallyFiltered) return 'loaded';
    if (queryDatabaseMissing) return snapshot && !snapshot.loadedRowCount && snapshot.selectedRowCount ? 'selection' : 'loaded';
    return 'matched';
  });
  const [onlyVisibleColumns, setOnlyVisibleColumns] = useState(locallyFiltered);
  const [advOpen, setAdvOpen] = useState(false);
  const [delimiter, setDelimiter] = useState<string>(',');
  const issueId = useId();
  const [encoding, setEncoding] = useState<'utf8' | 'utf8-bom'>('utf8');
  const [nullText, setNullText] = useState<string>('\\N');
  const [includeHeader, setIncludeHeader] = useState<boolean>(true);
  const [phase, setPhase] = useState<'pick' | 'running' | 'done' | 'error'>('pick');
  const [progress, setProgress] = useState<ExportMsg | null>(null);
  const [error, setError] = useState<string | null>(null);
  const jobIdRef = useRef<string | null>(null);
  const [jobReady, setJobReady] = useState(false);
  const startingRef = useRef(false);

  const dbScope = scope === 'database';
  const isTextFormat = format === 'csv' || format === 'markdown';

  // 生效的 WHERE：只有「当前表 tab + 有筛选」才重建（树右键导出未打开的表没有筛选上下文）
  const exportFilter = !postgres && table && filter ? toOpenTableFilter(filter) : null;
  // 树上可拿到完整目录，而网格与重查都基于 SELECT *，二者先统一原始列下标。
  const mysqlColumns = phase === 'pick' && !dbScope && !hasSql && !postgres && table?.kind === 'table'
    ? table.columns.filter(c => !c.mysqlInvisible) : undefined;
  const resultColumns = hasSql ? columns ?? [] : mysqlColumns ?? table?.columns ?? [];

  // T40：范围选项的可用性完全由宿主能力决定 —— 缺什么就禁用并说清原因
  const visibleColumns = snapshot?.visibleColumns ?? null;
  const facts: ScopeFacts = {
    hasSql,
    queryDatabaseMissing,
    locallyFiltered,
    hasTable: Boolean(table),
    // 0.7.3（P1-24）：库级入口 = 有库、没表、没 SQL ——「整库」才该可用
    hasDatabase: dbOnly,
    filterActive: Boolean(exportFilter),
    selectionRowCount: snapshot ? snapshot.selectedRowCount : null,
    loadedRowCount: snapshot ? snapshot.loadedRowCount : null,
    visibleColumnCount: visibleColumns ? visibleColumns.length : null,
    columnCount: resultColumns.length,
  };
  const scopeOptions = describeScopeOptions(facts).map((option) =>
    postgres && (option.id === 'database' || option.id === 'matched')
      ? { ...option, enabled: false, disabledReason: 'PostgreSQL 仅导出已加载的 CSV 快照' }
      : option);
  const selectedScope = scopeOptions.find((opt) => opt.id === scope);
  const columnScope = describeColumnScope(facts, scope);
  // 开关不可用时，之前残留的勾选不作数（切到整库 / 自定义 SQL 时不能假装在裁列）
  const onlyVisible = onlyVisibleColumns && columnScope.enabled;
  const snapshotScope = scope === 'selection' || scope === 'loaded' ? scope : null;
  const projection = format === 'sql' && mysqlColumns
    ? tableInsertColumns(mysqlColumns, snapshot, onlyVisible, !!snapshotScope) : undefined;
  const issue = format === 'csv' ? csvDelimiterError(delimiter) : projection?.error;
  const visibleCount = projection?.visible ?? columnScope.visible;
  const columnCount = projection?.total ?? columnScope.total;

  // 订阅进度推送（挂载一次）
  const receiveEvent = useCallback((msg: ExportMsg) => {
      if (!jobIdRef.current || msg.jobId !== jobIdRef.current) return;
      if (msg.type === 'progress' || msg.type === 'done') {
        setProgress(current => current?.type === 'done' ? current : msg);
        if (msg.type === 'done') setPhase('done');
      } else if (msg.type === 'error' || msg.type === 'cancelled') {
        setError(msg.type === 'cancelled' ? '已取消' : msg.message ?? '导出失败');
        setPhase('error');
      }
  }, []);
  useEffect(() => backend.onTransferEvent('export', (payload) => receiveEvent(payload as ExportMsg)), [backend, receiveEvent]);

  /** E4：整库只允许 sql/markdown，其余格式禁用；从整库切回单表时恢复 */
  function pickScope(s: ExportScopeId) {
    setScope(s);
    if (s === 'database' && format !== 'sql' && format !== 'markdown') setFormat('sql');
  }

  async function start() {
    if (startingRef.current || issue) return;
    startingRef.current = true;
    let jobId: string | null = null;
    try {
      if (postgres && (!snapshotScope || format !== 'csv' || !snapshotQueryId)) throw new Error('PostgreSQL 仅导出已加载的 CSV 快照');
      if (snapshotScope && !snapshot) throw new Error('当前视图没有快照');
      const rowCount = snapshotScope === 'selection' ? snapshot?.selectedRowCount : snapshot?.loadedRowCount;
      const indexes = projection?.indexes ?? (snapshot && snapshotScope
        ? onlyVisible ? snapshot.visibleColumnIndexes : snapshot.columns.map((_, index) => index)
        : []);
      if (snapshotScope && (!rowCount || !indexes.length)) throw new Error('快照缺少可导出的行或列');
      const resolved = scope === 'matched' || scope === 'database' ? resolveRequery({
        scope,
        database,
        tableName: table?.name ?? null,
        filter: exportFilter,
        querySql: hasSql ? sql : null,
        columns: resultColumns,
        visibleColumns,
        onlyVisibleColumns: onlyVisible,
      }, projection) : null;

      // 2. 主进程弹保存框（demo 模式返回 null → 直接提示）。
      //    整库用库名做默认文件名；自定义 SQL 结果集用「查询结果」。
      const targetName = hasSql ? '查询结果' : dbScope ? database : table?.name ?? '导出';
      const path = await backend.exportPickPath(targetName, format);
      if (!path) {
        onToast('未选择保存位置，已取消导出');
        return;
      }

      setPhase('running');
      setProgress(null);
      setError(null);

      const started = await startTransferTask(tasks, { kind: 'export', title: targetName }, () => backend.exportStart({
        connId,
        format,
        outputPath: path,
        database,
        table: dbScope ? '*' : table?.name ?? '查询结果',
        sql: resolved?.sql ?? null,
        params: resolved?.params,
        verifyTableColumns: scope === 'matched' && !hasSql,
        columns: snapshotScope && snapshot
          ? indexes.map((index) => {
            const column = snapshot.columns[index];
            return { name: column.name, dataType: column.dataType ?? '' };
          })
          : hasSql
            ? columns ?? null
            : resolved?.columns.map((c) => ({ name: c.name, dataType: c.dataType ?? '' })),
        snapshotRowCount: snapshotScope ? rowCount : undefined,
        ...(postgres && snapshotQueryId ? { snapshotQueryId, snapshotSchema: table?.postgres?.schema, snapshotColumnIndices: [...indexes] } : {}),
        scope: snapshotScope ? 'snapshot' : dbScope ? 'database' : 'table',
        options: { delimiter, encoding, nullText: postgres ? '\\N' : nullText, includeHeader },
      }));
      jobId = jobIdRef.current = started.jobId;
      setJobReady(true);
      if (started.early) receiveEvent(started.early as ExportMsg);
      if (snapshotScope && snapshot && rowCount) {
        for (let offset = 0; offset < rowCount;) {
          const batch = snapshot.readBatch(snapshotScope, offset, indexes);
          if (!batch.length) throw new Error('快照行数与导出计划不匹配');
          await backend.exportSnapshotWrite({ jobId, offset, rows: batch });
          offset += batch.length;
        }
      }
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      if (jobId && (tasks?.stopping(jobId) || error === '传输任务已取消')) return;
      if (jobId) {
        tasks?.fail(jobId, error);
        void backend.exportCancel(jobId).catch(() => undefined);
      }
      setError(error);
      setPhase('error');
    } finally {
      startingRef.current = false;
    }
  }

  async function cancel() {
    if (!jobIdRef.current) return;
    if (tasks) await tasks.cancel(jobIdRef.current);
    else await backend.exportCancel(jobIdRef.current);
  }

  // Esc 关闭退路：与遮罩点击 /「取消」按钮共用 onClose；running 阶段遮罩都不关，Esc 同样不绕过。
  useEscapeClose(onClose, phase !== 'running', ':has(> .export-modal)');

  // 标题里的导出对象（B7：自定义 SQL 时隐藏表名语义）
  const targetLabel = hasSql ? `查询结果（${database || '未指定库'}）` : dbScope ? `${database}（整库）` : `${database}.${table?.name ?? ''}`;

  // 范围一句话总结：把「快照 / 重查」再落到当前选择上（选项说明之外的第二道明示）
  const scopeSummary = dbScope
    ? 'SQL 备份含隐藏列，Markdown 仅含可见列。'
    : selectedScope?.disabledReason ?? selectedScope?.hint;

  return (
    <div className="modal-mask" onClick={phase === 'running' ? undefined : onClose}>
      <div className="modal export-modal" onClick={(e) => e.stopPropagation()} data-testid="export-modal">
        <header>导出 — {targetLabel}</header>
        <div className="body">
          {phase === 'pick' ? (
            <>
              {/* T40 行范围：四个选项同口径，说明里写清快照还是重查 */}
              <div className="export-formats xf-scope" role="radiogroup" aria-label="导出范围" style={{ gridTemplateColumns: '1fr' }}>
                {scopeOptions.map((opt) => (
                  <label
                    key={opt.id}
                    className={`export-format${scope === opt.id ? ' active' : ''}`}
                    style={{
                      alignItems: 'flex-start',
                      cursor: opt.enabled ? 'pointer' : 'not-allowed',
                      // 禁用项仍要读得清原因：.xf-format-off 的 0.4 太淡，这里单独给 0.6
                      opacity: opt.enabled ? 1 : 0.6,
                    }}
                    title={opt.enabled ? opt.hint : opt.disabledReason ?? ''}
                  >
                    <input
                      type="radio"
                      name="export-scope"
                      checked={scope === opt.id}
                      onChange={() => pickScope(opt.id)}
                      disabled={!opt.enabled}
                      data-testid={`export-scope-${opt.id}`}
                    />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                      <span>{opt.label}</span>
                      <span className="export-hint" style={{ margin: 0 }} data-testid={`export-scope-hint-${opt.id}`}>
                        {opt.enabled ? opt.hint : opt.disabledReason}
                      </span>
                    </span>
                  </label>
                ))}
              </div>

              {/* T40 列范围：与网格当前可见列一致；不可用时禁用 + 原因 */}
              {dbScope ? null : (
                <div className="xf-field" style={{ alignItems: 'flex-start', marginBottom: 10 }}>
                  <span className="xf-field-label">列范围</span>
                  <div>
                    <label className="ce-check" style={{ paddingLeft: 0, margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={onlyVisible}
                        onChange={(e) => setOnlyVisibleColumns(e.target.checked)}
                        disabled={!columnScope.enabled}
                        data-testid="export-only-visible-columns"
                      />
                      仅导出可见列{columnScope.enabled ? `（${visibleCount}/${columnCount}）` : ''}
                    </label>
                    {columnScope.enabled ? null : (
                      <p className="export-hint" style={{ margin: '2px 0 0' }} data-testid="export-only-visible-columns-reason">
                        {columnScope.reason}
                      </p>
                    )}
                  </div>
                </div>
              )}

              <div className="export-formats" role="radiogroup" aria-label="导出格式">
                {(Object.keys(FORMAT_LABELS) as ExportFormat[]).map((f) => {
                  const disabled = postgres ? f !== 'csv' : dbScope && f !== 'sql' && f !== 'markdown';
                  return (
                    <label key={f} title={postgres && disabled ? 'PostgreSQL 仅支持 CSV' : undefined}
                      className={`export-format${format === f ? ' active' : ''}${disabled ? ' xf-format-off' : ''}`}>
                      <input
                        type="radio"
                        name="export-format"
                        value={f}
                        checked={format === f}
                        onChange={() => { if (!disabled) setFormat(f); }}
                        disabled={disabled}
                        data-testid={`export-format-${f}`}
                      />
                      {FORMAT_LABELS[f]}
                    </label>
                  );
                })}
              </div>
              <p className="export-hint" data-testid="export-scope-summary">
                {FORMAT_LABELS[format]} · {selectedScope?.label}
                {!dbScope && resultColumns.length > 0 ? ' · ' + (onlyVisible ? visibleCount : columnCount) + ' 列' : ''}
                {projection?.generated ? ' · 跳过生成列' : ''}
                {exportFilter && scope === 'matched' ? ' · 已应用筛选' : ''}
                <br />{scopeSummary} {postgres && limited ? '结果尚有未加载的行。' : ''}导出在后台执行，可随时取消。
              </p>
              {isTextFormat && !postgres ? (
                <div className="xf-adv">
                  <button type="button" className="xf-adv-head" onClick={() => setAdvOpen((v) => !v)} data-testid="export-adv-toggle">
                    <IconGear /> 高级选项
                  </button>
                  {advOpen ? (
                    <div className="xf-adv-body">
                      {format === 'csv' ? (
                        <div className="xf-field">
                          <span className="xf-field-label">分隔符</span>
                          <div className="xf-seg" role="radiogroup" aria-label="分隔符预设">
                            {DELIMITER_PRESETS.map((p) => (
                              <button
                                key={p.value}
                                type="button"
                                className={`xf-chip${delimiter === p.value ? ' active' : ''}`}
                                onClick={() => setDelimiter(p.value)}
                              >
                                {p.label}
                              </button>
                            ))}
                            <input
                              className="xf-input"
                              value={delimiter}
                              maxLength={4}
                              onChange={(e) => setDelimiter(e.target.value)}
                              placeholder="自定义"
                              title="自定义分隔符（1~4 个字符）"
                              aria-label="自定义分隔符"
                              aria-invalid={!!issue}
                              aria-describedby={issue ? issueId : undefined}
                            />
                          </div>
                        </div>
                      ) : null}
                      <div className="xf-field">
                        <span className="xf-field-label">编码</span>
                        <div className="xf-seg" role="radiogroup" aria-label="导出编码">
                          <button
                            type="button"
                            className={`xf-chip${encoding === 'utf8' ? ' active' : ''}`}
                            onClick={() => setEncoding('utf8')}
                          >
                            UTF-8
                          </button>
                          <button
                            type="button"
                            className={`xf-chip${encoding === 'utf8-bom' ? ' active' : ''}`}
                            onClick={() => setEncoding('utf8-bom')}
                            title="文件头写入 BOM，Excel 直接打开 CSV 不乱码"
                          >
                            UTF-8 BOM
                          </button>
                        </div>
                      </div>
                      <div className="xf-field">
                        <span className="xf-field-label">NULL 文本</span>
                        <input
                          className="xf-input"
                          value={nullText}
                          onChange={(e) => setNullText(e.target.value)}
                          placeholder="\N"
                          title="NULL 值在文件中的文本表示"
                          aria-label="NULL 文本"
                        />
                      </div>
                      <div className="xf-field">
                        <span className="xf-field-label">表头</span>
                        <label className="ce-check">
                          <input
                            type="checkbox"
                            checked={includeHeader}
                            onChange={(e) => setIncludeHeader(e.target.checked)}
                            data-testid="export-include-header"
                          />
                          包含表头行
                        </label>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : phase === 'running' ? (
            <div className="export-progress" data-testid="export-progress">
              <div className="export-stat">
                已导出 {(progress?.rowsWritten ?? 0).toLocaleString()} 行
                {progress?.table ? ` · ${progress.table}（${progress.tableIndex ?? 0}/${progress.tableCount ?? 0}）` : ''} ·{' '}
                {((progress?.elapsedMs ?? 0) / 1000).toFixed(1)}s
              </div>
              <div className="export-bar">
                <div className="export-bar-fill indeterminate" />
              </div>
            </div>
          ) : phase === 'done' ? (
            <ExportDone result={progress ?? {}} />
          ) : (
            <div className="export-error" data-testid="export-error">
              <p><IconX /> {error}</p>
            </div>
          )}
        </div>
        {phase === 'pick' && issue && (
          <span className="export-hint" id={issueId} role="alert"><b className="bad">{issue}</b></span>
        )}
        <footer>
          {phase === 'pick' ? (
            <>
              <button onClick={onClose}>取消</button>
              <button className="primary" disabled={!selectedScope?.enabled || !!issue}
                title={issue ?? selectedScope?.disabledReason ?? undefined} onClick={() => void start()} data-testid="export-start">
                选择位置并导出
              </button>
            </>
          ) : phase === 'running' ? (
            <>
              {tasks ? <button type="button" disabled={!jobReady} onClick={onClose}>转到后台</button> : null}
              <button disabled={!jobReady} onClick={() => void cancel()} data-testid="export-cancel">取消导出</button>
            </>
          ) : (
            <button className="primary" onClick={onClose}>
              关闭
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}
