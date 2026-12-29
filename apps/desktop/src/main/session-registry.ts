/**
 * 活动会话注册表 —— 主进程唯一的"活连接"持有者。
 *
 * 职责边界：
 *  - 持有 MySqlDriver 实例（驱动是重资源，必须集中管理，不能每个查询建一次）
 *  - 持有 ConnectionRuntime 状态机（连接中/忙碌/断线重连）
 *  - 持有该连接的 schema 快照（磁盘缓存 + 内存）
 *  - 执行查询并把结果编码成列式载荷
 *  - 执行写操作（mutation），**必须**经过只读守卫
 *
 * 刻意做成可注入驱动的形态（`DriverFactory`），这样单测能用替身驱动跑通
 * 整条链路，不必起真实 MySQL 或 Electron。真库验证交给 scripts/e2e-*.mjs。
 *
 * 关键约束（来自实测与评审，改之前先看清楚）：
 *  - 🔴 只读拦截【只有 AST 白名单算数】。UI 置灰能被快捷键/粘贴绕过。
 *     这里的 `checkReadOnly()` 是唯一安全层，UI 那层只是提示。
 *  - 🔴 排序必须在服务端执行（R10 副作用：BIGINT 也返回字符串，客户端排不准）。
 *  - 🔴 取消走「管理连接 KILL QUERY <id>」，且被 KILL 的查询是 **resolve 不是 reject**
 *     （mysql2 行为），判定取消成功要看「提前返回」，不能看「抛异常」。
 */

import { identifierIssue, quoteIdentifier, quoteQualified } from '@dbstudio/core-sql-ident';
import { randomUUID } from 'node:crypto';
import type { PgDriver } from '@dbstudio/core-driver-postgresql';
import { PgDriverError, listPgDatabases, readPgCatalog } from '@dbstudio/core-driver-postgresql/metadata';
import type { DriverHandshake, RedisCatalog, SessionDriver, TunnelHandle } from '@dbstudio/core-connection';
import { splitStatements } from '@dbstudio/core-sql-editor';
import { createPgDriver } from './pg-driver-factory.js';
import { connectionFailure, type ConnectionStage } from './connection-diagnostics.js';
import { createRedisDriver } from './redis-driver-factory.js';
import { describeRedisError, RedisWorkspaceError } from './redis-errors.js';
import { RedisWorkspace, type RedisContext, type RedisSessionDriver } from './redis-workspace.js';
import { createMongoDriver } from './mongo-driver-factory.js';
import { describeMongoError, MongoWorkspaceError } from './mongo-errors.js';
import { MongoWorkspace, type MongoContext, type MongoSessionDriver } from './mongo-workspace.js';
import type { PgCatalogCache } from './pg-catalog-cache.js';
import { connectionCredentialsChanged, connectionTargetChanged } from '../shared/connection-target.js';
import { buildCopyTableSql, buildRenameTableSql } from '../shared/mysql-object-names.js';
import { logger } from './logger.js';
import { executePgPlan, preparePgPlan, type PgMutationPlan } from './pg-mutation-plan.js';
import {
  buildPgOpenTable, describePgError, pgConnectionLost, pgForeignKeys, pgObjectInfo,
  requirePgDatabase, requirePgRelation, runPgRead,
} from './pg-workspace.js';
import { readFile } from 'node:fs/promises';
import {
  MySqlDriver,
  SHOW_CREATE_DDL_COLUMN,
  buildOpenTableSql,
  DriverError,
  type FieldMeta,
  type QueryRowObserver,
  type MySqlSslOptions,
  type QueryResult,
  type TableInfo,
  type ForeignKeyMeta,
  type ReferencingForeignKeyMeta,
  type ReferencedValueQuery,
  type ReferencedValueLookup,
} from '@dbstudio/core-driver-mysql';
import {
  ConnectionRuntime,
  isMysqlConnectTimeoutMs,
  systemClock,
  DEFAULT_KEEPALIVE_MS,
  shouldKeepAlive,
  keepAliveDead,
  type Clock,
  type ConnectionState,
} from '@dbstudio/core-connection';
import { SchemaCache, type DatabaseMeta, type TableMeta, type ObjectKind } from '@dbstudio/core-schema-cache';
import {
  checkReadOnly,
  checkMutationStatement,
  checkDdlStatement,
  extractSingleTable,
  statementKindOf,
  type StatementKind,
} from '@dbstudio/core-sql-guard';
import { encodeColumnar, MYSQL_FIELD_TYPE as MYSQL, type ColumnarPayload } from '@dbstudio/core-ipc-codec';
import type { ConnectionConfig, SslConfig } from '@dbstudio/core-connection';
import { interpretResult } from '@dbstudio/core-mutation';
import type {
  ConnectionCredentials,
  ForeignKeyDto,
  TableLookupOptions,
  ReferencedValuesDto,
  MutationApplyRequest,
  MutationApplyResult,
  MutationConflict,
  PgCatalogResult,
  PgConfirmMutationResult,
  PgForeignKeysResult,
  PgObjectInfoRequest,
  PgObjectInfoResult,
  PgOpenTableRequest,
  PgOpenTableResult,
  PgPrepareMutationRequest,
  PgPrepareMutationResult,
  PgRunQueryRequest,
  PgTableTarget,
  QueryOutcomeDto,
} from '../shared/ipc-channels.js';
import { matchesCatalogTable, matchesGridTable, schemaShapeChanged, validTableDdlTarget } from './schema-shape.js';
import { databaseSelectedByUse } from '../shared/sql-database.js';
// T44：编码前的硬预算（按字节 + 行数双阈值，实测依据见 scripts/bench-result-memory.mjs）
import { applyResultBudget, createResultCollector } from './result-budget.js';

/** 网格默认加载行数（PRD §6.3.1） */
export const DEFAULT_PAGE_SIZE = 3000;
const STREAM_PREVIEW_ROWS = [128, 512, 2048];
const STREAM_PREVIEW_BYTES = 1024 * 1024;
const STREAM_STOP_TIMEOUT_MS = 3000;

// 驱动缺少字段类型时也会返回 0，不能把它当作旧 DECIMAL 的可靠证据。
const MYSQL_NUMERIC_FIELDS = new Set<number>([
  MYSQL.TINY, MYSQL.SHORT, MYSQL.INT24, MYSQL.LONG, MYSQL.LONGLONG,
  MYSQL.FLOAT, MYSQL.DOUBLE, MYSQL.NEWDECIMAL, MYSQL.BIT,
]);

/** SELECT * 略过隐形列，缓存也可能早于实际结果。按返回列原名提供声明，编码器再检查声明是否为数值类型。 */
function gridColumnTypes(fields: readonly FieldMeta[], columns: TableMeta['columns']) {
  const visible = new Map<string, string>();
  for (const column of columns) {
    if (!column.mysqlInvisible) visible.set(column.name, column.dataType);
  }
  return fields.map((field) => MYSQL_NUMERIC_FIELDS.has(field.type) ? visible.get(field.name) : undefined);
}

function describeFields(fields: readonly FieldMeta[]) {
  return fields.map((f) => ({
    name: f.name,
    typeCode: f.type ?? 0,
    sourceTable: f.sourceTable ?? null,
    sourceDatabase: f.sourceDatabase ?? null,
    sourceColumn: f.sourceColumn ?? null,
  }));
}

function isQueryInterrupted(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const failure = error as { code?: string; errno?: number; fatal?: boolean };
  return !failure.fatal && (failure.code === 'ER_QUERY_INTERRUPTED' || failure.errno === 1317);
}

/** 当前正在跑的查询句柄 */
export interface RunningQuery {
  queryId: string;
  connectionId: string;
  sql: string;
  startedAt: number;
  ownerId?: number;
  cancel(): Promise<boolean>;
  /** 是否被取消（判定成功与否要看这个，不是看有没有抛异常） */
  cancelled: boolean;
}

export interface OpenTableOptions {
  database: string;
  table: string;
  limit?: number;
  offset?: number;
  orderBy?: { column: string; direction: 'ASC' | 'DESC' }[];
  where?: string | null;
  /** 与 where 中 `?` 一一对应；顺序必须在 LIMIT 参数之前 */
  whereParams?: unknown[];
}

type GridTarget = { database: string; table: string; kind?: ObjectKind };

export interface QueryOutcome {
  payload: ColumnarPayload;
  elapsedMs: number;
  /**
   * 结果集行数（`payload` 里的行数）。
   *
   * 🔴 对非 SELECT 语句它**恒为 0**（写操作不返回结果集）—— 要展示影响行数
   *    必须用 `affectedRows`。0.7.0 及以前只有这一个字段，于是 UPDATE 在 UI 上
   *    显示成「返回 0 行」，用户以为没生效。
   */
  rowCount: number;
  /**
   * 0.7.1：OkPacket.affectedRows。
   *
   * 🔴 UPDATE 时是 **匹配行数（matched）**（mysql2 默认 CLIENT_FOUND_ROWS）；
   *    真实变更数在 `info` 的 `Changed:` 里。文案口径见渲染层 resultMessage。
   *    INSERT / DELETE 不受该标志影响，就是插入/删除的行数。
   */
  affectedRows: number;
  /** 0.7.1：INSERT 的自增值；无自增 / 非 INSERT 为 null */
  insertId: number | string | null;
  /** 0.7.1：语句分类，决定 UI 用哪套文案（见 core-sql-guard statementKindOf） */
  statementKind: StatementKind;
  /** 0.7.1：OkPacket.info 原文（含 Rows matched / Changed），无则 null */
  info: string | null;
  /** 0.7.1：服务端告警数 */
  warnings: number;
  /** 是否因取消而提前返回（mysql2 被 KILL 是 resolve，不是 reject） */
  cancelled: boolean;
  /** 是否因结果预算提前结束。 */
  truncated: boolean;
  /** 表浏览是否实际读到了额外一行。 */
  hasMore?: boolean;
  /** 取消句柄 id */
  queryId: string;
  currentDatabase?: string | null;
  /**
   * A12 查询结果写回：单表 SELECT 检测（core-sql-guard extractSingleTable）。
   * 检测通过时渲染层提供「打开可编辑表格」入口；null = 保持只读。
   */
  source?: { database: string | null; table: string } | null;
}

/**
 * 驱动工厂 —— 生产用真 MySqlDriver，测试用替身。
 *
 * ⚠️ 这个接口必须覆盖 registry 用到的【全部】驱动能力。
 * 之前漏了 introspect，只能在 introspect() 里 `as unknown as MySqlDriver`
 * 强转绕过类型检查 —— 结果是替身驱动一跑就炸，而编译器毫无察觉。
 */
export interface DriverLike extends SessionDriver {
  readonly engine?: 'mysql';
  query(sql: string, values?: unknown[]): Promise<QueryResult>;
  queryRows?(sql: string, values: unknown[], observer: QueryRowObserver): Promise<void>;
  /** 元数据 introspect。传 undefined = 自动选库 */
  introspect(schemas?: string[], table?: string): Promise<DatabaseMeta[]>;
  /**
   * v0.6.0：当前账号可见的全部库（已排除系统库）。
   *
   * 单独暴露是因为 introspect(undefined) 会回退到「连接配置的库」——
   * 刷新要覆盖该连接可见的**全部**库，就不能依赖那个默认语义。
   */
  listDatabases(): Promise<string[]>;
  /** 对象定义原文（C2）：SHOW CREATE，六类对象各自的 DDL 列名由驱动层适配 */
  showCreateObject(database: string, name: string, kind: ObjectKind): Promise<string>;
  /** 表信息（C9/A14）：information_schema.TABLES 单行；null = 表不存在 */
  getTableInfo(
    database: string,
    table: string,
    opts?: { includeIndexes?: boolean },
  ): Promise<TableInfo | null>;
  /** V9：外键列表（KEY_COLUMN_USAGE，复合外键按约束名分组、按 ORDINAL_POSITION 排序） */
  listForeignKeys(database: string, table: string): Promise<ForeignKeyMeta[]>;
  listReferencingForeignKeys(database: string, table: string): Promise<ReferencingForeignKeyMeta[]>;
  /** V9：外键候选值（服务端 LIMIT，驱动层钳制，绝不全表扫描） */
  lookupReferencedValues(o: ReferencedValueQuery): Promise<ReferencedValueLookup>;
  readonly connectionId: number | null;
}

/**
 * 建驱动时的上下文 —— SSH 隧道走这里。
 *
 * `streamFactory` 每调用一次要产出一条【新的】底层通道：
 * 主连接与 KILL QUERY 的管理连接各占一条，共用会串包。
 */
export interface DriverContext {
  tunnel: TunnelHandle | null;
  streamFactory: (() => Promise<unknown>) | null;
}

/**
 * 允许同步返回（替身）或异步返回（需要先建 SSH 隧道）。
 * 调用方一律 `await`，两种实现都能吃。
 */
export type DriverFactory = (
  cfg: ConnectionConfig,
  password: string | null,
  ctx?: DriverContext,
) => Promise<ActiveDriver> | ActiveDriver;

type ActiveDriver = DriverLike | PgDriver | RedisSessionDriver | MongoSessionDriver;


/**
 * 读取 SSL 证书文件内容（PEM 文本），组装成驱动吃的 MySqlSslOptions。
 *
 * 🔴 读取失败必须抛，不能悄悄降级 —— 路径配了但读不出来时若静默跳过，
 *    连接会降级成"无 CA 校验的 TLS"（甚至无 TLS），中间人攻击对用户不可见。
 *    这里是 fail-closed：文件坏了就连不上，让用户看到真实原因。
 *    （保存时校验层已挡住"enabled 但文件不存在"，这里防的是文件在保存后被
 *    删除/移动的情况。）
 *
 * 路径本来就是 null 的项直接跳过 —— 那是"没配置"，不是"配置了读不到"。
 */
export async function readSslMaterial(ssl: SslConfig | null | undefined): Promise<MySqlSslOptions | null> {
  if (!ssl?.enabled) return null;
  const out: MySqlSslOptions = { rejectUnauthorized: ssl.rejectUnauthorized };
  const files = [
    ['ca', ssl.caPath],
    ['cert', ssl.certPath],
    ['key', ssl.keyPath],
  ] as const;
  for (const [field, path] of files) {
    if (!path) continue;
    try {
      out[field] = await readFile(path, 'utf8');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new SessionError('SSL_READ_FAILED', `SSL 证书文件读取失败（${field}）: ${path} — ${msg}`);
    }
  }
  return out;
}

/** 生产工厂：真驱动 + 会话级守卫参数（隧道可选）。async：SSL 证书要先读成内容 */
export const realDriverFactory: DriverFactory = async (cfg, password, ctx) => {
  if (cfg.type === 'postgresql') return createPgDriver(cfg, password, ctx);
  if (cfg.type === 'redis') return createRedisDriver(cfg, password);
  if (cfg.type === 'mongodb') return createMongoDriver(cfg, password);
  if (cfg.type !== 'mysql') throw new SessionError('NOT_IMPLEMENTED', '该数据库类型尚未开放连接');
  if (cfg.mysqlConnectTimeoutMs !== undefined && !isMysqlConnectTimeoutMs(cfg.mysqlConnectTimeoutMs)) {
    throw new SessionError('VALIDATION', 'MySQL 建连超时无效');
  }
  const ssl = await readSslMaterial(cfg.ssl);
  return new MySqlDriver(
    {
      host: cfg.host,
      port: cfg.port,
      mysqlConnectTimeoutMs: cfg.mysqlConnectTimeoutMs,
      user: cfg.user,
      password,
      database: cfg.defaultDatabase,
      streamFactory: ctx?.streamFactory ?? null,
      ssl,
    },
    {
      readOnly: cfg.readOnly,
      // 兜底：服务端侧超时。取消仍然主要靠 KILL QUERY（MySQL 无带内取消）
      maxExecutionTimeMs: 0,
      // 隧道挂在驱动上 → driver.close() 时一并释放（PRD §6.1.2 无孤儿进程）
      tunnel: ctx?.tunnel ?? null,
    },
  );
};

