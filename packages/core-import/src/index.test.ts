import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { mysqlTextLiteral } from '@dbstudio/core-export';
import { quoteIdentifier } from '@dbstudio/core-sql-ident';
import {
  parseDelimited,
  createDelimitedParser,
  sniffDelimiter,
  stripBom,
  sniffEncoding,
  decodeBytes,
  normalizeEncoding,
  guessMapping,
  cellTextToValue,
  buildInsertBatches,
  validatePreview,
  issuesToCsv,
  normalizeJsonRows,
  jsonCellText,
  filterRetryRows,
} from './index.js';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';

// 🔴 双实现漂移防线：index.ts（ESM re-export）与 runtime.cjs（worker 直接 require）
//    必须是同一份实现 —— 各测一遍关键行为，不一致立刻红。
const require_ = createRequire(import.meta.url);
const runtime = require_('./runtime.cjs');

const C = (over: Partial<ColumnMeta> = {}): ColumnMeta => ({
  name: 'c',
  dataType: 'varchar(64)',
  nullable: true,
  defaultValue: null,
  comment: null,
  isPrimaryKey: false,
  isUnique: false,
  autoIncrement: false,
  charset: null,
  collation: null,
  ...over,
});

describe('导入预演与执行的 Unicode 边界', () => {
  const columns = [C({ nullable: false })];
  const opts = { json: true, hasHeader: false, withPreview: true };
  it('拒绝未配对的代理码元，整行排除且问题报告不回显原文', () => {
    const good = ['�', '\0', '😺', '𐐷', '\\ud800', '', 'NULL', '\\N'];
    const bad = ['隐私\ud800', '\udfff隐私', '\udfff\ud800', '\ud83d😺'];
    const rows = [...good, ...bad].map(v => [v]);
    const preview = validatePreview(rows, ['c'], columns, false, opts);
    const plan = buildInsertBatches('db', 't', rows, ['c'], columns, opts);
    expect(preview.invalidRowCount).toBe(bad.length);
    expect(preview.issues.map(issue => issue.fileRow)).toEqual([9, 10, 11, 12]);
    for (const issue of preview.issues) {
      expect(issue).toMatchObject({ column: 'c', raw: '', reasonCode: 'unicode', reason: expect.stringMatching(/Unicode/) });
      expect(issue.reason).not.toMatch(/隐私|[\ud800-\udfff]/u);
    }
    expect(issuesToCsv(preview.issues)).not.toMatch(/隐私|[\ud800-\udfff]/u);
    expect(plan.invalidRows).toEqual(preview.issues);
    expect(plan.invalidRowCount).toBe(bad.length);
    expect(plan.statements[0].params).toEqual(good);
    expect(plan.statements[0].previewSql).not.toMatch(/隐私|[\ud800-\udfff]/u);
    expect(runtime.buildInsertBatches('db', 't', rows, ['c'], columns, opts)).toEqual(plan);
  });

  it('仅校验映射字段，不能通过去掉数字千分位意外拼合两个孤立码元', () => {
    const rows = [['\ud800', '123'], ['a', '\ud83d,\ude03']];
    const plan = buildInsertBatches('db', 't', rows, [null, 'c'], columns, { ...opts, parsers: ['auto', 'number'] });
    expect(plan.statements[0].params).toEqual(['123']);
    expect(plan.invalidRows).toMatchObject([{ fileRow: 2, column: 'c', reasonCode: 'unicode', raw: '' }]);
  });
});

describe('MySQL 导入的精确数值绑定', () => {
  const options = { hasHeader: false, exactMySqlNumbers: true, withPreview: true, json: true };
  const padding = '0'.repeat(160);
  const max = '-' + '9'.repeat(35) + '.' + '8'.repeat(30);

  it.each([
    ['bigint unsigned', '\t ' + padding + '18446744073709551615 ', '18446744073709551615'],
    ['integer', '-' + padding + '2147483648', '-2147483648'],
    ['tinyint unsigned', '-' + padding, '0'],
    ['decimal(26,8)', '9007199254740993.12345678' + padding, '9007199254740993.12345678'],
    ['NuMeRiC(26,8)', ' -' + padding + '.00123' + padding + ' ', '-0.00123'],
    ['DECIMAL(10,3) ZEROFILL', '-00.' + padding, '0'],
    ['decimal(65,30)', ' -000' + max.slice(1) + padding + ' ', max],
    ['decimal(65,0)', padding + '9'.repeat(65), '9'.repeat(65)],
    ['int', '0'.repeat(65) + '1', '1'],
  ])('%s 仅在启用精确参数时化简冗余字符，预览与执行同源', (dataType, raw, value) => {
    const columns = [C({ dataType })];
    const rows = [[raw], [' 01 ']];
    const plan = buildInsertBatches('db', 't', rows, ['c'], columns, options);
    expect(plan.invalidRows).toEqual([]);
    expect(plan.statements).toEqual([{
      sql: 'INSERT INTO `db`.`t` (`c`) VALUES (?), (?)', params: [value, ' 01 '], rowCount: 2,
      previewSql: "INSERT INTO `db`.`t` (`c`) VALUES ('" + value + "'), (' 01 ');",
    }]);
    expect(runtime.buildInsertBatches('db', 't', rows, ['c'], columns, options)).toEqual(plan);
    expect(buildInsertBatches('db', 't', rows, ['c'], columns, { hasHeader: false }).statements[0].params).toEqual([raw, ' 01 ']);
    expect(rows[0][0]).toBe(raw);
  });

  it('精确参数按映射只处理已转换且校验通过的长数值，保留原始错误及重试行号', () => {
    const rows = [['fileA', 'fileB'], [padding + '1,234.5000', '000001'], [padding + '123.001', '000002'],
      ['\u00a0' + padding + '79.00', '+000003'], [' 000.10 ', '000004']];
    const mapping = ['b', 'a'];
    const columns = [C({ name: 'a', dataType: 'int' }), C({ name: 'b', dataType: 'decimal(6,2)' })];
    const opts = { ...options, hasHeader: true, parsers: ['number' as const], retryRows: [2, 0, 1, 0, 4] };
    const plan = buildInsertBatches('db', 't', rows, mapping, columns, opts);
    expect(plan.statements[0].params).toEqual(['1234.5', '000001']);
    expect(plan.invalidRows).toMatchObject([
      { fileRow: 3, column: 'b', raw: rows[2][0], reasonCode: 'decimal' },
      { fileRow: 4, column: 'a', raw: '+000003', reasonCode: 'number' },
    ]);
    expect(validatePreview(rows, mapping, columns, true, opts).issues).toEqual(plan.invalidRows);
  });

  it('超过 65 位有效数字以外的负号和小数点也完整保留，短值和其他类型不动', () => {
    const postgres = { oid: 1700, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true };
    const raw = padding + '1';
    const short = '0'.repeat(64) + '1';
    const columns = ['numeric(65,30)', 'integer', 'text', 'float', 'double unsigned', 'real', 'bit(1)', 'numeric', 'int']
      .map((dataType, i) => C({ name: 'col' + i, dataType, postgres: i === 7 ? postgres : undefined }));
    const values = [max, short, raw, raw, raw, raw, raw, raw, null];
    const plan = buildInsertBatches('db', 't', [values], columns.map(c => c.name), columns, options);
    expect(plan.statements[0].params).toEqual(values);
  });

  it('长尾只删去连续的零，不能忽略远端非零数位导致的超限', () => {
    const zeros = '0'.repeat(400000);
    const rows = [['000012.340' + zeros], ['12.34' + zeros + '1']];
    const plan = buildInsertBatches('db', 't', rows, ['c'], [C({ dataType: 'decimal(5,2)' })], options);
    expect(plan.statements[0].params[0] === '12.34').toBe(true);
    expect(plan.invalidRows).toHaveLength(1);
    expect(plan.invalidRows[0].fileRow).toBe(2);
    expect(plan.invalidRows[0].raw).toBe(rows[1][0]);
  });
});

describe('MySQL 数值列的空白边界', () => {
  it.each(['int', 'bigint unsigned', 'decimal(5,2)', 'numeric(2)', 'float', 'double(4,2)', 'real', 'bit(8)',
    'float unsigned', 'double unsigned', 'float(8,2) unsigned', 'double(8,2) unsigned zerofill'])(
    '%s 只允许首尾 ASCII 空白，预检和实际批次都保留原文和行号', dataType => {
      const good = [' ', '\t', '\n', '\v', '\f', '\r'].map(s => s + '79' + s);
      const bad = ['\u00a079', '79\u3000', '\ufeff79', ' 79\u2028 ', '7\t9', '7 9', '7\u202f9', '79\u0085'];
      const rows = [['c'], ...[...good, ...bad, 'NULL', '\\N', ''].map(value => [value])];
      const columns = [C({ dataType })];
      for (const parser of ['auto', 'text'] as const) {
        const preview = validatePreview(rows, ['c'], columns, true, { parsers: [parser] });
        const plan = buildInsertBatches('db', 't', rows, ['c'], columns, { hasHeader: true, parsers: [parser] });
        expect(preview.invalidRowCount).toBe(bad.length);
        expect(preview.issues).toMatchObject(bad.map((raw, i) =>
          ({ raw, fileRow: i + 2 + good.length, column: 'c', reasonCode: 'number' })));
        expect(plan.invalidRows).toEqual(preview.issues);
        expect(plan.statements[0].params).toEqual([...good, null, null, null]);
      }
    },
  );

  it('显式按数字解析才剥离空白和千分位，普通文本不变', () => {
    const raw = '\u00a01,2\u202f34.50\u3000';
    const rows = [[raw, raw]];
    const columns = [C({ dataType: 'decimal(6,2)' }), C({ name: 'label' })];
    const mapping = ['c', 'label'];
    const plan = buildInsertBatches('db', 't', rows, mapping, columns, { hasHeader: false, parsers: ['number', 'auto'] });
    expect(validatePreview(rows, mapping, columns, false, { parsers: ['number', 'auto'] }).issues).toEqual([]);
    expect(plan.statements[0].params).toEqual(['1234.50', raw]);
  });

  it('长空白不拼入浮点列错误说明，原始值可单独定位', () => {
    const padding = ' '.repeat(250000);
    const bad = [padding + '\u00a079', '79' + padding + 'x', padding + 'x'];
    const preview = validatePreview(bad.map(value => [value]), ['c'], [C({ dataType: 'float' })], false);
    expect(preview.issues.every(issue => issue.reason.length < 130)).toBe(true);
    expect(preview.issues.map(issue => issue.raw)).toEqual(bad);
  });
});

