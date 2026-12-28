/**
 * 导出「范围口径」统一解析（T40）
 *
 * 为什么单独一层：导出弹窗要同时回答三个问题，而它们过去散在 UI 与 worker 里：
 *  1. 导哪些行 —— 选区 / 当前已加载 / 全部匹配（外加 E4 整库）；
 *  2. 行从哪来 —— **快照**（网格里已经有的行，导完不再查库）还是**重查**
 *    （服务端再跑一次 SQL）；两者的结果可以不一样，必须让用户看见；
 *  3. 导哪些列 —— 全列还是网格当前可见列。
 * 三件事都是纯数据变换，放这里才能被单测钉住；UI 只负责把选项与原因显示出来。
 *
 * 🔴 快照 vs 重查不是文案差异：查询结果导出走 worker 重跑 SQL，NOW()/RAND()/
 *    导出期间的并发写入都会让文件与屏幕上看到的结果不同（REQ §5 X03/X04）。
 *    所以每个范围都带 `source` 标记，UI 必须原样告诉用户，不能含糊成「导出结果」。
 *
 * 🔴 列裁剪必须连行一起裁：快照行是按「全列」存的数组，只过滤列名会让表头
 *    （2 列）与数据（4 列）错位 —— 文件能打开但列全串位，属于数据损坏。
 */

import { buildColumnScopedExportSql, buildFilteredExportSql } from './exportSql';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';
import type { GridSnapshotSource } from '../grid/exportSnapshot';

/** 导出行范围。整库（E4）保留为独立口径，它没有「列」概念 */
export type ExportScopeId = 'selection' | 'loaded' | 'matched' | 'database';

/** 数据来源：snapshot = 导出眼前这份结果；requery = 服务端重新执行查询 */
export type ExportSource = 'snapshot' | 'requery';

export interface ExportColumn {
  name: string;
  dataType?: string;
}

/** 对齐 SELECT * 后，单表 SQL 再从原网格下标中挑可写列。 */
export function tableInsertColumns(
  columns: readonly ColumnMeta[],
  grid: GridSnapshotSource | null | undefined,
  onlyVisible: boolean,
  snapshot: boolean,
) {
  const writable = (i: number) => columns[i].mysqlExpression !== 'virtual' && columns[i].mysqlExpression !== 'stored';
  const all = columns.map((_, i) => i).filter(writable);
  const visible = grid?.visibleColumnIndexes.filter(i => columns[i] && writable(i));
  const indexes = onlyVisible ? visible ?? [] : all;
  const mismatch = grid && (snapshot || onlyVisible) && (
    grid.columns.length !== columns.length || grid.columns.some((c, i) => c.name !== columns[i].name) ||
    (onlyVisible && (grid.visibleColumns.length !== grid.visibleColumnIndexes.length ||
      grid.visibleColumnIndexes.some((i, n) => columns[i]?.name !== grid.visibleColumns[n])))
  );
  return {
    indexes, columns: indexes.map(i => columns[i]), visible: visible?.length, total: all.length,
    generated: all.length !== columns.length,
    error: mismatch ? '列信息已变化，请刷新表后导出' : !indexes.length ? 'SQL 跳过生成列，没有可导出的列' : undefined,
  };
}

/** 判定选项可用性所需的宿主能力（缺什么就禁用什么，并给出原因） */
export interface ScopeFacts {
  /** 自定义 SQL 结果集（B7）：没有表上下文，只有原 SQL */
  hasSql: boolean;
  /** 结果没有明确的查询库上下文，只能导出快照 */
  queryDatabaseMissing?: boolean;
  locallyFiltered?: boolean;
  /** 有表上下文（表 tab / 树右键的表） */
  hasTable: boolean;
  /**
   * 0.7.3（P1-24）：有**库**上下文但没有具体表（树右键「导出整库…」）。
   *
   * 为什么单独一个字段：整库导出的可用性此前绑在 `hasTable` 上，于是「在库节点上
   * 导出整库」这条最自然的路径反而点不了整库（既没表也没有 SQL）。库级入口的
   * 整库是**唯一**有意义的范围，其余三项应如实禁用。
   */
  hasDatabase?: boolean;
  /** 有生效的筛选条件 */
  filterActive: boolean;
  /** 网格选区行数；null = 宿主没有选区快照 */
  selectionRowCount: number | null;
  /** 网格当前已加载行数；null = 宿主没有当前 payload */
  loadedRowCount: number | null;
  /** 网格当前可见列数；null = 网格未上报可见列 */
  visibleColumnCount: number | null;
  /** 结果集列数 */
  columnCount: number;
}

export interface ScopeOption {
  id: ExportScopeId;
  label: string;
  /** 一句话说明：必须写清是快照还是重查 */
  hint: string;
  source: ExportSource;
  enabled: boolean;
  /** enabled=false 时必有值：告诉用户为什么点不了 */
  disabledReason: string | null;
}

