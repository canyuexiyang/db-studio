import {
  conditionLiteral, pgConditionLiteral, planInList, rowsFromSelection, serializeCopy,
  type CellValue, type SelectionRowsInput, type SelectionRowsResult,
} from '@dbstudio/core-clipboard';
import { IdentifierError, quoteIdentifier, quotePgIdentifier } from '@dbstudio/core-sql-ident';
import type { CellContextMenuState } from './CellContextMenu';
import type { GridColumn } from './DataGrid';
import type { GridDataSource } from './useGridData';

export type RowKeyCopy = { primaryKey: string | null; where: string };

function copyConditionCell(source: GridDataSource, col: GridColumn, index: number, value: CellValue, postgres: boolean) {
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) return null;
  const literal = postgres
    ? pgConditionLiteral(value, { oid: source.reader.payload.columns[index]?.postgres?.oid, dataType: col.dataType })
    : conditionLiteral(col.dataType, value);
  if (literal === null) return null;
  try {
    const name = postgres ? quotePgIdentifier(col.name) : quoteIdentifier(col.name);
    return { literal, predicate: value === null ? name + ' IS NULL' : name + ' = ' + literal };
  } catch (error) {
    if (error instanceof IdentifierError) return null;
    throw error;
  }
}

export function buildRowKeyCopy(
  source: GridDataSource,
  columns: readonly GridColumn[],
  locateColumns: readonly string[],
  row: number,
  postgres = false,
): RowKeyCopy | null {
  if (!Number.isInteger(row) || row < 0 || row >= source.rowCount || locateColumns.length === 0) return null;
  if (columns.some((column) => column.isPrimaryKey && !locateColumns.includes(column.name))) return null;

  const payloadColumns = source.reader.payload.columns;
  const entries = [];
  for (const name of locateColumns) {
    const col = columns.find((candidate) => candidate.name === name);
    const index = payloadColumns.findIndex((candidate) => candidate.name === name);
    if (!col || index < 0 || payloadColumns.findLastIndex((candidate) => candidate.name === name) !== index) return null;
    // 定位始终使用数据库返回的原值，包含在视图中隐藏的键列。
    const value = source.raw(row, index);
    if (col.isPrimaryKey && value === null) return null;
    const cell = copyConditionCell(source, col, index, value, postgres);
    if (!cell) return null;
    entries.push({ col, value, ...cell });
  }

  const primary = entries.every(({ col }) => col.isPrimaryKey);
  let primaryKey: string | null = null;
  if (primary && entries.length === 1) {
    const { value, literal } = entries[0];
    primaryKey = value instanceof Uint8Array || value instanceof Date ? literal : String(value);
  } else if (primary) {
    primaryKey = `(${entries.map(({ literal }) => literal).join(', ')})`;
  }
  const where = entries.map(entry => entry.predicate);
  return { primaryKey, where: `WHERE ${where.join(' AND ')}` };
}

export function buildVisibleRowCondition(
  source: GridDataSource,
  columns: readonly { col: GridColumn; originalIndex: number }[],
  row: number,
  postgres = false,
): string | null {
  if (!Number.isInteger(row) || row < 0 || row >= source.rowCount || columns.length === 0) return null;
  const predicates: string[] = [];
  const seen = new Set<string>();
  for (const { col, originalIndex } of columns) {
    if (seen.has(col.name) || source.columnName(originalIndex) !== col.name) return null;
    seen.add(col.name);
    const cell = copyConditionCell(source, col, originalIndex, source.raw(row, originalIndex), postgres);
    if (!cell) return null;
    predicates.push(cell.predicate);
  }
  return predicates.join(' AND ');
}

/** 单列 IN 以菜单的原列下标取值。同名查询结果列不能通过名称反查下标。 */
export function planGridInList(
  source: GridDataSource,
  columns: readonly GridColumn[],
  visibleColumnIndexes: readonly number[],
  menu: Pick<CellContextMenuState, 'column' | 'col' | 'row' | 'rows'>,
  postgres = false,
) {
  const { column, col, row, rows } = menu;
  if (!column || !Number.isInteger(col) || !visibleColumnIndexes.includes(col) ||
      columns[col]?.name !== column || source.columnName(col) !== column) return null;
  const rowCount = source.totalRows;
  const invalid = (index: number) => !Number.isInteger(index) || index < 0 || index >= rowCount;
  if (invalid(row) || rows.some(invalid)) return null;

  // 行号勾选快照本身已升序且不重复。普通复制的格数限制不适用于去重后的 IN 条目数。
  function* values() {
    if (!rows.length) yield source.value(row, col);
    else for (const index of rows) yield source.value(index, col);
  }
  const plan = planInList({
    column, values: values(),
    postgres: postgres ? { oid: source.reader.payload.columns[col]?.postgres?.oid, dataType: columns[col].dataType } : undefined,
  });
  return plan.ok ? { col: column, plan } : null;
}

