import { describe, expect, it, vi } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { planPasteFromText } from '@dbstudio/core-clipboard';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { applyEditEntry, EditHistory } from '../grid/editHistory';
import { GridDataSource } from '../grid/useGridData';
import {
  applyBlankRowDraft,
  blankRowFocusColumn,
  applyDraftBatch,
  applyPasteDraft,
  applyCellDraft,
  pasteSaveError,
  adjacentPendingChange,
  collectPendingChanges,
  formatPendingChangeValue,
  revertPendingChange,
} from './pendingChangesModel';
import type { WorkspaceTab } from './useWorkspaceTabs';

const columns = ['备注', '状态'];

function tableTab(id: string, connId = 'dev', database = 'work', tableName = 'orders'): WorkspaceTab {
  return {
    id, kind: 'table', title: tableName, connId, database, tableName,
    table: { name: tableName, columns: [], kind: 'table', comment: null, estimatedRows: null, engine: null, collation: null },
    payload: null, sorts: [], filter: null, truncated: false, queryMs: null,
    loading: false, loadError: null, dirtyCount: 0,
  };
}

function sourceWithEdits(): GridDataSource {
  const source = new GridDataSource(encodeColumnar([[null, '原始值'], ['', '待处理']], columns));
  source.setDirty(1, 0, 'NOW()', undefined, 'sql-expr');
  source.setDirty(0, 1, null, '此列不可为空');
  source.setDirty(0, 0, '');
  source.setExtraRows(3);
  source.markBlankRow(2);
  source.markBlankRow(3);
  source.setDirty(3, 1, '', '待检查');
  source.setDirty(4, 0, 'UUID()', undefined, 'sql-expr');
  return source;
}

