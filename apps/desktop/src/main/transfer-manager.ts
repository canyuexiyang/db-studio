/**
 * 导入导出管理器 —— utilityProcess 生命周期 + 进度推送的统一持有者。
 *
 * 为什么不放 ipc-handlers.ts：
 *  - handler 文件已经 460 行，转移逻辑有独立的「任务表 + 取消 + 推送」状态，
 *    混进去会让两件事都变得难测；
 *  - 管理器可以注入 utilityProcess.fork（测试用替身），保持 ipc-handlers
 *    的既有单测形态不动。
 *
 * 关键设计：
 *  - 🔴 worker 文件用绝对路径 fork —— utilityProcess 不走 vite 构建（ESM/CJS
 *    互转在 Electron 44 下坑多），原样拷贝到 dist（scripts/copy-workers.mjs）
 *  - 🔴 取消 = kill() 真取消；被 kill 的 worker 发不出消息，
 *    「cancelled」状态在主进程侧判定并推送
 *  - 🔴 密码解密后只进 worker 进程内存，不进任何日志
 *  - 导出/导入失败或取消时**必须清理半截文件**（PRD §八验收）
 */

import { utilityProcess, dialog, type BrowserWindow, type WebContents } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { csvDelimiterError, type ExportJob } from '@dbstudio/core-export';
import { checkReadOnly } from '@dbstudio/core-sql-guard';
import { DEFAULT_MYSQL_CONNECT_TIMEOUT_MS } from '@dbstudio/core-connection';
import { connectionCredentialsChanged } from '../shared/connection-target.js';
import type { ConnectionStore } from './connection-store.js';
import { readSslMaterial, type SessionRegistry } from './session-registry.js';
import { buildTunnelConfig } from './tunnel-manager.js';
import type { ConnectionCredentials, ExportSnapshotBatch, ImportPeekResult, ScriptStartRequest } from '../shared/ipc-channels.js';

/** 渲染层订阅的推送通道（与 EVENT_CONN_STATE 同风格） */
export const EVENT_EXPORT = 'event:export';
export const EVENT_IMPORT = 'event:import';
/** 运行 SQL 脚本的进度/摘要推送（scan/progress/done/error） */
export const EVENT_SCRIPT = 'event:script';

export interface ExportRequest extends ConnectionCredentials {
  connId: string;
  format: 'xlsx' | 'csv' | 'json' | 'sql' | 'markdown';
  outputPath: string;
  database: string;
  table: string;
  /** 不传 = SELECT * FROM table */
  sql?: string | null;
  /** 即使带有 SQL，也按已知表核对列。用户自定义 SQL 不设置。 */
  verifyTableColumns?: boolean;
  /** 参数化筛选的占位值，顺序与 SQL 中的 ? 一致 */
  params?: readonly unknown[] | null;
  /** 不传 = 从表元数据取（渲染层负责传，worker 不查 schema） */
  columns?: { name: string; dataType: string }[] | null;
  /**
   * P0-1 快照：非空即直接写出这些行，worker 不建连、不查库。
   *
   * 🔴 快照必须走这条通道。若把它当 SQL 交给 worker 重查，用户以为导出的是
   *    屏幕上那 20 行，实际拿到的是全表 —— 而且「成功」完成，没有任何迹象。
   */
  rows?: readonly (readonly unknown[])[] | null;
  snapshotRowCount?: number;
  /** 'table'（默认）= 单表；'database' = 整库基础表（E4 轻量备份，仅 sql/markdown） */
  scope?: 'table' | 'database' | 'snapshot' | null;
  /** 导出细化配置（E2） */
  options?: {
    delimiter?: string | null;
    encoding?: 'utf8' | 'utf8-bom' | null;
    nullText?: string | null;
    includeHeader?: boolean | null;
  } | null;
}

