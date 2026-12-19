import { describe, expect, it } from 'vitest';
import { buildWhere, type FilterOperator } from '@dbstudio/core-filter';
import { checkDdlStatement, checkMutationStatement, checkReadOnly, extractSingleTable, statementKindOf } from './index';

const hex = "_utf8mb4 X'785c61'";
const chars = 'CHAR(7887969 USING utf8mb4)';
const table = 'SELECT * FROM sample.items ';
const source = 'SELECT remark FROM sample.items';
const derived = `SELECT COUNT(*) AS total FROM (${source} UNION ALL ${source}) rows_all `;

describe('只读编辑器中的 MySQL UTF-8 筛选文字', () => {
  it.each([false, true])('接受完整筛选器生成的比较、范围、清单、模式及逻辑组合，视图模式 %s', view => {
    const operators: FilterOperator[] = [
      'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'in', 'notIn',
      'contains', 'notContains', 'startsWith', 'endsWith', 'regexp',
    ];
    const value = "中文😀\0'O\\Brien\n%_";
    for (const operator of operators) {
      const { preview } = buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [
        { id: 'c', column: 'remark', operator, value, value2: 'z', values: [value, "O'Brien", value] },
        { id: 'd', column: 'remark', operator: 'ne', value: 'x' },
      ] }] }, { dialect: 'mysql', view });
      const sql = (view ? derived : table) + preview + ' ORDER BY 1 LIMIT 5;';
      expect(checkReadOnly(sql, 'mysql'), sql).toMatchObject({
        allowed: true, statementType: 'select', statementTypes: ['select'],
      });
      expect(statementKindOf(sql)).toBe('select');
      expect(extractSingleTable(sql)).toBeNull();
    }
  });

  it.each([
    table + 'WHERE remark != ' + hex,
    derived + 'WHERE remark = ' + chars,
    table + "WHERE (remark IN (" + hex + ', ' + chars + ", NULL) OR remark IS NULL) AND id > 0",
    table + "WHERE remark LIKE " + hex + " ESCAPE '!'",
    table + 'WHERE remark BETWEEN CHAR(0,4036991162 USING utf8mb4) AND ' + chars,
    table + "WHERE `带?分;号` = _utf8mb4 X'00f09f98ba' AND note = 'a; # -- O''Brien'",
    'SELECT q.remark FROM (' + source + ' UNION ALL ' + source + ') q WHERE q.remark >= ' + chars + ' ORDER BY q.remark DESC;',
  ])('整条 SELECT 仍经 AST 白名单 %s', sql => {
    expect(checkReadOnly(sql, 'mysql').allowed).toBe(true);
    expect(statementKindOf(sql)).toBe('select');
    expect(checkMutationStatement(sql).allowed).toBe(false);
    expect(checkDdlStatement(sql).allowed).toBe(false);
  });

  it.each([
    "_utf8mb4 X'0'", "_utf8mb4 X'xx'", "_utf8mb4 X'ff'", "_utf8mb4 X'eda080'",
    "_utf8mb4 X'c080'", "_utf8mb4 X'f09f98'", "_utf8mb4 X'785c61", "_utf8mb4 X '61'",
    "db._utf8mb4 X'61'", 'db.' + chars, 'CHAR(4294967296 USING utf8mb4)',
    'CHAR(-1 USING utf8mb4)', 'CHAR(1+2 USING utf8mb4)', 'CHAR(255 USING utf8mb4)',
    'CHAR(1, USING utf8mb4)', 'CHAR(1 USING latin1)', 'CHAR(col USING utf8mb4)',
    'CHAR(0x61 USING utf8mb4)', 'CHAR(97 USING utf8mb4', 'CHAR(1.5 USING utf8mb4)',
    'CHAR(1e2 USING utf8mb4)', 'CHAR(97, 98 USING utf8mb4) + 1', hex + " 'tail'",
    hex + ' COLLATE utf8mb4_bin', 'UPPER(' + hex + ')', '(' + chars + ' + 1)',
  ])('畸形、无效编码、限定名称及非常量参数不适配 %s', value => {
    expect(checkReadOnly(table + 'WHERE remark = ' + value, 'mysql').allowed).toBe(false);
  });

  it.each([
    'SELECT ' + hex + ' FROM t', 'SELECT COUNT(' + chars + ') FROM t',
    table + 'WHERE ' + chars + ' = remark', table + 'WHERE ' + hex, table + 'ORDER BY ' + chars,
    table + 'WHERE remark = ' + hex + ' UNION ALL SELECT * FROM t',
    table + 'WHERE remark = ' + chars + '; SELECT 2',
    table + 'WHERE remark = ' + hex + ' FOR UPDATE',
    table + 'WHERE remark = ' + hex + ' LOCK IN SHARE MODE',
    table + 'WHERE remark = ' + chars + ' INTO @result',
    table + 'WHERE remark = ' + chars + ' /* 普通注释 */',
    table + 'WHERE remark = ' + chars + " AND remark = '__dbstudio_filter_utf8_0'",
    table + 'WHERE remark = ' + chars + " AND remark = 'x\\ny'",
    table + 'WHERE remark = ' + chars + ' AND remark = "文本"',
    table + 'WHERE remark LIKE ' + hex + " ESCAPE 'x'",
    table + 'WHERE remark LIKE ' + hex + ' ESCAPE ' + chars,
    table + 'WHERE remark = ' + chars + ' ORDER BY ' + hex,
    'SELECT ' + chars + ' FROM sample.items WHERE remark = ' + hex,
    'SELECT * FROM (SELECT remark FROM t WHERE remark = ' + hex + ' UNION ALL SELECT remark FROM t) q WHERE remark = ' + chars,
    'SELECT * FROM (SELECT remark FROM t UNION SELECT remark FROM t) q WHERE remark = ' + hex,
    'SELECT * FROM (SELECT remark FROM t UNION ALL SELECT remark FROM t FOR UPDATE) q WHERE remark = ' + chars,
    'SELECT custom_fn(remark) FROM t WHERE remark = ' + chars,
    'SELECT * FROM (SELECT 1 AS remark UNION ALL SELECT custom_fn(1)) q WHERE remark = ' + hex,
    'SELECT remark FROM t WHERE remark = ' + hex + ' AND other = @v',
    'EXPLAIN ' + table + 'WHERE remark = ' + chars,
    'EXPLAIN FORMAT=JSON ' + table + 'WHERE remark = ' + chars,
    'UPDATE t SET remark = ' + hex + ' WHERE id = 1',
  ])('不扩展其它位置、语句和不明确语义 %s', sql => {
    expect(checkReadOnly(sql, 'mysql').allowed).toBe(false);
    expect(statementKindOf(sql)).toBe('other');
    expect(extractSingleTable(sql)).toBeNull();
  });

  it('其它入口仍按原解析器判定', () => {
    expect(checkMutationStatement('UPDATE t SET remark = ' + chars + ' WHERE id = 1').allowed).toBe(false);
    expect(checkReadOnly(table + 'WHERE remark = ' + chars, 'postgresql').allowed).toBe(false);
    expect(checkReadOnly(table + 'WHERE remark = ' + hex, 'postgresql').allowed).toBe(false);
  });

  it.each(['eq', 'ne'] as const)('同组二进制精确 %s 只接受原样十六进制字节和空字节', operator => {
    for (const view of [false, true]) for (const value of ['', 'ff00', '00AaFF']) {
      const { preview } = buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [
        { id: 't', column: 'remark', operator: 'contains', exactValue: 'literal', value: 'A\\%_' },
        { id: 'b', column: 'sample_b', operator, exactValue: 'hex', value },
      ] }] }, { dialect: 'mysql', view });
      const sql = (view ? derived : table) + preview;
      expect(sql).toContain("UNHEX('" + value + "')");
      expect(checkReadOnly(sql, 'mysql')).toMatchObject({ allowed: true, statementTypes: ['select'] });
      expect(statementKindOf(sql)).toBe('select');
      expect(extractSingleTable(sql)).toBeNull();
    }
  });

  it.each([
    "b = UNHEX('f')", "b = UNHEX('0z')", "b = UNHEX('ff','00')", 'b = UNHEX(12)',
    "b = db.UNHEX('ff')", "b = `UNHEX`('ff')", 'b = UNHEX(remark)', 'b = UNHEX(' + hex + ')',
    "b = UNHEX(CONCAT('ff', '00'))", "b IN (UNHEX('ff'))", "b >= UNHEX('ff')", "b <> UNHEX('ff')",
    "b LIKE UNHEX('ff')", "UNHEX('00') = b", "b BETWEEN UNHEX('00') AND UNHEX('ff')",
  ])('不扩大二进制函数适用范围 %s', condition => {
    const sql = table + 'WHERE remark = ' + chars + ' AND ' + condition;
    expect(checkReadOnly(sql, 'mysql').allowed).toBe(false);
    expect(statementKindOf(sql)).toBe('other');
  });
});
