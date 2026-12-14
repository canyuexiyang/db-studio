import { TypeCode, type CellValue } from '@dbstudio/core-ipc-codec';
import { cellToDisplay } from '@dbstudio/core-clipboard';
import { GridDataSource } from '../grid/useGridData';

/** 可见行索引共用原读取器，查询返回的列式字节不拷贝。 */
export class FilteredResultRows extends GridDataSource {
  constructor(source: GridDataSource, private readonly indexes: readonly number[]) {
    super(source.reader);
  }

  override get rowCount(): number { return this.indexes.length; }
  override get totalRows(): number { return this.indexes.length; }

  originalRow(row: number): number | undefined {
    return this.indexes[row];
  }

  viewRowOf(original: number): number | undefined {
    let lo = 0;
    let hi = this.indexes.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (this.indexes[mid] < original) lo = mid + 1;
      else hi = mid;
    }
    return this.indexes[lo] === original ? lo : undefined;
  }

  override raw(row: number, col: number): CellValue {
    const original = this.originalRow(row);
    return original === undefined ? null : super.raw(original, col);
  }

  override decodeRange(start: number, end: number): CellValue[][] {
    const rows: CellValue[][] = [];
    for (let row = start; row < Math.min(end, this.indexes.length); row++) {
      rows.push(this.reader.decodeRow(this.indexes[row]));
    }
    return rows;
  }
}

/** 扫描逐格解码，只保留匹配行号。每个时间片后把主线程还给界面。 */
export function scanResultRows(source: GridDataSource, query: string, onReady: (matches: number[]) => void): () => void {
  const searchable = source.reader.payload.columns.flatMap(({ typeCode }, index) => typeCode === TypeCode.BIN ? [] : [index]);
  const needle = query.toLowerCase();
  const matches: number[] = [];
  let row = 0;
  let timer = setTimeout(scan, 0);

  function scan(): void {
    const deadline = performance.now() + 6;
    while (row < source.rowCount) {
      for (const col of searchable) {
        if (!cellToDisplay(source.raw(row, col)).toLowerCase().includes(needle)) continue;
        matches.push(row);
        break;
      }
      row++;
      if (performance.now() >= deadline) break;
    }
    if (row < source.rowCount) timer = setTimeout(scan, 0);
    else onReady(matches);
  }

  return () => clearTimeout(timer);
}
