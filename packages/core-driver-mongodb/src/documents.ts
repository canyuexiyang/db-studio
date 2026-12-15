import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import type { BSON, Document } from 'mongodb';
import { MongoDriverError } from './errors';
import {
  MONGO_BSON_TYPES, type MongoBsonType, type MongoDocumentDetail, type MongoField, type MongoPage, type MongoRow,
} from './protocol';
import { validPath, validSegment } from './query';

type BsonApi = typeof BSON;

export interface BsonNode {
  type: MongoBsonType;
  code: number;
  bytes: Buffer;
}

const BSON_TYPES = [
  'unknown', 'double', 'string', 'object', 'array', 'binData', 'undefined', 'objectId', 'bool', 'date',
  'null', 'regex', 'dbPointer', 'javascript', 'symbol', 'javascriptWithScope', 'int', 'timestamp', 'long', 'decimal',
] as const satisfies readonly MongoBsonType[];
const MAX_FIELDS = 128;
const MAX_LEAVES = 256;
const MAX_DETAIL_BSON_BYTES = 4 * 1024 * 1024;
const MAX_LEAF_BYTES = 64 * 1024;
const BINARY_COLLATION = { locale: 'simple' };
const SCALARS = new Set<MongoBsonType>([
  'bool', 'string', 'int', 'long', 'double', 'decimal', 'date', 'objectId', 'binData',
]);

export { BINARY_COLLATION };

export function rawDocument(bytes: Uint8Array<ArrayBufferLike>): BsonNode {
  return { type: 'object', code: 3, bytes: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) };
}

export function bsonEntries(bson: BsonApi, document: BsonNode): { key: string; node: BsonNode }[] {
  return Array.from(bson.onDemand.parseToElements(document.bytes), ([code, nameOffset, nameLength, offset, length]) => ({
    key: document.bytes.toString('utf8', nameOffset, nameOffset + nameLength),
    node: {
      code,
      type: code === 255 ? 'minKey' : code === 127 ? 'maxKey' : BSON_TYPES[code] ?? 'unknown',
      bytes: document.bytes.subarray(offset, offset + length),
    },
  }));
}

export function bsonField(bson: BsonApi, parent: BsonNode, key: string): BsonNode | undefined {
  if (parent.type !== 'object' && parent.type !== 'array') return undefined;
  let result: BsonNode | undefined;
  for (const entry of bsonEntries(bson, parent)) {
    if (entry.key !== key) continue;
    if (result) return undefined; // BSON 可能含重复字段，不能把其中任一值当成唯一身份。
    result = entry.node;
  }
  return result;
}

/** 用固定外层字段调用 BSON 解码器，保留数值类型且避免预留字段重解释外层对象。 */
export function nativeValue(bson: BsonApi, node: BsonNode): unknown {
  const wrapper = Buffer.alloc(node.bytes.length + 8);
  wrapper.writeInt32LE(wrapper.length);
  wrapper[4] = node.code;
  wrapper[5] = 118; // "v\0"
  node.bytes.copy(wrapper, 7);
  return bson.deserialize(wrapper, { promoteValues: false, promoteLongs: false, bsonRegExp: true }).v;
}

export function exactLiteral(bson: BsonApi, node: BsonNode, remaining = { nodes: 64 }): unknown {
  if (--remaining.nodes < 0) throw unsupportedPath();
  if (node.type === 'object' || node.type === 'array') {
    const document: Document = {};
    const array: unknown[] = [];
    for (const { key, node: child } of bsonEntries(bson, node)) {
      if (node.type === 'array') {
        if (key !== String(array.length)) throw unsupportedPath();
        array.push(exactLiteral(bson, child, remaining));
      } else {
        if (!writableField(key) || Object.hasOwn(document, key)) throw unsupportedPath();
        document[key] = exactLiteral(bson, child, remaining);
      }
    }
    return node.type === 'object' ? document : array;
  }
  if (node.type === 'null' || node.type === 'timestamp' || node.type === 'minKey' || node.type === 'maxKey' ||
      (SCALARS.has(node.type) && (node.type !== 'date' || Number.isFinite(+(nativeValue(bson, node) as Date))))) {
    return nativeValue(bson, node);
  }
  throw unsupportedPath();
}