describe('MySQL 整数的预演与绑定范围', () => {
  const opts = { hasHeader: false, json: true, withPreview: true };
  it.each([
    ['tinyint', 8], ['smallint', 16], ['mediumint', 24], ['int', 32], ['integer', 32], ['bigint', 64],
  ] as const)('%s 不以显示宽度限定数值，按符号与位数判界', (kind, bits) => {
    const half = 2n ** BigInt(bits - 1);
    for (const suffix of ['', '(1)', '(20) unsigned', ' ZEROFILL', ' ( 11 ) UnSiGnEd ZeRoFiLL']) {
      const unsigned = /unsigned|zerofill/i.test(suffix);
      const columns = [C({ dataType: kind.toUpperCase() + suffix, nullable: false })];
      const min = unsigned ? 0n : -half;
      const max = unsigned ? half * 2n - 1n : half - 1n;
      const good = [String(min), '  000' + max + '  ', '-0000', '0', String(max)];
      const bad = [String(min - 1n), '000' + (max + 1n), '1.0', '1e2', 'x', ''];
      const rows = [...good, ...bad].map(v => [v]);
      const pre = validatePreview(rows, ['c'], columns, false, opts);
      const plan = buildInsertBatches('db', 't', rows, ['c'], columns, opts);
      expect(plan.statements.flatMap(s => s.params)).toEqual(good);
      expect(pre.invalidRowCount).toBe(bad.length);
      expect(plan.invalidRows).toEqual(pre.issues);
      expect(pre.issues.slice(0, 2)).toMatchObject([
        { fileRow: 6, reasonCode: 'range' }, { fileRow: 7, reasonCode: 'range' },
      ]);
      for (const issue of pre.issues.slice(0, 2)) {
        expect(issue.reason).toContain(min + ' 至 ' + max);
        expect(issue.reason.toLowerCase()).toContain(kind);
      }
    }
  });

  it('超长输入不丢前导零，负零允许，越界和格式错误均不生成超长说明', () => {
    const zero = '0'.repeat(262144);
    const good = [zero + '18446744073709551615', '-' + zero, null];
    const rows = [...good, zero + '18446744073709551616', '9'.repeat(262144), zero + 'x', zero + '.1'].map(v => [v]);
    const columns = [C({ dataType: 'bigint unsigned' })];
    const plan = buildInsertBatches('db', 't', rows, ['c'], columns, opts);
    expect(plan.statements[0].params).toEqual(good);
    expect(plan.invalidRowCount).toBe(4);
    expect(plan.invalidRows.every(issue => issue.reason.length < 130)).toBe(true);
    expect(validatePreview(rows, ['c'], columns, false, opts).issues).toEqual(plan.invalidRows);
  });
});

describe('MySQL 定点数的预演与绑定', () => {
  const opts = { hasHeader: false, json: true, withPreview: true };
  it.each([
    ['decimal(5,2)', ['0', '999.99', '-999.99', ' 000999.9900 ', '-0.0000'], ['1000', '1.001', '-9000.01', '0.00001']],
    ['NuMeRiC (10, 4) UNSIGNED', ['-0', '999999.9999', '0.00010', '-000.000'], ['1000000.00', '-0.01', '0.00105']],
    ['decimal(3,3)', ['0.999', '-0.1000', '00.000'], ['1.0', '10', '0.0009']],
    ['numeric(3)', ['999.0000', '-001'], ['1000', '1.01']],
    ['decimal(2,0) zerofill', ['99', '-0.00'], ['-1', '100', '0.2']],
    ['decimal(65,30)', ['9'.repeat(35) + '.' + '9'.repeat(30)], ['1' + '0'.repeat(35), '0.' + '0'.repeat(30) + '1']],
  ] as const)('%s 只允许可精确表示的值，执行参数保留原文', (dataType, ok, bad) => {
    const rows = [...ok, ...bad].map(value => [value]);
    const columns = [C({ dataType })];
    const preview = validatePreview(rows, ['c'], columns, false, opts);
    const plan = buildInsertBatches('db', 't', rows, ['c'], columns, opts);
    expect(plan.statements.flatMap(s => s.params)).toEqual(ok);
    expect(plan.invalidRows).toEqual(preview.issues);
    expect(preview.invalidRowCount).toBe(bad.length);
    expect(plan.invalidRows).toMatchObject(bad.map((_, i) => ({ fileRow: ok.length + i + 1, reasonCode: 'decimal' })));
    expect(runtime.buildInsertBatches('db', 't', rows, ['c'], columns, opts)).toEqual(plan);
  });

  it('可忽略的长前后零保留，极远处非零的小数位不四舍五入', () => {
    const zeros = '0'.repeat(400000);
    const ok = [zeros + '123.000', '-0.' + zeros, null];
    const rows = [...ok, '0.' + zeros + '1', '9'.repeat(400000), zeros + 'x'].map(v => [v]);
    const plan = buildInsertBatches('db', 't', rows, ['c'], [C({ dataType: 'decimal(65,30) unsigned' })], opts);
    expect(plan.statements[0].params).toEqual(ok);
    expect(plan.invalidRowCount).toBe(3);
    expect(plan.invalidRows.every(issue => issue.reason.length < 130)).toBe(true);
  });
});

describe('MySQL 枚举的预演与写入', () => {
  it.each([
    [String.raw`enum('a,b','it''s','',' 前 后 ','\\N','NULL','🐋')`,
      ['a,b', "it's", '', ' 前 后 ', '\\N', 'NULL', '🐋'], ['a', 'b', "it''s", '前 后']],
    [" ENUM ( 'ok',\n 'done' ) ", ['ok', 'done'], ['', 'unlisted']],
  ] as const)('%s 只接收完整成员，空串也需要列声明', (dataType, good, bad) => {
    const cols = [C({ dataType, nullable: false })];
    const opts = { hasHeader: false, emptyAsNull: false, json: true, withPreview: true };
    const rows = [...good, ...bad].map(value => [value]);
    const preview = validatePreview(rows, ['c'], cols, false, opts);
    const plan = buildInsertBatches('db', 't', rows, ['c'], cols, opts);
    expect(plan.statements.flatMap(s => s.params)).toEqual(good);
    expect(plan.invalidRows).toEqual(preview.issues);
    expect(preview.invalidRowCount).toBe(bad.length);
    expect(plan.invalidRows).toMatchObject(bad.map((_, i) => ({ fileRow: good.length + i + 1, reasonCode: 'enum' })));
    expect(runtime.buildInsertBatches('db', 't', rows, ['c'], cols, opts)).toEqual(plan);
  });
});

describe('MySQL 各日期时间类型的预演与写入', () => {
  it('无须系统时钟或本地时区也能校验部分地区曾跳过的公历日期', () => {
    const module = { exports: {} };
    runInNewContext(readFileSync(new URL('./cell-validation.cjs', import.meta.url), 'utf8'), { module, Date: undefined });
    const { validateValue } = module.exports as typeof import('./cell-validation.cjs');
    for (const source of ['grid', 'import'] as const) {
      for (const date of ['2011-12-30', '1993-08-21', '1994-12-31']) {
        expect(validateValue(date, C({ dataType: 'date' }), source)).toBeNull();
        expect(validateValue(date + ' 02:30:00.123456', C({ dataType: 'datetime(6)' }), source)).toBeNull();
      }
    }
  });

  it.each([
    ['time(6)', ['00:00', '09:45', '-12:34:56.000003', '102:01:02.12000', '838:59:59.000000', '-838:59:59'],
      ['2026-01-02', '99:60:00', '01:20:60', '839:00:00', '-839:00:00', '838:59:59.000001', '-838:59:59.01', '01:02:03.0000001']],
    ['YEAR(4)', ['0000', '1901', '2026', '2155'], ['1900', '2156', '-3000', '2026-12-19', '0', '99']],
    ['date', ['1000-01-01', '1200-02-29', '2000-02-29', '2024-02-29 00:00:00', '9999-12-31'],
      ['0999-12-31', '1700-02-29', '1900-02-29', '2100-02-29', '2026-11-31', '2026-01-01 00:00:01']],
    ['DATETIME(6)', ['2000-01-02', '2024-02-29T00:00:01', '2026-12-19 13:05:09.123456', '9999-12-31 23:59:59.999999'],
      ['2024-02-30', '2026-12-19 13:60:00', '2026-12-19 10:15:60', '2026-12-19 24:00:00', '2026-12-19 00:00:00.1234567']],
    ['timestamp(6)', ['2024-02-29', '2026-12-19 09:00:00.000123'], ['2025-02-29', '2026-12-19 02:60:00', '2026-12-19 12:00:60']],
    ['time(3)', ['02:01:01.123000'], ['02:01:01.123001']],
    ['datetime(2)', ['2026-12-19 15:10:00.120000'], ['2026-12-19 15:10:00.120100']],
    ['timestamp(0)', ['2026-12-19 15:10:00.000000'], ['2026-12-19 15:10:00.100000']],
  ] as const)('%s 独立判界并拒绝绑定文本中的函数表达式', (dataType, good, bad) => {
    const cols = [C({ dataType })];
    const invalid = [...bad, 'NOW()', 'current_timestamp', 'CURRENT_TIMESTAMP()'];
    const rows = [...good, ...invalid].map(value => [value]);
    const opts = { hasHeader: false, json: true, withPreview: true };
    const pre = validatePreview(rows, ['c'], cols, false, opts);
    const plan = buildInsertBatches('db', 't', rows, ['c'], cols, opts);
    expect(plan.statements.flatMap(s => s.params)).toEqual(good);
    expect(plan.invalidRows).toEqual(pre.issues);
    expect(pre.invalidRowCount).toBe(invalid.length);
    expect(plan.invalidRows).toMatchObject(invalid.map((_, index) => ({ fileRow: good.length + index + 1, reasonCode: 'datetime' })));
    expect(runtime.buildInsertBatches('db', 't', rows, ['c'], cols, opts)).toEqual(plan);
  });
});

