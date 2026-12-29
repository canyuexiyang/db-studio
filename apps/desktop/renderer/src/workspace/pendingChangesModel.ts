import { buildDuplicateRowPlan, locateColumns, quoteChangeText, type BlankRowEdit } from '@dbstudio/core-mutation';
import { baseType, isIntegerType, validateCellValue, type PastePlan } from '@dbstudio/core-clipboard';
import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';
import type { CellValue } from '@dbstudio/core-ipc-codec';
import { displayValue } from '../grid/conflictProbe';
import { applyEditEntry, type CellChange, type CellState, type CellValueKind, type EditEntry } from '../grid/editHistory';
import { cellKey, type DirtyCell, type GridDataSource } from '../grid/useGridData';
import type { WorkspaceTab } from './useWorkspaceTabs';
import { canWritePgCell } from './editability';

export interface PendingChangeTarget {
  tabId: string;
  row: number;
  /** 原始列坐标。缺省表示整个行，包含所有列都用默认值的新增行。 */
  col?: number;
}

interface PendingChangeCell extends CellState {
  column: string;
  readOriginal(): CellValue | undefined;
}

interface PendingChangeRow {
  row: number;
  kind: 'update' | 'insert';
  identity?: string;
  cells: PendingChangeCell[];
}

interface PendingChangeTable {
  tabId: string;
  name: string;
  rows: PendingChangeRow[];
}

interface PendingChangeDatabase {
  name: string;
  tables: PendingChangeTable[];
}

interface PendingChangeConnection {
  id: string;
  label: string;
  databases: PendingChangeDatabase[];
}

export interface PendingChanges {
  tableCount: number;
  rowCount: number;
  /** 草稿格数加上使用默认值的待新增行数，与网格的待保存计数相同。 */
  itemCount: number;
  connections: PendingChangeConnection[];
}

export function collectPendingChanges(
  tabs: readonly WorkspaceTab[],
  sources: ReadonlyMap<string, GridDataSource>,
  connectionLabel: (connId: string) => string,
): PendingChanges {
  const connections = new Map<string, {
    label: string;
    databases: Map<string, PendingChangeDatabase>;
  }>();
  let tableCount = 0;
  let rowCount = 0;
  let itemCount = 0;

  for (const tab of tabs) {
    if (tab.kind !== 'table') continue;
    const source = sources.get(tab.id);
    if (!source) continue;
    const dirtyCount = source.dirtyCount;
    if (!dirtyCount) continue;

    const rows = new Map<number, PendingChangeRow>();
    // 与保存预演使用同一批草稿。只在界面展示已有行时按坐标解码原值。
    for (const draft of source.dirtyCells()) {
      const { row, col } = draft;
      const inserted = row >= source.rowCount;
      const bucket = rows.get(row) ?? { row, kind: inserted ? 'insert' : 'update', cells: [] };
      bucket.cells.push({
        ...draft,
        valueKind: draft.valueKind ?? 'literal',
        readOriginal: () => inserted ? undefined : source.raw(row, col),
      });
      rows.set(row, bucket);
    }
    for (const row of source.blankRowList()) {
      if (row >= source.rowCount && !rows.has(row)) rows.set(row, { row, kind: 'insert', cells: [] });
    }
    if (!rows.size) continue;

    let connection = connections.get(tab.connId);
    if (!connection) {
      connection = { label: connectionLabel(tab.connId), databases: new Map() };
      connections.set(tab.connId, connection);
    }
    let database = connection.databases.get(tab.database);
    if (!database) {
      database = { name: tab.database, tables: [] };
      connection.databases.set(tab.database, database);
    }
    const keys = locateColumns(tab.table).map(key => ({
      name: key.name, col: tab.table.columns.findIndex(c => c.name === key.name),
    }));
    for (const row of rows.values()) {
      if (row.kind === 'insert' || !keys.length) continue;
      row.identity = keys.map(({ name, col }) => {
        const value = source.raw(row.row, col);
        const text = typeof value === 'string' ? quoteChangeText(value)
          : value === null || value instanceof Uint8Array ? displayValue(value) : JSON.stringify(displayValue(value));
        return `${name} = ${text}`;
      }).join(' · ');
    }
    const name = tab.table.postgres ? `${tab.table.postgres.schema}.${tab.tableName}` : tab.tableName;
    database.tables.push({ tabId: tab.id, name, rows: [...rows.values()].sort((a, b) => a.row - b.row) });
    tableCount++;
    rowCount += rows.size;
    itemCount += dirtyCount;
  }

  return {
    tableCount,
    rowCount,
    itemCount,
    connections: [...connections].map(([id, { label, databases }]) => ({ id, label, databases: [...databases.values()] })),
  };
}

