import { describe, it, expect, vi } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { createGridSearch, aggregateGridRanges } from './gridAnalysis';
import { GridDataSource } from './useGridData';

describe('结果集查找', () => {
  it('分片完成 2,000 × 100 个匹配，保留首尾索引', () => {
    const indexes = Array.from({ length: 100 }, (_, i) => i);
    const cols = indexes.map((i) => ({ name: `c${i}`, typeCode: 3 }));
    const row = indexes.map(() => 'match');
    const source = new GridDataSource(encodeColumnar(Array.from({ length: 2_000 }, () => row), cols));
    const search = createGridSearch(source, indexes, 'match');
    let progress = search.scanNext();
    expect(progress.scanning).toBe(true);
    expect(progress.matchCount).toBeLessThan(200_000);
    while (progress.scanning) progress = search.scanNext();
    expect(progress).toEqual({ matchCount: 200_000, scannedRows: 2_000, scanning: false });
    expect(search.matchAt(0)).toBe(0);
    expect(search.matchAt(199_999)).toBe(199_999);
    expect(search.hasMatch(199_999)).toBe(true);
    expect(search.hasMatch(200_000)).toBe(false);
  });

  it('读取可见列的草稿覆盖，包含新增行并跳过隐藏列', () => {
    const source = new GridDataSource(encodeColumnar([['match', 'match'], ['hidden', 'no']], [
      { name: 'hidden', typeCode: 3 }, { name: 'visible', typeCode: 3 },
    ]));
    source.setDirty(0, 1, null);
    source.setDirty(1, 1, 'mAtCh');
    source.setExtraRows(1);
    source.setDirty(2, 1, 'MATCH');
    const search = createGridSearch(source, [1], 'match');
    expect(search.scanNext().matchCount).toBe(2);
    expect(search.matchAt(0)).toBe(3);
    expect(search.matchAt(1)).toBe(5);
    expect(search.hasMatch(0)).toBe(false);
  });
});

it('聚合按实际读取的可见格计入预算，完整处理刚好 2 万格', () => {
  const rows = Array.from({ length: 20_001 }, (_, i) => [i, i === 20_000 ? 42 : null]);
  const source = new GridDataSource(encodeColumnar(rows, ['hidden', 'visible']));
  const value = vi.spyOn(source, 'value');
  const range = { r0: 0, r1: 20_000, c0: 0, c1: 1 };
  expect(aggregateGridRanges(source, [range], [1])).toEqual({ agg: null, truncated: true });
  expect(value).toHaveBeenCalledTimes(20_000);
  expect(value).toHaveBeenLastCalledWith(19_999, 1);
  expect(aggregateGridRanges(source, [{ ...range, r1: 19_999 }], [1]).truncated).toBe(false);
});
