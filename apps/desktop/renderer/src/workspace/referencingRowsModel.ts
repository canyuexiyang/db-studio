import type { FilterCondition, FilterModel } from '@dbstudio/core-filter';
import type { ReferencingForeignKeyDto } from '@dbstudio/shared-ipc';
import type { GridDataSource } from '../grid/useGridData';

export interface ReferencingRowOption {
  relation: ReferencingForeignKeyDto;
  filter: FilterModel | null;
  unavailableReason?: string;
}

export function referencingRowOptions(
  relations: readonly ReferencingForeignKeyDto[],
  source: GridDataSource,
  row: number,
): ReferencingRowOption[] {
  const columns = new Map<string, number>();
  for (let col = 0; col < source.columnCount; col++) columns.set(source.columnName(col), col);
  return relations.map((relation) => {
    const unavailable = (message: string): ReferencingRowOption => ({ relation, filter: null, unavailableReason: message });
    if (!Number.isInteger(row) || row < 0 || row >= source.rowCount) return unavailable('当前行尚未保存到数据库');
    if (!relation.columns.length || relation.columns.length !== relation.referencedColumns.length) {
      return unavailable('外键的列对应关系不完整');
    }
    const conditions: FilterCondition[] = [];
    for (const [index, name] of relation.referencedColumns.entries()) {
      const col = columns.get(name);
      if (col === undefined) return unavailable(`当前行缺少引用列「${name}」`);
      // 外键关系基于库中现值。编辑中的候选值和尚未提交的表达式不能指向子表。
      const raw = source.raw(row, col);
      if (raw === null) return unavailable(`「${name}」为 NULL，此关系没有匹配的引用行`);
      if (typeof raw === 'number' && !Number.isFinite(raw)) return unavailable(`「${name}」的值无法用于导航`);
      const binary = raw instanceof Uint8Array;
      const value = binary ? Array.from(raw, (byte) => byte.toString(16).padStart(2, '0')).join('')
        : typeof raw === 'boolean' ? String(Number(raw))
        : raw instanceof Date ? raw.toISOString().slice(0, -1).replace('T', ' ')
        : String(raw);
      conditions.push({ id: `reference-${index}`, column: relation.columns[index], operator: 'eq', value, exactValue: binary ? 'hex' : 'literal' });
    }
    return { relation, filter: { groups: [{ id: 'reference', logic: 'AND', conditions }] } };
  });
}