/** 导航顺序与中心一致。新增默认行没有脏格，此时直接定位该行。 */
export function adjacentPendingChange(
  changes: PendingChanges,
  current: { tabId: string; row?: number; col?: number } | null,
  direction: 1 | -1,
): PendingChangeTarget | null {
  const targets: PendingChangeTarget[] = [];
  for (const conn of changes.connections) {
    for (const db of conn.databases) {
      for (const { tabId, rows } of db.tables) {
        for (const { row, cells } of rows) {
          if (!cells.length) targets.push({ tabId, row });
          for (const { col } of cells) targets.push({ tabId, row, col });
        }
      }
    }
  }
  if (direction === -1) targets.reverse();
  if (!current) return targets[0] ?? null;

  let reachedTable = false;
  for (const target of targets) {
    if (target.tabId !== current.tabId) {
      if (reachedTable) return target;
      continue;
    }
    reachedTable = true;
    if (current.row === undefined) return target;
    if (target.row !== current.row) {
      if ((target.row - current.row) * direction > 0) return target;
    } else if (target.col !== undefined && (current.col === undefined || (target.col - current.col) * direction > 0)) {
      return target;
    }
  }
  return targets[0] ?? null;
}

export function formatPendingChangeValue(
  value: CellValue | undefined,
  valueKind: CellValueKind = 'literal',
): { label?: string; text?: string } {
  if (value === undefined) return { label: '无原值' };
  if (valueKind === 'sql-expr') return { label: 'SQL 表达式', text: typeof value === 'string' ? value : displayValue(value) };
  if (value === null) return { label: 'NULL' };
  if (value === '') return { label: '空字符串' };
  if (value === 'NULL') return { label: '字符串', text: value };
  return { text: displayValue(value) };
}

/** 撤销当前目标并返回可按原有撤销栈重放的记录。全程只触及草稿层。 */
export function revertPendingChange(source: GridDataSource, target: PendingChangeTarget): EditEntry | null {
  const { row, col } = target;
  const dirty = source.dirtyCells();
  const inRow = dirty.filter((cell) => cell.row === row);
  const selected = col === undefined ? inRow : inRow.filter((cell) => cell.col === col);
  const marked = row >= source.rowCount && source.isBlankRow(row);
  if (!selected.length && !(marked && col === undefined)) return null;

  const removeRow = row >= source.rowCount && row < source.totalRows &&
    (col === undefined || (!marked && inRow.length === 1));
  const entry: EditEntry = {
    label: removeRow ? '撤销新增行' : col === undefined ? '撤销行修改' : '撤销单元格修改',
    changes: [],
  };
  if (removeRow) {
    // 行号同时用于网格定位和草稿键。收起这行时后续草稿一起前移，避免留下可点击的空壳行。
    const changes = new Map<string, CellChange>();
    const changeAt = (r: number, c: number): CellChange => {
      const key = cellKey(r, c);
      let change = changes.get(key);
      if (!change) {
        change = { row: r, col: c, before: null, after: null };
        changes.set(key, change);
      }
      return change;
    };
    for (const draft of dirty) {
      if (draft.row < row || draft.row >= source.totalRows) continue;
      const { row: r, col: c, value, invalid, pasteIssue } = draft;
      const state: CellState = { row: r, col: c, value, invalid, pasteIssue, valueKind: draft.valueKind ?? 'literal' };
      changeAt(r, c).before = state;
      if (r > row) changeAt(r - 1, c).after = { ...state, row: r - 1 };
    }
    const before = new Set(source.blankRowList().filter((r) => r >= row && r < source.totalRows));
    const after = new Set([...before].filter((r) => r > row).map((r) => r - 1));
    entry.changes = [...changes.values()];
    entry.rowDelta = { before: source.extraRows, after: source.extraRows - 1 };
    entry.blankMarks = [...new Set([...before, ...after])].map((r) => ({ row: r, before: before.has(r), after: after.has(r) }));
  } else {
    entry.changes = selected.map(({ col: c, value, invalid, pasteIssue, valueKind = 'literal' }) => ({
      row,
      col: c,
      before: { row, col: c, value, invalid, pasteIssue, valueKind },
      after: null,
    }));
    if (marked && col === undefined) entry.blankMarks = [{ row, before: true, after: false }];
  }

  applyEditEntry(entry, 'redo', source);
  return entry;
}