describe('parseDelimited', () => {
  it('真正到达 EOF 时拒绝仍未闭合的引号', () => {
    expect(() => parseDelimited('id,note\r\n1,"unfinished\r\n', ',')).toThrow('引号未闭合');
    expect(parseDelimited('id,note\r\n1,"finished"', ',')).toEqual([['id', 'note'], ['1', 'finished']]);
  });
  it('所有首尾切点都保持转义引号、引号内换行、跨块 CRLF 和最后一个空字段', () => {
    const csv = '\ufeffa;b\r\n1;"双""引号\r\n下一行"\r\n2;""';
    const expected = [['a', 'b'], ['1', '双"引号\r\n下一行'], ['2', '']];
    for (let i = 0; i <= csv.length; i++) {
      const parser = createDelimitedParser(';');
      expect([...parser.push(csv.slice(0, i)), ...parser.push(csv.slice(i)), parser.finish()]).toEqual(expected);
    }
    expect(parseDelimited('""', ',')).toEqual([['']]);
  });
  it('基础 CSV 解析', () => {
    expect(parseDelimited('a,b,c\n1,2,3', ',')).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ]);
  });

  it('引号包裹：含逗号/换行/引号转义', () => {
    expect(parseDelimited('"a,x","b""q","r\nl"', ',')).toEqual([['a,x', 'b"q', 'r\nl']]);
  });

  it('BOM 剥离', () => {
    expect(stripBom('\ufeffid,name')).toBe('id,name');
    expect(parseDelimited('\ufeffid\n1', ',')).toEqual([['id'], ['1']]);
  });

  it('\r\n 与 \r 换行都按行切', () => {
    expect(parseDelimited('a,b\r\n1,2\ra', ',')).toEqual([
      ['a', 'b'],
      ['1', '2'],
      ['a'],
    ]);
  });

  it('空字符串不产生空行；末尾换行不产生空行', () => {
    expect(parseDelimited('', ',')).toEqual([]);
    expect(parseDelimited('a\n', ',')).toEqual([['a']]);
  });

  it('TSV 解析（Excel 复制口径）', () => {
    expect(parseDelimited('id\tname\n1\thello', '\t')).toEqual([
      ['id', 'name'],
      ['1', 'hello'],
    ]);
  });

  it('字段中间的引号按字面处理', () => {
    expect(parseDelimited('a"b,c', ',')).toEqual([['a"b', 'c']]);
  });
});

describe('sniffDelimiter', () => {
  it('只数第一条逻辑记录引号外的分隔符', () => {
    expect(sniffDelimiter('"引号内,逗号,逗号\n还有,逗号";实际分号\n1;2')).toBe(';');
  });
  it('制表符优先', () => {
    expect(sniffDelimiter('a\tb\tc\n1\t2\t3')).toBe('\t');
  });
  it('逗号', () => {
    expect(sniffDelimiter('a,b,c\n1,2,3')).toBe(',');
  });
  it('分号兜底', () => {
    expect(sniffDelimiter('a;b;c')).toBe(';');
  });
});

describe('guessMapping', () => {
  const columns = (names: string[]) => names.map(name => C({ name }));
  it.each(['rate', '税额', 'Σ', '__proto__', 'constructor', 'a.?`'])('文件中的原名 %s 与包含空格、单双引号的列逐一对应', name => {
    const variants = [name, ' ' + name, "'" + name + "'", '"' + name + '"', name + "'", '"' + name];
    for (const names of [variants, variants.slice().reverse()]) {
      const cols = columns(names);
      for (const headers of [variants, [name], variants.slice(1).reverse()]) {
        const result = guessMapping(headers, cols);
        expect(result.mapping).toEqual(headers);
        expect(result.unmatchedTableColumns).toEqual(names.filter(n => !headers.includes(n)));
        expect(result.notes).toEqual([]);
        expect(runtime.guessMapping(headers, cols)).toEqual(result);
      }
    }
  });
  it.each([
    { headers: [' A ', 'a'], names: ['a', 'other'], mapping: [null, 'a'] },
    { headers: ['x', 'bill', 'bill'], names: ['bill', ' bill', 'note'], mapping: [' bill', 'bill', null] },
    { headers: [' A '], names: [' a', 'a', 'memo'], mapping: [null] },
    { headers: ['a', 'A'], names: [' a', 'a', 'memo'], mapping: ['a', null] },
    { headers: ['X', 'x', 'other'], names: [' X', 'memo', 'extra'], mapping: [' X', null, 'memo'] },
  ])('先保留全部原名，多义和已占用的候选绝不改按位置写入 $headers', ({ headers, names, mapping }) => {
    const actual = guessMapping(headers, columns(names));
    expect(actual.mapping).toEqual(mapping);
    expect(actual.unmatchedTableColumns).toEqual(names.filter(n => !mapping.includes(n)));
    expect(actual.notes.some(note => note.includes('跳过') && /占用|不唯一|多列/.test(note))).toBe(true);
  });
  it('无表头占位名及空标题仍按顺序补齐，保留后面规范化唯一命中的位置', () => {
    const cols = columns(['cost', 'name', 'id']);
    expect(guessMapping(['列 1', '列 2', '列 3'], cols).mapping).toEqual(['cost', 'name', 'id']);
    expect(guessMapping(['', '', ' Cost '], cols).mapping).toEqual(['name', 'id', 'cost']);
  });
  it('CSV 解析后的真实引号、空格和跳过项在预览、流式和整批绑定中位置一致', () => {
    const cols = columns(['rate', ' rate', '"rate"', "'rate'", 'unused']);
    const rows = parseDelimited('rate, rate,"""rate""",\'rate\',rate\r\n1,2,3,4,5\r\n6,7,8,9,10', ',');
    const preview = require_('./preview-runtime.cjs');
    const { mapping } = preview.guessMapping(rows[0], cols);
    expect(mapping).toEqual(['rate', ' rate', '"rate"', "'rate'", null]);
    const opts = { hasHeader: true, withPreview: true };
    const plan = buildInsertBatches('db', 't', rows, mapping, cols, opts);
    const stream = runtime.createImportBatchBuilder('db', 't', mapping, cols, opts);
    expect(plan.statements).toEqual([stream.buildStatement(rows.slice(1).map((row, i) => stream.prepareRow(row, i + 2)))]);
    expect(plan.statements[0]).toEqual({
      sql: 'INSERT INTO `db`.`t` (`rate`, ` rate`, `"rate"`, `\'rate\'`) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
      params: ['1', '2', '3', '4', '6', '7', '8', '9'], rowCount: 2,
      previewSql: 'INSERT INTO `db`.`t` (`rate`, ` rate`, `"rate"`, `\'rate\'`) VALUES ' +
        "('1', '2', '3', '4'), ('6', '7', '8', '9');",
    });
  });

  it('同名匹配优先，忽略大小写与空白', () => {
    const cols = [C({ name: 'id', dataType: 'bigint' }), C({ name: 'Name' })];
    const r = guessMapping([' ID ', 'name'], cols);
    expect(r.mapping).toEqual(['id', 'Name']);
    expect(r.unmatchedTableColumns).toEqual([]);
  });

  it('无同名列按位置补齐', () => {
    const cols = [C({ name: 'a' }), C({ name: 'b' })];
    const r = guessMapping(['x', 'y'], cols);
    expect(r.mapping).toEqual(['a', 'b']);
    expect(r.notes.some((n) => n.includes('按位置对齐'))).toBe(true);
  });

  it('文件列多于表列 → 多的置 null', () => {
    const cols = [C({ name: 'a' })];
    const r = guessMapping(['a', 'extra'], cols);
    expect(r.mapping).toEqual(['a', null]);
    expect(r.notes.some((n) => n.includes('将被跳过'))).toBe(true);
  });
});

describe('cellTextToValue', () => {
  it('NULL 字面量 → null', () => {
    expect(cellTextToValue('NULL')).toBeNull();
    expect(cellTextToValue('null')).toBeNull();
    expect(cellTextToValue('\\N')).toBeNull();
  });
  it('普通值原样保留', () => {
    expect(cellTextToValue('hello')).toBe('hello');
    expect(cellTextToValue('  spaced  ')).toBe('  spaced  ');
  });
  it('空串 → null（Excel 无法表达 NULL 的约定）', () => {
    expect(cellTextToValue('')).toBeNull();
  });
});

