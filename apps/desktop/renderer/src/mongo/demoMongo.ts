import { MONGO_BSON_TYPES, type MongoBsonType, type MongoCollectionRef, type MongoPage } from '@dbstudio/core-driver-mongodb/protocol';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import type { MongoBackend } from '../backend';

export const DEMO_MONGO_VERSION = '8.0.0-demo';
const DOCUMENTS = [
  { _id: { $oid: '64b000000000000000000042' }, name: '订单', total: { $numberLong: '9007199254740993' }, city: '' },
  { _id: '64b000000000000000000042', name: '无金额文档', city: null },
];

export function mongoDemo(hasConnection: (id: string) => boolean): MongoBackend {
  function verify(connId: string, target?: MongoCollectionRef) {
    if (!hasConnection(connId)) throw new Error('MongoDB 演示连接不可用');
    if (target && (target.database !== 'studio' || !['orders', 'orders_view', 'empty'].includes(target.collection))) {
      throw new Error('集合不存在');
    }
  }
  return {
    mongoListDatabases: async ({ connId }) => { verify(connId); return ['studio']; },
    mongoListCollections: async ({ connId, database }) => {
      verify(connId);
      return database === 'studio' ? ['orders', 'orders_view', 'empty'].map((collection) => ({ database, collection,
        kind: collection === 'orders_view' ? 'view' : 'collection' })) : [];
    },
    mongoListIndexes: async ({ connId, target }) => { verify(connId, target); return target.kind === 'collection'
      ? [{ name: '_id_', key: [{ path: '_id', direction: '1' }], unique: true }] : []; },
    mongoQuery: async ({ connId, target, options }): Promise<MongoPage> => {
      verify(connId, target);
      if ([options.filter, options.projection, options.sort, options.pipeline].some((part) => part?.trim() && part.trim() !== '{}')) {
        throw new Error('此演示只浏览示例文档。连接 MongoDB 可执行筛选、投影、排序和聚合。');
      }
      const documents = target.collection === 'empty' ? [] : DOCUMENTS;
      const paths = [...new Set(['_id', ...(options.paths ?? [])])];
      const lookup = (doc: typeof DOCUMENTS[number], path: string): unknown => Object.hasOwn(doc, path) ? doc[path as keyof typeof doc] : undefined;
      const typeOf = (value: unknown): MongoBsonType => value == null ? 'null' : typeof value === 'string' ? 'string' : '$oid' in (value as object) ? 'objectId' : 'long';
      return {
        payload: encodeColumnar(documents.map((doc) => paths.map((path) => {
          const value = lookup(doc, path);
          return typeof value === 'object' && value !== null ? JSON.stringify(value) : value;
        })), paths),
        types: paths.map((path) => Uint8Array.from(documents, (doc) => MONGO_BSON_TYPES.indexOf(typeOf(lookup(doc, path))))),
        missing: paths.map((path) => Uint8Array.of(documents.reduce((bits, doc, index) => bits | (Object.hasOwn(doc, path) ? 0 : 1 << index), 0))),
        fields: [...new Set(documents.flatMap(Object.keys))].map((path) => ({ path,
          count: documents.filter((doc) => Object.hasOwn(doc, path)).length,
          types: [...new Set(documents.flatMap((doc) => Object.hasOwn(doc, path) ? [typeOf(lookup(doc, path))] : []))],
        })),
        sampleSize: documents.length, rows: documents.map((_, index) => ({ token: String(index) })),
        cursor: null, truncated: false, editable: false,
      };
    },
    mongoNextPage: async () => { throw new Error('演示游标已结束'); },
    mongoCloseCursor: async () => false,
    mongoReadDocument: async ({ connId, target, rowToken }) => {
      verify(connId, target);
      const document = DOCUMENTS[Number(rowToken)];
      if (target.collection === 'empty' || !document) throw new Error('文档不存在');
      return { canonical: JSON.stringify(document, null, 2), token: null, editable: false, leaves: [] };
    },
    mongoPrepareMutation: async () => { throw new Error('MongoDB 演示文档只读'); },
    mongoConfirmMutation: async () => { throw new Error('MongoDB 演示文档只读'); },
    mongoDiscardMutation: async () => false,
    mongoCancel: async () => false,
    mongoReleaseWorkspace: async () => true,
  };
}
