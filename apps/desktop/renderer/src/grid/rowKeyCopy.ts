import { sqlLiteral } from '@dbstudio/core-clipboard';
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

    const exactNumeric = /^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric)\b/i.test(col.dataType);
    if (typeof value === 'number' && !Number.isFinite(value)) return null;
    // MySQL 对字符串与数值的比较可能做浮点转换。只将声明为数值的纯数字文本
    // 输出成数值字面量，保留 BIGINT / DECIMAL 的每一位，文本键仍保持原类型。
    const literal = exactNumeric && typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value)
      ? value
      : sqlLiteral(value);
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