describe('导入的 MySQL 目标标识符', () => {
  const preview = require_('./preview-runtime.cjs');
  const opts = { withPreview: true, hasHeader: false };
  const values = [["O'Reilly ?", 'x'], ['原文', 'y']];

  it.each(['order', '列.名?', 'a`b', '```', '计'.repeat(62) + '`表'])('流式、整批和独立预演逐段引用 %s', name => {
    const database = '账.`册';
    const table = name;
    const names = ['select?', name];
    const cols = names.map(n => C({ name: n }));
    const prefix = 'INSERT INTO ' + quoteIdentifier(database) + '.' + quoteIdentifier(table) + ' (' +
      names.map(quoteIdentifier).join(', ') + ') VALUES ';
    const expected = {
      sql: prefix + '(?, ?), (?, ?)', params: values.flat(), rowCount: 2,
      previewSql: prefix + "('O''Reilly ?', 'x'), ('原文', 'y');",
    };
    for (const api of [runtime, preview]) {
      expect(api.buildInsertBatches(database, table, values, names, cols, opts).statements).toEqual([expected]);
      expect(api.createImportBatchBuilder(database, table, names, cols, opts).buildStatement(values)).toEqual(expected);
    }
  });

  it.each(['', undefined, null])('只允许省略库名前缀（%s）', db => {
    const result = runtime.buildInsertBatches(db, 'line.items', values, [null, 'c'], [C()], opts);
    expect(result.statements[0]).toEqual({
      sql: 'INSERT INTO `line.items` (`c`) VALUES (?), (?)', params: ['x', 'y'], rowCount: 2,
      previewSql: "INSERT INTO `line.items` (`c`) VALUES ('x'), ('y');",
    });
  });

  it.each(['库', '表', '列'])('%s名非法时拒绝整个计划，不丢失限定段或只写另一列', part => {
    const invalid: unknown[] = ['a\0b', '名'.repeat(65), 42, false, {}, ['order']];
    if (part === '表') invalid.push('', null, undefined);
    if (part === '列') invalid.push('');
    for (const bad of invalid) {
      const db = part === '库' ? bad : 'records';
      const table = part === '表' ? bad : 'order';
      const names = [part === '列' ? bad : 'id', 'amount'];
      const cols = names.map(name => C({ name: name as string }));
      for (const api of [runtime, preview]) {
        expect(() => api.createImportBatchBuilder(db, table, names, cols, opts)).toThrow(/标识符/);
        expect(() => api.buildInsertBatches(db, table, values, names, cols, opts)).toThrow(/标识符/);
      }
    }
  });
});

describe('buildInsertBatches', () => {
  const cols = [
    C({ name: 'id', dataType: 'bigint', nullable: false }),
    C({ name: 'name', dataType: 'varchar(64)', nullable: false }),
  ];

  it('生成多值 INSERT，值全 ? 占位', () => {
    const rows = [
      ['id', 'name'],
      ['1', 'a'],
      ['2', 'b'],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true });
    expect(r.totalRows).toBe(2);
    expect(r.insertableRows).toBe(2);
    expect(r.statements).toHaveLength(1);
    expect(r.statements[0].sql).toBe('INSERT INTO `db`.`t` (`id`, `name`) VALUES (?, ?), (?, ?)');
    // id 是字符串 '1'/'2'（R10 副作用 + cellTextToValue 保留原文）
    expect(r.statements[0].params).toEqual(['1', 'a', '2', 'b']);
    expect(r.invalidRows).toEqual([]);
  });

  it('NULL 字面量转 null 绑定值', () => {
    // name 用 nullable:true 的表结构，NULL 才能通过校验
    const nullable = [
      C({ name: 'id', dataType: 'bigint', nullable: false }),
      C({ name: 'name', dataType: 'varchar(64)', nullable: true }),
    ];
    const rows = [
      ['id', 'name'],
      ['1', 'NULL'],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], nullable, { hasHeader: true });
    expect(r.statements[0].params).toEqual(['1', null]);
  });

  it('类型不合法的整行剔除并报告', () => {
    const rows = [
      ['id', 'name'],
      ['not-a-number', 'a'],
      ['3', 'b'],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true });
    expect(r.insertableRows).toBe(1);
    expect(r.invalidRows).toHaveLength(1);
    expect(r.invalidRows[0].fileRow).toBe(2);
    expect(r.invalidRows[0].column).toBe('id');
    expect(r.invalidRows[0].reason).toContain('bigint');
  });

  it('0.10.0：空字段选「空串」时，可空文本列写入空串而不是 NULL', () => {
    const rows = [
      ['id', 'name'],
      ['1', ''],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true, emptyAsNull: false });
    expect(r.insertableRows).toBe(1);
    expect(r.statements[0].params).toEqual(['1', '']);
  });

  it('0.10.0：逐列解析 number/boolean 在预览与执行同一口径', () => {
    const rows = [
      ['id', 'name'],
      ['1,234', 'yes'],
    ];
    const table = [
      C({ name: 'id', dataType: 'int', nullable: false }),
      C({ name: 'name', dataType: 'varchar(8)', nullable: false }),
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], table, {
      hasHeader: true,
      parsers: ['number', 'boolean'],
    });
    expect(r.invalidRows).toEqual([]);
    expect(r.statements[0].params).toEqual(['1234', '1']);
    const preview = validatePreview(rows, ['id', 'name'], table, true, {
      parsers: ['number', 'boolean'],
    });
    expect(preview.issues).toEqual([]);
  });

  it('0.10.0：SQL 预览把参数转成字面量，且单引号转义', () => {
    const rows = [
      ['id', 'name'],
      ['1', "o'brien"],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true, withPreview: true });
    expect(r.statements[0].previewSql).toBe("INSERT INTO `db`.`t` (`id`, `name`) VALUES ('1', 'o''brien');");
  });

  it('JSON 预览区分 NULL、空串与文本标记，路径和控制符仅在预览时编码', () => {
    const values = [null, '', 'NULL', '\\N', "O'Reilly", 'C:\\a\\b', "x\\'?", 'A\r\nB', 'p\0q', '中\\🌙'];
    const rows = values.map((v) => [v]);
    const opts = { hasHeader: false, json: true };
    const preview = buildInsertBatches('db', 't', rows, ['c'], [C()], { ...opts, withPreview: true });
    const execution = buildInsertBatches('db', 't', rows, ['c'], [C()], opts);
    const expected = {
      sql: 'INSERT INTO `db`.`t` (`c`) VALUES ' + values.map(() => '(?)').join(', '),
      params: values, rowCount: values.length,
    };
    expect(execution.statements).toEqual([expected]);
    expect(preview.statements).toEqual([{
      ...expected,
      previewSql: "INSERT INTO `db`.`t` (`c`) VALUES (NULL), (''), ('NULL'), (_utf8mb4 X'5c4e'), ('O''Reilly'), " +
        "(_utf8mb4 X'433a5c615c62'), (_utf8mb4 X'785c273f'), (_utf8mb4 X'410d0a42'), " +
        "(_utf8mb4 X'700071'), (_utf8mb4 X'e4b8ad5cf09f8c99');",
    }]);
  });

  it.each([true, false])('CSV 按空值设置 %s 保留空字段规则，区分 NULL 标记与其他反斜杠文本', (emptyAsNull) => {
    const rows = [['c'], [''], [' NULL '], ['\\N'], ['\\n'], ['A\nB']];
    const plan = buildInsertBatches('db', 't', rows, ['c'], [C()], { emptyAsNull, withPreview: true });
    expect(plan.statements).toEqual([{
      sql: 'INSERT INTO `db`.`t` (`c`) VALUES (?), (?), (?), (?), (?)',
      params: [emptyAsNull ? null : '', null, null, '\\n', 'A\nB'], rowCount: 5,
      previewSql: 'INSERT INTO `db`.`t` (`c`) VALUES (' + (emptyAsNull ? 'NULL' : "''") +
        "), (NULL), (NULL), (_utf8mb4 X'5c6e'), (_utf8mb4 X'410a42');",
    }]);
  });

  it('独立加载的预览模块与导出规则逐项一致，覆盖 C0、C1、行分隔符和多字节文本', () => {
    const preview = require_('./preview-runtime.cjs') as { buildInsertBatches: typeof buildInsertBatches };
    const values = [
      ...Array.from({ length: 160 }, (_, i) => '中' + String.fromCharCode(i) + '🌙'),
      '行\u2028尾', '段\u2029尾', " O''Reilly ", "引号\\'组合", '\uFEFF', 'a\\b'.repeat(4096),
    ];
    const plan = preview.buildInsertBatches('db', 't', values.map((v) => [v]), ['c'], [C({ dataType: 'text' })],
      { hasHeader: false, json: true, withPreview: true, batchSize: 1 });
    expect(plan.statements.map((s) => s.params)).toEqual(values.map((v) => [v]));
    expect(plan.statements.map((s) => s.previewSql)).toEqual(values.map((v) =>
      'INSERT INTO `db`.`t` (`c`) VALUES (' + mysqlTextLiteral(v) + ');'));
  });

  it('NOT NULL 空值被拒', () => {
    const rows = [
      ['id', 'name'],
      ['1', ''],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true });
    expect(r.insertableRows).toBe(0);
    expect(r.invalidRows[0].reason).toContain('不允许为 NULL');
  });

  it('按 batchSize 分批', () => {
    const rows = [['id']];
    for (let i = 1; i <= 2500; i++) rows.push([String(i)]);
    const r = buildInsertBatches('db', 't', rows, ['id'], cols.slice(0, 1), { hasHeader: true, batchSize: 1000 });
    expect(r.statements).toHaveLength(3);
    expect(r.statements[0].rowCount).toBe(1000);
    expect(r.statements[2].rowCount).toBe(500);
  });

  it('重试按原顺序拆批，未映射或缺失的列不占参数，预览与执行的行界一致', () => {
    const columns = Array.from({ length: 255 }, (_, i) => C({ name: 'field' + i }));
    const mapping = [null, ...columns.map((c) => c.name), 'missing'];
    const rows = Array.from({ length: 260 }, (_, i) => ['跳过', ...columns.map(() => String(i)), '缺列']);
    const retryRows = [...rows.keys()].filter((i) => i !== 2).reverse();
    const plan = buildInsertBatches('db', 't', rows, mapping, columns, {
      hasHeader: false, batchSize: 999, withPreview: true, retryRows: [...retryRows, 0, 1000],
    });
    expect(plan.statements.map((s) => s.rowCount)).toEqual([257, 2]);
    expect(plan.statements.map((s) => s.params.length)).toEqual([65535, 510]);
    expect(plan.statements[0].params.at(-1)).toBe('257');
    expect(plan.statements[1].params[0]).toBe('258');
    expect(plan.statements[1].params.at(-1)).toBe('259');
    for (const statement of plan.statements) {
      expect(statement.sql.split('?').length - 1).toBe(statement.params.length);
      expect(statement.previewSql?.split('), (')).toHaveLength(statement.rowCount);
    }
  });

  it('65536 个参数不能同批，小批长仍优先', () => {
    const columns = Array.from({ length: 256 }, (_, i) => C({ name: 'field' + i }));
    const mapping = columns.map((c) => c.name);
    const rows = Array.from({ length: 256 }, () => mapping);
    const plan = (batchSize?: number) => buildInsertBatches('db', 't', rows, mapping, columns,
      { hasHeader: false, batchSize }).statements.map((s) => s.rowCount);
    expect(plan()).toEqual([255, 1]);
    expect(plan(128)).toEqual([128, 128]);
  });

  it('有效列为零或单行已超出绑定上限时拒绝生成语句', () => {
    for (const mapping of [[null], ['missing'], Array<string>(65536).fill('c')]) {
      expect(() => buildInsertBatches('db', 't', [['1']], mapping, [C()], { hasHeader: false })).toThrow(/导入列/);
    }
  });

  it('自增列显式给值也进列清单（导入语义：用户明确给了就写）', () => {
    const autoCols = [
      C({ name: 'id', dataType: 'bigint', autoIncrement: true, nullable: false }),
      C({ name: 'name', dataType: 'varchar(64)' }),
    ];
    const rows = [
      ['id', 'name'],
      ['10', 'x'],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], autoCols, { hasHeader: true });
    expect(r.statements[0].sql).toContain('(`id`, `name`)');
    expect(r.statements[0].params).toEqual(['10', 'x']);
  });

  it('映射为 null 的列不进 INSERT', () => {
    const rows = [
      ['id', 'junk'],
      ['1', 'zzz'],
    ];
    const r = buildInsertBatches('db', 't', rows, ['id', null], cols, { hasHeader: true });
    expect(r.statements[0].sql).toContain('(`id`)');
    expect(r.statements[0].params).toEqual(['1']);
  });
});