export function writableField(key: string): boolean {
  return validSegment(key) && key !== '_bsontype' && !/^\d+$/.test(key);
}

export function unsupportedPath(): MongoDriverError {
  return new MongoDriverError('MONGO_UNSAFE_PATH', 'MongoDB 字段路径不明确，或无法有界地核对其原始 BSON 类型和值');
}

export function compactBson(bson: BsonApi, node: BsonNode): string {
  return canonical(bson, node, undefined, 0);
}

function canonical(bson: BsonApi, node: BsonNode, indent: string | undefined, depth: number): string {
  if (node.type === 'date') return `{"$date":{"$numberLong":"${node.bytes.readBigInt64LE()}"}}`;
  if (node.type === 'undefined') return '{"$undefined":true}';
  if (node.type === 'dbPointer') {
    const size = node.bytes.readInt32LE();
    const namespace = JSON.stringify(node.bytes.toString('utf8', 4, 3 + size));
    return `{"$dbPointer":{"$ref":${namespace},"$id":{"$oid":"${node.bytes.toString('hex', 4 + size)}"}}}`;
  }
  if (node.type === 'javascriptWithScope') {
    const size = node.bytes.readInt32LE(4);
    const code = JSON.stringify(node.bytes.toString('utf8', 8, 7 + size));
    const scope = canonical(bson, rawDocument(node.bytes.subarray(8 + size)), indent, depth + 1);
    return `{"$code":${code},"$scope":${scope}}`;
  }
  if (node.type === 'object' || node.type === 'array') {
    const array = node.type === 'array';
    const open = array ? '[' : '{';
    const close = array ? ']' : '}';
    const entries = bsonEntries(bson, node);
    if (!entries.length) return open + close;
    const parts = entries.map(({ key, node: child }) => {
      const value = canonical(bson, child, indent, depth + 1);
      return array ? value : JSON.stringify(key) + (indent ? ': ' : ':') + value;
    });
    if (!indent) return open + parts.join(',') + close;
    const prefix = '\n' + indent.repeat(depth + 1);
    return open + prefix + parts.join(',' + prefix) + '\n' + indent.repeat(depth) + close;
  }
  return bson.EJSON.stringify(nativeValue(bson, node), { relaxed: false });
}

export function bsonKind(value: unknown): MongoBsonType {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'string') return 'string';
  if (value instanceof Date) return 'date';
  if (value && typeof value === 'object') {
    switch ((value as { _bsontype?: string })._bsontype) {
      case 'Int32': return 'int';
      case 'Long': return 'long';
      case 'Double': return 'double';
      case 'Decimal128': return 'decimal';
      case 'ObjectId': return 'objectId';
      case 'Binary': return 'binData';
    }
  }
  return 'unknown';
}

export function canEditLeaf(bson: BsonApi, node: BsonNode): boolean {
  return SCALARS.has(node.type) && node.bytes.length <= MAX_LEAF_BYTES &&
    (node.type !== 'date' || Number.isFinite(+(nativeValue(bson, node) as Date)));
}

export function viewDocument(bson: BsonApi, document: BsonNode, token: string | null): MongoDocumentDetail {
  if (document.bytes.length > MAX_DETAIL_BSON_BYTES) {
    throw new MongoDriverError('MONGO_DETAIL_BUDGET', 'MongoDB 文档超过详情显示限制');
  }
  // 大小已由原始 BSON 限制。紧凑形式避免深树重复缩进放大内存。
  const text = canonical(bson, document, document.bytes.length <= 64 * 1024 ? '  ' : undefined, 0);
  const leaves: MongoDocumentDetail['leaves'] = [];
  if (token !== null) {
    const visit = (parent: BsonNode, path: string[]) => {
      if (path.length >= 16) return;
      const entries = bsonEntries(bson, parent);
      const counts = new Map<string, number>();
      for (const { key } of entries) counts.set(key, (counts.get(key) ?? 0) + 1);
      for (const { key, node } of entries) {
        if (leaves.length >= MAX_LEAVES) return;
        if (counts.get(key) !== 1 || (path.length === 0 && key === '_id') ||
            (parent.type === 'object' && !writableField(key)) || !validPath([...path, key].join('.'))) continue;
        const nextPath = [...path, key];
        if (canEditLeaf(bson, node)) {
          leaves.push({ path: nextPath, type: node.type, value: compactBson(bson, node) });
        } else if (node.type === 'object' || node.type === 'array') {
          if (node.type === 'array') {
            if (node.bytes.length > MAX_LEAF_BYTES) continue;
            try {
              exactLiteral(bson, node);
            } catch (error) {
              if (error instanceof MongoDriverError) continue;
              throw error;
            }
          }
          visit(node, nextPath);
        }
      }
    };
    visit(document, []);
  }
  const editable = leaves.length > 0;
  return { canonical: text, token: editable ? token : null, editable, leaves };
}