export interface ImportRequest extends ConnectionCredentials {
  connId: string;
  filePath: string;
  format: 'csv' | 'tsv' | 'xlsx' | 'json';
  delimiter?: string | null;
  /**
   * P1-10 文本编码（csv/tsv/json 生效；xlsx 自带编码，忽略）。
   * 缺省按 UTF-8 读 —— 与 0.7.1 行为一致，老调用方不受影响。
   */
  encoding?: 'utf8' | 'gbk' | null;
  hasHeader: boolean;
  database: string;
  table: string;
  mapping: (string | null)[];
  columns: { name: string; dataType: string; nullable: boolean; autoIncrement: boolean }[];
  batchSize?: number;
  /** E5 失败行重跑：只导这些 0 基数据行。缺省 = 全部行，空数组 = 不导入 */
  retryRows?: number[] | null;
  sourceVersion?: string;
  /** 缺省时 JSON 保留空字符串，其他格式将空字段写为 NULL */
  emptyAsNull?: boolean;
  parsers?: (('auto' | 'text' | 'number' | 'date' | 'boolean') | null)[] | null;
}

type TransferKind = 'export' | 'import' | 'script';

const TRANSFER_CHANNEL = { export: EVENT_EXPORT, import: EVENT_IMPORT, script: EVENT_SCRIPT };

interface TaskEntry {
  kind: TransferKind;
  jobId: string;
  connId: string;
  owner?: WebContents;
  process?: ReturnType<ForkFn>;
  output?: { directory: string; staging: string; destination: string };
  detachOwner?: () => void;
  scriptPhase?: 'scanning' | 'awaiting-confirmation' | 'executing';
  snapshot?: {
    rowCount: number;
    columnCount: number;
    offset: number;
    pending?: { nextOffset: number; resolve: () => void; reject: (error: Error) => void };
  };
}

/** 测试可注入的 fork 形态（electron 的 UtilityProcess 结构） */
export type ForkFn = (
  path: string,
) => {
  kill(): boolean;
  /**
   * 🔴 Electron 44 实测：主进程侧 message 事件的参数是【裸消息对象】，
   *    不是 worker 侧 parentPort 的 {data} 包装。两种形态别搞混：
   *    - worker 里 process.parentPort.on('message', e => e.data) —— 有包装
   *    - 主进程 child.on('message', msg => msg) —— 无包装
   */
  on(event: string, cb: (msg: unknown) => void): void;
  postMessage(msg: unknown): void;
};

export interface TransferManagerDeps {
  connections: ConnectionStore;
  sessions: SessionRegistry;
  getWindow: () => BrowserWindow | null;
  /** fork 工厂：默认用 electron utilityProcess.fork，测试注入替身 */
  fork?: ForkFn;
}

export class TransferManager {
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly startingConnections = new Map<string, number>();
  private readonly fork: ForkFn;

  constructor(private readonly deps: TransferManagerDeps) {
    this.fork =
      deps.fork ??
      ((path: string) => utilityProcess.fork(path, undefined, { stdio: 'pipe' }) as unknown as ReturnType<ForkFn>);
  }

  /** workers 目录：主进程产物（dist/main/main.cjs）的旁挂目录 */
  private workerPath(name: string): string {
    // dist/main/main.cjs → dist/main/workers/xxx.cjs
    const here = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
    return join(here, 'workers', name);
  }

  private push(entry: TaskEntry, payload: unknown): void {
    const receiver = entry.owner ?? this.deps.getWindow()?.webContents;
    if (receiver && !receiver.isDestroyed()) receiver.send(TRANSFER_CHANNEL[entry.kind], payload);
  }

  private finish(entry: TaskEntry, reason = '传输任务已结束'): void {
    this.tasks.delete(entry.jobId);
    entry.snapshot?.pending?.reject(new Error(reason));
    entry.detachOwner?.();
    if (entry.output) {
      try { rmSync(entry.output.directory, { recursive: true, force: true }); } catch { /* 尽力回收本任务的文件 */ }
    }
  }