describe('issuesToCsv', () => {
  it('导出含表头的 CSV，含逗号的 reason 加引号', () => {
    const csv = issuesToCsv([
      { fileRow: 3, column: 'a', raw: 'x', reason: '列 a 是 bigint，但值 "x" 不是合法数值' },
    ]);
    expect(csv.split('\n')[0]).toBe('file_row,column,reason');
    expect(csv).toContain('3,a,');
  });
});

/**
 * P1-10 编码探测与解码。
 *
 * 这些断言的价值全在**边界**上：真实用户手上的 GBK 文件按 UTF-8 硬读不会报错，
 * 只会静默变成 `�`，然后一路乱码进库。所以：
 *  · 探测必须"严格"，非严格解码永远成功，探测就退化成恒 'utf8'；
 *  · BOM 必须剥掉，否则首列表头带 `\ufeff`，自动映射认不出来。
 */
describe('编码探测与解码（UTF-8 / GBK）', () => {
  it('样本截断在多字节字符中间时不会误判为 GBK', () => {
    expect(sniffEncoding(new Uint8Array([0x61, 0xe4, 0xb8]), true)).toBe('utf8');
    expect(sniffEncoding(new Uint8Array([0x61, 0xe4, 0xb8]))).toBe('gbk');
  });
  /** 「中文」的 GBK 字节（硬编码：这就是旧系统导出文件里真实出现的东西） */
  const GBK_ZHONGWEN = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4]);
  const UTF8_BOM = new Uint8Array([0xef, 0xbb, 0xbf]);

  const concat = (...parts: Uint8Array[]): Uint8Array => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };

  it('有 UTF-8 BOM → utf8（BOM 是最可靠的信号，不用猜）', () => {
    expect(sniffEncoding(concat(UTF8_BOM, new TextEncoder().encode('中文')))).toBe('utf8');
  });

  it('纯 UTF-8 中文 → utf8', () => {
    expect(sniffEncoding(new TextEncoder().encode('id,名称\n1,订单'))).toBe('utf8');
  });

  it('GBK 字节 → gbk（严格解码失败才判 gbk，不是"看着不像"）', () => {
    expect(sniffEncoding(GBK_ZHONGWEN)).toBe('gbk');
  });

  it('空文件按 utf8（空输入没有证据，别选一个更窄的编码）', () => {
    expect(sniffEncoding(new Uint8Array())).toBe('utf8');
  });

  it('按 gbk 解码得到中文原文（不是替换字符）', () => {
    expect(decodeBytes(GBK_ZHONGWEN, 'gbk')).toBe('中文');
  });

  it('🔴 解码 utf8 时剥掉 BOM —— 否则首列表头带 \\ufeff，自动映射全错', () => {
    const bytes = concat(UTF8_BOM, new TextEncoder().encode('ID,name'));
    const text = decodeBytes(bytes, 'utf8');
    expect(text).toBe('ID,name');
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
  });

  it('强制 utf8 读 GBK 文件：不抛错，但结果里没有原文（UI 靠这个现象提示换编码）', () => {
    const text = decodeBytes(GBK_ZHONGWEN, 'utf8');
    expect(text).not.toBe('中文');
  });

  it('编码字面量归一：GBK/gbk/utf-8 都收，默认 utf8', () => {
    expect(normalizeEncoding('GBK')).toBe('gbk');
    expect(normalizeEncoding(' gbk ')).toBe('gbk');
    expect(normalizeEncoding('utf-8')).toBe('utf8');
    expect(normalizeEncoding(null)).toBe('utf8');
    expect(normalizeEncoding(undefined)).toBe('utf8');
  });

  it('双实现一致：index.ts 与 runtime.cjs 的探测/解码结果相同', () => {
    expect(runtime.sniffEncoding(GBK_ZHONGWEN)).toBe(sniffEncoding(GBK_ZHONGWEN));
    expect(runtime.decodeBytes(GBK_ZHONGWEN, 'gbk')).toBe(decodeBytes(GBK_ZHONGWEN, 'gbk'));
    expect(runtime.utf8BomLength(concat(UTF8_BOM, new Uint8Array([1])))).toBe(3);
    expect(runtime.utf8BomLength(GBK_ZHONGWEN)).toBe(0);
  });
});

describe('双实现一致性（index.ts ↔ runtime.cjs）', () => {
  const cols = [
    C({ name: 'id', dataType: 'bigint', nullable: false }),
    C({ name: 'name', dataType: 'varchar(4)', nullable: false }),
  ];
  const rows = [
    ['id', 'name'],
    ['1', 'ok'],
    ['bad', '超长文本超长'],
  ];

  it('parseDelimited / buildInsertBatches 两份实现行为一致', () => {
    const text = 'a,"b,x"\n1,"has""q"';
    expect(runtime.parseDelimited(text, ',')).toEqual(parseDelimited(text, ','));
    expect(runtime.stripBom('\ufeffx')).toBe(stripBom('\ufeffx'));
    expect(runtime.sniffDelimiter('a,b\tc')).toBe(sniffDelimiter('a,b\tc'));

    const viaRuntime = runtime.buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true });
    const viaEsm = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true });
    expect(viaRuntime).toEqual(viaEsm);
    // 行为抽查：1 行有效；bad 行报 id 非法 + name 超长 2 个 issue
    expect(viaRuntime.insertableRows).toBe(1);
    expect(viaRuntime.invalidRows.length).toBe(2);
    expect(viaRuntime.invalidRows.map((x: { column: string }) => x.column).sort()).toEqual(['id', 'name']);
  });

  it('guessMapping / cellTextToValue 两份实现行为一致', () => {
    const g1 = runtime.guessMapping(['ID', 'x'], cols);
    const g2 = guessMapping(['ID', 'x'], cols);
    expect(g1).toEqual(g2);
    expect(runtime.cellTextToValue('NULL')).toBe(cellTextToValue('NULL'));
    expect(runtime.cellTextToValue('val')).toBe(cellTextToValue('val'));
  });

  it('normalizeJsonRows / jsonCellText / filterRetryRows 两份实现行为一致（E3/E5）', () => {
    const parsed = [{ b: 1, a: 'x' }, { a: 'y', c: true }];
    expect(runtime.normalizeJsonRows(parsed)).toEqual(normalizeJsonRows(parsed));
    expect(runtime.jsonCellText(null)).toBe(jsonCellText(null));
    expect(runtime.filterRetryRows(5, [3, 1, 9])).toEqual(filterRetryRows(5, [3, 1, 9]));
  });
});

