import { isIP } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import { isRedisDb, type DriverHandshake, type RedisAuthMode, type RedisCatalog, type SessionDriver } from '@dbstudio/core-connection';
import { guardRedisCommand, isCursor, isStreamId, prefixPattern } from './command-guard';
import { RedisDriverError, redisConnectError, redisError } from './errors';
import { array, badReply, binary, boundedPage, commandValue, integer, keyType, redisCatalogReply, scanReply, size, streamEntry, text } from './replies';
import { applyMutation, prepareMutation, type RedisMutation } from './mutation';
import {
  REDIS_EDIT_BYTES, REDIS_PAGE_BYTES, REDIS_PAGE_ITEMS, REDIS_STRING_CHUNK_BYTES, REDIS_VALUE_TYPES,
  type RedisArg, type RedisCommandResult, type RedisEdit, type RedisKeyDetail, type RedisKeyRef,
  type RedisMutationPreview, type RedisMutationResult, type RedisReadOptions, type RedisScanOptions,
  type RedisScanPage, type RedisValueEntry, type RedisValueType,
} from './protocol';

export { RedisDriverError } from './errors';

export interface RedisDriverOptions {
  host: string;
  port: number;
  user: string;
  password: string | null;
  redisDb?: number;
  redisAuth: RedisAuthMode;
  ssl: false | ConnectionOptions;
  connectTimeoutMs?: number;
  commandTimeoutMs?: number;
}

export interface RedisPreparedMutation {
  readonly preview: RedisMutationPreview;
}

interface Client {
  readonly isReady: boolean;
  readonly isOpen: boolean;
  sendCommand(args: ReadonlyArray<string | Buffer>): Promise<unknown>;
  destroy(): void;
}

interface Operation {
  cancelled: boolean;
}

const LENGTH_COMMAND: Record<RedisValueType, string> = {
  string: 'STRLEN', hash: 'HLEN', list: 'LLEN', set: 'SCARD', zset: 'ZCARD', stream: 'XLEN',
};

export class RedisDriver implements SessionDriver {
  readonly engine = 'redis' as const;
  private client: Client | null = null;
  private ready = false;
  private selectedDb: number | null = null;
  private version: string | null = null;
  private failure: RedisDriverError | null = null;
  private operation: Operation | null = null;
  private pending: Promise<void> | null = null;
  private connectSequence = 0;
  private mutations = new WeakMap<RedisPreparedMutation, RedisMutation>();
  private readonly options: RedisDriverOptions;

  constructor(options: RedisDriverOptions) {
    this.options = { ...options };
  }

  get connected(): boolean { return this.ready && this.client?.isReady === true; }
  get serverVersion(): string | null { return this.version; }