  private launch(entry: TaskEntry, worker: string, job: unknown): { jobId: string } {
    const { jobId, owner } = entry;
    const errorMessage = (message: string) => ({ type: 'error', jobId, message, fatal: true });
    this.tasks.set(jobId, entry);
    try {
      const child = this.fork(this.workerPath(worker));
      entry.process = child;
      if (owner) {
        const onDestroyed = () => { this.cancel(entry.kind, jobId, owner); };
        owner.once('destroyed', onDestroyed);
        entry.detachOwner = () => owner.removeListener('destroyed', onDestroyed);
        if (owner.isDestroyed()) throw new Error('发起任务的窗口已关闭');
      }
      child.on('message', (message) => {
        if (this.tasks.get(jobId) !== entry || !message || typeof message !== 'object') return;
        const msg = message as { jobId?: string; type?: string; offset?: number; message?: string };
        if (msg.jobId !== jobId) return;
        if (entry.kind === 'script' && msg.type === 'scan') {
          if (entry.scriptPhase !== 'scanning') return;
          entry.scriptPhase = 'awaiting-confirmation';
        }
        if (msg.type === 'snapshot-ack') {
          const snapshot = entry.snapshot;
          const pending = snapshot?.pending;
          if (snapshot && pending && msg.offset === pending.nextOffset) {
            snapshot.pending = undefined;
            snapshot.offset = pending.nextOffset;
            pending.resolve();
          } else {
            this.finish(entry, '快照批次响应不一致');
            child.kill();
            this.push(entry, errorMessage('快照批次响应不一致'));
          }
          return;
        }
        if (msg.type === 'done' || msg.type === 'error') {
          try {
            if (msg.type === 'done' && entry.snapshot && entry.snapshot.offset !== entry.snapshot.rowCount) {
              throw new Error('快照尚有未写入的行');
            }
            if (msg.type === 'done' && entry.output) {
              renameSync(entry.output.staging, entry.output.destination);
            }
          } catch (error) {
            this.finish(entry);
            this.push(entry, errorMessage(error instanceof Error ? error.message : String(error)));
            return;
          }
          this.finish(entry, msg.message);
        }
        this.push(entry, msg);
      });
      child.on('exit', () => {
        if (this.tasks.get(jobId) !== entry) return;
        this.finish(entry);
        this.push(entry, errorMessage('传输工作进程提前退出'));
      });
      child.postMessage(job);
    } catch (error) {
      this.finish(entry);
      entry.process?.kill();
      throw error;
    }
    return { jobId };
  }

  private cancel(kind: TransferKind, jobId: string, owner?: WebContents): boolean {
    const entry = this.tasks.get(jobId);
    if (entry?.kind !== kind || entry.owner !== owner || !entry.process?.kill()) return false;
    this.finish(entry, '传输任务已取消');
    this.push(entry, { type: 'cancelled', jobId, rowsWritten: 0, rowsDone: 0 });
    return true;
  }

  hasConnectionTask(connId: string): boolean {
    return this.startingConnections.has(connId) || [...this.tasks.values()].some((entry) => entry.connId === connId);
  }

  private async startOnConnection(connId: string, start: () => Promise<{ jobId: string }>): Promise<{ jobId: string }> {
    if (this.deps.sessions.isChangingTarget(connId)) {
      throw Object.assign(new Error('正在更换连接目标，请稍后再试'), { code: 'BUSY' });
    }
    this.startingConnections.set(connId, (this.startingConnections.get(connId) ?? 0) + 1);
    try {
      return await start();
    } finally {
      const remaining = this.startingConnections.get(connId)! - 1;
      if (remaining === 0) this.startingConnections.delete(connId);
      else this.startingConnections.set(connId, remaining);
    }
  }

