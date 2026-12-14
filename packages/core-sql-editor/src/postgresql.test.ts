import { expect, it } from 'vitest';
import { splitStatements, resolveExecution } from './index';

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
