import { isProduction, type ConnectionConfig } from '@dbstudio/core-connection';
import { REDIS_PAGE_ITEMS, REDIS_STRING_CHUNK_BYTES, type RedisArg, type RedisCommandValue,
  type RedisEdit, type RedisMutationPreview, type RedisValueEntry, type RedisValueType } from '@dbstudio/core-driver-redis/protocol';
import type { RedisOperationRequest, RedisPrepareMutationResult } from '@dbstudio/shared-ipc';
import type { RedisBackend } from '../backend';
import { compareRedisBytes, readRedisBytes, redisHex } from './redisWorkspace';

export const DEMO_REDIS_VERSION = '7.4.0-demo';
export const DEMO_REDIS_DB_COUNT = 16;
type Row = { key: Uint8Array; type: RedisValueType; entries: RedisValueEntry[]; expires: number };
const fromText = (value: string) => readRedisBytes(value, 'text');
const stringEntry = (value: string): RedisValueEntry => ({ type: 'string', offset: 0, value: fromText(value) });
const same = (a: Uint8Array, b: Uint8Array) => compareRedisBytes(a, b) === 0;
const argBytes = (value: RedisArg) => typeof value === 'string' ? fromText(value) : value;
const ttl = (row: Row) => row.expires === -1 ? -1 : Math.max(-2, row.expires - Date.now());

function seed(db: number): Row[] {
  const row = (name: string, type: RedisValueType, entries: RedisValueEntry[], expires = -1): Row => ({ key: fromText(name), type, entries, expires });
  if (db !== 0) return [row(`db:${db}`, 'string', [stringEntry(`DB ${db}`)])];
  return [
    row('order:42', 'hash', [{ type: 'hash', field: fromText('status'), value: fromText('open') }, { type: 'hash', field: fromText('customer'), value: fromText('测试客户') }], Date.now() + 3_600_000),
    row('session:user:42', 'string', [stringEntry('signed-in')]),
    row('app:heartbeat', 'string', [stringEntry('online')]),
    row('jobs:pending', 'list', ['build', 'lint', 'deploy'].map((value, index) => ({ type: 'list', index, value: fromText(value) }))),
    row('flags:enabled', 'set', ['beta-search', 'new-checkout'].map((member) => ({ type: 'set', member: fromText(member) }))),
    row('leaderboard:today', 'zset', ['tina', 'alvin'].map((member, index) => ({ type: 'zset', member: fromText(member), score: `${12 + index}.5` }))),
    row('events:orders', 'stream', [{ type: 'stream', id: '1-0', fields: [{ field: fromText('status'), value: fromText('open') }] }]),
    { key: Uint8Array.of(255, 0, 1), type: 'string', entries: [{ type: 'string', offset: 0, value: Uint8Array.of(0, 255) }], expires: -1 },
    ...Array.from({ length: 110 }, (_, index) => row(`cache:item:${1000 + index}`, 'string', [stringEntry(`example ${index + 1}`)])),
  ];
}

function pageMatch(pattern: Uint8Array | undefined, glob: boolean) {
  if (!pattern?.length) return () => true;
  if (!glob) return (row: Row) => same(row.key.subarray(0, pattern.length), pattern);
  const text = new TextDecoder().decode(pattern);
  const chunks = text.split(/(\\.|[*?]|\[[^\]]+\])/u);
  const escape = (piece: string) => piece.replace(/[.\\+*?\[\]^$(){}|]/gu, '\\$&');
  const regex = new RegExp(`^${chunks.map((chunk) => chunk === '*' ? '.*' : chunk === '?' ? '.' : chunk.startsWith('[') && chunk.endsWith(']')
    ? chunk : escape(chunk.startsWith('\\') ? chunk.slice(1) : chunk)).join('')}$`, 'su');
  return (row: Row) => regex.test(new TextDecoder().decode(row.key));
}

