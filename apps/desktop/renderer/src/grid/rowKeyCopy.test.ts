import { describe, expect, it } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { COPY_CELL_LIMIT, IN_LIST_LIMIT, rowsFromSelection, serializeCopy } from '@dbstudio/core-clipboard';
import { FilteredResultRows } from '../editor/resultGridFilter';
import { buildQueryInsertCopy, buildRowKeyCopy, buildUpdateCopy, buildVisibleRowCondition, planGridInList } from './rowKeyCopy';
import { GridDataSource } from './useGridData';
import type { GridColumn } from './DataGrid';

const columns: GridColumn[] = [
  { name: 'key`part', dataType: 'bigint unsigned', width: 150, isPrimaryKey: true },
  { name: 'stamp', dataType: 'datetime(6)', width: 150, isPrimaryKey: true },
];
const keys = columns.map((column) => column.name);
const timestamp = '2026-12-14 11:22:33.123456';

describe('buildRowKeyCopy', () => {
  it('按定位键顺序保留 BIGINT 和 DATETIME(6)，用数据库原值排除草稿覆盖', () => {
    const source = new GridDataSource(encodeColumnar([[timestamp, '18446744073709551615']], [...keys].reverse()));
    source.setDirty(0, 1, '5');

    expect(buildRowKeyCopy(source, columns, keys, 0)).toEqual({
      primaryKey: "(18446744073709551615, '2026-12-14 11:22:33.123456')",
      where: "WHERE `key``part` = 18446744073709551615 AND `stamp` = '2026-12-14 11:22:33.123456'",
    });
  });

  it('不会把复合主键中的一部分误当成完整主键或定位条件', () => {
    const source = new GridDataSource(encodeColumnar([['17', timestamp]], keys));

    expect(buildRowKeyCopy(source, columns, [keys[0]], 0)).toBeNull();
  });

  it('拒绝缺失的键列、歧义列名、越界行和未提交新增行', () => {
    const source = new GridDataSource(encodeColumnar([['17']], [keys[0]]));
    expect(buildRowKeyCopy(source, columns, keys, 0)).toBeNull();

    const duplicate = new GridDataSource(encodeColumnar([['17', '18', timestamp]], [keys[0], ...keys]));
    expect(buildRowKeyCopy(duplicate, columns, keys, 0)).toBeNull();

    const complete = new GridDataSource(encodeColumnar([['17', timestamp]], keys));
    complete.setExtraRows(1);
    complete.setDirty(1, 0, '18');
    expect(buildRowKeyCopy(complete, columns, keys, 1)).toBeNull();
    expect(buildRowKeyCopy(complete, columns, keys, -1)).toBeNull();
    expect(buildRowKeyCopy(complete, columns, keys, 0.5)).toBeNull();
  });

  it('可空唯一键按 IS NULL 处理，保留空串，文本数字不转成数值', () => {
    const names = ['null_key', 'empty_key', 'code'];
    const metadata = names.map((name) => ({ name, dataType: 'varchar(8)', width: 100 }));
    const source = new GridDataSource(encodeColumnar([[null, '', '0009']], names));

    expect(buildRowKeyCopy(source, metadata, names, 0)).toEqual({
      primaryKey: null,
      where: "WHERE `null_key` IS NULL AND `empty_key` = '' AND `code` = '0009'",
    });
  });

  it('单列主键复制原文本，SQL 条件转义文本并保留二进制值', () => {
    const binary: GridColumn = { name: 'code', dataType: 'binary(2)', width: 100, isPrimaryKey: true };
    const binarySource = new GridDataSource(encodeColumnar([[Uint8Array.of(0, 255)]], [binary.name]));
    expect(buildRowKeyCopy(binarySource, [binary], [binary.name], 0)).toEqual({
      primaryKey: "X'00ff'",
      where: "WHERE `code` = X'00ff'",
    });

    const text: GridColumn = { ...binary, dataType: 'varchar(20)' };
    const textSource = new GridDataSource(encodeColumnar([["O'Brien\\"]], [text.name]));
    expect(buildRowKeyCopy(textSource, [text], [text.name], 0)).toEqual({
      primaryKey: "O'Brien\\",
      where: "WHERE `code` = _utf8mb4 X'4f27427269656e5c'",
    });
  });
});