describe('修改中心按工作区和原网格坐标汇总', () => {
  it('用连接、库和表的身份分组，跳过查询、干净表和未加载的表', () => {
    const first = sourceWithEdits();
    const second = sourceWithEdits();
    const third = sourceWithEdits();
    const clean = new GridDataSource(encodeColumnar([], columns));
    const tabs: WorkspaceTab[] = [
      tableTab('first'),
      { id: 'query', kind: 'query', title: '查询', connId: 'dev', database: 'work', initialSql: 'SELECT 1' },
      tableTab('second', 'prod'),
      tableTab('third', 'dev', 'other'),
      tableTab('clean'),
      tableTab('unloaded'),
    ];
    const sources = new Map([['first', first], ['second', second], ['third', third], ['clean', clean]]);
    const changes = collectPendingChanges(tabs, sources, () => '两个连接显示同名');

    expect(changes).toMatchObject({ tableCount: 3, rowCount: 15, itemCount: 18 });
    expect(changes.connections.map((conn) => [conn.id, conn.label, conn.databases.map((db) => db.name)])).toEqual([
      ['dev', '两个连接显示同名', ['work', 'other']],
      ['prod', '两个连接显示同名', ['work']],
    ]);
    expect(changes.connections[1].databases[0].tables[0]).toMatchObject({ tabId: 'second', name: 'orders' });
    expect(collectPendingChanges([], sources, () => '')).toEqual({ tableCount: 0, rowCount: 0, itemCount: 0, connections: [] });
  });

  it('仅列出草稿，查看原值时只解码这一格，标记新增行以及默认值、NULL、空字符串和表达式', () => {
    const source = sourceWithEdits();
    const raw = vi.spyOn(source, 'raw');
    const all = vi.spyOn(source.reader, 'decodeAll');
    const changes = collectPendingChanges([tableTab('table')], new Map([['table', source]]), () => '开发');
    expect(raw).not.toHaveBeenCalled();
    expect(all).not.toHaveBeenCalled();
    const table = changes.connections[0].databases[0].tables[0];
    expect(table.rows.map((row) => [row.row, row.kind, row.cells.map((cell) => cell.col)])).toEqual([
      [0, 'update', [0, 1]], [1, 'update', [0]], [2, 'insert', []], [3, 'insert', [1]], [4, 'insert', [0]],
    ]);
    expect(table.rows[0].cells[0]).toMatchObject({ column: '备注', value: '', valueKind: 'literal' });
    expect(table.rows[0].cells[0].readOriginal()).toBeNull();
    expect(raw.mock.calls).toEqual([[0, 0]]);
    expect(table.rows[0].cells[1]).toMatchObject({ value: null, invalid: '此列不可为空' });
    expect(table.rows[1].cells[0]).toMatchObject({ value: 'NOW()', valueKind: 'sql-expr' });
    expect(table.rows[1].cells[0].readOriginal()).toBe('');
    expect(table.rows[3].cells[0].readOriginal()).toBeUndefined();
    expect(raw.mock.calls).toEqual([[0, 0], [1, 0]]);
    expect(formatPendingChangeValue(undefined)).toMatchObject({ label: '无原值' });
    expect(formatPendingChangeValue(null)).toMatchObject({ label: 'NULL' });
    expect(formatPendingChangeValue('NULL')).toEqual({ label: '字符串', text: 'NULL' });
    expect(formatPendingChangeValue('')).toMatchObject({ label: '空字符串' });
    expect(formatPendingChangeValue('90071992547409931')).toEqual({ text: '90071992547409931' });
    expect(formatPendingChangeValue('2019-01-01 12:01:02.123456')).toEqual({ text: '2019-01-01 12:01:02.123456' });
    expect(formatPendingChangeValue('NOW()', 'sql-expr')).toEqual({ label: 'SQL 表达式', text: 'NOW()' });
  });

  it('从当前选区在同表找相邻草稿，跨表循环，默认新增行自身是一处定位目标', () => {
    const first = sourceWithEdits();
    const second = new GridDataSource(encodeColumnar([], columns));
    second.setExtraRows(1);
    second.markBlankRow(0);
    const changes = collectPendingChanges([tableTab('first'), tableTab('second', 'prod')], new Map([
      ['first', first], ['second', second],
    ]), (id) => id);

    expect(adjacentPendingChange(changes, null, 1)).toEqual({ tabId: 'first', row: 0, col: 0 });
    expect(adjacentPendingChange(changes, null, -1)).toEqual({ tabId: 'second', row: 0 });
    expect(adjacentPendingChange(changes, { tabId: 'first', row: 0, col: 0 }, 1)).toEqual({ tabId: 'first', row: 0, col: 1 });
    expect(adjacentPendingChange(changes, { tabId: 'first', row: 1, col: 1 }, -1)).toEqual({ tabId: 'first', row: 1, col: 0 });
    expect(adjacentPendingChange(changes, { tabId: 'first', row: 1, col: 0 }, 1)).toEqual({ tabId: 'first', row: 2 });
    expect(adjacentPendingChange(changes, { tabId: 'first', row: 2, col: 0 }, -1)).toEqual({ tabId: 'first', row: 1, col: 0 });
    expect(adjacentPendingChange(changes, { tabId: 'second', row: 0 }, 1)).toEqual({ tabId: 'first', row: 0, col: 0 });
    expect(adjacentPendingChange(changes, { tabId: 'second', row: 0 }, -1)).toEqual({ tabId: 'first', row: 4, col: 0 });
    expect(adjacentPendingChange(collectPendingChanges([], new Map(), () => ''), null, 1)).toBeNull();
  });
});

