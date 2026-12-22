/**
 * 连接配置模型 + 生命周期状态机（PRD §6.1）
 *
 * 依据：
 *  - §6.1.1 连接配置字段与行为要求
 *  - §6.1.2 SSH 隧道（私钥权限过宽要警告，不静默使用）
 *  - §6.1.3 SSL/TLS（保存前校验文件是否存在）
 *  - §6.1.4 生命周期状态机 + 自动重连（最多 3 次，间隔 1s/2s/4s）
 *  - §6.1.6 只读模式开关（连接级）
 *
 * 设计约束：
 *  1. 本模块【绝不持有明文密码】——只有 passwordEnc（密文 base64）。
 *     明文只在 SecretStore 解密后的内存里短暂存在。
 *  2. 状态机不直接依赖定时器实现：时钟与定时器通过构造参数注入，
 *     这样状态迁移与重连退避可以被单测确定性驱动。
 *  3. 校验失败不抛异常，返回错误列表（UI 需要逐条展示）。
 */

// ---------- 基础类型 ----------

export type DbType = 'mysql' | 'postgresql' | 'redis' | 'mongodb';

export const SUPPORTED_TYPES: ReadonlySet<DbType> = new Set<DbType>(['mysql', 'postgresql', 'redis', 'mongodb']);

/** 端口按类型带默认值（§6.1.1） */
export const DEFAULT_PORTS: Record<DbType, number> = {
  mysql: 3306,
  postgresql: 5432,
  redis: 6379,
  mongodb: 27017,
};

/** 8 色可选，生产建议红色 */
export const COLOR_TAGS = [
  'red',
  'orange',
  'yellow',
  'green',
  'blue',
  'purple',
  'gray',
  'brown',
] as const;

export type ColorTag = (typeof COLOR_TAGS)[number];

export interface SshConfig {
  enabled: boolean;
  host: string;
  port: number;
  user: string;
  authType: 'password' | 'privateKey';
  /** 密文 base64；由 SecretStore 解密 */
  passwordEnc: string | null;
  /** SSH 凭据需要按次输入，独立于数据库密码。 */
  promptEveryTime?: boolean;
  privateKeyPath: string | null;
  /** 私钥 passphrase 密文 base64 */
  passphraseEnc: string | null;
}

export interface SslConfig {
  enabled: boolean;
  caPath: string | null;
  certPath: string | null;
  keyPath: string | null;
  /** 关闭校验 = 不安全，UI 必须显示黄色警示条（§6.1.3） */
  rejectUnauthorized: boolean;
}

export const PG_SSL_MODES = ['verify-full', 'verify-ca', 'require', 'disable'] as const;
export type PgSslMode = (typeof PG_SSL_MODES)[number];
export const REDIS_AUTH_MODES = ['none', 'password', 'acl'] as const;
export type RedisAuthMode = (typeof REDIS_AUTH_MODES)[number];
export const MONGO_AUTH_MODES = ['none', 'password'] as const;
export type MongoAuthMode = (typeof MONGO_AUTH_MODES)[number];

export function isMongoDatabaseName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && !/[\s/\\."$\u0000-\u001f\u007f]/u.test(name) &&
    new TextEncoder().encode(name).length < 64;
}

export function mongoAuthDatabase(config: Pick<ConnectionConfig, 'mongoAuth' | 'mongoAuthSource' | 'defaultDatabase'>): string | null {
  return config.mongoAuth === 'password' ? config.mongoAuthSource || config.defaultDatabase || 'admin' : null;
}

export function isRedisDb(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** 仅限制目录展开规模，手动选择的 DB 编号由服务端判定。 */
export const MAX_REDIS_DB_COUNT = 1024;

export function isRedisDbCount(value: unknown): value is number {
  return isRedisDb(value) && value > 0 && value <= MAX_REDIS_DB_COUNT;
}

export const DEFAULT_MYSQL_CONNECT_TIMEOUT_MS = 20_000;

/** Node 计时器超过有符号 32 位上限会退回 1 ms。 */
export function isMysqlConnectTimeoutMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2_147_483_647;
}

export interface PgConnectionOptions {
  schema?: string;
  sslMode?: PgSslMode;
}

