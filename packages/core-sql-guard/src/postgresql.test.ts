import { describe, expect, it } from 'vitest';
import { checkDdlStatement, checkMutationStatement, checkPgEditorMutation, checkReadOnly, extractSingleTable } from './index';

describe('PostgreSQL 只读表达式中的内置类型转换', () => {
  const options = { requireQualifiedRelations: true, requireQualifiedFunctions: true };
  const read = (sql: string) => checkReadOnly(sql, 'postgresql', options);
  const casts = (value: string, type: string) => [`CAST(${value} AS ${type})`, `${value}::${type}`];

  it.each([
    ['BIGINT', '9007199254740993'], ['BOOL', 'true'], ['BOOLEAN', 'false'], ['BYTEA', 'abc'],
    ['DATE', '2024-02-29'], ['DECIMAL', '1234567890123456789.50'], ['DOUBLE PRECISION', '1.25'],
    ['FLOAT4', '2.5'], ['FLOAT8', '3.125'], ['INT', '1'], ['INT2', '-2'], ['INT4', '4'], ['INT8', '8'],
    ['INTEGER', '15'], ['JSON', '{"a":1}'], ['JSONB', '{"a":2}'], ['NUMERIC', '0.0001'], ['REAL', '0.5'],
    ['SMALLINT', '42'], ['TEXT', '中文样本'], ['TIME', '12:34:56.000001'], ['TIMESTAMP', '2024-02-29 12:34:56'],
    ['TIMESTAMPTZ', '2024-02-29 12:34:56+08'], ['UUID', '00000000-0000-4000-8000-000000000001'], ['VARCHAR', 'abc'],
  ])('%s 在两种语法下接受大小写、文本、NULL 和参数', (type, literal) => {
    for (const label of [type, type.toLowerCase()]) {
      for (const value of ["'" + literal + "'", 'NULL', '$1']) {
        for (const expr of casts(value, label)) {
          const sql = `SELECT ${expr} AS sample_value`;
          expect(read(sql), sql).toMatchObject({ allowed: true, statementTypes: ['select'] });
        }
      }
    }
  });

  it.each([
    'vArChAr(1)', 'varchar(20)', 'varchar(10485760)', 'TIME(0)', 'time(6)', 'timestamp(0)', 'timestamp(6)',
    'timestamptz(3)', 'decimal(3)', 'DECIMAL(28, 9)', 'numeric(8,0)', 'numeric(28,28)', 'numeric(1,2)', 'numeric(1000,1000)',
  ])('允许解析器明确支持的 %s 长度或精度', type => {
    for (const value of ['NULL', '$1']) {
      for (const expr of casts(value, type)) expect(read('SELECT ' + expr + ' AS col').allowed, expr).toBe(true);
    }
  });

  it.each([
    "SELECT '中文样本'::text AS msg, CAST('2024-02-29' AS date) AS day_value",
    "SELECT CaSt(CAST(NULL AS INT2) aS numeric(8, 2))::varchar(20)::text",
    "SELECT '1'::int4::float8 AS int04, CAST(1 AS int8) AS float04",
    "SELECT CAST((SELECT 1 AS int04) AS text) AS int8x",
    "SELECT CAST /* ::float04 */ (pg_catalog.abs(-1) AS /* ::int04 */ float4) AS value",
    "SELECT '::int04', $$CAST(1 AS custom)$$ AS s, 1::double /* 注释 */ precision AS x",
    'SELECT "列::int04"::text FROM public.t WHERE id::integer = 1 ORDER BY id::int8',
    'SELECT (SELECT id FROM public.t)::text AS value',
    "SELECT CAST($1 AS numeric(20, 2)); SELECT (NULL::timestamp(6))::date",
    'SELECT 1 AS int04, 2 AS float04',
  ])('正常别名、注释、限定名及组合转换 %s', sql => expect(read(sql).allowed).toBe(true));

  it.each([
    'custom', 'public.int4', 'pg_catalog.text', '"text"', '"int4"', 'integer[]', 'varchar(3)[]', 'float8[]', 'text[]',
    'int2[]', 'time with time zone', 'timestamp(6) without time zone', 'int unsigned', 'int3', 'int04', 'float04',
    'int8x', 'float4x', 'int8_foo', 'int8$foo', 'int8例', 'integer4', 'numeric2', 'float', 'float(4)', 'int(4)',
    'decimal(0)', 'numeric(1001)', 'numeric(2,1001)', 'numeric(1,1,1)', 'numeric(4.2)', 'numeric(1+1)',
    'varchar(0)', 'varchar(10485761)', 'varchar(5,2)', 'varchar($1)', 'timestamp(7)', 'time(7)', 'timestamptz(9)',
  ])('拒绝未核准或结构不合法的类型 %s', type => {
    for (const value of ['NULL', '$1']) {
      for (const expr of casts(value, type)) expect(read('SELECT ' + expr).allowed, expr).toBe(false);
    }
  });

  it.each([
    "SELECT CAST(nextval('s') AS text)", "SELECT CAST((SELECT setval('s',1)) AS int8)",
    'SELECT CAST((SELECT id FROM t) AS bigint)', 'SELECT CAST(lower(name) AS varchar(8)) FROM public.t',
    'SELECT bad.fn()::text::int8', 'SELECT NULL::int4::custom', 'SELECT NULL::int04::text',
    'SELECT (SELECT id FROM t)::text AS value', "SELECT CAST(nextval('s') AS int8)::text",
    'SELECT "id"::text[] FROM public.t', 'SELECT (SELECT id FROM public.t)::int04',
    'SELECT $0::text AS col', 'SELECT $1::text::custom AS col',
    "SELECT CAST(CAST('s' AS custom) AS text)", 'SELECT 1::text; SELECT 2::int04',
    "SELECT 1::text; SELECT nextval('s')::int", 'SELECT 1::text; DELETE FROM public.t WHERE id = 1',
  ])('不跳过内层表达式、名称限定或批次中的语句 %s', sql => expect(read(sql).allowed).toBe(false));

  it('不扩大两种修改入口的允许范围', () => {
    expect(checkPgEditorMutation("UPDATE public.t SET note = 'x'::text WHERE id = 1").allowed).toBe(false);
    expect(checkMutationStatement('UPDATE public.t SET note = CAST($1 AS text) WHERE id = $2', 'postgresql').allowed).toBe(false);
  });
});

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