describe('撤销指定草稿并保留历史', () => {
  it('撤销指定单元格，保留同一行的其它格，重放时恢复无效原因和 NULL 草稿', () => {
    const source = sourceWithEdits();
    const history = new EditHistory();
    const entry = revertPendingChange(source, { tabId: 'table', row: 0, col: 1 });
    expect(entry).not.toBeNull();
    if (!entry) return;
    history.push(entry);
    expect(source.value(0, 1)).toBe('原始值');
    expect(source.value(0, 0)).toBe('');
    expect(source.dirtyCount).toBe(5);
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: null, invalid: '此列不可为空' });
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.isDirty(0, 1)).toBe(false);
    expect(revertPendingChange(source, { tabId: 'table', row: 0, col: 1 })).toBeNull();
  });

  it('撤销显式新增行的最后一格后仍保留默认新增行，撤销原有整行只影响这一行', () => {
    const source = sourceWithEdits();
    expect(revertPendingChange(source, { tabId: 'table', row: 3, col: 1 })).not.toBeNull();
    expect(source.blankRowList()).toEqual([2, 3]);
    expect(source.extraRows).toBe(3);
    expect(source.dirtyCount).toBe(6);
    expect(revertPendingChange(source, { tabId: 'table', row: 0 })).not.toBeNull();
    expect(source.dirtyCells().map(({ row, col }) => [row, col])).toEqual([[1, 0], [4, 0]]);
    expect(source.dirtyCount).toBe(4);
  });

  it('从中间撤销新增行会前移后续草稿，重放恢复每一行、标记和表达式', () => {
    const source = sourceWithEdits();
    const original = source.dirtyCells();
    const entry = revertPendingChange(source, { tabId: 'table', row: 2 });
    expect(entry).not.toBeNull();
    if (!entry) return;
    expect(source.extraRows).toBe(2);
    expect(source.blankRowList()).toEqual([2]);
    expect(source.dirtyCellAt(2, 1)).toEqual({ value: '', invalid: '待检查' });
    expect(source.dirtyCellAt(3, 0)).toEqual({ value: 'UUID()', valueKind: 'sql-expr' });
    expect(source.dirtyCount).toBe(5);
    applyEditEntry(entry, 'undo', source);
    expect(source.extraRows).toBe(3);
    expect(source.blankRowList()).toEqual([2, 3]);
    expect(source.dirtyCells()).toEqual(original);
    expect(source.dirtyCount).toBe(6);
    applyEditEntry(entry, 'redo', source);
    expect(source.blankRowList()).toEqual([2]);
    expect(source.totalRows).toBe(4);
    expect(source.dirtyCount).toBe(5);
    source.clearCell(2, 1);
    expect(source.dirtyCount).toBe(5);
  });

  it('撤销追加的最后一个有效值会一起收掉没有默认标记的行', () => {
    const source = sourceWithEdits();
    const entry = revertPendingChange(source, { tabId: 'table', row: 4, col: 0 });
    expect(source.extraRows).toBe(2);
    expect(source.dirtyCount).toBe(5);
    expect(entry).not.toBeNull();
    if (!entry) return;
    applyEditEntry(entry, 'undo', source);
    expect(source.extraRows).toBe(3);
    expect(source.dirtyCellAt(4, 0)).toEqual({ value: 'UUID()', valueKind: 'sql-expr' });
  });
});

it('粘贴与整批放弃可分别撤销，保留表达式、无效原因和新增行数', () => {
  const source = sourceWithEdits();
  const original = source.dirtyCells();
  const entry = applyDraftBatch(source, [
    { row: 1, col: 0, value: 'NULL' }, { row: 0, col: 1, value: null }, { row: 5, col: 1, value: '' },
  ], 4);
  expect(source.extraRows).toBe(4);
  const pasted = source.dirtyCells();
  const discard = applyDraftBatch(source, [{ row: 1, col: 0 }, { row: 0, col: 1 }]);
  expect(source.dirtyCells()).toHaveLength(pasted.length - 2);
  applyEditEntry(discard, 'undo', source);
  expect(source.dirtyCells()).toEqual(pasted);
  applyEditEntry(entry, 'undo', source);
  expect(source.dirtyCells()).toEqual(original);
  expect(source.extraRows).toBe(3);
  applyEditEntry(entry, 'redo', source);
  expect(source.extraRows).toBe(4);
  expect(source.dirtyCells()).toEqual(pasted);
});

