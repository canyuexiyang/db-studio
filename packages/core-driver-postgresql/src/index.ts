import { Duplex } from 'node:stream';
import { checkServerIdentity, type ConnectionOptions } from 'node:tls';
import type { Client, ClientConfig, CustomTypesConfig, FieldDef, QueryArrayResult } from 'pg';
import type Cursor from 'pg-cursor';
import type { DriverHandshake, PgSslMode, SessionDriver, TunnelHandle } from '@dbstudio/core-connection';
import { quotePgIdentifier } from '@dbstudio/core-sql-ident';
import { PgDriverError } from './metadata.js';

export { PgDriverError, listPgDatabases, readPgCatalog, readPgRelation } from './metadata.js';

const ROW_BATCH = 128;
const STATEMENT_TIMEOUT_MS = 30_000;
const ABORT_GRACE_MS = 3_000;
const CONNECT_TIMEOUT_MS = 10_000;

export type PgField = FieldDef;

export interface PgCommand {
  command: string | null;
  rowCount: number | null;
}

export interface PgObserver {
  onFields(fields: PgField[]): void;
  /** false 由调用方的行数或字节预算决定，停止继续取数。 */
  onRow(row: unknown[]): boolean;
}

export interface PgDriverOptions {
  host: string;
  port: number;
  user: string;
  password: string | null;
  database: string;
  ssl: false | ConnectionOptions;
  streamFactory?: (() => Promise<unknown>) | null;
  tunnel?: TunnelHandle | null;
}

type CertificateMaterial = Pick<ConnectionOptions, 'ca' | 'cert' | 'key'>;

export function pgTlsOptions(mode: PgSslMode, host: string, material: CertificateMaterial): false | ConnectionOptions {
  switch (mode) {
    case 'disable': return false;
    case 'require': return { ...material, rejectUnauthorized: false };
    case 'verify-ca': return { ...material, rejectUnauthorized: true, checkServerIdentity: () => undefined };
    case 'verify-full': return {
      ...material, rejectUnauthorized: true,
      checkServerIdentity: (_name, cert) => checkServerIdentity(host, cert),
    };
  }
}

export function pgTypeParser(oid: number): (value: string) => unknown {
  switch (oid) {
    case 16: return value => value === 't';
    case 21:
    case 23: return Number;
    // Startup pins bytea_output=hex. The two-byte prefix also represents an empty value.
    case 17: return value => Buffer.from(value.slice(2), 'hex');
    default: return value => value;
  }
}

const resultTypes: CustomTypesConfig = { getTypeParser: pgTypeParser };

function asPgSocket(channel: Duplex): Duplex {
  return Object.assign(channel, {
    setNoDelay: () => channel,
    setKeepAlive: () => channel,
    connect: () => {
      // pg registers listeners after calling connect. forwardOut has already connected.
      queueMicrotask(() => { if (!channel.destroyed) channel.emit('connect'); });
      return channel;
    },
  });
}

interface ReadOperation {
  inFlight: boolean;
  stopped: 'cancelled' | 'timeout' | null;
  cancellation: Promise<boolean> | null;
}

export class PgDriver implements SessionDriver {
  readonly engine = 'postgresql' as const;
  private business: Client | null = null;
  private management: Client | null = null;
  private readonly channels: Duplex[] = [];
  private CursorClass: typeof Cursor | null = null;
  private backendPid: number | null = null;
  private failure: Error | null = null;
  private operation: ReadOperation | null = null;
  private closing: Promise<void> | null = null;
  private version: string | null = null;
  private timeoutMs = STATEMENT_TIMEOUT_MS;
  maxIdentifierLength = 63;

  private readonly options: PgDriverOptions;

  constructor(options: PgDriverOptions) {
    this.options = { ...options };
  }

  get serverVersion(): string | null { return this.version; }
  get database(): string { return this.options.database; }

