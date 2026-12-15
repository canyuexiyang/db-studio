import { isStreamId } from './command-guard';
import { RedisDriverError, redisError } from './errors';
import { array, badReply, binary, commandValue, integer, keyType, size, streamEntry, text } from './replies';
import {
  REDIS_EDIT_BYTES, REDIS_PAGE_ITEMS,
  type RedisArg, type RedisEdit, type RedisMutationPreview, type RedisMutationResult,
  type RedisMutationValue, type RedisValueType,
} from './protocol';

type Send = (args: readonly RedisArg[]) => Promise<unknown>;

export interface RedisMutation {
  preview: RedisMutationPreview;
  edit: RedisEdit;
  condition: number | null;
}

const TYPE_BY_EDIT: Partial<Record<RedisEdit['kind'], RedisValueType>> = {
  'set-string': 'string',
  'set-hash-field': 'hash',
  'set-list-item': 'list',
  'add-set-member': 'set',
  'remove-set-member': 'set',
  'set-zset-score': 'zset',
  'append-stream': 'stream',
};

export async function prepareMutation(send: Send, db: number, key: Uint8Array, input: RedisEdit): Promise<RedisMutation> {
  const edit = validateEdit(input);
  const mutation = await readMutation(send, db, Uint8Array.from(key), edit);
  if (edit.kind === 'set-string' && !sameValue(mutation.preview.before, edit.before)) {
    return changed('Redis 字符串原值已变化，请回读当前值并基于回读结果重新编辑');
  }
  return mutation;
}

async function readMutation(send: Send, db: number, key: Uint8Array, edit: RedisEdit): Promise<RedisMutation> {
  const type = keyType(await send(['TYPE', key]));
  const required = TYPE_BY_EDIT[edit.kind];
  if (type === 'none' || type === 'other' || (required !== undefined && required !== type)) {
    return changed('Redis 键已不存在或类型已变化，请重新读取');
  }
  const expiresAtMs = integer(await send(['PEXPIRETIME', key]));
  if (expiresAtMs === -2) return changed('Redis 键已过期，请重新读取');

  let command: string;
  let args: RedisArg[];
  let before: RedisMutationValue;
  let after: RedisMutationValue;
  let condition: number | null = null;
  let removesKey = false;
  switch (edit.kind) {
    case 'set-string':
      before = await readString(send, key);
      after = edit.value;
      command = 'SET';
      args = [key, edit.value, 'XX', 'KEEPTTL'];
      break;
    case 'set-hash-field': {
      before = await readHashField(send, key, edit.field);
      after = edit.value;
      command = 'HSET';
      args = [key, edit.field, edit.value];
      break;
    }
    case 'set-list-item': {
      condition = size(await send(['LLEN', key]));
      if (edit.index >= condition) return changed('Redis List 下标已不存在，请重新读取');
      const range = array(await send(['LRANGE', key, String(edit.index), String(edit.index)]));
      if (range.length !== 1) return changed('Redis List 元素已变化，请重新读取');
      before = editBytes(binary(range[0]));
      after = edit.value;
      command = 'LSET';
      args = [key, String(edit.index), edit.value];
      break;
    }
    case 'add-set-member':
    case 'remove-set-member': {
      const removing = edit.kind === 'remove-set-member';
      before = integer(await send(['SISMEMBER', key, edit.member])) === 1;
      if (removing !== before) return changed(removing ? 'Redis Set 成员已不存在' : 'Redis Set 成员已存在');
      if (removing) {
        condition = size(await send(['SCARD', key]));
        if (condition === 0) return changed('Redis Set 已不存在');
        removesKey = condition === 1;
      }
      command = removing ? 'SREM' : 'SADD';
      args = [key, edit.member];
      after = !removing;
      break;
    }
    case 'set-zset-score': {
      const score = await send(['ZSCORE', key, edit.member]);
      if (score === null) return changed('Redis ZSet 成员已不存在');
      before = text(score);
      after = edit.score;
      command = 'ZADD';
      args = [key, 'XX', 'CH', edit.score, edit.member];
      break;
    }
    case 'append-stream':
      condition = size(await send(['XLEN', key]));
      before = condition;
      after = edit.fields;
      command = 'XADD';
      args = [key, 'NOMKSTREAM', '*', ...edit.fields.flatMap(({ field, value }) => [field, value])];
      break;
    case 'expire':
      before = expiresAtMs;
      after = edit.ttlMs;
      command = 'PEXPIRE';
      args = [key, String(edit.ttlMs)];
      break;
    case 'persist':
      if (expiresAtMs === -1) return changed('Redis 键已是永久键');
      before = expiresAtMs;
      after = -1;
      command = 'PERSIST';
      args = [key];
      break;
  }
  return { edit, condition, preview: { db, key, type, expiresAtMs, command, args, before, after, removesKey } };
}

