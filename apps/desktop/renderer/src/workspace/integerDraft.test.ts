import { describe, expect, it } from 'vitest';
import { planPasteFromText } from '@dbstudio/core-clipboard';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { buildMutationPlan } from '@dbstudio/core-mutation';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { applyEditEntry, EditHistory } from '../grid/editHistory';
import { GridDataSource } from '../grid/useGridData';
import {
  applyCellDraft, applyDuplicateRowDraft, applyPasteDraft, draftSaveError, gridAssignmentValue, pasteSaveError,
} from './pendingChangesModel';

function setup(dataType = 'int') {
  const table: TableMeta = {
    name: 'items', kind: 'table', comment: null, estimatedRows: null, engine: null, collation: null,
    columns: ['id', 'qty'].map((name, col) => ({
      name, dataType: col ? dataType : 'int', nullable: !!col, defaultValue: null,
      comment: null, charset: null, collation: null, isPrimaryKey: !col, isUnique: false, autoIncrement: !col,
    })),
  };
  const source = new GridDataSource(encodeColumnar([[1, 3], [2, 4]], ['id', 'qty']));
  const column = table.columns[1];
  const edit = (row: number, value: string | null, kind: 'literal' | 'sql-expr' = 'literal') =>
    applyCellDraft(source, column, row, 1, value, kind);
  return { source, table, column, edit };
}

describe('MySQL 网格手工整数字面量', () => {
  it.each([
    ['TINYINT(1)', '-128', '127'],
    ['smallint signed', '-32768', '32767'],
    ['mediumint', '-8388608', '8388607'],
    ['integer(11)', '-2147483648', '2147483647'],
    ['int unsigned', '0', '4294967295'],
    ['bigint', '-9223372036854775808', '9223372036854775807'],
    ['BIGINT(20) UNSIGNED ZEROFILL', '0', '18446744073709551615'],
    ['tinyint zerofill', '0', '255'],
  ])('%s 按十进制精确验证边界，绑定原文不改变', (type, low, high) => {
    const { source, edit } = setup(type);
    source.setExtraRows(1);
    for (const row of [0, 2]) {
      for (const raw of [low, high, '  +000' + high + '.000\t', low + '.00', '-0.000', '000001', '\n\v\f+3\r', null]) {
        edit(row, raw);
        expect(source.dirtyCellAt(row, 1)).toEqual({ value: raw });
      }
      for (const raw of [String(BigInt(low) - 1n), '+' + String(BigInt(high) + 1n) + '.0000']) {
        edit(row, raw);
        expect(source.dirtyCellAt(row, 1)).toEqual({ value: raw, invalid: expect.stringContaining('范围') });
        expect(source.invalidReason(row, 1)).toContain(low + ' 至 ' + high);
      }
    }
  });

  it.each(['有误', '', ' ', '\t', '+', '-', '++1', '+-1', '1 0', '0x2', '1e2', '1.5',
    '0.00000000000000000001', 'NULL', '\\N', 'DEFAULT', '０', '\u00a01', '1\ufeff', '1\u200b',
    '1\u3000', '1\u2028', '1\0', '1\ud800'])('非法输入 %j 保留原文并标红，修正后解除', raw => {
    const { source, edit } = setup();
    edit(0, raw);
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: raw, invalid: expect.stringContaining('整数') });
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
    expect(draftSaveError(source.dirtyCells())).toMatch(/整数.*修正/);
    edit(0, '+12');
    expect(draftSaveError(source.dirtyCells())).toBeNull();
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: '+12' });
  });

  it('超长数字、长空白和小数末位非零不回显输入，不丢弃合法前导零', () => {
    const { source, edit } = setup('bigint unsigned');
    const zeros = '0'.repeat(100_000);
    for (const raw of ['9'.repeat(100_000), ' '.repeat(100_000), '1.' + zeros + '1']) {
      edit(0, raw);
      expect(source.invalidReason(0, 1)!.length).toBeLessThan(160);
      expect(source.value(0, 1)).toBe(raw);
    }
    const exact = '+' + zeros + '18446744073709551615.' + zeros;
    edit(0, exact);
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: exact });
  });

  it('仅处理 MySQL 整数字面量，保留 SQL 表达式、DEFAULT、空值和其他列的原行为', () => {
    const { source, column, edit } = setup();
    for (const value of ['7 * 8', 'DEFAULT']) {
      edit(0, value, 'sql-expr');
      expect(source.dirtyCellAt(0, 1)).toEqual({ value, valueKind: 'sql-expr' });
    }
    edit(0, null);
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: null });
    for (const dataType of ['decimal(12,2)', 'double', 'text', 'bit(8)', "enum('int','a')"]) {
      applyCellDraft(source, { ...column, dataType }, 0, 1, '1.5');
      expect(source.dirtyCellAt(0, 1)).toEqual({ value: '1.5' });
    }
    column.postgres = { oid: 23, attributeNumber: 2, typeKind: 'b', insertable: true, updatable: true, generated: false };
    edit(0, '0x12');
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: '0x12' });
  });

  it('保留非自增主键待填的原有预演，即使有其他未标错的草稿', () => {
    const { source, table, edit } = setup();
    table.columns[0].autoIncrement = false;
    expect(applyDuplicateRowDraft(source, table, 0).ok).toBe(true);
    expect(source.invalidReason(2, 0)).toBeTruthy();
    edit(0, '4');
    expect(draftSaveError(source.dirtyCells())).toBeNull();
  });

  it('粘贴按原规则，手动修订时使用手工规则，撤销后恢复原粘贴错误', () => {
    const { source, table, edit } = setup();
    const batch = planPasteFromText('+12.0', { startRow: 0, startCol: 1, loadedRows: 2, columns: table.columns, editable: true });
    expect(batch.issues).toHaveLength(1);
    expect(applyPasteDraft(source, table, batch).ok).toBe(true);
    const original = source.dirtyCells();
    expect(draftSaveError(original)).toMatch(/粘贴.*1 处/);
    expect(pasteSaveError(original)).toMatch(/粘贴.*1 处/);
    const entry = { label: '修改', changes: [edit(0, '1.2')] };
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: '1.2', invalid: expect.stringContaining('整数') });
    applyEditEntry(entry, 'undo', source);
    expect(source.dirtyCells()).toEqual(original);
    edit(0, '+12.00');
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: '+12.00' });
  });

  it('批量错误与新增行副本各自保留错误，单次撤销和重做能恢复校验状态', () => {
    const { source, table, edit } = setup('tinyint');
    const history = new EditHistory();
    history.push({ label: '批量编辑', changes: [edit(0, '3200'), edit(1, '3200')] });
    expect(source.dirtyCells().filter(c => c.invalid)).toHaveLength(2);
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.dirtyCount).toBe(0);
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.dirtyCells().filter(c => c.invalid)).toHaveLength(2);
    source.setExtraRows(1);
    edit(2, '有误');
    const result = applyDuplicateRowDraft(source, table, 2);
    if (!result.ok) throw new Error(result.reason);
    expect(source.invalidReason(3, 1)).toContain('整数');
    applyEditEntry(result.entry, 'undo', source);
    expect(source.totalRows).toBe(3);
    applyEditEntry(result.entry, 'redo', source);
    for (const row of [0, 1, 2]) edit(row, '10');
    expect(source.dirtyCells().filter(c => c.invalid).map(c => c.row)).toEqual([3]);
    expect(draftSaveError(source.dirtyCells())).toContain('修正');
    edit(3, '11');
    expect(draftSaveError(source.dirtyCells())).toBeNull();
    expect(source.dirtyCells().some(c => c.invalid)).toBe(false);
  });
});

