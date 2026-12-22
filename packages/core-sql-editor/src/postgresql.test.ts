import { expect, it } from 'vitest';
import { splitStatements, resolveExecution, scanPgSql, statementAt, toExecutableStatements } from './index';

const pg = 'postgresql';

it.each(['--后记; SELECT 99', '--\t注释\r\n--第二行', '/* 说明 /* SELECT 99; */ 结束 */', '/*! 版本注释 */'])(
  'PostgreSQL 光标在独立尾注内不再执行上一条 %s', comment => {
    const first = 'UPDATE t SET n = n + 1';
    const sql = first + ';\n' + comment;
    const from = sql.indexOf(comment);
    for (let pos = from; pos <= sql.length; pos++) {
      expect(statementAt(sql, pos, pg)).toBeNull();
      expect(resolveExecution(sql, { from: pos, to: pos }, pg)).toBeNull();
    }
    expect(resolveExecution(sql, { from, to: sql.length }, pg)).toBeNull();
    expect(toExecutableStatements(sql, pg)).toEqual([first]);
    expect(resolveExecution(sql, null, pg)).toEqual({ sql: first, fromSelection: false });
  },
);

it('两分号间的独立注释不指向邻句，执行全部仍保留有效语句与原文偏移', () => {
  const sql = '/* 开头 */; SELECT 1; --中间\r\n/* 内层; */; -- 附带\n SELECT 2; /* 末尾 */';
  const spans = splitStatements(sql, pg);
  expect(spans.map(s => s.text)).toEqual(['SELECT 1', '-- 附带\n SELECT 2']);
  for (const span of spans) expect(sql.slice(span.from, span.to)).toBe(span.text);
  expect(resolveExecution(sql, null, pg)?.sql).toBe('SELECT 1');
  for (const word of ['开头', '中间', '内层', '末尾']) {
    const pos = sql.indexOf(word);
    expect(statementAt(sql, pos, pg)).toBeNull();
    expect(resolveExecution(sql, { from: pos, to: pos }, pg)).toBeNull();
  }
  expect(statementAt(sql, sql.indexOf('附带'), pg)).toEqual(spans[1]);
});

it.each([' \r\n\t ', ';', ';; ;', '/* 空 */', '--独立\r\n;/* 嵌套 /* */ */;'])(
  '显式选中空白、注释或空语句不回退到相邻语句 %j', pick => {
    const before = 'SELECT 1;';
    const sql = before + pick + 'SELECT 2';
    expect(resolveExecution(sql, { from: before.length, to: before.length + pick.length }, pg)).toBeNull();
  },
);

it('保留主动选择的文字和合法多句，普通空白仍取后一句或篇末最后一句', () => {
  const text = 'SELECT 9';
  const next = '-- ' + text + '\nSELECT $$a;--$$';
  const sql = 'SELECT 1;\n  ' + next + ';  ';
  const from = sql.indexOf(text);
  expect(resolveExecution(sql, { from, to: from + text.length }, pg)).toEqual({ sql: text, fromSelection: true });
  expect(resolveExecution(sql, { from: 0, to: sql.length }, pg)).toEqual({ sql: sql.trim(), fromSelection: true });
  for (const pos of [10, from, sql.length]) {
    expect(resolveExecution(sql, { from: pos, to: pos }, pg)).toEqual({ sql: next, fromSelection: false });
  }
});

it.each(['/* 未闭合 /* 嵌套 */', '$tag$未闭合;', "E'未闭合\\'", '"未闭合;'])(
  '未闭合的 PostgreSQL 片段保留给原有校验拒绝 %s', fragment => {
    const sql = 'SELECT 1; ' + fragment;
    const to = sql.length;
    expect(scanPgSql(fragment)).toMatchObject([{ closed: false }]);
    expect(statementAt(sql, to, pg)).toEqual({ text: fragment, from: 10, to, terminated: false });
    expect(resolveExecution(sql, { from: 10, to }, pg)).toEqual({ sql: fragment, fromSelection: true });
  },
);

it('按 PostgreSQL 词法边界拆分和定位原文', () => {
  const sql = ' SELECT $$a;b$$, $tag$abc;def$tag$, $1;\n--无空白;\n/* outer /* inner ; */ body ; */ SELECT E\'a\\\'b;c\', "a;""b"; SELECT 3';
  const spans = splitStatements(sql, 'postgresql');
  expect(spans.map(({ text }) => text)).toEqual([
    'SELECT $$a;b$$, $tag$abc;def$tag$, $1',
    '--无空白;\n/* outer /* inner ; */ body ; */ SELECT E\'a\\\'b;c\', "a;""b"',
    'SELECT 3',
  ]);
  for (const span of spans) expect(sql.slice(span.from, span.to)).toBe(span.text);
  expect(spans.map(({ terminated }) => terminated)).toEqual([true, true, false]);
  const pos = sql.indexOf('inner');
  expect(resolveExecution(sql, { from: pos, to: pos }, 'postgresql')?.sql).toBe(spans[1].text);
});
