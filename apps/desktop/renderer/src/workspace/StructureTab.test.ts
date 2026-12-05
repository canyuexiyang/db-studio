import { expect, it } from 'vitest';
import { readStructure } from './StructureTab';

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