describe('normalizeJsonRows（E3）', () => {
  it('对象数组 → 行 + 稳定键序（首对象键序优先，新键按出现顺序追加）', () => {
    const r = normalizeJsonRows([{ b: 1, a: 'x' }, { a: 'y', c: true }, { d: null }]);
    expect(r.keys).toEqual(['b', 'a', 'c', 'd']);
    expect(r.rows).toHaveLength(3);
    expect(r.rows[0]).toEqual({ b: 1, a: 'x' });
  });

  it('单对象包成 [obj]', () => {
    const r = normalizeJsonRows({ id: 1 });
    expect(r.keys).toEqual(['id']);
    expect(r.rows).toEqual([{ id: 1 }]);
  });

  it('顶层非对象/数组 → 抛中文错误', () => {
    expect(() => normalizeJsonRows(42)).toThrow(/对象/);
    expect(() => normalizeJsonRows('str')).toThrow(/对象/);
    expect(() => normalizeJsonRows(null)).toThrow(/对象/);
  });

  it('空数组 → 抛错', () => {
    expect(() => normalizeJsonRows([])).toThrow(/为空/);
  });

  it('数组混入非对象项 → 抛错并指明位置', () => {
    expect(() => normalizeJsonRows([{ a: 1 }, 'oops'])).toThrow(/第 2 项/);
    expect(() => normalizeJsonRows([[1, 2]])).toThrow(/第 1 项/);
  });

  it('🔴 键序前缀性质：子集（peek 前 N 项）键序必须是全量键序的前缀（映射不错位的根基）', () => {
    const full = [{ a: 1, b: 2 }, { c: 3 }, { b: 4, d: 5 }, { e: 6 }];
    const all = normalizeJsonRows(full).keys;
    const head = normalizeJsonRows(full.slice(0, 2)).keys;
    expect(all.slice(0, head.length)).toEqual(head);
  });
});

describe('jsonCellText（E3）', () => {
  it('保留原生 null，缺失字段按 null 处理', () => {
    expect(jsonCellText(null)).toBeNull();
    expect(jsonCellText(undefined)).toBeNull();
  });
  it('字符串原样、数字/布尔转字符串', () => {
    expect(jsonCellText('hi')).toBe('hi');
    expect(jsonCellText(12)).toBe('12');
    expect(jsonCellText(true)).toBe('true');
  });
  it('嵌套对象/数组保真为 JSON 文本', () => {
    expect(jsonCellText({ a: 1 })).toBe('{"a":1}');
    expect(jsonCellText([1, 'x'])).toBe('[1,"x"]');
  });
});

describe('filterRetryRows（E5）', () => {
  it('去重 + 升序', () => {
    expect(filterRetryRows(10, [5, 1, 5, 3])).toEqual([1, 3, 5]);
  });
  it('越界与负数忽略', () => {
    expect(filterRetryRows(3, [-1, 0, 2, 3, 99])).toEqual([0, 2]);
  });
  it('非整数忽略；非数组入参返回空', () => {
    expect(filterRetryRows(5, [1.5, Number.NaN, '2', 4])).toEqual([4]);
    expect(filterRetryRows(5, null)).toEqual([]);
    expect(filterRetryRows(5, undefined)).toEqual([]);
    expect(filterRetryRows(5, [])).toEqual([]);
  });
});

describe('buildInsertBatches 的 retryRows 选项（E5）', () => {
  const cols = [
    C({ name: 'id', dataType: 'bigint', nullable: false }),
    C({ name: 'name', dataType: 'varchar(64)', nullable: true }),
  ];
  const rows = [
    ['id', 'name'], // 表头（fileRow 1）
    ['1', 'a'], // ri 0 → fileRow 2
    ['bad', 'b'], // ri 1 → fileRow 3（id 非法）
    ['3', 'c'], // ri 2 → fileRow 4
  ];

  it('只处理指定 0 基数据行，fileRow 仍按原始行号报告', () => {
    const r = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, {
      hasHeader: true,
      retryRows: [1, 2],
    });
    expect(r.totalRows).toBe(3); // 数据行总数仍是全量口径
    expect(r.insertableRows).toBe(1); // ri 2 有效，ri 1 仍非法
    expect(r.statements[0].params).toEqual(['3', 'c']);
    expect(r.invalidRows).toHaveLength(1);
    expect(r.invalidRows[0].fileRow).toBe(3); // 原始行号，不是重跑批次内的位置
  });

  it('空数组不处理任何行；缺省处理全部行', () => {
    const none = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true, retryRows: [] });
    expect(none.insertableRows).toBe(0);
    const def = buildInsertBatches('db', 't', rows, ['id', 'name'], cols, { hasHeader: true });
    expect(def.insertableRows).toBe(2);
  });

  it('json 语义（hasHeader:false）：0 基下标直接对齐数据行', () => {
    const jsonRows = [
      ['1', 'a'],
      ['bad', 'b'],
      ['3', 'c'],
    ];
    const r = buildInsertBatches('db', 't', jsonRows, ['id', 'name'], cols, {
      hasHeader: false,
      retryRows: [0, 1],
    });
    expect(r.insertableRows).toBe(1);
    expect(r.statements[0].params).toEqual(['1', 'a']);
    expect(r.invalidRows[0].fileRow).toBe(2); // 无表头：fileRow = ri + 1
  });
});

// ---------- 运行 SQL 脚本：流式语句分割（createStatementSplitter） ----------

import { createStatementSplitter, classifyScriptStatement } from './index.js';

/** 按给定块大小流式喂入，产出 [sql, 起始行] */
function splitScript(text: string, chunkSize: number, splitterFn: typeof createStatementSplitter = createStatementSplitter): [string, number][] {
  const out: [string, number][] = [];
  const sp = splitterFn((sql, line) => out.push([sql, line]));
  for (let i = 0; i < text.length; i += chunkSize) sp.push(text.slice(i, i + chunkSize));
  sp.flush();
  return out;
}

