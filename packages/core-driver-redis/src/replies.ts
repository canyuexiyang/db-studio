import { isRedisDbCount, type RedisCatalog } from '@dbstudio/core-connection';
import { RedisDriverError } from './errors';
import { isCursor, isStreamId } from './command-guard';
import {
  REDIS_PAGE_BYTES,
  type RedisCommandValue, type RedisKeyType, type RedisStreamField,
} from './protocol';

export function badReply(): never {
  throw new RedisDriverError('REDIS_INVALID_REPLY', 'Redis 返回的数据格式无法识别，请重新读取');
}

export function binary(value: unknown): Uint8Array {
  return value instanceof Uint8Array ? value : badReply();
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : badReply();
}

export function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString();
  return badReply();
}

export function redisCatalogReply(value: unknown): RedisCatalog {
  const invalid = { reason: 'invalid' } as const;
  if (!Array.isArray(value) || value.length !== 2) return invalid;
  const [key, raw] = value;
  if ((typeof key !== 'string' && !(key instanceof Uint8Array)) ||
      key.length !== 'databases'.length || text(key) !== 'databases') return invalid;
  if (typeof raw !== 'string' && !(raw instanceof Uint8Array)) return invalid;
  // 先限制字节数，避免把异常大回复再复制为字符串。
  if (raw.length > 20) return { reason: 'oversized' };
  const digits = text(raw);
  if (!/^[1-9]\d*$/.test(digits)) return invalid;
  const count = Number(digits);
  return isRedisDbCount(count) ? { count } : { reason: 'oversized' };
}

export function integer(value: unknown): number | string {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d{1,19}$/.test(value)) {
    const number = Number(value);
    return Number.isSafeInteger(number) ? number : value;
  }
  return badReply();
}

export function size(value: unknown): number {
  const number = integer(value);
  return typeof number === 'number' && number >= 0 ? number : badReply();
}

export function keyType(value: unknown): RedisKeyType {
  switch (text(value)) {
    case 'none': return 'none';
    case 'string': return 'string';
    case 'hash': return 'hash';
    case 'list': return 'list';
    case 'set': return 'set';
    case 'zset': return 'zset';
    case 'stream': return 'stream';
    default: return 'other';
  }
}

export function scanReply(value: unknown): { cursor: string; values: unknown[] } {
  const [cursorValue, values, ...extra] = array(value);
  const cursor = text(cursorValue);
  if (extra.length || !isCursor(cursor)) return badReply();
  return { cursor, values: array(values) };
}

export function streamEntry(value: unknown): { id: string; fields: RedisStreamField[] } {
  const [rawId, rawFields, ...extra] = array(value);
  const id = text(rawId);
  const values = array(rawFields);
  if (extra.length || !isStreamId(id) || values.length % 2 !== 0) return badReply();
  const fields: RedisStreamField[] = [];
  for (let i = 0; i < values.length; i += 2) {
    fields.push({ field: Uint8Array.from(binary(values[i])), value: Uint8Array.from(binary(values[i + 1])) });
  }
  return { id, fields };
}

export function boundedPage(values: unknown[], width: number, fixedBytes = 0): { values: unknown[]; truncated: boolean } {
  if (values.length % width !== 0) return badReply();
  let bytesLeft = REDIS_PAGE_BYTES - fixedBytes;
  let end = 0;
  for (; end < values.length; end += width) {
    for (let column = 0; column < width && bytesLeft >= 0; column++) {
      bytesLeft = remainingBytes(values[end + column], bytesLeft);
    }
    if (bytesLeft < 0) break;
  }
  return { values: values.slice(0, end), truncated: end < values.length };
}

function remainingBytes(value: unknown, bytesLeft: number): number {
  if (value instanceof Uint8Array) return bytesLeft - value.byteLength - 16;
  if (typeof value === 'string') return bytesLeft - Buffer.byteLength(value) - 16;
  if (!Array.isArray(value)) return bytesLeft - 16;
  bytesLeft -= 16;
  for (const item of value) {
    if (bytesLeft < 0) break;
    bytesLeft = remainingBytes(item, bytesLeft);
  }
  return bytesLeft;
}

export function commandValue(value: unknown): RedisCommandValue {
  if (value instanceof Uint8Array) return Uint8Array.from(value);
  if (Array.isArray(value)) return value.map(commandValue);
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  return badReply();
}
