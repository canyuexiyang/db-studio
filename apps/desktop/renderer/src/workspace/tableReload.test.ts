import type { FilterModel } from '@dbstudio/core-filter';
import { describe, expect, it, vi } from 'vitest';
import { cellFilterNotice } from '../grid/filterBarModel';
import { notifyAppliedFilter, reloadViewOptions, tableLoadFailure } from './tableReload';

const original: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
  { id: 'id', column: 'id', operator: 'gte', value: '2' },
] }] };
const next: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
  { id: 'date', column: 'created_at', operator: 'eq', value: '2025-02-29' },
] }] };
const sorts = [{ column: 'id', direction: 'DESC' as const }];

describe('主动筛选的成功提示', () => {
  const visible = () => ({ filter: next, loading: false, loadError: null });
  const cell = cellFilterNotice('note', 'eq', '错误字样也可以是正常文本');

  it('先保存再重载也要等到首个成功结果，零行有效，保留快筛指定的语气', async () => {
    let finish!: (rows: number) => void;
    const request = new Promise<number>(resolve => { finish = resolve; });
    const toast = vi.fn();
    const done = notifyAppliedFilter(request, next, cell, visible, toast);
    await Promise.resolve();
    expect(toast).not.toHaveBeenCalled();
    finish(0);
    await done;
    expect(toast.mock.calls).toEqual([[cell.text, 'ok']]);
  });

  it.each(['已清空全部筛选条件', '已删除条件：id', 'id 等于'])('%s 仅在生效后按原文提示', async note => {
    const toast = vi.fn();
    const draft = note.includes('清空') ? { groups: [] } : next;
    await notifyAppliedFilter(Promise.resolve(3), draft, note, () => ({ ...visible(), filter: draft }), toast);
    expect(toast.mock.calls).toEqual([[note]]);
  });

  it('取消、失败及被丢弃的请求返回 null，不覆盖已有反馈', async () => {
    const toast = vi.fn();
    for (const note of [cell, '已删除条件：id', '已清空全部筛选条件']) {
      await notifyAppliedFilter(Promise.resolve(null), next, note, visible, toast);
    }
    expect(toast).not.toHaveBeenCalled();
  });

  it('以响应时可见的表为准，切走、关闭、被新条件替代或已重新加载均不误报', async () => {
    const toast = vi.fn();
    for (const changed of [null, { ...visible(), filter: original }, { ...visible(), loading: true },
      { ...visible(), loadError: '刷新失败' }]) {
      let current: ReturnType<typeof visible> | typeof changed = visible();
      const done = notifyAppliedFilter(Promise.resolve(1), next, cell, () => current, toast);
      current = changed;
      await done;
    }
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('表数据重载', () => {
  it.each([
    { label: '初次筛选', filter: null, draft: next },
    { label: '替换已有条件', filter: original, draft: next },
    { label: '清空', filter: original, draft: { groups: [] } },
  ])('$label 失败只更新本次错误，恢复按原模型和排序重载', ({ filter, draft }) => {
    const tab = { filter, sorts };
    const options = reloadViewOptions(tab, draft);
    expect(options.filter).toBe(draft);
    // 先保存再重载也只需传递这份 options，不依赖当前激活的标签或已关闭的弹窗。
    const failure = tableLoadFailure(options, '校验不通过');
    expect(failure).toStrictEqual({ loading: false, loadError: { kind: 'filter-change', message: '校验不通过' } });
    const restored = reloadViewOptions({ ...tab, ...failure });
    expect(restored.filter).toBe(filter);
    expect(restored.keepSort).toBe(true);
    expect(restored.sorts).toBe(sorts);
    expect(tableLoadFailure(restored, '刷新失败')).toStrictEqual({ loading: false, loadError: '刷新失败' });
  });

  it('分页、重排、回查携带已有筛选不当作主动变更', () => {
    for (const options of [{ filter: original, limit: 6000 }, { filter: original, sorts }, { filter: next }]) {
      expect(tableLoadFailure(options, '网络错误').loadError).toBe('网络错误');
    }
  });
});
