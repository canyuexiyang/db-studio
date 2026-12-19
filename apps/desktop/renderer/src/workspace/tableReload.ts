import type { FilterModel } from '@dbstudio/core-filter';
import type { SortSpec } from '@dbstudio/core-grid-view';

export interface ReloadOptions {
  keepSort?: boolean;
  sorts?: SortSpec[];
  filter?: FilterModel | null;
  limit?: number;
  /** 仅用户主动应用或清除条件时设置。分页、排序和刷新同样会带 filter。 */
  filterChange?: boolean;
}

export type TableLoadError = string | { kind: 'filter-change'; message: string };

/** 无新条件时始终从已生效的视图恢复，清空则显式传入空模型。 */
export function reloadViewOptions(
  tab: { sorts: SortSpec[]; filter: FilterModel | null },
  next?: FilterModel,
): ReloadOptions {
  return { keepSort: true, sorts: tab.sorts, filter: next ?? tab.filter, filterChange: next !== undefined };
}

/** 只更新本标签的加载状态，不覆盖已生效条件，也不把失败的候选模型写入历史。 */
export function tableLoadFailure(options: ReloadOptions, message: string): { loading: false; loadError: TableLoadError } {
  return { loading: false, loadError: options.filterChange ? { kind: 'filter-change', message } : message };
}
