import { describe, expect, it, vi } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { buildBlankRowPlan, buildMutationPlan } from '@dbstudio/core-mutation';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { applyEditEntry, EditHistory } from '../grid/editHistory';
import { GridDataSource } from '../grid/useGridData';
import { applyBlankRowDraft, applyDuplicateRowDraft, pasteSaveError } from './pendingChangesModel';

function setup(names = ['id', 'note', 'amount', 'tag'], pg = false) {
  const table: TableMeta = {
    name: 'items', kind: 'table', comment: null, estimatedRows: null, engine: null, collation: null,
    columns: names.map((name, i) => ({
      name, dataType: i ? 'text' : 'int', nullable: false, defaultValue: i ? '预设' : null,
      comment: null, charset: null, collation: null, isPrimaryKey: !i, isUnique: false, autoIncrement: !i,
      postgres: pg ? { oid: i ? 25 : 23, attributeNumber: i + 1, typeKind: 'b',
        generated: i === 3, insertable: i !== 2, updatable: false } : undefined,
    })),
    postgres: pg ? { schema: 'public', oid: 7, key: { kind: 'pk', columns: ['id'] },
      canInsert: true, canUpdate: false, canDelete: false } : undefined,
  };
  const source = new GridDataSource(encodeColumnar([names.map((name, i) => i ? name : 1)], names));
  const history = new EditHistory();
  const copy = (row: number) => {
    const result = applyDuplicateRowDraft(source, table, row);
    if (!result.ok) throw new Error(result.reason);
    history.push(result.entry);
  };
  return { source, table, history, copy };
}