function makePlan(db: number, row: Row, edit: RedisEdit): { preview: RedisMutationPreview; next: Row; reply: RedisCommandValue } {
  const next = structuredClone(row);
  const preview: RedisMutationPreview = { db, key: row.key, type: row.type, command: '', args: [row.key],
    before: null, after: null, expiresAtMs: row.expires, removesKey: false };
  let args: RedisArg[] = [];
  let reply: RedisCommandValue = 1;
  switch (edit.kind) {
    case 'set-string': {
      const entry = next.entries[0];
      if (entry?.type !== 'string') throw new Error('请重新读取键类型');
      if (compareRedisBytes(entry.value, edit.before) !== 0) {
        throw Object.assign(new Error('Redis 字符串原值已变化，请回读当前值并基于回读结果重新编辑'), { code: 'REDIS_MUTATION_CHANGED' });
      }
      preview.command = 'SET';
      preview.before = entry.value;
      preview.after = edit.value;
      args = [edit.value, 'XX', 'KEEPTTL'];
      entry.value = edit.value;
      reply = 'OK';
      break;
    }
    case 'set-hash-field': case 'set-list-item': {
      const entry = next.entries.find(item => edit.kind === 'set-hash-field' ? item.type === 'hash' && same(item.field, edit.field)
        : item.type === 'list' && item.index === edit.index);
      if (entry?.type !== 'hash' && entry?.type !== 'list') throw new Error('该项已不存在');
      preview.before = entry.value;
      preview.after = edit.value;
      preview.command = entry.type === 'hash' ? 'HSET' : 'LSET';
      args = [entry.type === 'hash' ? entry.field : String(entry.index), edit.value];
      entry.value = edit.value;
      reply = entry.type === 'hash' ? 0 : 'OK';
      break;
    }
    case 'add-set-member': case 'remove-set-member': {
      if (row.type !== 'set') throw new Error('请重新读取键类型');
      const index = next.entries.findIndex(item => item.type === 'set' && same(item.member, edit.member));
      const adding = edit.kind === 'add-set-member';
      if ((index === -1) !== adding) throw new Error('成员状态已变化，请回读');
      if (adding) next.entries.push({ type: 'set', member: edit.member });
      else next.entries.splice(index, 1);
      preview.command = adding ? 'SADD' : 'SREM';
      preview.before = adding ? null : edit.member;
      preview.after = adding ? edit.member : null;
      preview.removesKey = next.entries.length === 0;
      args = [edit.member];
      break;
    }
    case 'set-zset-score': {
      const entry = next.entries.find(item => item.type === 'zset' && same(item.member, edit.member));
      if (entry?.type !== 'zset' || !edit.score || !Number.isFinite(Number(edit.score))) throw new Error('请核对成员和分值');
      preview.command = 'ZADD';
      preview.before = entry.score;
      preview.after = edit.score;
      args = ['XX', 'CH', edit.score, edit.member];
      entry.score = edit.score;
      next.entries.sort((a, b) => a.type === 'zset' && b.type === 'zset' ? Number(a.score) - Number(b.score) : 0);
      break;
    }
    case 'append-stream': {
      if (row.type !== 'stream') throw new Error('请重新读取键类型');
      const id = `${Date.now()}-${next.entries.length}`;
      next.entries.push({ type: 'stream', id, fields: edit.fields });
      preview.command = 'XADD';
      preview.after = edit.fields;
      args = ['NOMKSTREAM', '*', ...edit.fields.flatMap(({ field, value }) => [field, value])];
      reply = id;
      break;
    }
    case 'expire': case 'persist':
      if (edit.kind === 'expire' && (!Number.isSafeInteger(edit.ttlMs) || edit.ttlMs <= 0)) throw new Error('需要正整数毫秒');
      next.expires = edit.kind === 'expire' ? Date.now() + edit.ttlMs : -1;
      preview.command = edit.kind === 'expire' ? 'PEXPIRE' : 'PERSIST';
      preview.before = row.expires;
      preview.after = edit.kind === 'expire' ? edit.ttlMs : -1;
      args = edit.kind === 'expire' ? [String(edit.ttlMs)] : [];
      break;
  }
  preview.args.push(...args);
  return { preview, next, reply };
}