export async function applyMutation(
  send: Send,
  mutation: RedisMutation,
  connected: () => boolean,
  disconnect: () => void,
  beforeWrite?: () => void,
): Promise<RedisMutationResult> {
  const { preview } = mutation;
  let state: 'watch' | 'multi' | null = null;
  let reply: unknown;
  try {
    if (text(await send(['WATCH', preview.key])) !== 'OK') return badReply();
    state = 'watch';
    try {
      const current = await readMutation(send, preview.db, preview.key, mutation.edit);
      if (current.preview.type !== preview.type || current.preview.expiresAtMs !== preview.expiresAtMs ||
          current.condition !== mutation.condition || !sameValue(current.preview.before, preview.before)) {
        return conflict();
      }
    } catch (error) {
      if (error instanceof RedisDriverError &&
          (error.code === 'REDIS_MUTATION_CHANGED' || error.code === 'WRONGTYPE' ||
           error.code === 'REDIS_EDIT_LIMIT' || error.code === 'REDIS_HASH_TTL')) {
        return conflict();
      }
      throw error;
    }

    beforeWrite?.();
    if (text(await send(['MULTI'])) !== 'OK') return badReply();
    state = 'multi';
    beforeWrite?.();
    if (text(await send([preview.command, ...preview.args])) !== 'QUEUED') return badReply();
    beforeWrite?.();

    try {
      reply = await send(['EXEC']);
    } catch (error) {
      const failure = redisError(error, connected());
      if (!failure.reusable) {
        disconnect();
        return { status: 'unknown', message: 'Redis 提交结果未知，请先回读，避免重复写入' };
      }
      throw failure;
    }
    // Any complete EXEC reply ends the WATCH and MULTI state.
    state = null;
    if (reply === null) return conflict();

    const results = array(reply);
    if (results.length !== 1) {
      disconnect();
      return { status: 'unknown', message: 'Redis 提交回执不完整，请先回读，避免重复写入' };
    }
    [reply] = results;
    if (reply instanceof Error) throw redisError(reply, connected());
    if (!validWriteReply(mutation, reply)) {
      if (reply === null) return conflict();
      return { status: 'unknown', message: 'Redis 提交回执与预演不符，请先回读，避免重复写入' };
    }
  } finally {
    if (state && connected()) {
      try {
        if (text(await send([state === 'watch' ? 'UNWATCH' : 'DISCARD'])) !== 'OK') disconnect();
      } catch {
        disconnect();
      }
    }
  }

  const result: RedisMutationResult = {
    status: 'applied',
    reply: preview.command === 'XADD' ? text(reply) : preview.command === 'SET' || preview.command === 'LSET'
      ? commandValue(reply) : integer(reply),
  };
  try {
    if (!await verifyWrite(send, mutation, reply)) result.refreshError = '已提交，回读结果已变化，请刷新键详情';
  } catch (error) {
    result.refreshError = `已提交，刷新失败。 ${redisError(error, connected()).message}`;
  }
  return result;
}

function validateEdit(edit: RedisEdit): RedisEdit {
  if (typeof edit !== 'object' || !edit) return invalid();
  switch (edit.kind) {
    case 'set-string':
      return { kind: edit.kind, before: editBytes(edit.before), value: editBytes(edit.value) };
    case 'set-list-item':
      if (!Number.isSafeInteger(edit.index) || edit.index < 0) return invalid();
      return { ...edit, value: editBytes(edit.value) };
    case 'set-hash-field':
      return { kind: edit.kind, field: editBytes(edit.field), value: editBytes(edit.value) };
    case 'add-set-member':
    case 'remove-set-member':
      return { kind: edit.kind, member: editBytes(edit.member) };
    case 'set-zset-score':
      if (!validScore(edit.score)) return invalid();
      return { kind: edit.kind, member: editBytes(edit.member), score: edit.score };
    case 'append-stream': {
      if (!Array.isArray(edit.fields) || edit.fields.length < 1 || edit.fields.length > REDIS_PAGE_ITEMS) return invalid();
      let bytes = 0;
      const fields = edit.fields.map(entry => {
        if (typeof entry !== 'object' || !entry) return invalid();
        const field = editBytes(entry.field);
        const value = editBytes(entry.value);
        bytes += field.byteLength + value.byteLength;
        if (bytes > REDIS_EDIT_BYTES) return tooLarge();
        return { field, value };
      });
      return { kind: edit.kind, fields };
    }
    case 'expire':
      if (!Number.isSafeInteger(edit.ttlMs) || edit.ttlMs <= 0) return invalid();
      return { kind: edit.kind, ttlMs: edit.ttlMs };
    case 'persist':
      return { kind: edit.kind };
    default:
      return invalid();
  }
}

async function readString(send: Send, key: Uint8Array): Promise<Uint8Array> {
  const length = size(await send(['STRLEN', key]));
  if (length > REDIS_EDIT_BYTES) return tooLarge();
  // 单条命令得到同一版本的全部字节，多读一个字节检测 STRLEN 之后的增长。
  const value = binary(await send(['GETRANGE', key, '0', String(REDIS_EDIT_BYTES)]));
  if (value.byteLength > REDIS_EDIT_BYTES) return tooLarge();
  if (value.byteLength !== length) return changed('Redis String 长度已变化，请重新读取');
  return Uint8Array.from(value);
}

