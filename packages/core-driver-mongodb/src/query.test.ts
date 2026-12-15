import { describe, expect, it } from 'vitest';
import type { BSON } from 'mongodb';
import { validateQuery } from './query';

// 拒绝分支不需要 BSON 转换，传入空实现可检验命令在接触驱动前被挡住。
const bson = {} as typeof BSON;

describe('MongoDB 查询边界', () => {
  it.each([
    { pipeline: '[{"$project":{"value":{"$function":{}}}}]' },
    { pipeline: '[{"$facet":{"hidden":[{"$merge":"result"}]}}]' },
    { pipeline: '[{"$group":{"_id":null,"count":{"$accumulator":{}}}}]' },
    { pipeline: '[{"$group":{"_id":"$$ROOT","count":{"$sum":1}}}]' },
    { filter: '{"$and":[{"value":{"$where":"hello"}}]}' },
    { filter: '{"value":{"$in":[{"$code":"hello"}]}}' },
    { filter: '{"value.__proto__":null}' },
    { filter: '{"value":9007199254740993}' },
    { filter: '{"value":{"$numberLong":"9223372036854775808"}}' },
    { filter: '{"value":{"$binary":{"base64":"aa=","subType":"00"}}}' },
    { sort: '{"value":2}' },
    { projection: '{"value":1,"other":0}' },
    { pipeline: '[{"$limit":1001}]' },
    { filter: '{}', pipeline: '[]' },
  ])('拒绝 %j', options => {
    expect(() => validateQuery(bson, options)).toThrow(/MongoDB/);
  });

  it('稳定的 find 排序保留原始优先级并追加 _id', () => {
    expect(validateQuery(bson, { sort: '{"name":-1,"score":1}' })).toMatchObject({
      mode: 'find', filter: {}, sort: { name: -1, score: 1, _id: 1 }, paths: ['_id'],
    });
    const query = validateQuery(bson, { sort: '{"name":-1,"score":1}' });
    expect(query.mode === 'find' && Object.keys(query.sort)).toEqual(['name', 'score', '_id']);
  });

  it('只接收明确的聚合阶段与字段路径', () => {
    const pipeline = '[{"$group":{"_id":"$region","count":{"$sum":1},"total":{"$sum":"$cost"}}},{"$limit":10}]';
    expect(validateQuery(bson, { pipeline })).toMatchObject({ mode: 'aggregate', pipeline: JSON.parse(pipeline) });
  });
});
