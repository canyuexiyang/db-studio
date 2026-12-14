import { stripPlaceholderConditions, type FilterModel } from '@dbstudio/core-filter';
import type { TableTabState } from './useWorkspaceTabs';
import type { GridViewportSnapshot } from '../grid/DataGrid';
import { openTableSqlPreview } from '../filter/preview';

export interface Visit {
  id: string;
  filter: FilterModel | null;
  sorts: TableTabState['sorts'];
  viewport: GridViewportSnapshot | null;
}

export function sameView(a: Visit, b: Pick<Visit, 'id' | 'sorts' | 'filter'>): boolean {
  return a.id === b.id && JSON.stringify([a.sorts, a.filter]) === JSON.stringify([b.sorts, stripPlaceholderConditions(b.filter)]);
}

// 只保留恢复位置所需的元数据。绝不把标签、结果缓冲区或网格实例留在历史中。
export class DataNavigation {
  private visits: Visit[] = [];
  private index = -1;
  private recent = new Map<string, { label: string; model: FilterModel }[]>();

  get current() { return this.visits[this.index]; }

  entries() {
    return this.visits.map((visit, i) => {
      const sort = visit.sorts.map(s => s.column + (s.direction === 'ASC' ? ' ↑' : ' ↓')).join('、');
      const summary = [openTableSqlPreview(visit.filter).label, sort].filter(Boolean).join(' · ');
      return { current: i === this.index, visit, summary: summary || '无筛选或排序' };
    }).reverse();
  }

  target(step: 1 | -1) { return this.visits[this.index + step]; }

  restore(target: Visit) {
    const i = this.visits.indexOf(target);
    if (i < 0) return false;
    this.index = i;
    return true;
  }

  record(tab: Pick<Visit, 'id' | 'sorts' | 'filter'>) {
    if (this.current && sameView(this.current, tab)) return;
    const filter = stripPlaceholderConditions(tab.filter);
    this.visits.splice(this.index + 1);
    this.visits.push({ id: tab.id, sorts: tab.sorts, filter, viewport: null });
    if (this.visits.length > 60) this.visits.shift();
    this.index = this.visits.length - 1;
    if (!filter) return;
    const { label } = openTableSqlPreview(filter);
    if (!label) return;
    const others = this.filters(tab.id).filter(f => f.label !== label);
    this.recent.set(tab.id, [{ label, model: filter }, ...others.slice(0, 9)]);
  }

  filters(id: string) { return this.recent.get(id) ?? []; }

  keepOnly(ids: Set<string>) {
    for (const key of this.recent.keys()) if (!ids.has(key)) this.recent.delete(key);
    for (let i = this.visits.length - 1; i >= 0; i--) {
      if (ids.has(this.visits[i].id)) continue;
      this.visits.splice(i, 1);
      if (i <= this.index) this.index--;
    }
  }
}
