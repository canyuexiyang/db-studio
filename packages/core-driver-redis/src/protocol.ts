export const REDIS_PAGE_ITEMS = 100;
export const REDIS_PAGE_BYTES = 4 * 1024 * 1024;
export const REDIS_STRING_CHUNK_BYTES = 64 * 1024;
export const REDIS_EDIT_BYTES = 1024 * 1024;

export const REDIS_VALUE_TYPES = ['string', 'hash', 'list', 'set', 'zset', 'stream'] as const;
export type RedisValueType = typeof REDIS_VALUE_TYPES[number];
export type RedisKeyType = RedisValueType | 'none' | 'other';
export type RedisArg = string | Uint8Array;

export interface RedisScanOptions {
  pattern?: Uint8Array;
  match?: 'prefix' | 'glob';
  type?: RedisValueType;
  count?: number;
}

export interface RedisKeyRef {
  key: Uint8Array;
  type: RedisKeyType;
  /** -1 为永久，-2 为已不存在。 */
  ttlMs: number | string;
}

export interface RedisScanPage {
  keys: RedisKeyRef[];
  cursor: string;
  truncated: boolean;
}

export interface RedisReadOptions {
  offset?: number;
  cursor?: string;
}

export interface RedisStreamField {
  field: Uint8Array;
  value: Uint8Array;
}

export type RedisValueEntry =
  | { type: 'string'; offset: number; value: Uint8Array }
  | { type: 'hash'; field: Uint8Array; value: Uint8Array }
  | { type: 'list'; index: number; value: Uint8Array }
  | { type: 'set'; member: Uint8Array }
  | { type: 'zset'; member: Uint8Array; score: string }
  | { type: 'stream'; id: string; fields: RedisStreamField[] };

export interface RedisKeyDetail extends RedisKeyRef {
  length: number | null;
  entries: RedisValueEntry[];
  nextOffset: number | null;
  nextCursor: string | null;
  truncated: boolean;
}

export type RedisCommandValue = Uint8Array | string | number | null | RedisCommandValue[];

export interface RedisCommandResult {
  value: RedisCommandValue;
  /** 仅游标命令返回，UI 使用主进程绑定的续取句柄。 */
  cursor?: string;
  truncated: boolean;
}

export type RedisEdit =
  | { kind: 'set-string'; before: Uint8Array; value: Uint8Array }
  | { kind: 'set-hash-field'; field: Uint8Array; value: Uint8Array }
  | { kind: 'set-list-item'; index: number; value: Uint8Array }
  | { kind: 'add-set-member' | 'remove-set-member'; member: Uint8Array }
  | { kind: 'set-zset-score'; member: Uint8Array; score: string }
  | { kind: 'append-stream'; fields: RedisStreamField[] }
  | { kind: 'expire'; ttlMs: number }
  | { kind: 'persist' };

export type RedisMutationValue = Uint8Array | string | number | boolean | null | RedisStreamField[];

export interface RedisMutationPreview {
  db: number;
  key: Uint8Array;
  type: RedisValueType;
  command: string;
  args: RedisArg[];
  before: RedisMutationValue;
  after: RedisMutationValue;
  /** -1 为永久；其他值为服务端绝对过期时刻。 */
  expiresAtMs: number | string;
  removesKey: boolean;
}

export type RedisMutationResult =
  | { status: 'applied'; reply: RedisCommandValue; refreshError?: string }
  | { status: 'conflict' | 'unknown'; message: string };
