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
