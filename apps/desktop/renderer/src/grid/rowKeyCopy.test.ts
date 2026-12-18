import { describe, expect, it } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { buildRowKeyCopy, buildUpdateCopy, buildVisibleRowCondition } from './rowKeyCopy';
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
      where: "WHERE `code` = 'O\\'Brien\\\\'",
    });
  });
});

describe('buildVisibleRowCondition', () => {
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
      "UPDATE `db`.`t` SET `name` = 'O\\'Reilly' WHERE `id` = 1;\n" +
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
