import { describe, expect, it, vi } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { GridDataSource } from '../grid/useGridData';
import { buildGridSnapshotSource } from '../grid/exportSnapshot';
import { readResultRow } from './resultCell';
import { FilteredResultRows, scanResultRows } from './resultGridFilter';

describe('查询结果本地筛选', () => {
  it('过滤只保留行号，原结果、查看/定位值及已加载导出各读正确的行', async () => {
    const source = new GridDataSource(encodeColumnar([
      ['1', 'alpha'], ['2', 'bravo'], ['3', 'ALPHA'], ['4', 'charlie'],
    ], ['id', 'value']));
    const rows = await new Promise<number[]>((resolve) => scanResultRows(source, 'alpha', resolve));
    expect(rows).toEqual([0, 2]);
    const filtered = new FilteredResultRows(source, rows);
    expect(filtered.reader).toBe(source.reader);
    expect(filtered.value(1, 0)).toBe('3');
    expect(filtered.decodeRange(1, 9)).toEqual([['3', 'ALPHA']]);
    expect(readResultRow(source, filtered.originalRow(1)!)?.[0]).toEqual({ column: 'id', value: '3' });
    const exported = buildGridSnapshotSource({
      rowCount: filtered.rowCount, columnCount: 2, columns: [{ name: 'id' }, { name: 'value' }],
      visibleColumns: ['id', 'value'], ranges: [], selectedRows: [], valueAt: (row, col) => filtered.raw(row, col),
    });
    expect(exported.loadedRowCount).toBe(2);
    expect(exported.readBatch('loaded', 0, [0, 1])).toEqual([['1', 'alpha'], ['3', 'ALPHA']]);
    expect(source.rowCount).toBe(4);
    expect(source.raw(1, 1)).toBe('bravo');
  });

  it('空结果不会捏造 NULL 行，扫描能在下一时间片前取消', async () => {
    const empty = new GridDataSource(encodeColumnar([], ['v']));
    expect(await new Promise<number[]>((resolve) => scanResultRows(empty, 'null', resolve))).toEqual([]);

    vi.useFakeTimers();
    let timestamp = 0;
    const time = vi.spyOn(performance, 'now').mockImplementation(() => ++timestamp * 9);
    try {
      const called = vi.fn();
      const source = new GridDataSource(encodeColumnar([['a'], ['a'], ['a']], ['v']));
      const cancel = scanResultRows(source, 'a', called);
      await vi.advanceTimersToNextTimerAsync();
      expect(source.reader.stats.cellsDecoded).toBe(1);
      cancel();
      await vi.runAllTimersAsync();
      expect(called).not.toHaveBeenCalled();
      expect(source.reader.stats.cellsDecoded).toBe(1);
    } finally {
      time.mockRestore();
      vi.useRealTimers();
    }
  });
});
