/**
 * 后端访问层 —— 渲染层与主进程之间的唯一入口。
 *
 * 存在的理由：**降级**。
 * 渲染层在两种环境里跑：
 *  1. Electron（有 window.dbStudio）→ 走真 IPC
 *  2. 纯浏览器 vite dev（没有 preload）→ 走 demo 数据
 *
 * 第二种不是"凑合"，是刻意保留的：UI 开发不该被"先接完主进程"阻塞，
 * 这也是这一层能在 IPC 接线前后保持不变的原因。
 *
 * ⚠️ 所有 IPC 调用都必须收口在这里。组件里直接写 `window.dbStudio.xxx`
 * 会让降级路径失效，也会让测试无从下手。
 */

// ⚠️ 走 renderer-types.ts 而不是 ipc-channels.ts：前者只 re-export 类型，
//    不带任何实现。直接引 ipc-channels 有把 electron 拖进渲染层 bundle 的风险
//    （S2 硬约束：首屏 ≤1.5MB）。
//    T41 新加的 SqlFile* 三个 DTO 还没进 renderer-types 的导出清单（那份清单
//    本轮不让改），所以这里用**相对路径的 type-only import** —— 与
//    SqlEditorPanel 引 action-catalog 的写法同族，编译后被完全擦除，零运行时成本。
import type {
  SqlFileReadResult,
  SqlFileSaveRequest,
  SqlFileSaveResult,
  SchemaRefreshResult,
  ConnectionCredentials,
} from '../../src/shared/ipc-channels.js';
import type {
  DbStudioApi,
  ConnListResult,
  ConnectResult,
  PgCatalogResult,
  PgOpenTableRequest,
  PgOpenTableResult,
  PgTableTarget,
  PgObjectInfoRequest,
  PgObjectInfoResult,
  PgForeignKeysResult,
  PgRunQueryRequest,
  PgPrepareMutationRequest,
  PgPrepareMutationResult,
  PgConfirmMutationResult,
  QueryOutcomeDto,
  QueryProgressDto,
  OpenTableRequest,
  CountTableRequest,
  RunQueryRequest,
  MutationApplyRequest,
  MutationApplyResult,
  TableBundle,
  GlassModeDto,
  DiagnosticsDto,
  SecretStateDto,
  SaveConnectionRequest,
  ExportStartRequest,
  ExportSnapshotBatch,
  ImportStartRequest,
  ImportPeekResult,
  ImportPeekOptions,
  ObjectDdlRequest,
  ObjectDdlResult,
  TableInfoRequest,
  TableInfoDto,
  ForeignKeysRequest,
  ForeignKeyDto,
  ReferencingForeignKeyDto,
  TableLookupOptions,
  ReferencedValuesRequest,
  ReferencedValuesDto,
  ScriptStartRequest,
  /** V21：检查更新结论 */
  UpdateCheckResult,
} from '@dbstudio/shared-ipc';
import type { ConnectionConfig, RedisCatalog } from '@dbstudio/core-connection';
import type { DatabaseMeta } from '@dbstudio/core-schema-cache';
import type { HistoryEntry, HistoryListOptions, Snippet } from '@dbstudio/core-history';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { startWithCredentials } from './credentialPrompt';
import { connectionTargetChanged, databaseAuthTargetChanged, sshAuthTargetChanged } from '../../src/shared/connection-target';
import { databaseSelectedByUse } from '../../src/shared/sql-database';
import { DEMO_PG_VERSION, postgresDemo } from './demoPostgres';
import { redisDemo, DEMO_REDIS_DB_COUNT, DEMO_REDIS_VERSION } from './redis/demoRedis';
import { mongoDemo, DEMO_MONGO_VERSION } from './mongo/demoMongo';
import type { MongoRole } from '@dbstudio/core-driver-mongodb/protocol';
import {
  DEMO_DATABASES,
  DEMO_ORDER_USERS,
  DEMO_TABLE_META,
  DEMO_WIDE_TABLE_META,
  DEMO_WIDE_TABLE_NAME,
  demoIdOffset,
  demoIdRange,
  demoOrderCandidates,
  demoOrderOffset,
  demoStatusOrder,
  demoStatusRows,
  buildDemoPayload,
  buildDemoWidePayload,
  buildDemoEmptyPayload,
  DEMO_CONNECTIONS,
} from './demoData';

/**
 * 0.7.1：demo 侧的语句分类（真链路用 core-sql-guard 的 AST，这里只为 demo/e2e 服务）。
 *
 * 只认语句**开头**的关键字，覆盖 e2e 用到的常见语句即可；判不出来的落 `other`
 * （与真链路 fail-safe 口径一致：不给行数口径，显示中性文案）。
 */
type DemoStatementKind = 'select' | 'insert' | 'update' | 'delete' | 'ddl' | 'other';