describe('buildVisibleRowCondition', () => {
  it('MySQL 行条件使用原始文本，避免会话模式改变反斜杠、控制符和引号', () => {
    const names = ['path', 'name', 'note'];
    const source = new GridDataSource(encodeColumnar([["O'Brien\\", "O'Reilly", 'a\r\n']], names));
    source.setDirty(0, 0, '未保存');
    const visible = names.map((name, originalIndex) => ({ col: { name, width: 100, dataType: 'text' }, originalIndex }));
    expect(buildVisibleRowCondition(source, visible, 0)).toBe(
      "`path` = _utf8mb4 X'4f27427269656e5c' AND `name` = 'O''Reilly' AND `note` = _utf8mb4 X'610d0a'",
    );
  });

  it('采用可见列顺序及原值，区分 NULL 和空串', () => {
    const columns = ['a`b', 'empty', 'hidden'].map((name) => ({ name, width: 100, dataType: 'varchar(8)' }));
    const source = new GridDataSource(encodeColumnar([[null, '', 'omitted']], columns.map(({ name }) => name)));
    source.setDirty(0, 0, '草稿');
    const visible = [{ col: columns[1], originalIndex: 1 }, { col: columns[0], originalIndex: 0 }];
    expect(buildVisibleRowCondition(source, visible, 0)).toBe("`empty` = '' AND `a``b` IS NULL");
    expect(buildVisibleRowCondition(source, visible, 1)).toBeNull();
  });
});

describe('复制 UPDATE 的定位键原值与非键草稿', () => {
  const fields = [
    { name: 'id', dataType: 'bigint', isPrimaryKey: true, width: 120 },
    { name: 'name', dataType: 'text', width: 120 },
  ];
  const selection = { ranges: [], focusRow: 0, columnIndexes: [0, 1] };
  const fresh = () => new GridDataSource(encodeColumnar([[1, 'A'], [2, 'B'], [3, 'C']], ['id', 'name']));

  it('主键改成另一个已有键后，只用原始值定位，非键字段保留当前内容', () => {
    const source = fresh();
    source.setDirty(0, 0, '2');
    source.setDirty(0, 1, "O'Reilly");
    source.setDirty(2, 0, '1');
    source.setDirty(2, 1, null);
    const result = buildUpdateCopy(source, fields, ['id'], { ...selection, selectedRows: [2, 0] }, 'db', 't');
    expect(result.text).toBe(
      "UPDATE `db`.`t` SET `name` = 'O''Reilly' WHERE `id` = 1;\n" +
      'UPDATE `db`.`t` SET `name` = NULL WHERE `id` = 3;',
    );
    expect(source.value(0, 0)).toBe('2');
  });

  it('选中列重排后仍按复合键定义顺序定位，保留 BIGINT、DECIMAL 和时间微秒', () => {
    const cols = [...columns, { name: 'fee', dataType: 'decimal(28,8)', width: 120, isPrimaryKey: true }, fields[1]];
    const source = new GridDataSource(encodeColumnar([['18446744073709551615', timestamp, '11111111111111111.12345678', 'A']],
      cols.map(c => c.name)));
    source.setDirty(0, 0, '0');
    source.setDirty(0, 2, '5');
    const result = buildUpdateCopy(source, cols, ['fee', ...keys], { ...selection, columnIndexes: [3, 2, 0, 1] }, 'db', 't');
    expect(result.text).toBe("UPDATE `db`.`t` SET `name` = 'A' WHERE `fee` = 11111111111111111.12345678" +
      " AND `key``part` = 18446744073709551615 AND `stamp` = '2026-12-14 11:22:33.123456';");
  });

  it('未保存新行即使手填了键，也不能和已加载行混合输出', () => {
    const source = fresh();
    source.setExtraRows(1);
    source.setDirty(3, 0, '4');
    const result = buildUpdateCopy(source, fields, ['id'], { ...selection, selectedRows: [0, 3] }, 'db', 't');
    expect(result.text).toBe('');
    expect(result.reason).toContain('新增行');
  });

  it('可空唯一键原值为 NULL 时拒绝整批，非 NULL 空串可复制', () => {
    const fields = [{ name: 'code', dataType: 'varchar(12)', width: 80 }, { name: 'v', dataType: 'int', width: 80 }];
    const source = new GridDataSource(encodeColumnar([['', 1], [null, 2]], ['code', 'v']));
    source.setDirty(1, 0, 'saved');
    expect(buildUpdateCopy(source, fields, ['code'], selection, 'db', 't').text).toContain("WHERE `code` = '';");
    const result = buildUpdateCopy(source, fields, ['code'], { ...selection, selectedRows: [0, 1] }, 'db', 't');
    expect(result.text).toBe('');
    expect(result.reason).toContain('NULL');
  });

  it('拒绝隐藏或漏选键、缺少非键列、复合键残缺、列错配和截断，给出原因', () => {
    const source = fresh();
    const partial = fields.map(c => ({ ...c, isPrimaryKey: true }));
    for (const result of [
      buildUpdateCopy(source, fields, ['id'], { ...selection, columnIndexes: [1] }, 'db', 't'),
      buildUpdateCopy(source, fields, ['id'], { ...selection, selectedColumns: [1] }, 'db', 't'),
      buildUpdateCopy(source, fields, ['id'], { ...selection, columnIndexes: [0] }, 'db', 't'),
      buildUpdateCopy(source, partial, ['id'], selection, 'db', 't'),
      buildUpdateCopy(source, [...fields].reverse(), ['id'], selection, 'db', 't'),
      buildUpdateCopy(source, fields, ['id'], { ...selection, selectedRows: [0, 2] }, 'db', 't', 3),
      buildUpdateCopy(source, fields, ['id'], { ...selection, selectedRows: [0, 8] }, 'db', 't'),
    ]) {
      expect(result.text).toBe('');
      expect(result.reason).not.toBe('');
    }
  });
});