export interface ColumnScopeOption {
  enabled: boolean;
  /** enabled=false 时必有值 */
  reason: string | null;
  /** 可见列数（null = 网格未上报） */
  visible: number | null;
  total: number;
}

/**
 * 四个行范围选项（顺序即 UI 顺序）。
 *
 * 快照类（选区/当前已加载）依赖宿主把行交给导出；没有就禁用 —— 禁用原因必须
 * 说清「当前结果集不支持快照」，不能假装成「已加载」然后偷偷去重查。
 */
export function describeScopeOptions(facts: ScopeFacts): ScopeOption[] {
  const { hasSql, hasTable, filterActive, selectionRowCount, loadedRowCount } = facts;
  const matchedDisabledReason = facts.queryDatabaseMissing
    ? '无法确定查询使用的数据库'
    : hasSql || hasTable ? null : '没有表或查询结果，无法按全部匹配导出';

  const count = (n: number | null) => n ? ` ${n.toLocaleString()} ` : '';
  const selectionHint = `快照：只导出选中的${count(selectionRowCount)}行，不再查库。`;
  const loadedHint = facts.locallyFiltered
    ? `快照：按本地筛选导出当前可见的 ${loadedRowCount?.toLocaleString() ?? 0} 行。`
    : `快照：导出当前已加载的${count(loadedRowCount)}行，不再查库。`;

  const matchedHint = hasSql && facts.locallyFiltered
    ? '重查：重新执行原 SQL，忽略本地筛选，导出数据库当前结果。'
    : hasSql
    ? '重查：重新执行原 SQL，不是屏幕上这份结果的快照。NOW()/RAND() 和数据变化会影响结果。'
    : `重查：${filterActive ? '按当前筛选条件查询整表' : '查询整表全部行'}，不是快照。数据变化会影响结果。`;

  function option(id: ExportScopeId, label: string, source: ExportSource, hint: string, disabledReason: string | null): ScopeOption {
    return { id, label, source, hint, enabled: disabledReason === null, disabledReason };
  }
  return [
    option('selection', '选区', 'snapshot', selectionHint,
      selectionRowCount == null ? '当前视图没有选区快照' : selectionRowCount > 0 ? null : '当前没有选中的行'),
    option('loaded', facts.locallyFiltered ? '当前筛选结果' : '当前已加载', 'snapshot', loadedHint,
      loadedRowCount == null ? '当前视图没有已加载行快照' : loadedRowCount > 0 ? null : '当前没有已加载的行'),
    option('matched', '全部匹配', 'requery', matchedHint, matchedDisabledReason),
    // 库级入口有库无表，也应能做整库备份。
    option('database', '整库', 'requery', '重查：逐表查询基础表，不含视图。',
      hasSql ? '查询结果没有库范围（整库备份请从表或库入口发起）'
        : hasTable || facts.hasDatabase === true ? null : '需要表或库上下文'),
  ];
}

/**
 * 「仅可见列」开关的可用性。
 *
 * 为什么重查自定义 SQL 时禁用：列集合由那条 SQL 决定，裁剪只能改写用户语句
 * （加/换 SELECT 列表），与 T44「不自动改写任意 SQL 破坏语义」冲突。
 */
export function describeColumnScope(
  facts: Pick<ScopeFacts, 'hasSql' | 'visibleColumnCount' | 'columnCount'>,
  scope: ExportScopeId,
): ColumnScopeOption {
  const { visibleColumnCount: visible, columnCount: total } = facts;
  let reason = null;
  if (scope === 'database') reason = '整库按格式逐表导出全列，忽略网格列设置';
  else if (facts.hasSql && scope === 'matched') reason = '重查自定义 SQL 时改写列清单会破坏语义';
  else if (visible == null) reason = '网格未上报可见列';
  else if (!visible) reason = '网格当前没有可见列';
  else if (!total) reason = '缺少结果集列定义';
  return { visible, total, enabled: reason === null, reason };
}

export interface ResolveExportInput {
  scope: ExportScopeId;
  database: string;
  tableName?: string | null;
  /** 已生效的 WHERE 子句及其占位参数 */
  filter?: { where: string; params: readonly unknown[] } | null;
  /** 自定义查询的原始 SQL（B7）；非空即走重查，绝不改写 */
  querySql?: string | null;
  /** 快照行（scope=selection/loaded 必传），数组对齐 columns */
  rows?: readonly (readonly unknown[])[] | null;
  /** 全列（顺序 = 网格列顺序） */
  columns?: readonly ExportColumn[];
  /** 网格当前可见列名（网格显示顺序） */
  visibleColumns?: readonly string[] | null;
  /** 只导出可见列 */
  onlyVisibleColumns?: boolean;
}

