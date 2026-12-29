import { describe, it, expect } from 'vitest';
import {
  cellToDisplay,
  copyCellText,
  serializeCopy,
  parseClipboard,
  buildPastePlan,
  validateCellText,
  validateCellValue,
  planPasteFromText,
  toMutationInput,
  baseType,
  isNumericType,
  isIntegerType,
  isTemporalType,
  enumValues,
  charMaxLength,
  DEFAULT_MAX_PASTE_ROWS,
  COPY_FORMATS,
  rowsFromSelection,
  COPY_CELL_LIMIT,
  COPY_COLUMN_CELL_LIMIT,
  formatNeedsTableContext,
  sqlLiteral,
  conditionLiteral,
  pgConditionLiteral,
  buildInList,
  planInList,
} from './index.js';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';

function col(name: string, over: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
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
  };
}

describe('单元格展示', () => {
  it('NULL 与空串必须可区分', () => {
    expect(cellToDisplay(null)).toBe('NULL');
    expect(cellToDisplay('')).toBe('');
    expect(cellToDisplay(undefined)).toBe('NULL');
  });

  it('布尔显示为 1/0（MySQL 语义）', () => {
    expect(cellToDisplay(true)).toBe('1');
    expect(cellToDisplay(false)).toBe('0');
  });

  it('二进制显示为长度摘要，不把字节塞进剪贴板', () => {
    expect(cellToDisplay(new Uint8Array(48))).toBe('(二进制 48 B)');
  });

  it('日期格式化到秒', () => {
    expect(cellToDisplay(new Date('2026-09-20T15:04:05.123Z'))).toBe('2026-09-20 15:04:05');
  });
});

describe('复制序列化', () => {
  const columns = ['id', 'name', 'note'];
  const rows = [
    [1, '张三', 'a'],
    [2, '含\t制表符', 'b,c'],
    [3, null, ''],
  ];

  it('TSV 默认不带列名表头（2026-09-29 用户反馈：只要值），含制表符字段仍被转义', () => {
    const t = serializeCopy({ format: 'tsv', columns, rows });
    // 首行就是第一条数据，不是列名
    expect(t.split('\n')[0]).toBe('1\t张三\ta');
    expect(t.split('\n')[1]).toBe('2\t"含\t制表符"\tb,c');
  });

  it('TSV includeHeader:true → 首行是列名（保留带表头的能力）', () => {
    const t = serializeCopy({ format: 'tsv', columns, rows, includeHeader: true });
    expect(t.split('\n')[0]).toBe('id\tname\tnote');
    expect(t.split('\n')[1]).toBe('1\t张三\ta');
  });

  it('CSV 中逗号与制表符均加引号，默认无表头，粘贴仍是原来的三列', () => {
    const t = serializeCopy({ format: 'csv', columns, rows });
    expect(t).toBe('1,张三,a\n2,"含\t制表符","b,c"\n3,NULL,');
    expect(parseClipboard(t)).toEqual({
      source: 'csv', rows: rows.map(row => row.map(cellToDisplay)), rowCount: 3, colCount: 3,
    });
  });

  it('CSV includeHeader:true → 首行列名，数据顺延', () => {
    const t = serializeCopy({ format: 'csv', columns, rows, includeHeader: true });
    expect(t).toBe('id,name,note\n1,张三,a\n2,"含\t制表符","b,c"\n3,NULL,');
    expect(parseClipboard(t).rows).toEqual([columns, ...rows.map(row => row.map(cellToDisplay))]);
  });

  it('引号内部翻倍', () => {
    const t = serializeCopy({ format: 'csv', columns: ['a'], rows: [['他说"你好"']] });
    // 默认无表头：唯一一行就是数据
    expect(t.split('\n')[0]).toBe('"他说""你好"""');
  });

  it('JSON：值为 null 序列化为 null', () => {
    const t = serializeCopy({ format: 'json', columns: ['a', 'b'], rows: [[1, null]] });
    expect(JSON.parse(t)).toEqual([{ a: 1, b: null }]);
  });

  it('JSON 拒绝同名列并保留普通的 __proto__ 列名', () => {
    expect(serializeCopy({ format: 'json', columns: ['id', 'id'], rows: [[1, 2]] })).toBe('');
    const output = serializeCopy({ format: 'json', columns: ['__proto__'], rows: [[42]] });
    expect(Object.entries(JSON.parse(output)[0])).toEqual([['__proto__', 42]]);
  });

  it('INSERT：带真实值（文本导出语义），标识符仍 quote', () => {
    const t = serializeCopy({ format: 'insert', columns, rows, database: 'db', table: 't' });
    expect(t).toBe(
      "INSERT INTO `db`.`t` (`id`, `name`, `note`) VALUES (1, '张三', 'a');\n" +
        "INSERT INTO `db`.`t` (`id`, `name`, `note`) VALUES (2, _utf8mb4 X'e590ab09e588b6e8a1a8e7aca6', 'b,c');\n" +
        'INSERT INTO `db`.`t` (`id`, `name`, `note`) VALUES (3, NULL, \'\');',
    );
  });

  it('INSERT：缺表名 → 空串（静默降级）', () => {
    expect(serializeCopy({ format: 'insert', columns, rows, table: '' })).toBe('');
  });

  it('UPDATE：逐行带值，定位列进 WHERE、SET 排除定位列', () => {
    const t = serializeCopy({
      format: 'update',
      columns: ['id', 'name'],
      rows: [[1, 'x'], [2, "O'Brien"]],
      database: 'db',
      table: 't',
      locateColumns: ['id'],
    });
    expect(t).toBe(
      "UPDATE `db`.`t` SET `name` = 'x' WHERE `id` = 1;\n" +
        "UPDATE `db`.`t` SET `name` = 'O''Brien' WHERE `id` = 2;",
    );
  });

  it('INSERT 和 UPDATE 同时保留特殊文本、普通引号、二进制和精确数值定位键', () => {
    const common = {
      table: 't', columns: ['path', 'id', 'note', 'author', 'data'],
      rows: [['k\\1', '18446744073709551615', 'v\0\t', "O'Reilly", Uint8Array.of(0, 10, 255)]],
    };
    expect(serializeCopy({ format: 'insert', ...common })).toBe(
      "INSERT INTO `t` (`path`, `id`, `note`, `author`, `data`) VALUES (" +
      "_utf8mb4 X'6b5c31', '18446744073709551615', _utf8mb4 X'760009', 'O''Reilly', X'000aff');",
    );
    expect(serializeCopy({
      format: 'update', ...common, locateColumns: ['id', 'path'], columnTypes: ['text', 'bigint unsigned'],
    })).toBe(
      "UPDATE `t` SET `note` = _utf8mb4 X'760009', `author` = 'O''Reilly', `data` = X'000aff' " +
      "WHERE `id` = 18446744073709551615 AND `path` = _utf8mb4 X'6b5c31';",
    );
  });

  it('UPDATE：定位列不在复制范围内 → 空串（不产出半截 WHERE）', () => {
    expect(
      serializeCopy({
        format: 'update',
        columns: ['name'],
        rows: [['x']],
        database: 'db',
        table: 't',
        locateColumns: ['id'],
      }),
    ).toBe('');
  });

  it('UPDATE 缺定位列 → 返回空串（不能生成无 WHERE 的 UPDATE）', () => {
    expect(serializeCopy({ format: 'update', columns: ['name'], rows: [['x']], database: 'db', table: 't', locateColumns: [] })).toBe('');
  });

  it('行长度不足按 NULL 补齐，不抛异常', () => {
    const t = serializeCopy({ format: 'tsv', columns: ['a', 'b', 'c'], rows: [[1]] });
    expect(t.split('\n')[0]).toBe('1\tNULL\tNULL');
  });

  it('六种格式齐备（A17 加入 markdown）', () => {
    expect(COPY_FORMATS).toEqual(['tsv', 'csv', 'json', 'markdown', 'insert', 'update']);
  });
});

describe('sqlLiteral（复制为 SQL 的值字面量）', () => {
  it('NULL 与空串严格区分（红线 6）', () => {
    expect(sqlLiteral(null)).toBe('NULL');
    expect(sqlLiteral(undefined)).toBe('NULL');
    expect(sqlLiteral('')).toBe(`''`);
  });

  it('BIGINT 原文（字符串形态）带引号导出，MySQL 端精确还原不经 Float64', () => {
    // > 2^53 的整数以字符串到达（codec 保真），带引号导出后隐式转换回精确值
    expect(sqlLiteral('9007199254740993')).toBe(`'9007199254740993'`);
    expect(sqlLiteral(-123)).toBe('-123');
  });

  it('字符串转义：单引号、反斜杠、换行、CR、NUL、Ctrl-Z', () => {
    expect(sqlLiteral("O'Brien")).toBe("'O''Brien'");
    expect(sqlLiteral('反斜杠\\后续')).toBe("_utf8mb4 X'e58f8de6969ce69da05ce5908ee7bbad'");
    expect(sqlLiteral('a\nb')).toBe("_utf8mb4 X'610a62'");
    expect(sqlLiteral('a\rb')).toBe("_utf8mb4 X'610d62'");
    expect(sqlLiteral('a\0b')).toBe("_utf8mb4 X'610062'");
    expect(sqlLiteral('a\x1ab')).toBe("_utf8mb4 X'611a62'");
    expect(sqlLiteral("x\\'tail\n")).toBe("_utf8mb4 X'785c277461696c0a'");
  });

  it('文本定位条件不把数字或 NULL 文字当成其他类型，含反斜杠的值不能漏转义', () => {
    expect(conditionLiteral('text', '00001')).toBe("'00001'");
    expect(conditionLiteral('bigint', '18446744073709551615')).toBe('18446744073709551615');
    expect(conditionLiteral('decimal(30,8)', '-123456789123456789.01000000')).toBe('-123456789123456789.01000000');
    expect(conditionLiteral('int', '1\\')).toBe("_utf8mb4 X'315c'");
    expect(conditionLiteral('varchar(4)', 'NULL')).toBe("'NULL'");
    expect(conditionLiteral('text', "x\\'tail\n")).toBe("_utf8mb4 X'785c277461696c0a'");
    expect(conditionLiteral('text', '中文\\🌙')).toBe("_utf8mb4 X'e4b8ade696875cf09f8c99'");
  });

  it('数值 / 布尔 / 非有限数', () => {
    expect(sqlLiteral(1.5)).toBe('1.5');
    expect(sqlLiteral(true)).toBe('1');
    expect(sqlLiteral(false)).toBe('0');
    expect(sqlLiteral(NaN)).toBe('NULL');
    expect(sqlLiteral(Infinity)).toBe('NULL');
  });

  it('Date → 带毫秒的日期时间字面量', () => {
    expect(sqlLiteral(new Date('2026-09-20T15:04:05.123Z'))).toBe(`'2026-09-20 15:04:05.123'`);
  });

  it('二进制 → X\'hex\'；空二进制 → _binary\'\'（X\'\' 是语法错误）', () => {
    expect(sqlLiteral(new Uint8Array([0xde, 0xad, 0x01]))).toBe(`X'dead01'`);
    expect(sqlLiteral(new Uint8Array(0))).toBe(`_binary''`);
  });
});