describe('预演赋值参数保护', () => {
  const zeros = '0'.repeat(100);
  it.each([
    ['bigint', '  +' + zeros + '9007199254740993.' + zeros + '\n', '9007199254740993'],
    ['bigint', '-' + zeros + '9223372036854775808', '-9223372036854775808'],
    ['bigint unsigned', '18446744073709551615.' + zeros, '18446744073709551615'],
    ['bigint unsigned', '-' + zeros + '.00', '0'],
    ['int', '3'.padStart(66), '3'],
    ['int', '3'.padStart(65), '3'.padStart(65)],
  ])('%s 的 UPDATE 和 INSERT 只收敛超长新值，保留原始草稿、定位与后续普通值', (type, raw, expected) => {
    const { table, column, source, edit } = setup(type);
    source.setExtraRows(2);
    for (const row of [0, 1, 2, 3]) edit(row, row % 2 ? '+13.00' : raw);
    expect(draftSaveError(source.dirtyCells())).toBeNull();
    const values = source.dirtyCells().map(cell => gridAssignmentValue(column, cell));
    const plan = buildMutationPlan('sample', table, {
      updates: values.slice(0, 2).map((newValue, i) => [{
        rowId: String(i), column: 'qty', newValue, oldValue: raw, locate: 'pk', locateValues: [raw],
      }]),
      inserts: values.slice(2).map((qty, i) => ({ tempId: String(i + 2), values: { qty } })),
    });
    expect(plan.rejected).toEqual([]);
    expect(plan.statements.map(s => s.params)).toEqual([
      [expected, raw, raw], ['+13.00', raw, raw], [expected], ['+13.00'],
    ]);
    expect(source.value(0, 1)).toBe(raw);
    expect(source.value(2, 1)).toBe(raw);
  });

  it('从已加载行复制的原始数值仍按原类型传参', () => {
    const { source, table, column } = setup();
    expect(applyDuplicateRowDraft(source, table, 0).ok).toBe(true);
    const qty = source.dirtyCellAt(2, 1)!;
    expect(qty.value).toBe(3);
    expect(gridAssignmentValue(column, qty)).toBe(3);
  });

  it('不会改写表达式、坏文本、超界值、非整数列、未知列与 PG 值', () => {
    const { column } = setup('bigint');
    for (const value of [zeros + '7.2', zeros + '9223372036854775808', zeros + 'a', null]) {
      expect(gridAssignmentValue(column, { value })).toBe(value);
    }
    const value = zeros + '7';
    expect(gridAssignmentValue(column, { value, valueKind: 'sql-expr' })).toBe(value);
    expect(gridAssignmentValue(undefined, { value })).toBe(value);
    for (const dataType of ['decimal(25,5)', 'double', 'varchar(2048)']) {
      expect(gridAssignmentValue({ ...column, dataType }, { value })).toBe(value);
    }
    column.postgres = { oid: 20, attributeNumber: 2, typeKind: 'b', insertable: true, updatable: true, generated: false };
    expect(gridAssignmentValue(column, { value })).toBe(value);
  });
});