  /** 连接参数 + 解密密码（只进 worker 内存）。database 用请求里表实际所在的库 */
  private async connectionFor(input: ConnectionCredentials & { connId: string; database: string }): Promise<{
    host: string; port: number; user: string; password: string | null; database: string;
    connectTimeout: number;
    ssl: Awaited<ReturnType<typeof readSslMaterial>>;
    ssh: Awaited<ReturnType<typeof buildTunnelConfig>> | null;
  }> {
    const { connId, database } = input;
    const cfg = this.deps.connections.get(connId);
    if (!cfg) throw Object.assign(new Error('连接不存在'), { code: 'NOT_FOUND' });
    if (cfg.type !== 'mysql') throw Object.assign(new Error('此操作仅适用于 MySQL 连接'), { code: 'NOT_IMPLEMENTED' });
    if (!this.deps.sessions.isLive(connId)) {
      throw Object.assign(new Error('连接未建立，先连接再导出'), { code: 'NOT_CONNECTED' });
    }
    const [password, ssl, ssh] = await Promise.all([
      input.password ?? this.deps.connections.passwordFor(connId),
      readSslMaterial(cfg.ssl),
      cfg.ssh?.enabled
        ? buildTunnelConfig(cfg, { credentials: (config) => this.deps.connections.sshCredentialsFor(config, input) })
        : null,
    ]);
    if (cfg.promptEveryTime && password == null) {
      throw Object.assign(new Error('该连接设置为每次手动输入密码'), { code: 'VALIDATION' });
    }
    if (cfg.ssh.enabled && cfg.ssh.authType === 'password' && !ssh?.password) {
      throw Object.assign(new Error('请输入 SSH 密码'), { code: 'VALIDATION' });
    }
    const current = this.deps.connections.get(connId);
    if (!current || connectionCredentialsChanged(cfg, current)) {
      throw Object.assign(new Error('连接配置已更改，请重新启动传输任务'), { code: 'BUSY' });
    }
    return {
      host: cfg.host,
      port: cfg.port,
      connectTimeout: cfg.mysqlConnectTimeoutMs ?? DEFAULT_MYSQL_CONNECT_TIMEOUT_MS,
      user: cfg.user,
      password,
      ssl,
      ssh,
      // 🔴 请求里带的库（表实际所在的库）优先于连接的默认库 —— 2026-09-26 自测抓到的
      //    缺陷：导出非默认库的表 / 连接未设默认库时，worker 会拿到空库名，
      //    报 "Incorrect database name ''"。表属于哪个库由调用方（UI/树节点）决定。
      database: database || cfg.defaultDatabase || '',
    };
  }

  // ---------- 导出 ----------

  async exportStart(req: ExportRequest, owner?: WebContents, authorizedPgSnapshot = false): Promise<{ jobId: string }> {
    const error = req.format === 'csv' && csvDelimiterError(req.options?.delimiter);
    if (error) throw Object.assign(new Error(error), { code: 'VALIDATION' });
    return this.startOnConnection(req.connId, () => this.startExport(req, owner, authorizedPgSnapshot));
  }