describe('rowsFromSelection：行勾选优先', () => {
  const colIdx = [0, 1, 2];
  const valueAt = (r: number, c: number) => r * 10 + c;

  it('有行勾选时优先于矩形选区，整行 × 全部参与列', () => {
    const res = rowsFromSelection({
      ranges: [{ r0: 0, c0: 0, r1: 0, c1: 0 }],
      focusRow: 0,
      selectedRows: [3, 1],
      rowCount: 10,
      colCount: 3,
      columnIndexes: colIdx,
      valueAt,
    });
    expect(res.rows).toEqual([
      [10, 11, 12],
      [30, 31, 32],
    ]);
    expect(res.columnIndexes).toEqual([0, 1, 2]);
  });

  it('行勾选去重升序、越界钳制', () => {
    const res = rowsFromSelection({
      ranges: [],
      focusRow: 0,
      selectedRows: [5, 1, 5, 99, -1],
      rowCount: 10,
      colCount: 3,
      columnIndexes: colIdx,
      valueAt,
    });
    expect(res.rows).toEqual([
      [10, 11, 12],
      [50, 51, 52],
    ]);
  });

  it('行勾选同样受格数上限约束（截断标记）', () => {
    const res = rowsFromSelection(
      {
        ranges: [],
        focusRow: 0,
        selectedRows: [0, 1, 2],
        rowCount: 10,
        colCount: 3,
        columnIndexes: colIdx,
        valueAt,
      },
      5, // limit: 5 格 → 第 2 行截断
    );
    expect(res.rows.length).toBe(1);
    expect(res.truncated).toBe(true);
  });

  it('无行勾选时维持既有语义（矩形选区 / 聚焦行退化）', () => {
    const range = rowsFromSelection({
      ranges: [{ r0: 1, c0: 1, r1: 2, c1: 1 }],
      focusRow: 0,
      rowCount: 10,
      colCount: 3,
      columnIndexes: colIdx,
      valueAt,
    });
    expect(range.rows).toEqual([[11], [21]]);
    const focus = rowsFromSelection({
      ranges: [],
      focusRow: 4,
      rowCount: 10,
      colCount: 3,
      columnIndexes: colIdx,
      valueAt,
    });
    expect(focus.rows).toEqual([[40, 41, 42]]);
  });
});

describe('剪贴板解析', () => {
  it.each(['tsv', 'csv'] as const)('%s 单列空串、逗号和末尾空行可回读，空串有明确的剪贴板内容', format => {
    const columns = ['标,题'];
    expect(serializeCopy({ format, columns, rows: [['']] })).toBe('""');
    const rows = [[''], ['a,b'], ['\t'], ['"'], ['原文\r\n原文'], ['NULL'], [' '], ['']];
    const text = serializeCopy({ format, columns, rows, includeHeader: true });
    expect(text).toBe('"标,题"\n""\n"a,b"\n"\t"\n""""\n"原文\r\n原文"\nNULL\n \n""');
    expect(parseClipboard(text).rows).toEqual([columns, ...rows]);
  });

  it.each(['tsv', 'csv'] as const)('%s 引号内连续换行和分隔符逐字往返，不影响外部行列', format => {
    const values = ['\r', '\n', '\r\n', '\r\n\n\r', '\t', 'a,b', '"', '""', '', '  ', '汉字🍵'];
    const rows = values.flatMap(a => values.map(b => [a, b, a + b, b + '"' + a]));
    const columns = ['a', 'b', 'c', 'd'];
    const text = serializeCopy({ format, columns, rows });
    expect(parseClipboard(text)).toEqual({ source: format, rows, rowCount: rows.length, colCount: 4 });
  });

  it('只用字段外的制表符判断 TSV，少数行有分隔符也按正确列数补齐', () => {
    expect(parseClipboard('a,b\r\nc,d\r"e,\t""f"\tlast\nend\r\n')).toEqual({
      source: 'tsv', rows: [['a,b', ''], ['c,d', ''], ['e,\t"f', 'last'], ['end', '']], rowCount: 4, colCount: 2,
    });
    expect(parseClipboard('"a\tb","c\td"\r"1\t2",3\n')).toEqual({
      source: 'csv', rows: [['a\tb', 'c\td'], ['1\t2', '3']], rowCount: 2, colCount: 2,
    });
  });

  it('普通字段中间的引号属于原文，不会吞掉后续列和行', () => {
    for (const sep of ['\t', ',']) {
      const rows = [['屏幕 14"', 'a""b', '尾'], [' 原"文', '3"4', ' ']];
      expect(parseClipboard(rows.map(r => r.join(sep)).join('\r\n')).rows).toEqual(rows);
    }
  });

  it('TSV（Excel 复制的默认格式）', () => {
    const p = parseClipboard('1\t张三\n2\t李四\n');
    expect(p.source).toBe('tsv');
    expect(p.rows).toEqual([
      ['1', '张三'],
      ['2', '李四'],
    ]);
    expect(p.rowCount).toBe(2);
    expect(p.colCount).toBe(2);
  });

  it('CSV（含引号包裹的逗号与换行）', () => {
    const p = parseClipboard('a,"b,c"\nd,"line1\nline2"\n');
    expect(p.source).toBe('csv');
    expect(p.rows[0]).toEqual(['a', 'b,c']);
    expect(p.rows[1]).toEqual(['d', 'line1\nline2']);
  });

  it('CSV 里连续两个引号表示一个引号', () => {
    const p = parseClipboard('"他说""你好"""\n');
    expect(p.rows[0]).toEqual(['他说"你好"']);
  });

  it('HTML table 优先（Excel/Numbers 同时提供 HTML 与 TSV）', () => {
    const html =
      '<table><tr><td>1</td><td>张三</td></tr><tr><td>2</td><td>李四</td></tr></table>';
    const p = parseClipboard(html);
    expect(p.source).toBe('html');
    expect(p.rows).toEqual([
      ['1', '张三'],
      ['2', '李四'],
    ]);
  });

  it('HTML 实体被还原，标签被剥离', () => {
    const p = parseClipboard('<tr><td>a &amp; b</td><td>&lt;tag&gt;</td></tr>');
    expect(p.rows[0]).toEqual(['a & b', '<tag>']);
  });

  it('行长度不齐时按最宽行补齐空串', () => {
    const p = parseClipboard('1\ta\tb\n2\n');
    expect(p.colCount).toBe(3);
    expect(p.rows[1]).toEqual(['2', '', '']);
  });

  it('空剪贴板 / 纯空白 → 空表，不抛异常', () => {
    expect(parseClipboard('').rowCount).toBe(0);
    expect(parseClipboard('\n\n').rowCount).toBe(0);
    expect(parseClipboard('   ').colCount).toBe(1); // 单列纯空格，是合法的一格
  });

  it('引号外的 CRLF 只换一次行', () => {
    const p = parseClipboard('1\ta\r\n2\tb\r\n');
    expect(p.rowCount).toBe(2);
    expect(p.rows[1]).toEqual(['2', 'b']);
  });
});