  async connect(options?: { discoverCatalog: boolean }): Promise<DriverHandshake> {
    if (this.client) throw new RedisDriverError('REDIS_ALREADY_CONNECTED', 'Redis 连接正在使用');
    const sequence = ++this.connectSequence;
    this.failure = null;
    const started = performance.now();
    const { host, port, user, password, redisAuth, ssl, redisDb = 0, connectTimeoutMs = 5000 } = this.options;
    validateDb(redisDb);

    if (redisAuth !== 'none' && redisAuth !== 'password' && redisAuth !== 'acl') {
      throw new RedisDriverError('REDIS_INVALID_AUTH', '请选择 Redis 认证方式', false);
    }
    if (redisAuth !== 'none' && (!password || (redisAuth === 'acl' && !user))) {
      throw new RedisDriverError('REDIS_INVALID_AUTH', 'Redis 认证信息不完整', false);
    }
    const socketOptions = { host, port, connectTimeout: connectTimeoutMs, reconnectStrategy: false as const };
    const socket = ssl === false
      ? { ...socketOptions, tls: false as const }
      : { ...ssl, ...socketOptions, tls: true as const, servername: isIP(host) ? undefined : host };

    try {
      const { createClient, RESP_TYPES } = await import('@redis/client');
      if (sequence !== this.connectSequence) throw disconnected();
      const client = createClient({
        socket,
        RESP: 2,
        ...(redisAuth === 'acl' ? { username: user } : {}),
        ...(redisAuth !== 'none' && password !== null ? { password } : {}),
        disableOfflineQueue: true,
        commandsQueueMaxLength: 2 * REDIS_PAGE_ITEMS + 1,
        commandOptions: { typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer, [RESP_TYPES.NUMBER]: String } },
      });
      this.client = client;
      // Retain a sanitized socket failure even when there was no command in flight.
      client.on('error', error => {
        if (this.client === client) this.failure = redisError(error, client.isReady);
      });
      await client.connect();
      const payload = text(await this.send(['INFO', 'server']));
      const mode = /^redis_mode:([^\r\n]+)/m.exec(payload)?.[1];
      if (mode === 'cluster' || mode === 'sentinel') {
        throw new RedisDriverError('REDIS_UNSUPPORTED_MODE', '仅支持单实例直连 Redis', false);
      }
      const version = /^redis_version:([\d.]+(?:[-+][\w.-]+)?)\r?$/m.exec(payload)?.[1];
      if (!version) return badReply();
      await this.select(redisDb);
      // 在放行首个 SCAN 之前完成一次发现。测试连接不读取配置。
      const redisCatalog = options?.discoverCatalog ? await this.discoverCatalog() : undefined;
      if (sequence !== this.connectSequence || !client.isReady) throw disconnected();
      this.version = version;
      this.ready = true;
      return { serverVersion: version, redisDb, elapsedMs: performance.now() - started, ...(redisCatalog && { redisCatalog }) };
    } catch (error) {
      const failure = redisConnectError(error, this.client?.isReady === true, redisAuth, ssl !== false);
      if (sequence === this.connectSequence) await this.close();
      throw failure;
    }
  }

  async selectDb(db: number): Promise<void> {
    await this.run(db, async () => {});
  }

  async ping(): Promise<void> {
    await this.run(undefined, async () => {
      if (text(await this.send(['PING'])) !== 'PONG') return badReply();
    });
  }

  async cancel(): Promise<boolean> {
    if (!this.operation || this.operation.cancelled) return false;
    this.abortQuery();
    return true;
  }

  abortQuery(): void {
    if (this.operation) this.operation.cancelled = true;
    this.disconnect();
  }

  async close(): Promise<void> {
    this.abortQuery();
  }

  async scan(db: number, options: RedisScanOptions & { cursor?: string }): Promise<RedisScanPage> {
    const { pattern, match = 'prefix', type, count = REDIS_PAGE_ITEMS, cursor = '0' } = options;
    if (!isCursor(cursor) || !Number.isInteger(count) || count < 1 || count > REDIS_PAGE_ITEMS ||
        (pattern !== undefined && (!(pattern instanceof Uint8Array) || pattern.byteLength > REDIS_EDIT_BYTES)) ||
        (match !== 'prefix' && match !== 'glob') ||
        (type !== undefined && !REDIS_VALUE_TYPES.includes(type))) {
      throw new RedisDriverError('REDIS_INVALID_SCAN', 'Redis 键扫描参数无效');
    }
    const glob = pattern === undefined ? '*' : match === 'prefix' ? prefixPattern(pattern) : pattern;
    const args: RedisArg[] = ['SCAN', cursor, 'MATCH', glob, 'COUNT', String(count)];
    if (type) args.push('TYPE', type);

    return this.run(db, async () => {
      const page = scanReply(await this.send(args));
      const keys: Uint8Array[] = [];
      const seen = new Set<string>();
      let remaining = REDIS_PAGE_BYTES;
      let truncated = false;
      for (const rawKey of page.values) {
        const key = binary(rawKey);
        if (key.byteLength > REDIS_EDIT_BYTES || key.byteLength + 64 > remaining) {
          truncated = true;
          continue;
        }
        const identity = Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString('base64');
        if (seen.has(identity)) continue;
        seen.add(identity);
        remaining -= key.byteLength + 64;
        keys.push(key);
      }
      const refs: RedisKeyRef[] = [];
      for (let offset = 0; offset < keys.length; offset += REDIS_PAGE_ITEMS) {
        const batch = keys.slice(offset, offset + REDIS_PAGE_ITEMS);
        refs.push(...await allReplies(batch.map(key => this.keyRef(key))));
      }
      return { keys: refs, cursor: page.cursor, truncated };
    });
  }

  async read(db: number, key: Uint8Array, options: RedisReadOptions = {}): Promise<RedisKeyDetail> {
    validateKey(key);
    const { offset = 0, cursor } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 ||
        (cursor !== undefined && !isCursor(cursor) && !isStreamId(cursor))) {
      throw new RedisDriverError('REDIS_INVALID_READ', 'Redis 值读取位置无效');
    }
    return this.run(db, async () => {
      const ref = await this.keyRef(key);
      const detail: RedisKeyDetail = { ...ref, length: null, entries: [], nextOffset: null, nextCursor: null, truncated: false };
      if (ref.type === 'none' || ref.type === 'other') return detail;
      const length = size(await this.send([LENGTH_COMMAND[ref.type], key]));
      detail.length = length;
      if (ref.type === 'hash' || ref.type === 'set') {
        if (offset !== 0 || (cursor !== undefined && !isCursor(cursor))) return invalidRead();
        const page = scanReply(await this.send([ref.type === 'hash' ? 'HSCAN' : 'SSCAN', key, cursor ?? '0', 'COUNT', String(REDIS_PAGE_ITEMS)]));
        const bounded = boundedPage(page.values, ref.type === 'hash' ? 2 : 1, key.byteLength + 64);
        detail.entries = valueEntries(ref.type, bounded.values, 0);
        detail.nextCursor = page.cursor === '0' ? null : page.cursor;
        detail.truncated = bounded.truncated;
        return detail;
      }
      if (ref.type === 'stream') {
        if (offset !== 0 || (cursor !== undefined && !isStreamId(cursor))) return invalidRead();
        const page = array(await this.send(['XRANGE', key, cursor ? `(${cursor}` : '-', '+', 'COUNT', String(REDIS_PAGE_ITEMS)]));
        const bounded = boundedPage(page, 1, key.byteLength + 64);
        detail.entries = valueEntries(ref.type, bounded.values, 0);
        // The last visible ID offers an exact continuation after a byte-budget truncation.
        // If no entry fits, skip past the oversized first entry so the remainder can still be read.
        if (bounded.truncated || page.length === REDIS_PAGE_ITEMS) {
          const last = page[Math.max(0, bounded.values.length - 1)];
          const id = text(array(last)[0]);
          if (!isStreamId(id)) return badReply();
          detail.nextCursor = id;
        }
        detail.truncated = bounded.truncated;
        return detail;
      }
      if (cursor !== undefined) return invalidRead();
      if (ref.type === 'string') {
        if (length === 0 && offset === 0) {
          detail.entries = [{ type: 'string', value: new Uint8Array(), offset }];
        } else if (offset < length) {
          const end = Math.min(length, offset + REDIS_STRING_CHUNK_BYTES);
          const value = binary(await this.send(['GETRANGE', key, String(offset), String(end - 1)]));
          detail.entries = [{ type: 'string', value: Uint8Array.from(value), offset }];
          detail.nextOffset = end < length ? end : null;
        }
        return detail;
      }
      if (offset >= length) return detail;
      const end = Math.min(length, offset + REDIS_PAGE_ITEMS);
      const page = array(await this.send([
        ref.type === 'list' ? 'LRANGE' : 'ZRANGE', key, String(offset), String(end - 1),
        ...(ref.type === 'zset' ? ['WITHSCORES'] : []),
      ]));
      const width = ref.type === 'zset' ? 2 : 1;
      const bounded = boundedPage(page, width, key.byteLength + 64);
      detail.entries = valueEntries(ref.type, bounded.values, offset);
      const next = offset + (bounded.truncated ? Math.max(1, detail.entries.length) : end - offset);
      detail.nextOffset = next < length ? next : null;
      detail.truncated = bounded.truncated;
      return detail;
    });
  }

  async command(db: number, input: readonly RedisArg[]): Promise<RedisCommandResult> {
    const guarded = guardRedisCommand(input);
    return this.run(db, async () => {
      const reply = await this.send(guarded.args);
      if (guarded.cursor) {
        const page = scanReply(reply);
        const bounded = boundedPage(page.values, guarded.entryWidth);
        return { value: [page.cursor, commandValue(bounded.values)], cursor: page.cursor, truncated: bounded.truncated };
      }
      if (Array.isArray(reply)) {
        const bounded = boundedPage(reply, guarded.entryWidth);
        return { value: commandValue(bounded.values), truncated: bounded.truncated };
      }
      // Raw single-value replies are status, numbers, scores or a guarded GETRANGE.
      return { value: commandValue(reply), truncated: false };
    });
  }

  async prepareMutation(db: number, key: Uint8Array, edit: RedisEdit): Promise<RedisPreparedMutation> {
    validateKey(key);
    return this.run(db, async () => {
      const mutation = await prepareMutation(args => this.send(args), db, key, edit);
      const token = { preview: structuredClone(mutation.preview) };
      this.mutations.set(token, mutation);
      return token;
    });
  }

  async commitMutation(plan: RedisPreparedMutation, beforeWrite?: () => void): Promise<RedisMutationResult> {
    const mutation = this.mutations.get(plan);
    if (!mutation) throw new RedisDriverError('REDIS_STALE_PLAN', 'Redis 预演已失效，请重新预演');
    this.mutations.delete(plan);
    return this.run(mutation.preview.db, () => applyMutation(
      args => this.send(args),
      mutation,
      () => this.connected,
      () => this.disconnect(),
      beforeWrite,
    ));
  }

  private async keyRef(key: Uint8Array): Promise<RedisKeyRef> {
    const [rawType, rawTtl] = await allReplies([this.send(['TYPE', key]), this.send(['PTTL', key])]);
    const type = keyType(rawType);
    const ttlMs = integer(rawTtl);
    if (type === 'none' || ttlMs === -2) return { key: Uint8Array.from(key), type: 'none', ttlMs: -2 };
    return { key: Uint8Array.from(key), type, ttlMs };
  }

  private async run<T>(db: number | undefined, work: () => Promise<T>): Promise<T> {
    if (db !== undefined) validateDb(db);
    const sequence = this.connectSequence;
    const previous = this.pending;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    this.pending = pending;
    if (previous) await previous;
    try {
      if (sequence !== this.connectSequence || !this.connected) throw this.failure ?? disconnected();
      const operation: Operation = { cancelled: false };
      this.operation = operation;
      if (db !== undefined) await this.select(db);
      return await work();
    } finally {
      this.operation = null;
      if (this.pending === pending) this.pending = null;
      release();
    }
  }

  private async discoverCatalog(): Promise<RedisCatalog> {
    try {
      return redisCatalogReply(await this.send(['CONFIG', 'GET', 'databases']));
    } catch (error) {
      if (error instanceof RedisDriverError && error.reusable) {
        if (error.code === 'NOPERM') return { reason: 'denied' };
        if (error.code === 'ERR') return { reason: 'unsupported' };
      }
      throw error;
    }
  }

  private async select(db: number): Promise<void> {
    if (db === this.selectedDb) return;
    try {
      if (text(await this.send(['SELECT', String(db)])) !== 'OK') return badReply();
      this.selectedDb = db;
    } catch (error) {
      if (error instanceof RedisDriverError && error.code === 'ERR') {
        throw new RedisDriverError('REDIS_INVALID_DB', `服务端拒绝选择 Redis DB ${db}`);
      }
      throw error;
    }
  }

  private async send(args: readonly RedisArg[]): Promise<unknown> {
    const operation = this.operation;
    if (operation?.cancelled) throw cancelled();
    const client = this.client;
    if (!client?.isReady) throw disconnected();

    const wireArgs = args.map(arg => typeof arg === 'string' ? arg : Buffer.from(arg.buffer, arg.byteOffset, arg.byteLength));
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new RedisDriverError('REDIS_TIMEOUT', 'Redis 操作超时，连接已断开', false));
          this.disconnect();
        }, this.options.commandTimeoutMs ?? 10_000);
      });
      const reply = await Promise.race([client.sendCommand(wireArgs), timeout]);
      if (operation?.cancelled) throw cancelled();
      return reply;
    } catch (error) {
      if (operation?.cancelled) throw cancelled();
      const failure = redisError(error, client === this.client && client.isReady);
      if (!failure.reusable && client === this.client) this.disconnect();
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  private disconnect(): void {
    this.connectSequence++;
    const client = this.client;
    this.client = null;
    this.ready = false;
    this.selectedDb = null;
    this.version = null;
    this.mutations = new WeakMap();
    if (client?.isOpen) client.destroy();
  }
}