export interface BlankRowFocus {
  tabId: string;
  source: GridDataSource;
  row: number;
  edits: readonly BlankRowEdit[];
}

/** 网格定位会显示隐藏列，因此只在渲染后的可见列中选取原始下标。 */
export function blankRowFocusColumn(
  target: BlankRowFocus,
  activeTabId: string,
  currentSource: GridDataSource | undefined,
  visible: readonly number[],
): number | undefined {
  const { tabId, source, row, edits } = target;
  if (tabId !== activeTabId || source !== currentSource || row !== source.totalRows - 1 || !source.isBlankRow(row)) {
    return undefined;
  }
  // PostgreSQL 生成列等可能完全没有动作，不能用列下标直接索引 edits。
  const kinds = new Map(edits.map(({ col, kind }) => [col, kind]));
  let writable: number | undefined;
  for (const col of visible) {
    const kind = kinds.get(col);
    if (kind === 'needs-input') return col;
    if (kind === 'set-null' || kind === 'use-default') writable ??= col;
  }
  return writable ?? visible[0];
}

/** 初次新增与重做共用同一份记录，必填原因随显式 NULL 一起回放。 */
export function applyBlankRowDraft(source: GridDataSource, edits: readonly BlankRowEdit[]): EditEntry {
  const row = source.totalRows;
  const entry: EditEntry = {
    label: '新增空白行',
    changes: [],
    rowDelta: { before: source.extraRows, after: source.extraRows + 1 },
    // 即使所有列都使用默认值，新增行也要独立记账。
    blankMarks: [{ row, before: false, after: true }],
  };
  for (const { kind, col, reason } of edits) {
    if (kind === 'auto-skip' || kind === 'use-default') continue;
    entry.changes.push({
      row, col, before: null,
      after: { row, col, value: null, valueKind: 'literal', invalid: reason },
    });
  }
  applyEditEntry(entry, 'redo', source);
  return entry;
}

