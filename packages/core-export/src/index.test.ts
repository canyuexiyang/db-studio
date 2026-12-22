import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  ExportTask,
  sanitizeCell,
  dateToExcelSerial,
  columnName,
  csvRow,
  makeCsvCellWriter,
  makePgCsvCellWriter,
  mysqlTextLiteral,
  pgTextLiteral,
  excelWriterOptions,
  markdownEscapeCell,
  markdownCellText,
  makeMarkdownCellWriter,
  toMarkdownTable,
  XLSX_MAX_CELL_CHARS,
} from './index.js';

describe('PostgreSQL 文本字面量不依赖 standard_conforming_strings', () => {
  it('普通单引号双写，保留空串、真实替换字符、补充平面字符与前后空格', () => {
    expect(pgTextLiteral('')).toBe("''");
    expect(pgTextLiteral(" O'Neill�🌙 ")).toBe("' O''Neill�🌙 '");
    expect(pgTextLiteral('NULL')).toBe("'NULL'");
  });

  it('真实控制字符与反斜杠开头的普通文本互不混淆', () => {
    expect(pgTextLiteral("a\\n\\'b\n\t\r\\")).toBe(String.raw`E'a\\n\\''b\u000a\u0009\u000d\\'`);
    for (const code of [...Array.from({ length: 159 }, (_, i) => i + 1), 0x2028, 0x2029]) {
      const character = String.fromCodePoint(code);
      if (code < 32 || code >= 127) {
        expect(pgTextLiteral(character)).toBe("E'\\u" + code.toString(16).padStart(4, '0') + "'");
      } else if (character === '\\') {
        expect(pgTextLiteral(character)).toBe("E'\\\\'");
      } else {
        expect(pgTextLiteral(character)).toBe(character === "'" ? "''''" : "'" + character + "'");
      }
    }
  });

  it.each(['\0', '\ud800', '\udfff'])('拒绝不可表示的字符 %j，不泄露内容', value => {
    expect(() => pgTextLiteral('机密' + value)).toThrow(/PostgreSQL/);
    expect(() => pgTextLiteral('机密' + value)).not.toThrow(/机密/);
  });
});

describe('MySQL 文本字面量在两种反斜杠模式下都能还原', () => {
  it('普通文本只双写单引号，保留空串、空格、问号和补充平面字符', () => {
    expect(mysqlTextLiteral('')).toBe("''");
    expect(mysqlTextLiteral(" O'Reilly'?中文🌙 ")).toBe("' O''Reilly''?中文🌙 '");
    expect(mysqlTextLiteral('NULL')).toBe("'NULL'");
  });

  it.each(['\\', '\0', '\b', '\t', '\n', '\r', '\x1a', '\x1f', '\x7f', '\u0085', '\u2028', '\u2029'])(
    '特殊字符 %j 连同整个文本按 UTF-8 编码为小写十六进制字面量', separator => {
      const text = "首'🌙" + separator + "𠮷'尾";
      expect(mysqlTextLiteral(text)).toBe("_utf8mb4 X'" + Buffer.from(text).toString('hex') + "'");
    },
  );
});

