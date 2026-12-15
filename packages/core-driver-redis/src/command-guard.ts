import { RedisDriverError } from './errors';
import {
  REDIS_EDIT_BYTES, REDIS_PAGE_BYTES, REDIS_PAGE_ITEMS, REDIS_STRING_CHUNK_BYTES, REDIS_VALUE_TYPES,
  type RedisArg,
} from './protocol';

const KEY_COMMANDS = new Set(['TYPE', 'EXISTS', 'PTTL', 'STRLEN', 'HLEN', 'LLEN', 'SCARD', 'ZCARD', 'XLEN']);
const MEMBER_COMMANDS = new Set(['SISMEMBER', 'ZSCORE']);
const RANGE_COMMANDS = new Set(['GETRANGE', 'LRANGE', 'ZRANGE']);
const SCAN_COMMANDS = new Set(['SCAN', 'HSCAN', 'SSCAN', 'ZSCAN']);
const MAX_UINT64 = 18_446_744_073_709_551_615n;

interface GuardedCommand {
  args: RedisArg[];
  cursor: boolean;
  entryWidth: number;
}

function invalid(): never {
  throw new RedisDriverError('REDIS_INVALID_COMMAND', 'Redis 命令或参数超出只读面板允许范围');
}

export function isCursor(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,20}$/.test(value) && BigInt(value) <= MAX_UINT64;
}

export function isStreamId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 41) return false;
  const [time, sequence, ...rest] = value.split('-');
  return rest.length === 0 && isCursor(time) && isCursor(sequence);
}

export function prefixPattern(prefix: Uint8Array): Uint8Array {
  const pattern = new Uint8Array(prefix.byteLength * 2 + 1);
  let end = 0;
  for (const byte of prefix) {
    if (byte === 42 || byte === 63 || byte === 91 || byte === 93 || byte === 92) pattern[end++] = 92;
    pattern[end++] = byte;
  }
  pattern[end++] = 42;
  return pattern.subarray(0, end);
}

function unsigned(arg: RedisArg | undefined): bigint {
  if (typeof arg !== 'string' || !/^\d{1,19}$/.test(arg)) return invalid();
  const value = BigInt(arg);
  if (value > 9_223_372_036_854_775_807n) return invalid();
  return value;
}

function count(arg: RedisArg | undefined): string {
  const value = unsigned(arg);
  if (value < 1 || value > REDIS_PAGE_ITEMS) return invalid();
  return String(value);
}

function isStreamBoundary(arg: RedisArg | undefined): arg is string {
  return typeof arg === 'string' &&
    (arg === '-' || arg === '+' || (arg.startsWith('(') ? isStreamId(arg.slice(1)) : isStreamId(arg)));
}

export function guardRedisCommand(input: readonly unknown[]): GuardedCommand {
  if (!Array.isArray(input) || input.length < 1 || input.length > 10 || input.some(arg =>
    typeof arg === 'string' ? Buffer.byteLength(arg) > REDIS_EDIT_BYTES :
      !(arg instanceof Uint8Array) || arg.byteLength > REDIS_EDIT_BYTES
  )) return invalid();
  const [, ...rest] = input as RedisArg[];
  const command = typeof input[0] === 'string' && /^[A-Za-z]+$/.test(input[0]) ? input[0].toUpperCase() : '';
  const bytes = rest.reduce((total, arg) => total + (typeof arg === 'string' ? Buffer.byteLength(arg) : arg.byteLength), 0);
  if (bytes > REDIS_PAGE_BYTES) return invalid();

  if ((command === 'PING' && rest.length === 0) ||
      (KEY_COMMANDS.has(command) && rest.length === 1) ||
      (MEMBER_COMMANDS.has(command) && rest.length === 2)) {
    return { args: [command, ...rest], cursor: false, entryWidth: 1 };
  }
  if (SCAN_COMMANDS.has(command)) return guardScan(command, rest);
  if (RANGE_COMMANDS.has(command)) {
    const withScores = command === 'ZRANGE' && rest.length === 4 &&
      typeof rest[3] === 'string' && rest[3].toUpperCase() === 'WITHSCORES';
    if (rest.length !== 3 && !withScores) return invalid();
    const start = unsigned(rest[1]);
    const end = unsigned(rest[2]);
    const limit = command === 'GETRANGE' ? REDIS_STRING_CHUNK_BYTES : REDIS_PAGE_ITEMS;
    if (end < start || end - start >= limit) return invalid();
    const [key] = rest;
    return {
      args: [command, key, String(start), String(end), ...(withScores ? ['WITHSCORES'] : [])],
      cursor: false,
      entryWidth: withScores ? 2 : 1,
    };
  }
  if (command === 'XRANGE') {
    const [key, start, end, option, size] = rest;
    if (rest.length !== 5 || !isStreamBoundary(start) || !isStreamBoundary(end) ||
        typeof option !== 'string' || option.toUpperCase() !== 'COUNT') return invalid();
    return { args: [command, key, start, end, 'COUNT', count(size)], cursor: false, entryWidth: 1 };
  }
  return invalid();
}

function guardScan(command: string, args: RedisArg[]): GuardedCommand {
  const cursorIndex = command === 'SCAN' ? 0 : 1;
  const cursor = args[cursorIndex];
  if (!isCursor(cursor)) return invalid();
  const result: RedisArg[] = [command, ...args.slice(0, cursorIndex), cursor];
  const seen = new Set<string>();
  let entryWidth = command === 'HSCAN' || command === 'ZSCAN' ? 2 : 1;
  for (let i = cursorIndex + 1; i < args.length;) {
    const option = args[i++];
    if (typeof option !== 'string') return invalid();
    const name = option.toUpperCase();
    if (seen.has(name)) return invalid();
    seen.add(name);
    if (name === 'NOVALUES' && command === 'HSCAN') {
      result.push(name);
      entryWidth = 1;
      continue;
    }
    if (i >= args.length) return invalid();
    const value = args[i++];
    if (name === 'COUNT') result.push(name, count(value));
    else if (name === 'MATCH') result.push(name, value);
    else if (name === 'TYPE' && command === 'SCAN' && typeof value === 'string' &&
      REDIS_VALUE_TYPES.some(type => type === value.toLowerCase())) result.push(name, value.toLowerCase());
    else return invalid();
  }
  if (!seen.has('COUNT')) result.push('COUNT', String(REDIS_PAGE_ITEMS));
  return { args: result, cursor: true, entryWidth };
}