/** 已加载行复制库中原值。追加行没有原始载荷，只复制实际存在的草稿格。 */
export function applyDuplicateRowDraft(source: GridDataSource, table: TableMeta, from: number) {
  const row = source.totalRows;
  if (!Number.isInteger(from) || from < 0 || from >= row) {
    return { ok: false as const, reason: '请重新选择要复制的行' };
  }
  const draft = from >= source.rowCount;
  // 主键与 PostgreSQL 可插入列仍由核心判定。草稿的值和标记在下方一同取出。
  const plan = buildDuplicateRowPlan(table, draft ? [] : table.columns.map((_, col) => source.raw(from, col)));
  if (plan.rejected) return { ok: false as const, reason: plan.rejected };

  const blank = draft && source.isBlankRow(from);
  const entry: EditEntry = {
    label: '复制行',
    changes: [],
    rowDelta: { before: source.extraRows, after: source.extraRows + 1 },
  };
  if (blank) entry.blankMarks = [{ row, before: false, after: true }];
  for (const { col, kind, value, reason } of plan.edits) {
    // 显式空白行沿用默认值。普通复制行仍保留自增列的空占位，避免空复制变成默认插入。
    if (blank && kind === 'auto-skip') continue;
    const state = draft && kind === 'copy'
      ? source.snapshotCell(from, col)
      : { value: value as string | null, valueKind: 'literal' as const, invalid: reason };
    if (state) entry.changes.push({ row, col, before: null, after: { row, col, ...state } });
  }
  if (!blank && !entry.changes.length) return { ok: false as const, reason: '该行没有可复制的内容' };
  applyEditEntry(entry, 'redo', source);
  return { ok: true as const, entry, summary: plan.summary };
}

export function applyPasteDraft(source: GridDataSource, table: TableMeta, plan: PastePlan) {
  if (plan.rejected) return { ok: false as const, reason: plan.rejected };
  // 错误格仍占原位置，保留用户输入原文。不能把校验未通过的 NULL 字样改成空值。
  const cells = plan.issues.length ? [...plan.cells, ...plan.issues.map(({ row, col, raw, reason }) =>
    ({ row, col, value: raw, invalid: reason }))] : plan.cells;
  if (table.postgres && cells.some(({ row, col }) => !canWritePgCell(table, col, row >= source.rowCount))) {
    return { ok: false as const, reason: '粘贴范围包含 PostgreSQL 只读字段' };
  }
  return { ok: true as const, entry: applyDraftBatch(source, cells, source.extraRows + plan.appendedRows) };
}

/** 错误草稿不能拆出可执行的子集。新增空白行和复制行仍由原有预演逐列拒绝。 */
export function pasteSaveError(dirty: readonly { pasteIssue?: true }[]): string | null {
  let count = 0;
  for (const cell of dirty) if (cell.pasteIssue) count++;
  return count ? `粘贴数据有 ${count} 处错误，请修正标红的单元格后再保存` : null;
}

/** 未填必填列和待补主键的空占位仍交给预演逐行说明。 */
export function draftSaveError(dirty: readonly DirtyCell[]): string | null {
  const issue = dirty.find(cell => cell.invalid && !cell.pasteIssue && cell.value !== null);
  if (issue) return issue.invalid + '，请修正标红的单元格后再保存';
  return pasteSaveError(dirty);
}

/** 校验用十进制整数副本，不改草稿。只认 ASCII 空白，不经浮点数或 BigInt。 */
function parseIntegerInput(value: string, column: ColumnMeta) {
  const whole = /^[\t-\r ]*([+-]?[0-9]+)(?:\.0+)?[\t-\r ]*$/.exec(value)?.[1];
  if (!whole) return { value, invalid: '请填写十进制整数，小数部分只能为零' };
  const digits = whole.replace(/^[+-]?0*/, '');
  const integer = digits ? (whole.startsWith('-') ? '-' + digits : digits) : '0';
  return { value: integer, invalid: validateCellValue(integer, column) };
}

function parseDecimalInput(value: string, column: ColumnMeta) {
  // 数字部分不可为空，避免长串空白在首尾两个空白匹配之间反复分配。
  const parts = /^[\t-\r ]*([+-]?)([0-9]+(?:\.[0-9]*)?|\.[0-9]+)[\t-\r ]*$/.exec(value);
  if (!parts) return { value, invalid: '请填写十进制定点数' };
  const [digits, fraction = ''] = parts[2].split('.');
  const whole = digits.replace(/^0+/, '') || '0';
  // 从末位倒走，避免长串零后接非零数位时正则反复回扫。
  let end = fraction.length;
  while (end && fraction[end - 1] === '0') end--;
  const sign = parts[1] === '-' && (whole !== '0' || end > 0) ? '-' : '';
  const decimal = sign + whole + (end ? '.' + fraction.slice(0, end) : '');
  return { value: decimal, invalid: validateCellValue(decimal, column) };
}