describe('sanitizeCell（PRD Q6：超长文本与非法字符）', () => {
  it('剔除 XML 禁用字符和孤立代理项，保留合法补充平面、空白和替换字符', () => {
    const valid = '字\t\n\r�\u{10000}\u{1fffe}\u{10ffff}';
    expect(sanitizeCell(valid)).toEqual({ value: valid, truncated: false });
    expect(sanitizeCell('a\x7fb')).toEqual({ value: 'ab', truncated: true });
    expect(sanitizeCell('\ud800' + valid + '\udfff\ufffe\uffff')).toEqual({ value: valid, truncated: true });
  });

  it('先清理再按 UTF-16 容量截断，末尾仅余一个单元时不保留半个补充字符', () => {
    const prefix = '长'.repeat(32_765);
    expect(sanitizeCell(prefix + '𠀀')).toEqual({ value: prefix + '𠀀', truncated: false });
    expect(sanitizeCell('\uffff' + prefix + '𠀀x')).toEqual({ value: prefix + '𠀀', truncated: true });
    expect(sanitizeCell(prefix + '文𠀀x')).toEqual({ value: prefix + '文', truncated: true });
  });

  it('超长文本截断到 32767 并标记 truncated', () => {
    const long = 'x'.repeat(XLSX_MAX_CELL_CHARS + 500);
    const r = sanitizeCell(long);
    expect(String(r.value).length).toBe(XLSX_MAX_CELL_CHARS);
    expect(r.truncated).toBe(true);
  });

  it('未超长不截断', () => {
    const r = sanitizeCell('hello');
    expect(r.value).toBe('hello');
    expect(r.truncated).toBe(false);
  });

  it('清除 XML 非法控制字符（否则 xlsx 损坏打不开）', () => {
    const evil = 'a\x00b\x08c\x0Bd\x1Fe';
    const r = sanitizeCell(evil);
    expect(r.value).toBe('abcde');
    expect(r.truncated).toBe(true); // 有清理发生
  });

  it('保留合法空白（Tab/LF/CR 是 XML 合法字符）', () => {
    const r = sanitizeCell('a\tb\nc\rd');
    expect(r.value).toBe('a\tb\nc\rd');
  });

  it('数字/布尔/Date 原样保留（不能被字符串化）', () => {
    expect(sanitizeCell(42).value).toBe(42);
    expect(sanitizeCell(0).value).toBe(0);
    expect(sanitizeCell(true).value).toBe(true);
    expect(sanitizeCell(false).value).toBe(false);
    const d = new Date();
    expect(sanitizeCell(d).value).toBe(d);
  });

  it('null/undefined → null（空单元格）', () => {
    expect(sanitizeCell(null).value).toBeNull();
    expect(sanitizeCell(undefined).value).toBeNull();
  });

  it('NaN/Infinity 转字符串（Excel 无法表示）', () => {
    expect(sanitizeCell(NaN).value).toBe('NaN');
    expect(sanitizeCell(Infinity).value).toBe('Infinity');
  });
});

describe('dateToExcelSerial', () => {
  it('1899-12-30 是 0', () => {
    expect(dateToExcelSerial(new Date(Date.UTC(1899, 11, 30)))).toBe(0);
  });

  it('1900-01-01 是 2', () => {
    expect(dateToExcelSerial(new Date(Date.UTC(1900, 0, 1)))).toBe(2);
  });

  it('2020-01-01 是 43831', () => {
    expect(Math.round(dateToExcelSerial(new Date(Date.UTC(2020, 0, 1))))).toBe(43831);
  });
});

describe('columnName（A1 列名）', () => {
  it('0-25 → A-Z', () => {
    expect(columnName(0)).toBe('A');
    expect(columnName(25)).toBe('Z');
  });

  it('26+ 进位', () => {
    expect(columnName(26)).toBe('AA');
    expect(columnName(27)).toBe('AB');
    expect(columnName(51)).toBe('AZ');
    expect(columnName(52)).toBe('BA');
  });

  it('三位数', () => {
    expect(columnName(701)).toBe('ZZ');
    expect(columnName(702)).toBe('AAA');
  });
});