  async connect(): Promise<DriverHandshake> {
    const started = performance.now();
    let connectionStage = '业务连接';
    try {
      const [{ default: pg }, { default: cursor }] = await Promise.all([import('pg'), import('pg-cursor')]);
      this.CursorClass = cursor;
      this.business = await this.createClient(pg.Client, false);
      await this.business.connect();
      connectionStage = '会话初始化';
      const { rows: [[database, version, identifierLength, pid, timeout]] } = await this.query(
        `SELECT current_database(), current_setting('server_version'), current_setting('max_identifier_length'),
            pg_backend_pid(), EXTRACT(EPOCH FROM current_setting('statement_timeout')::interval) * 1000`,
      );
      const length = Number(identifierLength);
      if (database !== this.database || typeof version !== 'string' || typeof pid !== 'number' ||
          !Number.isInteger(length) || length <= 0) {
        throw new PgDriverError('SOURCE_CHANGED', '服务器返回的 PostgreSQL 目标与请求不一致');
      }
      this.maxIdentifierLength = length;
      this.backendPid = pid;
      const configuredTimeout = Number(timeout);
      if (configuredTimeout > 0) this.timeoutMs = Math.min(configuredTimeout, STATEMENT_TIMEOUT_MS);
      await this.query("SELECT set_config('statement_timeout', $1, false)", [String(this.timeoutMs)]);
      connectionStage = '管理连接';
      this.management = await this.createClient(pg.Client, true);
      await this.management.connect();
      const managementTarget = await this.management.query<{ database: string }>(
        'SELECT pg_catalog.current_database() AS database',
      );
      if (managementTarget.rows[0]?.database !== this.database) {
        throw new PgDriverError('SOURCE_CHANGED', 'PostgreSQL 管理连接返回了意外目标');
      }
      this.version = version;
      return { serverVersion: version, elapsedMs: Math.round(performance.now() - started), currentDatabase: this.database };
    } catch (error) {
      if (error instanceof Error) Object.assign(error, { connectionStage });
      try {
        await this.close();
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], 'PostgreSQL 连接失败，资源清理也返回错误');
      }
      throw error;
    } finally {
      this.options.password = null;
    }
  }

  private async createClient(ClientClass: typeof Client, management: boolean): Promise<Client> {
    const options: ClientConfig & { replication: 'false' } = {
      host: this.options.host, port: this.options.port, user: this.options.user, database: this.database,
      // pg 的空字符串会回退到 PGPASSWORD，null 还会读取 ~/.pgpass。
      password: () => this.options.password ?? '',
      ssl: this.options.ssl, sslnegotiation: 'postgres', connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      application_name: management ? 'DB Studio cancel' : 'DB Studio',
      options: '-c search_path=pg_catalog,pg_temp -c bytea_output=hex -c standard_conforming_strings=on',
      client_encoding: 'UTF8',
      replication: 'false',
      statement_timeout: management ? ABORT_GRACE_MS : undefined,
    };
    if (this.options.streamFactory) {
      const channel = await this.options.streamFactory();
      if (!(channel instanceof Duplex) || channel.destroyed) {
        throw new PgDriverError('SSH_FAILED', 'SSH 未提供可用的 PostgreSQL 通道');
      }
      this.channels.push(channel);
      options.stream = () => asPgSocket(channel);
    }
    const client = new ClientClass(options);
    client.on('error', () => {
      if (!management) this.failure = new PgDriverError('08006', 'PostgreSQL 业务连接已中断');
    });
    return client;
  }

  private connection(): Client {
    if (this.failure) throw this.failure;
    if (!this.business || this.closing) throw new PgDriverError('NOT_CONNECTED', 'PostgreSQL 连接已关闭');
    return this.business;
  }

  async query(sql: string, params: unknown[] = []): Promise<QueryArrayResult<unknown[]>> {
    try {
      return await this.connection().query<unknown[]>({ text: sql, values: params, rowMode: 'array', types: resultTypes });
    } catch (error) {
      throw this.failure ?? error;
    }
  }

  async ping(): Promise<void> {
    await this.query('SELECT 1');
  }

  async queryStatement(sql: string, params: unknown[]): Promise<QueryArrayResult<unknown[]>> {
    if (this.operation) throw new PgDriverError('BUSY', '此 PostgreSQL 会话已有操作在运行');
    const operation: ReadOperation = { inFlight: true, stopped: null, cancellation: null };
    this.operation = operation;
    try {
      return await this.query(sql, params);
    } finally {
      operation.inFlight = false;
      await operation.cancellation;
      this.operation = null;
    }
  }

  async queryRows(sql: string, params: unknown[], observer: PgObserver, schema?: string | null): Promise<PgCommand> {
    if (this.operation) throw new PgDriverError('BUSY', '此 PostgreSQL 会话已有查询在运行');
    const client = this.connection();
    const CursorClass = this.CursorClass;
    if (!CursorClass) throw new PgDriverError('NOT_CONNECTED', 'PostgreSQL 游标尚未初始化');
    const operation: ReadOperation = { inFlight: false, stopped: null, cancellation: null };
    this.operation = operation;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => {
      if (operation.stopped) return;
      operation.stopped = 'timeout';
      abortTimer = setTimeout(() => this.abortQuery(), ABORT_GRACE_MS);
      void this.requestCancellation(operation);
    }, this.timeoutMs);
    let began = false;
    let command: PgCommand = { command: null, rowCount: null };
    let failure: unknown;
    try {
      await this.query('BEGIN READ ONLY');
      began = true;
      await this.query('SET LOCAL search_path TO pg_catalog, pg_temp');
      if (schema != null) {
        quotePgIdentifier(schema, this.maxIdentifierLength);
        const { rows } = await this.query(
          'SELECT has_schema_privilege(oid, $2) FROM pg_namespace WHERE nspname = $1', [schema, 'USAGE'],
        );
        if (rows[0]?.[0] !== true) throw new PgDriverError('42501', '当前用户无法使用指定 PostgreSQL schema');
      }
      if (!operation.stopped) {
        const cursor = client.query(new CursorClass<unknown[]>(sql, params, { rowMode: 'array', types: resultTypes }));
        command = await this.readCursor(cursor, observer, operation);
      }
    } catch (error) {
      failure = error;
    } finally {
      try {
        if (operation.cancellation) await operation.cancellation;
        if (began && !this.closing && !this.failure) await this.query('ROLLBACK');
      } catch (cleanup) {
        this.abortQuery();
        if (!failure) failure = cleanup;
      } finally {
        clearTimeout(deadline);
        clearTimeout(abortTimer);
        this.operation = null;
      }
    }
    if (this.failure) throw this.failure;
    const interruption = (failure as { code?: unknown } | null)?.code === '57014';
    if (failure && (!operation.stopped || !interruption)) throw failure;
    if (operation.stopped === 'timeout') throw new PgDriverError('57014', 'PostgreSQL 查询超过执行时限');
    if (operation.stopped === 'cancelled') throw new PgDriverError('CANCELLED', 'PostgreSQL 查询已停止');
    return command;
  }

  private async readCursor(cursor: Cursor<unknown[]>, observer: PgObserver, operation: ReadOperation): Promise<PgCommand> {
    let reportedFields = false;
    let exhausted = false;
    let readFailed = false;
    try {
      while (!operation.stopped) {
        operation.inFlight = true;
        const { rows, result } = await new Promise<{ rows: unknown[][]; result?: QueryArrayResult<unknown[]> }>((resolve, reject) => {
          cursor.read(ROW_BATCH, (error, rows, result) => {
            if (error) {
              readFailed = true;
              reject(error);
            } else {
              resolve({ rows, result });
            }
          });
        }).finally(() => { operation.inFlight = false; });
        if (!reportedFields) {
          observer.onFields(result?.fields ?? []);
          reportedFields = true;
        }
        for (const row of rows) {
          if (operation.stopped || !observer.onRow(row)) return { command: result?.command ?? null, rowCount: null };
        }
        if (rows.length < ROW_BATCH || result?.command) {
          exhausted = true;
          return { command: result?.command ?? null, rowCount: result?.rowCount ?? null };
        }
      }
      return { command: null, rowCount: null };
    } finally {
      // pg-cursor 同步处理错误。ROLLBACK 将在 ReadyForQuery 后收尾异常 portal。
      if (!exhausted && !readFailed && !this.closing && !this.failure) await cursor.close();
    }
  }

  cancel(): Promise<boolean> {
    const operation = this.operation;
    if (!operation || operation.stopped) return Promise.resolve(false);
    operation.stopped = 'cancelled';
    return this.requestCancellation(operation);
  }

  private requestCancellation(operation: ReadOperation): Promise<boolean> {
    if (!operation.inFlight) return Promise.resolve(true);
    const management = this.management;
    if (!management || this.backendPid === null) return Promise.resolve(false);
    operation.cancellation ??= management.query<{ cancelled: boolean }>(
      'SELECT pg_catalog.pg_cancel_backend($1) AS cancelled', [this.backendPid],
    ).then(result => result.rows[0]?.cancelled === true, () => false);
    return operation.cancellation;
  }

  abortQuery(): void {
    this.failure ??= new PgDriverError('08006', 'PostgreSQL 会话被强制断开');
    this.business?.connection.stream.destroy();
    this.management?.connection.stream.destroy();
  }

  close(): Promise<void> {
    this.closing ??= this.release();
    return this.closing;
  }

  private async release(): Promise<void> {
    const clients = [this.business, this.management];
    this.business = null;
    this.management = null;
    this.backendPid = null;
    const abort = setTimeout(() => {
      for (const client of clients) client?.connection.stream.destroy();
    }, ABORT_GRACE_MS);
    const closed = await Promise.allSettled(clients.map(async client => client?.end()));
    clearTimeout(abort);
    const errors = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    for (const channel of this.channels) channel.destroy();
    this.channels.length = 0;
    try {
      await this.options.tunnel?.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length) throw new AggregateError(errors, 'PostgreSQL 连接资源未完全释放');
  }
}