function demoStatementKind(sql: string): DemoStatementKind {
  // 去掉开头的空白与注释（-- / # / 块注释），否则「-- 注释\nUPDATE ...」会判不出来
  const head = sql
    .replace(/^(?:\s+|--[^\n]*\n|--[^\n]*$|#[^\n]*\n|#[^\n]*$|\/\*[\s\S]*?\*\/)*/g, '')
    .trim()
    .toUpperCase();
  if (/^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH)\b/.test(head)) return 'select';
  if (/^(INSERT|REPLACE)\b/.test(head)) return 'insert';
  if (/^UPDATE\b/.test(head)) return 'update';
  if (/^DELETE\b/.test(head)) return 'delete';
  if (/^(CREATE|DROP|ALTER|TRUNCATE|RENAME)\b/.test(head)) return 'ddl';
  return 'other';
}

/** demo 各语句类型的模拟影响行数（e2e 断言文案时以此为准） */
const DEMO_AFFECTED: Record<DemoStatementKind, number> = {
  select: 0,
  insert: 1,
  update: 3,
  delete: 2,
  ddl: 0,
  other: 0,
};

/** 是否有真 IPC（preload 注入的运行时标记） */
export function hasIpc(): boolean {
  return typeof window !== 'undefined' && window.dbStudioRuntime?.hasIpc === true;
}

function api(): DbStudioApi {
  if (!hasIpc()) throw new Error('当前不在 Electron 环境（无 window.dbStudio）');
  return window.dbStudio;
}

/** 统一抛错：把 IpcResult 拆成"有值就返回，没值就抛" */
async function unwrap<T>(p: Promise<{ ok: true; data: T } | { ok: false; error: { code: string; message: string } }>): Promise<T> {
  const r = await p;
  if (r.ok) return r.data;
  const e = new Error(r.error.message) as Error & { code: string };
  e.code = r.error.code;
  throw e;
}

/** 后端接口 —— 真实现与 demo 实现都满足它 */
type RedisApiName = 'redisSelectDb' | 'redisScan' | 'redisRead' | 'redisRunCommand' | 'redisPrepareMutation' |
  'redisConfirmMutation' | 'redisDiscardMutation' | 'redisCancel';
type UnwrappedIpc<T> = T extends Promise<{ ok: true; data: infer Data } | { ok: false; error: object }> ? Data : never;
export type RedisBackend = { [Name in RedisApiName]: (
  ...args: Parameters<DbStudioApi[Name]>
) => Promise<UnwrappedIpc<ReturnType<DbStudioApi[Name]>>> };

export type MongoBackend = { [Name in Extract<keyof DbStudioApi, `mongo${string}`>]: (
  ...args: Parameters<DbStudioApi[Name]>
) => Promise<UnwrappedIpc<ReturnType<DbStudioApi[Name]>>> };

export interface Backend extends RedisBackend, MongoBackend {
  readonly kind: 'ipc' | 'demo';

  connList(): Promise<ConnListResult>;
  connConnect(id: string, password?: string | null, sshPassword?: string | null, passphrase?: string | null): Promise<ConnectResult>;
  connDisconnect(id: string): Promise<void>;
  connTest(input: SaveConnectionRequest): Promise<{ ok: boolean; serverVersion: string | null; elapsedMs: number; message: string | null; code?: string }>;
  connSave(input: SaveConnectionRequest): Promise<ConnectionConfig>;
  connDelete(id: string): Promise<boolean>;

  pgCatalog(connId: string, options?: { refresh?: boolean }): Promise<PgCatalogResult>;
  pgSwitchDatabase(connId: string, database: string, credentials?: ConnectionCredentials): Promise<ConnectResult>;
  pgOpenTable(req: PgOpenTableRequest): Promise<PgOpenTableResult>;
  pgObjectInfo(req: PgObjectInfoRequest): Promise<PgObjectInfoResult>;
  pgForeignKeys(req: { connId: string; target: PgTableTarget }): Promise<PgForeignKeysResult>;
  pgRunQuery(req: PgRunQueryRequest): Promise<QueryOutcomeDto>;
  pgPrepareMutation(req: PgPrepareMutationRequest): Promise<PgPrepareMutationResult>;
  pgConfirmMutation(planId: string, queryId?: string): Promise<PgConfirmMutationResult>;
  pgDiscardMutation(planId: string): Promise<boolean>;

  schemaGet(connId: string): Promise<SchemaRefreshResult>;
  schemaRefresh(connId: string): Promise<SchemaRefreshResult>;
  schemaGetTable(connId: string, database: string, table: string, options?: TableLookupOptions): Promise<TableBundle>;
  schemaSearchColumn(connId: string, column: string): Promise<string[]>;
  /** 对象定义查看（C2）：视图/存储过程/函数/触发器/事件/表的 SHOW CREATE */
  schemaGetObjectDdl(req: ObjectDdlRequest): Promise<ObjectDdlResult>;
  /** 表信息（C9/A14）：information_schema 估算行数，不做全表 COUNT */
  schemaGetTableInfo(req: TableInfoRequest): Promise<TableInfoDto>;
  /**
   * V9：外键列表。
   * 返回空数组 = 该表没有外键（或元数据读不到，主进程已降级）——
   * 渲染层据此决定「画不画跳转链接」，不要把它当错误处理。
   */
  schemaGetForeignKeys(req: ForeignKeysRequest): Promise<ForeignKeyDto[]>;
  schemaGetReferencingForeignKeys(req: ForeignKeysRequest): Promise<ReferencingForeignKeyDto[]>;
  /** V9：外键候选值（服务端 LIMIT，绝不全表扫描） */
  schemaGetReferencedValues(req: ReferencedValuesRequest): Promise<ReferencedValuesDto>;

  queryRun(req: RunQueryRequest): Promise<QueryOutcomeDto>;
  onQueryProgress?(cb: (progress: QueryProgressDto) => void): () => void;
  queryOpenTable(req: OpenTableRequest): Promise<QueryOutcomeDto>;
  queryCountTable(req: CountTableRequest): Promise<string | null>;
  queryCancel(queryId: string): Promise<boolean>;

  mutationApply(req: MutationApplyRequest): Promise<MutationApplyResult>;

  // ---- 导出/导入（D3 + §6.6） ----
  exportStart(req: ExportStartRequest): Promise<{ jobId: string }>;
  exportSnapshotWrite(batch: ExportSnapshotBatch): Promise<void>;
  exportCancel(jobId: string): Promise<boolean>;
  exportPickPath(table: string, format: string): Promise<string | null>;
  importStart(req: ImportStartRequest): Promise<{ jobId: string }>;
  importCancel(jobId: string): Promise<boolean>;
  importPickPath(): Promise<string | null>;
  /**
   * 读文件预览。`opts` 非空 = 用户在向导里改了编码/分隔符，重新解析一遍
   * （P1-10：探测只是预选，改完要能立刻看到结果）。
   */
  importPeek(filePath: string, maxRows?: number, opts?: ImportPeekOptions): Promise<ImportPeekResult>;
  // ---- 运行 SQL 脚本（库/表级别） ----
  scriptStart(req: ScriptStartRequest): Promise<{ jobId: string }>;
  scriptConfirm(jobId: string): Promise<boolean>;
  scriptCancel(jobId: string): Promise<boolean>;
  scriptPickPath(): Promise<string | null>;
  /** 订阅主进程推送（导出/导入/脚本进度），返回退订函数 */
  onTransferEvent(kind: 'export' | 'import' | 'script', cb: (payload: unknown) => void): () => void;

  historyList(connId: string | null, limit?: number, options?: HistoryListOptions): Promise<HistoryEntry[]>;
  historySearch(keyword: string, limit?: number): Promise<HistoryEntry[]>;
  /** V6：删单条历史 */
  historyDelete(id: number): Promise<boolean>;
  /** V6：星标/取消星标 */
  historyStar(id: number, starred: boolean): Promise<boolean>;
  snippetList(): Promise<Snippet[]>;
  /**
   * 按名保存/覆盖片段（**同一连接 + 同一库**内同名即更新，主进程语义）。
   * v0.6.0：加了归属维度 —— 同名片段可在不同库各存一份。
   */
  snippetSave(s: {
    name: string;
    sql: string;
    description?: string | null;
    connectionId?: string;
    database?: string;
  }): Promise<Snippet>;

  appGetMode(): Promise<GlassModeDto>;
  appDiagnostics(): Promise<DiagnosticsDto>;
  secretState(): Promise<SecretStateDto>;
  /** 弹系统选择器选私钥文件，返回绝对路径（取消返回 null） */
  pickPrivateKey(connectionName?: string): Promise<string | null>;
  /** BLOB/图片另存（A10）：弹保存框写盘，返回实际路径（取消返回 null） */
  saveBinary(suggestedName: string, data: ArrayBuffer): Promise<string | null>;
  // ---- T41：SQL 文件编辑闭环（打开不执行 / 保存不执行）----
  /** 弹打开框选 .sql 文件（取消返回 null） */
  sqlFilePick(): Promise<string | null>;
  /** 读文件正文（编码探测与回退都在主进程完成） */
  sqlFileRead(path: string): Promise<SqlFileReadResult>;
  /** 保存 / 另存为；被外部改过且未 force → 返回 conflict=true 且未写盘 */
  sqlFileSave(req: SqlFileSaveRequest): Promise<SqlFileSaveResult>;
  // ---- P2-18j：连接配置导入 / 导出 ----
  /** 弹打开框选 .json 连接配置（取消返回 null） */
  connBundlePick(): Promise<string | null>;
  /** 弹保存框写 UTF-8 JSON（取消返回 null） */
  connBundleSave(suggestedName: string, text: string): Promise<string | null>;
  /** 订阅连接状态变化（D1 断线横幅）。返回退订函数 */
  onConnState(cb: (p: { id: string; state: string; lastError?: string | null; mongoRole?: MongoRole | null; redisCatalog?: RedisCatalog }) => void): () => void;
  /**
   * v0.6.0：订阅结构回源结果。结构未变时只推送采集时间。
   * 没有它，磁盘快照会把新表永久挡在树外（刷新失效的第三处根因）。
   */
  onSchema(cb: (p: { id: string; databases?: DatabaseMeta[]; capturedAt: number }) => void): () => void;

  // ---- V21 / V23：应用维护与多窗口 ----

  /**
   * V21：手动检查更新。
   * 开发态/无发布通道时返回 available=false + 中文说明，绝不抛——
   * 「点了没反应」比「明确告诉你查不了」糟糕得多。
   */
  appCheckUpdate(): Promise<UpdateCheckResult>;

  /**
   * V23：在新窗口打开一张表（多窗口共用同一主进程）。
   * ⚠️ 这里**不 unwrap** —— 失败原因（如超窗口上限）需要原样带回给 toast，
   *  throw 出去会被调用方的 catch 吞成通用文案，用户看不到「最多同时打开 4 个」。
   */
  openWindowInNew(req: { connId: string; database: string; table: string }): Promise<{ ok: boolean; message: string | null }>;
}

/** 真 IPC 实现 */
export const ipcBackend: Backend = {
  kind: 'ipc',

  connList: () => unwrap(api().connList()),
  connConnect: (id, password, sshPassword, passphrase) => unwrap(api().connConnect(id, password, sshPassword, passphrase)),
  connDisconnect: async (id) => {
    await unwrap(api().connDisconnect(id));
  },
  connTest: (input) => unwrap(api().connTest(input)),
  connSave: (input) =>
    unwrap(
      // 有 id 走更新，无 id 走新建
      input.config?.id ? api().connUpdate(input) : api().connCreate(input),
    ),
  connDelete: (id) => unwrap(api().connDelete(id)),

  pgCatalog: (connId, options) => unwrap(api().pgCatalog(connId, options)),
  pgSwitchDatabase: (connId, database, credentials) => unwrap(api().pgSwitchDatabase(connId, database, credentials)),
  pgOpenTable: (req) => unwrap(api().pgOpenTable(req)),
  pgObjectInfo: (req) => unwrap(api().pgObjectInfo(req)),
  pgForeignKeys: (req) => unwrap(api().pgForeignKeys(req)),
  pgRunQuery: (req) => unwrap(api().pgRunQuery(req)),
  pgPrepareMutation: (req) => unwrap(api().pgPrepareMutation(req)),
  pgConfirmMutation: (planId, queryId) => unwrap(api().pgConfirmMutation(planId, queryId)),
  pgDiscardMutation: (planId) => unwrap(api().pgDiscardMutation(planId)),
  redisSelectDb: (req) => unwrap(api().redisSelectDb(req)),
  redisScan: (req) => unwrap(api().redisScan(req)),
  redisRead: (req) => unwrap(api().redisRead(req)),
  redisRunCommand: (req) => unwrap(api().redisRunCommand(req)),
  redisPrepareMutation: (req) => unwrap(api().redisPrepareMutation(req)),
  redisConfirmMutation: (req) => unwrap(api().redisConfirmMutation(req)),
  redisDiscardMutation: (req) => unwrap(api().redisDiscardMutation(req)),
  redisCancel: (req) => unwrap(api().redisCancel(req)),
  mongoListDatabases: (req) => unwrap(api().mongoListDatabases(req)),
  mongoListCollections: (req) => unwrap(api().mongoListCollections(req)),
  mongoListIndexes: (req) => unwrap(api().mongoListIndexes(req)),
  mongoQuery: (req) => unwrap(api().mongoQuery(req)),
  mongoNextPage: (req) => unwrap(api().mongoNextPage(req)),
  mongoCloseCursor: (req) => unwrap(api().mongoCloseCursor(req)),
  mongoReadDocument: (req) => unwrap(api().mongoReadDocument(req)),
  mongoPrepareMutation: (req) => unwrap(api().mongoPrepareMutation(req)),
  mongoConfirmMutation: (req) => unwrap(api().mongoConfirmMutation(req)),
  mongoDiscardMutation: (req) => unwrap(api().mongoDiscardMutation(req)),
  mongoCancel: (req) => unwrap(api().mongoCancel(req)),
  mongoReleaseWorkspace: (req) => unwrap(api().mongoReleaseWorkspace(req)),

  schemaGet: (connId) => unwrap(api().schemaGet(connId)),
  schemaRefresh: (connId) => unwrap(api().schemaRefresh(connId)),
  schemaGetTable: (connId, database, table, options) => unwrap(api().schemaGetTable(connId, database, table, options)),
  schemaSearchColumn: (connId, column) => unwrap(api().schemaSearchColumn(connId, column)),
  schemaGetObjectDdl: (req) => unwrap(api().schemaGetObjectDdl(req)),
  schemaGetTableInfo: (req) => unwrap(api().schemaGetTableInfo(req)),
  schemaGetForeignKeys: (req) => unwrap(api().schemaGetForeignKeys(req)),
  schemaGetReferencingForeignKeys: (req) => unwrap(api().schemaGetReferencingForeignKeys(req)),
  schemaGetReferencedValues: (req) => unwrap(api().schemaGetReferencedValues(req)),

  queryRun: (req) => unwrap(api().queryRun(req)),
  onQueryProgress: (cb) => api().onQueryProgress(cb),
  queryOpenTable: (req) => unwrap(api().queryOpenTable(req)),
  queryCountTable: (req) => unwrap(api().queryCountTable(req)),
  queryCancel: (queryId) => unwrap(api().queryCancel(queryId)),

  mutationApply: (req) => unwrap(api().mutationApply(req)),

  exportStart: (req) => req.rows || req.snapshotRowCount !== undefined
    ? unwrap(api().exportStart(req))
    : startWithCredentials(req.connId, input => unwrap(api().exportStart({ ...req, ...input }))),
  exportSnapshotWrite: (batch) => unwrap(api().exportSnapshotWrite(batch)),
  exportCancel: (jobId) => unwrap(api().exportCancel(jobId)),
  exportPickPath: (table, format) => unwrap(api().exportPickPath(table, format)),
  importStart: (req) => startWithCredentials(req.connId, input => unwrap(api().importStart({ ...req, ...input }))),
  importCancel: (jobId) => unwrap(api().importCancel(jobId)),
  importPickPath: () => unwrap(api().importPickPath()),
  importPeek: (filePath, maxRows, opts) => unwrap(api().importPeek(filePath, maxRows, opts)),
  scriptStart: (req) => startWithCredentials(req.connId, input => unwrap(api().scriptStart({ ...req, ...input }))),
  scriptConfirm: (jobId) => unwrap(api().scriptConfirm(jobId)),
  scriptCancel: (jobId) => unwrap(api().scriptCancel(jobId)),
  scriptPickPath: () => unwrap(api().scriptPickPath()),
  onTransferEvent: (kind, cb) =>
    api().on(kind === 'export' ? 'event:export' : kind === 'script' ? 'event:script' : 'event:import', cb),

  historyList: (connId, limit, options) => unwrap(api().historyList(connId, limit, options)),
  historySearch: (keyword, limit) => unwrap(api().historySearch(keyword, limit)),
  historyDelete: (id) => unwrap(api().historyDelete(id)),
  historyStar: (id, starred) => unwrap(api().historyStar(id, starred)),
  snippetList: () => unwrap(api().snippetList()),
  snippetSave: (s) => unwrap(api().snippetSave(s)),

  appGetMode: () => unwrap(api().appGetMode()),
  appDiagnostics: () => unwrap(api().appDiagnostics()),
  secretState: () => unwrap(api().secretState()),
  pickPrivateKey: (connectionName) => unwrap(api().pickPrivateKey(connectionName)),
  saveBinary: (suggestedName, data) => unwrap(api().saveBinary({ suggestedName, data })),
  // T41：SQL 文件（与「执行脚本」是两条链路：这里只读写文件，不执行任何语句）
  sqlFilePick: () => unwrap(api().sqlFilePick()),
  sqlFileRead: (path) => unwrap(api().sqlFileRead(path)),
  sqlFileSave: (req) => unwrap(api().sqlFileSave(req)),
  // P2-18j：连接配置的导入/导出（只搬字节，格式校验在渲染层 connectionBundle.ts）
  connBundlePick: () => unwrap(api().connBundlePick()),
  connBundleSave: (suggestedName, text) => unwrap(api().connBundleSave({ suggestedName, text })),
  // 推送通道：连接状态（D1 断线横幅的信号源）。
  // ⚠️ 字符串与 ipc-channels.ts 的 EVENT_CONN_STATE_CHANNEL 同值——
  //    渲染层不能 value-import shared 的实现（会把 electron 拖进 bundle），所以这里用字面量
  onConnState: (cb) => api().on('event:connState', cb as (p: unknown) => void),
  // v0.6.0：schema 后台刷新推送（同上，字面量而非 value-import shared）
  onSchema: (cb) => api().on('event:schema', cb as (p: unknown) => void),

  // V21：手动检查更新（不 unwrap：开发态是正常结论，不是异常）
  appCheckUpdate: async () => {
    const r = await api().appCheckUpdate();
    if (r.ok) return r.data;
    throw Object.assign(new Error(r.error.message), { code: r.error.code });
  },

  // V23：不 unwrap —— 失败原因要原样交给 toast（见 Backend 接口注释）
  openWindowInNew: async (req) => {
    const r = await api().openWindowInNew(req);
    return r.ok ? { ok: true, message: null } : { ok: false, message: r.error.message };
  },
};

/** 按环境挑后端：有 IPC 用真的，否则降级 demo */
export function pickBackend(): Backend {
  return hasIpc() ? ipcBackend : demoBackend;
}

// ---------- demo 后端（浏览器 dev 用） ----------

/**
 * V6：demo 模式下也要**真的改内存历史列表** —— 否则 UI 里删/星标完看不到变化，
 * 而这类"操作后不刷新"的 bug 恰恰最常见（与 connSave 的 demo 实现同思路）。
 *
 * 预置几条历史供 e2e:ui 断言删除/星标/过滤；写入用自增 id。
 */
const demoHistory = (() => {
  let seq = 1;
  const rows: HistoryEntry[] = [
    { id: seq++, connectionId: 'c1', database: 'demo', sql: 'SELECT * FROM users LIMIT 50', success: true, error: null, durationMs: 12, rowCount: 50, executedAt: Date.now() - 3000, starred: false },
    { id: seq++, connectionId: 'c1', database: 'demo', sql: 'SELECT COUNT(*) FROM order_items', success: true, error: null, durationMs: 34, rowCount: 1, executedAt: Date.now() - 2000, starred: false },
    { id: seq++, connectionId: 'c1', database: 'demo', sql: 'SELCT * FROM users', success: false, error: 'You have an error in your SQL syntax', durationMs: 3, rowCount: 0, executedAt: Date.now() - 1000, starred: false },
  ];
  // 星标优先、其次时间倒序（与 core-history 的 SQL ORDER BY 同口径）
  const sort = () =>
    [...rows].sort((a, b) => (Number(b.starred) - Number(a.starred)) || (b.executedAt - a.executedAt));
  return {
    list(connId: string | null, limit: number, options?: HistoryListOptions): HistoryEntry[] {
      const keyword = options?.keyword?.trim().toLowerCase() ?? '';
      return rows.filter((entry) =>
        (!connId || entry.connectionId === connId) &&
        (options?.success === undefined || entry.success === options.success) &&
        (options?.starred === undefined || entry.starred === options.starred) &&
        entry.sql.toLowerCase().includes(keyword),
      ).sort((a, b) =>
        (options?.chronological ? 0 : Number(b.starred) - Number(a.starred)) ||
        b.executedAt - a.executedAt || (b.id ?? 0) - (a.id ?? 0),
      ).slice(0, limit);
    },
    search(keyword: string, limit: number): HistoryEntry[] {
      const k = keyword.toLowerCase();
      return sort().filter((r) => r.sql.toLowerCase().includes(k)).slice(0, limit);
    },
    remove(id: number): boolean {
      const i = rows.findIndex((r) => r.id === id);
      if (i < 0) return false;
      rows.splice(i, 1);
      return true;
    },
    star(id: number, starred: boolean): boolean {
      const r = rows.find((x) => x.id === id);
      if (!r) return false;
      r.starred = starred;
      return true;
    },
  };
})();

/**
 * v0.6.0：demo 片段存储（内存）。
 * key = `连接\x00库\x00名称`，与主进程 HistoryStore 的「库内唯一」语义对齐。
 */
const demoSnippets = new Map<string, Snippet>();

/**
 * P2-18h：demo 后端的"一次性故障"开关（见 queryRun 里的哨兵说明）。
 *
 * 用模块级可变标记而不是请求参数：真实数据库的"这条语句这次失败、下次成功"
 * 也是服务端状态（比如锁等待/列刚被别人删掉），front 端无从预知。
 */
let demoFailUsed = false;

/**
 * 0.7.3：demo 侧的库结构（可被 DDL 改动）。
 *
 * 🔴 为什么 demo 也必须"真的改"：建库/删库/改名/复制表这几个入口的验收点，
 *    有一半在**刷新后的树**上（新库出现、旧库消失、表改名）。如果 demo 恒返回
 *    `DEMO_DATABASES`，浏览器模式下这些断言全部是假绿 —— 界面看起来对，
 *    只是因为演示数据从来没变过。
 *
 * 🔴 每次改动都产出**新数组**（不改原数组元素）：App 的 `treeRoots` 是 useMemo，
 *    依赖的是 `schemas[connId]` 的引用；原地 push 会让引用不变 → 树不重建 →
 *    "建库成功但树没反应"（正是本轮要修的那类 bug）。
 */
let demoDatabases: DatabaseMeta[] = DEMO_DATABASES.map((d) => ({ ...d, tables: [...d.tables] }));
const demoSchemaTimes = new Map(DEMO_CONNECTIONS.map(({ id }) => [id, Date.now()]));
const demoDisconnected = new Set<string>();
const demoCurrentDatabases = new Map<string, string | null>();

function demoTable(database: string, table: string) {
  return demoDatabases.find((db) => db.name === database)?.tables.find((meta) => meta.name === table);
}

const DEMO_FALLBACK_ROWS = 50_000;
function demoRowCount(database: string, table: string): number {
  return demoTable(database, table)?.estimatedRows ?? DEMO_FALLBACK_ROWS;
}

/** 反引号里的标识符（`` 转 `` `` 的转义还原） */
function demoUnquoteIdent(raw: string): string {
  const s = raw.trim();
  if (s.startsWith('`') && s.endsWith('`')) return s.slice(1, -1).replace(/``/g, '`');
  return s;
}

/**
 * 把一条 DDL 作用到 demo 结构上（只覆盖 0.7.3 入口会发的形态）。
 *
 * 判不出来就**什么都不做**：demo 的职责是让 UI 闭环可见，不是当 SQL 引擎 ——
 * 宁可没效果，也不要在演示数据上做半吊子的语句解释。
 */
function demoApplyDdl(sql: string): void {
  const text = sql.trim().replace(/;\s*$/, '');

  const createDb = /^CREATE\s+DATABASE\s+(`(?:[^`]|``)+`|\S+)/i.exec(text);
  if (createDb) {
    const name = demoUnquoteIdent(createDb[1]);
    if (demoDatabases.some((d) => d.name === name)) throw new Error(`Can't create database '${name}'; database exists`);
    const charset = /\bCHARACTER\s+SET\s+([A-Za-z0-9_]+)/i.exec(text)?.[1] ?? 'utf8mb4';
    const collation = /\bCOLLATE\s+([A-Za-z0-9_]+)/i.exec(text)?.[1] ?? 'utf8mb4_general_ci';
    demoDatabases = [...demoDatabases, { name, charset, collation, tables: [] }];
    return;
  }

  const dropDb = /^DROP\s+(?:DATABASE|SCHEMA)\s+(?:IF\s+EXISTS\s+)?(`(?:[^`]|``)+`|\S+)/i.exec(text);
  if (dropDb) {
    const name = demoUnquoteIdent(dropDb[1]);
    if (!demoDatabases.some((d) => d.name === name)) throw new Error(`Can't drop database '${name}'; database doesn't exist`);
    demoDatabases = demoDatabases.filter((d) => d.name !== name);
    return;
  }

  const rename = /^RENAME\s+TABLE\s+(`[^`]+`)\s*\.\s*(`[^`]+`)\s+TO\s+(`[^`]+`)\s*\.\s*(`[^`]+`)$/i.exec(text);
  if (rename) {
    const [, dbRaw, fromRaw, toDbRaw, toRaw] = rename;
    const db = demoUnquoteIdent(dbRaw);
    const from = demoUnquoteIdent(fromRaw);
    const toDb = demoUnquoteIdent(toDbRaw);
    const to = demoUnquoteIdent(toRaw);
    const source = demoDatabases.find((d) => d.name === db);
    const target = demoDatabases.find((d) => d.name === toDb);
    if (!source || !target) throw new Error('表所在库不存在');
    const idx = source.tables.findIndex((t) => t.name === from);
    if (idx < 0) throw new Error(`Table '${db}.${from}' doesn't exist`);
    if (target.tables.some((t) => t.name === to)) throw new Error(`Table '${toDb}.${to}' already exists`);
    const moved = { ...source.tables[idx], name: to };
    demoDatabases = demoDatabases.map((d) => {
      if (d.name === db && d.name === toDb) {
        return { ...d, tables: d.tables.map((t, i) => (i === idx ? moved : t)) };
      }
      if (d.name === db) return { ...d, tables: d.tables.filter((_, i) => i !== idx) };
      if (d.name === toDb) return { ...d, tables: [...d.tables, moved] };
      return d;
    });
    return;
  }

  // CREATE TABLE … LIKE（复制表第一步）：把源表元数据克隆一份，名字换成目标名
  const like = /^CREATE\s+TABLE\s+(`[^`]+`)\s*\.\s*(`[^`]+`)\s+LIKE\s+(`[^`]+`)\s*\.\s*(`[^`]+`)$/i.exec(text);
  if (like) {
    const [, toDbRaw, toRaw, fromDbRaw, fromRaw] = like;
    const toDb = demoUnquoteIdent(toDbRaw);
    const to = demoUnquoteIdent(toRaw);
    const fromDb = demoUnquoteIdent(fromDbRaw);
    const from = demoUnquoteIdent(fromRaw);
    const source = demoDatabases.find((d) => d.name === fromDb)?.tables.find((t) => t.name === from);
    if (!source) throw new Error(`Table '${fromDb}.${from}' doesn't exist`);
    demoDatabases = demoDatabases.map((d) =>
      d.name === toDb ? { ...d, tables: [...d.tables, { ...source, name: to, estimatedRows: 0 }] } : d,
    );
  }
  // INSERT … SELECT / OPTIMIZE|ANALYZE|CHECK TABLE：demo 里没有数据可言，不产生结构变化
}

