import { describe, expect, it } from 'vitest';
import { addMongoCondition, editableLeafIndex, mongoDraftEdits, mongoRowScrollTop, rebaseMongoEdits, exactReadbackFilter, sameMongoCollection } from './mongoWorkspace';

const leaves = [
  { path: ['nested', 'a/b'], type: 'long' as const, value: '{"$numberLong":"9007199254740993"}' },
  { path: ['nested', '~'], type: 'string' as const, value: '"old"' },
];

describe('MongoDB 工作区文档定位与类型', () => {
  it('方向键滚动为粘性表头留出空间，保留已可见、首行和向上移动的位置', () => {
    expect(mongoRowScrollTop(512, 32, 0, 520, 32.5)).toBe(57);
    expect(mongoRowScrollTop(512, 32, 57, 520, 32.5)).toBe(57);
    expect(mongoRowScrollTop(32, 32, 57, 520, 32.5)).toBe(32);
    expect(mongoRowScrollTop(0, 32, 32, 520, 32.5)).toBe(0);
    expect(mongoRowScrollTop(3168, 32, 3072, 112, 32.5)).toBe(3121);
  });
  it('组合条件时不会把长整数字面量解码成 JS Number，也不会把同形 ObjectId 字符串自动转型', () => {
    const filter = '{"large":9007199254740993}';
    expect(addMongoCondition(filter, '_id', '$eq', 'objectId', '64b000000000000000000042', '$and'))
      .toBe('{"$and":[{"large":9007199254740993},{"_id":{"$eq":{"$oid":"64b000000000000000000042"}}}]}');
    expect(addMongoCondition('', '_id', '$eq', 'string', '64b000000000000000000042', '$and'))
      .toBe('{"_id":{"$eq":"64b000000000000000000042"}}');
  });

  it('把用户输入的操作符字段挡在构造器之外，保留显式的空字符串和存在性', () => {
    expect(() => addMongoCondition('', '$where', '$eq', 'string', 'x', '$and')).toThrow('字段路径');
    expect(addMongoCondition('', 'name', '$eq', 'string', '', '$and')).toBe('{"name":{"$eq":""}}');
    expect(addMongoCondition('', 'name', '$exists', 'bool', 'false', '$and')).toBe('{"name":{"$exists":false}}');
  });

  it('仅从服务端的原始叶子路径构建补丁，JSON Pointer 转义和包装层不改变目标', () => {
    expect([...editableLeafIndex(leaves).keys()]).toEqual(['/nested/a~1b', '/nested/~0']);
    expect(mongoDraftEdits(leaves, new Map([
      ['/nested/a~1b', '{"$numberLong":"9007199254740994"}'],
      ['/nested/~0', leaves[1].value],
      ['/nested/a~1b/$numberLong', '"9007199254740995"'],
    ]))).toEqual([{ path: ['nested', 'a/b'], value: '{"$numberLong":"9007199254740994"}' }]);
  });

  it('回读后仅允许对仍是同类型的叶子重新预演，已持久化的值不再写一次', async () => {
    const draft = new Map([['/nested/a~1b', '{"$numberLong":"9007199254740994"}'], ['/nested/~0', '"new"']]);
    const fresh = [{ ...leaves[0], value: draft.get('/nested/a~1b')! }, { ...leaves[1], type: 'long' as const }];
    const canonical = '{"nested":{"a/b":{"$numberLong":"9007199254740993"},"~":"old"}}';
    const before = { canonical, leaves };
    expect(await rebaseMongoEdits(before, { canonical, leaves: fresh }, draft)).toEqual({ edits: new Map(), removed: ['/nested/~0'], arraysChanged: [] });
    expect(await rebaseMongoEdits(before, before, draft)).toEqual({ edits: draft, removed: [], arraysChanged: [] });
  });
});


it('数组重排时保留原草稿并拒绝迁移到同下标的新元素', async () => {
  const path = ['items', '0', 'qty'];
  const pointer = '/items/0/qty';
  const original = { canonical: '{"items":[{"id":"a","qty":1},{"id":"b","qty":1}],"note":"old"}',
    leaves: [{ path, type: 'int' as const, value: '{"$numberInt":"1"}' }] };
  const draft = new Map([[pointer, '{"$numberInt":"2"}']]);
  const changed = { ...original, canonical: '{"items":[{"id":"b","qty":1},{"id":"a","qty":1}],"note":"old"}' };
  expect(await rebaseMongoEdits(original, changed, draft)).toEqual({ edits: new Map(), removed: [], arraysChanged: [pointer] });
  expect(await rebaseMongoEdits(original, { ...original, canonical: original.canonical.replace('old', 'new') }, draft))
    .toEqual({ edits: draft, removed: [], arraysChanged: [] });
  const applied = { ...changed, leaves: [{ ...original.leaves[0], value: draft.get(pointer)! }] };
  expect(await rebaseMongoEdits(original, applied, draft)).toEqual({ edits: new Map(), removed: [], arraysChanged: [] });
});

it('只从已知的标量 BSON 身份恢复读请求，拒绝会混淆的扩展 JSON 嵌入对象', () => {
  const sameSpelling = '{"$oid":"64b000000000000000000042"}';
  expect(exactReadbackFilter(sameSpelling, 'objectId')).toBe('{"_id":{"$eq":'+sameSpelling+'}}');
  expect(exactReadbackFilter(sameSpelling, 'object')).toBeNull();
  expect(exactReadbackFilter('"$where"', 'string')).toBe('{"_id":{"$eq":"$where"}}');
  expect(exactReadbackFilter('{"$timestamp":{"t":1,"i":1}}', 'timestamp')).toBeNull();
});


it('只有原集合和回读集合的 UUID 一致才允许继续处理草稿', () => {
  expect(sameMongoCollection(undefined, undefined)).toBe(false);
  expect(sameMongoCollection('11111111111111111111111111111111', '22222222222222222222222222222222')).toBe(false);
  expect(sameMongoCollection('11111111111111111111111111111111', '11111111111111111111111111111111')).toBe(true);
});
