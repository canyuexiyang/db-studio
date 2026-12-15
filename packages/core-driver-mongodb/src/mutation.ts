import type { BSON, Document } from 'mongodb';
import {
  BINARY_COLLATION, bsonEntries, bsonField, bsonKind, canEditLeaf, compactBson, exactLiteral,
  nativeValue, unsupportedPath, writableField, type BsonNode,
} from './documents';
import { badInput } from './errors';
import type { MongoCollectionRef, MongoEdit, MongoMutationPreview } from './protocol';
import { isRecord, parseJson, typedScalar, validPath } from './query';

type BsonApi = typeof BSON;
const MAX_EDITS = 32;
const MAX_EDIT_BYTES = 64 * 1024;
const MAX_ARRAY_BYTES = 64 * 1024;

export interface SourceDocument {
  id: unknown;
  checks: Document[];
}

export interface MongoMutation {
  filter: Document;
  update: { $set: Document };
  options: { upsert: false; collation: typeof BINARY_COLLATION; writeConcern: { w: 'majority' }; maxTimeMS: number };
  preview: MongoMutationPreview;
}

export function documentIdentity(bson: BsonApi, document: BsonNode): SourceDocument | null {
  const id = bsonField(bson, document, '_id');
  if (!id || id.type === 'array' || id.bytes.length > 16 * 1024) return null;
  try {
    const literal = exactLiteral(bson, id);
    return { id: literal, checks: exactChecks(bson, field('$$ROOT', '_id', 'object'), id, literal) };
  } catch (error) {
    if (error instanceof Error && error.name === 'MongoDriverError') return null;
    throw error;
  }
}

export function identityFilter(identity: SourceDocument): Document {
  return { _id: { $eq: identity.id }, $expr: { $and: identity.checks } };
}

export function documentMutation(
  bson: BsonApi,
  ref: MongoCollectionRef,
  identity: SourceDocument,
  document: BsonNode,
  edits: MongoEdit[],
  maxTimeMS: number,
): MongoMutation {
  if (!Array.isArray(edits) || edits.length < 1 || edits.length > MAX_EDITS) badInput('修改字段数量无效');
  const checks = [...identity.checks];
  const set: Document = {};
  const paths = new Set<string>();
  const arrays = new Set<string>();
  const changes: MongoMutationPreview['changes'] = [];
  for (const edit of edits) {
    if (!isRecord(edit) || Object.keys(edit).length !== 2 || !Array.isArray(edit.path) ||
        edit.path.length === 0 || !edit.path.every(key => typeof key === 'string' && !key.includes('.')) ||
        edit.path[0] === '_id' || !validPath(edit.path.join('.'))) {
      badInput('修改字段路径无效');
    }
    const path = edit.path.join('.');
    if (paths.has(path) || [...paths].some(previous => path.startsWith(previous + '.') || previous.startsWith(path + '.'))) {
      badInput('修改字段路径重复或相互重叠');
    }
    paths.add(path);
    let node = document;
    let expression: string | Document = '$$ROOT';
    for (const [index, key] of edit.path.entries()) {
      if (node.type !== 'object' && node.type !== 'array') throw unsupportedPath();
      if (node.type === 'object' && !writableField(key)) throw unsupportedPath();
      if (node.type === 'array') {
        if (!/^(0|[1-9]\d*)$/.test(key) || node.bytes.length > MAX_ARRAY_BYTES) throw unsupportedPath();
        const parentPath = edit.path.slice(0, index).join('.');
        if (!arrays.has(parentPath)) {
          arrays.add(parentPath);
          checks.push(...exactChecks(bson, expression, node, exactLiteral(bson, node)));
        }
      }
      const child = bsonField(bson, node, key);
      if (!child) throw unsupportedPath();
      expression = field(expression, key, node.type);
      node = child;
      if (index < edit.path.length - 1) checks.push(sameType(expression, node));
    }
    if (!canEditLeaf(bson, node)) throw unsupportedPath();
    const after = typedScalar(bson, parseJson(edit.value, MAX_EDIT_BYTES));
    const before = nativeValue(bson, node);
    if (bsonKind(after) !== node.type ||
        (node.type === 'binData' && (before as { sub_type: number }).sub_type !== (after as { sub_type: number }).sub_type)) {
      badInput('新值必须保留原 BSON 类型和二进制子类型');
    }
    set[path] = after;
    checks.push(...exactChecks(bson, expression, node, before));
    changes.push({
      path: [...edit.path], type: node.type, before: compactBson(bson, node),
      after: bson.EJSON.stringify(after, { relaxed: false }),
    });
  }
  const filter = { _id: { $eq: identity.id }, $expr: { $and: checks } };
  const update = { $set: set };
  const options = { upsert: false, collation: BINARY_COLLATION, writeConcern: { w: 'majority' }, maxTimeMS } as const;
  if (bson.calculateObjectSize({ filter, update }) > 1024 * 1024) badInput('修改及并发条件超过大小限制');
  return {
    filter, update, options,
    preview: {
      database: ref.database, collection: ref.collection, operation: 'updateOne',
      filter: bson.EJSON.stringify(filter, null, 2, { relaxed: false }),
      update: bson.EJSON.stringify(update, null, 2, { relaxed: false }),
      options: bson.EJSON.stringify(options, null, 2, { relaxed: false }),
      changes,
    },
  };
}

function field(parent: string | Document, key: string, type: 'object' | 'array'): Document {
  const lookup = type === 'array'
    ? { $arrayElemAt: ['$$parent', Number(key)] }
    : {
        $cond: [
          // 普通字段路径会穿过数组，且 BSON 允许历史数据带重名字段。
          { $eq: [{ $size: { $filter: {
            input: { $objectToArray: '$$parent' }, cond: { $eq: ['$$this.k', { $literal: key }] },
          } } }, 1] },
          { $getField: { field: { $literal: key }, input: '$$parent' } },
          '$$REMOVE',
        ],
      };
  return {
    $let: {
      vars: { parent },
      in: { $cond: [{ $eq: [{ $type: '$$parent' }, type] }, lookup, '$$REMOVE'] },
    },
  };
}

function sameType(expression: string | Document, node: BsonNode): Document {
  return { $eq: [{ $type: expression }, node.type] };
}

function exactChecks(bson: BsonApi, expression: string | Document, node: BsonNode, value: unknown): Document[] {
  const checks = [sameType(expression, node), { $eq: [expression, { $literal: value }] }];
  const visitTypes = (parent: BsonNode, parentExpression: string | Document) => {
    if (parent.type !== 'object' && parent.type !== 'array') return;
    for (const { key, node: child } of bsonEntries(bson, parent)) {
      const childExpression = field(parentExpression, key, parent.type);
      checks.push(sameType(childExpression, child));
      scalarRepresentation(childExpression, child);
      visitTypes(child, childExpression);
    }
  };
  const scalarRepresentation = (candidate: string | Document, leaf: BsonNode) => {
    // MongoDB 数值比较会合并精度不同的等值 Decimal128，也会合并 Double 的正负零。
    if (leaf.type === 'decimal' || (leaf.type === 'double' && leaf.bytes.readDoubleLE() === 0)) {
      const native = nativeValue(bson, leaf);
      const text = leaf.type === 'double' && Object.is(leaf.bytes.readDoubleLE(), -0) ? '-0' : String(native);
      checks.push({
        $eq: [{ $convert: { input: candidate, to: 'string', onError: null, onNull: null } }, { $literal: text }],
      });
    }
  };
  scalarRepresentation(expression, node);
  visitTypes(node, expression);
  return checks;
}