describe('粘贴问题保留原始坐标和值，修正前阻止整批保存', () => {
  function setup(pg: boolean) {
    const table: TableMeta = {
      kind: 'table', name: 'orders', engine: null, collation: null, estimatedRows: null, comment: null,
      columns: ['id', 'note', 'amount'].map((name, i) => ({
        name, dataType: ['integer', 'varchar(4)', 'numeric'][i], nullable: i === 1,
        isPrimaryKey: i === 0, isUnique: i === 0, defaultValue: null, autoIncrement: false,
        comment: null, charset: null, collation: null,
        postgres: pg ? { oid: [23, 25, 1700][i], attributeNumber: i + 1, typeKind: 'b',
          generated: false, insertable: true, updatable: true } : undefined,
      })),
      postgres: pg ? { schema: 'public', oid: 1, key: { kind: 'pk', columns: ['id'] },
        canInsert: true, canUpdate: true, canDelete: false } : undefined,
    };
    const source = new GridDataSource(encodeColumnar([[1, '原值', '0.01']], table.columns.map(c => c.name)));
    const plan = (text: string, columnIndexes = [0, 1, 2], startRow = 0) => planPasteFromText(text, {
      startRow, startCol: columnIndexes[0], columnIndexes, loadedRows: source.rowCount, draftRows: source.extraRows,
      columns: table.columns, editable: true,
    });
    return { table, source, plan };
  }

  it.each([false, true])('多次覆盖、延伸和修订尾部草稿，撤销重做同时恢复内容和行数，PG %s', pg => {
    const { source, table, plan } = setup(pg);
    const history = new EditHistory();
    const paste = (row: number, text: string, count: number) => {
      const batch = plan(text, [0, 1], row);
      expect(batch.rejected).toBeNull();
      expect(batch.appendedRows).toBe(count);
      const result = applyPasteDraft(source, table, batch);
      if (!result.ok) throw new Error(result.reason);
      history.push(result.entry);
    };
    const snapshot = () => ({ total: source.totalRows, dirty: source.dirtyCells(), error: pasteSaveError(source.dirtyCells()) });
    const states = [snapshot()];
    paste(0, '1\t首行\n2\t第二\n3\t第三\n4\t第四', 3);
    states.push(snapshot());
    paste(2, '33\t替换\n44\t更新', 0);
    expect(source.totalRows).toBe(4);
    expect(source.value(2, 1)).toBe('替换');
    states.push(snapshot());
    paste(3, '4\t末行\n5\t第五\nbad\t第六', 2);
    expect(source.totalRows).toBe(6);
    expect(source.value(3, 1)).toBe('末行');
    expect(source.value(5, 0)).toBe('bad');
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    states.push(snapshot());
    paste(5, '6', 0);
    expect(source.totalRows).toBe(6);
    expect(source.value(5, 1)).toBe('第六');
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
    states.push(snapshot());
    for (let index = states.length - 2; index >= 0; index--) {
      applyEditEntry(history.undo()!, 'undo', source);
      expect(snapshot()).toEqual(states[index]);
    }
    for (const state of states.slice(1)) {
      applyEditEntry(history.redo()!, 'redo', source);
      expect(snapshot()).toEqual(state);
    }
  });

  it('已有空白行按 PG 插入权限处理，被拒绝时不产生任何草稿变化', () => {
    const { source, table, plan } = setup(true);
    applyBlankRowDraft(source, []);
    applyBlankRowDraft(source, []);
    table.postgres!.canUpdate = false;
    expect(applyPasteDraft(source, table, plan('3', [0], 2)).ok).toBe(true);
    expect(source.extraRows).toBe(2);
    expect(source.blankRowList()).toEqual([1, 2]);
    const revision = source.revision;
    table.postgres!.canUpdate = true;
    table.postgres!.canInsert = false;
    for (const batch of [plan('1\n2\n3', [0]), plan('4', [0], 2), plan('4', [0], 4)]) {
      expect(applyPasteDraft(source, table, batch).ok).toBe(false);
      expect(source.revision).toBe(revision);
      expect(source.totalRows).toBe(3);
      expect(source.value(2, 0)).toBe('3');
    }
  });

  it.each([false, true])('现有和追加行的合格、错误格一起撤销与重做，PG %s', pg => {
    const { source, table, plan } = setup(pg);
    source.setDirty(0, 2, 'NOW()', undefined, 'sql-expr');
    const original = source.dirtyCells();
    const history = new EditHistory();
    const batch = plan('错误\t新值\t1.20\n4\tNULL\tbad');
    expect(batch.cells).toHaveLength(4);
    expect(batch.issues).toHaveLength(2);
    const result = applyPasteDraft(source, table, batch);
    if (!result.ok) throw new Error(result.reason);
    history.push(result.entry);
    expect(history.depth).toEqual({ undo: 1, redo: 0 });
    expect(source.extraRows).toBe(1);
    const pasted = source.dirtyCells();
    expect(pasted.map(d => [d.row, d.col, d.value, d.invalid])).toEqual([
      [0, 0, '错误', batch.issues[0].reason], [0, 1, '新值', undefined], [0, 2, '1.20', undefined],
      [1, 0, '4', undefined], [1, 1, null, undefined], [1, 2, 'bad', batch.issues[1].reason],
    ]);
    expect(source.valueKindOf(0, 2)).toBe('literal');
    expect(pasteSaveError(pasted)).toMatch(/2 处.*修正/);
    expect(pasteSaveError(pasted)).not.toContain('bad');
    expect(batch.cells).toHaveLength(4);
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.extraRows).toBe(0);
    expect(source.dirtyCells()).toEqual(original);
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.extraRows).toBe(1);
    expect(source.dirtyCells()).toEqual(pasted);
    const correction = applyPasteDraft(source, table, plan('2\t新值\t1.20\n4\tNULL\t31.90'));
    if (!correction.ok) throw new Error(correction.reason);
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
    applyEditEntry(correction.entry, 'undo', source);
    expect(source.dirtyCells()).toEqual(pasted);
    applyEditEntry(correction.entry, 'redo', source);
    expect(source.value(1, 2)).toBe('31.90');
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
  });

  it('数值粘贴错误保留原文，修正全部错误才允许保存，撤销修正重新拦截', () => {
    const { source, table, plan } = setup(false);
    const input = plan('\u00a079\t\u00a079\t1.5\n2\t乙\t"31.90\u3000"');
    expect(input.issues).toMatchObject([
      { row: 0, col: 0, column: 'id', raw: '\u00a079' }, { row: 1, col: 2, column: 'amount', raw: '31.90\u3000' },
    ]);
    expect(applyPasteDraft(source, table, input).ok).toBe(true);
    expect(source.value(0, 0)).toBe('\u00a079');
    expect(source.value(0, 1)).toBe('\u00a079');
    expect(source.value(1, 2)).toBe('31.90\u3000');
    expect(pasteSaveError(source.dirtyCells())).toMatch(/2 处/);
    applyCellDraft(source, table.columns[0], 0, 0, '79', 'literal');
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    const fix = applyCellDraft(source, table.columns[2], 1, 2, '31.90', 'literal');
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
    applyEditEntry({ label: '修正', changes: [fix] }, 'undo', source);
    expect(source.value(1, 2)).toBe('31.90\u3000');
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    expect(setup(true).plan('\u00a079\t甲\t31.90\u3000').issues).toEqual([]);
  });

  it('全错、空输入和字面 NULL 保留原文，按显示顺序跳过隐藏列，手动修订仍校验', () => {
    const { source, table, plan } = setup(false);
    const input = plan('NULL\t\nbad\t\\N', [2, 0]);
    expect(input.cells).toHaveLength(0);
    expect(applyPasteDraft(source, table, input).ok).toBe(true);
    expect(source.dirtyCells().map(c => [c.row, c.col, c.value])).toEqual([
      [0, 0, ''], [0, 2, 'NULL'], [1, 0, '\\N'], [1, 2, 'bad'],
    ]);
    expect(pasteSaveError(source.dirtyCells())).toMatch(/4 处/);
    const change = (row: number, col: number, value: string | null) =>
      applyCellDraft(source, table.columns[col], row, col, value, 'literal');
    change(0, 0, '2.5');
    expect(source.invalidReason(0, 0)).toContain('整数');
    change(0, 0, '2');
    change(0, 2, '3');
    change(1, 0, '4');
    change(1, 2, null);
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    const entry = { label: '修正', changes: [change(1, 2, '8.20')] };
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
    applyEditEntry(entry, 'undo', source);
    expect(source.value(1, 2)).toBeNull();
    expect(source.invalidReason(1, 2)).toContain('NOT NULL');
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    applyEditEntry(entry, 'redo', source);
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
  });

  it('PG 被拒列自身是错误格时也整批拒绝，区分已有行及新增权限', () => {
    for (const insert of [true, false]) {
      const { source, table, plan } = setup(true);
      const input = plan(insert ? '1\t甲\nbad\t乙' : 'bad\t甲\n2\t乙');
      table.columns[0].postgres![insert ? 'insertable' : 'updatable'] = false;
      expect(applyPasteDraft(source, table, input)).toMatchObject({ ok: false, reason: expect.stringContaining('只读') });
      expect(source.revision).toBe(0);
      expect(source.dirtyCount).toBe(0);
      expect(source.extraRows).toBe(0);
    }
  });

  it('已有空白行、复制行必填提示继续由原预演处理，手动文字 NULL 保持字符串', () => {
    const { source, table, plan } = setup(false);
    applyBlankRowDraft(source, [{ kind: 'needs-input', col: 0, column: 'id', reason: '需要主键' }]);
    source.setDirty(2, 0, null, '复制行须填写主键');
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
    expect(applyPasteDraft(source, table, plan('文字超过上限', [1])).ok).toBe(true);
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    applyCellDraft(source, table.columns[1], 0, 1, 'NULL', 'literal');
    expect(source.value(0, 1)).toBe('NULL');
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
  });

  it.each(['NULL', '\\N', ''])('NOT NULL 文本修订为 %j 保留原文，可空数值列同样的文字仍非法', raw => {
    const { source, table, plan } = setup(false);
    const text = table.columns[1], amount = table.columns[2];
    text.nullable = false;
    amount.nullable = true;
    expect(applyPasteDraft(source, table, plan('文字超过上限\tbad', [1, 2])).ok).toBe(true);
    applyCellDraft(source, text, 0, 1, null);
    expect(source.invalidReason(0, 1)).toContain('NOT NULL');
    applyCellDraft(source, text, 0, 1, raw);
    expect(source.dirtyCellAt(0, 1)).toEqual({ value: raw });
    applyCellDraft(source, amount, 0, 2, raw);
    expect(source.invalidReason(0, 2)).toContain('不是合法数值');
    expect(pasteSaveError(source.dirtyCells())).toMatch(/1 处/);
    applyCellDraft(source, amount, 0, 2, null);
    expect(source.dirtyCellAt(0, 2)).toEqual({ value: null });
    expect(pasteSaveError(source.dirtyCells())).toBeNull();
  });
});