describe('仅识别占据整个剪贴板的 HTML 表格', () => {
  const row = '<tr><td>4</td><td>内部值</td></tr>';
  const table = `<table>${row}</table>`;
  const fragment = `<!--StartFragment-->${table}<!--EndFragment-->`;
  const document = `<html><body>${table}</body></html>`;

  it('普通文本中的行和表格不改变原文，前后有记录时也不截取内部值', () => {
    for (const value of [row, table, document, fragment]) {
      for (const raw of ['示例 ' + value, value + ' 备注', value + table, value + '<tr>']) {
        expect(parseClipboard(raw)).toEqual({ source: 'tsv', rows: [[raw]], rowCount: 1, colCount: 1 });
      }
      expect(parseClipboard(value + '\n下一行').rows).toEqual([[value], ['下一行']]);
      expect(parseClipboard('上一行\r\n' + value).rows).toEqual([['上一行'], [value]]);
    }
  });

  it.each(['tsv', 'csv'] as const)('%s 表格字面值可出现在首列、末列及单独一列，空的相邻列也保留', format => {
    const sep = format === 'tsv' ? '\t' : ',';
    for (const value of [row, table, fragment, document, '  ' + table, table.toUpperCase()]) {
      const encoded = serializeCopy({ format, columns: ['memo'], rows: [[value]] });
      expect(encoded).toBe(`"${value}"`);
      expect(parseClipboard(encoded).rows).toEqual([[value]]);
      for (const rows of [[[value, '']], [['', value]], [[value, '2'], ['3', value]], [['1', value], [value, '2']]]) {
        const raw = rows.map(r => r.join(sep)).join('\n');
        expect(parseClipboard(raw)).toEqual({ source: format, rows, rowCount: rows.length, colCount: 2 });
        expect(parseClipboard(serializeCopy({ format, columns: ['id', 'memo'], rows })).rows).toEqual(rows);
      }
    }
  });

  it('分隔文本里的表格不会替换外层目标主键或内容', () => {
    const target = { startRow: 4, startCol: 0, loadedRows: 8, columns: [
      col('id', { dataType: 'int', isPrimaryKey: true }), col('memo', { dataType: 'text' }),
    ], editable: true };
    const plan = planPasteFromText('1\t' + table + '\n2\t正常', target);
    expect(plan.cells.map(c => [c.row, c.column, c.value])).toEqual([
      [4, 'id', '1'], [4, 'memo', table], [5, 'id', '2'], [5, 'memo', '正常'],
    ]);
    expect(plan.issues).toEqual([]);
  });

  it('单独的文档或片段后接其他记录时不拼成一张表，普通版本号与 HTML 说明照原样复制', () => {
    for (const value of [`<html><body>${row}</body></html>`, `<!--StartFragment-->${row}<!--EndFragment-->`]) {
      expect(parseClipboard(value + '\n' + row).rows).toEqual([[value], [row]]);
    }
    for (const value of ['Version:1.0', '<html>无表格</html>', '<table>']) {
      expect(serializeCopy({ columns: ['memo'], format: 'tsv', rows: [[value]] })).toBe(value);
    }
  });

  it('支持带 BOM、缩进、文档外壳、片段注释和 CF_HTML 头的完整表格', () => {
    const prefix = '<!doctype html><html><head><meta charset="utf-8"></head><body><!--StartFragment-->';
    const doc = prefix + table + '<!--EndFragment--></body></html>';
    const header = (offsets: number[]) => 'Version:1.0\r\n' +
      ['StartHTML', 'EndHTML', 'StartFragment', 'EndFragment'].map((key, i) =>
        key + ':' + String(offsets[i]).padStart(10, '0') + '\r\n').join('');
    const start = header([0, 0, 0, 0]).length;
    const offsets = ['', doc, prefix, prefix + table].map(s => start + Buffer.byteLength(s));
    const values = [row, table, fragment, document, '<html>' + table + '</html>', '\uFEFF \n' + table + ' \r\n',
      doc, header(offsets) + doc, '<TABLE><TBODY>\n\t' + row + '\n</TBODY></TABLE>'];
    for (const raw of values) {
      expect(parseClipboard(raw)).toEqual({ source: 'html', rows: [['4', '内部值']], rowCount: 1, colCount: 2 });
    }
    expect(parseClipboard(row + '\n<tr><th>末行</th></tr>').rows).toEqual([['4', '内部值'], ['末行', '']]);
  });

  it('保留单元格首尾空格、行内样式的可见文字和换行，忽略注释及脚本样式内容', () => {
    const raw = '<table><thead><tr><th title="a > b">  表头  </th></tr></thead><tbody>' +
      '<tr><td>&nbsp;<span>甲<b>乙</b></span><BR class="nl"/>丙<br>丁&nbsp;</td></tr>' +
      '<tr><td><!--无效内容--><style>td {color:red}</style>正文<script>ignored()</script><img src="about:blank"></td></tr>' +
      '</tbody></table>';
    expect(parseClipboard(raw).rows).toEqual([['  表头  '], [' 甲乙\n丙\n丁 '], ['正文']]);
  });

  it('实体按原文只解码一层，支持十六进制、十进制与补充平面字符，非法码点不生成非法文本', () => {
    const invalid = '&#0;&#55296;&#xDFFF;&#x110000;&#999999999999999999999;&#xGG;&unknown;';
    const raw = '<tr><td>&lt;p&gt;&amp;&quot;&apos;&#39;</td><td>&amp;quot;&amp;#x2a;&amp;lt;</td>' +
      '<td>&#x4E2D;&#25991;&#X1F34F;&#128079;</td><td>' + invalid + '</td></tr>';
    expect(parseClipboard(raw).rows).toEqual([['<p>&"\'\'', '&quot;&#x2a;&lt;', '中文🍏👏', invalid]]);
  });

  it('不提取未闭合表格和混入表格的残缺标签中的部分行', () => {
    for (const raw of ['<table>' + row, '<table>' + row + '<tr><td>5</table>', '<table><tr><td>1</th></tr></table>']) {
      expect(parseClipboard(raw).rows).toEqual([[raw]]);
    }
  });
});

