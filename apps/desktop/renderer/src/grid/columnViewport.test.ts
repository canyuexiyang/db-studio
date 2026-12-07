import { describe, expect, it } from 'vitest';
import { columnAtOffset, columnSlots } from './columnViewport';

describe('宽表列窗口', () => {
  const offsets = [0, 100, 160, 240, 420, 550, 720];

  it('按实际列宽定位，分隔线进入右列', () => {
    expect([0, 99, 100, 420, 900].map((offset) => columnAtOffset(offsets, offset))).toEqual([0, 0, 1, 4, 6]);
  });

  it('保住冻结列与屏外编辑器，空档留宽以维持滚动坐标', () => {
    expect(columnSlots(offsets, 1, 3, 5, 1)).toEqual([
      { index: 0 }, { index: 1 }, { start: 2, width: 80 },
      { index: 3 }, { index: 4 }, { start: 5, width: 170 },
    ]);
  });
});
