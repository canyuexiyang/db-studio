import { expect, it } from 'vitest';
import { readStructure, searchStructureFields } from './StructureTab';
import { DEMO_TABLE_META } from '../demoData';

it('同一连接按顺序读结构，索引失败也要独立尝试外键', async () => {
  let busy = false;
  const [info, fks] = await readStructure({
    async schemaGetTableInfo() {
      busy = true;
      await Promise.resolve();
      busy = false;
      throw new Error('索引不可用');
    },
    async schemaGetForeignKeys() {
      if (busy) throw new Error('BUSY');
      return [];
    },
  }, 'c', 'db', 'orders');
  expect(info.status).toBe('rejected');
  expect(fks).toEqual({ status: 'fulfilled', value: [] });
});

it('结构字段按名称、类型或注释过滤，忽略大小写和首尾空白，保留字段顺序', () => {
  const columns = DEMO_TABLE_META.columns;
  expect(searchStructureFields(columns, '  ID ').map((col) => col.name)).toEqual(['id', 'user_id', 'status']);
  expect(searchStructureFields(columns, 'BIGINT').map((col) => col.name)).toEqual(['id', 'user_id']);
  expect(searchStructureFields(columns, '含微秒').map((col) => col.name)).toEqual(['created_at']);
  expect(searchStructureFields(columns, '没有匹配')).toEqual([]);
  expect(searchStructureFields(columns, '  ')).toBe(columns);
});