describe('PostgreSQL 复制 WHERE 定位条件与当前行条件', () => {
  const fields: GridColumn[] = [
    { name: 'a.b"c', dataType: 'bigint', width: 90, isPrimaryKey: true },
    { name: 'token', dataType: 'bytea', width: 90, isPrimaryKey: true },
    { name: 'note', dataType: 'text', width: 100 },
    { name: 'ready', dataType: 'boolean', width: 90 },
  ];
  const visible = fields.map((col, originalIndex) => ({ col, originalIndex }));
  const source = new GridDataSource(encodeColumnar([
    ['9007199254740993', Uint8Array.of(0, 255), "O'Brien\\", false],
    ['2', new Uint8Array(), '', true],
    ['3', new Uint8Array(), null, null],
  ], fields.map(c => c.name)));

  it('复合键按定义顺序定位，使用原值和逐列引用，忽略草稿', () => {
    source.setDirty(0, 0, '2');
    source.setDirty(0, 1, '草稿');
    expect(buildRowKeyCopy(source, fields, ['token', 'a.b"c'], 0, true)).toEqual({
      primaryKey: "(pg_catalog.decode('00ff', 'hex'), 9007199254740993)",
      where: 'WHERE "token" = pg_catalog.decode(\'00ff\', \'hex\') AND "a.b""c" = 9007199254740993',
    });
    expect(buildRowKeyCopy(source, fields, ['token'], 0, true)).toBeNull();
  });

  it('可见列顺序不变，转义、空二进制、布尔、空串和 NULL 可区分', () => {
    expect(buildVisibleRowCondition(source, visible.slice(1), 0, true)).toBe(
      '"token" = pg_catalog.decode(\'00ff\', \'hex\') AND "note" = E\'O\'\'Brien\\\\\' AND "ready" = FALSE',
    );
    expect(buildVisibleRowCondition(source, visible.slice(1), 1, true)).toBe(
      '"token" = pg_catalog.decode(\'\', \'hex\') AND "note" = \'\' AND "ready" = TRUE',
    );
    expect(buildVisibleRowCondition(source, visible.slice(2), 2, true)).toBe('"note" IS NULL AND "ready" IS NULL');
  });

  it('查询结果按载荷 OID 识别 json 与 jsonb，任一列无法比较就整行拒绝', () => {
    const cols = ['id', 'doc'].map((name) => ({ name, width: 100, dataType: 'STR' }));
    const make = (oid: number) => new GridDataSource(encodeColumnar([['9007199254740993', '{}']], cols.map(({ name }, i) => ({
      name, typeCode: 0, postgres: { oid: i === 0 ? 20 : oid, tableOid: 1, attributeNumber: i + 1 },
    }))));
    const selected = cols.map((col, originalIndex) => ({ col, originalIndex }));
    expect(buildVisibleRowCondition(make(114), selected, 0, true)).toBeNull();
    expect(buildVisibleRowCondition(make(3802), selected, 0, true)).toBe('"id" = 9007199254740993 AND "doc" = \'{}\'');
    expect(buildVisibleRowCondition(make(114), [selected[0]], 0, true)).toBe('"id" = 9007199254740993');
  });

  it('非法标识符与不可复制的原值均安全拒绝，不生成半截条件', () => {
    for (const [name, value] of [['invalid\0name', 'a'], ['ok', 'a\0b'], ['ok', Infinity]] as const) {
      const bad = new GridDataSource(encodeColumnar([[1, value]], ['id', name]));
      const cols = ['id', name].map(n => ({ name: n, dataType: 'text', width: 100 }));
      expect(buildVisibleRowCondition(bad, cols.map((col, originalIndex) => ({ col, originalIndex })), 0, true)).toBeNull();
      expect(buildRowKeyCopy(bad, cols, ['id', name], 0, true)).toBeNull();
    }
  });
});