describe('createStatementSplitter', () => {
  const runtimeSplit = runtime.createStatementSplitter as typeof createStatementSplitter;

  // 🔴 漂移防线：ESM 出口与 runtime.cjs 行为一致（逐字符喂入是最严格的跨块检验）
  it('runtime.cjs 与 index.ts 逐字符喂入结果一致', () => {
    const text = "INSERT INTO t VALUES ('a;b', 1);\nUPDATE x SET y=2;\n";
    expect(splitScript(text, 1)).toEqual(splitScript(text, 1, runtimeSplit));
  });

  it('基础多语句分割；引号内分号不分割', () => {
    const text = "INSERT INTO t VALUES ('a;b', 1);\nUPDATE x SET y=2;\n";
    expect(splitScript(text, 100)).toEqual([
      ["INSERT INTO t VALUES ('a;b', 1)", 1],
      ['UPDATE x SET y=2', 2],
    ]);
    expect(splitScript(text, 1)).toEqual(splitScript(text, 100));
  });

  it('行注释（-- 与 #）与块注释内的分号不分割', () => {
    const text = '-- comment ; with semi\n# hash ; too\nSELECT 1--2; /* blk ; */ SELECT 9;';
    expect(splitScript(text, 1000)).toEqual([
      ['SELECT 1--2', 3], // 1--2 是双负号表达式，不是注释
      ['SELECT 9', 3],
    ]);
    expect(splitScript(text, 1)).toEqual(splitScript(text, 1000));
  });

  it('双减号后所有 ASCII 空白及控制字符均开启行注释，跨块时仍保留有效语句和行号', () => {
    for (const code of [...Array.from({ length: 33 }, (_, i) => i), 127]) {
      const comment = code === 10 ? '--\n' : '--' + String.fromCharCode(code) + ' note; SELECT 90; $$\r\n';
      const sql = comment + 'SELECT 2 AS n ' + comment + ';\nDELIMITER $$\n' + comment +
        'SELECT 3$$\nDELIMITER ;\nSELECT 4;--';
      const expected = [['SELECT 2 AS n', 2], ['SELECT 3', 6], ['SELECT 4', 8]];
      for (const size of [1, 2, 3, 7, 19, sql.length]) {
        expect(splitScript(sql, size), '字符 ' + code + '，分块 ' + size).toEqual(expected);
      }
    }
  });

  it('双减号跨任意切点的注释不能拆出额外语句，真正文件结尾的双减号也作注释', () => {
    const sql = 'SELECT 2 AS n --\f note; SELECT 90; \n;\nSELECT 3;--';
    for (let cut = 0; cut <= sql.length; cut++) {
      const out: [string, number][] = [];
      const splitter = runtimeSplit((text, line) => out.push([text, line]));
      splitter.push(sql.slice(0, cut));
      splitter.push('');
      splitter.push(sql.slice(cut));
      splitter.flush();
      expect(out, '切点 ' + cut).toEqual([['SELECT 2 AS n', 1], ['SELECT 3', 3]]);
    }
    expect(splitScript('--', 1)).toEqual([]);
    expect(splitScript('SELECT 1--', 1)).toEqual([['SELECT 1', 1]]);
  });

  it('双减号在算式、引号和需保留的注释中维持原文，普通空白判断不扩展至非 ASCII', () => {
    const statements = ['SELECT 2--1', 'SELECT 2--a', 'SELECT 2--\u00a0a', 'SELECT 2--\u0080a',
      'SELECT \'--\f;\' AS "--\u007f;", `--\t;`', 'SELECT /*+ --\f; */ 3', '/*!80000 SELECT 4 --\f; */'];
    const sql = statements.join(';\n') + ';';
    for (const size of [1, 2, 5, 64, sql.length]) {
      expect(splitScript(sql, size)).toEqual(statements.map((text, i) => [text, i + 1]));
    }
  });

  it('条件注释 /*!nnnn ...*/ 是语句内容（mysqldump 头部依赖）', () => {
    const text = '/*!40101 SET NAMES utf8 */;';
    expect(splitScript(text, 100)).toEqual([['/*!40101 SET NAMES utf8 */', 1]]);
    expect(splitScript(text, 1)).toEqual(splitScript(text, 100));
  });

  it('优化器提示保留原文，普通块注释分隔前后词元', () => {
    const text = 'INSERT /*+ SET_VAR(foreign_key_checks=OFF) */ INTO t (a) VALUES (1);\nSELECT/*说明*/1;';
    const expected = [['INSERT /*+ SET_VAR(foreign_key_checks=OFF) */ INTO t (a) VALUES (1)', 1], ['SELECT 1', 2]];
    expect(splitScript(text, 100)).toEqual(expected);
    expect(splitScript(text, 1)).toEqual(expected);
  });

  it('DELIMITER 指令改写分隔符（存储过程脚本）；行中 DELIMITER 不是指令', () => {
    const text = 'DELIMITER $$\nCREATE PROCEDURE p() BEGIN SELECT 1; END$$\nDELIMITER ;\nSELECT 2;\n';
    expect(splitScript(text, 1000)).toEqual([
      ['CREATE PROCEDURE p() BEGIN SELECT 1; END', 2],
      ['SELECT 2', 4],
    ]);
    expect(splitScript(text, 1)).toEqual(splitScript(text, 1000));
    // mysql CLI 语义：DELIMITER 必须独立成行
    const mid = 'SELECT 1//DELIMITER ;\nSELECT 2;';
    expect(splitScript(mid, 5)).toEqual([
      ['SELECT 1//DELIMITER', 1],
      ['SELECT 2', 2],
    ]);
  });

  it('跨过旧检测窗口的前导、间隔与尾部空白不推迟完整语句，任意切块保留行号', () => {
    for (const ending of ['\n', '\r\n']) {
      const pad = ' \t'.repeat(55);
      const script = [pad + 'dElImItEr' + pad + '//' + pad, "SELECT 'a//b'//", '-- skip //',
        'SELECT 2//', '\tDELIMITER' + pad + ';' + pad, 'SELECT 3;'].join(ending);
      for (const size of [1, 2, 9, 53, 63, 64, 65, 256, script.length]) {
        const got: [string, number][] = [];
        const sp = createStatementSplitter((sql, line) => got.push([sql, line]));
        for (let i = 0; i < script.length; i += size) sp.push(script.slice(i, i + size));
        expect(got, '分块 ' + size).toEqual([["SELECT 'a//b'", 2], ['SELECT 2', 4], ['SELECT 3', 6]]);
        expect(sp.hasDelimiter).toBe(true);
        expect(sp.delimiter).toBe(';');
        sp.flush();
        expect(got).toHaveLength(3);
      }
    }
  });

  it.each(["'", '"', '`'])('DELIMITER 参数支持成对的 %s，保留语句内的同名分隔符和起始行', quote => {
    for (const delimiter of ['//', '$$', ';;', '###', ']-', 'END!']) {
      const head = "SELECT 'value " + delimiter + "' AS `id" + delimiter + "`";
      const command = '  DeLimItEr\t' + quote + delimiter + quote + ' '.repeat(73);
      const sql = [command, '/* ' + delimiter + ' */', head + delimiter, 'SELECT 2' + delimiter,
        'DELIMITER ' + quote + ';' + quote, 'SELECT 3;'].join('\r\n');
      for (const size of [1, 2, 5, 11, 53, sql.length]) {
        const got: [string, number][] = [];
        const sp = createStatementSplitter((text, line) => got.push([text, line]));
        for (let i = 0; i < sql.length; i += size) sp.push(sql.slice(i, i + size));
        expect(got).toEqual([[head, 3], ['SELECT 2', 4], ['SELECT 3', 6]]);
        expect(sp.hasDelimiter).toBe(true);
        expect(sp.delimiter).toBe(';');
        sp.flush();
        expect(got).toHaveLength(3);
      }
    }
  });

  it('外层引号不计入 256 个 UTF-16 单元，末行只在结束时确认指令', () => {
    const marker = 'a'.repeat(254) + '𠀀';
    const sp = createStatementSplitter(() => { throw new Error('不应产出语句'); });
    for (const ch of ('DELIMITER "' + marker + '"').split('')) sp.push(ch);
    expect(sp.hasDelimiter).toBe(false);
    sp.flush();
    expect(sp.delimiter).toBe(marker);
    expect(sp.hasDelimiter).toBe(true);
    expect(() => splitScript('DELIMITER "' + marker + 'x"', 1)).toThrow(/第 1 行.*DELIMITER.*256/);
  });

  it.each(["''", '"', '`$$', "'bad\"", 'a"b', '`x`y', "'a''b'", "' a'", '"x\t"', "a'"])(
    '无效参数 %s 在本行停止，保留已完成语句，不能吞后文或产生剩余语句', bad => {
      for (const suffix of ['', '\nSELECT 2//\nSELECT 3//']) {
        const calls: string[] = [];
        const sp = createStatementSplitter(sql => calls.push(sql));
        sp.push('DELIMITER //\nSELECT 1//\n');
        const read = () => {
          for (const ch of 'DELIMITER ' + bad + suffix) sp.push(ch);
          sp.flush();
        };
        expect(read).toThrow(/第 3 行.*DELIMITER/);
        expect(sp.delimiter).toBe('//');
        sp.flush();
        expect(calls).toEqual(['SELECT 1']);
      }
    },
  );

  it('8 MiB 指令间隔与尾部空白跨块后，逐批回调而不累积后续脚本', () => {
    const block = ' \t'.repeat(128 * 1024);
    let count = 0;
    const sp = createStatementSplitter(() => { count++; });
    sp.push('DELIMITER');
    for (let i = 0; i < 16; i++) sp.push(block);
    sp.push('$$');
    for (let i = 0; i < 16; i++) sp.push(block);
    expect(sp.hasDelimiter).toBe(false);
    sp.push('\r\n');
    expect(sp.delimiter).toBe('$$');
    for (let i = 1; i <= 8; i++) {
      sp.push('SELECT 1$$\n'.repeat(1000));
      expect(count).toBe(1000 * i);
    }
    sp.flush();
    expect(count).toBe(8000);
  });

  it('完整指令参数可达 256 个 UTF-16 单元，不会把块末或第 64 个字符当作参数结束', () => {
    const marker = 'q'.repeat(254) + '𠀀';
    const commands: [string, number][] = [];
    const sp = createStatementSplitter((sql, line) => commands.push([sql, line]));
    const input = 'DELIMITER ' + marker + '\nSELECT 1' + marker + '\nDELIMITER ' + '\t'.repeat(100) + ';';
    for (const ch of input.split('')) sp.push(ch);
    expect(sp.delimiter).toBe(marker);
    expect(commands).toEqual([['SELECT 1', 2]]);
    sp.flush();
    expect(sp.delimiter).toBe(';');
  });

  it.each([
    ['DELIMITER', /缺少/],
    ['DELIMITER \t \r\n', /缺少/],
    ['DELIMITER $$' + ' '.repeat(128) + 'private\n', /多余|一个/],
    ['DELIMITER ' + 'x'.repeat(255) + '𠀀', /256/],
  ] as const)('不完整或超界指令不切换、不发往执行端，报错只含位置和原因（%s）', (bad, reason) => {
    const commands: string[] = [];
    const sp = createStatementSplitter(sql => commands.push(sql));
    sp.push('SELECT 1;\r\n-- skip\r\n  ');
    const read = () => {
      for (const ch of bad) sp.push(ch);
      sp.flush();
    };
    expect(read).toThrow(new RegExp('第 3 行.*DELIMITER.*(' + reason.source + ')'));
    expect(sp.delimiter).toBe(';');
    expect(sp.hasDelimiter).toBe(false);
    sp.flush();
    expect(() => sp.push('SELECT 2;')).toThrow('已结束');
    expect(commands).toEqual(['SELECT 1']);
  });

  it('实际接受完整指令才记录 DELIMITER，恢复默认分隔符和重复 flush 不丢记录', () => {
    const statements: [string, number][] = [];
    const sp = createStatementSplitter((sql, line) => statements.push([sql, line]));
    expect(sp.hasDelimiter).toBe(false);
    sp.push('  DeLimItEr /');
    expect(sp.hasDelimiter).toBe(false);
    sp.push('/\r\nSELECT 1//\r\n');
    expect(sp.hasDelimiter).toBe(true);
    expect(sp.delimiter).toBe('//');
    sp.push('DELIMITER ;\r\nSELECT 2;');
    sp.flush();
    sp.flush();
    expect(sp.delimiter).toBe(';');
    expect(sp.hasDelimiter).toBe(true);
    expect(statements).toEqual([['SELECT 1', 2], ['SELECT 2', 4]]);
  });

  it.each([
    ['DELIMITER ;', true],
    ['\tdELimiter $$\nDELIMITER ;', true],
    ['SELECT 1;\nDELIMITER //', true],
    ['-- DELIMITER $$\r\n# DELIMITER ;\r\n/*\nDELIMITER //\n*/', false],
    ["SELECT 'line\nDELIMITER //\nend',\n`A\nDELIMITER !!\nB`;", false],
    ['SELECT "line\nDELIMITER $$\nend";', false],
    ['DELIMITERfalse //\nSELECT 1;', false],
    ['SELECT 1; DELIMITER //\nSELECT 2;', false],
    ['SELECT\n2; DELIMITER //\nSELECT 7;', false],
    ['SELECT\nDELIMITER //\nFROM t;', false],
  ] as const)('任意分块后按指令位置报告 %s', (sql, expected) => {
    for (let cut = 0; cut <= sql.length; cut++) {
      const sp = runtimeSplit(() => {});
      sp.push(sql.slice(0, cut));
      sp.push(sql.slice(cut));
      sp.flush();
      expect(sp.hasDelimiter, '切点 ' + cut).toBe(expected);
    }
  });

  it.each([
    ['//', '/*', '*/'], ['///', '/*', '*/'], ['//;', '/*', '*/'],
    ['-!-', '-- ', ''], ['-!-', '--\f', ''], ['##!', '#', ''],
  ])('分隔符 %s 与注释 %s 仅首字符相同，任意切点均不能产出注释内语句', (delimiter, start, end) => {
    const second = "SELECT '" + delimiter + "' AS value";
    const sql = ['DELIMITER ' + delimiter, 'SELECT 1' + delimiter,
      start + ' 说明 ' + delimiter + ' SELECT 99' + delimiter + end,
      second + delimiter, 'DELIMITER ;', 'SELECT 3;'].join('\r\n');
    const expected = [['SELECT 1', 2], [second, 4], ['SELECT 3', 6]];
    expect(splitScript(sql, 1)).toEqual(expected);
    for (let cut = 0; cut <= sql.length; cut++) {
      const out: [string, number][] = [];
      const splitter = runtimeSplit((text, line) => out.push([text, line]));
      splitter.push(sql.slice(0, cut));
      splitter.push(sql.slice(cut));
      splitter.flush();
      expect(out, '切点 ' + cut).toEqual(expected);
      expect(splitter.delimiter).toBe(';');
    }
  });

  it('以斜线开头的分隔符保留提示、版本注释、除法与普通注释前后的词元边界', () => {
    const hint = "SELECT /*+ SET_VAR(a='//') */ 12/3";
    const version = "/*!80000 SELECT '//' */";
    const sql = ['DELIMITER //', hint + '//', version + '//', 'SELECT/* 忽略 // */4//', 'SELECT 5/'].join('\n');
    for (const size of [1, 2, 3, 11, sql.length]) {
      expect(splitScript(sql, size)).toEqual([[hint, 2], [version, 3], ['SELECT 4', 4], ['SELECT 5/', 5]]);
    }
  });

  it.each(['--', '##', '/*', ';;', '$$'])('完整分隔符 %s 优先匹配，字符串和重置后原分号不受影响', delimiter => {
    const first = "SELECT '" + delimiter + "'";
    const sql = ['DELIMITER ' + delimiter, first + delimiter + ' SELECT 2' + delimiter, 'DELIMITER ;', 'SELECT 2--1;'].join('\n');
    for (const size of [1, 2, 5, sql.length]) {
      expect(splitScript(sql, size)).toEqual([[first, 2], ['SELECT 2', 2], ['SELECT 2--1', 4]]);
    }
  });

  it('字符串转义：双写引号与反斜杠转义；反引号内只有双写转义', () => {
    expect(splitScript("SELECT 'x''y';", 1)).toEqual([["SELECT 'x''y'", 1]]);
    expect(splitScript("SELECT 'a\\'b;c';", 1)).toEqual([["SELECT 'a\\'b;c'", 1]]);
    expect(splitScript('SELECT `a``b` FROM `t;x`;', 4)).toEqual([['SELECT `a``b` FROM `t;x`', 1]]);
  });

  it('语句起始行号跨注释与空行仍准确；CRLF 行尾', () => {
    const text = '-- header\n\nCREATE TABLE a(\n  id INT\n);\nINSERT INTO a VALUES (1);';
    expect(splitScript(text, 7)).toEqual([
      ['CREATE TABLE a(\n  id INT\n)', 3],
      ['INSERT INTO a VALUES (1)', 6],
    ]);
    expect(splitScript('SELECT 1;\r\nSELECT 2;\r\n', 3)).toEqual([
      ['SELECT 1', 1],
      ['SELECT 2', 2],
    ]);
  });

  it('流式跨块安全：任意块大小结果一致（引号/注释/多字符分隔符）', () => {
    const text = 'DELIMITER //\r\nSELECT 1//\r\nDELIMITER ;\r\nSELECT 2;';
    for (const size of [1, 2, 3, 5, 7, 11, 1000]) {
      expect(splitScript(text, size)).toEqual([
        ['SELECT 1', 2],
        ['SELECT 2', 4],
      ]);
    }
  });

  it.each([
    ["'", '单引号'], ['"', '双引号'], ['`', '反引号'],
    ['/*', '块注释'], ['/*!', '条件注释'], ['/*+', '优化器提示'],
  ])('%s 未闭合时在任意切分点均报告起始行，不输出残文', (start, kind) => {
    const text = 'DELIMITER //\r\nSELECT 1//\r\nSELECT 2\r\n  ' + start + 'private;\r\nSELECT 3//';
    for (let cut = 0; cut <= text.length; cut++) {
      const out: [string, number][] = [];
      const sp = createStatementSplitter((sql, line) => out.push([sql, line]));
      sp.push(text.slice(0, cut));
      sp.push(text.slice(cut));
      expect(() => sp.flush()).toThrow(new RegExp('第 4 行.*' + kind + '.*未闭合'));
      sp.flush();
      expect(out).toEqual([['SELECT 1', 2]]);
      expect(() => sp.push('SELECT 4//')).toThrow('已结束');
    }
  });

  it('文件尾只有起始符、双写转义或转义前缀也不能当作闭合', () => {
    for (const tail of ["'", "'x''", "'x\\", "'x\\'", '"x""', '`x``', '/*', '/*!', '/*+', '/* note*']) {
      expect(() => splitScript('SELECT 1;\n' + tail, 1)).toThrow(/第 2 行.*未闭合/);
    }
  });

  it('文件尾闭合的引号、注释和无需换行的行注释允许正常结束', () => {
    for (const value of ["'a''b'", "'a\\'b'", '"a""b"', '"a\\"b"', '`a``b`', '/*!80000 1 */', '/*+ H */ 1']) {
      const text = 'SELECT ' + value;
      expect(splitScript(text, 1)).toEqual([[text, 1]]);
    }
    for (const note of ['--', '-- /*', '# "', '/* ` */']) {
      expect(splitScript('SELECT 1 ' + note, 1)).toEqual([['SELECT 1', 1]]);
    }
  });

  it('残余语句（无结尾分隔符）在 flush 产出；纯空白/注释不产出', () => {
    expect(splitScript('SELECT 1', 3)).toEqual([['SELECT 1', 1]]);
    expect(splitScript(';;\n  ;\n', 5)).toEqual([]);
    expect(splitScript('-- only comment\n', 5)).toEqual([]);
  });

  it('mysqldump 风格片段端到端', () => {
    const dump = '-- MySQL dump 10.13\n/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;\nCREATE TABLE `t` (\n  `id` int NOT NULL\n) ENGINE=InnoDB;\nINSERT INTO `t` VALUES (1),(2);\n';
    expect(splitScript(dump, 29)).toEqual([
      ['/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */', 2],
      ['CREATE TABLE `t` (\n  `id` int NOT NULL\n) ENGINE=InnoDB', 3],
      ['INSERT INTO `t` VALUES (1),(2)', 6],
    ]);
  });
});