  private async startExport(req: ExportRequest, owner?: WebContents, authorizedPgSnapshot = false): Promise<{ jobId: string }> {
    const type = this.deps.connections.get(req.connId)?.type;
    const postgres = type === 'postgresql';
    if ((type && type !== 'mysql' && !postgres) || (postgres && (!authorizedPgSnapshot ||
        req.scope !== 'snapshot' || req.format !== 'csv' || req.snapshotRowCount === undefined || req.sql != null || req.rows != null))) {
      throw Object.assign(new Error('PostgreSQL 首版仅支持导出已加载结果为 CSV'), { code: 'NOT_IMPLEMENTED' });
    }
    const snapshotRows = Array.isArray(req.rows) ? req.rows : null;
    const streamed = req.snapshotRowCount !== undefined;
    const snapshotRowCount = req.snapshotRowCount ?? 0;
    if (streamed && (req.scope !== 'snapshot' || snapshotRows || req.sql || !req.columns?.length ||
      !Number.isSafeInteger(snapshotRowCount) || snapshotRowCount < 1)) {
      throw new Error('快照导出范围无效');
    }
    if (!streamed && !snapshotRows && req.scope !== 'database' && req.sql != null) {
      const guard = checkReadOnly(req.sql, 'mysql');
      const resultTypes = ['select', 'show', 'describe', 'desc', 'explain'];
      if (!guard.allowed || guard.statementTypes?.length !== 1 ||
          !resultTypes.includes(guard.statementType ?? '')) {
        throw Object.assign(new Error('导出重查仅支持一条只读结果查询'), { code: 'READ_ONLY' });
      }
      // 查询也可能在未选库时成功。重查不能走 connectionFor 的默认库兜底。
      if (!req.database) throw new Error('无法确定查询使用的数据库，可导出已加载结果');
    }
    /**
     * 快照导出**不建连接**：数据已经在渲染层，worker 只负责编码写盘。
     *
     * 这不只是省一次连接：`connectionFor` 在连接已断开时会抛
     * 「连接未建立，先连接再导出」—— 而导出手里这份已经加载好的结果
     * 与库连不连没有关系，报那个错是纯粹的阻碍。
     * 表名/库名仍要传：SQL 格式的 INSERT 前缀需要限定名。
     */
    const connection = snapshotRows || streamed
      ? { host: '', port: 0, user: '', password: null, database: req.database }
      : await this.connectionFor(req);
    const jobId = randomUUID();

    // 列定义兜底：渲染层没传就查表元数据。三条路径例外（worker 自己解决列名）：
    //  - 自定义 SQL（B7）：列集合要执行了才知道，worker 从 fields 事件兜底
    //  - 整库（E4）：逐表 SHOW COLUMNS，单表元数据没有意义
    //  - 快照（P0-1）：列由渲染层随行走，缺列就是渲染层的 bug，不能在这里猜
    let columns = req.columns && req.columns.length > 0 ? req.columns : null;
    if (!columns && !req.sql && !snapshotRows && !streamed && req.scope !== 'database') {
      const table = await this.deps.sessions.getTable(req.connId, req.database, req.table);
      columns = (table?.columns ?? []).filter(c => !c.mysqlInvisible).map((c) => ({ name: c.name, dataType: c.dataType }));
    }

    const requestedPath = resolve(req.outputPath);
    const parent = realpathSync(dirname(requestedPath));
    const destination = join(parent, basename(requestedPath));
    if ([...this.tasks.values()].some((entry) => entry.output?.destination === destination)) {
      throw Object.assign(new Error('已有任务正在导出到这个文件'), { code: 'BUSY' });
    }
    const directory = mkdtempSync(join(parent, '.dbstudio-export-'));
    const staging = join(directory, 'artifact');
    const job: ExportJob = {
      jobId,
      ...(postgres ? { snapshotEncoding: 'postgresql' } : {}),
      format: req.format,
      outputPath: staging,
      tableName: req.table,
      columns: columns ?? [],
      verifyTableColumns: req.verifyTableColumns === true,
      connection,
      sql: req.sql || undefined,
      params: req.params ?? undefined,
      // P0-1：快照行走独立字段，不走 sql（见 ExportRequest.rows 注释）
      rows: snapshotRows,
      snapshotRowCount: req.snapshotRowCount,
      // E2 细化选项 / E4 范围：原样透传，worker 按格式自行取舍
      options: req.options ?? undefined,
      scope: req.scope ?? undefined,
      batchSize: 1000,
    };

    return this.launch(
      {
        kind: 'export', jobId, connId: req.connId, owner, output: { directory, staging, destination },
        snapshot: streamed ? { rowCount: snapshotRowCount, columnCount: columns?.length ?? 0, offset: 0 } : undefined,
      },
      'export-worker.cjs',
      job,
    );
  }

  async exportSnapshotWrite(batch: ExportSnapshotBatch, owner?: WebContents): Promise<void> {
    const entry = this.tasks.get(batch.jobId);
    const snapshot = entry?.snapshot;
    if (entry?.kind !== 'export' || entry.owner !== owner || !snapshot || !entry.process) {
      throw new Error('快照导出任务不存在');
    }
    const process = entry.process;
    if (snapshot.pending) throw new Error('上一个快照批次尚未写入');
    if (!Array.isArray(batch.rows) || batch.rows.length === 0 || batch.rows.length > 1000 ||
      batch.offset !== snapshot.offset || batch.offset + batch.rows.length > snapshot.rowCount ||
      batch.rows.some((row) => !Array.isArray(row) || row.length !== snapshot.columnCount)) {
      throw new Error('快照批次与导出计划不匹配');
    }
    await new Promise<void>((resolve, reject) => {
      snapshot.pending = { nextOffset: batch.offset + batch.rows.length, resolve, reject };
      try {
        process.postMessage({ type: 'snapshot-batch', offset: batch.offset, rows: batch.rows });
      } catch (error) {
        snapshot.pending = undefined;
        reject(error);
      }
    });
  }

  async exportCancel(jobId: string, owner?: WebContents): Promise<boolean> {
    return this.cancel('export', jobId, owner);
  }

  // ---------- 导入 ----------

  importStart(req: ImportRequest, owner?: WebContents): Promise<{ jobId: string }> {
    return this.startOnConnection(req.connId, () => this.startImport(req, owner));
  }