describe('单列 IN 清单只读取右键所在的原列', () => {
  const fields = [0, 1].map(() => ({ name: 'same', dataType: 'STR', width: 100 }));
  const menu = { column: 'same', col: 1, row: 0, rows: [] as number[] };
  const fresh = () => new GridDataSource(encodeColumnar([[1, 2], [3, 4], [5, null]], ['same', 'same']));

  it('同名列单选、隐藏首列后多选和草稿均按原列序取值', () => {
    const source = fresh();
    expect(planGridInList(source, fields, [0, 1], menu)?.plan.build().condition).toBe('`same` IN (2)');
    expect(planGridInList(source, fields, [1], { ...menu, rows: [0, 1] })?.plan.build().condition)
      .toBe('`same` IN (2, 4)');
    source.setDirty(1, 1, 'new');
    expect(planGridInList(source, fields, [1], { ...menu, rows: [0, 1] })?.plan.build().condition)
      .toBe("`same` IN (2, 'new')");
    expect(source.reader.stats.cellsDecoded).toBe(4);
  });

  it('本地筛选结果按可见行读取，列的 PostgreSQL OID 也取自同一索引', () => {
    const source = new GridDataSource(encodeColumnar([['{}', '1.01'], ['{}', '9007199254740993.01'], ['{}', null]],
      fields.map(({ name }, i) => ({ name, typeCode: 0, postgres: { oid: i === 0 ? 114 : 1700, tableOid: 1, attributeNumber: i + 1 } }))));
    const filtered = new FilteredResultRows(source, [1, 2]);
    const result = planGridInList(filtered, fields, [1], { ...menu, rows: [0, 1] }, true);
    expect(result?.plan.build().condition).toBe('("same" IN (9007199254740993.01) OR "same" IS NULL)');
    expect(source.reader.stats.cellsDecoded).toBe(2);
  });

  it('前两万行重复时仍能发现末尾新值和 NULL，统计不再受普通复制格数限制', () => {
    expect(COPY_CELL_LIMIT).toBe(20_000);
    const rows = Array.from({ length: 20_002 }, (_, i) => i);
    const source = new GridDataSource(encodeColumnar(rows.map(i => [i, i === 20_001 ? null : i === 20_000 ? 3 : 2]),
      ['same', 'same']));
    const result = planGridInList(source, fields, [0, 1], { ...menu, rows });
    expect(result?.plan).toMatchObject({ used: 2, deduped: 19_999, nullCount: 1, truncated: false });
    expect(result?.plan.build().condition).toBe('(`same` IN (2, 3) OR `same` IS NULL)');
    expect(source.reader.stats.cellsDecoded).toBe(20_002);
  });

  it('计入上限后的 NULL，一旦明确截断且有 NULL 就不再解码余行', () => {
    const rows = Array.from({ length: 20_002 }, (_, i) => i);
    const source = new GridDataSource(encodeColumnar(rows.map(i => [i, i === IN_LIST_LIMIT + 1 ? null : i]), ['same', 'same']));
    const result = planGridInList(source, fields, [1], { ...menu, rows });
    expect(result?.plan).toMatchObject({ used: IN_LIST_LIMIT, truncated: true, nullCount: 1 });
    expect(result?.plan.build().condition).toContain('999) OR `same` IS NULL)');
    expect(source.reader.stats.cellsDecoded).toBe(IN_LIST_LIMIT + 2);
  });

  it('拒绝过期行、行号、隐藏或无效列及名称不匹配的快照，不读取部分数据', () => {
    const source = fresh();
    for (const invalid of [
      { row: -1 }, { row: 3 }, { row: 0.5 }, { rows: [0, 3] }, { rows: [1, 1.2] },
      { col: -1 }, { col: 2 }, { col: 0.5 }, { column: '' }, { column: 'other' },
    ]) {
      expect(planGridInList(source, fields, [0, 1], { ...menu, ...invalid })).toBeNull();
    }
    expect(planGridInList(source, fields, [0], menu)).toBeNull();
    const stale = [fields[0], { ...fields[1], name: 'other' }];
    expect(planGridInList(source, stale, [1], menu)).toBeNull();
    expect(planGridInList(source, stale, [1], { ...menu, column: 'other' })).toBeNull();
    expect(source.reader.stats.cellsDecoded).toBe(0);
  });
});