describe('csvRow（RFC 4180）', () => {
  it.each([
    [',', '空,值', '"空,值"'],
    [';', '空,值', '空,值'],
    [';', '缺;"失"', '"缺;""失"""'],
    ['\t', 'a\tb', '"a\tb"'],
    ['|', '未|填', '"未|填"'],
    [',', '"', '""""'],
    [',', 'a\rb\nc\r\nd', '"a\rb\nc\r\nd"'],
    [',', '\\N', '\\N'],
    [',', '', ''],
  ])('自定义 NULL 文本按当前分隔符转义（%j，%j）', (delimiter, nullText, expected) => {
    const write = makeCsvCellWriter(delimiter, nullText);
    expect([null, undefined, nullText, '', false, 0].map(write)).toEqual([expected, expected, expected, '', 'false', '0']);
  });

  it('普通值逗号连接', () => {
    expect(csvRow([1, 'a', true])).toBe('1,a,true');
  });

  it('含逗号加引号', () => {
    expect(csvRow(['a,b'])).toBe('"a,b"');
  });

  it('含引号转义为双引号', () => {
    expect(csvRow(['say "hi"'])).toBe('"say ""hi"""');
  });

  it('含换行加引号', () => {
    expect(csvRow(['a\nb'])).toBe('"a\nb"');
  });

  it('null → 空', () => {
    expect(csvRow([null, undefined, 'x'])).toBe(',,x');
  });

  it('Date 转 ISO', () => {
    const d = new Date(Date.UTC(2020, 0, 1));
    expect(csvRow([d])).toBe('2020-01-01T00:00:00.000Z');
  });

  it('注入防护：SQL 片段按文本原样输出，不被执行', () => {
    // 不含逗号/引号/换行 → 按 RFC 4180 无需加引号，原样输出
    const evil = "'); DROP TABLE t; --";
    expect(csvRow([evil])).toBe("'); DROP TABLE t; --");
  });

  it('含逗号的 SQL 片段加引号包裹（不会被 CSV 解析器拆列）', () => {
    const evil = "1, 'x'); DROP TABLE t; --";
    expect(csvRow([evil])).toBe("\"1, 'x'); DROP TABLE t; --\"");
  });
});

describe('二进制导出按有效视图保留字节', () => {
  it.each(['Buffer', 'Uint8Array'])('%s 的 CSV、Markdown、Excel 统一为小写十六进制，空字节独立于空串和 NULL', type => {
    const bytes = [0x56, 0, 255, 10, 128, 34, 124, 0x67];
    const view = (type === 'Buffer' ? Buffer.from(bytes) : Uint8Array.from(bytes)).subarray(1, 7);
    const empty = view.subarray(3, 3);
    const values = [view, empty, null, '', '0xFF'];
    const cells = ['0x00ff0a80227c', '0x', '空', '', '0xFF'];
    expect(csvRow(values)).toBe('0x00ff0a80227c,0x,,,0xFF');
    expect(values.map(makeCsvCellWriter('x', '空'))).toEqual(['"0x00ff0a80227c"', '"0x"', '空', '', '"0xFF"']);
    expect(values.map(makeMarkdownCellWriter('空'))).toEqual(cells);
    expect(values.map(value => markdownCellText(value, '空'))).toEqual(cells);
    expect(toMarkdownTable([{ name: '甲' }, { name: '乙' }], [[view, empty]])).toBe(
      '| 甲 | 乙 |\n| --- | --- |\n| 0x00ff0a80227c | 0x |');
    expect(sanitizeCell(view)).toEqual({ value: cells[0], truncated: false });
    expect(sanitizeCell(empty)).toEqual({ value: '0x', truncated: false });
    expect(values.map(makePgCsvCellWriter('x'))).toEqual(['"\\x00ff0a80227c"', '"\\x"', '\\N', '', '"0xFF"']);
  });

  it.each([16_381, 16_382, 16_383, 1_048_576])('Excel %i 字节只保留前 16,382 个完整字节，按实际情况提示', size => {
    const storage = new Uint8Array(size + 9).fill(0x7e);
    const view = storage.subarray(3, size + 3);
    view[0] = 0;
    view[Math.min(size, 16_382) - 1] = 0xff;
    expect(sanitizeCell(view)).toEqual({
      value: '0x00' + '7e'.repeat(Math.min(size, 16_382) - 2) + 'ff', truncated: size > 16_382,
    });
  });
});

