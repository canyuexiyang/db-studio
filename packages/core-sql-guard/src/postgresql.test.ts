import { describe, expect, it } from 'vitest';
import { checkDdlStatement, checkMutationStatement, checkPgEditorMutation, checkReadOnly, extractSingleTable } from './index';

describe('PostgreSQL 守卫', () => {
  it.each([
    'SELECT * INTO t2 FROM t1',
    "SELECT nextval('s')",
    'SELECT 1; SELECT my_func()',
    'WITH q AS (SELECT nextval(\'s\')) SELECT * FROM q',
    'SELECT (SELECT setval(\'s\', 1))',
    'SELECT 1 UNION ALL SELECT bad_function()',
    'SELECT * FROM t FOR UPDATE',
    'SELECT * FROM t FOR NO KEY UPDATE',
    'SELECT * FROM t FOR KEY SHARE',
    'WITH q AS (DELETE FROM public.t RETURNING id) SELECT * FROM q',
    'SELECT myschema.lower(\'something\')',
    'SELECT "LOWER"(\'something\')',
    'SELECT /*! ignored */ 1',
    'SELECT \u0000',
    'SET NAMES utf8mb4',
    'COPY t FROM STDIN',
    'EXPLAIN ANALYZE SELECT 1',
  ])('拒绝 %s', (sql) => expect(checkReadOnly(sql, 'postgresql').allowed).toBe(false));

  it.each([
    'SELECT * FROM "Sales"."Orders"',
    'SELECT 1; SELECT 2',
    'SELECT $$a;b$$ AS s',
    'SELECT E\'a\\\'b;c\' AS s, \'--\' plain_text',
    'SELECT * FROM "Sales.Schema"."Ord""ers"',
    'SELECT /* 外层 /* 内层 */ 注释 */ 1',
    'WITH x AS (SELECT 1 AS a) SELECT a FROM x UNION ALL SELECT 2',
    'SELECT (SELECT pg_catalog.abs(-2)), count(*) FROM s.t',
    'SHOW server_version',
  ])('接受 %s', (sql) => expect(checkReadOnly(sql, 'postgresql').allowed).toBe(true));

  it('从表名中读取独立 schema 和大小写', () => {
    expect(extractSingleTable('SELECT * FROM "sales.Schema"."Orders"', 'postgresql')).toEqual({
      database: null, schema: 'sales.Schema', table: 'Orders',
    });
    expect(extractSingleTable('SELECT * FROM SALES.Orders', 'postgresql')).toEqual({
      database: null, schema: 'sales', table: 'orders',
    });
  });

  it('网格只允许参数化的单行模板、禁止 DDL', () => {
    expect(checkMutationStatement('UPDATE "sales"."Orders" SET "note" = $1 WHERE "id" = $2 AND "note" IS NULL RETURNING "id"', 'postgresql').allowed).toBe(true);
    expect(checkMutationStatement('UPDATE "sales"."Orders" SET "note" = $1 WHERE "id" = $2 OR "note" IS NULL RETURNING "id"', 'postgresql').allowed).toBe(false);
    expect(checkMutationStatement('UPDATE "sales"."Orders" SET "note" = unknown_function() WHERE "id" = $1', 'postgresql').allowed).toBe(false);
    expect(checkDdlStatement('DROP TABLE "sales"."Orders"', 'postgresql').allowed).toBe(false);
  });

  it('自选 schema 的函数只能显式选择核准的 pg_catalog 内置函数', () => {
    const options = { requireQualifiedFunctions: true };
    expect(checkReadOnly('SELECT lower(\'x\')', 'postgresql', options).allowed).toBe(false);
    expect(checkReadOnly('SELECT count(*) FROM t', 'postgresql', options).allowed).toBe(false);
    expect(checkReadOnly('SELECT "pg_catalog"."lower"(\'x\')', 'postgresql', options).allowed).toBe(true);
  });

  it('系统搜索路径下需要显式限定实际关系，已知 CTE 名称仍可使用', () => {
    const options = { requireQualifiedRelations: true };
    for (const sql of [
      'SELECT * FROM pg_class',
      'WITH x AS (SELECT * FROM missing) SELECT * FROM x',
      'WITH x AS (SELECT * FROM y), y AS (SELECT 1) SELECT * FROM x',
      'WITH x AS (SELECT * FROM x) SELECT * FROM x',
      'SELECT * FROM (WITH x AS (SELECT 1) SELECT * FROM x) q JOIN x ON true',
    ]) expect(checkReadOnly(sql, 'postgresql', options).allowed).toBe(false);
    for (const sql of [
      'SELECT * FROM pg_catalog.pg_class',
      'WITH q AS (SELECT * FROM public.orders), r AS (SELECT * FROM q) SELECT * FROM r',
      'WITH "Q" AS (SELECT 1) SELECT * FROM (SELECT * FROM "Q") sub',
      'WITH RECURSIVE x(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM x WHERE n < 5) SELECT n FROM x',
      'SELECT * FROM pg_catalog.generate_series(1, 2)',
    ]) expect(checkReadOnly(sql, 'postgresql', options).allowed).toBe(true);
  });

  it('编辑器 DML 只接受显式 schema 的普通字面量写入，并返回原始目标分段', () => {
    expect(checkPgEditorMutation('UPDATE "Sales.Audit"."Orders" SET note = \'filled; now\' WHERE id = 1').target)
      .toEqual({ schema: 'Sales.Audit', table: 'Orders' });
    for (const sql of [
      'UPDATE orders SET note = NULL WHERE id = 1',
      'UPDATE sales.orders SET note = NULL',
      'UPDATE sales.orders SET note = LOWER(\'x\') WHERE id = 1',
      'UPDATE sales.orders SET note = NULL WHERE 1 = 1',
      'INSERT INTO sales.orders (id) VALUES (1), (2)',
      'DELETE FROM sales.orders WHERE id = 1 RETURNING id',
      'DELETE FROM sales.orders WHERE id = 1; SELECT 1',
    ]) expect(checkPgEditorMutation(sql).allowed).toBe(false);
  });
});