it('原始文字主键只引用一次，特殊草稿保真，表达式保持原文', () => {
  const table = tableTab('t');
  if (table.kind !== 'table') throw new Error();
  table.table.columns = [{ name: 'id', isPrimaryKey: true }] as typeof table.table.columns;
  const values = ['NULL', 'a  b', 'a\nb', '"NULL"', '', '普通文本'];
  const source = new GridDataSource(encodeColumnar(values.map(value => [value]), ['id']));
  values.forEach((_, row) => source.setDirty(row, 0, '待提交'));
  const changes = collectPendingChanges([table], new Map([['t', source]]), id => id);
  const rows = changes.connections[0].databases[0].tables[0].rows;
  expect(rows.map(row => row.identity)).toEqual([
    'id = "NULL"', 'id = "a\\u0020\\u0020b"', 'id = "a\\nb"', 'id = "\\"NULL\\""', 'id = ""', 'id = "普通文本"',
  ]);
  expect(formatPendingChangeValue('a\tb')).toEqual({ text: '"a\\tb"' });
  expect(formatPendingChangeValue('NULL', 'sql-expr')).toEqual({ label: 'SQL 表达式', text: 'NULL' });
});

it('修改行按原定位键标记身份，编辑主键也不能把新值当成旧条件', () => {
  const table = tableTab('t');
  if (table.kind !== 'table') throw new Error();
  table.table.columns = [{ name: 'id', isPrimaryKey: true }] as typeof table.table.columns;
  const source = new GridDataSource(encodeColumnar([['9007199254740993']], ['id']));
  source.setDirty(0, 0, '42');
  const changes = collectPendingChanges([table], new Map([['t', source]]), id => id);
  const result = changes.connections[0].databases[0].tables[0].rows[0];
  expect(result.identity).toContain('id');
  expect(result.identity).toContain('9007199254740993');
});