/**
 * 隧道管理器 —— 由主进程注入，registry 不认识 ssh2。
 *
 * 依赖方向刻意这么做：registry 只关心"拿一条能通的字节流"，
 * SSH 私钥读取、passphrase 解密这些事都由实现方负责。
 * 于是单测里塞一个假管理器就能跑通带隧道的全链路。
 */
export interface TunnelManager {
  /**
   * 为本次连接开一条隧道。
   * @returns null 表示该连接不需要隧道（直连）
   */
  open(
    cfg: ConnectionConfig,
    target: { host: string; port: number },
    input?: ConnectionCredentials,
  ): Promise<{ tunnel: TunnelHandle; streamFactory: () => Promise<unknown> } | null>;
}

export class SessionError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SessionError';
  }
}

const AUTHENTICATION_ERRORS = new Set([
  'CREDENTIAL_UNAVAILABLE', 'SSH_PASSWORD_UNAVAILABLE', 'PASSPHRASE_UNAVAILABLE',
  '28P01', 'ER_ACCESS_DENIED_ERROR', 'SSH_AUTH_FAILED', 'WRONGPASS', 'MONGO_AUTHENTICATION_FAILED',
]);

/** MySQL 的既有通道用 CONNECT_FAILED 表示普通建连错误，具体原生码保留在诊断中。 */
function sessionConnectionError(cfg: ConnectionConfig, error: unknown, started: number, stage: ConnectionStage) {
  const { code, message } = connectionFailure(error, cfg, started, stage);
  if (cfg.type === 'postgresql') return new PgDriverError(code, message);
  if (cfg.type === 'redis') return new RedisWorkspaceError(code, message);
  if (cfg.type === 'mongodb') return new MongoWorkspaceError(code, message);
  if (AUTHENTICATION_ERRORS.has(code)) return new SessionError(code, message);
  return new SessionError(stage === 'SSH 隧道' ? 'SSH_FAILED' : error instanceof SessionError ? error.code : 'CONNECT_FAILED', message);
}

/** 一条连接的全部运行时状态 */
interface Session {
  cfg: ConnectionConfig;
  runtime: ConnectionRuntime;
  driver: ActiveDriver | null;
  mysqlRelease?: Promise<void>;
  /**
   * SSH 隧道句柄。
   *
   * 评审 §4.6：隧道与 DB 连接必须**成对管理**。这里存一份是为了兜底 ——
   * 正常释放走 driver.close()（隧道挂在驱动上），但驱动建连失败时
   * 驱动自己不持有隧道，必须由 registry 关掉，否则就是孤儿进程。
   */
  tunnel: TunnelHandle | null;
  /** 内存中的 schema 快照（连接期间复用，避免每次展开树都查 information_schema） */
  schema: DatabaseMeta[] | null;
  /** 快照落到磁盘的时间（用于 UI 提示"可能过期"） */
  schemaCapturedAt: number | null;
  schemaFromCache: boolean;
  backgroundSchemaActive: boolean;
  /**
   * 会话当前 USE 的库。null = 未选库（连接时没配默认库）。
   *
   * 2026-09-26 真机缺陷修复：查询标签带着所属库传到主进程，但 QUERY_RUN
   * 把它丢了 —— 未设默认库的连接上，编辑器里不带库前缀的表名全部
   * "No database selected"。现在 runQuery 在库变化时补一条 USE，
   * 并跟踪用户手写的 USE，避免缓存把后续查询送错库。
   */
  currentDb: string | null;
  /** connect() 在飞标记：自动重连看到它要让路（手动操作优先） */
  connecting: boolean;
  /** 自动重连在飞标记：防重入（计时器到点与手动操作撞车时只跑一个） */
  reconnectBusy: boolean;
  /**
   * 会话代数：connect() 进入时与 disconnect() 时各 +1。
   * 建连在飞期间代数变了 = 会话归属已变（被断开/被更新的建连取代），
   * 在途结果必须丢弃并释放刚建的资源 —— 否则用户断开后连接会"复活"成 connected。
   */
  gen: number;
  pgPolicyEpoch: number;
  redisPolicyEpoch: number;
  redisCatalog?: RedisCatalog;
  mongoPolicyEpoch: number;
}

/**
 * 0.11.0 QA-04：同时存活的数据库连接上限。
 *
 * 20 条的依据：MySQL 默认 `max_connections = 151`，本应用每个**连接配置**只开一条
 * 会话（标签共用连接，不按标签开），20 足以覆盖「十几个库同时开着」的实际用法，
 * 又能挡住「脚本批量建连」把服务端打满。超限行为是**拒绝 + 明确告知**，不静默排队。
 */
export const MAX_LIVE_SESSIONS = 20;

