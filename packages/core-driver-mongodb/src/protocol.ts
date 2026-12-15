import type { ColumnarPayload } from '@dbstudio/core-ipc-codec';

export const MONGO_PAGE_DOCUMENTS = 100;
export const MONGO_RETAINED_ROWS = 2_000;

/** 列式载荷中每个已存在格的 BSON 标记，下标与 types 中的值一一对应。 */
export const MONGO_BSON_TYPES = [
  'null', 'string', 'bool', 'int', 'long', 'double', 'decimal', 'date', 'objectId',
  'binData', 'object', 'array', 'timestamp', 'regex', 'javascript', 'javascriptWithScope',
  'symbol', 'minKey', 'maxKey', 'undefined', 'dbPointer', 'unknown',
] as const;

export type MongoBsonType = typeof MONGO_BSON_TYPES[number];
export type MongoRole = 'standalone' | 'primary' | 'secondary' | 'unknown';
export type MongoCollectionKind = 'collection' | 'view' | 'other';

export interface MongoCollectionRef {
  database: string;
  collection: string;
  kind: MongoCollectionKind;
}

export interface MongoIndex {
  name: string;
  key: { path: string; direction: string }[];
  unique: boolean;
}

export interface MongoQueryOptions {
  filter?: string;
  projection?: string;
  sort?: string;
  pipeline?: string;
  paths?: string[];
}

export interface MongoField {
  path: string;
  count: number;
  types: MongoBsonType[];
}

export interface MongoRow {
  token: string | null;
}

export interface MongoPage {
  payload: ColumnarPayload;
  /** 每列一个按行排列的 BSON 类型码数组。 */
  types: Uint8Array[];
  /** 每列一个位图，位值 1 表示该格缺失。 */
  missing: Uint8Array[];
  /** 首批已加载样本的推断。 */
  fields: MongoField[];
  sampleSize: number;
  rows: MongoRow[];
  cursor: string | null;
  truncated: boolean;
  editable: boolean;
}

export interface MongoDocumentLeaf {
  path: string[];
  type: MongoBsonType;
  value: string;
}

export interface MongoDocumentDetail {
  canonical: string;
  token: string | null;
  /** 活目录已核对的源集合 UUID，仅供工作区比较集合身份。 */
  collectionIdentity?: string;
  editable: boolean;
  leaves: MongoDocumentLeaf[];
}

export interface MongoEdit {
  path: string[];
  /** 与读到的叶子同 BSON 类型的 Extended JSON。 */
  value: string;
}

export interface MongoMutationPreview {
  database: string;
  collection: string;
  operation: 'updateOne';
  filter: string;
  update: string;
  options: string;
  changes: { path: string[]; type: MongoBsonType; before: string; after: string }[];
}

export type MongoMutationResult =
  | { status: 'applied'; acknowledged: true; matchedCount: 1; modifiedCount: 0 | 1; document?: MongoDocumentDetail; refreshError?: string }
  | { status: 'conflict'; acknowledged: true; matchedCount: 0; modifiedCount: 0; message: string }
  | { status: 'unknown'; message: string };
