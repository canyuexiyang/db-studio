/**
 * schema 形状比对 —— 判定「后台回源拿到的结构与手上这份是否真的不同」。
 *
 * 为什么要它：v0.6.0 修「刷新失效」时给快照路径接上了后台回源，
 * 但回源是**每次**连接后都会跑的。没有这道闸，introspect 每轮都会推送，
 * 渲染层每次都要重建整棵树（一个库几百张表 = 上千节点）——
 * 「反应最快」是这个产品的立基点，不能为了正确性牺牲它。
 *
 * 判定口径（树结构和网格行定位，不比统计值）：
 *  - 库名集合
 *  - 每个库下 `表名 + 类别` 的**有序**列表，以及每个表的有序唯一键组
 *
 * 🔴 为什么不比 TABLE_ROWS 等统计值：`information_schema` 里 InnoDB 的行数是
 *   估算值，同一份库两次 introspect 可以给出不同数字。把它算进"变化"会导致
 *   每次回源都推送，等于闸门失效。
 *
 * 独立唯一键变为复合键时列的 isUnique 可以完全不变，必须推送新组。
 * 后台回源只额外遍历键成员，不深查全部列定义。完整刷新时由已打开的网格核对列。
 */

import { isDeepStrictEqual } from 'node:util';
import { identifierIssue } from '@dbstudio/core-sql-ident';
import { isEditable, projectGridTable } from '@dbstudio/core-mutation';
import type { DatabaseMeta, TableMeta } from '@dbstudio/core-schema-cache';

/** 直接按层比较，不拼接标识符。旧快照缺组信息与已确认无可用组的 [] 含义不同。 */
function sameTable(a: TableMeta, b: TableMeta): boolean {
  if (a.name !== b.name || a.kind !== b.kind) return false;
  const left = a.uniqueGroups;
  const right = b.uniqueGroups;
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const group = left[i];
    const other = right[i];
    if (group.length !== other.length || group.some((name, j) => name !== other[j])) return false;
  }
  return true;
}

// 旧快照的列级 isUnique 不能代替完整的索引组。
function validColumns(table: TableMeta): boolean {
  if (!Array.isArray(table.columns) || !table.columns.length) return false;
  const names = new Set<string>();
  for (const column of table.columns) {
    if (!column?.name || !column.dataType || names.has(column.name) ||
        typeof column.isPrimaryKey !== 'boolean' || typeof column.isUnique !== 'boolean' ||
        typeof column.nullable !== 'boolean' || (column.isUnique && !table.uniqueGroups)) return false;
    names.add(column.name);
  }
  if (table.uniqueGroups !== undefined) {
    if (!Array.isArray(table.uniqueGroups)) return false;
    for (const group of table.uniqueGroups) {
      if (!Array.isArray(group) || !group.length) return false;
      for (const name of group) if (!names.has(name)) return false;
    }
  }
  return true;
}

function nullableText(value: unknown): boolean {
  return value === null || typeof value === 'string';
}

/** 目录 DDL 不要求表有定位键，但预演必须携带可核对的 MySQL 表定义。 */
export function validTableDdlTarget(table: TableMeta): boolean {
  if (table?.kind !== 'table' || table.postgres !== undefined || identifierIssue(table.name) ||
      !nullableText(table.engine) || !nullableText(table.collation) || !nullableText(table.comment) ||
      !validColumns(table)) return false;
  const unique = new Set(table.uniqueGroups?.flat());
  return table.columns.every(c =>
    !identifierIssue(c.name) && typeof c.dataType === 'string' && c.postgres === undefined &&
    typeof c.autoIncrement === 'boolean' && unique.has(c.name) === c.isUnique &&
    nullableText(c.defaultValue) && nullableText(c.comment) && nullableText(c.charset) && nullableText(c.collation) &&
    (c.mysqlInvisible === undefined || c.mysqlInvisible === true) &&
    (c.mysqlExpression === undefined || ['virtual', 'stored', 'default'].includes(c.mysqlExpression)));
}

/** 只比较单表回源得到的结构，包含隐藏列和有序索引组，不含估算行数。 */
export function matchesCatalogTable(database: string, expected: TableMeta, live: DatabaseMeta[]): boolean {
  const db = live?.[0];
  const table = db?.tables?.[0];
  return !!table && live.length === 1 && db.name === database && db.tables.length === 1 &&
    table.kind === 'table' && !table.postgres && !expected.postgres && validColumns(table) &&
    table.name === expected.name && table.kind === expected.kind &&
    table.engine === expected.engine && table.collation === expected.collation &&
    isDeepStrictEqual(table.columns, expected.columns) && isDeepStrictEqual(table.uniqueGroups, expected.uniqueGroups);
}

export function matchesGridTable(database: string, expected: TableMeta, live: DatabaseMeta[]): boolean {
  return matchesCatalogTable(database, expected, live) && isEditable(projectGridTable(live[0].tables[0]));
}

/**
 * 结构是否变化。
 *
 * @param before 手上那份（快照或上次 introspect 的结果）
 * @param after  本次回源的结果
 * @returns true = 形状不同，调用方应推送更新
 */
export function schemaShapeChanged(
  before: DatabaseMeta[] | null | undefined,
  after: DatabaseMeta[] | null | undefined,
): boolean {
  const previous = before ?? [];
  const current = after ?? [];
  return previous.length !== current.length || previous.some((db, i) => {
    const next = current[i];
    return db.name !== next.name || db.tables.length !== next.tables.length ||
      db.tables.some((table, j) => !sameTable(table, next.tables[j]));
  });
}