const demoPg = postgresDemo((id) => DEMO_CONNECTIONS.find((connection) => connection.id === id));
const demoRedis = redisDemo((id) => DEMO_CONNECTIONS.find((connection) => connection.id === id));

const demoBackend: Backend = {
  kind: 'demo',
  ...demoRedis.backend,
  ...mongoDemo((id) => DEMO_CONNECTIONS.some((connection) => connection.id === id && connection.type === 'mongodb') && !demoDisconnected.has(id)),

  /**
   * 🔴 每次都要返回**新对象/新数组**（与真 IPC 一致）。
   *
   * demo 里 `DEMO_CONNECTIONS` 是可变的内存源：如果直接把同一个数组/同一个
   * 连接对象交给 React，`setConnections(sameRef)` 会被判定为「状态没变」而不
   * 重渲染；而 `readOnlyConns` 这类 useMemo 也会因为依赖引用没变而**继续返回
   * 旧映射**。现象：命令面板切了只读、连接配置真的改了，但界面里的只读状态
   * 一直是旧的（e2e T49-3 就是这么红的）。
   */
  connList: async () => ({
    connections: DEMO_CONNECTIONS.map((c) => ({ ...c })),
    states: Object.fromEntries(DEMO_CONNECTIONS.map((c) => [c.id, {
      state: demoDisconnected.has(c.id) ? 'idle' as const : 'connected' as const, lastError: null,
      redisCatalog: c.type === 'redis' && !demoDisconnected.has(c.id) ? { count: DEMO_REDIS_DB_COUNT } : undefined,
    }])),
    schemas: Object.fromEntries([...demoSchemaTimes.keys()].map((id) => [id, demoDatabases])),
    capturedAt: Object.fromEntries(demoSchemaTimes),
    stale: {},
    secret: { available: true, reason: null },
  }),

  connConnect: async (id) => {
    const type = DEMO_CONNECTIONS.find((c) => c.id === id)?.type;
    if (type === 'mongodb') {
      demoDisconnected.delete(id);
      return { state: 'connected', serverVersion: DEMO_MONGO_VERSION, elapsedMs: 1, mongoRole: 'standalone' };
    }
    if (type === 'redis') {
      const result = demoRedis.connect(id);
      demoDisconnected.delete(id);
      return result;
    }
    if (type === 'postgresql') {
      const result = demoPg.connect(id);
      demoDisconnected.delete(id);
      return result;
    }
    if (demoDisconnected.delete(id)) demoCurrentDatabases.delete(id);
    return { state: 'connected' as const, serverVersion: '8.4.0-demo', elapsedMs: 3 };
  },
  connDisconnect: async (id) => { demoPg.disconnect(id); demoRedis.clearPlans(id); demoDisconnected.add(id); },
  connTest: async ({ config }) => config.type === 'postgresql'
    ? { ok: true, serverVersion: DEMO_PG_VERSION, elapsedMs: 1, message: null }
    : config.type === 'mongodb' ? { ok: true, serverVersion: DEMO_MONGO_VERSION, elapsedMs: 1, message: null }
    : config.type === 'redis' ? { ok: true, serverVersion: DEMO_REDIS_VERSION, elapsedMs: 1, message: null }
      : { ok: true, serverVersion: '8.4.0-demo', elapsedMs: 3, message: null },
  /**
   * demo 下也要**真的改内存列表** —— 否则 UI 里保存完看不到新连接，
   * 而这类"保存后不刷新"的 bug 恰恰是最常见的。
   * 与其让用户先接上主进程才能发现，不如 demo 模式就把闭环补齐。
   */
  connSave: async (input) => {
    const cfg: ConnectionConfig = input.config?.id
      ? { ...input.config }
      : { ...input.config, id: `demo-${Date.now().toString(36)}` };
    /**
     * 与主进程的 `stripSecrets()` 对齐：存过密码只回 `''` 占位符。
     *
     * 🔴 少了这一步，「已保存」占位在 demo 下永远不出现 —— 而 e2e:ui 恰好跑在
     *    demo 后端上，P1-8（创建副本沿用密码）的断言会退化成恒假，
     *    或者反过来把坏实现放过去。demo 可以简化行为，但不能改变契约。
     */
    const idx = DEMO_CONNECTIONS.findIndex((c) => c.id === cfg.id);
    const previous = DEMO_CONNECTIONS[idx];
    const secretBase = previous ?? DEMO_CONNECTIONS.find(({ id }) => id === input.copySecretsFrom);
    const dbChanged = secretBase && databaseAuthTargetChanged(secretBase, cfg);
    const sshBase = secretBase && !sshAuthTargetChanged(secretBase, cfg) ? secretBase.ssh : undefined;
    cfg.promptEveryTime = input.promptEveryTime || !!(dbChanged && !input.password);
    const noAuth = cfg.type === 'redis' && cfg.redisAuth === 'none' || cfg.type === 'mongodb' && cfg.mongoAuth === 'none';
    if (noAuth) cfg.promptEveryTime = false;
    cfg.passwordEnc = noAuth ? null : cfg.promptEveryTime ? null : input.password === undefined ? secretBase?.passwordEnc ?? null : input.password ? '' : null;
    cfg.ssh = { ...cfg.ssh,
      passwordEnc: input.sshPassword === undefined ? sshBase?.passwordEnc ?? null : input.sshPassword ? '' : null,
      passphraseEnc: input.passphrase === undefined ? sshBase?.passphraseEnc ?? null : input.passphrase ? '' : null,
    };
    if (previous && connectionTargetChanged(previous, cfg)) {
      demoDisconnected.add(cfg.id);
      demoSchemaTimes.delete(cfg.id);
      demoPg.disconnect(cfg.id);
      demoPg.forget(cfg.id);
      demoRedis.forget(cfg.id);
    }
    if (previous && previous.readOnly !== cfg.readOnly) { demoPg.clearPlans(cfg.id); demoRedis.clearPlans(cfg.id); }
    if (!previous && cfg.type !== 'mysql') demoDisconnected.add(cfg.id);
    if (idx >= 0) DEMO_CONNECTIONS[idx] = cfg;
    else DEMO_CONNECTIONS.push(cfg);
    return cfg;
  },

  pgCatalog: async (id) => demoPg.catalog(id),
  pgSwitchDatabase: async (id, database) => {
    if (!demoPg.catalog(id).databases.includes(database)) throw new Error('找不到 PostgreSQL 演示库');
    return demoPg.connect(id, database);
  },
  pgOpenTable: async (req) => demoPg.openTable(req),
  pgObjectInfo: async (req) => demoPg.objectInfo(req),
  pgForeignKeys: async () => ({ outgoing: [], incoming: [] }),
  pgRunQuery: async (req) => demoPg.runQuery(req),
  pgPrepareMutation: async (req) => demoPg.prepare(req),
  pgConfirmMutation: async (planId) => demoPg.confirm(planId),
  pgDiscardMutation: async (planId) => demoPg.discard(planId),
  connDelete: async (id) => {
    const idx = DEMO_CONNECTIONS.findIndex((c) => c.id === id);
    if (idx >= 0) DEMO_CONNECTIONS.splice(idx, 1);
    demoSchemaTimes.delete(id);
    demoDisconnected.delete(id);
    demoCurrentDatabases.delete(id);
    demoPg.disconnect(id);
    demoPg.forget(id);
    demoRedis.forget(id);
    return idx >= 0;
  },

  schemaGet: async (connId) => {
    // 首连也要登记快照，否则下次 connList 会把这条连接刚展开的库表清空。
    const capturedAt = demoSchemaTimes.get(connId) ?? Date.now();
    demoSchemaTimes.set(connId, capturedAt);
    return { databases: demoDatabases, capturedAt };
  },
  schemaRefresh: async (connId) => {
    const capturedAt = Date.now();
    demoSchemaTimes.set(connId, capturedAt);
    return { databases: demoDatabases, capturedAt };
  },
  schemaGetTable: async (connId, database, table, options) => ({
    database,
    // 🔴 宽表必须返回它自己的元数据：若退回 DEMO_TABLE_META（7 列），
    //    payload（40 列）与 TableMeta 不匹配 → columns[39] 读到空 reader，
    //    值全 null 却**不报错**（最难查的假绿）
    table: demoTable(database, table) ?? (
      table === DEMO_WIDE_TABLE_NAME
        ? DEMO_WIDE_TABLE_META
        : { ...DEMO_TABLE_META, name: table }),
    fromCache: false,
    capturedAt: options?.scope === 'table' ? Date.now() : demoSchemaTimes.get(connId) ?? null,
  }),
  schemaSearchColumn: async () => [],

  /**
   * demo：对象定义。
   *
   * 表/例程给占位文本（SHOW CREATE 在浏览器不可用）；**视图给真实形态的
   * `SHOW CREATE VIEW` 原文** —— 0.7.3 的「改定义（CREATE OR REPLACE）」
   * 要对这段文本做改写，占位注释会被如实拒绝（toCreateOrReplaceView 返回 null），
   * 那样 e2e 只能验到降级路径、验不到真正要保的那条。
   * 这里刻意保留 `ALGORITHM=… DEFINER=… SQL SECURITY …` 修饰子句：
   * 真机上 90% 的视图定义都长这样，改写必须在 `CREATE` token 上插，而不是插在 VIEW 前。
   */
  schemaGetObjectDdl: async (req) => ({
    kind: req.kind,
    name: req.name,
    database: req.database,
    ddl:
      req.kind === 'view'
        ? `CREATE ALGORITHM=UNDEFINED DEFINER=\`demo\`@\`%\` SQL SECURITY DEFINER VIEW \`${req.database}\`.\`${req.name}\` AS select 1 AS \`col1\``
        : `-- demo 模式：${req.kind} ${req.database}.${req.name} 的定义\nSHOW CREATE 在浏览器 demo 下不可用`,
  }),
  schemaGetTableInfo: async (req) => ({
    engine: 'InnoDB',
    rowsEstimate: demoRowCount(req.database, req.table),
    dataLength: 16_777_216,
    indexLength: 1_048_576,
    charset: 'utf8mb4',
    collation: 'utf8mb4_0900_ai_ci',
    comment: null,
    createTime: new Date().toISOString(),
    autoIncrement: demoRowCount(req.database, req.table) + 1,
    indexes: [
      { name: 'PRIMARY', unique: true, kind: 'primary', type: 'BTREE', columns: ['id'] },
      { name: 'idx_name', unique: false, kind: 'index', type: 'BTREE', columns: ['name'] },
    ],
  }),

  /**
   * V9：demo 外键。
   *
   * 明细按订单号关联订单，订单按 `user_id → user.id`（demo 数据里 user_id 真实存在，
   * 值域 1000~1899）。刻意不给每张表都配：e2e 要能断言
   * 「有外键的表画链接、没有的表不画」两种形态。
   */
  schemaGetForeignKeys: async (_req) => {
    if (_req.database === 'order_db' && _req.table === 'order_item') return [{
      constraintName: 'fk_order_item_order', columns: ['order_no'], referencedDatabase: 'order_db',
      referencedTable: 'order', referencedColumns: ['order_no'], onDelete: 'RESTRICT', onUpdate: 'CASCADE',
    }];
    if (_req.table !== 'order') return [];
    return [
      {
        constraintName: 'fk_order_user',
        columns: ['user_id'],
        referencedDatabase: _req.database,
        referencedTable: 'user',
        referencedColumns: ['id'],
        onDelete: 'RESTRICT',
        onUpdate: 'CASCADE',
      },
    ];
  },

  schemaGetReferencingForeignKeys: async (req) => {
    if (req.database !== 'order_db') return [];
    if (req.table === 'order') return [{
      database: 'order_db', table: 'order_item', constraintName: 'fk_order_item_order',
      columns: ['order_no'], referencedColumns: ['order_no'],
    }];
    if (req.table === 'user') return [{
      database: 'order_db', table: 'order', constraintName: 'fk_order_user',
      columns: ['user_id'], referencedColumns: ['id'],
    }];
    return [];
  },

  /**
   * V9：demo 候选值。与 buildDemoPayload 的订单号和用户编号生成规则同源。
   */
  schemaGetReferencedValues: async (req) => {
    const limit = Math.max(1, Math.min(500, Math.floor(req.limit ?? 200)));
    if (!Number.isFinite(limit) || (req.keyword != null && typeof req.keyword !== 'string')) {
      return { items: [], truncated: false };
    }
    const kw = (req.keyword ?? '').trim();
    let items: { value: string; label: string }[];
    if (req.database === 'order_db' && req.table === 'order' && req.valueColumn === 'order_no') {
      items = demoOrderCandidates(demoRowCount(req.database, req.table), kw, limit + 1);
    } else {
      items = [];
      for (let i = 0; i < DEMO_ORDER_USERS.count && items.length <= limit; i++) {
        const id = DEMO_ORDER_USERS.first + i;
        const label = `用户 ${id}`;
        if (kw && !String(id).includes(kw) && !label.includes(kw)) continue;
        items.push({ value: String(id), label });
      }
    }
    const truncated = items.length > limit;
    return { items: truncated ? items.slice(0, limit) : items, truncated };
  },

  queryRun: async (req) => {
    /**
     * P2-18h e2e 接缝：**demo 后端没有真库，造不出"第 2 条语句失败"**。
     *
     * 「多语句中途失败 → 从失败处继续 / 全部停止」这条链路的危险部分恰好只在
     * 失败时才走到（续跑的下标、已成功语句是否会被重跑）。不做注入的话，这段
     * 代码在门禁里永远是"跑不到的行"，只能靠人工点 —— 而人工点不出来
     * 「第一条失败、第二条成功」这种顺序。
     *
     * 所以给 demo 加一个哨兵：SQL 里带 `__dbstudio_demo_fail__` 就抛一次
     * （`once` 变体只抛第一次，用来验证"继续之后确实能跑完"）。
     * 只影响纯浏览器 demo；真链路走主进程 mysql，主进程侧没有任何标记逻辑。
     */
    const DEMO_FAIL_MARK = '__dbstudio_demo_fail__';
    const DEMO_FAIL_ONCE_MARK = '__dbstudio_demo_fail_once__';
    if (req.sql.includes(DEMO_FAIL_MARK) || req.sql.includes(DEMO_FAIL_ONCE_MARK)) {
      const once = req.sql.includes(DEMO_FAIL_ONCE_MARK) && !demoFailUsed;
      if (!req.sql.includes(DEMO_FAIL_ONCE_MARK) || once) {
        demoFailUsed = true;
        throw new Error(
          `ER_BAD_FIELD_ERROR: Unknown column '${req.sql.includes(DEMO_FAIL_ONCE_MARK) ? DEMO_FAIL_ONCE_MARK : DEMO_FAIL_MARK}' in 'field list'`,
        );
      }
    }
    /**
     * 0.7.1：demo 也要按语句类型分流 —— 早先恒返回 2000 行结果集，
     * 于是「执行 UPDATE 应显示已修改 N 行」在 demo 上永远是假绿（永远 2000 行）。
     *
     * ⚠️ 这里用前缀正则而不是 core-sql-guard 的 AST：渲染层不该为了 demo
     *    把 node-sql-parser 打进首屏 bundle（S2 预算）。真链路的判据仍是 AST，
     *    demo 只需要覆盖 e2e 用到的常见语句。
     */
    const kind = demoStatementKind(req.sql);
    const currentDatabase = databaseSelectedByUse(req.sql) ?? req.database ?? demoCurrentDatabases.get(req.connId) ?? null;
    demoCurrentDatabases.set(req.connId, currentDatabase);
    if (kind === 'select') {
      const databaseOnly = /^\s*SELECT\s+DATABASE\s*\(\s*\)\s*;?\s*$/i.test(req.sql);
      const rowCount = databaseOnly ? 1 : 2000;
      return {
        payload: databaseOnly ? encodeColumnar([[currentDatabase]], ['DATABASE()']) : buildDemoPayload(rowCount),
        elapsedMs: 4,
        rowCount,
        affectedRows: rowCount,
        insertId: null,
        statementKind: 'select' as const,
        info: null,
        warnings: 0,
        cancelled: false,
        truncated: false,
        queryId: 'demo-query',
        currentDatabase,
      };
    }
    return {
      payload: buildDemoEmptyPayload(),
      elapsedMs: 3,
      rowCount: 0,
      affectedRows: DEMO_AFFECTED[kind],
      insertId: kind === 'insert' ? 5001 : null,
      statementKind: kind,
      info: kind === 'update' ? 'Rows matched: 5  Changed: 3  Warnings: 0' : null,
      warnings: 0,
      cancelled: false,
      truncated: false,
      queryId: 'demo-query',
      currentDatabase,
    };
  },
  queryOpenTable: async (req) => {
    // 只处理生成器能直接定位的单项条件。缺失或无效的参数保留空页列定义。
    const byOrderNo = req.database === 'order_db' && (req.table === 'order' || req.table === 'order_item')
      && req.where === '`order_no` = ?';
    const table = demoTable(req.database, req.table);
    const rows = table?.estimatedRows ?? DEMO_FALLBACK_ROWS;
    const hasStatus = table?.columns === DEMO_TABLE_META.columns;
    const value = Array.isArray(req.whereParams) && req.whereParams.length === 1 ? req.whereParams[0] : null;
    let sourceOffset: number | null = 0;
    let status: ReturnType<typeof demoStatusRows> = null;
    let total = rows;
    let stride = 1;
    if (byOrderNo || req.where === '`id` = ?') {
      sourceOffset = byOrderNo ? demoOrderOffset(value, rows) : demoIdOffset(value, rows);
      total = Number(sourceOffset !== null);
    } else if (req.database === 'order_db' && req.table === 'order' && req.where === '`user_id` = ?') {
      // 每个周期同一用户恰有一张订单，末尾不足一周期时只有靠前的用户有订单。
      stride = DEMO_ORDER_USERS.count;
      sourceOffset = demoIdOffset(value, stride, DEMO_ORDER_USERS.first);
      total = sourceOffset === null ? 0 : Math.max(0, Math.ceil((rows - sourceOffset) / stride));
    } else if (req.where) {
      const range = table?.columns[0]?.name === 'id' && demoIdRange(req.where, req.whereParams, rows);
      if (range) {
        sourceOffset = range.start;
        total = range.total;
      } else if (hasStatus) {
        // 只有共享订单生成器的五张演示表具有该状态列。
        status = demoStatusRows(req.where, req.whereParams, rows);
        if (status) total = status.total;
      }
    }
    const pageOffset = Math.max(0, req.offset ?? 0);
    const remaining = Math.max(0, total - pageOffset);
    const count = Math.min(remaining, req.limit ?? 3000);
    // id 是连续且唯一的主键。先从匹配区间的末端定位降序页，再按原行号只生成这一页。
    const first = req.orderBy?.[0];
    const descending = first?.column === 'id' && first.direction === 'DESC';
    const start = (sourceOffset ?? 0) + (descending ? remaining - 1 : pageOffset) * stride;
    const direction = descending ? -1 : 1;
    let payload;
    if (req.table === DEMO_WIDE_TABLE_NAME) {
      payload = buildDemoWidePayload(count, start, direction);
    } else if (hasStatus && first?.column === 'status') {
      const second = req.orderBy?.[1];
      const ordered = demoStatusOrder(
        { start: sourceOffset ?? 0, stride, total, offsets: status?.offsets },
        first.direction === 'DESC', second?.column === 'id' && second.direction === 'DESC',
      );
      payload = buildDemoPayload(count, pageOffset, 1, ordered);
    } else {
      payload = buildDemoPayload(count, start, direction * stride, status?.sourceIndex);
    }
    return {
      payload,
      elapsedMs: 8,
      rowCount: count,
      affectedRows: count,
      insertId: null,
      statementKind: 'select' as const,
      info: null,
      warnings: 0,
      cancelled: false,
      truncated: false,
      hasMore: remaining > count,
      queryId: 'demo-query',
    };
  },
  queryCountTable: async () => { throw new Error('演示模式没有服务端精确计数'); },
  queryCancel: async () => true,

  mutationApply: async (req) => {
    // 0.7.3：DDL 在 demo 里真的改结构，刷新后的树才是可信证据
    if (req.mode === 'ddl') for (const st of req.statements) demoApplyDdl(st.sql);
    return {
      affected: req.statements.length,
      elapsedMs: 5,
      insertIds: req.statements.map(() => null),
      outcome: 'ok' as const,
      conflicts: [],
      committed: true,
    };
  },

  // demo：导出/导入模拟（浏览器 dev 模式下至少 UI 流程可走）
  exportStart: async () => ({ jobId: `demo-export-${Date.now()}` }),
  exportSnapshotWrite: async () => undefined,
  exportCancel: async () => true,
  exportPickPath: async () => null,
  importStart: async (req) => {
    if (/\.xls$/i.test(req.filePath)) throw new Error('不支持 .xls，请另存为 .xlsx 或 CSV 后导入');
    if ((req.retryRows != null || req.sourceVersion !== undefined) && req.sourceVersion !== 'demo-source-v1') {
      throw Object.assign(new Error('源文件版本已变化，请重新预检'), { code: 'SOURCE_CHANGED' });
    }
    return { jobId: `demo-import-${Date.now()}` };
  },
  importCancel: async () => true,
  importPickPath: async () => null,
  // demo 没有文件系统：按用户选的编码/分隔符回一个空预览（UI 流程照常可走）
  importPeek: async (filePath, _maxRows, opts) => {
    if (/\.xls$/i.test(filePath)) throw new Error('不支持 .xls，请另存为 .xlsx 或 CSV 后导入');
    return { rows: [], delimiter: opts?.delimiter || ',', format: 'csv', encoding: opts?.encoding ?? 'utf8', bom: false,
      sourceVersion: 'demo-source-v1' };
  },
  // 脚本执行：demo 下没有真库也没有 worker，pickPath 返回 null 走不到 start，
  // 但接口必须齐全 —— 与导入 pickPath 的降级口径一致
  scriptStart: async () => ({ jobId: `demo-script-${Date.now()}` }),
  scriptConfirm: async () => true,
  scriptCancel: async () => true,
  scriptPickPath: async () => null,
  onTransferEvent: () => () => {},

  historyList: async (connId, limit, options) => demoHistory.list(connId, limit ?? 200, options),
  historySearch: async (keyword, limit) => demoHistory.search(keyword, limit ?? 100),
  historyDelete: async (id) => demoHistory.remove(id),
  historyStar: async (id, starred) => demoHistory.star(id, starred),
/**
   * v0.6.0：demo 后端**真的存**片段。
   *
   * 🔴 原来这里是 `snippetList: async () => []` —— 永远返空。
   *    后果不是"demo 里收藏不好用"，而是：任何靠 snippetList 验证的功能
   *    （保存后能在列表里看到、⌘K 能搜到）在浏览器 dev 模式下**静默失效**，
   *    门禁全绿、真机却是另一条路径。替身必须实现被测功能，不能返回空数组糊过去。
   *
   * 语义与主进程 HistoryStore 对齐：同一 (connectionId, database) 内同名即覆盖。
   */
  snippetList: async () => [...demoSnippets.values()],
  snippetSave: async (s) => {
    const connectionId = s.connectionId ?? '';
    const database = s.database ?? '';
    const key = `${connectionId}\u0000${database}\u0000${s.name}`;
    const prev = demoSnippets.get(key);
    const row = {
      id: prev?.id ?? Date.now() + demoSnippets.size,
      connectionId,
      database,
      name: s.name,
      sql: s.sql,
      description: s.description ?? null,
      createdAt: prev?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    };
    demoSnippets.set(key, row);
    return row;
  },

  appGetMode: async () => ({ mode: 'css' as const, reason: 'demo 模式（非 Electron）' }),
  appDiagnostics: async () => ({
    fps: null,
    memMb: null,
    runningQueries: 0,
    liveConnections: 0,
    darwinMajor: null,
  }),
  secretState: async () => ({ mode: 'unavailable' as const, available: false, reason: 'demo 模式' }),

  // demo 下没有主进程 dialog：返回 null 表示"取消选择"，
  // 不能返回假路径让用户以为选成功了
  pickPrivateKey: async () => null,
  saveBinary: async () => null,
  /**
   * T41：demo（浏览器）模式没有主进程文件系统 —— **明确说做不到**，
   * 而不是返回一个假路径或假成功（那会让用户以为文件已经存盘了）。
   * 与 pickPrivateKey / saveBinary 的降级口径一致：读写都必须是真的。
   */
  sqlFilePick: async () => null,
  sqlFileRead: async () => {
    throw new Error('浏览器演示模式没有本地文件系统，打开/保存 SQL 文件需要桌面应用环境');
  },
  sqlFileSave: async () => {
    throw new Error('浏览器演示模式没有本地文件系统，打开/保存 SQL 文件需要桌面应用环境');
  },
  /**
   * P2-18j：demo 侧同样**明确说做不到**。
   *
   * 这里刻意让 pick 抛错而不是返回 null —— null 的语义是"用户取消了"，
   * 用户点了「导入」却什么都没有发生，是最难自查的那类静默。
   */
  connBundlePick: async () => {
    throw new Error('浏览器演示模式没有本地文件系统，导入连接需要桌面应用环境');
  },
  connBundleSave: async () => {
    throw new Error('浏览器演示模式没有本地文件系统，导出连接需要桌面应用环境');
  },
  onConnState: () => () => {},
  onSchema: () => () => {},

  // V21：demo 模式没有打包产物也没有发布通道 —— 明确说明，不给假结论
  appCheckUpdate: async () => ({
    currentVersion: 'demo',
    latestVersion: null,
    hasUpdate: false,
    message: '浏览器演示模式不检查更新（仅打包产物参与）',
    available: false,
  }),

  // V23：demo 模式没有多窗口（一个浏览器页面就是一个窗口）——
  // 返回失败原因而不是静默成功，UI 会把它 toast 出来
  openWindowInNew: async () => ({ ok: false, message: '多窗口需要桌面应用环境（当前是浏览器演示模式）' }),
};