describe('MySQL 查询结果复制 INSERT 只使用物理列', () => {
  const descriptor = (name: string, sourceColumn: string) => ({
    name, sourceColumn, sourceTable: 'orders', sourceDatabase: 'shop', typeCode: 3,
  });
  const create = () => new GridDataSource(encodeColumnar([[1, 2], [3, 4]], [
    descriptor('user_id', 'id'), descriptor('id', 'user_id'),
  ]));
  function select(source: GridDataSource, columnIndexes = [0, 1]) {
    const fields = source.reader.payload.columns.map(({ name }) => ({ name, dataType: 'int', width: 100 }));
    const rows = rowsFromSelection({
      ranges: [], focusRow: 0, selectedRows: Array.from({ length: source.rowCount }, (_, i) => i),
      rowCount: source.rowCount, colCount: fields.length, columnIndexes, valueAt: (r, c) => source.value(r, c),
    });
    return { fields, rows };
  }

  it('别名互换时逐行按来源列写出，普通复制表头保留别名', () => {
    const source = create();
    const { fields, rows } = select(source);
    const result = buildQueryInsertCopy(source, fields, rows, 'shop', 'orders');
    expect(result.text).toBe('INSERT INTO `shop`.`orders` (`id`, `user_id`) VALUES (1, 2);\n' +
      'INSERT INTO `shop`.`orders` (`id`, `user_id`) VALUES (3, 4);');
    expect(serializeCopy({ format: 'tsv', columns: fields.map(c => c.name), rows: rows.rows, includeHeader: true }))
      .toBe('user_id\tid\n1\t2\n3\t4');
  });

  it('同名显示列按原索引映射，局部筛选和隐藏后仍取可见行列', () => {
    const source = new FilteredResultRows(create(), [1]);
    const [a, b] = source.reader.payload.columns;
    b.name = a.name;
    b.sourceColumn = 'c.d`e';
    const { fields, rows } = select(source, [1, 0]);
    expect(buildQueryInsertCopy(source, fields, rows, 'shop', 'orders').text)
      .toBe('INSERT INTO `shop`.`orders` (`c.d``e`, `id`) VALUES (4, 3);');
    a.sourceColumn = null;
    expect(buildQueryInsertCopy(source, fields, select(source, [1]).rows, 'shop', 'orders').text)
      .toBe('INSERT INTO `shop`.`orders` (`c.d``e`) VALUES (4);');
  });

  it.each([
    { sourceColumn: null }, { sourceColumn: '' }, { sourceColumn: ' ' }, { sourceTable: null },
    { sourceDatabase: null }, { sourceDatabase: 'Shop' }, { sourceTable: 'other' },
    { sourceColumn: 'id' }, { sourceColumn: 'ID' }, { sourceColumn: 'a\0b' },
  ])('缺少来源、跨库表、重复或非法物理列均整批拒绝 %j', (changes) => {
    const source = create();
    Object.assign(source.reader.payload.columns[1], changes);
    const { fields, rows } = select(source);
    expect(buildQueryInsertCopy(source, fields, rows, 'shop', 'orders'))
      .toEqual({ text: '', reason: expect.stringContaining('无法复制 INSERT') });
  });

  it('缺目标库、列错位、过期索引、截断与不完整载荷均不能输出部分语句', () => {
    const source = create();
    const { fields, rows } = select(source);
    expect(buildQueryInsertCopy(source, fields, rows, undefined, 'orders').text).toBe('');
    expect(buildQueryInsertCopy(source, [...fields].reverse(), rows, 'shop', 'orders').text).toBe('');
    expect(buildQueryInsertCopy(source, fields, { ...rows, columnIndexes: [0, 2] }, 'shop', 'orders').text).toBe('');
    expect(buildQueryInsertCopy(source, fields, { ...rows, truncated: true }, 'shop', 'orders').text).toBe('');
    rows.rows[1].pop();
    expect(buildQueryInsertCopy(source, fields, rows, 'shop', 'orders').text).toBe('');
  });

  it('同名原始列仍正常复制，保留 NULL、二进制和精确大整数', () => {
    const source = new GridDataSource(encodeColumnar([['9007199254740993', null], ['2', Uint8Array.of(255)]], [
      descriptor('id', 'id'), descriptor('raw', 'raw'),
    ]));
    const { fields, rows } = select(source);
    expect(buildQueryInsertCopy(source, fields, rows, 'shop', 'orders').text)
      .toBe("INSERT INTO `shop`.`orders` (`id`, `raw`) VALUES ('9007199254740993', NULL);\n" +
        "INSERT INTO `shop`.`orders` (`id`, `raw`) VALUES ('2', X'ff');");
  });
});