describe('classifyScriptStatement', () => {
  it('按首词分类；条件注释前缀剥掉再判', () => {
    expect(classifyScriptStatement('/*!40101 SET NAMES utf8 */')).toBe('session');
    expect(classifyScriptStatement('SET NAMES utf8mb4')).toBe('session');
    expect(classifyScriptStatement('USE mydb')).toBe('session');
    expect(classifyScriptStatement('SELECT 1')).toBe('session');
    expect(classifyScriptStatement('CREATE TABLE a (id INT)')).toBe('ddl');
    expect(classifyScriptStatement('DROP TABLE a')).toBe('ddl');
    expect(classifyScriptStatement('TRUNCATE TABLE a')).toBe('ddl');
    expect(classifyScriptStatement('INSERT INTO a VALUES (1)')).toBe('dml');
    expect(classifyScriptStatement('UPDATE a SET x=1')).toBe('dml');
    expect(classifyScriptStatement('DELETE FROM a')).toBe('dml');
  });

  it('DROP DATABASE 单独成类（触发第三层确认）', () => {
    expect(classifyScriptStatement('DROP DATABASE foo')).toBe('drop-db');
    expect(classifyScriptStatement('drop schema `foo`')).toBe('drop-db');
  });

  it('版本指令可在首词、词间或其中一个版本分支出现，字面文本维持原类别', () => {
    expect(classifyScriptStatement('/*!80000 DROP */ /*!80001 SCHEMA */ isolated_fixture')).toBe('drop-db');
    expect(classifyScriptStatement('DROP /*!90000 TABLE */ /*!80000 DATABASE */ isolated_fixture')).toBe('drop-db');
    expect(classifyScriptStatement("SELECT 'DROP /*!80000 SCHEMA */ isolated_fixture'")).toBe('session');
    expect(classifyScriptStatement("DROP TABLE `identifier /*!80000 SCHEMA */`")).toBe('ddl');
  });
});