describe('类型校验', () => {
  it.each(['float unsigned', 'DOUBLE UNSIGNED', 'float(8,2) unsigned', 'Double (8, 2) unsigned zerofill',
    'REAL SIGNED', 'FLOAT(24) ZEROFILL'])('%s 粘贴拒绝非 ASCII 空白，保留合法数值的原文', dataType => {
    const column = col('rate', { dataType });
    const plan = planPasteFromText(' 79.00 \n"\u00a079"\n79\u3000\n7 9\nNULL',
      { startRow: 0, startCol: 0, loadedRows: 5, columns: [column], editable: true });
    expect(plan.cells.map(cell => cell.value)).toEqual([' 79.00 ', null]);
    expect(plan.issues.map(issue => [issue.row, issue.raw])).toEqual([[1, '\u00a079'], [2, '79\u3000'], [3, '7 9']]);
    expect(isNumericType(dataType)).toBe(true);
  });

  it('浮点声明只识别完整类型，普通文本和自定义类型不套用数值规则', () => {
    for (const dataType of ["enum('float unsigned','\u00a079')", 'money_double unsigned', 'real rate', 'float(8,2) unsigned label']) {
      expect(isNumericType(dataType)).toBe(false);
      expect(validateCellValue('\u00a079', col('v', { dataType }))).toBeNull();
    }
  });

  it('粘贴按列校验 TIME、YEAR 和日历时间，保留原文与网格已有的函数输入约定', () => {
    const columns = ['time(6)', 'year', 'date', 'datetime(6)', 'timestamp(6)'].map(type => col(type, { dataType: type }));
    const target = { startRow: 0, startCol: 0, loadedRows: 1, columns, editable: true };
    const good = ['-838:59:59', '0000', '2000-02-29', '2026-12-19T23:59:59.999999', '2024-02-29 00:00'];
    const bad = ['839:00:00', '2156', '1900-02-29', '2026-12-19 11:60:00', '2026-12-19 12:59:60'];
    const plan = planPasteFromText(good.join('\t') + '\n' + bad.join('\t'), target);
    expect(plan.cells.map(cell => cell.value)).toEqual(good);
    expect(plan.issues.map(issue => issue.raw)).toEqual(bad);
    for (const column of columns) {
      for (const expression of ['NOW()', 'current_timestamp', 'CURRENT_TIMESTAMP()']) {
        expect(validateCellText(expression, column)).toBeNull();
      }
      expect(validateCellValue(null, column)).toBeNull();
    }
  });

  it('PostgreSQL 日期列不使用 MySQL 年份和小数秒范围', () => {
    const postgres = { oid: 1082, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true };
    expect(validateCellValue('0900-01-01', col('d', { dataType: 'date', postgres }))).toBeNull();
    expect(validateCellValue('2026-01-01 01:02:03.123456', col('d', { dataType: 'timestamp', postgres }))).toBeNull();
  });

  it('定点数只扣除整数前导零和小数末尾零，不能静默截断或舍入', () => {
    const dataType = 'NuMeRiC(5, 2) unsigned zerofill';
    const column = col('price', { dataType });
    expect(baseType(dataType)).toBe('numeric');
    expect(isNumericType(dataType)).toBe(true);
    const target = { startRow: 0, startCol: 0, loadedRows: 2, columns: [column], editable: true };
    const plan = planPasteFromText('0000999.9900\n-0.00\n1000\n0.001\n-0.1\nNULL\n""', target);
    expect(plan.cells.map(cell => cell.value)).toEqual(['0000999.9900', '-0.00', null]);
    expect(plan.issues.map(cell => cell.row)).toEqual([2, 3, 4, 6]);
    expect(plan.issues[0].reason).toMatch(/整数.*3/);
    expect(plan.issues[1].reason).toMatch(/小数.*2/);
    expect(plan.issues[2].reason).toMatch(/非负|负数/);
    expect(validateCellValue('0.00100', column)).toBe(plan.issues[1].reason);
  });

  it('无精度声明、浮点数、PostgreSQL 与枚举列不套用 MySQL 定点数限制', () => {
    const postgres = { oid: 1700, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true };
    const value = '9'.repeat(70) + '.001';
    for (const dataType of ['numeric', 'decimal', 'float', 'double(5,2)', 'real']) {
      expect(validateCellValue(value, col('n', { dataType }))).toBeNull();
    }
    expect(validateCellValue(value, col('n', { dataType: 'numeric(100,10)', postgres }))).toBeNull();
    expect(validateCellValue(value, col('n', { dataType: 'numeric', postgres }))).toBeNull();
    expect(validateCellValue('ok', col('n', { dataType: "enum('decimal(3,2)','ok')" }))).toBeNull();
  });

  it('无符号整数的网格粘贴保留精确值，越界值只进入错误草稿', () => {
    const dataType = 'BiGiNt(20) UnSiGnEd ZeRoFiLL';
    const column = col('key', { dataType });
    expect(baseType(dataType)).toBe('bigint');
    expect(isNumericType(dataType)).toBe(true);
    expect(isIntegerType(dataType)).toBe(true);
    const target = { startRow: 0, startCol: 0, loadedRows: 2, columns: [column], editable: true };
    const values = ['-0', '18446744073709551615', '-1', '18446744073709551616', 'NULL', '000001', '""', '1.5'];
    const plan = planPasteFromText(values.join('\n'), target);
    expect(plan.cells.map(cell => cell.value)).toEqual(['-0', '18446744073709551615', null, '000001']);
    expect(plan.issues.map(cell => cell.row)).toEqual([2, 3, 6, 7]);
    expect(plan.issues[0].reason).toContain('0 至 18446744073709551615');
    expect(plan.issues[1].reason).not.toContain('18446744073709551616');
    expect(validateCellValue('-1', column)).toBe(plan.issues[0].reason);
    expect(validateCellText('1.5', column)).toMatch(/不接受小数/);
  });

  it('显示宽度为 1 的整数仍按类型取值，其他类型不推断为 MySQL 整数', () => {
    expect(validateCellValue('-128', col('n', { dataType: 'tinyint(1)' }))).toBeNull();
    expect(validateCellValue('128', col('n', { dataType: 'tinyint(1)' }))).toMatch(/-128 至 127/);
    const pg = { oid: 1700, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true };
    const large = '9'.repeat(60);
    for (const dataType of ['integer[]', 'int4range', 'numeric(65,0)', 'text']) {
      expect(validateCellValue(large, col('n', { dataType, postgres: pg }))).toBeNull();
    }
    expect(validateCellValue('red', col('s', { dataType: "enum('int unsigned','red')" }))).toBeNull();
    expect(validateCellValue('42', col('s', { dataType: "enum('int unsigned','red')" }))).toMatch(/ENUM/);
  });

  it('枚举声明只在引号外拆分，保留空串和空白，网格按真实成员校验', () => {
    const dataType = String.raw` EnUm ( 'a,b', 'it''s', 'a\'b', "a""b", 'C:\\temp', '', ' 前 后 ', '🐋', 'NULL' ) `;
    const items = ['a,b', "it's", "a'b", 'a"b', 'C:\\temp', '', ' 前 后 ', '🐋', 'NULL'];
    const column = col('s', { dataType, nullable: false });
    expect(enumValues(dataType)).toEqual(items);
    for (const item of items) expect(validateCellValue(item, column)).toBeNull();
    for (const bad of ['a', 'b', "it''s", '前 后']) expect(validateCellValue(bad, column)).toMatch(/ENUM/);
    const plan = planPasteFromText('"a,b"\n""\n"NULL"\nNULL\na', {
      startRow: 0, startCol: 0, loadedRows: 5, editable: true, columns: [column],
    });
    expect(plan.cells.map(cell => cell.value)).toEqual(['a,b', '', 'NULL']);
    expect(plan.issues.map(cell => cell.row)).toEqual([3, 4]);
    expect(enumValues("set('a','b')")).toEqual([]);
  });

  it('复用列元数据时缓存不泄漏选项，声明更新后立即使用新列表', () => {
    const dataType = "enum('old','a,b')";
    const column = col('s', { dataType });
    expect(validateCellValue('old', column)).toBeNull();
    const options = enumValues(dataType);
    options[0] = 'tampered';
    expect(enumValues(dataType)).toEqual(['old', 'a,b']);
    expect(validateCellValue('tampered', column)).toMatch(/ENUM/);
    column.dataType = "enum('new','')";
    expect(validateCellValue('old', column)).toMatch(/ENUM/);
    expect(validateCellValue('new', column)).toBeNull();
    expect(validateCellValue('', column)).toBeNull();
  });

  it.each(["enum('a,b',)", "enum('a',bad)", "enum('a','b'x)", "enum('a', 'b)", 'enum()',
    "enum('a', ,'b')", "enum('a' 'b')", "enum('a','b')))"])('不完整定义不形成部分选项 %s', dataType => {
    expect(enumValues(dataType)).toEqual([]);
    expect(validateCellValue('自定义', col('s', { dataType }))).toBeNull();
  });

  it.each(['text', 'varchar(2)', 'integer', 'date', 'json', "enum('a','b')"])(
    '%s 在类型判断前拒绝孤立代理码元，错误说明不带原文', dataType => {
      const meta = col('v', { dataType });
      for (const bad of ['隐私\ud800', '\udfff隐私', '隐私\udc00\ud800', '\ud800😺']) {
        for (const validate of [validateCellText, validateCellValue]) {
          const reason = validate(bad, meta);
          expect(reason).toMatch(/Unicode/);
          expect(reason).not.toMatch(/隐私|[\ud800-\udfff]/u);
        }
      }
    },
  );

  it('粘贴保留合法码点和真正的替换字符，错误的原文只用于草稿修订', () => {
    const target = { startRow: 0, startCol: 0, loadedRows: 2, columns: [col('v')], editable: true };
    const valid = ['�', '😺', '\0', 'A𐐷', '\\ud800'];
    const plan = planPasteFromText(['隐私\ud800', '"\udffe"', ...valid].join('\n'), target);
    expect(plan.cells.map(cell => cell.value)).toEqual(valid);
    expect(plan.issues.map(issue => issue.raw)).toEqual(['隐私\ud800', '\udffe']);
    expect(plan.issues.every(issue => issue.reason.includes('Unicode') && !issue.reason.includes('隐私'))).toBe(true);
  });

  it('手动修订区分真实 NULL 和字符串，保留粘贴约定及长度上限', () => {
    const required = col('order_no', { dataType: 'varchar(4)', nullable: false });
    expect(validateCellValue(null, required)).toMatch(/NOT NULL/);
    for (const raw of ['NULL', 'null', '\\N', '']) {
      expect(validateCellText(raw, required)).toMatch(/NOT NULL/);
      expect(validateCellValue(raw, required)).toBeNull();
    }
    expect(validateCellValue(' NULL ', required)).toMatch(/超长/);
    expect(validateCellValue('NULL', { ...required, dataType: 'varchar(3)' })).toMatch(/超长/);
  });

  it.each([
    ['integer', /不是合法数值/], ['decimal(12,2)', /不是合法数值/],
    ['date', /不是合法日期时间/], ["enum('paid','done')", /可选值/],
  ] as const)('可空 %s 手动输入仍须通过类型校验', (dataType, reason) => {
    const nullable = col('v', { dataType, nullable: true });
    expect(validateCellValue(null, nullable)).toBeNull();
    for (const raw of ['NULL', '\\N', '']) {
      expect(validateCellText(raw, nullable)).toBeNull();
      expect(validateCellValue(raw, nullable)).toMatch(reason);
    }
  });

  it('数值列拒绝非数值', () => {
    const c = col('n', { dataType: 'int' });
    expect(validateCellText('123', c)).toBeNull();
    expect(validateCellText('abc', c)).toMatch(/不是合法数值/);
    expect(validateCellText('1.5', c)).toMatch(/不接受小数/);
    expect(validateCellText('-7', c)).toBeNull();
  });

  it('DECIMAL 允许小数', () => {
    const c = col('amt', { dataType: 'decimal(12,2)' });
    expect(validateCellText('12.34', c)).toBeNull();
    expect(validateCellText('x', c)).toMatch(/不是合法数值/);
  });

  it('日期列拒绝不存在的日期（2026-02-30）', () => {
    const c = col('d', { dataType: 'datetime' });
    expect(validateCellText('2026-09-20 15:04:05', c)).toBeNull();
    expect(validateCellText('2026-02-30 00:00:00', c)).toMatch(/不存在/);
    expect(validateCellText('昨天', c)).toMatch(/不是合法日期时间/);
  });

  it('日期列允许 NOW()', () => {
    expect(validateCellText('NOW()', col('d', { dataType: 'timestamp' }))).toBeNull();
  });

  it('NOT NULL 列拒绝空值与 NULL 字面量', () => {
    const c = col('name', { dataType: 'varchar(64)', nullable: false });
    expect(validateCellText('张三', c)).toBeNull();
    expect(validateCellText('', c)).toMatch(/不允许为 NULL/);
    expect(validateCellText('NULL', c)).toMatch(/不允许为 NULL/);
  });

  it('可空列接受 NULL 字面量', () => {
    const c = col('name');
    expect(validateCellText('NULL', c)).toBeNull();
    expect(validateCellText('\\N', c)).toBeNull();
  });

  it('varchar 超长被拦', () => {
    const c = col('name', { dataType: 'varchar(4)' });
    expect(validateCellText('abcd', c)).toBeNull();
    expect(validateCellText('abcde', c)).toMatch(/超长/);
  });

  it('ENUM 只接受候选值', () => {
    const c = col('status', { dataType: "enum('paid','unpaid')" });
    expect(validateCellText('paid', c)).toBeNull();
    expect(validateCellText('done', c)).toMatch(/可选值/);
  });

  it('类型识别辅助', () => {
    expect(baseType('varchar(64)')).toBe('varchar');
    expect(isNumericType('bigint')).toBe(true);
    expect(isNumericType('int')).toBe(true);
    expect(isNumericType('varchar(10)')).toBe(false);
    expect(isTemporalType('datetime')).toBe(true);
    expect(enumValues("enum('a','b')")).toEqual(['a', 'b']);
    expect(charMaxLength('varchar(64)')).toBe(64);
    expect(charMaxLength('text')).toBeNull();
  });
});

