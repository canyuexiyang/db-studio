import { describe, expect, it } from 'vitest';
import { BSON } from 'mongodb';
import { ColumnarReader } from '@dbstudio/core-ipc-codec';
import { encodePage, inferFields, rawDocument, viewDocument } from './documents';
import { documentIdentity, documentMutation } from './mutation';

const document = (value: Record<string, unknown>) => rawDocument(BSON.serialize(value));
const collection = { database: 'demo', collection: 'docs', kind: 'collection' } as const;

describe('MongoDB BSON', () => {
  it('推断与列式读取共享路径含义，不把带点字面键混为嵌套字段', () => {
    const raw = document({ 'ambiguous.name': 'literal', nested: { child: 'real' }, 'nested.child': 2 });
    expect(inferFields(BSON, [raw])).toEqual([
      { path: 'nested', count: 1, types: ['object'] },
      { path: 'nested.child', count: 1, types: ['string'] },
    ]);
    const page = encodePage(BSON, [raw], ['ambiguous.name', 'nested.child'], [{ token: null }]);
    expect([...page.missing[0]]).toEqual([1]);
    expect([...page.missing[1]]).toEqual([0]);
    expect(new ColumnarReader(page.payload).decodeCell(0, 1)).toEqual('real');
    expect(viewDocument(BSON, raw, null).canonical).toContain('"ambiguous.name": "literal"');
  });

  it('按 BSON 区分混合类型、空值、缺失及预留名称', () => {
    const docs = [
      document({ value: BSON.Long.fromString('9223372036854775807') }),
      document({ value: null, other: { $oid: 'literal' } }),
      document({ value: new BSON.Binary(Buffer.alloc(0), 128) }),
      document({}),
    ];
    const page = encodePage(BSON, docs, ['value'], docs.map(() => ({ token: null })));
    expect(new ColumnarReader(page.payload).decodeCell(0, 0)).toBe('9223372036854775807');
    expect(new ColumnarReader(page.payload).decodeCell(1, 0)).toBeNull();
    expect(new ColumnarReader(page.payload).decodeCell(2, 0)).toBe('0x80 · 0 字节');
    expect([...page.missing[0]]).toEqual([8]);
    expect(new Set(page.types[0].slice(0, 3)).size).toBe(3);
    expect(JSON.parse(viewDocument(BSON, docs[1], null).canonical)).toEqual({ value: null, other: { $oid: 'literal' } });
  });

  it('数组可编辑叶子的过滤器含完整原数组与逐节点类型，保留美元开头的字面量', () => {
    const raw = document({ _id: new BSON.ObjectId('64b000000000000000000042'), array: [{ qty: new BSON.Int32(1) }, 'x'], note: '$old' });
    const identity = documentIdentity(BSON, raw)!;
    const plan = documentMutation(BSON, collection, identity, raw, [
      { path: ['array', '0', 'qty'], value: '{"$numberInt":"5"}' },
      { path: ['note'], value: '"$new"' },
    ], 5000);
    expect(Object.keys(plan.update.$set)).toEqual(['array.0.qty', 'note']);
    expect(plan.options.upsert).toBe(false);
    expect(plan.preview.filter).toContain('"$arrayElemAt"');
    expect(plan.preview.filter).toContain('"objectId"');
    expect(plan.preview.filter).toContain('"array"');
    expect(plan.preview.filter).toContain('"int"');
    expect(plan.preview.filter).toContain('"$literal": "$old"');
    expect(plan.update.$set.note).toBe('$new');
    expect(() => documentMutation(BSON, collection, identity, raw, [
      { path: ['array', '0', 'qty'], value: '{"$numberLong":"5"}' },
    ], 5000)).toThrow(/原 BSON 类型/);
  });
});
