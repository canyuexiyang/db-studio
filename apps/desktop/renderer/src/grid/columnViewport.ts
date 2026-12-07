/** 在前缀宽度中定位包含内容坐标的列。返回可见列序号。 */
export function columnAtOffset(offsets: readonly number[], offset: number): number {
  let lower = 0;
  let upper = offsets.length - 1;
  while (lower < upper) {
    const middle = (lower + upper) >>> 1;
    if (offsets[middle + 1] <= offset) lower = middle + 1;
    else upper = middle;
  }
  return lower;
}

export type ColumnSlot = { index: number } | { start: number; width: number };

/** 冻结列、可视区、正在编辑的列保持挂载，空档只占宽度。 */
export function columnSlots(
  offsets: readonly number[],
  frozen: number,
  start: number,
  end: number,
  editing: number,
): ColumnSlot[] {
  const count = offsets.length - 1;
  const slots: ColumnSlot[] = [];
  let gapStart = -1;
  for (let index = 0; index < count; index++) {
    if (index < frozen || (index >= start && index < end) || index === editing) {
      if (gapStart >= 0) {
        slots.push({ start: gapStart, width: offsets[index] - offsets[gapStart] });
        gapStart = -1;
      }
      slots.push({ index });
    } else if (gapStart < 0) {
      gapStart = index;
    }
  }
  if (gapStart >= 0) slots.push({ start: gapStart, width: offsets[count] - offsets[gapStart] });
  return slots;
}