describe('粘贴区分明确引用的文字与 SQL NULL', () => {
  const target = { startRow: 0, startCol: 0, loadedRows: 1, columns: [col('memo')], editable: true };

  it.each(['tsv', 'csv'] as const)('%s 网格复制为可能与空值混淆的字符串加引号，真正空值仍输出裸标记', format => {
    const row = [null, 'NULL', '  nUll\n', '\\N', '\u00a0\\N ', '', ' ', '\\n', '普通'];
    const columns = row.map((_, i) => `c${i}`);
    const text = serializeCopy({ format, columns, rows: [row, row], preserveNullLiterals: true });
    const line = ['NULL', '"NULL"', '"  nUll\n"', '"\\N"', '"\u00a0\\N "', '""', ' ', '\\n', '普通'].join(format === 'csv' ? ',' : '\t');
    expect(text).toBe(line + '\n' + line);
    const all = { ...target, columns: columns.map(name => col(name)) };
    const parsed = parseClipboard(text);
    expect(parsed.rows).toEqual([row.map(cellToDisplay), row.map(cellToDisplay)]);
    const plan = buildPastePlan(parsed, all);
    expect(planPasteFromText(text, all)).toEqual(plan);
    expect(plan.issues).toEqual([]);
    expect(plan.cells.map(c => c.value)).toEqual([...row, ...row]);
    const mutation = toMutationInput(plan);
    expect(mutation.updates[0].edits.map(e => e.newValue)).toEqual(row);
    expect(mutation.inserts[0].values).toEqual(Object.fromEntries(columns.map((c, i) => [c, row[i]])));
  });

  it('右键单独复制值时保护空串及标记，其余文本仍按原文复制', () => {
    for (const text of ['NULL', ' nuLl ', '\\N', ' \r\\N\t', '']) {
      expect(copyCellText(text)).toBe(`"${text}"`);
    }
    for (const text of ['\\n', ' NULL!', '普通', 'a,b', 'x\ny\t"z"']) expect(copyCellText(text)).toBe(text);
    expect(copyCellText(null)).toBe('NULL');
    expect(copyCellText(0)).toBe('0');
  });

  it('旧复制 API、未引用标记和 HTML 单元格仍按原规则处理', () => {
    const options = { format: 'tsv' as const, columns: ['a'], rows: [['NULL'], ['\\N'], [' null '], [null]] };
    for (const preserveNullLiterals of [undefined, false]) {
      const text = serializeCopy({ ...options, preserveNullLiterals });
      expect(text).toBe('NULL\n\\N\n null \nNULL');
      expect(planPasteFromText(text, target).cells.map(c => c.value)).toEqual([null, null, null, null]);
    }
    expect(planPasteFromText('<tr><td>NULL</td></tr>', target).cells[0].value).toBeNull();
    expect(planPasteFromText('<tr><td>&quot;NULL&quot;</td></tr>', target).cells[0].value).toBe('"NULL"');
  });

  it('非空文本接受显式空串和标记，裸空字段、缺列及裸标记仍报错，列重排不改变引用坐标', () => {
    const text = '""\tNULL\n\t"\\N"\n" null "\n\\N\t""';
    const all = { ...target, columns: [col('a', { nullable: false }), col('b', { nullable: false })],
      startCol: 1, columnIndexes: [1, 0] };
    const plan = planPasteFromText(text, all);
    expect(buildPastePlan(parseClipboard(text), all)).toEqual(plan);
    expect(plan.cells.map(c => [c.row, c.column, c.value])).toEqual([[0, 'b', ''], [1, 'a', '\\N'], [2, 'b', ' null '], [3, 'a', '']]);
    expect(plan.issues.map(c => [c.row, c.column, c.raw])).toEqual([[0, 'a', 'NULL'], [1, 'b', ''], [2, 'a', ''], [3, 'b', '\\N']]);
    expect(plan.issues.every(c => c.reason.includes('NOT NULL'))).toBe(true);
  });

  it('明确引用不绕开数字和长度规则，非法文字不得传给修改计划', () => {
    const numeric = { ...target, columns: [col('n', { dataType: 'int', nullable: true })] };
    const plan = planPasteFromText('""\n"NULL"\n"\\N"\n"123"\nNULL', numeric);
    expect(plan.cells.map(c => c.value)).toEqual(['123', null]);
    expect(plan.issues.map(c => c.raw)).toEqual(['', 'NULL', '\\N']);
    expect(plan.issues.every(c => c.reason.includes('不是合法数值'))).toBe(true);
    expect(planPasteFromText('"NULL"', { ...target, columns: [col('v', { dataType: 'varchar(3)' })] }).issues[0].reason).toContain('超长');
  });
});

describe('粘贴计划', () => {
  const columns = [col('id', { dataType: 'int', isPrimaryKey: true }), col('name', { dataType: 'varchar(64)' }), col('age', { dataType: 'int' })];
  const target = { startRow: 0, startCol: 0, loadedRows: 100, columns, editable: true };

  it.each(['tsv', 'csv'] as const)('%s 按实际记录数限制粘贴，空字符串与空值标记仍不同', format => {
    const text = serializeCopy({
      format, columns: ['id', 'name', 'age'],
      rows: [[1, '甲\t"乙"\r\n\n\r丙', 30], [2, '', null], [3, '\\N', 31]],
    });
    const plan = planPasteFromText(text, target, 3);
    expect(plan).toMatchObject({ rejected: null, rows: 3, cols: 3, droppedColumns: 0, issues: [] });
    expect(plan.cells.map(cell => cell.value)).toEqual(['1', '甲\t"乙"\r\n\n\r丙', '30', '2', '', null, '3', null, '31']);
    expect(planPasteFromText(text, target, 2).rejected).toMatch(/上限 2 行，本次 3 行/);
  });

  it('未闭合或错误结束的引用字段整批拒绝，提示不带值', () => {
    for (const text of ['1\t正常\t20\n2\t"隐私\r\n下一行', '1,正常,20\r2,"隐私"错误,30', '1,"隐私""']) {
      const plan = planPasteFromText(text, target);
      expect(plan).toMatchObject({ cells: [], issues: [], appendedRows: 0, rows: 0, cols: 0 });
      expect(plan.rejected).toMatch(/引号/);
      expect(plan.summary).toBe(plan.rejected);
      expect(plan.summary).not.toContain('隐私');
    }
  });

  it('正常粘贴：全列对齐，产出脏单元格', () => {
    const plan = planPasteFromText('1\t张三\t20\n2\t李四\t30\n', target);
    expect(plan.rejected).toBeNull();
    expect(plan.cells).toHaveLength(6);
    expect(plan.rows).toBe(2);
    expect(plan.cols).toBe(3);
    expect(plan.issues).toHaveLength(0);
    expect(plan.appendedRows).toBe(0);
  });

  it('从中间列起粘贴：按当前列顺序对齐', () => {
    const plan = planPasteFromText('张三\n李四\n', { ...target, startCol: 1 });
    expect(plan.cells.every((c) => c.column === 'name')).toBe(true);
    expect(plan.cells[1].value).toBe('李四');
  });

  it('粘贴跳过隐藏列，以原始列号为锚点并拒绝隐藏锚点', () => {
    const visible = { ...target, columnIndexes: [0, 2] };
    const plan = planPasteFromText('1\t27\t36', visible);
    expect(plan.cells.map(({ col, value }) => [col, value])).toEqual([[0, '1'], [2, '27']]);
    expect(plan.droppedColumns).toBe(1);
    expect(planPasteFromText('张三', { ...visible, startCol: 1 }).rejected).toMatch(/不可见/);
    expect(planPasteFromText('37', { ...visible, startCol: 2 }).cells[0].col).toBe(2);
  });

  it('列数超出剩余列 → 超出部分丢弃并提示，绝不新增列', () => {
    // 从 name 起只剩 name/age 两列；用 20 是为了让 age 这一列通过数值校验
    const plan = planPasteFromText('张三\t20\t李四\t30\n', { ...target, startCol: 1 });
    expect(plan.droppedColumns).toBe(2);
    expect(plan.dropNotice).toMatch(/已丢弃/);
    expect(plan.cells.map((c) => c.column)).toEqual(['name', 'age']);
    expect(plan.cols).toBe(2);
  });

  it('行尾之外 → 追加新行', () => {
    // 第 99 行仍是已加载行（下标 0..99 共 100 行）
    const plan = planPasteFromText('1\ta\t1\n', { ...target, startRow: 99, loadedRows: 100 });
    expect(plan.appendedRows).toBe(0);
    expect(plan.cells[0].isNewRow).toBe(false);

    // 两行：99 是已有行，100 是追加行
    const plan2 = planPasteFromText('1\ta\t1\n2\tb\t2\n', { ...target, startRow: 99, loadedRows: 100 });
    expect(plan2.appendedRows).toBe(1);
    expect(plan2.cells.some((c) => c.isNewRow && c.row === 100)).toBe(true);
  });

  it('覆盖第二条起的待新增行不重计追加，原列顺序按可见列映射，保存仍走 INSERT', () => {
    const plan = planPasteFromText('20\t4\n21\t5', {
      ...target, loadedRows: 2, draftRows: 3, startRow: 3, startCol: 2, columnIndexes: [2, 0],
    });
    expect(plan.rejected).toBeNull();
    expect(plan.appendedRows).toBe(0);
    expect(plan.summary).not.toContain('新追加');
    expect(plan.cells.map(({ row, col, value, isNewRow }) => [row, col, value, isNewRow])).toEqual([
      [3, 2, '20', true], [3, 0, '4', true], [4, 2, '21', true], [4, 0, '5', true],
    ]);
    expect(toMutationInput(plan)).toEqual({ updates: [], inserts: [
      { tempId: 'paste-3', values: { id: '4', age: '20' } },
      { tempId: 'paste-4', values: { id: '5', age: '21' } },
    ] });
  });

  it('跨已有行和草稿行时，只把超过末尾的部分算作本次新增', () => {
    const plan = planPasteFromText('2\n3\n4\n5\n6', { ...target, startRow: 1, loadedRows: 2, draftRows: 2 });
    expect(plan.rejected).toBeNull();
    expect(plan.appendedRows).toBe(2);
    expect(plan.summary).toContain('其中 2 行为新追加');
    expect(plan.cells.map(c => c.isNewRow)).toEqual([false, true, true, true, true]);
    const mutations = toMutationInput(plan);
    expect(mutations.updates.map(u => u.rowId)).toEqual(['1']);
    expect(mutations.inserts.map(i => i.values.id)).toEqual(['3', '4', '5', '6']);
  });

  it('空表可以在已有草稿末尾紧接着追加，禁止越界、异常行数和只读目标', () => {
    const pending = { ...target, loadedRows: 0, draftRows: 2, startRow: 2 };
    expect(planPasteFromText('3', pending)).toMatchObject({ rejected: null, appendedRows: 1, cells: [{ row: 2, isNewRow: true }] });
    for (const invalid of [
      { startRow: 3 }, { startRow: 1.5 }, { startRow: NaN }, { draftRows: -1 }, { draftRows: Infinity }, { editable: false },
    ]) {
      const plan = planPasteFromText('3', { ...pending, ...invalid });
      expect(plan.rejected).toBeTruthy();
      expect(plan).toMatchObject({ cells: [], issues: [], appendedRows: 0 });
    }
  });

  it('类型不匹配的格子被标出且不进入脏单元格', () => {
    const plan = planPasteFromText('1\t张三\tabc\n', target);
    expect(plan.issues).toHaveLength(1);
    expect(plan.issues[0].column).toBe('age');
    expect(plan.cells.some((c) => c.column === 'age')).toBe(false);
    expect(plan.summary).toMatch(/1 处类型不匹配/);
  });

  it('只读表（无主键/唯一键）整体拒绝 —— 红线', () => {
    const plan = planPasteFromText('1\ta\t1\n', { ...target, editable: false });
    expect(plan.rejected).toMatch(/只读/);
    expect(plan.cells).toHaveLength(0);
  });

  it('超过单次上限（默认 1000 行）整体拒绝', () => {
    const many = Array.from({ length: DEFAULT_MAX_PASTE_ROWS + 1 }, (_, i) => `${i}\ta\t1`).join('\n');
    const plan = planPasteFromText(many, target);
    expect(plan.rejected).toMatch(/上限 1000 行/);
  });

  it('空剪贴板被拒', () => {
    expect(planPasteFromText('', target).rejected).toBe('剪贴板为空');
  });

  it('起始列越界被拒', () => {
    const plan = planPasteFromText('a\n', { ...target, startCol: 99 });
    expect(plan.rejected).toMatch(/起始列超出/);
  });

  it('NULL 字面量写为 null', () => {
    const plan = planPasteFromText('1\tNULL\tNULL\n', target);
    expect(plan.cells.filter((c) => c.value === null)).toHaveLength(2);
  });

  it('汇总文案含行列数与新增行数', () => {
    const plan = planPasteFromText('1\ta\t1\n2\tb\t2\n', { ...target, startRow: 99, loadedRows: 100 });
    expect(plan.summary).toMatch(/将写入 2 行 × 3 列/);
    expect(plan.summary).toMatch(/1 行为新追加/);
  });

  it('起始行越界（远大于已加载行）整体被拒，不凭空造出行洞', () => {
    const plan = planPasteFromText('1\ta\t1\n', { ...target, startRow: 5000, loadedRows: 100 });
    expect(plan.rejected).toMatch(/起始行/);
  });
});