describe('CSV 分隔符校验', () => {
  it.each(['', '"', ';"', '\r', '\n', 'a\0b', '\ud800', '\udfff', 'a\ud800b', '12345', '𠀀𠀀1', 0, false, {}, []]
    .map(value => [value] as const))(
    '拒绝无法使用的分隔符 %j', input => {
      for (const build of [makeCsvCellWriter, makePgCsvCellWriter]) {
        expect(() => build(input as string, '\\N')).toThrow('分隔符');
      }
    },
  );

  it.each([undefined, null, ' ', '\t', 'a', '[]', '||', '𠀀𠀀', '💡,', 'a\u0300', '\\', '中'])(
    '保留有效分隔符 %j 及其引号规则，空选项默认逗号', delimiter => {
      const d = delimiter ?? ',';
      expect(makeCsvCellWriter(delimiter, '空')('b' + d + 'c')).toBe('"b' + d + 'c"');
      expect(makePgCsvCellWriter(delimiter)('b' + d + 'c')).toBe('"b' + d + 'c"');
    },
  );
});

describe('PostgreSQL 快照 CSV', () => {
  it('在 CSV 转义前区分 NULL、空串和空字节，并保持精确文本与字节切片', () => {
    const encode = makePgCsvCellWriter(',');
    const bytes = Uint8Array.of(42, 0, 255, 43).subarray(1, 3);
    expect([null, '', new Uint8Array(), '\\N', '\\x00ff', bytes, '9007199254740993.123456', 'a,"b"'].map(encode)).toEqual([
      '\\N', '', '\\x', '\\\\N', '\\\\x00ff', '\\x00ff', '9007199254740993.123456', '"a,""b"""',
    ]);
  });
});

describe('excelWriterOptions（S3 实测强制项）', () => {
  it('强制 useSharedStrings:false + useStyles:false', () => {
    const o = excelWriterOptions('/tmp/a.xlsx');
    expect(o.useSharedStrings).toBe(false);
    expect(o.useStyles).toBe(false);
    expect(o.filename).toBe('/tmp/a.xlsx');
  });
});

describe('toMarkdownTable（E1）', () => {
  const cols = [{ name: 'id' }, { name: 'name' }];

  it('NULL 标记与普通文本同样转义竖线和三种换行，空缺列也不能增加行列', () => {
    const nullText = '未|填\r\n换\r行\n|';
    const escaped = '未\\|填<br>换<br>行<br>\\|';
    for (const value of [null, undefined, nullText]) expect(markdownCellText(value, nullText)).toBe(escaped);
    expect(toMarkdownTable(cols, [[1, null], [2], [3, nullText], [4, '']], { nullText })).toBe([
      '| id | name |', '| --- | --- |', '| 1 | ' + escaped + ' |', '| 2 | ' + escaped + ' |',
      '| 3 | ' + escaped + ' |', '| 4 |  |',
    ].join('\n'));
  });

  it('表头行 + |---| 分隔行 + 值行', () => {
    const md = toMarkdownTable(cols, [
      [1, 'alice'],
      [2, 'bob'],
    ]);
    expect(md).toBe('| id | name |\n| --- | --- |\n| 1 | alice |\n| 2 | bob |');
  });

  it('NULL 用 options.nullText（默认 \\N）', () => {
    expect(toMarkdownTable(cols, [[1, null]])).toBe('| id | name |\n| --- | --- |\n| 1 | \\N |');
    expect(toMarkdownTable(cols, [[1, null]], { nullText: '(空)' })).toBe(
      '| id | name |\n| --- | --- |\n| 1 | (空) |',
    );
    // 显式空串 = 旧 CSV 行为（NULL 导出为空单元格）
    expect(toMarkdownTable(cols, [[1, null]], { nullText: '' })).toBe('| id | name |\n| --- | --- |\n| 1 |  |');
  });

  it('竖线转义 \\|，不破表', () => {
    expect(markdownEscapeCell('a|b')).toBe('a\\|b');
    expect(toMarkdownTable(cols, [['x|y', 'z']])).toBe('| id | name |\n| --- | --- |\n| x\\|y | z |');
  });

  it('换行转 <br>（\\n / \\r\\n / \\r 三种形态）', () => {
    expect(markdownEscapeCell('a\nb')).toBe('a<br>b');
    expect(markdownEscapeCell('a\r\nb')).toBe('a<br>b');
    expect(markdownEscapeCell('a\rb')).toBe('a<br>b');
  });

  it('列名同样转义（列名也可能含竖线）', () => {
    const md = toMarkdownTable([{ name: 'a|b' }], [['v']]);
    expect(md).toBe('| a\\|b |\n| --- |\n| v |');
  });

  it('空结果集只剩表头与分隔行', () => {
    expect(toMarkdownTable(cols, [])).toBe('| id | name |\n| --- | --- |');
  });

  it('Date 转 ISO（与 csvRow 同口径）', () => {
    const d = new Date(Date.UTC(2020, 0, 1));
    expect(toMarkdownTable(cols, [[d, 'x']])).toBe(
      '| id | name |\n| --- | --- |\n| 2020-01-01T00:00:00.000Z | x |',
    );
  });
});