describe('回放草稿保留校验信息', () => {
  it('重做新增空白行，恢复必填原因和显式 NULL，默认值与自增列仍干净', () => {
    const source = new GridDataSource(encodeColumnar([], ['id', '名称', '备注', '状态']));
    const history = new EditHistory();
    history.push(applyBlankRowDraft(source, [
      { col: 0, column: 'id', kind: 'auto-skip' },
      { col: 1, column: '名称', kind: 'needs-input', reason: '必须填写名称' },
      { col: 2, column: '备注', kind: 'set-null' },
      { col: 3, column: '状态', kind: 'use-default' },
    ]));
    const initial = source.dirtyCells();
    expect(initial).toEqual([
      { row: 0, col: 1, column: '名称', value: null, invalid: '必须填写名称' },
      { row: 0, col: 2, column: '备注', value: null },
    ]);
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.totalRows).toBe(0);
    expect(source.dirtyCount).toBe(0);
    expect(source.blankRowList()).toEqual([]);
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.totalRows).toBe(1);
    expect(source.blankRowList()).toEqual([0]);
    expect(source.dirtyCells()).toEqual(initial);
  });

  it.each([1, 4])('编辑 %i 格再撤销，即使脏格数不变也按快照恢复原有错误和表达式', (count) => {
    const source = new GridDataSource(encodeColumnar([['甲'], ['乙'], ['丙'], ['丁']], ['备注']));
    source.setDirty(0, 0, null, '此列不可为空');
    source.setDirty(1, 0, null);
    source.setDirty(2, 0, 'NOW()', '表达式待确认', 'sql-expr');
    const history = new EditHistory();
    const original = source.dirtyCells();
    const changes = Array.from({ length: count }, (_, row) => {
      const before = source.snapshotCell(row, 0);
      return {
        row, col: 0, before: before ? { row, col: 0, ...before } : null,
        after: { row, col: 0, value: '已填写', valueKind: 'literal' as const },
      };
    });
    const entry = { label: '编辑', changes };
    history.push(entry);
    applyEditEntry(entry, 'redo', source);
    const edited = source.dirtyCells();
    const revision = source.revision;
    expect(source.invalidReason(0, 0)).toBeUndefined();
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.revision).toBeGreaterThan(revision);
    expect(source.dirtyCells()).toEqual(original);
    expect(source.snapshotCell(3, 0)).toBeNull();
    expect(source.snapshotCell(1, 0)).toEqual({ value: null, valueKind: 'literal' });
    applyEditEntry(history.redo()!, 'redo', source);
    expect(source.dirtyCells()).toEqual(edited);
  });
});