describe('粘贴 → mutation 桥接', () => {
  const columns = [col('id', { dataType: 'int', isPrimaryKey: true }), col('name', { dataType: 'varchar(64)' })];
  const target = { startRow: 0, startCol: 0, loadedRows: 2, columns, editable: true };

  it('已有行的改动按行分组，便于合并成单条 UPDATE', () => {
    const plan = planPasteFromText('a\nb\n', { ...target, startCol: 1 });
    const input = toMutationInput(plan);
    expect(input.updates).toHaveLength(2);
    expect(input.updates[0].edits[0]).toMatchObject({ column: 'name', newValue: 'a' });
    expect(input.inserts).toHaveLength(0);
  });

  it('追加行走 INSERT，主键不出现在 values 里（由服务端生成）', () => {
    const plan = planPasteFromText('张三\n', { ...target, startRow: 2, startCol: 1, loadedRows: 2 });
    const input = toMutationInput(plan);
    expect(input.inserts).toHaveLength(1);
    expect(input.inserts[0].values).toEqual({ name: '张三' });
    expect(input.updates).toHaveLength(0);
  });

  it('校验失败的格子不进入写语句', () => {
    const plan = planPasteFromText('123\nnot-a-number\n', {
      ...target,
      startCol: 1,
      columns: [col('id', { isPrimaryKey: true }), col('age', { dataType: 'int' })],
    });
    const input = toMutationInput(plan);
    // 两行都从 startCol=1（age）起，'123' 合法，'not-a-number' 被拦
    expect(input.updates).toHaveLength(1);
    expect(input.updates[0].edits[0].newValue).toBe('123');
  });
});

describe('Markdown 复制（A17）', () => {
  it('表头 + 分隔行 + 值行，NULL 输出 \\N', () => {
    const md = serializeCopy({ format: 'markdown', columns: ['id', 'name'], rows: [[1, '张三'], [2, null]] });
    const lines = md.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('| id | name |');
    expect(lines[1]).toBe('| --- | --- |');
    expect(lines[2]).toBe('| 1 | 张三 |');
    expect(lines[3]).toBe('| 2 | \\N |');
  });

  it('竖线转义 \\|、换行转 <br>（与 core-export 的 toMarkdownTable 同一套规则，各自独立实现）', () => {
    const md = serializeCopy({ format: 'markdown', columns: ['a|b'], rows: [['x\ny']] });
    expect(md).toBe('| a\\|b |\n| --- |\n| x<br>y |');
  });

  it('CRLF 也转 <br>', () => {
    const md = serializeCopy({ format: 'markdown', columns: ['v'], rows: [['a\r\nb']] });
    expect(md.split('\n')[2]).toBe('| a<br>b |');
  });

  it('Date 用 ISO 格式（对齐 toMarkdownTable，与 TSV 的秒级展示刻意不同）', () => {
    const md = serializeCopy({ format: 'markdown', columns: ['t'], rows: [[new Date(Date.UTC(2026, 0, 2, 3, 4, 5))]] });
    expect(md).toContain('2026-01-02T03:04:05');
  });

  it('二进制显示为长度摘要，不产出逗号数字垃圾', () => {
    const md = serializeCopy({ format: 'markdown', columns: ['blob'], rows: [[new Uint8Array(4)]] });
    expect(md.split('\n')[2]).toBe('| (二进制 4 B) |');
  });

  it('INSERT/UPDATE 缺表名 → 空串而不是抛错（网格无表上下文时静默降级）', () => {
    expect(serializeCopy({ format: 'insert', columns: ['id'], rows: [[1]] })).toBe('');
    expect(serializeCopy({ format: 'update', columns: ['id'], rows: [[1]] })).toBe('');
    expect(formatNeedsTableContext('insert')).toBe(true);
    expect(formatNeedsTableContext('tsv')).toBe(false);
  });

  it('INSERT 带库名与表名时用限定名', () => {
    const sql = serializeCopy({ format: 'insert', database: 'shop', table: 'orders', columns: ['id'], rows: [[1]] });
    expect(sql).toContain('`shop`.`orders`');
  });
});

