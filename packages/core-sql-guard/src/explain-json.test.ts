import { wrapExplain } from '@dbstudio/core-sql-editor';
import { describe, expect, it } from 'vitest';
import { checkReadOnly, extractSingleTable, statementKindOf } from './index.js';

describe('MySQL 只读连接的 JSON 执行计划', () => {
  it.each([
    wrapExplain('SELECT id, name FROM app.users WHERE id = 7;', { json: true }),
    "EXPLAIN FORMAT=JSON SELECT '中文; # -- ' AS s, ';' AS `INTO`",
    '/* 说明 */ explain /* x */ fOrMat # json\n = Json -- 计划\n SELECT 1; /* 结束 */',
    'EXPLAIN FORMAT=JSON SELECT /* UPDATE; */ 2 + 4 AS answer',
    'EXPLAIN FORMAT=JSON SELECT VERSION(), DATABASE(), USER() -- 版本\r\n;',
    'EXPLAIN FORMAT=JSON SELECT id FROM t UNION ALL SELECT id FROM u',
    'EXPLAIN FORMAT=JSON WITH c AS (SELECT 1 AS id) SELECT COUNT(*) FROM c',
    'EXPLAIN FORMAT=JSON SELECT q.id FROM (SELECT 1 AS id UNION ALL SELECT 3 AS id) q ORDER BY id DESC LIMIT 2',
    'EXPLAIN FORMAT=JSON SELECT * FROM t WHERE id IN (SELECT id FROM other)',
    'EXPLAIN FORMAT=JSON SELECT * FROM information_schema.CHARACTER_SETS LIMIT 4',
  ])('计划有结果集且不能回写源表 %s', sql => {
    expect(checkReadOnly(sql, 'mysql')).toMatchObject({
      allowed: true, statementType: 'explain', statementTypes: ['explain'],
    });
    expect(statementKindOf(sql)).toBe('select');
    expect(extractSingleTable(sql)).toBeNull();
  });

  it.each([
    '', 'SELCT 1', 'SHOW TABLES', 'EXPLAIN SELECT 1', 'UPDATE t SET a=1', 'DELETE FROM t',
    'INSERT INTO t VALUES (1)', 'WITH c AS (SELECT 1) UPDATE t SET a=1',
    'SELECT 1; SELECT 2', 'SELECT 1; /* 说明 */ DELETE FROM t', 'SELECT 1;;',
    'ANALYZE SELECT 1', 'INTO @plan SELECT 1', 'SELECT @v := 1', 'SELECT 1 INTO @v',
    "SELECT 1 INTO OUTFILE 'x'", "SELECT 1 UNION ALL SELECT 2 INTO DUMPFILE 'x'",
    'SELECT 1 UNION ALL SELECT 2 INTO @v', 'SELECT (SELECT 1 INTO @v)',
    'SELECT * FROM t FOR UPDATE', 'SELECT * FROM t FOR SHARE', 'SELECT * FROM t LOCK IN SHARE MODE',
    'WITH c AS (SELECT id FROM t FOR UPDATE) SELECT id FROM c',
    'SELECT * FROM (SELECT * FROM t LOCK IN SHARE MODE) q',
    "SELECT '#' AS s UNION ALL SELECT id FROM t FOR /* 说明 */ UPDATE",
    'SELECT 1 UNION ALL SELECT @v := 2', 'SELECT (SELECT @v := 1)',
    "SELECT GET_LOCK('k', 1)", 'SELECT app.custom_function(1)',
    'SELECT 1 /*!80000 INTO @v */', 'SELECT /*M!100100 1 + */ 2',
    'SELECT 1 /* 未闭合', "SELECT '未闭合", 'SELECT 1--1; SELECT 2', 'SELECT 1 --',
    'SELECT /*+ SET_VAR(sort_buffer_size=4096) */ 1', 'SELECT 1 # 说明\r; SELECT 2',
    "SELECT 'a\\'; SELECT 2; -- '",
  ])('不放行非单条只读 SELECT 或含糊语法 %s', body => {
    const sql = 'EXPLAIN FORMAT=JSON ' + body;
    expect(checkReadOnly(sql, 'mysql').allowed).toBe(false);
    expect(statementKindOf(sql)).toBe('other');
    expect(extractSingleTable(sql)).toBeNull();
  });

  it.each([
    'EXPLAIN ANALYZE FORMAT=JSON SELECT 1', 'EXPLAIN FORMAT=JSONANALYZE SELECT 1',
    'EXPLAIN FORMAT=JSONSELECT 1', 'EXPLAIN FORMAT=JſON SELECT 1', 'EXPLAIN /*!80000 ANALYZE */ FORMAT=JSON SELECT 1',
    '/*! EXPLAIN */ FORMAT=JSON SELECT 1', 'EXPLAIN FORMAT=JSON /*! SELECT 1 */',
    'SELECT 1; EXPLAIN FORMAT=JSON SELECT 2',
  ])('包装层必须完整且唯一 %s', sql => {
    expect(checkReadOnly(sql, 'mysql').allowed).toBe(false);
  });

  it('不替换普通 EXPLAIN，也不扩展 PostgreSQL 的权限', () => {
    expect(checkReadOnly('EXPLAIN SELECT 1', 'mysql')).toMatchObject({ allowed: true, statementType: 'explain' });
    const sql = 'EXPLAIN FORMAT=JSON SELECT 1';
    expect(checkReadOnly(sql, 'postgresql').allowed).toBe(false);
    expect(statementKindOf(sql, 'postgresql')).toBe('other');
  });
});
