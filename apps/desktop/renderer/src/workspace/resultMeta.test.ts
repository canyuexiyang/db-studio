import { describe, expect, it } from 'vitest';
import { formatResultBytes, nextSelectionSummary, resultMetaLabel } from './resultMeta';

describe('状态栏只接收可见表的选中统计', () => {
  it('旧表迟到的清理或选区通知都不影响当前表，即使行格数相同', () => {
    const counts = { rows: 2, cells: 6 };
    const a = nextSelectionSummary(null, 'A', 'A', counts);
    const b = nextSelectionSummary(a, 'B', 'B', counts);
    expect(b).toEqual({ tabId: 'B', ...counts });
    expect(nextSelectionSummary(b, 'B', 'A', null)).toBe(b);
    expect(nextSelectionSummary(b, 'B', 'A', { rows: 3, cells: 9 })).toBe(b);
    expect(nextSelectionSummary(b, 'B', 'B', { ...counts })).toBe(b);
    expect(nextSelectionSummary(b, 'B', 'B', null)).toBeNull();
  });
  it('切出到 SQL、对象浏览或关闭后撤下原统计，隐藏表不能重新写入', () => {
    const a = { tabId: 'A', rows: 1, cells: 1 };
    expect(nextSelectionSummary(a, undefined, 'A', null)).toBeNull();
    expect(nextSelectionSummary(null, undefined, 'A', { rows: 1, cells: 1 })).toBeNull();
  });
});

describe('resultMetaLabel（0.10.0 P1-06）', () => {
  it('行数 / 截断 / 大小 / 耗时按固定顺序', () => {
    expect(
      resultMetaLabel({ rowsLabel: '1,000 行', bytes: 4 * 1024 * 1024, queryMs: 126.9, truncated: true }),
    ).toBe('1,000 行 · 已截断 · 4.0 MB · 127 ms');
  });

  it('行数口径已包含截断与估算时只提示一次', () => {
    const rowsLabel = '已加载 100 行（已截断，约 200 行）';
    expect(resultMetaLabel({ rowsLabel, bytes: 10, queryMs: null, truncated: true })).toBe(rowsLabel + ' · 10 B');
  });

  it('未知大小/耗时不编造 0', () => {
    expect(resultMetaLabel({ rowsLabel: '50 行', bytes: null, queryMs: null, truncated: false })).toBe('50 行');
  });

  it('字节按 1024 进制', () => {
    expect(formatResultBytes(0)).toBe('0 B');
    expect(formatResultBytes(999)).toBe('999 B');
    expect(formatResultBytes(1536)).toBe('1.5 KB');
    expect(formatResultBytes(1024 * 1024 * 3)).toBe('3.0 MB');
  });
});