describe('新增行只定位最新可见草稿', () => {
  const edits = [
    { col: 0, column: 'id', kind: 'auto-skip' },
    { col: 1, column: '名称', kind: 'needs-input' },
    { col: 2, column: '备注', kind: 'set-null' },
    { col: 3, column: '状态', kind: 'use-default' },
    { col: 5, column: '地址', kind: 'needs-input' },
  ] as const;
  const payload = encodeColumnar([], ['id', '名称', '备注', '状态', '生成列', '地址']);

  it('以可见顺序选择必填列，隐藏后回退可填列、可见列，不改隐藏配置', () => {
    const source = new GridDataSource(payload);
    applyBlankRowDraft(source, edits);
    const target = { tabId: 'a', source, row: 0, edits };
    const column = (...visible: number[]) => blankRowFocusColumn(target, 'a', source, Object.freeze(visible));
    expect(column(0, 1, 2, 3, 4, 5)).toBe(1);
    expect(column(0, 5, 1, 2)).toBe(5);
    expect(column(0, 2, 3, 4, 5)).toBe(5);
    expect(column(0, 4, 2, 3)).toBe(2);
    expect(column(0, 4, 3)).toBe(3);
    expect(column(4, 0)).toBe(4);
    expect(column(0)).toBe(0);
    expect(column()).toBeUndefined();
  });

  it('连续新增只定位末行，切换表、替换载荷或撤销不抢焦点', () => {
    const source = new GridDataSource(payload);
    const first = { tabId: 'a', source, row: 0, edits };
    const last = { ...first, row: 1 };
    applyBlankRowDraft(source, edits);
    const entry = applyBlankRowDraft(source, edits);
    expect(blankRowFocusColumn(first, 'a', source, [1])).toBeUndefined();
    expect(blankRowFocusColumn(last, 'a', source, [1])).toBe(1);
    expect(blankRowFocusColumn(last, 'b', source, [1])).toBeUndefined();
    expect(blankRowFocusColumn(last, 'a', new GridDataSource(payload), [1])).toBeUndefined();
    applyEditEntry(entry, 'undo', source);
    expect(blankRowFocusColumn(last, 'a', source, [1])).toBeUndefined();
    source.setExtraRows(2);
    expect(blankRowFocusColumn(last, 'a', source, [1])).toBeUndefined();
  });
});
