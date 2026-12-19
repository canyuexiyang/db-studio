import { filterableColumns, isConditionActive, type FilterModel } from '@dbstudio/core-filter';
import type { SortSpec } from '@dbstudio/core-grid-view';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { FILTER_CHANGE_FAILED } from '../grid/gridStates';
import { inferToastTone, type ToastTone } from '../ui/toastTone';
import type { TableTabState } from './useWorkspaceTabs';

export interface ReloadOptions {
  keepSort?: boolean;
  sorts?: SortSpec[];
  filter?: FilterModel | null;
  limit?: number;
  /** 仅用户主动应用或清除条件时设置。分页、排序和刷新同样会带 filter。 */
  filterChange?: boolean;
}

export type TableLoadError = string | { kind: 'filter-change'; message: string; draft?: FilterModel };
export type FilterNotice = string | { text: string; tone: ToastTone };

export interface WorkspaceToast {
  text: string;
  tone: ToastTone;
  /** 仅查表失败的提示带来源，不能持有错误对象或筛选草稿。 */
  tableLoad?: { tabId: string; seq: number };
}

export function tableLoadErrorToast(tabId: string, seq: number, message: string, filterChange = false): WorkspaceToast {
  const text = `${filterChange ? FILTER_CHANGE_FAILED : '打开表失败'}：${message}`;
  return { text, tone: filterChange ? 'error' : inferToastTone(text), tableLoad: { tabId, seq } };
}

/** 只在新结果真正生效后调用。按请求来源判定，保留期间替换上来的其它提示。 */
export function toastAfterSuccessfulLoad(current: WorkspaceToast | null, tabId: string, seq: number) {
  const previous = current?.tableLoad;
  return previous?.tabId === tabId && previous.seq < seq ? null : current;
}

/** loadTable 在更新已生效模型后才返回行数。取消、失败及过期返回 null，零行则是成功。 */
export async function notifyAppliedFilter(
  request: Promise<number | null>,
  next: FilterModel,
  notice: FilterNotice | undefined,
  visibleTab: () => { filter: FilterModel | null; loading: boolean; loadError: TableLoadError | null } | null,
  notify: (text: string, tone?: ToastTone) => void,
): Promise<void> {
  if (!notice || await request === null) return;
  const tab = visibleTab();
  if (!tab || tab.filter !== next || tab.loading || tab.loadError) return;
  if (typeof notice === 'string') notify(notice);
  else notify(notice.text, notice.tone);
}

/** 无新条件时始终从已生效的视图恢复，清空则显式传入空模型。 */
export function reloadViewOptions(
  tab: { sorts: SortSpec[]; filter: FilterModel | null },
  next?: FilterModel,
): ReloadOptions {
  return { keepSort: true, sorts: tab.sorts, filter: next ?? tab.filter, filterChange: next !== undefined };
}

/** 只在实际查询失败且列仍匹配时保留本次候选。连接、元数据和清空失败没有可修正的条件。 */
export function tableLoadFailure(
  options: ReloadOptions, message: string, queriedTable?: TableMeta,
): { loading: false; loadError: TableLoadError } {
  if (!options.filterChange) return { loading: false, loadError: message };
  const loadError: TableLoadError = { kind: 'filter-change', message };
  if (queriedTable && options.filter) {
    const columns = new Set(filterableColumns(queriedTable).map(c => c.name));
    const active = options.filter.groups.flatMap(g => g.conditions.filter(isConditionActive));
    if (active.length && active.every(c => columns.has(c.column))) loadError.draft = options.filter;
  }
  return { loading: false, loadError };
}

/** 重载即释放上次草稿。若本次被取消，原错误和恢复操作仍可用。 */
export function tableReloadStarted(error: TableLoadError | null) {
  const loadError = error && typeof error !== 'string' && error.draft
    ? { kind: error.kind, message: error.message } : error;
  return { loading: true, loadError };
}

export function failedFilterDraft(
  tab: Pick<TableTabState, 'loadError' | 'loading' | 'staleSchema' | 'pg' | 'database'>,
  active: boolean, pgActiveDatabase?: string | null,
): FilterModel | undefined {
  if (!active || tab.loading || tab.staleSchema || (tab.pg && pgActiveDatabase !== tab.database)) return;
  if (tab.loadError && typeof tab.loadError !== 'string') return tab.loadError.draft;
}