  private async startImport(req: ImportRequest, owner?: WebContents): Promise<{ jobId: string }> {
    rejectLegacyExcel(req.filePath);
    if (!existsSync(req.filePath)) {
      if (req.retryRows != null || req.sourceVersion !== undefined) {
        throw Object.assign(new Error('原始导入文件已不存在，请重新预检'), { code: 'SOURCE_CHANGED' });
      }
      throw Object.assign(new Error('导入文件不存在'), { code: 'NOT_FOUND' });
    }
    const connection = await this.connectionFor(req);
    const jobId = randomUUID();

    return this.launch({ kind: 'import', jobId, connId: req.connId, owner }, 'import-worker.cjs', {
      jobId,
      filePath: req.filePath,
      format: req.format,
      delimiter: req.delimiter ?? undefined,
      // P1-10：worker 按这个编码解码文本文件；xlsx 自带编码，worker 会忽略
      encoding: req.encoding ?? 'utf8',
      hasHeader: req.hasHeader,
      batchSize: req.batchSize ?? 1000,
      mapping: req.mapping,
      columns: req.columns,
      connection,
      database: req.database,
      tableName: req.table,
      // 空数组必须原样下发，不能回退为全量导入。
      retryRows: req.retryRows ?? undefined,
      sourceVersion: req.sourceVersion,
      // 0.10.0 P0-03：空字段语义 / 逐列解析必须一路带到 worker，否则预览与落库两套口径
      emptyAsNull: req.emptyAsNull,
      parsers: req.parsers ?? undefined,
    });

  }

  /** 导入中途取消只停止后续批次，已插入的行按既有 D3 语义保留。 */
  async importCancel(jobId: string, owner?: WebContents): Promise<boolean> {
    return this.cancel('import', jobId, owner);
  }

  // ---------- 运行 SQL 脚本 ----------

  /**
   * 发起脚本执行。worker 先做【扫描】（语句数/类型分布/危险检出），
   * scan 消息推给渲染层等用户确认摘要后，由 scriptConfirm 放行执行 ——
   * 「写操作先展示」红线在脚本场景的落地形态。
   */
  scriptStart(req: ScriptStartRequest, owner?: WebContents): Promise<{ jobId: string }> {
    return this.startOnConnection(req.connId, () => this.startScript(req, owner));
  }

  private assertScriptWritable(connId: string): void {
    const cfg = this.deps.connections.get(connId);
    if (!cfg) throw Object.assign(new Error('连接不存在'), { code: 'NOT_FOUND' });
    if (cfg.type !== 'mysql') throw Object.assign(new Error('该操作只适用于 MySQL 连接'), { code: 'NOT_IMPLEMENTED' });
    if (cfg.readOnly) throw Object.assign(new Error('只读连接不允许执行 SQL 脚本'), { code: 'READ_ONLY' });
  }

  private async startScript(req: ScriptStartRequest, owner?: WebContents): Promise<{ jobId: string }> {
    this.assertScriptWritable(req.connId);
    if (!existsSync(req.filePath)) {
      throw Object.assign(new Error('脚本文件不存在'), { code: 'NOT_FOUND' });
    }
    const connection = await this.connectionFor(req);
    this.assertScriptWritable(req.connId);
    const jobId = randomUUID();

    return this.launch({ kind: 'script', jobId, connId: req.connId, owner, scriptPhase: 'scanning' }, 'sql-script-worker.cjs', {
      jobId,
      filePath: req.filePath,
      encoding: req.encoding ?? 'utf8',
      onError: req.onError ?? 'stop',
      connection,
    });

  }

  /** 用户确认扫描摘要后放行 worker 继续执行 */
  scriptConfirm(jobId: string, owner?: WebContents): boolean {
    const entry = this.tasks.get(jobId);
    if (entry?.kind !== 'script' || entry.owner !== owner || entry.scriptPhase !== 'awaiting-confirmation' || !entry.process) {
      return false;
    }
    try {
      this.assertScriptWritable(entry.connId);
      entry.scriptPhase = 'executing';
      entry.process.postMessage({ type: 'execute' });
      return true;
    } catch (error) {
      this.finish(entry);
      // 快照已经 unlink，结束 worker 后内核释放其文件描述符。
      entry.process.kill();
      throw error;
    }
  }

  async scriptCancel(jobId: string, owner?: WebContents): Promise<boolean> {
    return this.cancel('script', jobId, owner);
  }

  // ---------- 文件对话框 ----------