export function redisDemo(connection: (id: string) => ConnectionConfig | undefined) {
  const databases = new Map<string, Map<string, Row>>();
  const plans = new Map<string, { req: RedisOperationRequest; key: string; before: Row; edit: RedisEdit; data: RedisPrepareMutationResult }>();
  const pending = new Map<string, { token: ReturnType<typeof setTimeout>; reject: (error: Error) => void }>();
  const getConnection = (id: string) => {
    const config = connection(id);
    if (config?.type !== 'redis') throw new Error('该连接不是 Redis');
    return config;
  };
  const getDb = ({ connId, db }: RedisOperationRequest) => {
    getConnection(connId);
    if (!Number.isInteger(db) || db < 0 || db >= DEMO_REDIS_DB_COUNT) throw new Error(`演示 Redis 的 DB 编号为 0 至 ${DEMO_REDIS_DB_COUNT - 1}`);
    const key = JSON.stringify([connId, db]);
    if (!databases.has(key)) databases.set(key, new Map(seed(db).map((row) => [redisHex(row.key), row])));
    const rows = databases.get(key)!;
    for (const [name, row] of rows) if (row.expires !== -1 && row.expires <= Date.now()) rows.delete(name);
    return rows;
  };
  const delay = (req: RedisOperationRequest) => new Promise<void>((resolve, reject) => {
    const key = `${req.connId}:${req.operationId}`;
    const token = setTimeout(() => { pending.delete(key); resolve(); }, 80);
    pending.set(key, { token, reject });
  });
  const clearPlans = (id: string) => { for (const [key, value] of plans) if (value.req.connId === id) plans.delete(key); };
  const backend: RedisBackend = {
    redisSelectDb: async (req) => { getDb(req); return { db: req.db }; },
    redisScan: async (req) => {
      await delay(req);
      const rows = [...getDb(req).values()];
      const offset = req.cursor ? Number(req.cursor) : 0;
      const end = offset + (req.count ?? REDIS_PAGE_ITEMS);
      const keys = rows.slice(offset, end).filter(pageMatch(req.pattern, req.match === 'glob'))
        .filter((row) => !req.type || row.type === req.type).map((row) => ({ key: row.key, type: row.type, ttlMs: ttl(row) }));
      return structuredClone({ keys, cursor: end < rows.length ? String(end) : null, truncated: false });
    },
    redisRead: async (req) => {
      await delay(req);
      const row = getDb(req).get(redisHex(req.key));
      if (!row) return { key: req.key.slice(), type: 'none', ttlMs: -2, entries: [], length: null, cursor: null, truncated: false };
      const offset = req.cursor ? Number(req.cursor) : 0;
      const first = row.entries[0];
      const isString = first?.type === 'string';
      const length = isString ? first.value.length : row.entries.length;
      const end = offset + (isString ? REDIS_STRING_CHUNK_BYTES : REDIS_PAGE_ITEMS);
      return structuredClone({ key: row.key, type: row.type, ttlMs: ttl(row), length,
        entries: isString ? [{ type: 'string' as const, offset, value: first.value.slice(offset, end) }] : row.entries.slice(offset, end),
        cursor: end < length ? String(end) : null, truncated: false });
    },
    redisRunCommand: async (req) => {
      await delay(req);
      const [command, key = '', first, second] = req.args;
      const rows = getDb(req);
      const row = rows.get(redisHex(argBytes(key)));
      const entry = row?.entries[0];
      let value: RedisCommandValue = null;
      let cursor: string | undefined;
      const width = (start: RedisArg | undefined, end: RedisArg | undefined, limit: number) => {
        const left = Number(start);
        const right = Number(end);
        if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right) || left < 0 || right < left || right - left >= limit) throw new Error('请提供有界读取范围');
        return [left, right + 1] as const;
      };
      switch (command) {
        case 'PING': if (req.args.length !== 1) throw new Error('PING 不接受参数'); value = 'PONG'; break;
        case 'TYPE': value = row?.type ?? 'none'; break;
        case 'EXISTS': value = row ? 1 : 0; break;
        case 'PTTL': value = row ? ttl(row) : -2; break;
        case 'STRLEN': value = entry?.type === 'string' ? entry.value.length : 0; break;
        case 'HLEN': case 'LLEN': case 'SCARD': case 'ZCARD': case 'XLEN': value = row?.entries.length ?? 0; break;
        case 'GETRANGE': value = (entry?.type === 'string' ? entry.value : new Uint8Array()).slice(...width(first, second, REDIS_STRING_CHUNK_BYTES)); break;
        case 'LRANGE': case 'ZRANGE': value = (row?.entries ?? []).slice(...width(first, second, REDIS_PAGE_ITEMS)).flatMap((item): RedisCommandValue[] =>
          item.type === 'list' ? [item.value] : item.type === 'zset' ? [item.member, ...(req.args[4] === 'WITHSCORES' ? [item.score] : [])] : []); break;
        case 'SISMEMBER': case 'ZSCORE': {
          if (first === undefined) throw new Error('请提供键和成员');
          const item = row?.entries.find(item => (item.type === 'set' || item.type === 'zset') && same(item.member, argBytes(first)));
          value = command === 'SISMEMBER' ? Number(!!item) : item?.type === 'zset' ? item.score : null;
          break;
        }
        case 'SCAN': case 'HSCAN': case 'SSCAN': case 'ZSCAN': {
          const scanKeys = command === 'SCAN';
          const offset = Number(scanKeys ? key : first);
          if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('请输入有效的游标');
          const optionArgs = req.args.slice(scanKeys ? 2 : 3);
          const opt = (name: string) => optionArgs[optionArgs.indexOf(name) + 1];
          const count = optionArgs.includes('COUNT') ? Number(opt('COUNT')) : REDIS_PAGE_ITEMS;
          if (!Number.isSafeInteger(count) || count < 1 || count > REDIS_PAGE_ITEMS) throw new Error('COUNT 超出限制');
          const end = offset + count;
          const values = scanKeys ? [...rows.values()] : row?.entries ?? [];
          const match = optionArgs.includes('MATCH') ? pageMatch(argBytes(opt('MATCH')), true) : () => true;
          value = values.slice(offset, end).flatMap((item): RedisCommandValue[] => 'key' in item
            ? match(item) && (!optionArgs.includes('TYPE') || item.type === opt('TYPE')) ? [item.key] : []
            : item.type === 'hash' ? [item.field, ...(optionArgs.includes('NOVALUES') ? [] : [item.value])]
              : item.type === 'set' ? [item.member] : item.type === 'zset' ? [item.member, item.score] : []);
          cursor = end < values.length ? String(end) : undefined;
          break;
        }
        case 'XRANGE': {
          const count = Number(req.args[5]);
          if (req.args[4] !== 'COUNT' || !Number.isSafeInteger(count) || count < 1 || count > REDIS_PAGE_ITEMS) throw new Error('请提供有界读取范围');
          value = (row?.entries ?? []).filter(item => item.type === 'stream' &&
            (first === '-' || item.id >= String(first)) && (second === '+' || item.id <= String(second))).slice(0, count).map(item =>
              item.type === 'stream' ? [item.id, item.fields.flatMap(({ field, value }) => [field, value])] : []);
          break;
        }
        default: throw new Error('命令超出 Redis 只读面板允许范围');
      }
      return structuredClone({ value, cursor, truncated: false });
    },
    redisPrepareMutation: async (req) => {
      await delay(req);
      const config = getConnection(req.connId);
      if (config.readOnly) throw new Error('该连接为只读');
      const key = redisHex(req.key);
      const before = getDb(req).get(key);
      if (!before) throw new Error('键已不存在');
      const planId = crypto.randomUUID();
      const data = { planId, preview: makePlan(req.db, before, req.edit).preview,
        environment: { name: config.name, group: config.group, colorTag: config.colorTag, production: isProduction(config) } };
      plans.set(planId, { req, key, before, edit: req.edit, data });
      return structuredClone(data);
    },
    redisConfirmMutation: async (req) => {
      const plan = plans.get(req.planId);
      if (!plan || plan.req.connId !== req.connId || plan.req.db !== req.db) throw new Error('预演已失效，请重新预演');
      plans.delete(req.planId);
      if (getConnection(req.connId).readOnly) throw new Error('该连接为只读');
      if (plan.data.environment.production && !req.acknowledgeProduction || plan.data.preview.removesKey && !req.acknowledgeKeyRemoval) throw new Error('请完成额外确认');
      const rows = getDb(req);
      if (rows.get(plan.key) !== plan.before) return { status: 'conflict', message: '键在预演后发生变化' };
      const { next, reply, preview } = makePlan(req.db, plan.before, plan.edit);
      if (preview.removesKey) rows.delete(plan.key);
      else rows.set(plan.key, next);
      return { status: 'applied', reply };
    },
    redisDiscardMutation: async (req) => plans.get(req.planId)?.req.connId === req.connId && plans.delete(req.planId),
    redisCancel: async ({ connId, operationId }) => {
      const key = `${connId}:${operationId}`;
      const current = pending.get(key);
      if (!current) return false;
      clearTimeout(current.token);
      pending.delete(key);
      current.reject(new Error('已停止读取'));
      return true;
    },
  };
  return {
    backend, clearPlans,
    connect: (id: string) => {
      const db = getConnection(id).redisDb ?? 0;
      getDb({ connId: id, db });
      return { state: 'connected' as const, elapsedMs: 1, serverVersion: DEMO_REDIS_VERSION, redisDb: db,
        redisCatalog: { count: DEMO_REDIS_DB_COUNT } };
    },
    forget: (id: string) => {
      clearPlans(id);
      for (const key of databases.keys()) if (key.startsWith(`${JSON.stringify([id]).slice(0, -1)},`)) databases.delete(key);
    },
  };
}