export interface ConnectionConfig {
  id: string;
  name: string;
  type: DbType;
  host: string;
  port: number;
  user: string;
  /** 密文 base64。null = 未设置（走每次手输） */
  passwordEnc: string | null;
  /** 每次手动输密码、不落盘（§6.1.1 降级模式） */
  promptEveryTime: boolean;
  /** PostgreSQL 留空时连接与用户同名的库，MySQL、MongoDB 留空时列出可见库。 */
  defaultDatabase: string | null;
  /** 支持"开发/测试/生产"，可嵌套，如 "生产/订单" */
  group: string | null;
  colorTag: ColorTag | null;
  note: string | null;
  /** D6 只读模式（§6.1.6） */
  readOnly: boolean;
  ssh: SshConfig;
  ssl: SslConfig;
  /** MySQL 每条物理连接的握手超时，单位毫秒。 */
  mysqlConnectTimeoutMs?: number;
  postgres?: PgConnectionOptions;
  redisDb?: number;
  /** 无法自动发现时用于显示目录的手填总数。 */
  redisDbCount?: number;
  redisAuth?: RedisAuthMode;
  mongoAuth?: MongoAuthMode;
  mongoAuthSource?: string;
  /**
   * 空闲多久自动断开（ms）。0 = 永不自动断开。
   *
   * 0.7.1 起默认 120 分钟（原 10 分钟）。10 分钟对「开着工具间歇性查数据」
   * 的使用姿态明显偏短 —— 用户去开个会回来就得重连。配合 60s 心跳保活，
   * 长连接不会因为服务端 wait_timeout 被半路掐掉。
   */
  idleTimeoutMs: number;
}

/**
 * 默认空闲超时：120 分钟（0.7.1 由 10 分钟调整）。
 *
 * 🔴 这是**默认值**不是硬编码：每条连接可在设置里覆盖，0 表示永不自动断开。
 *    调长的前提是有心跳保活（见 DEFAULT_KEEPALIVE_MS）—— 否则只是把
 *    「本地温和断开」换成「服务端硬杀 + 首次查询报错」，体验更差。
 */
export const DEFAULT_IDLE_TIMEOUT_MS = 120 * 60 * 1000;

export function emptySsh(): SshConfig {
  return {
    enabled: false,
    host: '',
    port: 22,
    user: '',
    authType: 'privateKey',
    passwordEnc: null,
    privateKeyPath: null,
    passphraseEnc: null,
  };
}

export function emptySsl(): SslConfig {
  return {
    enabled: false,
    caPath: null,
    certPath: null,
    keyPath: null,
    rejectUnauthorized: true,
  };
}

export function defaultConnectionConfig(
  over: Partial<ConnectionConfig> = {},
): ConnectionConfig {
  const type = over.type ?? 'mysql';
  const postgres = type === 'postgresql' ? { sslMode: 'verify-full' as const, ...over.postgres } : undefined;
  return {
    id: '',
    name: '',
    type,
    host: '127.0.0.1',
    port: DEFAULT_PORTS[type],
    user: '',
    passwordEnc: null,
    promptEveryTime: false,
    defaultDatabase: null,
    group: null,
    colorTag: null,
    note: null,
    readOnly: type !== 'mysql',
    ssh: emptySsh(),
    ssl: { ...emptySsl(), enabled: type === 'redis' || type === 'mongodb' || (postgres != null && postgres.sslMode !== 'disable') },
    ...(type === 'redis' ? { redisDb: 0 } : {}),
    idleTimeoutMs: DEFAULT_IDLE_TIMEOUT_MS,
    ...over,
    ...(postgres ? { postgres } : {}),
  };
}

// ---------- 校验 ----------

export interface ValidationIssue {
  /** 字段路径，便于 UI 定位高亮 */
  field: string;
  message: string;
  /** error = 禁止保存；warning = 可保存但需提示（如私钥权限过宽） */
  level: 'error' | 'warning';
}

export interface ValidateOptions {
  /** 检查 SSH 私钥文件权限。传入 stat().mode；不传则跳过该检查 */
  sshKeyMode?: number | null;
  /** 检查证书文件是否存在。传入路径 → boolean */
  fileExists?: (p: string) => boolean;
}