export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();

  private readonly handshakes = new Map<string, Promise<DriverHandshake>>();
  private readonly pgCatalogs = new Map<string, { driver: PgDriver; result: PgCatalogResult }>();
  private readonly pgPlans = new Map<string, { plan: PgMutationPlan; ownerId: number; connId: string; generation: number }>();
  private readonly redisHeartbeats = new Map<string, Promise<void>>();
  private readonly redisDisconnects = new Map<string, Promise<void>>();
  readonly redis = new RedisWorkspace((connId, action, wasCancelled) => this.withRedisSession(connId, action, wasCancelled));
  private readonly mongoHeartbeats = new Map<string, Promise<void>>();
  private readonly mongoDisconnects = new Map<string, Promise<void>>();
  readonly mongo = new MongoWorkspace((connId, action, cancelled) => this.withMongoSession(connId, action, cancelled));
  private readonly changingTargets = new Set<string>();
  private readonly running = new Map<string, RunningQuery>();
  /** D1 状态推送回调。null = 无人订阅 */
  private onStateChangeCb:
    | ((connId: string, state: ConnectionState, lastError: string | null) => void)
    | null = null;
  /**
   * v0.6.0：schema 后台刷新回调（快照 → 真库回源完成后推送新结构）。
   * null = 无人订阅。语义与 onStateChangeCb 同为"旁路推送，异常不影响会话"。
   */
  private onSchemaChangeCb: ((connId: string, dbs: DatabaseMeta[] | undefined, capturedAt: number) => void) | null = null;
  /** v0.6.0：在飞的后台回源（按连接去重，避免 CONN_LIST 打出一排 introspect） */
  private readonly inFlightSchema = new Map<string, Promise<void>>();
  /**
   * 0.7.1：心跳保活扫描器（懒启动；null = 还没启动过）。
   *
   * 用一个**全局**定时器扫所有会话，而不是每个连接一个 setInterval：
   * 连接数上来后一堆定时器既难清理也难测。扫描周期取保活间隔的一半，
   * 保证「到点后最迟再过半个周期就发」。
   */
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  /** 0.7.1：各连接的心跳连续失败次数（成功后清零） */
  private readonly keepAliveFailures = new Map<string, number>();

  constructor(
    private readonly cache: SchemaCache,
    private readonly makeDriver: DriverFactory = realDriverFactory,
    /** SSH 隧道管理器。不传 = 全部直连（单测与不支持隧道的场景） */
    private readonly tunnels: TunnelManager | null = null,
    /**
     * 自动重连取密码用（D1 / PRD §6.1.4）：主进程注入 ConnectionStore.passwordFor。
     * registry 绝不留存明文 —— 每次重连现取现用。不注入时自动重连会因无凭据失败，
     * 额度耗尽进入 failed，等用户手动重试（走正常 connConnect 流程拿密码）。
     * 可后续用 setPasswordProvider 覆盖（接线不必关心构造顺序）。
     */
    private passwordProvider: ((connId: string) => Promise<string | null>) | null = null,
    /**
     * 0.7.1：心跳保活间隔（ms）。0 = 关闭保活。
     *
     * 为什么默认 60s：云托管 / RDS / 代理层的 `wait_timeout` 常见 60~600s，
     * 60s 一次 `SELECT 1` 的成本可以忽略，但足以让服务端认为连接是活的。
     */
    private readonly keepAliveMs: number = DEFAULT_KEEPALIVE_MS,
    private readonly pgCatalogCache?: PgCatalogCache,
  ) {}

  // ---------- D1：连接状态变化推送 ----------

  /**
   * 订阅连接状态变化，传 null 退订。主进程把它接到 `event:connState` 推送上。
   *
   * 🔴 【每一次】状态迁移都触发：连接成功/失败、查询运行中（busy↔connected）、
   *    断线检测到（含查询中断线）、自动重连、手动断开。
   *    payload 必须带 lastError（失败时非空、成功时 null）——
   *    渲染层断线横幅靠它区分"事故推送"与"例行通知"。
   */
  setOnStateChange(
    cb: ((connId: string, state: ConnectionState, lastError: string | null) => void) | null,
  ): void {
    this.onStateChangeCb = cb;
  }

  /**
   * 注入自动重连用的凭据来源（主进程接 ConnectionStore.passwordFor）。
   * 与构造函数第 4 参等价 —— 提供 setter 是为了让 main.ts 的接线不必关心
   * registry 与 connection-store 的构造顺序。
   */
  setPasswordProvider(provider: ((connId: string) => Promise<string | null>) | null): void {
    this.passwordProvider = provider;
  }

  /** 保存到同一目标时保留当前活动库，更新在线空闲计时和下次建连需要的设置。 */
  updateLoginSettings(config: ConnectionConfig): void {
    const session = this.sessions.get(config.id);
    if (!session) return;
    const { passwordEnc, promptEveryTime, ssh, mysqlConnectTimeoutMs, idleTimeoutMs } = config;
    session.cfg = { ...session.cfg, passwordEnc, promptEveryTime, ssh, mysqlConnectTimeoutMs, idleTimeoutMs };
    session.runtime.setIdleTimeout(idleTimeoutMs);
  }

  /** 自动重连和已建会话都可能保留旧配置，写入权限必须在执行时读取。 */
  private readOnlyProvider?: (connId: string) => boolean;

  setReadOnlyProvider(provider: (connId: string) => boolean): void {
    this.readOnlyProvider = provider;
  }

  /** 推送某连接的当前状态。回调异常绝不影响会话本身（推送是旁路，不是链路） */
  private emitState(connId: string): void {
    const cb = this.onStateChangeCb;
    const s = this.sessions.get(connId);
    if (!cb || !s) return;
    try {
      cb(connId, s.runtime.state, s.runtime.lastError);
    } catch {
      // 订阅方的问题不能炸主进程
    }
  }

  /**
   * v0.6.0：订阅 schema 变化（后台回源完成时推送）。
   * 主进程接到 `event:schema` 通道。传 null 退订。
   */
  setOnSchemaChange(cb: ((connId: string, dbs: DatabaseMeta[] | undefined, capturedAt: number) => void) | null): void {
    this.onSchemaChangeCb = cb;
  }

  /** 结构相同时只通知采集时间，不重复传输对象树。 */
  private emitSchema(connId: string, dbs: DatabaseMeta[] | undefined, capturedAt: number): void {
    const cb = this.onSchemaChangeCb;
    if (!cb) return;
    try {
      cb(connId, dbs, capturedAt);
    } catch {
      // 订阅方的问题不能炸主进程
    }
  }

  /**
   * 带【观测】的时钟：runtime 内部定时器（自动重连 / 空闲超时）到点引发的迁移
   * 外部本来观测不到 —— 包一层，迁移后补推送；若这是"重连计时器到点"
   * （disconnected → connecting），真正的建连由 registry 接手执行（PRD §6.1.4）。
   *
   * 🔴 空闲超时（connected → closed）必须**真的释放驱动与隧道**（2026-09-29 修复）。
   *    runtime 的 idle 定时器只推状态机，不碰资源 —— 于是要么留着一条空闲 socket
   *    白占服务端连接数，要么（更糟）用户下一次操作触发重连时，connect() 直接
   *    新建隧道 + 新建驱动，旧的成了**孤儿**（违反 AGENTS.md §四.7 隧道孤儿红线，
   *    SSH 场景下就是留一个 ssh 子进程在机器上）。
   *    在这里释放是唯一的收口点：idle 迁移只可能由这个定时器引发。
   */
  private observedClock(connId: string): Clock {
    return {
      now: systemClock.now,
      setTimeout: (fn, ms) =>
        systemClock.setTimeout(() => {
          const before = this.sessions.get(connId)?.runtime.state ?? null;
          fn();
          const s = this.sessions.get(connId);
          if (!s || s.runtime.state === before) return;
          // 空闲超时：释放资源（异步，失败只记日志 —— 状态迁移已经完成，不能回滚）
          if (before === 'connected' && s.runtime.state === 'closed') {
            void this.releaseIdleSession(connId);
          }
          this.emitState(connId);
          if (before === 'disconnected' && s.runtime.state === 'connecting') {
            void this.autoReconnect(connId);
          }
        }, ms),
      clearTimeout: systemClock.clearTimeout,
    };
  }

  /**
   * 空闲超时后的资源释放。与 disconnect() 的区别：**不碰状态机**
   * （状态已经是 closed，再调 runtime.disconnect() 会多推一次无意义的迁移）。
   *
   * 释放顺序照抄 disconnect()：先取消在跑查询 → 关驱动（隧道挂在驱动上一并释放）
   * → 兜底再关一次隧道 → 清引用与 schema 缓存引用。
   * 任何一步失败都只记日志：此时会话已经是 closed，用户下一次操作会重新握手，
   * 失败不该冒泡到定时器回调里（那会变成未处理的 Promise 拒绝）。
   */
  private async releaseIdleSession(connId: string): Promise<void> {
    const s = this.sessions.get(connId);
    if (!s) return;
    // 作废在途建连/自动重连的结果（与 disconnect 同口径）
    s.gen++;
    if (s.driver?.engine === 'redis') {
      await this.releaseRedisConnection(s, s.driver);
      return;
    }
    if (s.driver?.engine === 'mongodb') {
      await this.releaseMongoConnection(s, s.driver);
      return;
    }
    this.pgInvalidateConnection(connId);
    this.pgCatalogs.delete(connId);
    // 关闭 PostgreSQL 双会话期间可能已重连，旧操作只能清理自己持有的驱动和隧道。
    const { driver, tunnel } = s;
    try {
      await this.cancelAll(connId);
      await driver?.close();
    } catch {
      // 空闲断开时驱动可能早已被服务端踢掉，close 失败是常态而非异常
    }
    try {
      await this.closeTunnel(tunnel);
    } catch {
      // 隧道关不掉不掩盖主流程（closeTunnel 内部已吞错，这里只是双保险）
    }
    if (s.driver === driver) s.driver = null;
    if (s.tunnel === tunnel) s.tunnel = null;
    // schema 保留：树仍要基于它渲染，下次 getSchema 会优先内存命中；
    // 真要回源刷新时（force）会走 introspect —— 那时会话已重新连上。
  }

  /**
   * 自动重连的一轮尝试（PRD §6.1.4：最多 3 次，间隔 1s/2s/4s）。
   *
   * 由"重连计时器到点"触发（observedClock）。复用 connect() 的完整建连链路
   * （隧道 → 驱动工厂 → 握手），密码经 passwordProvider 现取现用。
   * 失败时 connect() 内部已推进到 failed，这里再调 onNetworkBreak 排下一轮；
   * 额度耗尽停在 failed，等手动重试（手动重试走正常 connConnect 流程）。
   */
  private async autoReconnect(connId: string): Promise<void> {
    const s = this.sessions.get(connId);
    if (!s || s.reconnectBusy || s.connecting || s.runtime.state !== 'connecting') return;
    if (s.cfg.promptEveryTime || (s.cfg.ssh.enabled && s.cfg.ssh.promptEveryTime)) {
      s.runtime.onConnectFailed('请手动重新连接并输入密码');
      this.emitState(connId);
      return;
    }
    s.reconnectBusy = true;
    let generation = s.gen;
    try {
      const source = s.cfg;
      const password = this.passwordProvider ? await this.passwordProvider(connId) : null;
      // 等待凭据期间，休眠或手动断开能作废这轮重连。
      if (this.sessions.get(connId) !== s || s.gen !== generation || s.runtime.state !== 'connecting') return;
      if (connectionCredentialsChanged(source, s.cfg)) {
        s.runtime.onConnectFailed('凭据已更新，请重新连接');
        this.emitState(connId);
        return;
      }
      const handshake = this.connect(s.cfg, password);
      generation = s.gen;
      await handshake;
    } catch (e) {
      if (this.sessions.get(connId) !== s || s.gen !== generation) return;
      const st = this.sessions.get(connId);
      const msg = e instanceof Error ? e.message : String(e);
      if (!st) return;
      if (st.runtime.state === 'connecting') {
        // 密码获取失败等 connect() 之前的异常：先把状态机推进到 failed
        st.runtime.onConnectFailed(`自动重连失败：${msg}`);
        this.emitState(st.cfg.id);
      }
      // 钥匙串拒绝或账号认证失败需要用户介入，重复尝试会再次触发授权。
      if (e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' && AUTHENTICATION_ERRORS.has(e.code)) return;
      if (st.runtime.state === 'failed') {
        // 还有额度 → onNetworkBreak 排下一轮计时器（到点重新进入本方法）；
        // 额度耗尽 → 不迁移，停在 failed 等手动重试（走正常 connConnect 流程）
        const before = st.runtime.state;
        st.runtime.onNetworkBreak(msg);
        if (st.runtime.state !== before) this.emitState(st.cfg.id);
      }
      // 其他状态（idle/closed：期间被断开）不动 —— 不复活会话
    } finally {
      s.reconnectBusy = false;
    }
  }

  /** beginQuery + 推送（busy 迁移也是一次状态变化） */
  private beginQueryTracked(s: Session): boolean {
    if (this.isChangingTarget(s.cfg.id)) return false;
    const ok = s.runtime.beginQuery();
    if (ok) this.emitState(s.cfg.id);
    return ok;
  }

  /** endQuery + 推送（只有真的从 busy 回到 connected 才推） */
  private endQueryTracked(s: Session, driver?: DriverLike): void {
    if (driver && s.driver !== driver) return;
    const before = s.runtime.state;
    s.runtime.endQuery();
    if (s.runtime.state !== before) this.emitState(s.cfg.id);
  }

  /** 先终止旧会话的业务与管理连接、释放隧道，再允许重连复用名额。 */
  private async releaseFailedMysqlSession(s: Session, driver: DriverLike, e: unknown): Promise<void> {
    if (!isConnectionLostError(e)) return;
    if (s.driver !== driver) return s.mysqlRelease;
    const { tunnel, gen } = s;
    s.driver = null;
    s.tunnel = null;
    s.currentDb = null;
    this.keepAliveFailures.delete(s.cfg.id);
    this.disarmKeepAliveIfIdle();
    s.mysqlRelease = (async () => {
      try {
        driver.abortQuery?.();
      } catch {
        // 底层传输可能已经销毁，仍要让驱动释放管理连接。
      }
      try {
        await driver.close();
      } catch {
        // 清理错误不能覆盖最初的断线原因。
      }
      await this.closeTunnel(tunnel);
    })();
    await s.mysqlRelease;
    s.mysqlRelease = undefined;
    if (s.gen !== gen) return;
    const msg = e instanceof Error ? e.message : String(e);
    s.runtime.onNetworkBreak(msg);
    this.emitState(s.cfg.id);
  }

  // ---------- 0.7.1：心跳保活 ----------

  /**
   * 启动保活扫描器（幂等）。
   *
   * 懒启动：第一条连接成功时才建定时器 —— 应用开着但一个连接都没连时，
   * 后台不该有心跳定时器在空转。
   *
   * 🔴 `unref()` 不是可选项：0.7.1 上线后 `e2e:conflict` 断言全绿却**进程不退出**，
   * 整条 `verify` 链卡在那一格（10 分钟无输出）。原因是 `setInterval` 是活跃句柄，
   * Node 会一直等它 —— 而脚本成功路径没有 `process.exit(0)`。
   * 心跳是「有连接才需要」的后台行为，绝不能成为进程退出的阻碍。
   */
  private armKeepAlive(): void {
    if (this.keepAliveMs <= 0 || this.keepAliveTimer !== null) return;
    const period = Math.max(1000, Math.floor(this.keepAliveMs / 2));
    this.keepAliveTimer = setInterval(() => {
      void this.keepAliveSweep();
    }, period);
    // 浏览器/Electron 主进程里定时器是对象（有 unref）；测试替身可能是数字。
    (this.keepAliveTimer as { unref?: () => void }).unref?.();
  }

  /**
   * 没有活着的连接就停掉扫描器（幂等）。
   *
   * `unref()` 只解决"不挡进程退出"，不解决"空转"：用户手动断开最后一条连接后，
   * 定时器还在每 30 秒扫一遍空会话表。这里让它随最后一个 connected 会话一起收工。
   */
  private disarmKeepAliveIfIdle(): void {
    if (this.keepAliveTimer === null) return;
    for (const s of this.sessions.values()) {
      if (s.driver) return; // 还有活连接，继续保活
    }
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
  }

  /** 该连接上是否有查询在跑（心跳必须让路） */
  private hasRunningQuery(connId: string): boolean {
    for (const q of this.running.values()) {
      if (q.connectionId === connId) return true;
    }
    return false;
  }

  /**
   * 扫一遍所有会话，谁该心跳就给谁发一条 `SELECT 1`。
   *
   * 🔴 两条不能违反的约束：
   *  1. **不走 runQuery** —— 那会过 `beginQueryTracked` 的串行闸门，把连接标成
   *     busy 并推送状态；用户在心跳那一刻点执行会直接吃 `BUSY`（"已有查询在执行"）。
   *     心跳是后台行为，不该让 UI 有任何变化。
   *  2. **不自己推进状态机** —— 失败交给驱动对应的断线处理（判定连接级错误后
   *     走既有 `onNetworkBreak` → 自动重连链路），所以偶发一次抖动不会把连接打成
   *     失败态、也不会弹横幅。连续 `KEEPALIVE_MAX_FAILURES` 次才判死。
   */
  private async keepAliveSweep(): Promise<void> {
    for (const [connId, s] of [...this.sessions]) {
      const driver = s.driver;
      if (!driver) continue;
      if (driver.engine !== undefined && driver.engine !== 'mysql' && this.isChangingTarget(connId)) continue;
      const failures = this.keepAliveFailures.get(connId) ?? 0;
      const due = shouldKeepAlive({
        state: s.runtime.state,
        idleForMs: s.runtime.idleFor(),
        hasRunningQuery: this.hasRunningQuery(connId),
        consecutiveFailures: failures,
        keepAliveMs: this.keepAliveMs,
      });
      if (!due) continue;

      if (driver.engine === 'redis') {
        if (this.redisHeartbeats.has(connId) || this.redisDisconnects.has(connId)) continue;
        const heartbeat = this.keepAliveRedis(s, driver, failures);
        this.redisHeartbeats.set(connId, heartbeat);
        try {
          await heartbeat;
        } finally {
          this.redisHeartbeats.delete(connId);
        }
        continue;
      }
      if (driver.engine === 'mongodb') {
        if (this.mongoHeartbeats.has(connId) || this.mongoDisconnects.has(connId)) continue;
        const heartbeat = this.keepAliveMongo(s, driver, failures);
        this.mongoHeartbeats.set(connId, heartbeat);
        try {
          await heartbeat;
        } finally {
          this.mongoHeartbeats.delete(connId);
        }
        continue;
      }
      const generation = s.gen;
      try {
        // 用驱动直查：不经过 runQuery 的守卫/忙碌闸门/结果编码（心跳不需要结果）
        if (driver.engine === 'postgresql') await driver.ping();
        else await driver.query('SELECT 1');
        if (driver.engine !== 'postgresql' && (s.driver !== driver || s.gen !== generation)) continue;
        this.keepAliveFailures.delete(connId);
        // 刷新活跃时间 + 重置空闲计时器（否则 idle 会从「上次真实查询」起算，
        // 心跳再健康用户也会在 120 分钟整被断开 —— 那不符合「保活」的语义）
        if (driver.engine !== 'postgresql') s.runtime.touchActive();
      } catch (e) {
        if (driver.engine !== 'postgresql' && (s.driver !== driver || s.gen !== generation)) continue;
        const n = failures + 1;
        if (!keepAliveDead(n)) {
          this.keepAliveFailures.set(connId, n);
          continue;
        }
        this.keepAliveFailures.delete(connId);
        // 判死：交给既有断线链路（识别连接级错误 → onNetworkBreak → 自动重连）
        if (driver.engine === 'postgresql') await this.releaseFailedPgSession(s, driver, e);
        else await this.releaseFailedMysqlSession(s, driver, e);
      }
    }
  }

  private async keepAliveRedis(session: Session, driver: RedisSessionDriver, failures: number): Promise<void> {
    const connId = session.cfg.id;
    try {
      await driver.ping();
      this.keepAliveFailures.delete(connId);
    } catch (error) {
      if (this.redisDisconnects.has(connId) || session.driver !== driver) return;
      if (driver.connected && !keepAliveDead(failures + 1)) {
        this.keepAliveFailures.set(connId, failures + 1);
        return;
      }
      await this.releaseRedisConnection(session, driver, describeRedisError(error).message);
    }
  }

  private async keepAliveMongo(session: Session, driver: MongoSessionDriver, failures: number): Promise<void> {
    const connId = session.cfg.id;
    try {
      await driver.ping();
      this.keepAliveFailures.delete(connId);
    } catch (error) {
      if (this.mongoDisconnects.has(connId) || session.driver !== driver) return;
      if (driver.connected && !keepAliveDead(failures + 1)) {
        this.keepAliveFailures.set(connId, failures + 1);
        return;
      }
      await this.releaseMongoConnection(session, driver, describeMongoError(error).message);
    }
  }

  /**
   * 造一个"用完即弃"的驱动，用于测试连接。
   * 不进注册表 —— 测试连接不该占用会话槽位，也不该写 schema 缓存。
   *
   * ⚠️ 测试连接**也要走隧道**：否则"测试连接"通过、真正连接失败，
   *    用户会以为是应用的问题，实际是隧道配置没被验证到。
   */
  async makeTestDriver(cfg: ConnectionConfig, password: string | null, input?: ConnectionCredentials): Promise<ActiveDriver> {
    const ctx = await this.openTunnel(cfg, input);
    // 工厂自身也可能失败（如 SSL 证书文件读取失败）：此时驱动还没被造出来、
    // 不持有隧道，必须在这里关掉，否则测试一次就漏一条孤儿隧道
    try {
      return await this.makeDriver(cfg, password, ctx);
    } catch (e) {
      await this.closeTunnel(ctx.tunnel);
      throw e;
    }
  }

  /**
   * 按需开隧道。不需要隧道（直连）返回 null 上下文。
   *
   * ⚠️ 失败必须抛：隧道建不起来就连不上，静默降级成直连会让用户
   *    连到一个完全不对的目标（PRD §6.1.2 跳板机语义）。
   */
  private async openTunnel(cfg: ConnectionConfig, input?: ConnectionCredentials): Promise<DriverContext> {
    if (cfg.type === 'redis' && cfg.ssh.enabled) throw new RedisWorkspaceError('NOT_IMPLEMENTED', 'Redis 首版仅支持直连');
    if (cfg.type === 'mongodb' && cfg.ssh.enabled) throw new MongoWorkspaceError('NOT_IMPLEMENTED', 'MongoDB 首版仅支持直连');
    if (!this.tunnels || !cfg.ssh?.enabled) {
      return { tunnel: null, streamFactory: null };
    }
    const opened = await this.tunnels.open(cfg, { host: cfg.host, port: cfg.port }, input);
    if (!opened) return { tunnel: null, streamFactory: null };
    return { tunnel: opened.tunnel, streamFactory: opened.streamFactory };
  }

  /** 单独关隧道（驱动建连失败时的兜底路径） */
  private async closeTunnel(t: TunnelHandle | null): Promise<void> {
    if (!t) return;
    try {
      await t.close();
    } catch {
      // 隧道关不掉不该掩盖真正的连接错误，也不该挡住状态推进
    }
  }

  // ---------- 连接生命周期 ----------

  stateOf(connId: string): ConnectionState {
    return this.sessions.get(connId)?.runtime.state ?? 'idle';
  }

  lastError(connId: string): string | null {
    return this.sessions.get(connId)?.runtime.lastError ?? null;
  }

  mongoRole(connId: string) {
    const session = this.sessions.get(connId);
    return session?.driver?.engine === 'mongodb' ? session.driver.role : session?.cfg.type === 'mongodb' ? null : undefined;
  }

  redisCatalog(connId: string): RedisCatalog | undefined {
    const session = this.sessions.get(connId);
    return session?.runtime.isLive() && session.driver?.engine === 'redis' && session.driver.connected
      ? session.redisCatalog : undefined;
  }

  /** 建立连接。密码由调用方（ConnectionStore）解密后传入，不在这里碰密钥环 */
  async connect(cfg: ConnectionConfig, password: string | null, input?: ConnectionCredentials): Promise<DriverHandshake> {
    if (this.redisDisconnects.has(cfg.id)) throw new RedisWorkspaceError('BUSY', 'Redis 正在释放连接，请稍后再试');
    if (this.mongoDisconnects.has(cfg.id)) throw new MongoWorkspaceError('BUSY', 'MongoDB 正在释放连接，请稍后再试');
    if (this.isChangingTarget(cfg.id)) throw new SessionError('BUSY', '正在更换连接目标，请稍后再试');
    const pending = this.handshakes.get(cfg.id);
    if (pending) return pending;
    const existing = this.sessions.get(cfg.id);
    if (existing?.mysqlRelease) throw new SessionError('BUSY', 'MySQL 正在释放连接，请稍后再试');
    if (existing?.runtime.isLive() && existing.driver?.engine === 'postgresql') {
      return {
        serverVersion: existing.driver.serverVersion ?? '', elapsedMs: 0, currentDatabase: existing.driver.database,
      };
    }
    if (existing?.runtime.isLive() && existing.driver?.engine === 'redis') {
      if (existing.driver.connected) {
        return {
          serverVersion: existing.driver.serverVersion ?? '', elapsedMs: 0,
          redisDb: existing.cfg.redisDb ?? 0, redisCatalog: existing.redisCatalog,
        };
      }
      if (existing.runtime.state === 'busy') throw new RedisWorkspaceError('BUSY', 'Redis 正在结束当前操作');
      await this.releaseRedisConnection(existing, existing.driver);
      return this.connect(cfg, password, input);
    }
    if (existing?.runtime.isLive() && existing.driver?.engine === 'mongodb') {
      if (existing.driver.connected) {
        return { serverVersion: existing.driver.serverVersion ?? '', elapsedMs: 0, mongoRole: existing.driver.role ?? 'unknown' };
      }
      if (existing.runtime.state === 'busy') throw new MongoWorkspaceError('BUSY', 'MongoDB 正在结束当前操作');
      await this.releaseMongoConnection(existing, existing.driver);
      return this.connect(cfg, password, input);
    }
    if (!existing?.runtime.isLive()) {
      const occupied = [...this.sessions.values()].filter((session) =>
        session.runtime.isLive() || session.connecting || session.driver !== null,
      ).length;
      if (occupied >= MAX_LIVE_SESSIONS) {
        throw new SessionError('TOO_MANY_CONNECTIONS', `已达连接数上限（${MAX_LIVE_SESSIONS} 条）。请先断开不用的连接再试。`);
      }
    }
    // PostgreSQL 空闲释放只关闭物理会话，保留用户正在浏览的库。主动断开后回到配置默认库。
    if (cfg.type === 'postgresql' && existing?.runtime.state === 'closed' && existing.currentDb &&
        !connectionTargetChanged(existing.cfg, { ...cfg, defaultDatabase: existing.cfg.defaultDatabase })) {
      cfg = { ...cfg, defaultDatabase: existing.currentDb };
    }
    const handshake = this.connectSession(cfg, password, input);
    this.handshakes.set(cfg.id, handshake);
    try {
      return await handshake;
    } finally {
      this.handshakes.delete(cfg.id);
    }
  }

  private async connectSession(cfg: ConnectionConfig, password: string | null, input?: ConnectionCredentials): Promise<DriverHandshake> {
    let s = this.sessions.get(cfg.id);
    if (!s) {
      s = {
        cfg,
        // 时钟带观测：runtime 内部定时器（自动重连/空闲超时）引发的迁移要补推送
        runtime: new ConnectionRuntime(cfg.id, this.observedClock(cfg.id), cfg.idleTimeoutMs),
        driver: null,
        tunnel: null,
        schema: null,
        schemaCapturedAt: null,
        schemaFromCache: false,
        backgroundSchemaActive: false,
        // 驱动建连时 mysql2 会直接连到 defaultDatabase（有配的话），初始库以它为准
        currentDb: cfg.defaultDatabase || null,
        connecting: false,
        reconnectBusy: false,
        gen: 0,
        pgPolicyEpoch: 0,
        redisPolicyEpoch: 0,
        mongoPolicyEpoch: 0,
      };
      this.sessions.set(cfg.id, s);
    }
    s.cfg = cfg;
    // 断开后同 ID 重连会复用状态机，最新配置也要交给它。
    s.runtime.setIdleTimeout(cfg.idleTimeoutMs);
    this.pgInvalidateConnection(cfg.id);
    if (cfg.type === 'redis') this.redis.invalidateConnection(cfg.id);
    // 代数 +1：本轮建连在飞期间，disconnect() 或另一次 connect() 会再次 +1，
    // 在途结果据此作废（防止断开后连接"复活"）
    const genAtStart = ++s.gen;
    s.connecting = true;
    const started = performance.now();

    try {
      const began = s.runtime.connect();
      if (began) {
        // runtime.connect() 真正引发迁移（idle/failed/closed → connecting）时推送。
        // 自动重连计时器到点的 connecting 迁移由 observedClock 补推，走不到这里
        this.emitState(cfg.id);
      } else if (s.runtime.state !== 'connecting') {
        // 已连接或正在连接 —— 不重复建连（驱动是重资源）
        if (s.runtime.isLive()) {
          return {
            serverVersion: s.driver?.serverVersion ?? '', elapsedMs: 0,
            ...(s.driver?.engine === 'postgresql' ? { currentDatabase: s.driver.database } : {}),
          };
        }
      }

      // 隧道先于驱动建：SSH 通了才值得去连数据库，
      // 否则用户会先看到"数据库认证失败"，而真正的原因是跳板机不通。
      let ctx: DriverContext;
      try {
        ctx = await this.openTunnel(cfg, input);
      } catch (e) {
        const problem = sessionConnectionError(cfg, e, started, 'SSH 隧道');
        await this.closeTunnel(s.tunnel);
        s.tunnel = null;
        if (s.gen === genAtStart) {
          s.runtime.onConnectFailed(problem.message);
          this.emitState(cfg.id);
        }
        throw problem;
      }
      if (s.gen !== genAtStart) {
        await this.closeTunnel(ctx.tunnel);
        throw new SessionError('CONNECT_ABORTED', '建连已被取消');
      }
      s.tunnel = ctx.tunnel;

      // 工厂自身也可能失败（SSL 证书文件读取失败等）。不接住的话：隧道变孤儿、
      // 状态卡死在 connecting（retry 会被状态机拒绝），连接永远救不回来。
      let driver: ActiveDriver;
      try {
        driver = await this.makeDriver(cfg, password, ctx);
      } catch (e) {
        const problem = sessionConnectionError(cfg, e, started, '连接设置');
        await this.closeTunnel(s.tunnel);
        s.tunnel = null;
        if (s.gen === genAtStart) {
          s.runtime.onConnectFailed(problem.message);
          this.emitState(cfg.id);
        }
        throw problem;
      }
      try {
        if (driver.engine === 'redis' || driver.engine === 'mongodb') {
          if (s.gen !== genAtStart) {
            await driver.close();
            throw new SessionError('CONNECT_ABORTED', '建连已被取消');
          }
          // 暴露正在握手的驱动给 disconnect，使其能关闭真正的待连接 socket。
          s.driver = driver;
        }
        const info = driver.engine === 'redis' ? await driver.connect({ discoverCatalog: true }) : await driver.connect();
        if (s.gen !== genAtStart) {
          // 建连期间会话被断开/被更新的建连取代：丢弃结果并释放刚建的资源（孤儿红线）
          try {
            await driver.close();
          } catch {
            /* 释放失败不影响归属判定 */
          }
          await this.closeTunnel(ctx.tunnel);
          if (s.tunnel === ctx.tunnel) s.tunnel = null;
          throw new SessionError('CONNECT_ABORTED', '建连已被取消（会话已断开或重新连接）');
        }
        s.driver = driver;
        if (driver.engine === 'redis') s.redisCatalog = info.redisCatalog;
        // 首连、手动重连和自动重连都从新驱动的默认库开始。
        s.currentDb = info.currentDatabase ?? (cfg.defaultDatabase || null);
        s.runtime.onConnected();
        if (driver.engine === 'mongodb') {
          // SDAM 在空闲期间也能发现降级或恢复，无需等待应用保活。
          driver.setOnRoleChange(() => {
            if (s.gen === genAtStart && s.driver === driver && s.runtime.isLive()) this.emitState(cfg.id);
          });
        }
        // 0.7.1：有活连接了才启动保活扫描器（懒启动，幂等）
        this.armKeepAlive();
        this.emitState(cfg.id);
        return driver.engine === 'redis' ? { ...info, redisDb: info.redisDb ?? cfg.redisDb ?? 0 } : info;
      } catch (e) {
        // 归属已变的失败不再推进状态机（状态归新的持有者管）
        if (e instanceof SessionError && e.code === 'CONNECT_ABORTED') throw e;
        if ((driver.engine === 'redis' || driver.engine === 'mongodb') && s.driver === driver) s.driver = null;
        const problem = sessionConnectionError(cfg, e, started, '业务连接');
        if (s.gen === genAtStart) {
          s.runtime.onConnectFailed(problem.message);
          this.emitState(cfg.id);
        }
        try {
          await driver.close();
        } catch {
          // 关闭失败无所谓：连接本来就没建起来
        }
        // 兜底：驱动建连失败时它自己不持有隧道（构造参数传进去了，但
        // connect 失败不会触发 driver 内部的释放路径），这里必须关掉。
        await this.closeTunnel(ctx.tunnel);
        if (s.tunnel === ctx.tunnel) s.tunnel = null;
        throw problem;
      }
    } finally {
      s.connecting = false;
    }
  }

  async disconnect(connId: string): Promise<void> {
    const releasing = this.redisDisconnects.get(connId) ?? this.mongoDisconnects.get(connId) ?? this.sessions.get(connId)?.mysqlRelease;
    if (releasing) await releasing;
    const s = this.sessions.get(connId);
    if (!s) return;
    if (s.driver?.engine === 'redis') {
      s.gen++;
      await this.releaseRedisConnection(s, s.driver, null, true);
      const handshake = this.handshakes.get(connId);
      if (handshake) await Promise.allSettled([handshake]);
      return;
    }
    if (s.driver?.engine === 'mongodb') {
      s.gen++;
      await this.releaseMongoConnection(s, s.driver, null, true);
      const handshake = this.handshakes.get(connId);
      if (handshake) await Promise.allSettled([handshake]);
      return;
    }
    // 作废在途建连/自动重连的结果（它们会自检代数并释放刚建的资源）
    s.gen++;
    this.pgInvalidateConnection(connId);
    this.pgCatalogs.delete(connId);
    // 先取消该连接上正在跑的查询，否则 close 会挂住
    await this.cancelAll(connId);
    try {
      // 隧道挂在驱动上，driver.close() 会一并释放它
      await s.driver?.close();
    } catch {
      // 断线场景下 close 本就可能失败，状态仍要推进到 closed
    }
    // 再兜一次：驱动没建起来（或 close 抛错）时隧道可能还活着
    await this.closeTunnel(s.tunnel);
    s.driver = null;
    s.tunnel = null;
    s.schema = null;
    s.schemaCapturedAt = null;
    s.schemaFromCache = false;
    // 0.7.1：失败计数跟着连接走 —— 重连成功后不该继承旧连接的失败次数
    this.keepAliveFailures.delete(connId);
    // 最后一条活连接断开后停掉保活扫描器（不然会一直空转，见文档里的 verify 卡死事故）
    this.disarmKeepAliveIfIdle();
    const before = s.runtime.state;
    s.runtime.disconnect();
    // 手动断开也要推送（closed→idle 同步两跳，推最终态；lastError 保持原样，
    // 渲染层按 state 判定，idle 不在横幅的事故态集合里）
    if (s.runtime.state !== before) this.emitState(connId);
    if (s.cfg.type === 'redis' || s.cfg.type === 'mongodb') {
      const handshake = this.handshakes.get(connId);
      if (handshake) await Promise.allSettled([handshake]);
    }
  }

  isLive(connId: string): boolean {
    const s = this.sessions.get(connId);
    return !!s && s.runtime.isLive();
  }

  isChangingTarget(connId: string): boolean {
    return this.changingTargets.has(connId);
  }

  async changeTarget<T>(connId: string, save: () => Promise<T>): Promise<T> {
    const s = this.sessions.get(connId);
    if (this.isChangingTarget(connId) || this.handshakes.has(connId) || this.redisDisconnects.has(connId) || this.mongoDisconnects.has(connId) || s?.reconnectBusy ||
        s?.runtime.state === 'connecting' || s?.runtime.state === 'busy') {
      throw new SessionError('BUSY', '连接正在使用，请等当前操作结束后再更换目标');
    }
    this.changingTargets.add(connId);
    try {
      // 新地址落盘后，按同一个连接 ID 读取快照必须永远看不到旧目标的结构。
      this.cache.remove(connId);
      const saved = await save();
      await this.disconnect(connId);
      this.sessions.delete(connId);
      return saved;
    } finally {
      this.changingTargets.delete(connId);
    }
  }

  // ---------- Schema ----------

  /**
   * 取 schema。优先内存 → 磁盘快照 → 真库 introspect。
   *
   * 🔴 v0.6.0：命中磁盘快照时**不能就此返回完事**。原来这里是
   *   「喂快照 → 直接 return」，`schemaCapturedAt` 之后再没人动它 ——
   *   注释里承诺的「先渲染快照再后台刷新」全仓无实现，
   *   于是 7 天 TTL 内的快照会把新表永久挡在树外（"刷新失效"的第三处根因）。
   *
   *   改为：快照立即返回（保住树首屏），同时**在后台回源**，
   *   拿到新结构后通过 schema 推送通道通知渲染层更新。
   */
  async getSchema(connId: string, opts: { force?: boolean } = {}): Promise<DatabaseMeta[]> {
    if (opts.force) return (await this.refreshSchema(connId)).databases;
    const s = this.sessions.get(connId);
    if (!s) throw new SessionError('NOT_CONNECTED', '连接未建立');
    if (s.cfg.type === 'postgresql') throw new SessionError('NOT_IMPLEMENTED', '请使用 PostgreSQL 目录入口');
    if (s.cfg.type === 'redis') throw new RedisWorkspaceError('NOT_IMPLEMENTED', '请使用 Redis 键浏览器');
    if (s.cfg.type === 'mongodb') throw new MongoWorkspaceError('NOT_IMPLEMENTED', '请使用 MongoDB 文档浏览器');

    if (s.schema) {
      if (s.schemaFromCache) this.refreshInBackground(connId);
      return s.schema;
    }

    const cached = this.cache.load(connId);
    if (cached.snapshot) {
      s.schema = cached.snapshot.databases;
      s.schemaCapturedAt = cached.snapshot.capturedAt;
      s.schemaFromCache = true;
      // 后台回源：快照只负责"立刻有东西看"，真库才是事实来源。
      // 并发去重用 inFlightSchema —— CONN_LIST 会对每个连接各调一次，不去重会打出一排 introspect。
      this.refreshInBackground(connId);
      return s.schema;
    }

    return (await this.refreshSchema(connId)).databases;
  }

  async refreshSchema(connId: string): Promise<{ databases: DatabaseMeta[]; capturedAt: number }> {
    const pending = this.activeBackgroundSchema(connId);
    if (pending) await pending;
    const s = this.sessions.get(connId);
    if (!s?.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    const gen = s.gen;
    const dbs = await this.introspect(s);
    if (s.gen !== gen) throw new SessionError('NOT_CONNECTED', '会话已断开，已丢弃结构刷新结果');
    return { databases: dbs, capturedAt: this.saveSchema(s, dbs) };
  }

  private saveSchema(s: Session, dbs: DatabaseMeta[]): number {
    const capturedAt = Date.now();
    this.cache.save(s.cfg.id, dbs, capturedAt);
    s.schema = dbs;
    s.schemaCapturedAt = capturedAt;
    s.schemaFromCache = false;
    return capturedAt;
  }

  private activeBackgroundSchema(connId: string): Promise<void> | undefined {
    if (this.sessions.get(connId)?.backgroundSchemaActive) return this.inFlightSchema.get(connId);
  }

  /**
   * 后台回源（快照兜底路径专用）。
   *
   * 三条纪律：
   *  1. **失败静默**：这是"锦上添花的刷新"，主调用方已经拿到快照可用了，
   *     在这里抛错只会把一次成功的读变成失败。连接未建立属正常态（还没连上）。
   *  2. **去重**：同一连接同时只允许一次在飞的回源。
   *  3. **只在结构真变了才推送库表**：每轮 introspect 都推一次会让渲染层白重渲染整棵树。
   */
  private refreshInBackground(connId: string): void {
    if (this.inFlightSchema.has(connId)) return;
    const s = this.sessions.get(connId);
    if (!s?.driver) return;

    const gen = s.gen;
    const inflight = (async () => {
      try {
        // 先交付快照，给本轮前台请求机会占用会话。
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (s.gen !== gen || s.runtime.state !== 'connected' || !s.schemaFromCache) return;
        s.backgroundSchemaActive = true;
        const before = s.schema;
        const dbs = await this.introspect(s);
        if (s.gen !== gen) return;
        const capturedAt = this.saveSchema(s, dbs);
        // 回源成功会刷新采集时间。仅当结构变化时重建上千节点的树。
        this.emitSchema(connId, schemaShapeChanged(before, dbs) ? dbs : undefined, capturedAt);
      } catch {
        // 见纪律 1：静默。快照仍可用，用户想强制刷新有刷新按钮。
      } finally {
        s.backgroundSchemaActive = false;
        this.inFlightSchema.delete(connId);
      }
    })();
    this.inFlightSchema.set(connId, inflight);
  }

  private async introspect(s: Session): Promise<DatabaseMeta[]> {
    const driver = s.driver;
    if (!driver || (s.runtime.state !== 'connected' && s.runtime.state !== 'busy')) {
      throw new SessionError('NOT_CONNECTED', `当前状态 ${s.runtime.state}，无法读取元数据`);
    }
    if (driver.engine === 'postgresql') throw new SessionError('NOT_IMPLEMENTED', '请使用 PostgreSQL 目录入口');
    if (driver.engine === 'redis') throw new RedisWorkspaceError('NOT_IMPLEMENTED', '请使用 Redis 键浏览器');
    if (driver.engine === 'mongodb') throw new MongoWorkspaceError('NOT_IMPLEMENTED', '请使用 MongoDB 文档浏览器');
    if (!this.beginQueryTracked(s)) throw new SessionError('BUSY', '连接正在处理其它请求，无法读取元数据');
    try {
      /**
       * 🔴 v0.6.0 缺陷修复：原来这里写死 `defaultDatabase ? [defaultDatabase] : undefined`，
       *   导致配了默认库的连接**永远只刷那一个库** —— 用户在另一个库里建了表，
       *   点「刷新」当然看不到新表。这是「刷新失效」的主因。
       *
       *   语义改为：**刷新就是刷新该连接可见的全部库**。
       *   defaultDatabase 只该影响「连上后默认落在哪个库」，不该收窄元数据范围 ——
       *   树是靠 schemas[connId] 全量渲染的，收窄了与树的需求直接矛盾。
       *
       * ⚠️ 传undefined **不够**：驱动层 introspect(undefined) 会回退到
       *   `cred.database ? [cred.database] : listDatabases()`（core-driver-mysql:517），
       *   配了库名的连接照样只扫一个库。所以必须显式列出全部可见库。
       */
      const visible = await driver.listDatabases();
      // 可见库为空（如受限账号只能看到一个未在 SCHEMATA 授权的库）时退回连接配置里的库，
      // 否则刷新会把树清空 —— 比"刷不全"更糟
      const targets = visible.length > 0 ? visible : s.cfg.defaultDatabase ? [s.cfg.defaultDatabase] : [];
      return await driver.introspect(targets);
    } catch (e) {
      await this.releaseFailedMysqlSession(s, driver, e);
      throw e;
    } finally {
      this.endQueryTracked(s, driver);
    }
  }

  /**
   * 读磁盘快照（不触发 introspect）。
   * 树首屏靠它立刻出结构 —— 用户不该为了看树等一轮 information_schema 查询。
   */
  snapshotInfo(connId: string): { databases: DatabaseMeta[]; stale: boolean; capturedAt: number } | null {
    const st = this.cache.load(connId);
    if (!st.snapshot) return null;
    return {
      databases: st.snapshot.databases,
      stale: st.stale,
      capturedAt: st.snapshot.capturedAt,
    };
  }

  schemaCapturedAt(connId: string): number | null {
    return this.sessions.get(connId)?.schemaCapturedAt ?? this.snapshotInfo(connId)?.capturedAt ?? null;
  }

  /** 连接的 schema 是否已从真库拉取过（区分"磁盘快照"与"本次会话真实数据"） */
  isSchemaLive(connId: string): boolean {
    const s = this.sessions.get(connId);
    return s?.schema != null && !s.schemaFromCache;
  }

  /** 取表元数据。网格要靠它判定可编辑性（B5 红线） */
  async getTable(connId: string, database: string, table: string, options?: TableLookupOptions): Promise<TableMeta | null> {
    if (options?.scope === 'table') {
      const pending = this.activeBackgroundSchema(connId);
      if (pending) await pending;
      const s = this.sessions.get(connId);
      if (!s?.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
      const driver = this.requireMysqlDriver(s.driver);
      if (!this.beginQueryTracked(s)) throw new SessionError('BUSY', '连接正在处理其它请求，无法读取表结构');
      try {
        const [db] = await driver.introspect([database], table);
        return db?.tables.find((t) => t.name === table) ?? null;
      } catch (e) {
        await this.releaseFailedMysqlSession(s, driver, e);
        throw e;
      } finally {
        this.endQueryTracked(s, driver);
      }
    }
    const dbs = await this.getSchema(connId);
    const db = dbs.find((d) => d.name === database);
    if (!db) return null;
    return db.tables.find((t) => t.name === table) ?? null;
  }

  // ---------- 对象元数据（C2 定义查看 / C9+A14 表信息） ----------

  /**
   * 查看对象定义（SHOW CREATE 原文，C2）。
   * 会话不活 → NOT_CONNECTED（跟随既有错误风格）；
   * 对象不存在/无权限 → NOT_FOUND，message 带服务端原文（不翻译、不吞）。
   */
  async getObjectDdl(
    connId: string,
    req: { database: string; name: string; kind: ObjectKind },
  ): Promise<{ kind: ObjectKind; name: string; database: string; ddl: string }> {
    const s = this.sessions.get(connId);
    if (!s || !s.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    const driver = this.requireMysqlDriver(s.driver);
    if (!this.beginQueryTracked(s)) {
      throw new SessionError('BUSY', `连接当前状态 ${s.runtime.state}，无法读取对象定义`);
    }
    try {
      const ddl = await driver.showCreateObject(req.database, req.name, req.kind);
      return { kind: req.kind, name: req.name, database: req.database, ddl };
    } catch (e) {
      await this.releaseFailedMysqlSession(s, driver, e);
      if (isMissingObjectError(e)) {
        const original = e instanceof Error ? e.message : String(e);
        throw new SessionError('NOT_FOUND', `对象 ${req.database}.${req.name} 不存在或无权查看：${original}`);
      }
      throw e;
    } finally {
      this.endQueryTracked(s, driver);
    }
  }

  /**
   * 表信息（C9 表信息面板 / A14 估算行数）：information_schema.TABLES 单行。
   *
   * 🔴 行数是 TABLE_ROWS 估算值，绝不做 SELECT COUNT(*)（驱动层同款红线，
   *    千万行表上一次精确 COUNT 就毁掉「最快查看器」的验收门槛）。
   * 表不存在 → NOT_FOUND。
   */
  async getTableInfo(
    connId: string,
    req: { database: string; table: string; includeIndexes?: boolean },
  ): Promise<TableInfo> {
    const s = this.sessions.get(connId);
    if (!s || !s.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    const driver = this.requireMysqlDriver(s.driver);
    if (!this.beginQueryTracked(s)) {
      throw new SessionError('BUSY', `连接当前状态 ${s.runtime.state}，无法读取表信息`);
    }
    try {
      const info = await driver.getTableInfo(req.database, req.table, {
        includeIndexes: req.includeIndexes === true,
      });
      if (!info) {
        throw new SessionError('NOT_FOUND', `表 ${req.database}.${req.table} 不存在`);
      }
      return info;
    } catch (e) {
      await this.releaseFailedMysqlSession(s, driver, e);
      throw e;
    } finally {
      this.endQueryTracked(s, driver);
    }
  }

  // ---------- V9：外键导航与候选值 ----------

  /**
   * 外键列表（按需单表查，不进 introspect）。
   *
   * 🔴 降级语义：表不存在 / 无权读 information_schema → **返回空数组**而不是抛错。
   *    理由：外键信息只是「少一个跳转链接」，不该让用户打不开表；
   *    而连接本身没建立（NOT_CONNECTED）仍然抛 —— 那是真故障，藏起来才是坑。
   */
  async getForeignKeys(connId: string, database: string, table: string): Promise<ForeignKeyDto[]> {
    const s = this.sessions.get(connId);
    if (!s || !s.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    const driver = this.requireMysqlDriver(s.driver);
    if (!this.beginQueryTracked(s)) {
      throw new SessionError('BUSY', `连接当前状态 ${s.runtime.state}，无法读取外键`);
    }
    try {
      const fks = await driver.listForeignKeys(database, table);
      return fks.map((fk) => ({
        constraintName: fk.constraintName,
        columns: fk.columns,
        referencedDatabase: fk.referencedDatabase,
        referencedTable: fk.referencedTable,
        referencedColumns: fk.referencedColumns,
        onDelete: fk.onDelete,
        onUpdate: fk.onUpdate,
      }));
    } catch (e) {
      if (isMissingObjectError(e)) return [];
      await this.releaseFailedMysqlSession(s, driver, e);
      throw e;
    } finally {
      this.endQueryTracked(s, driver);
    }
  }

  async getReferencingForeignKeys(connId: string, database: string, table: string): Promise<ReferencingForeignKeyMeta[]> {
    const s = this.sessions.get(connId);
    if (!s?.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    const driver = this.requireMysqlDriver(s.driver);
    if (!this.beginQueryTracked(s)) throw new SessionError('BUSY', '连接正在处理其它请求，无法读取引用关系');
    try {
      return await driver.listReferencingForeignKeys(database, table);
    } catch (e) {
      await this.releaseFailedMysqlSession(s, driver, e);
      throw e;
    } finally {
      this.endQueryTracked(s, driver);
    }
  }

  /**
   * 外键候选值（下拉数据源）。
   *
   * 🔴 LIMIT 由驱动层 buildReferencedValuesSql 钳制（≤500）——
   *    渲染层传什么都不会变成全表扫描（与 getTableInfo 绝不做 COUNT 同源）。
   * 这里不做「表不存在返回空」的降级：用户已经明确点了下拉，
   * 拿不到候选值必须把原因说出来（V1-V7 的教训：静默失效最伤信任）。
   */
  async lookupReferencedValues(
    connId: string,
    o: {
      database: string;
      table: string;
      valueColumn: string;
      displayColumn?: string | null;
      keyword?: string | null;
      limit?: number;
    },
  ): Promise<ReferencedValuesDto> {
    const s = this.sessions.get(connId);
    if (!s || !s.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    const driver = this.requireMysqlDriver(s.driver);
    if (!this.beginQueryTracked(s)) {
      throw new SessionError('BUSY', `连接当前状态 ${s.runtime.state}，无法读取候选值`);
    }
    try {
      return await driver.lookupReferencedValues({
        database: o.database,
        table: o.table,
        valueColumn: o.valueColumn,
        displayColumn: o.displayColumn ?? null,
        keyword: o.keyword ?? null,
        limit: o.limit,
      });
    } catch (e) {
      await this.releaseFailedMysqlSession(s, driver, e);
      throw e;
    } finally {
      this.endQueryTracked(s, driver);
    }
  }

  private requireMysqlDriver(driver: ActiveDriver): DriverLike {
    if (driver.engine !== undefined && driver.engine !== 'mysql') throw new SessionError('NOT_IMPLEMENTED', '此功能仅支持 MySQL');
    return driver;
  }

  redisPolicyChanged(connId: string, saved: ConnectionConfig): void {
    const session = this.sessions.get(connId);
    if (!session || session.cfg.type !== 'redis') return;
    const { readOnly, group, colorTag } = saved;
    session.cfg = { ...session.cfg, readOnly, group, colorTag };
    session.redisPolicyEpoch++;
    this.redis.invalidatePolicy(connId);
  }

  private async withRedisSession<T>(connId: string, action: (context: RedisContext) => Promise<T>, wasCancelled: () => boolean): Promise<T> {
    const heartbeat = this.redisHeartbeats.get(connId);
    if (heartbeat) await heartbeat;
    if (this.redisDisconnects.has(connId)) throw new RedisWorkspaceError('NOT_CONNECTED', 'Redis 连接正在释放');
    const session = this.sessions.get(connId);
    const driver = session?.driver;
    if (!session || !driver) throw new RedisWorkspaceError('NOT_CONNECTED', 'Redis 连接未建立');
    if (session.cfg.type !== 'redis' || driver.engine !== 'redis') {
      throw new RedisWorkspaceError('NOT_IMPLEMENTED', '该操作只适用于 Redis');
    }
    if (!driver.connected) {
      if (session.runtime.isLive()) await this.releaseRedisConnection(session, driver, 'Redis 连接已断开');
      throw new RedisWorkspaceError('NOT_CONNECTED', 'Redis 连接未建立');
    }
    if (!this.beginQueryTracked(session)) throw new RedisWorkspaceError('BUSY', 'Redis 连接正在使用');
    const generation = session.gen;
    const checkWritable = (policyEpoch?: number) => {
      if (this.readOnlyProvider?.(connId) ?? session.cfg.readOnly) {
        throw new RedisWorkspaceError('READ_ONLY', '只读连接不允许 Redis 写入');
      }
      if (session.gen !== generation || session.driver !== driver ||
          (policyEpoch !== undefined && session.redisPolicyEpoch !== policyEpoch)) {
        throw new RedisWorkspaceError('SOURCE_CHANGED', 'Redis 连接或权限已变化，请重新预演');
      }
    };
    let lostMessage: string | null = null;
    try {
      const result = await action({ driver, config: session.cfg, policyEpoch: session.redisPolicyEpoch, checkWritable });
      if (!driver.connected) lostMessage = 'Redis 连接已断开';
      return result;
    } catch (error) {
      const problem = describeRedisError(error);
      if (!driver.connected || (error && typeof error === 'object' && 'reusable' in error && error.reusable === false)) {
        lostMessage = problem.message;
      }
      throw problem;
    } finally {
      if (session.gen === generation && session.driver === driver) {
        if (lostMessage !== null) await this.releaseRedisConnection(session, driver, wasCancelled() ? null : lostMessage);
        else this.endQueryTracked(session);
      }
    }
  }

  private async releaseRedisConnection(session: Session, driver: RedisSessionDriver, errorMessage: string | null = null, explicit = false): Promise<void> {
    const connId = session.cfg.id;
    session.driver = null;
    session.redisCatalog = undefined;
    this.redis.invalidateConnection(connId);
    const release = (async () => {
      if (explicit) {
        if (this.redisHeartbeats.has(connId)) driver.abortQuery();
        await this.redis.cancelConnection(connId);
      }
      try {
        await driver.close();
      } catch (error) {
        logger.warn('Redis 连接释放失败', describeRedisError(error));
      }
      this.keepAliveFailures.delete(connId);
      this.disarmKeepAliveIfIdle();
      const before = session.runtime.state;
      if (errorMessage !== null) session.runtime.onNetworkBreak(errorMessage);
      else if (explicit || session.runtime.isLive()) session.runtime.disconnect();
      if (session.runtime.state !== before) this.emitState(connId);
    })();
    this.redisDisconnects.set(connId, release);
    try {
      await release;
    } finally {
      this.redisDisconnects.delete(connId);
    }
  }

  mongoPolicyChanged(connId: string, saved: ConnectionConfig): void {
    const session = this.sessions.get(connId);
    if (!session || session.cfg.type !== 'mongodb') return;
    const { readOnly, group, colorTag } = saved;
    session.cfg = { ...session.cfg, readOnly, group, colorTag };
    session.mongoPolicyEpoch++;
    this.mongo.invalidatePolicy(connId);
  }

  private async withMongoSession<T>(connId: string, action: (context: MongoContext) => Promise<T>, cancelled: () => boolean): Promise<T> {
    await this.mongoHeartbeats.get(connId);
    if (this.mongoDisconnects.has(connId)) throw new MongoWorkspaceError('NOT_CONNECTED', 'MongoDB 连接正在释放');
    const session = this.sessions.get(connId);
    const driver = session?.driver;
    if (!session || !driver) throw new MongoWorkspaceError('NOT_CONNECTED', 'MongoDB 连接未建立');
    if (session.cfg.type !== 'mongodb' || driver.engine !== 'mongodb') {
      throw new MongoWorkspaceError('NOT_IMPLEMENTED', '该操作只适用于 MongoDB');
    }
    if (!driver.connected) {
      if (session.runtime.isLive()) await this.releaseMongoConnection(session, driver, 'MongoDB 连接已断开');
      throw new MongoWorkspaceError('NOT_CONNECTED', 'MongoDB 连接未建立');
    }
    if (!this.beginQueryTracked(session)) throw new MongoWorkspaceError('BUSY', 'MongoDB 连接正在使用');
    const generation = session.gen;
    const checkWritable = (policyEpoch?: number) => {
      if (this.readOnlyProvider?.(connId) ?? session.cfg.readOnly) {
        throw new MongoWorkspaceError('READ_ONLY', '只读连接不允许 MongoDB 写入');
      }
      if (generation !== session.gen || session.driver !== driver ||
          (policyEpoch !== undefined && policyEpoch !== session.mongoPolicyEpoch)) {
        throw new MongoWorkspaceError('SOURCE_CHANGED', 'MongoDB 连接或权限已变化，请重新预演');
      }
    };
    let lostMessage: string | null = null;
    try {
      const result = await action({ driver, config: session.cfg, policyEpoch: session.mongoPolicyEpoch, checkWritable });
      if (!driver.connected) lostMessage = 'MongoDB 连接已断开';
      return result;
    } catch (error) {
      const problem = describeMongoError(error);
      if (!driver.connected || (error && typeof error === 'object' && 'reusable' in error && error.reusable === false)) {
        lostMessage = problem.message;
      }
      throw problem;
    } finally {
      if (generation === session.gen && session.driver === driver) {
        if (lostMessage !== null) await this.releaseMongoConnection(session, driver, cancelled() ? null : lostMessage);
        else this.endQueryTracked(session);
      }
    }
  }

  private async releaseMongoConnection(session: Session, driver: MongoSessionDriver, errorMessage: string | null = null, explicit = false): Promise<void> {
    const connId = session.cfg.id;
    session.driver = null;
    driver.setOnRoleChange(null);
    const release = (async () => {
      if (explicit) {
        const heartbeat = this.mongoHeartbeats.get(connId);
        if (heartbeat) driver.abortQuery();
        await this.mongo.cancelConnection(connId);
        await heartbeat;
      }
      await this.mongo.invalidateConnection(connId);
      try {
        await driver.close();
      } catch (error) {
        logger.warn('MongoDB 连接释放失败', describeMongoError(error));
      }
      this.keepAliveFailures.delete(connId);
      this.disarmKeepAliveIfIdle();
      const before = session.runtime.state;
      if (errorMessage !== null) session.runtime.onNetworkBreak(errorMessage);
      else if (explicit || session.runtime.isLive()) session.runtime.disconnect();
      if (session.runtime.state !== before) this.emitState(connId);
    })();
    this.mongoDisconnects.set(connId, release);
    try {
      await release;
    } finally {
      this.mongoDisconnects.delete(connId);
    }
  }

  private pgSession(connId: string): { session: Session; driver: PgDriver } {
    const session = this.sessions.get(connId);
    const driver = session?.driver;
    if (!session || !driver) throw new PgDriverError('NOT_CONNECTED', 'PostgreSQL 连接未建立');
    if (driver.engine !== 'postgresql') throw new PgDriverError('NOT_IMPLEMENTED', '该操作只适用于 PostgreSQL');
    return { session, driver };
  }

  private async withPgSession<T>(
    connId: string,
    action: (session: Session, driver: PgDriver) => Promise<T>,
  ): Promise<T> {
    const { session, driver } = this.pgSession(connId);
    if (!this.beginQueryTracked(session)) throw new PgDriverError('BUSY', 'PostgreSQL 连接正在使用');
    try {
      return await action(session, driver);
    } catch (error) {
      await this.releaseFailedPgSession(session, driver, error);
      throw describePgError(error);
    } finally {
      this.endQueryTracked(session);
    }
  }

  private async releaseFailedPgSession(session: Session, driver: PgDriver, error: unknown): Promise<void> {
    if (!pgConnectionLost(error) || session.driver !== driver) return;
    const tunnel = session.tunnel;
    session.driver = null;
    session.tunnel = null;
    this.pgInvalidateConnection(session.cfg.id);
    driver.abortQuery();
    try {
      await driver.close();
    } catch (cleanup) {
      logger.warn('PostgreSQL 断线资源清理返回错误', describePgError(cleanup));
    } finally {
      await this.closeTunnel(tunnel);
      session.runtime.onNetworkBreak(describePgError(error).message);
      this.emitState(session.cfg.id);
    }
  }

  async pgCatalog(config: ConnectionConfig, refresh: boolean): Promise<PgCatalogResult> {
    const connId = config.id;
    if (config.type !== 'postgresql') throw new PgDriverError('NOT_IMPLEMENTED', '连接类型不支持 PostgreSQL 目录');
    const driver = this.sessions.get(connId)?.driver;
    const database = driver?.engine === 'postgresql' ? driver.database : config.defaultDatabase || config.user;
    if (driver?.engine !== 'postgresql') {
      return await this.pgCatalogCache?.load(config, database) ?? {
        database: null, databases: [], activeDatabase: null, fromCache: true, capturedAt: null,
      };
    }
    const current = this.pgCatalogs.get(connId);
    if (!refresh && current?.driver === driver) return current.result;
    return this.withPgSession(connId, async (_session, scoped) => {
      const query = scoped.query.bind(scoped);
      const databases = await listPgDatabases(query);
      const data = await readPgCatalog(query, scoped.database);
      const result = { database: data, databases, activeDatabase: data.name, fromCache: false, capturedAt: Date.now() };
      await this.pgCatalogCache?.save(config, result);
      this.pgCatalogs.set(connId, { driver: scoped, result });
      return result;
    });
  }

  async pgSwitchDatabase(
    config: ConnectionConfig, database: string, password: string | null, credentials: ConnectionCredentials,
    beforeRelease?: () => void,
  ): Promise<DriverHandshake> {
    if (config.type !== 'postgresql') throw new PgDriverError('NOT_IMPLEMENTED', '连接类型不支持 PostgreSQL 切库');
    const connId = config.id;
    const session = this.sessions.get(connId);
    if (this.isChangingTarget(connId) || this.handshakes.has(connId) || session?.reconnectBusy ||
        session?.runtime.state === 'connecting' || session?.runtime.state === 'busy') {
      throw new PgDriverError('BUSY', '请等当前 PostgreSQL 操作结束后再切换数据库');
    }
    const next = { ...config, defaultDatabase: database };
    const driver = session?.driver;
    if (!session || driver?.engine !== 'postgresql' || !session.runtime.isLive()) {
      // 旧会话已经为切库释放时，只允许补录凭据重试刚刚校验过的目标。
      if (session?.runtime.state === 'failed' && !connectionTargetChanged(session.cfg, next)) {
        return this.connect(next, password, credentials);
      }
      throw new PgDriverError('NOT_CONNECTED', '请先建立 PostgreSQL 连接再切换数据库');
    }
    if (connectionTargetChanged(session.cfg, { ...config, defaultDatabase: session.cfg.defaultDatabase })) {
      throw new PgDriverError('SOURCE_CHANGED', 'PostgreSQL 连接配置已变更，请重新连接');
    }
    if (driver.database === database) {
      return { serverVersion: driver.serverVersion ?? '', elapsedMs: 0, currentDatabase: database };
    }
    this.changingTargets.add(connId);
    try {
      if (!(await listPgDatabases(driver.query.bind(driver))).includes(database)) {
        throw new PgDriverError('NOT_FOUND', '当前账号无权连接此 PostgreSQL 库或库已不存在');
      }
      if (session.driver !== driver || !session.runtime.isLive()) throw new PgDriverError('NOT_CONNECTED', 'PostgreSQL 连接已断开');
      beforeRelease?.();
      await this.disconnect(connId);
      return await this.connectSession(next, password, credentials);
    } finally {
      this.changingTargets.delete(connId);
    }
  }

  pgOpenTable(req: PgOpenTableRequest, ownerId: number): Promise<PgOpenTableResult> {
    return this.withPgQuery(req.connId, req.queryId, ownerId, 'PostgreSQL 表浏览', async (driver, queryId, cancelled) => {
      const relation = await requirePgRelation(driver, req.target);
      const { sql, params, table, limit, stableOrder, estimatedRows } = buildPgOpenTable(req, relation, driver.maxIdentifierLength);
      const result = await runPgRead(driver, { sql, params, relation, limit, queryId, cancelled });
      return { ...result, table, stableOrder, estimatedRows, capturedAt: Date.now() };
    });
  }

  pgObjectInfo(req: PgObjectInfoRequest): Promise<PgObjectInfoResult> {
    return this.withPgSession(req.connId, (_session, driver) => pgObjectInfo(driver, req));
  }

  pgForeignKeys(connId: string, target: PgTableTarget): Promise<PgForeignKeysResult> {
    return this.withPgSession(connId, (_session, driver) => pgForeignKeys(driver, target));
  }

  pgRunQuery(
    req: PgRunQueryRequest, ownerId: number, onProgress?: (payload: ColumnarPayload, queryId: string) => void,
  ): Promise<QueryOutcomeDto> {
    if (typeof req.sql !== 'string' || splitStatements(req.sql, 'postgresql').length !== 1) {
      throw new PgDriverError('VALIDATION', 'PostgreSQL 查询入口每次只执行一条只读语句');
    }
    const guard = checkReadOnly(req.sql, 'postgresql', { requireQualifiedRelations: true });
    if (!guard.allowed) throw new PgDriverError('READ_ONLY', guard.message);
    return this.withPgQuery(req.connId, req.queryId, ownerId, req.sql, async (driver, queryId, cancelled) => {
      requirePgDatabase(driver, req.database);
      return runPgRead(driver, {
        sql: req.sql, params: [], schema: req.schema, queryId, cancelled,
        onProgress: onProgress ? payload => onProgress(payload, queryId) : undefined,
      });
    });
  }

  private withPgQuery<T>(
    connId: string, clientId: string | null | undefined, ownerId: number, sql: string,
    action: (driver: PgDriver, queryId: string, cancelled: () => boolean) => Promise<T>,
  ): Promise<T> {
    return this.withPgSession(connId, async (_session, driver) => {
      const queryId = typeof clientId === 'string' && clientId ? clientId : randomUUID();
      if (this.running.has(queryId)) throw new PgDriverError('BUSY', '查询句柄正在使用');
      let stop: Promise<boolean> | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const handle: RunningQuery = {
        queryId, connectionId: connId, sql, ownerId, startedAt: Date.now(), cancelled: false,
        cancel: () => {
          handle.cancelled = true;
          if (stop) return stop;
          timer = setTimeout(() => driver.abortQuery(), STREAM_STOP_TIMEOUT_MS);
          stop = driver.cancel();
          return stop;
        },
      };
      this.running.set(queryId, handle);
      try {
        return await action(driver, queryId, () => handle.cancelled);
      } finally {
        await stop;
        clearTimeout(timer);
        this.running.delete(queryId);
      }
    });
  }

  private requirePgWritable(session: Session): void {
    if (this.readOnlyProvider?.(session.cfg.id) ?? session.cfg.readOnly) {
      throw new PgDriverError('READ_ONLY', '只读连接不允许 PostgreSQL 写入');
    }
  }

  pgPrepareMutation(req: PgPrepareMutationRequest, ownerId: number): Promise<PgPrepareMutationResult> {
    if (req.mode !== 'grid' && req.mode !== 'editor') throw new PgDriverError('VALIDATION', 'PostgreSQL 预演模式无效');
    return this.withPgSession(req.connId, async (session, driver) => {
      for (const [id, entry] of this.pgPlans) {
        if (entry.ownerId === ownerId && entry.connId === req.connId) this.pgPlans.delete(id);
      }
      const generation = session.pgPolicyEpoch;
      const { preview, plan } = await preparePgPlan(driver, req, () => this.requirePgWritable(session));
      if (generation !== session.pgPolicyEpoch) throw new PgDriverError('SOURCE_CHANGED', '连接或权限在预演期间变化，请重新预演');
      const planId = plan ? randomUUID() : null;
      if (plan && planId) this.pgPlans.set(planId, { plan, ownerId, connId: req.connId, generation });
      return { ...preview, planId, environment: { group: session.cfg.group, colorTag: session.cfg.colorTag } };
    });
  }

  pgConfirmMutation(planId: string, ownerId: number, queryId?: string): Promise<PgConfirmMutationResult> {
    const pending = this.pgPlans.get(planId);
    if (!pending || pending.ownerId !== ownerId) throw new PgDriverError('SOURCE_CHANGED', '预演不存在、已使用或不属于此窗口');
    this.pgPlans.delete(planId);
    return this.withPgQuery(pending.connId, queryId, ownerId, 'PostgreSQL 修改确认', async (driver, _id, cancelled) => {
      const session = this.sessions.get(pending.connId)!;
      const checkPermission = () => {
        this.requirePgWritable(session);
        if (session.pgPolicyEpoch !== pending.generation) throw new PgDriverError('SOURCE_CHANGED', '连接或权限已变化，请重新预演');
      };
      const result = await executePgPlan(driver, pending.plan, checkPermission, cancelled);
      if (result.error) await this.releaseFailedPgSession(session, driver, result.error);
      return { ...result, connectionId: pending.connId };
    });
  }

  pgDiscardMutation(planId: string, ownerId: number): boolean {
    return this.pgPlans.get(planId)?.ownerId === ownerId && this.pgPlans.delete(planId);
  }

  pgInvalidateConnection(connId: string, saved?: ConnectionConfig): void {
    const session = this.sessions.get(connId);
    if (session?.cfg.type === 'postgresql') {
      session.pgPolicyEpoch++;
      if (saved) {
        const { readOnly, group, colorTag } = saved;
        session.cfg = { ...session.cfg, readOnly, group, colorTag };
      }
    }
    for (const [id, entry] of this.pgPlans) {
      if (entry.connId === connId) this.pgPlans.delete(id);
    }
  }

  pgReleaseOwner(ownerId: number): void {
    for (const [id, entry] of this.pgPlans) {
      if (entry.ownerId === ownerId) this.pgPlans.delete(id);
    }
    for (const handle of this.running.values()) {
      if (handle.ownerId === ownerId) void handle.cancel();
    }
  }

  // ---------- 查询 ----------

  /**
   * 打开表 —— 网格首屏走这条路径。
   *
   * 排序与过滤都在 SQL 里完成（R10 副作用导致客户端排序不可靠）。
   * 结果编码时传列定义 dataType，把数值列还原成真数值。
   */
  async openTable(connId: string, o: OpenTableOptions): Promise<QueryOutcome> {
    const limit = Number.isFinite(o.limit) ? Math.max(0, Math.floor(o.limit!)) : DEFAULT_PAGE_SIZE;
    const cached = this.sessions.get(connId)?.schema?.find((db) => db.name === o.database)
      ?.tables.find((table) => table.name === o.table && (table.kind === 'table' || table.kind === 'view'));
    // 树缓存未加载跨库外键的目标表时，读取该表就足以完成数据编码。
    const table = cached ?? await this.getTable(connId, o.database, o.table, { scope: 'table' });
    const built = buildOpenTableSql({
      database: o.database,
      table: o.table,
      limit: limit + 1,
      offset: o.offset ?? 0,
      orderBy: o.orderBy,
      where: o.where ?? null,
      whereParams: o.whereParams ?? [],
    });
    return this.runQuery(connId, built.sql, built.params, {
      pageLimit: limit,
      gridTarget: { database: o.database, table: o.table, kind: table?.kind, columns: table?.columns },
    });
  }

  /**
   * 执行任意 SQL。
   *
   * 只读连接在进入驱动前先过 AST 白名单（fail-closed）。
   * 这是**唯一**的安全层 —— UI 置灰不算数。
   */
  async runQuery(
    connId: string,
    sql: string,
    params: unknown[] = [],
    opts: {
      columnTypes?: (string | undefined)[];
      queryId?: string | null;
      database?: string | null;
      onProgress?: (payload: ColumnarPayload, queryId: string) => void;
      pageLimit?: number;
      /** 只由目录打开表和精确计数提供，编辑器显式查询仍按自己的会话对象执行。 */
      gridTarget?: GridTarget & { columns?: TableMeta['columns'] };
    } = {},
  ): Promise<QueryOutcome> {
    const pending = this.activeBackgroundSchema(connId);
    if (pending) await pending;
    const s = this.sessions.get(connId);
    const driver = s?.driver;
    if (!s || !driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    if (driver.engine === 'postgresql') throw new SessionError('NOT_IMPLEMENTED', '请使用 PostgreSQL 查询入口');
    if (driver.engine === 'redis') throw new RedisWorkspaceError('NOT_IMPLEMENTED', 'Redis 连接不执行 SQL');
    if (driver.engine === 'mongodb') throw new MongoWorkspaceError('NOT_IMPLEMENTED', 'MongoDB 连接不执行 SQL');

    const statementKind = statementKindOf(sql, 'mysql');
    const readOnly = this.readOnlyProvider?.(connId) ?? s.cfg.readOnly;
    const systemRead = statementKind === 'select' && opts.gridTarget?.database.toLowerCase() === 'information_schema';
    const guard = readOnly || systemRead || (statementKind === 'select' && driver.queryRows) ? checkReadOnly(sql, 'mysql') : null;
    if (readOnly && guard && !guard.allowed) {
      throw new SessionError('READ_ONLY', `只读连接：${guard.message}`);
    }

    // 一次执行只走一种路径。流式查询失败时不能重新发送 SQL。
    const streamRows = statementKind === 'select' && guard?.allowed ? driver.queryRows?.bind(driver) : undefined;
    const queryId = opts.queryId || randomUUID();
    if (this.running.has(queryId)) throw new SessionError('BUSY', '查询句柄正在使用');
    if (!this.beginQueryTracked(s)) {
      throw new SessionError('BUSY', `连接当前状态 ${s.runtime.state}，无法执行查询`);
    }

    const startedAt = Date.now();
    let cancelled = false;
    let stopRequest: Promise<boolean> | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let forceStopped = false;
    const requestStop = () => {
      if (stopRequest) return stopRequest;
      stopRequest = driver.cancel().catch(() => false);
      if (streamRows && driver.abortQuery) {
        stopTimer = setTimeout(() => {
          forceStopped = true;
          driver.abortQuery?.();
        }, STREAM_STOP_TIMEOUT_MS);
      }
      return stopRequest;
    };
    const waitForStop = async () => {
      // 查询可能先读到 EOF，仍要等管理命令落定才能放行下一条语句。
      await stopRequest;
      clearTimeout(stopTimer);
      if (forceStopped) throw new DriverError('查询停止未在限定时间内完成，连接已断开', 'PROTOCOL_CONNECTION_LOST');
    };
    const handle: RunningQuery = {
      queryId,
      connectionId: connId,
      sql,
      startedAt,
      cancelled: false,
      cancel: async () => {
        cancelled = true;
        handle.cancelled = true;
        return requestStop();
      },
    };
    this.running.set(queryId, handle);

    try {
      // 查询标签声明的库与会话当前库不一致时补一条 USE（同一库不重复发，省一个来回）。
      // beginQuery 已把该连接上的查询串行化，USE + 查询不会与其他语句交错。
      const changeDb = opts.database !== s.currentDb ? opts.database : null;
      if (changeDb || opts.gridTarget) {
        try {
          if (changeDb) {
            await driver.query('USE ' + quoteDb(changeDb));
            s.currentDb = changeDb;
          }
          if (opts.gridTarget && !cancelled) {
            await checkMysqlTarget(driver, opts.gridTarget, systemRead && guard?.allowed === true ? 'system-read' : 'existing');
          }
        } catch (error) {
          if (!cancelled || !isQueryInterrupted(error)) throw error;
        }
        // 取消可能只中断了 USE 或识别表名的 SHOW，不能继续发送目标查询。
        if (cancelled) {
          await waitForStop();
          if (changeDb) s.currentDb = null;
          return {
            payload: encodeColumnar([], []), elapsedMs: Date.now() - startedAt,
            rowCount: 0, affectedRows: 0, insertId: null, statementKind,
            info: null, warnings: 0, cancelled: true, truncated: false, queryId,
          };
        }
      }
      let fields: FieldMeta[] = [];
      let columnTypes = opts.columnTypes;
      const onFields = (incoming: FieldMeta[]) => {
        fields = incoming;
        if (opts.gridTarget?.columns) columnTypes = gridColumnTypes(fields, opts.gridTarget.columns);
      };
      let rows: unknown[][];
      let truncated = false;
      const { pageLimit } = opts;
      let hasMore = false;
      let packet: QueryResult | null = null;
      if (streamRows) {
        const collected = createResultCollector();
        try {
          await streamRows(sql, params, {
            onFields,
            onRow: (row) => {
              // 预算停止后继续排空已到达的包，不保留或再编码它们。
              if (stopRequest) return;
              if (collected.rows.length === pageLimit) {
                hasMore = true;
                return;
              }
              if (!collected.add(row)) {
                truncated = true;
                void requestStop();
                return;
              }
              if (opts.onProgress && STREAM_PREVIEW_ROWS.includes(collected.rows.length) && collected.bytes <= STREAM_PREVIEW_BYTES) {
                opts.onProgress(encodeColumnar(collected.rows, describeFields(fields), columnTypes), queryId);
              }
            },
          });
        } catch (error) {
          if (!stopRequest || !isQueryInterrupted(error)) throw error;
        }
        rows = collected.rows;
      } else {
        try {
          packet = await driver.query(sql, params);
        } catch (error) {
          if (!cancelled || !isQueryInterrupted(error)) throw error;
        }
        const packetRows = packet?.rows ?? [];
        hasMore = pageLimit !== undefined && packetRows.length > pageLimit;
        const budget = applyResultBudget(hasMore ? packetRows.slice(0, pageLimit) : packetRows);
        rows = budget.rows;
        onFields(packet?.fields ?? []);
        truncated = budget.truncated;
        if (!cancelled && /^(?:CHECK|ANALYZE|OPTIMIZE|REPAIR)\s+TABLE\b/i.test(sql.trimStart())) {
          const typeIndex = fields.findIndex((field) => field.name.toLowerCase() === 'msg_type');
          const messageIndex = fields.findIndex((field) => field.name.toLowerCase() === 'msg_text');
          const failure = typeIndex < 0 ? undefined : packetRows.find((row) => String(row[typeIndex]).toLowerCase() === 'error');
          if (failure) throw new SessionError('INTERNAL', String(failure[messageIndex] ?? '表维护失败'));
        }
      }
      await waitForStop();
      // 用户自己写了 USE xxx：以它为准 —— 否则 currentDb 缓存是陈旧的，
      // 后续带 database 的查询会误判"库没变"而送错库。
      //
      // 🔴 锚定必须容忍前置注释/空白行：脚本里 `/* 切换库 */ USE other_db` 很常见，
      //    旧正则 `^\s*USE` 匹配不到 → currentDb 仍停在上一条声明的库 → 下一条带
      //    database 的查询会误判「库没变」而**跳过补 USE**，语句在错误库里执行。
      //    只跳过普通块注释与行注释，不解析可执行注释（`/*!`）—— 那种语句由守卫层判。
      const selectedDatabase = databaseSelectedByUse(sql);
      if (selectedDatabase) s.currentDb = cancelled ? null : selectedDatabase;
      const elapsedMs = Date.now() - startedAt;
      const descriptors = describeFields(fields);
      const payload = encodeColumnar(rows, descriptors, columnTypes);
      const rowCount = rows.length;
      const table = extractSingleTable(sql, 'mysql');
      let source = table;
      if (source && source.database === null) {
        const physicalTable = source.table;
        const databases = new Set(descriptors.flatMap((field) =>
          field.sourceTable === physicalTable && field.sourceDatabase && field.sourceColumn ? [field.sourceDatabase] : [],
        ));
        source = { ...source, database: databases.size === 1 ? [...databases][0] : s.currentDb };
      }
      return {
        payload,
        elapsedMs,
        rowCount,
        // 判据用 statementKind 而不是「有没有列」：空结果集（0 行但有列）也该
        // 报 0 行，而 OkPacket 才取服务端真实的受影响行数。
        affectedRows: statementKind === 'select' ? rowCount : packet?.affectedRows ?? 0,
        insertId: packet?.insertId ?? null,
        statementKind,
        info: packet?.info ?? null,
        warnings: packet?.warnings ?? 0,
        cancelled,
        truncated,
        ...(pageLimit === undefined ? {} : { hasMore: hasMore && !truncated && !cancelled }),
        queryId,
        currentDatabase: s.currentDb,
        source,
      };
    } catch (e) {
      await this.releaseFailedMysqlSession(s, driver, e);
      throw e;
    } finally {
      await stopRequest;
      clearTimeout(stopTimer);
      this.running.delete(queryId);
      this.endQueryTracked(s, driver);
    }
  }

  /** 取消查询。找不到句柄不算错误（查询可能刚好跑完） */
  async cancelQuery(queryId: string, ownerId?: number): Promise<boolean> {
    const h = this.running.get(queryId);
    if (!h || (h.ownerId !== undefined && ownerId !== undefined && h.ownerId !== ownerId)) return false;
    return h.cancel();
  }

  async cancelAll(connId: string): Promise<number> {
    let n = 0;
    for (const h of [...this.running.values()]) {
      if (h.connectionId === connId) {
        await h.cancel();
        n++;
      }
    }
    return n;
  }

  listRunning(ownerId?: number): { queryId: string; connectionId: string; sql: string; elapsedMs: number }[] {
    const now = Date.now();
    return [...this.running.values()].filter(h => ownerId === undefined || h.ownerId === undefined || h.ownerId === ownerId).map((h) => ({
      queryId: h.queryId,
      connectionId: h.connectionId,
      sql: h.sql,
      elapsedMs: now - h.startedAt,
    }));
  }

  // ---------- 写操作 ----------

  /**
   * 应用一个 mutation 计划（保存预演确认后）。
   *
   * 网格写入按事务回滚。MySQL DDL 会隐式提交，目录删除、清空和重命名每次只处理一张表。
   * 只读连接在这里【再拦一次】 —— 纵深防御，不依赖调用方自觉。
   *
   * 🔴 T08/R15：逐条核对预期影响行数。
   *
   * 旧实现只把 `affectedRows` **求和**返回。于是一行 UPDATE 因为原值冲突命中 0 行时，
   * 它只是让总数少 1，其余语句照常 COMMIT —— 用户看到「影响 N 行」，其中一条改动
   * **根本没落库却被告知成功**。
   *
   * 现在：语句可声明 `expect: 'one'`，执行后逐条用 `interpretResult` 判定
   * （1 → ok；0 → conflict；>1 → ambiguous）。任一不符 → 立即回滚整批，返回
   * 结构化冲突明细（不抛异常），由渲染层保留草稿并引导用户处理。
   */
  async applyMutation(
    connId: string,
    database: string,
    statements: MutationApplyRequest['statements'],
    mode?: MutationApplyRequest['mode'],
    gridTable?: MutationApplyRequest['gridTable'],
    tableDdl?: MutationApplyRequest['tableDdl'],
  ): Promise<MutationApplyResult> {
    const s = this.sessions.get(connId);
    if (!s) throw new SessionError('NOT_CONNECTED', '连接未建立');
    if (!s.driver) throw new SessionError('NOT_CONNECTED', '连接未建立');
    const driver = this.requireMysqlDriver(s.driver);

    if (this.readOnlyProvider?.(connId) ?? s.cfg.readOnly) {
      throw new SessionError('READ_ONLY', '只读连接不允许写操作');
    }

    // 目录操作的声明必须先于空计划快捷返回做校验。DDL 隐式提交，不能事后靠行数判定冲突。
    if (tableDdl !== undefined) {
      const st = Array.isArray(statements) && statements.length === 1 ? statements[0] : undefined;
      const requiredMode = tableDdl?.action === 'copy-data' ? 'grid-write' : 'ddl';
      if (mode !== requiredMode || gridTable !== undefined || identifierIssue(database) ||
          !validTableDdlTarget(tableDdl?.table) ||
          !st || !Array.isArray(st.params) || st.params.length || st.kind !== undefined ||
          (st.expect !== undefined && st.expect !== 'any')) {
        throw new SessionError('VALIDATION', '目录操作需提供完整表结构和单条预演语句，请刷新表结构后重试。');
      }
      // 首次异步操作前固定双方身份、表结构和唯一允许的语句。调用方之后修改原请求无效。
      tableDdl = structuredClone(tableDdl);
      const sql = catalogStatement(database, tableDdl);
      if (st.sql !== sql) throw new SessionError('VALIDATION', '语句与预演的操作或目标表不一致。');
      statements = [{ sql, params: [] }];
    } else if (mode === undefined) {
      mode = 'grid-write';
    }
    const expected = tableDdl?.table ?? gridTable;
    if (statements.length === 0) {
      return { affected: 0, elapsedMs: 0, insertIds: [], outcome: 'ok', conflicts: [], committed: true };
    }

    /**
     * 🔴 V10 的主进程兜底（真防线）：逐条过 AST 结构白名单。
     *
     * 渲染层的 validateSqlExpression 只是即时反馈，能被绕过（改包 / 直接调 IPC）；
     * 只读守卫只服务「只读连接」，正常连接的写链路此前**没有任何 AST 校验** ——
     * 表达式值一旦原样嵌入，就等于把「渲染层拼的 SQL 文本」直接送进数据库。
     *
     * 这里在事务开始【之前】全量校验：任一条不合规 → 整批拒绝、一条都不执行
     * （与保存预演「一轮保存 = 单事务、任一失败整轮回滚」的语义一致）。
     *
     * T08 补充：DDL 入口（树右键删除/清空表）走 `checkDdlStatement`，否则
     * `DROP TABLE` 会被表达式白名单误拒 —— 那是把两类语义混用造成的既有缺陷。
     */
    if (gridTable !== undefined && (mode !== 'grid-write' || identifierIssue(database) || identifierIssue(gridTable?.name))) {
      throw new SessionError('VALIDATION', '网格预演的目标库表无效');
    }
    const target = gridTable && quoteQualified([database, gridTable.name]);
    for (const st of statements) {
      const guard =
        mode === 'ddl' ? checkDdlStatement(st.sql, 'mysql') : checkMutationStatement(st.sql, 'mysql');
      if (!guard.allowed) {
        // VALIDATION 而不是 READ_ONLY：这不是「连接只读」，是语句结构不合规
        throw new SessionError('VALIDATION', `写语句被安全校验拒绝：${guard.message}`);
      }
      // 仅新网格契约使用 core-mutation 的三种限定目标模板。不能锁甲表却写乙表。
      if (target && !st.sql.startsWith(`UPDATE ${target} SET `) &&
          !st.sql.startsWith(`DELETE FROM ${target} WHERE `) && !st.sql.startsWith(`INSERT INTO ${target} (`)) {
        throw new SessionError('VALIDATION', '写语句与网格预演的目标表不一致');
      }
    }

    if (!this.beginQueryTracked(s)) {
      throw new SessionError('BUSY', `连接当前状态 ${s.runtime.state}，无法执行写操作`);
    }

    const startedAt = Date.now();
    const insertIds: (number | string | null)[] = [];
    let affected = 0;

    try {
      await driver.query('START TRANSACTION');
      let checkingTable = !!expected;
      try {
        if (database) {
          await driver.query('USE ' + quoteDb(database));
          s.currentDb = database;
        }
        if (expected) {
          if (tableDdl) {
            await checkCatalogOperation(driver, database, tableDdl);
          } else {
            await driver.query(`SELECT 1 FROM ${target} LIMIT 0`);
            await checkMysqlTarget(driver, { database, table: expected.name, kind: 'table' });
            const live = await driver.introspect([database], expected.name);
            if (!matchesGridTable(database, expected, live)) throw gridSchemaChanged();
          }
          if (s.driver !== driver) throw new SessionError('NOT_CONNECTED', '连接已变化，请重新预演');
          if (this.readOnlyProvider?.(connId) ?? s.cfg.readOnly) {
            throw new SessionError('READ_ONLY', '只读连接不允许写操作');
          }
        }
        checkingTable = false;
        for (let idx = 0; idx < statements.length; idx++) {
          const st = statements[idx];
          const res = await driver.query(st.sql, st.params ?? []);
          const rows = res.affectedRows ?? 0;

          // T08：只有声明了 expect:'one' 的语句才核对行数（DDL 缺省 'any'）
          if ((st.expect ?? 'any') === 'one') {
            const verdict = interpretResult(rows);
            if (verdict.kind !== 'ok') {
              const conflict: MutationConflict = {
                index: idx,
                kind: st.kind ?? 'update',
                expect: 'one',
                actual: rows,
                outcome: verdict.kind,
                reason: verdict.reason,
                sql: st.sql,
                executedBefore: insertIds.length,
              };
              await driver.query('ROLLBACK');
              return {
                affected: 0,
                elapsedMs: Date.now() - startedAt,
                insertIds: [],
                outcome: verdict.kind,
                conflicts: [conflict],
                committed: false,
              };
            }
          }

          affected += rows;
          insertIds.push(res.insertId ?? null);
        }
        await driver.query('COMMIT');
      } catch (e) {
        // 回滚失败也要把原始错误抛出去 —— 原始错误才是用户需要看的
        try {
          await driver.query('ROLLBACK');
        } catch (rollbackError) {
          // 核对失败仍须保留首错；若直到回滚才断线，不能把失效连接交还给网格。
          if (checkingTable && !isConnectionLostError(e)) await this.releaseFailedMysqlSession(s, driver, rollbackError);
        }
        if (checkingTable && !isConnectionLostError(e) &&
            (isMissingObjectError(e) || (e as { code?: string })?.code === 'ER_BAD_DB_ERROR')) {
          throw tableDdl ? tableDdlChanged() : gridSchemaChanged();
        }
        throw e;
      }
      return { affected, elapsedMs: Date.now() - startedAt, insertIds, outcome: 'ok', conflicts: [], committed: true };
    } catch (e) {
      // 事务中途断线同样要推进断线状态机（否则死连接顶着 connected 的牌位）
      await this.releaseFailedMysqlSession(s, driver, e);
      throw e;
    } finally {
      this.endQueryTracked(s, driver);
    }
  }

  // ---------- 释放 ----------

  async closeAll(): Promise<void> {
    // 0.7.1：退出前先停心跳扫描器（否则它在 disconnect 过程中还会往已关闭的驱动发 SQL）
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    this.keepAliveFailures.clear();
    for (const id of [...this.sessions.keys()]) {
      try {
        await this.disconnect(id);
      } catch {
        // 退出时要尽力关，但不能因为某条连接卡住而挡住整体退出
      }
    }
  }

  /** 当前活着的隧道数（自检用：退出时应为 0，否则就是孤儿进程） */
  liveTunnelCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.tunnel) n++;
    return n;
  }

  /**
   * 0.8.0（P1-8 / #78）：系统休眠（合盖 / suspend）时主动释放所有活连接。
   *
   * 🔴 为什么需要它：休眠前若不释放，① 每条连接白占服务端一个连接名额，
   *    ② SSH 隧道会在睡眠期间变成孤儿进程（AGENTS §四.7 红线）。既有兜底是
   *    「唤醒后靠首次查询或心跳失败触发重连」（被动），但被动兜底要等到用户
   *    下一次操作才生效，睡眠期间连接一直挂着。
   *
   * 与 closeAll 的区别：closeAll 是**退出**语义（停心跳扫描器、不再恢复）；
   * 这里是**休眠**语义 —— 复用 disconnect（关驱动+隧道、推进状态机到 idle、
   * 推送给渲染层显示「已断开」），但保留会话登记，唤醒后 ensureConnection
   * 能在用户下次操作时温和重连，不做全量主动重连（避免连接风暴）。
   *
   * @returns 被释放的连接 id 列表（供日志 / UI 告知）
   */
  async releaseAllForSuspend(): Promise<string[]> {
    // 先停心跳扫描器：休眠期间不该再往即将关闭的驱动发 SELECT 1（否则空转报错）
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    this.keepAliveFailures.clear();
    const released: string[] = [];
    for (const [id, session] of [...this.sessions]) {
      const redisPending = session.cfg.type === 'redis' && (session.runtime.state === 'connecting' ||
        session.runtime.pendingReconnect !== null || this.redisDisconnects.has(id));
      const mongoPending = session.cfg.type === 'mongodb' && (session.runtime.state === 'connecting' ||
        session.runtime.pendingReconnect !== null || this.mongoDisconnects.has(id));
      if (!session.runtime.isLive() && !redisPending && !mongoPending) continue;
      try {
        await this.disconnect(id);
        released.push(id);
      } catch {
        // 单条释放失败不阻断其余：休眠窗口很短，尽力而为
      }
    }
    return released;
  }
}

/** 库名转义。USE 不支持参数绑定，只能内联 —— 所以必须转义 */
export const quoteDb = quoteIdentifier;

// ---------- 错误归类（断线检测 / NOT_FOUND 判定） ----------

/**
 * 连接级错误码：查询路径上出现即视为断线（"查询中连接断开"也要推进状态机）。
 * 🔴 KILL QUERY 导致的 ER_QUERY_INTERRUPTED 绝不在此列 —— 那是取消，连接还活着。
 */
const CONNECTION_LOST_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'PROTOCOL_CONNECTION_LOST',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'ER_CLIENT_INTERACTION_TIMEOUT', // 服务端 wait_timeout 掐断（8.0+）
]);

type CatalogOperation = NonNullable<MutationApplyRequest['tableDdl']>;

/** 只接受操作自身生成的单条语句。已有对象按目录原名核对，新表名必须已在预演中归一。 */
function catalogStatement(database: string, op: CatalogOperation): string {
  const { action, table } = op;
  if (action !== 'copy-create' && action !== 'copy-data' && ('sourceDatabase' in op || 'withData' in op)) {
    throw new SessionError('VALIDATION', '当前目录操作不接受复制参数。');
  }
  if (action === 'drop' || action === 'truncate') {
    if ('newName' in op) throw new SessionError('VALIDATION', '删除或清空操作不接受新表名。');
    return `${action === 'drop' ? 'DROP' : 'TRUNCATE'} TABLE ${quoteQualified([database, table.name])}`;
  }
  if (action !== 'rename' && action !== 'copy-create' && action !== 'copy-data') {
    throw new SessionError('VALIDATION', '不支持的目录操作。');
  }
  const { newName } = op;
  if (identifierIssue(newName) || newName !== newName.trim() || /[\p{Cc}\p{Cs}]/u.test(newName) ||
      (action === 'rename' && newName === table.name)) {
    throw new SessionError('VALIDATION', '预演中的新表名无效或与原表名相同。');
  }
  if (action !== 'rename' && (identifierIssue(op.sourceDatabase) || typeof op.withData !== 'boolean' ||
      (action === 'copy-data' && !op.withData))) {
    throw new SessionError('VALIDATION', '源库名或复制数据选项无效。');
  }
  try {
    if (action === 'rename') return buildRenameTableSql(database, table.name, newName);
    const steps = buildCopyTableSql({
      database: op.sourceDatabase, table: table.name, columns: table.columns,
      targetDatabase: database, newTable: newName, withData: op.withData,
    });
    return steps[action === 'copy-data' ? 1 : 0];
  } catch (error) {
    throw new SessionError('VALIDATION', error instanceof Error ? error.message : '目标库表名无效');
  }
}

async function checkCatalogTable(driver: DriverLike, database: string, expected: TableMeta): Promise<void> {
  await checkMysqlTarget(driver, { database, table: expected.name, kind: 'table' });
  const live = await driver.introspect([database], expected.name);
  if (!matchesCatalogTable(database, expected, live) || live[0].tables[0].comment !== expected.comment) {
    throw tableDdlChanged();
  }
}

function hasSingleField(result: QueryResult, name: string): boolean {
  return Array.isArray(result?.fields) && result.fields.length === 1 && result.fields[0]?.name === name &&
    Array.isArray(result.rows);
}

/** 建表前发现确定的改号风险即可停止。数据阶段须重新核对当前会话和源表中的零值。 */
async function checkCopyAutoIncrement(
  driver: DriverLike, database: string, table: TableMeta, lock: boolean,
): Promise<void> {
  const auto = table.columns.find(c => c.autoIncrement);
  if (!auto) return;
  const mode = await driver.query('SELECT @@SESSION.sql_mode AS sql_mode');
  const row = mode?.rows?.[0];
  if (!hasSingleField(mode, 'sql_mode') || mode.rows.length !== 1 || !Array.isArray(row) || row.length !== 1 ||
      typeof row[0] !== 'string' || (row[0] !== '' && !/^[A-Z][A-Z0-9_]*(?:,[A-Z][A-Z0-9_]*)*$/i.test(row[0]))) {
    throw new SessionError('VALIDATION', '无法确认当前会话的 SQL 模式，已停止复制。');
  }
  if (row[0].toUpperCase().split(',').includes('NO_AUTO_VALUE_ON_ZERO')) return;

  // 在 InnoDB 默认隔离级别下，锁定读既能看到新提交的零值，也会保护缺失的零值所在间隙。
  const source = quoteQualified([database, table.name]);
  const sql = `SELECT 1 FROM ${source} WHERE ${quoteIdentifier(auto.name)} = 0 LIMIT 1`;
  const probe = await driver.query(lock ? sql + ' LOCK IN SHARE MODE' : sql);
  // SELECT 1 的字段也可能是 BIGINT，驱动会将结果无损返回为字符串。
  const hit = probe?.rows?.[0];
  if (!hasSingleField(probe, '1') || probe.rows.length > 1 ||
      (probe.rows.length === 1 && (!Array.isArray(hit) || hit.length !== 1 || (hit[0] !== 1 && hit[0] !== '1')))) {
    throw new SessionError('VALIDATION', '无法确认源表自增列是否有零值，已停止复制。');
  }
  if (probe.rows.length) {
    throw new SessionError('VALIDATION', '源表自增列中有 0，当前会话未启用 NO_AUTO_VALUE_ON_ZERO，复制会重新编号，已停止。');
  }
}

/** 必须在当前会话串行区内执行。DDL 隐式提交，只有复制数据阶段才在事务内先锁两张表。 */
async function checkCatalogOperation(driver: DriverLike, database: string, op: CatalogOperation): Promise<void> {
  const source = op.action === 'copy-create' || op.action === 'copy-data' ? op.sourceDatabase : database;
  if (op.action === 'copy-data') {
    const target = quoteQualified([database, op.newName]);
    await driver.query(`SELECT 1 FROM ${quoteQualified([source, op.table.name])} LIMIT 0`);
    await driver.query(`SELECT 1 FROM ${target} LIMIT 0`);
    await checkCatalogTable(driver, source, op.table);
    await checkCatalogTable(driver, database, { ...op.table, name: op.newName });
    // 普通一致性读可能仍是事务早先的快照。用当前读检查目标，不能把其他会话已提交的行忽略。
    const probe = await driver.query(`SELECT 1 FROM ${target} LIMIT 1 LOCK IN SHARE MODE`);
    if (!hasSingleField(probe, '1')) throw tableDdlChanged();
    if (probe.rows.length) throw new SessionError('SCHEMA_CHANGED', '目标表已有数据，已停止复制。请刷新表结构并检查目标表。');
    await checkCopyAutoIncrement(driver, source, op.table, true);
    return;
  }
  await checkCatalogTable(driver, source, op.table);
  if (op.action === 'rename' || op.action === 'copy-create') {
    await checkMysqlTarget(driver, { database, table: op.newName }, 'free-name');
  }
  if (op.action === 'copy-create' && op.withData) await checkCopyAutoIncrement(driver, source, op.table, false);
}

/**
 * INFORMATION_SCHEMA 只列永久表。当前会话即使写了完整库名，仍可能命中同名临时表。
 * 每次在业务连接的串行区内核对，不能缓存，也不把定义原文传出或写入日志。
 */
async function checkMysqlTarget(
  driver: DriverLike, { database, table, kind }: GridTarget,
  purpose: 'existing' | 'system-read' | 'free-name' = 'existing',
): Promise<void> {
  const systemRead = purpose === 'system-read';
  let result: QueryResult;
  try {
    result = await driver.query('SHOW CREATE TABLE ' + quoteQualified([database, table]));
  } catch (error) {
    const e = error as { code?: string; message?: string } | null;
    if (purpose === 'free-name') {
      // 只认本次 SHOW 的明确不存在错误。权限不足、取消、网络异常或模糊文本都不能证明名称空闲。
      if (e?.code === 'ER_NO_SUCH_TABLE') return;
      throw error;
    }
    // 视图只获 SELECT 权限时 SHOW VIEW 会被拒绝。仅在明确为目录视图时保留原先的只读查询。
    if (e?.code === 'ER_TABLEACCESS_DENIED_ERROR' && /^SHOW VIEW\b/i.test(e.message ?? '')) {
      // 精确计数没有传入对象类型，只有遇到此项权限错误才查单表目录。
      if (!kind) {
        const [db] = await driver.introspect([database], table);
        if (db?.name === database) kind = db.tables.find(t => t.name === table)?.kind;
      }
      if (kind === 'view' || systemRead) return;
    }
    throw error;
  }

  // SHOW CREATE TABLE 对视图返回 Create View，不能只取固定列号或搜索注释中的关键词。
  const fields = Array.isArray(result?.fields) ? result.fields : [];
  const tableIndex = fields.findIndex(f => f?.name === SHOW_CREATE_DDL_COLUMN.table);
  const viewIndex = fields.findIndex(f => f?.name === SHOW_CREATE_DDL_COLUMN.view);
  const ddl = result?.rows?.[0]?.[tableIndex >= 0 ? tableIndex : viewIndex];
  if (typeof ddl === 'string' && Array.isArray(result.rows) && result.rows.length === 1) {
    if (/^CREATE\s+TEMPORARY\s+TABLE\s/i.test(ddl)) {
      if (purpose === 'free-name') {
        throw new SessionError('SCHEMA_CHANGED', '当前连接已有同名临时表。请先处理临时表或更换新表名。');
      }
      // INFORMATION_SCHEMA 不允许用户建表。MySQL 8.4 中 ENGINES 使用临时表描述，
      // CHARACTER_SETS 等返回系统视图。仅该库通过只读守卫的目录查询可兼容，写入无例外。
      if (systemRead && tableIndex >= 0 && viewIndex < 0) return;
      throw new SessionError('SCHEMA_CHANGED', '当前连接的同名临时表遮住了原表。请先处理临时表，再刷新数据。');
    }
    const isTable = tableIndex >= 0 && viewIndex < 0 && /^CREATE\s+TABLE\s/i.test(ddl);
    const isView = viewIndex >= 0 && tableIndex < 0 && /^CREATE\s/i.test(ddl);
    if (purpose === 'free-name') {
      if (isTable || isView) throw new SessionError('SCHEMA_CHANGED', '已存在同名表或视图，请刷新表结构或更换新表名。');
    } else if ((isTable && kind !== 'view') || (isView && (kind !== 'table' || systemRead))) return;
  }
  throw new SessionError('SCHEMA_CHANGED', '无法确认目标表，请刷新表结构后重试。');
}

function tableDdlChanged(): SessionError {
  return new SessionError('SCHEMA_CHANGED', '目标表已变化或无法核对，本次未执行。请刷新表结构后重试。');
}

function gridSchemaChanged(): SessionError {
  return new SessionError('SCHEMA_CHANGED', '表结构已变化或无法核对，本次未写入。请刷新数据后重新编辑。');
}

function isConnectionLostError(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && CONNECTION_LOST_CODES.has(code);
}

/** 服务端"对象不存在"类错误码 —— C2 定义查看把这类错误归类为 NOT_FOUND（带原文） */
const MISSING_OBJECT_CODES: ReadonlySet<string> = new Set([
  'ER_NO_SUCH_TABLE', // 1146：表/视图不存在
  'ER_BAD_TABLE', // 1051：Unknown table（DROP 语义）
  'ER_SP_DOES_NOT_EXIST', // 1305：PROCEDURE/FUNCTION xxx does not exist
  'ER_TRG_DOES_NOT_EXIST', // 1360：Trigger does not exist
  'ER_EVENT_DOES_NOT_EXIST', // Unknown event
]);

function isMissingObjectError(e: unknown): boolean {
  const anyE = e as { code?: unknown; message?: unknown } | null;
  if (typeof anyE?.code === 'string' && MISSING_OBJECT_CODES.has(anyE.code)) return true;
  // 各版本/对象类型的"不存在"文案不完全落在错误码上，消息兜底（只认明确的"不存在"语义）
  return /does not exist|Unknown (table|view|procedure|function|trigger|event)/i.test(
    String(anyE?.message ?? ''),
  );
}