describe('复制行只追加一份独立的待保存草稿', () => {
  it('已加载行仍读数据库原值，连续复制新增行只读取源草稿并保留类型', () => {
    const { source, history, copy } = setup(['id', 'note', 'big', 'decimal', 'expr', 'nil', 'empty']);
    source.setDirty(0, 1, '未保存的修改');
    copy(0);
    expect(source.value(1, 1)).toBe('note');
    expect(source.value(1, 0)).toBeNull();
    const raw = vi.spyOn(source, 'raw');
    const values = ['42', 'NULL', '9007199254740993', '999999999012345666.01234600', '7 * 8', null, ''];
    values.forEach((value, col) => source.setDirty(1, col, value, undefined, col === 4 ? 'sql-expr' : 'literal'));
    const before = source.dirtyCells();
    copy(1);
    copy(2);
    expect(raw).not.toHaveBeenCalled();
    expect(source.totalRows).toBe(4);
    expect(source.dirtyCells().filter(c => c.row < 2)).toEqual(before);
    for (const row of [2, 3]) {
      expect(values.map((_, col) => source.value(row, col))).toEqual([null, ...values.slice(1)]);
      expect(source.valueKindOf(row, 4)).toBe('sql-expr');
      expect(source.valueKindOf(row, 1)).toBe('literal');
    }
    expect(history.depth.undo).toBe(3);
    source.setDirty(2, 1, '后来修改');
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.totalRows).toBe(3);
    expect(source.dirtyCells().some(c => c.row === 3)).toBe(false);
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.value(3, 1)).toBe('NULL');
    expect(source.valueKindOf(3, 4)).toBe('sql-expr');
  });

  it('未填列不补值，显式 NULL、默认表达式和粘贴错误按原列保留', () => {
    const { source, table, history, copy } = setup(['id', 'note', 'bad', 'unset', 'expr']);
    table.columns[1].nullable = true;
    source.setExtraRows(1);
    source.setDirty(1, 1, null);
    source.setDirty(1, 2, 'bad', '不是合法数字', undefined, true);
    source.setDirty(1, 4, 'DEFAULT', undefined, 'sql-expr');
    copy(1);
    const check = () => {
      expect(source.snapshotCell(2, 1)).toEqual({ value: null, valueKind: 'literal' });
      expect(source.snapshotCell(2, 2)).toEqual({ value: 'bad', valueKind: 'literal', invalid: '不是合法数字', pasteIssue: true });
      expect(source.snapshotCell(2, 3)).toBeNull();
      expect(source.snapshotCell(2, 4)).toEqual({ value: 'DEFAULT', valueKind: 'sql-expr' });
      expect(source.isBlankRow(2)).toBe(false);
      expect(pasteSaveError(source.dirtyCells())).toMatch(/2 处/);
    };
    check();
    applyEditEntry(history.undo()!, 'undo', source);
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    applyEditEntry(history.redo()!, 'redo', source);
    check();
  });

  it.each([false, true])('显式空白行的整行默认标记与必填提示一起撤销、重做，含必填列 %s', required => {
    const { source, table, history, copy } = setup();
    if (required) table.columns[1].defaultValue = null;
    applyBlankRowDraft(source, buildBlankRowPlan(table).edits);
    copy(1);
    expect(source.blankRowList()).toEqual([1, 2]);
    expect(source.dirtyCount).toBe(2);
    expect(source.dirtyCells().length).toBe(required ? 2 : 0);
    if (required) expect(source.invalidReason(2, 1)).toMatch(/必须填写/);
    const before = source.dirtyCells();
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.blankRowList()).toEqual([1]);
    expect(source.totalRows).toBe(2);
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.blankRowList()).toEqual([1, 2]);
    expect(source.dirtyCells()).toEqual(before);
    expect(source.dirtyCount).toBe(2);
  });

  it.each([false, true])('仅自增列也只允许显式新增的默认行生成 INSERT，显式 %s', blank => {
    const { source, table, copy } = setup(['id']);
    if (blank) applyBlankRowDraft(source, []);
    else copy(0);
    source.setDirty(1, 0, '27');
    copy(1);
    expect(source.value(1, 0)).toBe('27');
    expect(source.value(2, 0)).toBeNull();
    const values = Object.fromEntries(source.dirtyCells().filter(c => c.row === 2).map(c => [c.column, c.value]));
    expect(source.isDirty(2, 0) || source.isBlankRow(2)).toBe(true);
    const result = buildMutationPlan('db', table, { inserts: [{ tempId: '2', values, blank: source.isBlankRow(2) }] });
    expect(result.statements.length).toBe(blank ? 1 : 0);
    expect(result.rejected.length).toBe(blank ? 0 : 1);
  });

  it('复合主键的每个非自增分量都需重填，原草稿不变', () => {
    const { source, table, copy } = setup();
    table.columns[0].autoIncrement = false;
    table.columns[1].isPrimaryKey = true;
    source.setExtraRows(1);
    ['7', '八', '12.00'].forEach((value, col) => source.setDirty(1, col, value));
    copy(1);
    for (const col of [0, 1]) {
      expect(source.value(1, col)).toBe(col ? '八' : '7');
      expect(source.value(2, col)).toBeNull();
      expect(source.invalidReason(2, col)).toContain('主键');
    }
    expect(source.value(2, 2)).toBe('12.00');
    expect(source.isDirty(2, 3)).toBe(false);
  });

  it('PostgreSQL 仅复制可插入列，禁写或无定位键时不新增草稿', () => {
    const { source, table, copy } = setup(undefined, true);
    source.setExtraRows(1);
    for (const col of [1, 2, 3]) source.setDirty(1, col, '已填写');
    copy(1);
    expect(source.value(2, 1)).toBe('已填写');
    expect(source.isDirty(2, 2)).toBe(false);
    expect(source.isDirty(2, 3)).toBe(false);
    const revision = source.revision;
    table.postgres!.canInsert = false;
    expect(applyDuplicateRowDraft(source, table, 1)).toMatchObject({ ok: false, reason: expect.stringContaining('INSERT') });
    table.postgres!.canInsert = true;
    table.postgres!.key = null;
    expect(applyDuplicateRowDraft(source, table, 1)).toMatchObject({ ok: false, reason: expect.stringContaining('主键') });
    expect(source.revision).toBe(revision);
  });

  it('无效行号不会读取载荷、覆盖原行或增加行数', () => {
    const { source, table } = setup();
    const raw = vi.spyOn(source, 'raw');
    source.setExtraRows(1);
    source.setDirty(1, 1, '已有');
    const revision = source.revision;
    for (const row of [-1, 0.5, NaN, source.totalRows, source.totalRows + 1]) {
      expect(applyDuplicateRowDraft(source, table, row).ok).toBe(false);
    }
    expect(raw).not.toHaveBeenCalled();
    expect(source.revision).toBe(revision);
  });
});
