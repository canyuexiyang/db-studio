import type { FilterModel } from '@dbstudio/core-filter';
import { describe, expect, it } from 'vitest';
import { reloadViewOptions, tableLoadFailure } from './tableReload';

const original: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
  { id: 'id', column: 'id', operator: 'gte', value: '2' },
] }] };
const next: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
  { id: 'date', column: 'created_at', operator: 'eq', value: '2025-02-29' },
] }] };
const sorts = [{ column: 'id', direction: 'DESC' as const }];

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