describe('ExportTask — 取消是真取消', () => {
  function makeTask() {
    const t = new ExportTask('job-1', '/tmp/out.xlsx');
    const child: any = new EventEmitter();
    child.pid = 12345;
    let killed = false;
    child.kill = () => { killed = true; return true; };
    t.attach(child);
    return { t, child, wasKilled: () => killed };
  }

  it('cancel 调用底层 kill()', () => {
    const { t, wasKilled } = makeTask();
    expect(t.cancel()).toBe(true);
    expect(wasKilled()).toBe(true);
    expect(t.isCancelled).toBe(true);
  });

  it('重复 cancel 不重复 kill', () => {
    const { t } = makeTask();
    t.cancel();
    expect(t.cancel()).toBe(false);
  });

  it('未 attach 时 cancel 安全返回 false', () => {
    const t = new ExportTask('job-x', '/tmp/x');
    expect(t.cancel()).toBe(false);
  });

  it('完成回执保留 XLSX 修正计数和有限坐标', () => {
    const { t, child } = makeTask();
    const result = { rowsWritten: 1, elapsedMs: 9, bytes: 6000, xlsxCorrections: { count: 1, cells: ['Sheet1!B2'] } };
    let done: unknown;
    t.onDone(value => { done = value; });
    child.emit('message', { type: 'done', jobId: 'job-1', ...result });
    expect(done).toEqual(result);
  });

  it('进度/完成/错误回调按 jobId 过滤', () => {
    const { t, child } = makeTask();
    let progress = 0, done: any = null, err: any = null;
    t.onProgress((n) => { progress = n; });
    t.onDone((r) => { done = r; });
    t.onError((m) => { err = m; });

    // 别的 job 的消息应被忽略
    child.emit('message', { type: 'progress', jobId: 'other', rowsWritten: 999 });
    expect(progress).toBe(0);

    child.emit('message', { type: 'progress', jobId: 'job-1', rowsWritten: 100, elapsedMs: 5 });
    expect(progress).toBe(100);

    child.emit('message', { type: 'done', jobId: 'job-1', rowsWritten: 200, elapsedMs: 10, bytes: 42 });
    expect(done.rowsWritten).toBe(200);

    child.emit('message', { type: 'error', jobId: 'job-1', message: 'boom', fatal: true });
    expect(err).toBe('boom');
  });

  it('kill 异常时安全返回 false', () => {
    const t = new ExportTask('job-y', '/tmp/y');
    const child: any = new EventEmitter();
    child.pid = 1;
    child.kill = () => { throw new Error('already dead'); };
    t.attach(child);
    expect(t.cancel()).toBe(false);
    expect(t.isCancelled).toBe(true);
  });
});
