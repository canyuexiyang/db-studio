import { sqlLiteral, type CellValue } from '@dbstudio/core-clipboard';
import { quoteIdentifier } from '@dbstudio/core-sql-ident';
import type { GridColumn } from './DataGrid';
import type { GridDataSource } from './useGridData';

export type RowKeyCopy = { primaryKey: string | null; where: string };

export function buildRowKeyCopy(
  source: GridDataSource,
  columns: readonly GridColumn[],
  locateColumns: readonly string[],
  row: number,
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
    if (value === undefined || (col.isPrimaryKey && value === null)) return null;

    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    const literal = conditionLiteral(col.dataType, value);
    entries.push({ col, literal, value });
  }

  const primary = entries.every(({ col }) => col.isPrimaryKey);
  let primaryKey: string | null = null;
  if (primary && entries.length === 1) {
    const { value, literal } = entries[0];
    primaryKey = value instanceof Uint8Array || value instanceof Date ? literal : String(value);
  } else if (primary) {
    primaryKey = `(${entries.map(({ literal }) => literal).join(', ')})`;
  }
  const where = entries.map(({ col, value, literal }) => {
    const name = quoteIdentifier(col.name);
    return value === null ? `${name} IS NULL` : `${name} = ${literal}`;
  });
  return { primaryKey, where: `WHERE ${where.join(' AND ')}` };
}

export function buildVisibleRowCondition(
  source: GridDataSource,
  columns: readonly { col: GridColumn; originalIndex: number }[],
  row: number,
): string | null {
  if (!Number.isInteger(row) || row < 0 || row >= source.rowCount || columns.length === 0) return null;
  const predicates: string[] = [];
  const seen = new Set<string>();
  for (const { col, originalIndex } of columns) {
    if (seen.has(col.name) || source.columnName(originalIndex) !== col.name) return null;
    seen.add(col.name);
    const value = source.raw(row, originalIndex);
    if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))) return null;
    const name = quoteIdentifier(col.name);
    predicates.push(value === null ? `${name} IS NULL` : `${name} = ${conditionLiteral(col.dataType, value)}`);
  }
  return predicates.join(' AND ');
}

function conditionLiteral(dataType: string, value: CellValue): string {
  // 用经过校验的数值字面量保留 BIGINT / DECIMAL 精度，文本列沿用原类型和转义。
  const exactNumeric = /^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric)\b/i.test(dataType);
  return exactNumeric && typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value) ? value : sqlLiteral(value);
}