describe('选中区 → 行（rowsFromSelection，⌘C 数据源 A17）', () => {
  /** 3×3 网格，值 = `${row},${col}`，便于断言对位 */
  function grid() {
    return {
      rowCount: 3,
      colCount: 3,
      columnIndexes: [0, 1, 2],
      valueAt: (r: number, c: number) => `${r},${c}`,
    };
  }

  it('矩形选区按块解码，列与每行对齐', () => {
    const res = rowsFromSelection({ ...grid(), ranges: [{ r0: 0, c0: 1, r1: 1, c1: 2 }], focusRow: 0 });
    expect(res.rows).toEqual([
      ['0,1', '0,2'],
      ['1,1', '1,2'],
    ]);
    expect(res.columnIndexes).toEqual([1, 2]);
    expect(res.cells).toBe(4);
    expect(res.truncated).toBe(false);
  });

  it('无选区退化为复制聚焦行（全部参与列）', () => {
    const res = rowsFromSelection({ ...grid(), ranges: [], focusRow: 2 });
    expect(res.rows).toEqual([['2,0', '2,1', '2,2']]);
    expect(res.cells).toBe(3);
  });

  it('隐藏列不参与复制（用户看不见的数据不该进剪贴板）', () => {
    const res = rowsFromSelection({
      ...grid(),
      columnIndexes: [0, 2],
      ranges: [{ r0: 0, c0: 0, r1: 0, c1: 2 }],
      focusRow: 0,
    });
    expect(res.columnIndexes).toEqual([0, 2]);
    expect(res.rows).toEqual([['0,0', '0,2']]);
  });

  it('多重选区取最近一块（矩形语义，与 Excel 复制最后一块一致）', () => {
    const res = rowsFromSelection({
      ...grid(),
      ranges: [
        { r0: 0, c0: 0, r1: 0, c1: 0 },
        { r0: 2, c0: 2, r1: 2, c1: 2 },
      ],
      focusRow: 0,
    });
    expect(res.rows).toEqual([['2,2']]);
  });

  it('超上限截断并如实标记', () => {
    const res = rowsFromSelection({ ...grid(), ranges: [{ r0: 0, c0: 0, r1: 2, c1: 2 }], focusRow: 0 }, 4);
    expect(res.cells).toBe(4);
    expect(res.truncated).toBe(true);
  });

  it('选区越界被钳制到网格边界，不抛异常', () => {
    const res = rowsFromSelection({ ...grid(), ranges: [{ r0: -5, c0: 0, r1: 99, c1: 9 }], focusRow: 0 });
    expect(res.rows).toHaveLength(3);
    expect(res.columnIndexes).toEqual([0, 1, 2]);
  });

  it('空网格 + 无选区 → 空结果', () => {
    const res = rowsFromSelection({ ...grid(), rowCount: 0, ranges: [], focusRow: 2 });
    expect(res.rows).toEqual([]);
  });

  it('选区列与参与列无交集 → 空结果（如全选后仅隐藏列可见的极端情况）', () => {
    const res = rowsFromSelection({
      ...grid(),
      columnIndexes: [1],
      ranges: [{ r0: 0, c0: 0, r1: 0, c1: 0 }],
      focusRow: 0,
    });
    expect(res.rows).toEqual([]);
  });
});

/**
 * T23：单列 IN 清单。
 *
 * 这组的断言重点全在「会静默改变查询结果」的地方 —— NULL、去重、截断。
 * 每一条「不给 X」的断言都配一条「给了 Y」的对照，否则把实现改成恒返回空也能全绿。
 */
describe('T23 buildInList（单列 IN 清单）', () => {
  it('基本形态：字符串加引号、数字不加', () => {
    const r = buildInList({ column: 'order_no', values: ['A01', 'A02', 7] });
    expect(r.ok).toBe(true);
    expect(r.condition).toBe("`order_no` IN ('A01', 'A02', 7)");
    expect(r.used).toBe(3);
  });

  it('🔴 NULL 不进 IN 列表，而是补 OR IS NULL（写进 IN 会永远匹配不上）', () => {
    const r = buildInList({ column: 'note', values: ['a', null, 'b'] });
    expect(r.ok).toBe(true);
    expect(r.condition).toBe("(`note` IN ('a', 'b') OR `note` IS NULL)");
    // 反向对照：NULL 真的没被写进 IN 里
    expect(r.condition).not.toContain('NULL,');
    expect(r.nullCount).toBe(1);
    expect(r.used).toBe(2);
  });

  it('🔴 全是 NULL → 只给 IS NULL，不产出语法错误的 IN ()', () => {
    const r = buildInList({ column: 'note', values: [null, null, undefined] });
    expect(r.ok).toBe(true);
    expect(r.condition).toBe('`note` IS NULL');
    expect(r.condition).not.toContain('IN');
  });

  it('去重：重复值只出现一次，并如实报去重个数', () => {
    const r = buildInList({ column: 'id', values: [1, 1, 2, 2, 2, 3] });
    expect(r.condition).toBe('`id` IN (1, 2, 3)');
    expect(r.used).toBe(3);
    expect(r.deduped).toBe(3);
  });

  it('空串与 NULL 严格区分（空串是合法字面量，要进 IN）', () => {
    const r = buildInList({ column: 'note', values: ['', null] });
    expect(r.condition).toBe("(`note` IN ('') OR `note` IS NULL)");
  });

  it('BIGINT 以字符串形态到达 → 按字符串去重、加引号导出（不退化成 number）', () => {
    const a = '9007199254740993'; // 2^53 + 1，Number 会丢精度
    const r = buildInList({ column: 'big_no', values: [a, a] });
    expect(r.condition).toBe(`\`big_no\` IN ('${a}')`);
    expect(r.deduped).toBe(1);
    expect(r.used).toBe(1);
  });

  it('字符串里的引号/反斜杠按 sqlLiteral 口径转义（不另写一套）', () => {
    const r = buildInList({ column: 'name', values: ["O'Brien", 'a\\b'] });
    expect(r.condition).toBe("`name` IN ('O''Brien', _utf8mb4 X'615c62')");
    const mixed = buildInList({ column: 'name', values: ['a\r\n', 'a\r\n', '', null, 'NULL', Uint8Array.of(0, 255)] });
    expect(mixed).toMatchObject({
      condition: "(`name` IN (_utf8mb4 X'610d0a', '', 'NULL', X'00ff') OR `name` IS NULL)",
      used: 4, deduped: 1, nullCount: 1, truncated: false,
    });
  });

  it('列名里的反引号被翻倍转义（列名本身也是注入面）', () => {
    const r = buildInList({ column: 'we`ird', values: [1] });
    expect(r.condition).toBe('`we``ird` IN (1)');
  });

  it('🔴 上限：到顶截断并显式标记，不静默少给值', () => {
    const r = buildInList({ column: 'id', values: [1, 2, 3, 4, 5], limit: 3 });
    expect(r.condition).toBe('`id` IN (1, 2, 3)');
    expect(r.truncated).toBe(true);
    expect(r.used).toBe(3);
    // 反向对照：没到顶时 truncated 必须为 false（否则这条断言退化成恒真）
    expect(buildInList({ column: 'id', values: [1, 2, 3], limit: 3 }).truncated).toBe(false);
  });

  it('拒绝：没有列名（行号右键）', () => {
    const r = buildInList({ column: '  ', values: [1] });
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('单列');
  });

  it('拒绝：一个值都没有', () => {
    expect(buildInList({ column: 'id', values: [] }).ok).toBe(false);
  });

  it('拒绝：全是重复项时若同时有 NULL，仍要给出 IS NULL（不算空）', () => {
    const r = buildInList({ column: 'note', values: [null] });
    expect(r.ok).toBe(true);
    expect(r.condition).toBe('`note` IS NULL');
  });
});

// ---------- 0.11.0 CS-03/CS-05：整列复制 ----------

describe('整列复制（rowsFromSelection + selectedColumns）', () => {
  /** 3×4 网格，值 = `${row},${col}` */
  function grid() {
    return {
      rowCount: 3,
      colCount: 4,
      columnIndexes: [0, 1, 2, 3],
      valueAt: (r: number, c: number) => `${r},${c}`,
      ranges: [],
      focusRow: 0,
    };
  }

  it('单列 × 全部行', () => {
    const res = rowsFromSelection({ ...grid(), selectedColumns: [2] }, COPY_COLUMN_CELL_LIMIT);
    expect(res.columnMode).toBe(true);
    expect(res.columnIndexes).toEqual([2]);
    expect(res.rows).toEqual([['0,2'], ['1,2'], ['2,2']]);
    expect(res.cells).toBe(3);
  });

  it('非连续多列按列序拼接，产出规整矩形（TSV 可回贴）', () => {
    const res = rowsFromSelection({ ...grid(), selectedColumns: [3, 1] }, COPY_COLUMN_CELL_LIMIT);
    expect(res.columnIndexes).toEqual([1, 3]); // 升序，不是点击序
    expect(res.rows).toEqual([
      ['0,1', '0,3'],
      ['1,1', '1,3'],
      ['2,1', '2,3'],
    ]);
  });

  it('连续多列自然成段', () => {
    const res = rowsFromSelection({ ...grid(), selectedColumns: [1, 2] }, COPY_COLUMN_CELL_LIMIT);
    expect(res.columnIndexes).toEqual([1, 2]);
    expect(res.rows[0]).toEqual(['0,1', '0,2']);
  });

  it('🔴 列选区优先级最高：压过行勾选与矩形选区', () => {
    const res = rowsFromSelection(
      {
        ...grid(),
        selectedColumns: [1],
        selectedRows: [0],
        ranges: [{ r0: 0, c0: 0, r1: 0, c1: 3 }],
      },
      COPY_COLUMN_CELL_LIMIT,
    );
    expect(res.columnIndexes).toEqual([1]);
    expect(res.rows.length).toBe(3); // 全部行，不是勾选的那一行
  });

  it('隐藏列不进剪贴板（与矩形选区同一口径）', () => {
    const res = rowsFromSelection(
      { ...grid(), columnIndexes: [0, 2], selectedColumns: [1, 2] },
      COPY_COLUMN_CELL_LIMIT,
    );
    expect(res.columnIndexes).toEqual([2]); // 列 1 已隐藏
  });

  it('越界列号被丢弃；全部越界则退化为普通语义', () => {
    const res = rowsFromSelection({ ...grid(), selectedColumns: [9, -1] }, COPY_COLUMN_CELL_LIMIT);
    expect(res.columnMode).toBe(false);
    expect(res.rows).toEqual([['0,0', '0,1', '0,2', '0,3']]); // 退化为聚焦行
  });

  it('空结果集：columnMode 仍为 true 但零行', () => {
    const res = rowsFromSelection(
      { ...grid(), rowCount: 0, selectedColumns: [1] },
      COPY_COLUMN_CELL_LIMIT,
    );
    expect(res.columnMode).toBe(true);
    expect(res.rows).toEqual([]);
  });

  it('🔴 CS-05：整列上限远大于矩形选区（2 万格只给 20 万行的 10%）', () => {
    expect(COPY_COLUMN_CELL_LIMIT).toBeGreaterThan(COPY_CELL_LIMIT * 10);
  });

  it('截断时如实标记 omittedRows（调用方必须转成可见回执）', () => {
    const res = rowsFromSelection({ ...grid(), selectedColumns: [0, 1] }, 2);
    expect(res.truncated).toBe(true);
    expect(res.columnMode).toBe(true);
    expect(res.rows.length).toBe(1); // 上限 2 格 = 1 行 × 2 列
    expect(res.omittedRows).toBe(2); // 3 行里漏了 2 行
  });

  it('未截断时 omittedRows 恒为 0', () => {
    const res = rowsFromSelection({ ...grid(), selectedColumns: [0] }, COPY_COLUMN_CELL_LIMIT);
    expect(res.truncated).toBe(false);
    expect(res.omittedRows).toBe(0);
  });

  it('矩形选区语义不受影响：columnMode=false 且 omittedRows=0', () => {
    const res = rowsFromSelection({ ...grid(), ranges: [{ r0: 0, c0: 1, r1: 1, c1: 2 }], focusRow: 0 });
    expect(res.columnMode).toBe(false);
    expect(res.omittedRows).toBe(0);
    expect(res.rows.length).toBe(2);
  });
});

