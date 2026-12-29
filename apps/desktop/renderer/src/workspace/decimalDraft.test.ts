import { describe, expect, it } from 'vitest';
import { planPasteFromText } from '@dbstudio/core-clipboard';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { buildMutationPlan } from '@dbstudio/core-mutation';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { applyEditEntry, EditHistory } from '../grid/editHistory';
import { fillParams } from '../grid/fillParams';
import { GridDataSource } from '../grid/useGridData';
import {
  applyCellDraft, applyDuplicateRowDraft, applyPasteDraft, draftAssignmentValue, draftSaveError, pasteSaveError,
} from './pendingChangesModel';

function setup(dataType = 'decimal(5,2)') {
  const table: TableMeta = {
    name: 'bill', kind: 'table', comment: null, estimatedRows: null, engine: null, collation: null,
    columns: ['id', 'price'].map((name, col) => ({
      name, dataType: col ? dataType : 'int', nullable: !!col, defaultValue: null,
      comment: null, charset: null, collation: null, isPrimaryKey: !col, isUnique: false, autoIncrement: !col,
    })),
  };
  const source = new GridDataSource(encodeColumnar([[1, '3.00'], [2, '4.00']], ['id', 'price']));
  const column = table.columns[1];
  const edit = (row: number, value: string | null, kind: 'literal' | 'sql-expr' = 'literal') =>
    applyCellDraft(source, column, row, 1, value, kind);
  return { source, table, column, edit };
}

describe('手工输入 MySQL 定点数', () => {
  it.each([
    ['DECIMAL(5,2)', '999.99', '-1000', '12.999'],
    ['NuMeRiC ( 3, 3 )', '-.999', '+1', '.0001'],
    ['DECIMAL(4)', '9999.', '10000', '0.1'],
    ['NUMERIC(65,0)', '-' + '9'.repeat(65), '1' + '0'.repeat(65), '-0.1'],
    ['decimal(65,30)', '9'.repeat(35) + '.' + '8'.repeat(30), '1' + '0'.repeat(35), '.'.padEnd(31, '0') + '1'],
  ])('%s 对已有行和新增行按有效位校验', (type, valid, overflow, rounded) => {
    const { source, edit } = setup(type);
    source.setExtraRows(1);
    for (const row of [0, 2]) {
      for (const raw of [overflow, rounded]) {
        edit(row, raw);
        expect(source.dirtyCellAt(row, 1)).toEqual({ value: raw, invalid: expect.stringContaining('定点数') });
        expect(draftSaveError(source.dirtyCells())).toMatch(/定点数.*修正/);
      }
      edit(row, valid);
      expect(source.dirtyCellAt(row, 1)).toEqual({ value: valid });
      expect(draftSaveError(source.dirtyCells())).toBeNull();
    }
  });

  it.each(['decimal(5,2) unsigned', 'numeric(5,2) ZEROFILL'])('%s 拒绝负值，负零有效', type => {
    const { source, edit } = setup(type);
    edit(0, '-.01000');
    expect(source.invalidReason(0, 1)).toMatch(/无符号定点数/);
    for (const raw of ['-0', ' -000.0000\r', '-.0', '.50000', '+.7', '2.', '\v\f+13.0\t\n', null]) {
      edit(0, raw);
      expect(source.dirtyCellAt(0, 1)).toEqual({ value: raw });
    }
  });

  it.each(['', ' ', '.', '+.', '-', '1.2.3', '12 3', '++1', '1e0', '0x1', '三', 'NULL', '\\N',
    '1\ufeff', '\u00a01', '0\u3000', '1\u200b', '1\0', '1\ud800'])('拒绝非法文字 %j 并保留原文', raw => {
    const { source, edit } = setup();
    edit(0, raw);
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: raw, invalid: expect.stringContaining('定点数') });
    expect(draftSaveError(source.dirtyCells())).toMatch(/定点数.*修正/);
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
  });

  it('批量修改和复制新增行保留各自的错误与历史，全部修正后才能保存', () => {
    const { source, table, edit } = setup();
    const history = new EditHistory();
    history.push({ label: '批量', changes: [edit(0, '12.999'), edit(1, '12.999')] });
    expect(source.dirtyCells().filter(c => c.invalid)).toHaveLength(2);
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.dirtyCount).toBe(0);
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.dirtyCells().filter(c => c.invalid)).toHaveLength(2);
    source.setExtraRows(1);
    edit(2, '有误');
    const copy = applyDuplicateRowDraft(source, table, 2);
    if (!copy.ok) throw new Error(copy.reason);
    expect(source.snapshotCell(3, 1)).toEqual(source.snapshotCell(2, 1));
    applyEditEntry(copy.entry, 'undo', source);
    expect(source.totalRows).toBe(3);
    applyEditEntry(copy.entry, 'redo', source);
    for (const row of [0, 1, 2]) edit(row, '1.25');
    expect(source.invalidReason(3, 1)).toContain('定点数');
    expect(draftSaveError(source.dirtyCells())).toContain('修正');
    edit(3, '.5');
    expect(draftSaveError(source.dirtyCells())).toBeNull();
  });

  it('粘贴仍用原规则，改为手输后失败原因与修正按定点数检查，可撤销', () => {
    const { source, table, edit } = setup();
    const paste = planPasteFromText('+.5', { startRow: 0, startCol: 1, loadedRows: 2, columns: table.columns, editable: true });
    expect(paste.issues).toHaveLength(1);
    expect(applyPasteDraft(source, table, paste).ok).toBe(true);
    const original = source.dirtyCells();
    expect(draftSaveError(original)).toContain('粘贴');
    const entry = { label: '修订', changes: [edit(0, '12.999')] };
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: '12.999', invalid: expect.stringContaining('定点数') });
    applyEditEntry(entry, 'undo', source);
    expect(source.dirtyCells()).toEqual(original);
    edit(0, '+.5');
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: '+.5' });
  });

  it('不改变 SQL 表达式、DEFAULT、浮点列、普通文本和 PostgreSQL', () => {
    const { source, column, edit } = setup();
    for (const expr of ['1 / 3', 'DEFAULT']) {
      edit(0, expr, 'sql-expr');
      expect(source.dirtyCellAt(0, 1)).toEqual({ value: expr, valueKind: 'sql-expr' });
    }
    for (const dataType of ['float', 'double(5,2)', 'varchar(50)', "enum('decimal(5,2)')"]) {
      applyCellDraft(source, { ...column, dataType }, 0, 1, '1e-2');
      expect(source.dirtyCellAt(0, 1)).toEqual({ value: '1e-2' });
    }
    column.postgres = { oid: 1700, attributeNumber: 2, typeKind: 'b', insertable: true, updatable: true, generated: false };
    edit(0, '1e-2');
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: '1e-2' });
  });
});