function parseNumericInput(column: ColumnMeta, value: string, includeDecimal: boolean) {
  if (column.postgres) return null;
  if (isIntegerType(column.dataType)) return parseIntegerInput(value, column);
  if (includeDecimal) {
    const type = baseType(column.dataType);
    if (type === 'decimal' || type === 'numeric') return parseDecimalInput(value, column);
  }
  return null;
}

/** 超长数值文本可能令 MySQL 预处理参数转为浮点数。旧两参调用只处理整数。
 * 有效的 65 位数字加上符号、小数点仍可超过 65 字符，不能截断。 */
export function gridAssignmentValue(column: ColumnMeta | undefined, cell: DirtyCell, includeDecimal = false) {
  const { value, valueKind } = cell;
  if (typeof value !== 'string' || value.length <= 65 || valueKind === 'sql-expr' || cell.invalid || !column) return value;
  const parsed = parseNumericInput(column, value, includeDecimal);
  return parsed && !parsed.invalid ? parsed.value : value;
}

/** 只用于 MySQL 的新值，定位、冲突检查的原值以及用户草稿均不经过这里。 */
export function draftAssignmentValue(column: ColumnMeta | undefined, cell: DirtyCell) {
  return gridAssignmentValue(column, cell, true);
}

/** 单格与批量修订共用，手动编辑的值不经粘贴转换。 */
export function applyCellDraft(
  source: GridDataSource, column: ColumnMeta | undefined,
  row: number, col: number, value: string | null, valueKind: CellValueKind = 'literal',
): CellChange {
  const before = source.snapshotCell(row, col);
  const after: CellState = { row, col, value, valueKind };
  if (valueKind === 'literal') {
    // 旧粘贴草稿可能只有裸 numeric，缺精度时沿用原来的修订提示。
    const parsed = column && value !== null
      ? parseNumericInput(column, value, !before?.pasteIssue || column.dataType.includes('(')) : null;
    if (parsed) {
      if (parsed.invalid) after.invalid = parsed.invalid;
    } else if (before?.pasteIssue) {
      const invalid = column ? validateCellValue(value, column) : before.invalid;
      if (invalid) {
        after.invalid = invalid;
        after.pasteIssue = true;
      }
    }
  }
  source.setDirty(row, col, value, after.invalid, valueKind, after.pasteIssue);
  return { row, col, before: before ? { row, col, ...before } : null, after };
}

/** 粘贴或清除一批草稿。仅采集受影响的坐标，保留撤销所需的校验错误和表达式类型。 */
export function applyDraftBatch(
  source: GridDataSource,
  cells: readonly { row: number; col: number; value?: string | null; invalid?: string }[],
  extraRowsAfter?: number,
): EditEntry {
  const entry: EditEntry = { label: extraRowsAfter === undefined ? '放弃批量改动' : '粘贴数据', changes: [] };
  if (extraRowsAfter !== undefined && extraRowsAfter > source.extraRows) {
    entry.rowDelta = { before: source.extraRows, after: extraRowsAfter };
  }
  for (const { row, col, value, invalid } of cells) {
    const old = source.dirtyCellAt(row, col);
    if (!old && value === undefined) continue;
    entry.changes.push({
      row, col,
      before: old ? { row, col, ...old, valueKind: old.valueKind ?? 'literal' } : null,
      after: value === undefined ? null : { row, col, value, valueKind: 'literal', ...(invalid ? { invalid, pasteIssue: true } : {}) },
    });
  }
  applyEditEntry(entry, 'redo', source);
  return entry;
}