export type UpdateSelection = Omit<SelectionRowsInput, 'rowCount' | 'colCount' | 'valueAt'>;

export function buildUpdateCopy(
  source: GridDataSource,
  columns: readonly GridColumn[],
  locateColumns: string[],
  selection: UpdateSelection,
  database: string | undefined,
  table: string | undefined,
  limit?: number,
) {
  const reject = (reason: string) => ({ text: '', reason: `无法复制 UPDATE：${reason}` });
  const keys = new Set(locateColumns);
  if (!table || !keys.size) return reject('缺少表名或定位键');
  if (columns.length !== source.columnCount ||
      columns.some((c, i) => c.name !== source.columnName(i)) ||
      new Set(columns.map(c => c.name)).size !== columns.length) {
    return reject('列定义与加载的数据不匹配，请刷新表');
  }
  const primary = columns.filter(c => c.isPrimaryKey);
  if (primary.length && (keys.size !== primary.length || primary.some(c => !keys.has(c.name)))) {
    return reject('主键列不完整');
  }
  // 普通复制会钳制过期选区并截断超限部分。UPDATE 不允许静默遗漏任何一行。
  const invalidRow = (r: number) => !Number.isInteger(r) || r < 0 || r >= source.totalRows;
  const range = selection.ranges.at(-1);
  if (selection.selectedColumns?.length) {
    if (selection.selectedColumns.some(i => !selection.columnIndexes.includes(i))) return reject('选区包含隐藏列');
  } else if (selection.selectedRows?.length ? selection.selectedRows.some(invalidRow)
    : range ? invalidRow(range.r0) || invalidRow(range.r1) : invalidRow(selection.focusRow)) {
    return reject('选中的行已失效，请重新选择');
  }
  if (selection.columnIndexes.some(i => !columns[i])) return reject('选中的列已失效，请重新选择');
  let hasNewRow = false;
  const res = rowsFromSelection({
    ...selection, rowCount: source.totalRows, colCount: columns.length,
    valueAt: (row, col) => {
      if (row >= source.rowCount) hasNewRow = true;
      // 定位列始终从载荷读取原值，其它列仍取当前值，保留未保存的修改。
      return keys.has(columns[col].name) ? source.raw(row, col) : source.value(row, col);
    },
  }, limit);
  if (res.truncated) return reject('选区超过复制上限，请缩小范围');
  if (hasNewRow) return reject('选区包含尚未保存的新增行');
  const names = res.columnIndexes.map(i => columns[i].name);
  if (locateColumns.some(key => !names.includes(key))) return reject('请显示并选中所有定位键列');
  if (!names.some(name => !keys.has(name))) return reject('请至少选择一个非定位键列');
  const text = serializeCopy({
    format: 'update', columns: names, rows: res.rows, database, table, locateColumns,
    columnTypes: res.columnIndexes.map(i => columns[i].dataType),
  });
  return text ? { text, reason: '' } : reject('原始定位键含 NULL、缺失或无法精确表示');
}

/** 查询结果允许别名甚至同名列。必须按本次取值的原始下标核对物理来源。 */
export function buildQueryInsertCopy(
  source: GridDataSource,
  columns: readonly GridColumn[],
  selection: SelectionRowsResult,
  database: string | undefined,
  table: string | undefined,
) {
  const reject = (reason: string) => ({ text: '', reason: `无法复制 INSERT：${reason}` });
  if (!database?.trim() || !table?.trim()) return reject('无法确认目标库表');
  if (selection.truncated) return reject('选区超过复制上限，请缩小范围');
  const { columnIndexes, rows } = selection;
  if (!rows.length || !columnIndexes.length || source.columnCount !== columns.length ||
      rows.some(row => row.length !== columnIndexes.length)) return reject('选区不完整，请重新选择');

  const names: string[] = [];
  const seen = new Set<string>();
  for (const i of columnIndexes) {
    const field = source.reader.payload.columns[i];
    if (!Number.isInteger(i) || !field || !columns[i] || field.name !== columns[i].name) return reject('列与查询结果不匹配');
    if (field.sourceDatabase !== database || field.sourceTable !== table ||
        typeof field.sourceColumn !== 'string' || !field.sourceColumn.trim()) {
      return reject('无法确认所有选中列均来自目标库表，请隐藏表达式或来源不明的列');
    }
    // MySQL 列名不区分大小写。只在去重时折叠，序列化保留原名。
    const key = field.sourceColumn.toLowerCase();
    if (seen.has(key)) return reject('同一来源列被重复选中，请只保留一列');
    seen.add(key);
    names.push(field.sourceColumn);
  }
  try {
    const text = serializeCopy({ format: 'insert', columns: names, rows, database, table });
    return { text, reason: '' };
  } catch (error) {
    if (error instanceof IdentifierError) return reject('目标库表或来源列名无效');
    throw error;
  }
}