export interface ResolvedExport {
  scope: ExportScopeId;
  /** 快照 or 重查 —— UI 与日志都以它为准 */
  source: ExportSource;
  /** 重查：交给 worker 的 SQL；null = worker 用 `SELECT * FROM db.table` */
  sql: string | null;
  /** 重查筛选结果时，与 SQL 占位符一一对应的参数 */
  params?: readonly unknown[];
  /** 快照：要写出的行（已按可见列裁好） */
  rows: readonly (readonly unknown[])[] | null;
  /** 输出列（顺序 = 网格列顺序的可见子序列） */
  columns: ExportColumn[];
  /** 快照的精确行数；重查要跑完才知道，为 null */
  rowCount: number | null;
}

/**
 * 把「范围 + 能力」解析成一条可执行的导出计划。
 *
 * @throws Error 中文原因：范围与数据不匹配（例如没有选区快照却要求导选区）
 */
export function resolveExport(input: ResolveExportInput): ResolvedExport {
  const { scope } = input;
  if (scope === 'database' || scope === 'matched') {
    return { scope, source: 'requery', rows: null, rowCount: null, ...resolveRequery({ ...input, scope }) };
  }
  const rows = input.rows;
  if (!rows) {
    throw new Error(scope === 'selection' ? '没有选区快照，无法只导出选区' : '没有已加载行快照，无法按已加载导出');
  }
  if (rows.length === 0) {
    throw new Error(scope === 'selection' ? '选区为空，没有可导出的行' : '当前没有已加载的行');
  }
  if (!input.columns?.length) throw new Error('缺少结果集列定义，无法导出快照');
  const { columns, indexes } = pickColumns(input.columns, input.visibleColumns, input.onlyVisibleColumns === true);
  return {
    scope, source: 'snapshot', sql: null, columns, rowCount: rows.length,
    rows: indexes ? rows.map((row) => indexes.map((i) => row[i])) : rows,
  };
}

/** 弹窗的快照按批读取，只有重查才需要生成查询计划。 */
export function resolveRequery(
  input: ResolveExportInput & { scope: 'database' | 'matched' },
  projection?: ReturnType<typeof tableInsertColumns>,
): Pick<ResolvedExport, 'sql' | 'params' | 'columns'> {
  const { scope, database } = input;
  const onlyVisible = input.onlyVisibleColumns === true;
  const querySql = input.querySql?.trim() ?? '';

  // ---- 整库：逐表重查，没有列概念 ----
  if (scope === 'database') {
    if (onlyVisible) throw new Error('整库导出不支持「仅可见列」');
    if (querySql) throw new Error('查询结果没有整库范围');
    return { sql: null, columns: [] };
  }

  // ---- 全部匹配：服务端重查 ----
  if (querySql) {
    if (!database) throw new Error('无法确定查询使用的数据库');
    if (onlyVisible) throw new Error('重查自定义 SQL 不能只导出可见列');
    return { sql: querySql, columns: [...(input.columns ?? [])] };
  }

  const tableName = input.tableName ?? '';
  if (!tableName) throw new Error('没有表上下文，无法按全部匹配导出');
  const where = input.filter?.where ?? '';
  if (projection?.error) throw new Error(projection.error);
  const columns = projection?.columns ?? pickColumns(input.columns ?? [], input.visibleColumns, onlyVisible).columns;
  return {
    // SELECT * 已排除隐藏列。额外跳过生成列或只导可见列时必须在查询端投影。
    sql: onlyVisible || projection?.generated
      ? buildColumnScopedExportSql(database, tableName, where, columns.map((c) => c.name))
      : buildFilteredExportSql(database, tableName, where),
    params: input.filter?.params,
    columns,
  };
}

/**
 * 按「可见列名集合」筛列，并给出每个保留列在原始行数组里的下标。
 * 顺序保持网格列顺序（隐藏列只是不显示，不重排）。
 */
function pickColumns(
  columns: readonly ExportColumn[],
  visible: readonly string[] | null | undefined,
  onlyVisible: boolean,
): { columns: ExportColumn[]; indexes: number[] | null } {
  if (!onlyVisible) return { columns: [...columns], indexes: null };
  if (!visible) throw new Error('网格未上报可见列');
  if (visible.length === 0) throw new Error('网格当前没有可见列');
  if (columns.length === 0) throw new Error('缺少结果集列定义');

  const known = new Set(columns.map((c) => c.name));
  const unknown = visible.filter((n) => !known.has(n));
  if (unknown.length > 0) throw new Error(`可见列不在结果集中：${unknown.join('、')}`);

  const wanted = new Set(visible);
  const indexes = columns.flatMap((column, i) => wanted.has(column.name) ? [i] : []);
  return { columns: indexes.map(i => columns[i]), indexes };
}