export function validateConnectionConfig(
  cfg: ConnectionConfig,
  opts: ValidateOptions = {},
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const err = (field: string, message: string) =>
    issues.push({ field, message, level: 'error' });
  const warn = (field: string, message: string) =>
    issues.push({ field, message, level: 'warning' });

  if (!cfg.name.trim()) err('name', '连接名不能为空');
  if (!SUPPORTED_TYPES.has(cfg.type)) {
    err('type', `数据库类型「${cfg.type}」v1 暂不支持`);
  }
  if (!cfg.host.trim()) err('host', '主机不能为空');

  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    err('port', '端口必须是 1~65535 的整数');
  }

  const requiresUsername = cfg.type === 'redis' ? cfg.redisAuth === 'acl'
    : cfg.type === 'mongodb' ? cfg.mongoAuth === 'password' : true;
  if (requiresUsername && !cfg.user.trim()) {
    err('user', '用户名不能为空');
  }

  // 密码：要么有密文，要么明确走"每次手输"。两者都没有 → 无法连接
  const requiresPassword = cfg.type === 'redis' ? cfg.redisAuth !== 'none'
    : cfg.type === 'mongodb' ? cfg.mongoAuth === 'password' : true;
  if (requiresPassword && !cfg.passwordEnc && !cfg.promptEveryTime) {
    err('password', '未保存密码且未勾选「每次手动输入」，无法确定认证方式');
  }
  // 红线：配置里出现疑似明文密码字段（防误把明文塞进 password 字段）
  if (looksLikePlaintextLeak(cfg)) {
    err('password', '检测到疑似明文凭据字段，密码只允许存入钥匙串');
  }

  if (!Number.isFinite(cfg.idleTimeoutMs) || cfg.idleTimeoutMs < 0) {
    err('idleTimeoutMs', '空闲超时必须是非负数值');
  }
  if (cfg.type === 'mysql' && cfg.mysqlConnectTimeoutMs !== undefined && !isMysqlConnectTimeoutMs(cfg.mysqlConnectTimeoutMs)) {
    err('mysqlConnectTimeoutMs', 'MySQL 建连超时须为 1 至 2147483647 毫秒的整数');
  }

  if (cfg.type === 'redis') {
    if (/[\u0000-\u0020\u007f,/@?#\\]/u.test(cfg.host)) err('host', 'Redis 仅支持单主机地址');
    if (cfg.redisAuth === undefined || !REDIS_AUTH_MODES.includes(cfg.redisAuth)) err('redisAuth', '请选择 Redis 认证方式');
    if (cfg.redisAuth !== 'acl' && cfg.user) err('user', '仅 ACL 认证使用用户名');
    if (cfg.user.includes('\0')) err('user', '用户名不能包含 NUL');
    if (!isRedisDb(cfg.redisDb === undefined ? 0 : cfg.redisDb)) err('redisDb', 'Redis DB 编号必须是非负整数');
    if (cfg.redisDbCount !== undefined && !isRedisDbCount(cfg.redisDbCount)) {
      err('redisDbCount', `Redis 逻辑库总数必须是 1 至 ${MAX_REDIS_DB_COUNT} 的整数`);
    }
    if (cfg.defaultDatabase !== null) err('defaultDatabase', 'Redis 请填写逻辑 DB 编号');
    if (cfg.ssh.enabled) err('ssh.enabled', 'Redis 首版仅支持直连');
    if (cfg.ssl.enabled && !cfg.ssl.rejectUnauthorized) err('ssl.rejectUnauthorized', 'Redis TLS 必须校验证书和主机名');
    if (!cfg.ssl.enabled) warn('ssl.enabled', '未启用 TLS，Redis 连接使用明文');
    if (Boolean(cfg.ssl.certPath) !== Boolean(cfg.ssl.keyPath)) err('ssl.certPath', '客户端证书和私钥须一起提供');
  }

  if (cfg.type === 'mongodb') {
    if (!validMongoHost(cfg.host)) err('host', 'MongoDB 仅支持单主机地址');
    if (cfg.mongoAuth === undefined || !MONGO_AUTH_MODES.includes(cfg.mongoAuth)) err('mongoAuth', '请选择 MongoDB 认证方式');
    if (cfg.user.includes('\0')) err('user', '用户名不能包含 NUL');
    if (cfg.mongoAuth === 'none' && (cfg.user || cfg.passwordEnc || cfg.promptEveryTime || cfg.mongoAuthSource)) {
      err('mongoAuth', '无认证 MongoDB 连接不能配置用户名、密码或认证库');
    }
    if (cfg.mongoAuthSource !== undefined && cfg.mongoAuthSource !== '' && !isMongoDatabaseName(cfg.mongoAuthSource)) {
      err('mongoAuthSource', 'MongoDB 认证库名无效');
    }
    if (cfg.defaultDatabase !== null && cfg.defaultDatabase !== '' && !isMongoDatabaseName(cfg.defaultDatabase)) {
      err('defaultDatabase', 'MongoDB 浏览库名无效');
    }
    if (cfg.ssh.enabled) err('ssh.enabled', 'MongoDB 首版仅支持直连');
    if (cfg.ssl.enabled && cfg.ssl.rejectUnauthorized !== true) err('ssl.rejectUnauthorized', 'MongoDB TLS 必须校验证书和主机名');
    if (!cfg.ssl.enabled) warn('ssl.enabled', '未启用 TLS，MongoDB 连接使用明文');
    if (Boolean(cfg.ssl.certPath) !== Boolean(cfg.ssl.keyPath)) err('ssl.certPath', '客户端证书和私钥须一起提供');
  }

  // ---- SSH（§6.1.2）----
  if (cfg.type !== 'redis' && cfg.type !== 'mongodb' && cfg.ssh.enabled) {
    if (!cfg.ssh.host.trim()) err('ssh.host', 'SSH 主机不能为空');
    if (!Number.isInteger(cfg.ssh.port) || cfg.ssh.port < 1 || cfg.ssh.port > 65535) {
      err('ssh.port', 'SSH 端口必须是 1~65535 的整数');
    }
    if (!cfg.ssh.user.trim()) err('ssh.user', 'SSH 用户不能为空');

    if (cfg.ssh.authType === 'privateKey') {
      if (!cfg.ssh.privateKeyPath) {
        err('ssh.privateKeyPath', '私钥认证必须选择私钥文件');
      } else if (opts.sshKeyMode != null) {
        // 权限过宽 → 警告并给修复命令，不静默使用
        const risky = opts.sshKeyMode & 0o077;
        if (risky !== 0) {
          warn(
            'ssh.privateKeyPath',
            `私钥文件权限过宽（${(opts.sshKeyMode & 0o777).toString(8)}），` +
              `建议执行：chmod 600 ${cfg.ssh.privateKeyPath}`,
          );
        }
      }
    } else if (!cfg.ssh.passwordEnc && !cfg.ssh.promptEveryTime) {
      err('ssh.passwordEnc', 'SSH 密码认证必须提供密码');
    }
  }

  const pgMode = cfg.type === 'postgresql' ? cfg.postgres?.sslMode ?? 'verify-full' : null;
  if (pgMode !== null) {
    if (!PG_SSL_MODES.includes(pgMode)) err('postgres.sslMode', 'PostgreSQL SSL 模式不受支持');
    for (const [field, name] of [
      ['defaultDatabase', cfg.defaultDatabase],
      ['postgres.schema', cfg.postgres?.schema],
    ] as const) {
      if (name && (name.includes('\0') || new TextEncoder().encode(name).length > 63)) {
        err(field, 'PostgreSQL 名称最多 63 个 UTF-8 字节，且不能包含 NUL');
      }
    }
    if (pgMode === 'disable') warn('postgres.sslMode', '未启用 TLS，数据库连接使用明文');
    if (pgMode === 'require') warn('postgres.sslMode', 'TLS 已加密，未验证服务器身份');
    if (pgMode === 'verify-ca') warn('postgres.sslMode', 'TLS 校验证书链，未校验主机名');
  }
  if ((pgMode === null ? cfg.ssl.enabled : pgMode !== 'disable') && opts.fileExists) {
    for (const [field, path] of [
      ['ssl.caPath', cfg.ssl.caPath],
      ['ssl.certPath', cfg.ssl.certPath],
      ['ssl.keyPath', cfg.ssl.keyPath],
    ] as const) {
      if (path && !opts.fileExists(path)) {
        err(field, `文件不存在：${path}`);
      }
    }
    if (pgMode === null && !cfg.ssl.rejectUnauthorized) {
      warn('ssl.rejectUnauthorized', '已关闭证书校验，连接不安全');
    }
  }

  return issues;
}

/** 是否存在"看起来像明文凭据"的字段（工程验收：配置文件不出现明文密码） */
function looksLikePlaintextLeak(cfg: ConnectionConfig): boolean {
  const leaky = [cfg.passwordEnc, cfg.ssh.passwordEnc, cfg.ssh.passphraseEnc];
  return leaky.some((v) => {
    if (v === null) return false;
    // 密文一律是 base64；含空白或明显非 base64 字符即视为明文误存
    if (/\s/.test(v)) return true;
    return !/^[A-Za-z0-9+/=]+$/.test(v);
  });
}

export function hasBlockingError(issues: ValidationIssue[]): boolean {
  return issues.some((i) => i.level === 'error');
}

// ---------- SSH 私钥权限（纯函数，便于单测） ----------

export interface SshKeyPermissionCheck {
  ok: boolean;
  /** 建议执行的修复命令 */
  fixCommand: string | null;
  message: string | null;
}

export function checkPrivateKeyPermissions(
  mode: number,
  path: string,
): SshKeyPermissionCheck {
  const perm = mode & 0o777;
  if (perm & 0o077) {
    return {
      ok: false,
      fixCommand: `chmod 600 ${path}`,
      message: `私钥文件权限过宽（${perm.toString(8)}），SSH 会拒绝使用该私钥`,
    };
  }
  return { ok: true, fixCommand: null, message: null };
}

// ---------- 生命周期状态机（§6.1.4） ----------

export type ConnectionState =
  | 'idle'          // 未连接
  | 'connecting'    // 连接中
  | 'connected'     // 已连接且空闲
  | 'busy'          // 执行查询中
  | 'disconnected'  // 网络中断，自动重连中
  | 'failed'        // 失败态（需手动重试）
  | 'closed';       // 主动断开

/** 自动重连：最多 3 次，间隔 1s / 2s / 4s（§6.1.4） */
export const RECONNECT_DELAYS_MS = [1000, 2000, 4000] as const;
export const MAX_RECONNECT_ATTEMPTS = RECONNECT_DELAYS_MS.length;

// ---------- 0.7.1：心跳保活（keepalive） ----------

/**
 * 默认保活间隔：60s。
 *
 * 为什么需要它：本地的空闲超时只管「我们要不要主动断」，管不了**服务端**
 * 单方面杀连接。MySQL 的 `wait_timeout` 在建连时被设置为一个较短值的场景，
 * 云托管 / RDS / 代理层非常常见（60s ~ 600s）。不保活的话，用户在「间歇性
 * 查看数据」的使用姿态下几乎一定会撞到「回来一查就报错」。
 */
export const DEFAULT_KEEPALIVE_MS = 60_000;

/** 连续失败几次判定连接真的死了（偶发抖动不该把连接打成失败态） */
export const KEEPALIVE_MAX_FAILURES = 2;

export interface KeepAliveInput {
  /** 连接当前状态 */
  state: ConnectionState;
  /** 距上次真实活动（查询 / 心跳成功）过去了多久 */
  idleForMs: number;
  /** 该连接上是否有查询正在跑 */
  hasRunningQuery: boolean;
  /** 已连续失败次数 */
  consecutiveFailures: number;
  /** 保活间隔；<= 0 表示关闭保活 */
  keepAliveMs: number;
}

/**
 * 此刻是否该发一次心跳。
 *
 * 五条全部满足才发，任何一条不满足都**不发**（保守）：
 *  1. 保活开启（keepAliveMs > 0）
 *  2. 状态是 connected —— busy 时绝不插队（会和用户查询抢连接，
 *     表现是「点执行报已有查询在执行」）；其他状态没有可用连接
 *  3. 没有查询在跑（同 2，双保险：状态机与 running 表可能短暂不同步）
 *  4. 已连续失败次数还没到判死阈值
 *  5. 距上次活动超过一个间隔（刚查过就不必再发 —— 每一次多余心跳都是
 *     一次白白的网络往返）
 */
export function shouldKeepAlive(i: KeepAliveInput): boolean {
  if (i.keepAliveMs <= 0) return false;
  if (i.state !== 'connected') return false;
  if (i.hasRunningQuery) return false;
  if (i.consecutiveFailures >= KEEPALIVE_MAX_FAILURES) return false;
  return i.idleForMs >= i.keepAliveMs;
}

/** 连续失败到阈值就判死（交给既有断线重连链路，不直接打 failed） */
export function keepAliveDead(consecutiveFailures: number): boolean {
  return consecutiveFailures >= KEEPALIVE_MAX_FAILURES;
}


/** 可注入的时钟与定时器 —— 让重连退避可被单测确定性驱动 */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

// Node 将超过有符号 32 位上限的延时重置为 1 ms。这个限制只适用于单次调度。
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface StateChange {
  from: ConnectionState;
  to: ConnectionState;
  at: number;
  reason?: string;
}

export interface ReconnectPlan {
  attempt: number;
  delayMs: number;
}

export class ConnectionRuntime {
  private _state: ConnectionState = 'idle';
  private _lastError: string | null = null;
  private _lastActiveAt: number;
  private _attempts = 0;
  private _idleTimer: unknown = null;
  private _reconnectTimer: unknown = null;
  /** 待执行的重连计划（测试可主动触发，真实环境由定时器触发） */
  private _pendingReconnect: ReconnectPlan | null = null;
  private readonly history: StateChange[] = [];

  constructor(
    readonly id: string,
    private readonly clock: Clock = systemClock,
    private idleTimeoutMs: number = DEFAULT_IDLE_TIMEOUT_MS,
  ) {
    this._lastActiveAt = clock.now();
  }

  get state(): ConnectionState {
    return this._state;
  }

  get lastError(): string | null {
    return this._lastError;
  }

  get attempts(): number {
    return this._attempts;
  }

  get pendingReconnect(): ReconnectPlan | null {
    return this._pendingReconnect;
  }

  get changes(): readonly StateChange[] {
    return this.history;
  }

  /** 距上次活跃过去了多久（ms） */
  idleFor(): number {
    return this.clock.now() - this._lastActiveAt;
  }

  private transition(to: ConnectionState, reason?: string): void {
    if (this._state === to) return;
    const from = this._state;
    this.history.push({ from, to, at: this.clock.now(), reason });
    this._state = to;
  }

  private clearTimers(): void {
    if (this._idleTimer != null) {
      this.clock.clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    if (this._reconnectTimer != null) {
      this.clock.clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  /** 在线变更从保存时重新计时，忙碌或重连中的会话等下一次进入 connected。 */
  setIdleTimeout(ms: number): void {
    if (this.idleTimeoutMs === ms) return;
    this.idleTimeoutMs = ms;
    this.armIdleTimer();
  }

  private armIdleTimer(): void {
    if (this._idleTimer != null) this.clock.clearTimeout(this._idleTimer);
    this._idleTimer = null;
    if (this._state !== 'connected' || this.idleTimeoutMs === 0) return;
    // 变更超时不代表连接发生了活动，保留心跳调度所用的 _lastActiveAt。
    const startedAt = this.clock.now();
    // 保存时校验数值，旧文件读入时仍可能带着非法值。
    const timeout = Number.isFinite(this.idleTimeoutMs) && this.idleTimeoutMs > 0
      ? this.idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
    const schedule = (remaining: number) => {
      const delay = Math.min(MAX_TIMER_DELAY_MS, Math.ceil(remaining));
      this._idleTimer = this.clock.setTimeout(() => {
        this._idleTimer = null;
        if (this._state !== 'connected') return;
        // 按实际空闲时间续排，避免延迟回调把后续各段的误差累加起来。
        const left = timeout - (this.clock.now() - startedAt);
        if (left > 0) schedule(left);
        else this.transition('closed', '空闲超时，自动断开释放资源');
      }, delay);
    };
    schedule(timeout);
  }

  // ---- 事件 ----

  /** 请求连接。失败态可再次调用（手动重试） */
  connect(): boolean {
    if (this._state === 'connecting' || this._state === 'busy') return false;
    if (this._state === 'connected') return false;
    if (this._state === 'disconnected' && this._pendingReconnect) return false; // 已在重连排队中
    this.clearTimers();
    this._lastError = null;
    this.transition('connecting', this._state === 'failed' ? '用户手动重试' : undefined);
    return true;
  }

  onConnected(): void {
    this._attempts = 0;
    this._pendingReconnect = null;
    this.clearTimers();
    this._lastActiveAt = this.clock.now();
    this._lastError = null;
    this.transition('connected');
    this.armIdleTimer();
  }

  onConnectFailed(message: string): void {
    this._lastError = message;
    this.clearTimers();
    this.transition('failed', message);
  }

  beginQuery(): boolean {
    if (this._state !== 'connected') return false;
    this._lastActiveAt = this.clock.now();
    this.transition('busy');
    return true;
  }

  endQuery(): void {
    if (this._state !== 'busy') return;
    this._lastActiveAt = this.clock.now();
    this.transition('connected');
    this.armIdleTimer();
  }

  /**
   * 网络中断。返回 true 表示已排定一次自动重连；返回 false 表示重试耗尽 → 失败态。
   */
  onNetworkBreak(message = '网络中断'): boolean {
    if (this._state === 'closed' || this._state === 'idle') return false;
    this._lastError = message;
    this.clearTimers();

    if (this._attempts >= MAX_RECONNECT_ATTEMPTS) {
      this.transition('failed', `${message}（已重试 ${this._attempts} 次，仍未恢复）`);
      return false;
    }

    const delayMs = RECONNECT_DELAYS_MS[this._attempts];
    const attempt = this._attempts + 1;
    this._attempts = attempt;
    this._pendingReconnect = { attempt, delayMs };
    this.transition('disconnected', `${message}，${delayMs}ms 后第 ${attempt} 次重连`);

    this._reconnectTimer = this.clock.setTimeout(() => {
      this._reconnectTimer = null;
      this._pendingReconnect = null;
      this.transition('connecting', `第 ${attempt} 次自动重连`);
    }, delayMs);
    return true;
  }

  /** 重连成功：恢复空闲态并重置计数（UI 应据此恢复树展开状态并提示"已重新连接"） */
  onReconnected(): void {
    this.onConnected();
  }

  disconnect(reason = '用户主动断开'): void {
    this.clearTimers();
    this._attempts = 0;
    this._pendingReconnect = null;
    if (this._state !== 'idle') {
      this.transition('closed', reason);
      this.transition('idle', '资源已释放');
    }
  }

  /**
   * 0.7.1：记录一次「外部保活成功」。
   *
   * 与 `beginQuery()` 的区别：心跳不是用户查询，**不迁移状态**（UI 不该为一次
   * 后台心跳闪一下「运行中」），只刷新活跃时间并重置空闲计时器 ——
   * 否则「每 60s 心跳一次」和「idle 120 分钟」会互相打架：心跳不让服务端杀连接，
   * 但 idle 计时仍按最后一次真实活动算，用户还是会在 120 分钟后被断开（那其实是对的）。
   *
   * 只在 connected 时生效：busy 期间来了心跳成功回执，说明不了什么，不该重置计时。
   */
  touchActive(): void {
    if (this._state !== 'connected') return;
    this._lastActiveAt = this.clock.now();
    this.armIdleTimer();
  }

  /** 是否可执行查询 */
  canQuery(): boolean {
    return this._state === 'connected';
  }

  /** 是否已建立（含忙碌） */
  isLive(): boolean {
    return this._state === 'connected' || this._state === 'busy';
  }
}

// ---------- 分组（§6.2.1：分组 → 连接，可嵌套） ----------

export interface GroupNode {
  name: string;
  path: string;
  children: GroupNode[];
  connections: ConnectionConfig[];
}

/** 按 group 字段（"生产/订单" 形式）构建分组树 */
export function buildGroupTree(list: ConnectionConfig[], extraGroups: readonly string[] = []): GroupNode[] {
  const roots: GroupNode[] = [];
  const index = new Map<string, GroupNode>();

  const ensure = (path: string): GroupNode => {
    const existing = index.get(path);
    if (existing) return existing;
    const parts = path.split('/').filter(Boolean);
    const node: GroupNode = {
      name: parts[parts.length - 1] ?? path,
      path,
      children: [],
      connections: [],
    };
    index.set(path, node);
    if (parts.length === 1) {
      roots.push(node);
    } else {
      const parent = ensure(parts.slice(0, -1).join('/'));
      parent.children.push(node);
    }
    return node;
  };

  for (const cfg of list) {
    if (!cfg.group) {
      roots.push({
        name: '',
        path: '',
        children: [],
        connections: [cfg],
      });
      continue;
    }
    ensure(cfg.group).connections.push(cfg);
  }

  // 未分组的连接合并进一个根层"未分组"容器，避免散落多个空壳
  const ungrouped = roots.filter((r) => r.path === '');
  if (ungrouped.length > 1) {
    const merged: GroupNode = {
      name: '',
      path: '',
      children: [],
      connections: ungrouped.flatMap((r) => r.connections),
    };
    for (let i = roots.length - 1; i >= 0; i--) {
      if (roots[i].path === '') roots.splice(i, 1);
    }
    roots.push(merged);
  }

  /**
   * 0.7.3（P2-29）：并进**空分组**。
   *
   * 放在最后：空分组的顺序因此稳定（宿主已排序），也不会挤到"未分组"前面。
   * `ensure` 会逐段补父节点，所以只传 `生产/订单` 时会自动补出 `生产`。
   * 已存在的路径（有连接落在里面）直接跳过 —— 不会重复也不会清空成员。
   */
  for (const raw of extraGroups) {
    const path = (raw ?? '').replace(/^\/+|\/+$/g, '').trim();
    if (!path || index.has(path)) continue;
    ensure(path);
  }

  return roots;
}

/** 生产环境判定：红色标签视为生产（危险操作加第三层确认，§6.2.2） */
export function isProduction(cfg: ConnectionConfig): boolean {
  return cfg.colorTag === 'red';
}


/**
 * 0.10.0 P2-08：解析 MySQL 连接 URL（欢迎页粘贴用）。
 *
 * 只接受 mysql:// 与 mariadb://，只负责拆字段；SSL/SSH 等仍由表单决定。
 * 密码做 decodeURIComponent，但**不**在此处持久化、不写日志。
 * 非法输入返回 null，由 UI 给中文原因（不抛异常）。
 */
export interface ParsedMysqlUrl {
  host: string;
  port: number;
  user: string;
  password: string | null;
  database: string | null;
}

export function parseMysqlUrl(raw: string): ParsedMysqlUrl | null {
  const text = (raw ?? '').trim();
  if (text === '') return null;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  const proto = u.protocol.toLowerCase();
  if (proto !== 'mysql:' && proto !== 'mariadb:') return null;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (host === '') return null;
  const port = u.port === '' ? 3306 : Number(u.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  // URL 构造器保留非法百分号序列，解码失败同样属于无效输入。
  try {
    const user = decodeURIComponent(u.username ?? '');
    const password = u.password === '' ? null : decodeURIComponent(u.password);
    const db = decodeURIComponent((u.pathname ?? '').replace(/^\//, ''));
    return { host, port, user, password, database: db === '' ? null : db };
  } catch {
    return null;
  }
}

export type ParsedConnectionUrl =
  | (ParsedMysqlUrl & { type: 'mysql' })
  | (ParsedMysqlUrl & { type: 'postgresql'; postgres: { sslMode: PgSslMode } })
  | (ParsedMysqlUrl & { type: 'redis'; database: null; redisDb: number; redisAuth: RedisAuthMode; sslEnabled: boolean })
  | (ParsedMysqlUrl & { type: 'mongodb'; mongoAuth: MongoAuthMode; mongoAuthSource?: string; sslEnabled: boolean });

export function parseConnectionUrl(raw: string): ParsedConnectionUrl | null {
  const text = raw.trim();
  if (/^rediss?:\/\//i.test(text)) return parseRedisUrl(text);
  if (/^mongodb:\/\//i.test(text)) return parseMongoUrl(text);
  if (!/^postgres(?:ql)?:\/\//i.test(text)) {
    const mysql = parseMysqlUrl(text);
    return mysql && { ...mysql, type: 'mysql' };
  }
  try {
    if (/[\u0000-\u001f\u007f]/.test(text)) return null;
    const uri = new URL(text);
    const rawDatabase = uri.pathname.slice(1);
    const host = decodeURIComponent(uri.hostname).replace(/^\[|\]$/g, '');
    const user = decodeURIComponent(uri.username);
    const password = decodeURIComponent(uri.password) || null;
    const database = decodeURIComponent(rawDatabase) || null;
    const port = uri.port === '' ? DEFAULT_PORTS.postgresql : Number(uri.port);
    if (!host || /[,\s/\\@?#]/u.test(host) || !user.trim() || !port ||
      rawDatabase.includes('/') || text.includes('#') ||
      [host, user, password, database].some((value) => value?.includes('\0'))) return null;
    let sslMode: PgSslMode = 'verify-full';
    const entries = [...uri.searchParams];
    const option = entries[0];
    if (option) {
      const [key, value] = option;
      if (entries.length !== 1 || key !== 'sslmode' || !PG_SSL_MODES.includes(value as PgSslMode)) return null;
      sslMode = value as PgSslMode;
    }
    return { type: 'postgresql', host, port, user, password, database, postgres: { sslMode } };
  } catch {
    return null;
  }
}

function validMongoHost(host: string): boolean {
  if (!host || /[\u0000-\u0020\u007f,%/@?#\\]/u.test(host)) return false;
  const authority = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  try {
    return Boolean(new URL(`mongodb://${authority}`).hostname);
  } catch {
    return false;
  }
}

function parseMongoUrl(text: string): Extract<ParsedConnectionUrl, { type: 'mongodb' }> | null {
  try {
    if (/[\u0000-\u0020\u007f#\\]/u.test(text)) return null;
    const parts = /^mongodb:\/\/([^/?]+)(?:\/([^/?]*))?(?:\?(.+))?$/i.exec(text);
    if (!parts) return null;
    const [, authority, rawDatabase = '', options] = parts;
    if (authority.endsWith(':') || authority.indexOf('@') !== authority.lastIndexOf('@')) return null;
    const uri = new URL(text);
    const host = decodeURIComponent(uri.hostname).replace(/^\[|\]$/g, '');
    const port = uri.port === '' ? DEFAULT_PORTS.mongodb : Number(uri.port);
    const user = decodeURIComponent(uri.username);
    const password = decodeURIComponent(uri.password) || null;
    const database = decodeURIComponent(rawDatabase) || null;
    const hasCredentials = authority.includes('@');
    if (!validMongoHost(host) || !port || (database !== null && !isMongoDatabaseName(database)) ||
        (hasCredentials && (!user.trim() || password === null)) || user.includes('\0') || password?.includes('\0')) return null;
    let sslEnabled: boolean | undefined;
    let authSource: string | undefined;
    for (const entry of options?.split('&') ?? []) {
      const index = entry.indexOf('=');
      if (index < 1) return null;
      const key = decodeURIComponent(entry.slice(0, index)).toLowerCase();
      const value = decodeURIComponent(entry.slice(index + 1));
      if ((key === 'tls' || key === 'ssl') && sslEnabled === undefined && (value === 'true' || value === 'false')) {
        sslEnabled = value === 'true';
      } else if (key === 'authsource' && authSource === undefined && hasCredentials && isMongoDatabaseName(value)) {
        authSource = value;
      } else return null;
    }
    return { type: 'mongodb', host, port, user, password, database, mongoAuth: hasCredentials ? 'password' : 'none',
      mongoAuthSource: authSource, sslEnabled: sslEnabled ?? false };
  } catch {
    return null;
  }
}

function parseRedisUrl(text: string): Extract<ParsedConnectionUrl, { type: 'redis' }> | null {
  try {
    if (/[\u0000-\u0020\u007f?#\\]/u.test(text)) return null;
    const parts = /^rediss?:\/\/([^/]+)(?:\/([^/]*))?$/i.exec(text);
    if (!parts || parts[1].endsWith(':')) return null;
    const [, authority, path = ''] = parts;
    const uri = new URL(text);
    const host = decodeURIComponent(uri.hostname).replace(/^\[|\]$/g, '');
    const port = uri.port === '' ? DEFAULT_PORTS.redis : Number(uri.port);
    const user = decodeURIComponent(uri.username);
    const password = decodeURIComponent(uri.password) || null;
    const database = decodeURIComponent(path);
    const redisDb = database === '' ? 0 : Number(database);
    if (!host || /[\u0000-\u0020\u007f,%/@?#\\]/u.test(host) || !port ||
        authority.indexOf('@') !== authority.lastIndexOf('@') || (authority.includes('@') && password === null) ||
        (user && !user.trim()) || user.includes('\0') || password?.includes('\0') ||
        (database !== '' && !/^\d+$/.test(database)) || !isRedisDb(redisDb)) return null;
    return {
      type: 'redis', host, port, user, password, database: null, redisDb,
      redisAuth: user ? 'acl' : password ? 'password' : 'none', sslEnabled: uri.protocol === 'rediss:',
    };
  } catch {
    return null;
  }
}

export type { DriverHandshake, RedisCatalog, SessionDriver, TunnelHandle } from './driver.js';