describe('UPDATE 文本的整批定位校验', () => {
  const options = {
    format: 'update' as const, table: 't', columns: ['id', 'name'], locateColumns: ['id'],
  };

  it.each([null, undefined, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
    '只要一行的定位值 %s 无法可靠匹配，整批不输出', (key) => {
      expect(serializeCopy({ ...options, rows: [[1, 'a'], [key, 'b']] })).toBe('');
    },
  );

  it('拒绝定位列重复、拷贝列歧义及不完整行', () => {
    const rows = [[1, 'a']];
    expect(serializeCopy({ ...options, rows, locateColumns: ['id', 'id'] })).toBe('');
    expect(serializeCopy({ ...options, rows: [[1, 2, 'a']], columns: ['id', 'id', 'name'] })).toBe('');
    expect(serializeCopy({ ...options, rows: [[1]] })).toBe('');
  });

  it('原始空文本、空二进制和 0 都不等同于 NULL', () => {
    const rows = [['', 'x'], [new Uint8Array(0), 'y'], [0, 'z']];
    expect(serializeCopy({ ...options, rows })).toBe(
      "UPDATE `t` SET `name` = 'x' WHERE `id` = '';\n" +
      "UPDATE `t` SET `name` = 'y' WHERE `id` = _binary'';\n" +
      "UPDATE `t` SET `name` = 'z' WHERE `id` = 0;",
    );
  });
});

describe('PostgreSQL 剪贴板条件字面量', () => {
  it('普通文本加倍单引号，反斜杠和控制符使用 E 字符串，保留时间微秒', () => {
    expect(pgConditionLiteral("O'Reilly")).toBe("'O''Reilly'");
    expect(pgConditionLiteral("a\\n\\'b\n\t\r")).toBe("E'a\\\\n\\\\''b\\u000a\\u0009\\u000d'");
    expect(pgConditionLiteral('2026-12-14 01:02:03.123456+00')).toBe("'2026-12-14 01:02:03.123456+00'");
    expect(pgConditionLiteral('')).toBe("''");
    expect(pgConditionLiteral('NULL')).toBe("'NULL'");
    expect(pgConditionLiteral(null)).toBe('NULL');
    expect(pgConditionLiteral(true)).toBe('TRUE');
    expect(pgConditionLiteral(false)).toBe('FALSE');
  });

  it('精确数字按类型与格式双重判定，文本保持引号', () => {
    expect(pgConditionLiteral('9007199254740993.01', { oid: 1700 })).toBe('9007199254740993.01');
    expect(pgConditionLiteral('-9007199254740993', { dataType: 'bigint' })).toBe('-9007199254740993');
    expect(pgConditionLiteral('0012', { dataType: 'text' })).toBe("'0012'");
    expect(pgConditionLiteral('0012', { oid: 25, dataType: 'integer' })).toBe("'0012'");
    expect(pgConditionLiteral("12' OR '1", { oid: 20 })).toBe("'12'' OR ''1'");
  });

  it('原始字节按视图范围无损转换，空字节不同于 NULL', () => {
    expect(pgConditionLiteral(new Uint8Array([1, 0, 255, 2]).subarray(1, 3))).toBe("pg_catalog.decode('00ff', 'hex')");
    expect(pgConditionLiteral(new Uint8Array())).toBe("pg_catalog.decode('', 'hex')");
  });

  it.each([undefined, '\0', 'bad\ud800', NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, new Date(NaN)])(
    '拒绝不可无损表示的值 %s', value => expect(pgConditionLiteral(value)).toBeNull(),
  );

  it('json 不支持等值比较，jsonb 和 IS NULL 可用', () => {
    expect(pgConditionLiteral('{}', { oid: 114 })).toBeNull();
    expect(pgConditionLiteral('{}', { dataType: 'json' })).toBeNull();
    expect(pgConditionLiteral('{}', { oid: 3802 })).toBe("'{}'");
    expect(pgConditionLiteral(null, { oid: 114 })).toBe('NULL');
  });
});

describe('PostgreSQL 单列 IN 清单', () => {
  const column = ' a.b"c ';
  const postgres = { oid: 25 };

  it('逐字引用标识符，保留空白、单引号、反斜杠、空串和文本 NULL', () => {
    const result = buildInList({ column, postgres, values: ["O'Brien", 'a\\b', '', 'NULL', null, 'NULL'] });
    expect(result).toMatchObject({
      ok: true, used: 4, deduped: 1, nullCount: 1, truncated: false,
      condition: '(" a.b""c " IN (\'O\'\'Brien\', E\'a\\\\b\', \'\', \'NULL\') OR " a.b""c " IS NULL)',
    });
    expect(buildInList({ column: '  ', postgres, values: [null] }).condition).toBe('"  " IS NULL');
    expect(buildInList({ column: ' a.b ', values: ['x'] }).condition).toBe("` a.b ` IN ('x')");
  });

  it('读取原始二进制和零字节，NULL 独立分组', () => {
    const data = Uint8Array.of(0, 255);
    const result = buildInList({ column: 'bytes', postgres: { oid: 17 }, values: [data, new Uint8Array(), data, null] });
    expect(result).toMatchObject({
      ok: true, used: 2, deduped: 1, nullCount: 1,
      condition: '("bytes" IN (pg_catalog.decode(\'00ff\', \'hex\'), pg_catalog.decode(\'\', \'hex\')) OR "bytes" IS NULL)',
    });
    expect(buildInList({ column: 'bytes', postgres: { oid: 17 }, values: [null, null] }).condition).toBe('"bytes" IS NULL');
  });

  it('按 OID 或表结构保留精确数值，布尔和 jsonb 沿用行条件口径', () => {
    const values = ['9007199254740993.01', '0.12345678901234567890'];
    for (const type of [{ oid: 1700 }, { dataType: 'numeric(48,20)' }]) {
      expect(buildInList({ column: 'n', postgres: type, values }).condition)
        .toBe('"n" IN (9007199254740993.01, 0.12345678901234567890)');
    }
    expect(buildInList({ column: 'b', postgres: { oid: 16 }, values: [true, false] }).condition).toBe('"b" IN (TRUE, FALSE)');
    expect(buildInList({ column: 'd', postgres: { oid: 3802 }, values: ['{}'] }).condition).toBe('"d" IN (\'{}\')');
  });

  it('无法完整表达的一个值使整条失败，不能静默省略或降级到 NULL', () => {
    for (const value of [undefined, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, 'NUL\0']) {
      expect(buildInList({ column, postgres, values: ['a', value, null] })).toMatchObject({ ok: false, condition: '' });
    }
    expect(buildInList({ column, postgres: { oid: 114 }, values: [null, '{}'] })).toMatchObject({ ok: false, condition: '' });
    for (const name of ['a\0b', '超'.repeat(22)]) {
      expect(buildInList({ column: name, postgres, values: ['x'] })).toMatchObject({ ok: false, condition: '' });
    }
    expect(buildInList({ column: 'x\0y', values: [1] })).toMatchObject({ ok: false, condition: '' });
  });

  it('达到上限后仍计入 SQL NULL，菜单预告与实际清单一致', () => {
    const plan = planInList({ column: 'id', postgres: { oid: 23 }, values: [2, 2, 3, 4, null], limit: 2 });
    if (!plan.ok) throw new Error(plan.reason);
    const stats = { used: 2, deduped: 1, nullCount: 1, truncated: true };
    expect(plan).toMatchObject(stats);
    expect(plan.build()).toMatchObject({ ...stats, condition: '("id" IN (2, 3) OR "id" IS NULL)' });
  });

  it('菜单统计不展开二进制，点击复制时才调用字面量构造', () => {
    let reads = 0;
    const bytes = Uint8Array.of(255);
    const iterator = bytes[Symbol.iterator].bind(bytes);
    bytes[Symbol.iterator] = () => { reads++; return iterator(); };
    for (const pg of [undefined, { oid: 17 }]) {
      reads = 0;
      const plan = planInList({ column: 'b', postgres: pg, values: [bytes] });
      if (!plan.ok) throw new Error(plan.reason);
      expect(plan.used).toBe(1);
      expect(reads).toBe(0);
      expect(plan.build().condition).toContain("'ff'");
      expect(reads).toBe(1);
    }
  });
});

it('单列 IN 迭代器没有提供值时拒绝生成 IS NULL', () => {
  const empty = new Set<string>().values();
  expect(planInList({ column: 'id', values: empty })).toMatchObject({ ok: false, condition: '' });
});