export function inferFields(bson: BsonApi, documents: BsonNode[]): MongoField[] {
  const fields = new Map<string, MongoField>();
  for (const document of documents) {
    const seen = new Set<string>();
    const visit = (parent: BsonNode, prefix: string, depth: number) => {
      for (const { key, node } of bsonEntries(bson, parent).slice(0, MAX_FIELDS)) {
        const path = prefix + key;
        if (!validSegment(key) || !validPath(path)) continue;
        let field = fields.get(path);
        if (!field) {
          if (fields.size >= MAX_FIELDS) continue;
          field = { path, count: 0, types: [] };
          fields.set(path, field);
        }
        if (!seen.has(path)) {
          seen.add(path);
          field.count++;
        }
        if (!field.types.includes(node.type)) field.types.push(node.type);
        if (depth < 3 && (node.type === 'object' || node.type === 'array')) visit(node, path + '.', depth + 1);
      }
    };
    visit(document, '', 0);
  }
  return [...fields.values()];
}

export function encodePage(
  bson: BsonApi,
  documents: BsonNode[],
  paths: string[],
  rows: MongoRow[],
): Pick<MongoPage, 'payload' | 'types' | 'missing' | 'rows'> {
  const parts = paths.map(path => path.split('.'));
  const types = paths.map(() => new Uint8Array(documents.length));
  const missing = paths.map(() => new Uint8Array(Math.ceil(documents.length / 8)));
  const values = documents.map((document, row) => parts.map((path, column) => {
    let node: BsonNode | undefined = document;
    for (const key of path) {
      node = node && bsonField(bson, node, key);
      if (!node) break;
    }
    if (!node) {
      missing[column][row >> 3] |= 1 << (row & 7);
      return null;
    }
    types[column][row] = MONGO_BSON_TYPES.indexOf(node.type);
    return displayValue(bson, node);
  }));
  return { payload: encodeColumnar(values, paths), types, missing, rows };
}

function displayValue(bson: BsonApi, node: BsonNode): string | boolean | number | null {
  if (node.type === 'null') return null;
  if (node.type === 'object' || node.type === 'array') {
    const size = bsonEntries(bson, node).length;
    return node.type === 'array' ? `[${size} 项]` : `{${size} 字段}`;
  }
  if (node.type === 'binData') {
    const binary = nativeValue(bson, node) as InstanceType<BsonApi['Binary']>;
    return `0x${binary.sub_type.toString(16).padStart(2, '0')} · ${binary.length()} 字节`;
  }
  if (node.type === 'date') {
    const rawTime = node.bytes.readBigInt64LE();
    const date = new Date(Number(rawTime));
    return Number.isFinite(+date) ? date.toISOString() : `Date(${rawTime})`;
  }
  if (node.type === 'bool') return Boolean(node.bytes[0]);
  if (node.type === 'int') return node.bytes.readInt32LE();
  if (node.type === 'double') {
    const number = node.bytes.readDoubleLE();
    return Number.isFinite(number) && !Object.is(number, -0) ? number : Object.is(number, -0) ? '-0' : String(number);
  }
  if (node.type === 'string') {
    const prefix = node.bytes.toString('utf8', 4, Math.min(node.bytes.length - 1, 4 + 1024));
    return node.bytes.length <= 1029 ? prefix : prefix + '…';
  }
  if (node.type === 'long' || node.type === 'decimal' || node.type === 'objectId') return String(nativeValue(bson, node));
  if (node.type === 'undefined') return 'undefined';
  if (node.type === 'regex' || node.type === 'timestamp' || node.type === 'minKey' || node.type === 'maxKey') {
    return compactBson(bson, node).slice(0, 1024);
  }
  return node.type;
}