describe('定点数预演参数', () => {
  const zeros = '0'.repeat(100_000);
  const max = '-' + '9'.repeat(35) + '.' + '7'.repeat(30);
  it.each([
    ['decimal(26,8)', ' +' + zeros + '9007199254740993.12345678' + zeros, '9007199254740993.12345678'],
    ['decimal(65,30)', max + zeros, max],
    ['numeric(65,0)', '-' + zeros + '9'.repeat(65) + '.00', '-' + '9'.repeat(65)],
    ['numeric(5,2) unsigned', '-' + zeros + '.00', '0'],
    ['decimal(5,2)', '-.01' + zeros, '-0.01'],
    ['decimal(5,2)', '+2.'.padStart(65), '+2.'.padStart(65)],
    ['decimal(5,2)', '+2.'.padStart(66), '2'],
  ])('%s 只精简超过 65 个字符的新值，预演与绑定一致', (type, raw, expected) => {
    const { source, column, table, edit } = setup(type);
    source.setExtraRows(2);
    for (const row of [0, 1, 2, 3]) edit(row, row % 2 ? '+13.0' : raw);
    expect(draftSaveError(source.dirtyCells())).toBeNull();
    const values = source.dirtyCells().map(cell => draftAssignmentValue(column, cell));
    const plan = buildMutationPlan('sample', table, {
      updates: values.slice(0, 2).map((newValue, i) => [{
        rowId: String(i), column: 'price', newValue, oldValue: raw, locate: 'pk', locateValues: [raw],
      }]),
      inserts: values.slice(2).map((price, i) => ({ tempId: String(i + 2), values: { price } })),
    });
    expect(plan.rejected).toEqual([]);
    expect(plan.statements.map(s => s.params)).toEqual([
      [expected, raw, raw], ['+13.0', raw, raw], [expected], ['+13.0'],
    ]);
    for (const statement of plan.statements) {
      expect(fillParams(statement.sql, statement.params)).toContain("'" + statement.params[0] + "'");
    }
    expect(source.value(0, 1)).toBe(raw);
    expect(source.value(2, 1)).toBe(raw);
  });

  it('不改写坏文本、未声明的列、表达式和 PG 参数，长错误不回显原文', () => {
    const { source, column, edit } = setup();
    for (const raw of ['1.' + zeros + '1', '9'.repeat(100_000), zeros + '1e-1', ' '.repeat(100_000) + 'x']) {
      edit(0, raw);
      expect(source.invalidReason(0, 1)!.length).toBeLessThan(140);
      expect(draftAssignmentValue(column, { value: raw })).toBe(raw);
    }
    const value = zeros + '1.2';
    expect(draftAssignmentValue(undefined, { value })).toBe(value);
    expect(draftAssignmentValue(column, { value, valueKind: 'sql-expr' })).toBe(value);
    expect(draftAssignmentValue({ ...column, dataType: 'double' }, { value })).toBe(value);
    column.postgres = { oid: 1700, attributeNumber: 2, typeKind: 'b', insertable: true, updatable: true, generated: false };
    expect(draftAssignmentValue(column, { value })).toBe(value);
  });
});
