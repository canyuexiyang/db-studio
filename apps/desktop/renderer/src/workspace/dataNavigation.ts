import { stripPlaceholderConditions, type FilterModel } from '@dbstudio/core-filter';
import { quotePgQualified } from '@dbstudio/core-sql-ident';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';
import type { TableTabState } from './useWorkspaceTabs';
import type { GridViewportSnapshot } from '../grid/DataGrid';
import { openTableSqlPreview } from '../filter/preview';

export function visitTargetLabel(connection: string, database: string, tableName: string, schema?: string | null): string {
  // 只展示目录中已有的名称，按段引用，避免误拆名称里的点号或套用默认长度上限。
  const target = schema
    ? quotePgQualified([database, schema, tableName], Number.MAX_SAFE_INTEGER)
    : `${database}.${tableName}`;
  return `${connection} / ${target}`;
}

export interface Visit {
  id: string;
  filter: FilterModel | null;
  filterLabel: string;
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
      const summary = [visit.filterLabel, sort].filter(Boolean).join(' · ');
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

  record(tab: Pick<Visit, 'id' | 'sorts' | 'filter'>, postgresColumns?: readonly ColumnMeta[], mysqlView = false) {
    if (this.current && sameView(this.current, tab)) return;
    const filter = stripPlaceholderConditions(tab.filter);
    // 仅在记录时使用当时的列定义，历史和最近筛选共享生成的标签。
    const { label, error } = openTableSqlPreview(filter, postgresColumns, mysqlView);
    const filterLabel = error ? '筛选条件无效' : label;
    this.visits.splice(this.index + 1);
    this.visits.push({ id: tab.id, sorts: tab.sorts, filter, filterLabel, viewport: null });
    if (this.visits.length > 60) this.visits.shift();
    this.index = this.visits.length - 1;
    if (!filter || !label) return;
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