  /** 导出：弹保存框。取消返回 null（无 GUI 环境同 null，不能挂住） */
  async pickExportPath(
    table: string,
    format: string,
    win: BrowserWindow | null = this.deps.getWindow(),
  ): Promise<string | null> {
    if (!win || win.isDestroyed()) return null;
    try {
      const ext = format === 'xlsx' ? 'xlsx' : format;
      const res = await dialog.showSaveDialog(win, {
        title: `导出 ${table}`,
        defaultPath: `${table}.${ext}`,
        filters: [
          { name: format.toUpperCase(), extensions: [ext] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      return res.canceled ? null : res.filePath;
    } catch {
      return null;
    }
  }

  /** 导入：弹打开框（csv/tsv/xlsx/json）。取消返回 null */
  async pickImportPath(win: BrowserWindow | null = this.deps.getWindow()): Promise<string | null> {
    if (!win || win.isDestroyed()) return null;
    try {
      const res = await dialog.showOpenDialog(win, {
        title: '选择导入文件',
        properties: ['openFile'],
        filters: [
          { name: '表格文件', extensions: ['csv', 'tsv', 'xlsx', 'json'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      return res.filePaths[0];
    } catch {
      return null;
    }
  }

  /** 运行 SQL 脚本：弹打开框（.sql）。取消返回 null */
  async pickScriptPath(win: BrowserWindow | null = this.deps.getWindow()): Promise<string | null> {
    if (!win || win.isDestroyed()) return null;
    try {
      const res = await dialog.showOpenDialog(win, {
        title: '选择 SQL 脚本文件',
        properties: ['openFile'],
        filters: [
          { name: 'SQL 脚本', extensions: ['sql'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (res.canceled || res.filePaths.length === 0) return null;
      return res.filePaths[0];
    } catch {
      return null;
    }
  }

  async peekImportFile(
    filePath: string,
    maxRows = 50,
    opts: { encoding?: 'utf8' | 'gbk' | null; delimiter?: string | null } = {},
    owner?: WebContents,
  ): Promise<ImportPeekResult> {
    rejectLegacyExcel(filePath);
    if (!existsSync(filePath)) throw Object.assign(new Error('文件不存在'), { code: 'NOT_FOUND' });
    const limit = Number.isFinite(maxRows) ? Math.max(1, Math.min(200, Math.trunc(maxRows))) : 50;
    const child = this.fork(this.workerPath('import-preview-worker.cjs'));
    return new Promise((resolvePreview, reject) => {
      let settled = false;
      const finish = (error: Error | null, preview?: Awaited<ReturnType<TransferManager['peekImportFile']>>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        owner?.removeListener('destroyed', onDestroyed);
        child.kill();
        if (error) reject(error);
        else resolvePreview(preview!);
      };
      const timer = setTimeout(() => finish(new Error('读取文件预览超时')), 30_000);
      const onDestroyed = () => finish(new Error('导入窗口已关闭'));
      owner?.once('destroyed', onDestroyed);
      child.on('message', (value) => {
        const msg = value as { error?: string; code?: string; preview?: ImportPeekResult };
        if (!msg?.preview) finish(Object.assign(new Error(msg?.error ?? '无法读取文件预览'), { code: msg?.code }));
        else if (typeof msg.preview.sourceVersion !== 'string' || !msg.preview.sourceVersion) {
          finish(new Error('无法确认源文件版本，请重新选择文件'));
        } else finish(null, msg.preview);
      });
      child.on('exit', () => finish(new Error('预览进程提前退出')));
      if (owner?.isDestroyed()) {
        onDestroyed();
        return;
      }
      try {
        child.postMessage({ filePath, maxRows: limit, ...opts });
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** 清理（应用退出时）：杀掉所有活着的 worker */
  cancelAll(): void {
    for (const entry of [...this.tasks.values()]) {
      this.finish(entry);
      try {
        entry.process?.kill();
      } catch {}
    }
  }

  get runningCount(): number {
    return this.tasks.size;
  }
}

function rejectLegacyExcel(filePath: string): void {
  if (extname(filePath).toLowerCase() === '.xls') {
    throw Object.assign(new Error('不支持 .xls，请另存为 .xlsx 或 CSV 后导入'), { code: 'VALIDATION' });
  }
}
