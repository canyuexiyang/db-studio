import { aggregateSelection, prepareCellMatcher, type CellRange } from '@dbstudio/core-grid-view';
import type { GridDataSource } from './useGridData';

const SEARCH_CELLS_PER_CHUNK = 8_192;
const AGGREGATE_CELL_LIMIT = 20_000;

/** 逐块扫描可见列，扫描期间的新增匹配按行列顺序追加到同一个索引。 */
export function createGridSearch(source: GridDataSource, visibleColumns: readonly number[], query: string) {
  const columnsPerRow = visibleColumns.length;
  const stride = source.columnCount;
  const cellCount = source.totalRows * columnsPerRow;
  const valueAt = source.snapshotValueAt();
  const matches = prepareCellMatcher(query);
  const codes: number[] = [];
  const found = new Set<number>();
  let position = 0;

  return {
    matchAt(index: number): number | undefined {
      return codes[index];
    },
    hasMatch(code: number): boolean {
      return found.has(code);
    },
    scanNext() {
      const end = query ? Math.min(position + SEARCH_CELLS_PER_CHUNK, cellCount) : cellCount;
      for (; query && position < end; position++) {
        const row = Math.floor(position / columnsPerRow);
        const col = visibleColumns[position % columnsPerRow];
        if (matches(valueAt(row, col))) {
          const code = row * stride + col;
          codes.push(code);
          found.add(code);
        }
      }
      return {
        matchCount: codes.length,
        scannedRows: Math.floor(end / (columnsPerRow || 1)),
        scanning: end < cellCount,
      };
    },
  };
}

/** 每读取一个可见格就用掉一个名额，文本和 NULL 也消耗解码预算。 */
export function aggregateGridRanges(source: GridDataSource, ranges: readonly CellRange[], visibleColumns: readonly number[]) {
  const values: number[] = [];
  let visited = 0;
  for (const range of ranges) {
    const columns = visibleColumns.filter((col) => col >= range.c0 && col <= range.c1);
    if (columns.length === 0) continue;
    for (let row = range.r0; row <= range.r1; row++) {
      for (const col of columns) {
        if (visited === AGGREGATE_CELL_LIMIT) return { agg: aggregateSelection(values), truncated: true };
        visited++;
        const value = source.value(row, col);
        if (typeof value === 'number') values.push(value);
      }
    }
  }
  return { agg: aggregateSelection(values), truncated: false };
}
