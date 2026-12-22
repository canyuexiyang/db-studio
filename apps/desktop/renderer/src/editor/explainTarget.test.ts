import { describe, expect, it } from 'vitest';
import { resolveExecution } from '@dbstudio/core-sql-editor';
import { resolveExplainTarget } from './explainTarget';

describe('MySQL 估算计划的目标与文档偏移', () => {
  it.each(["'", '"', '`'])('精确区分引号 %s 未闭合、空内容、连续转义与结束符', quote => {
    for (const prefix of ['SELECT ', 'EXPLAIN SELECT ', 'EXPLAIN FORMAT=JSON SELECT ']) {
      for (const word of ['', 'a', 'text;value', '中文']) {
        for (let count = 0; count <= 8; count++) {
          const doc = prefix + quote + word + quote.repeat(count);
          const result = resolveExplainTarget(doc, { from: 0, to: doc.length });
          if (count % 2) {
            expect(result, doc).toMatchObject({ sql: prefix === 'SELECT ' ? 'EXPLAIN FORMAT=JSON ' + doc : doc });
          } else {
            expect(result, doc).toEqual({ error: expect.stringMatching(/引号/) });
          }
        }
      }
    }
  });

  it('相同 SQL 的第二处光标与非零起始选区保留实际位置', () => {
    const text = "/* 注释; */ SELECT 'a;b' AS note";
    const sql = text + ';  ; ' + text + '; # 注释';
    const offset = sql.lastIndexOf(text);
    const expected = { sql: 'EXPLAIN FORMAT=JSON ' + text, offset };
    expect(resolveExplainTarget(sql, { from: offset + 16, to: offset + 16 })).toEqual({ ...expected, fromSelection: false });
    expect(resolveExplainTarget(sql, { from: text.length + 1, to: sql.length })).toEqual({ ...expected, fromSelection: true });
  });

  it.each([
    'EXPLAIN SELECT 1',
    '/* 注释 */ eXpLaIn /* 说明 */ FORMAT = JSON SELECT 2',
    "EXPLAIN --\t ANAlYZE\n SELECT 'EXPLAIN ANALYZE' AS msg",
    'EXPLAIN/**/WITH t AS (SELECT 3) SELECT * FROM t',
  ])('已有估算计划保持原文 %s', sql => {
    expect(resolveExplainTarget(sql, { from: 0, to: sql.length })).toEqual({ sql, offset: 0, fromSelection: true });
  });

  it.each([
    ['SELECT 1; SELECT 2', /一条/],
    ['SELECT 1; /* 提示 */ ; SELECT 2;', /一条/],
    ['-- 说明', /语句/], [' ; /* 说明 */ ; ', /语句/],
    ['EXPLAIN ANALYZE SELECT 1', /ANALYZE/],
    ['/* 说明 */ explain# 说明\nanalyze SELECT 1', /ANALYZE/],
    ['EXPLAIN FORMAT=JSON /* 中间 */ ANALYZE SELECT 1', /ANALYZE/],
    ['EXPLAIN /*!80018 ANALYZE */ SELECT 1', /版本注释/],
    ['/*M!100300 SELECT 1 */', /版本注释/],
    ['SELECT 1 /*!80000 + 2 */', /版本注释/],
    ['EXPLAIN FORMAT=JSON INTO @p SELECT 1', /估算/],
    ["SELECT '未闭合; SELECT 2", /引号/],
  ] as const)('不明确的计划不得发送 %s', (sql, message) => {
    expect(resolveExplainTarget(sql, { from: 0, to: sql.length })).toEqual({ error: expect.stringMatching(message) });
  });

  it('空白选区不能回退，普通执行仍可明确选中 ANALYZE', () => {
    const sql = '  EXPLAIN ANALYZE SELECT 42';
    expect(resolveExplainTarget(sql, { from: 0, to: 2 })).toHaveProperty('error');
    expect(resolveExecution(sql, { from: 2, to: sql.length })).toEqual({ sql: sql.trim(), fromSelection: true });
  });
});