async function allReplies<T>(responses: Promise<T>[]): Promise<T[]> {
  const settled = await Promise.allSettled(responses);
  return settled.map(result => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
}

function valueEntries(type: RedisValueType, values: unknown[], offset: number): RedisValueEntry[] {
  const entries: RedisValueEntry[] = [];
  const width = type === 'hash' || type === 'zset' ? 2 : 1;
  for (let i = 0; i < values.length; i += width) {
    const value = values[i];
    switch (type) {
      case 'hash':
        entries.push({ type, field: Uint8Array.from(binary(value)), value: Uint8Array.from(binary(values[i + 1])) });
        break;
      case 'list':
        entries.push({ type, index: offset + i, value: Uint8Array.from(binary(value)) });
        break;
      case 'set':
        entries.push({ type, member: Uint8Array.from(binary(value)) });
        break;
      case 'zset':
        entries.push({ type, member: Uint8Array.from(binary(value)), score: text(values[i + 1]) });
        break;
      case 'stream':
        entries.push({ type, ...streamEntry(value) });
        break;
      default: return badReply();
    }
  }
  return entries;
}

function validateDb(db: unknown): void {
  if (!isRedisDb(db)) throw new RedisDriverError('REDIS_INVALID_DB', 'Redis DB 编号必须是非负整数');
}

function validateKey(key: unknown): asserts key is Uint8Array {
  if (!(key instanceof Uint8Array) || key.byteLength > REDIS_EDIT_BYTES) {
    throw new RedisDriverError('REDIS_INVALID_KEY', 'Redis 键必须是 1 MiB 以内的字节参数');
  }
}

function invalidRead(): never {
  throw new RedisDriverError('REDIS_INVALID_READ', 'Redis 值读取位置与键类型不匹配');
}

function disconnected(): RedisDriverError {
  return new RedisDriverError('REDIS_DISCONNECTED', 'Redis 连接已断开', false);
}

function cancelled(): RedisDriverError {
  return new RedisDriverError('REDIS_CANCELLED', '已停止 Redis 操作，连接已断开', false);
}