async function readHashField(send: Send, key: Uint8Array, field: Uint8Array): Promise<Uint8Array | null> {
  let ttl: number | string;
  try {
    const reply = await send(['HPTTL', key, 'FIELDS', '1', field]);
    if (reply === null) return changed('Redis Hash 已不存在，请重新读取');
    const result = array(reply);
    if (result.length !== 1) return changed('无法核实 Redis Hash 字段过期时间，请重新读取');
    ttl = integer(result[0]);
  } catch (error) {
    if (error instanceof RedisDriverError && (error.code === 'ERR' || error.code === 'NOPERM')) {
      throw new RedisDriverError('REDIS_HASH_TTL_UNKNOWN', '无法核实 Redis Hash 字段过期时间，当前字段只读');
    }
    throw error;
  }
  if (ttl !== -1 && ttl !== -2) {
    throw new RedisDriverError('REDIS_HASH_TTL', '设置了字段过期时间的 Redis Hash 字段只读');
  }
  if (size(await send(['HSTRLEN', key, field])) > REDIS_EDIT_BYTES) return tooLarge();
  const value = await send(['HGET', key, field]);
  if ((ttl === -2) !== (value === null)) return changed('Redis Hash 字段已变化，请重新读取');
  return value === null ? null : editBytes(binary(value));
}

function validWriteReply({ edit, preview }: RedisMutation, reply: unknown): boolean {
  switch (edit.kind) {
    case 'set-string':
    case 'set-list-item':
      return reply === 'OK';
    case 'set-hash-field':
      return integer(reply) === (preview.before === null ? 1 : 0);
    case 'set-zset-score':
      return integer(reply) === (sameScore(String(preview.before), edit.score) ? 0 : 1);
    case 'append-stream':
      return reply !== null && isStreamId(text(reply));
    case 'add-set-member':
    case 'remove-set-member':
    case 'expire':
    case 'persist':
      return integer(reply) === 1;
  }
}

async function verifyWrite(send: Send, { edit, preview }: RedisMutation, reply: unknown): Promise<boolean> {
  const { key, removesKey } = preview;
  const expires = integer(await send(['PEXPIRETIME', key]));
  if (edit.kind === 'expire') return expires !== -1;
  if (edit.kind === 'persist') return expires === -1;
  if (removesKey) return expires === -2;
  if (expires !== preview.expiresAtMs) return false;

  switch (edit.kind) {
    case 'set-string':
      return sameValue(await readString(send, key), edit.value);
    case 'set-hash-field':
      return sameValue(await readHashField(send, key, edit.field), edit.value);
    case 'set-list-item': {
      const range = array(await send(['LRANGE', key, String(edit.index), String(edit.index)]));
      return range.length === 1 && sameValue(binary(range[0]), edit.value);
    }
    case 'add-set-member':
    case 'remove-set-member':
      return integer(await send(['SISMEMBER', key, edit.member])) === (edit.kind === 'add-set-member' ? 1 : 0);
    case 'set-zset-score': {
      const score = await send(['ZSCORE', key, edit.member]);
      return score !== null && sameScore(text(score), edit.score);
    }
    case 'append-stream': {
      const id = text(reply);
      const entries = array(await send(['XRANGE', key, id, id, 'COUNT', '1']));
      if (entries.length !== 1) return false;
      const entry = streamEntry(entries[0]);
      return entry.id === id && entry.fields.length === edit.fields.length &&
        entry.fields.every(({ field, value }, index) =>
          sameValue(field, edit.fields[index].field) && sameValue(value, edit.fields[index].value));
    }
  }
}

function validScore(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 &&
    (/^[+-]?inf$/i.test(value) || (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) &&
     Number.isFinite(Number(value))));
}

function sameScore(left: string, right: string): boolean {
  const number = (value: string) => /^[+-]?inf$/i.test(value)
    ? (value.startsWith('-') ? -Infinity : Infinity)
    : Number(value);
  return number(left) === number(right);
}

function sameValue(left: RedisMutationValue, right: RedisMutationValue): boolean {
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return left.length === right.length && left.every((byte, index) => byte === right[index]);
  }
  return left === right;
}

function editBytes(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) return invalid();
  if (value.byteLength > REDIS_EDIT_BYTES) return tooLarge();
  return Uint8Array.from(value);
}

function invalid(): never {
  throw new RedisDriverError('REDIS_INVALID_EDIT', 'Redis 编辑参数无效');
}

function tooLarge(): never {
  throw new RedisDriverError('REDIS_EDIT_LIMIT', 'Redis 单值超过 1 MiB 完整编辑上限');
}

function changed(message: string): never {
  throw new RedisDriverError('REDIS_MUTATION_CHANGED', message);
}

function conflict(): RedisMutationResult {
  return { status: 'conflict', message: 'Redis 原值已变化或键已过期，请重新读取和预演' };
}
