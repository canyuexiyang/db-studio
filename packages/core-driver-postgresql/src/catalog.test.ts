import { expect, it } from 'vitest';
import { readPgCatalog } from './catalog.js';

it('检查序列权限前先在同一表达式排除 TOAST 和其他关系类型', async () => {
  const catalog = await readPgCatalog(async sql => {
    if (sql.includes('SELECT nspname FROM pg_namespace')) return { rows: [['public']] };
    if (sql.includes('has_sequence_privilege')) {
      // WHERE 的独立谓词可被重排。真实 PG 曾先在 pg_toast 上调用此权限函数并返回 42809。
      expect(sql).toMatch(/CASE WHEN c\.relkind = 'S' THEN has_sequence_privilege\(c\.oid, 'USAGE,SELECT,UPDATE'\) ELSE false END/);
      return { rows: [[1337, 'public', 'orders_id_seq', 'sequence', null, null, null]] };
    }
    return { rows: [] };
  }, 'orders');
  expect(catalog.schemas[0]?.objects).toEqual([
    expect.objectContaining({ kind: 'sequence', name: 'orders_id_seq' }),
  ]);
});
