/**
 * T14：「有定位键」与「当前可写」的**唯一判定处**。
 *
 * ## 为什么要拆成两件事
 *
 * 这两者过去被压成一个布尔值（`isEditable(table)`），于是：
 *
 *  - 只读连接下的表在 UI 上看起来「可编辑」—— 用户双击格子、粘贴、开批量条，
 *    一路标脏到点「保存」那一刻，才被主进程的 AST 守卫拦下；
 *    体验上是「先说能写，再反悔」。
 *  - 状态栏只写「可编辑：是」，用户无法区分「结构上能定位」与「现在真的能写」。
 *
 * 现在拆开：
 *
 * | 概念 | 含义 | 判定 |
 * |---|---|---|
 * | `locatable` | 表结构上有主键/唯一键，能安全定位行 | 只问 `isEditable(table)`（B5 红线） |
 * | `writable`  | 在此之上再叠加「连接不是只读」 | `locatable && !connReadOnly` |
 *
 * ## 边界
 *
 * - 本模块**不是**防线。真正拦写语句的是主进程的 `core-sql-guard`；
 *   这里只负责让入口**诚实地表达能不能做**，禁用时给出原因。
 * - 判定复用 `@dbstudio/core-mutation` 的 `isEditable()`，不自己看主键/唯一键
 *   （AGENTS.md 已定：可编辑判定只在一处）。
 */

import type { ConnectionConfig } from '@dbstudio/core-connection';
import { gridColumnsMatchTable, type GridDataSource } from '../grid/useGridData';
import type { TableTabState } from './useWorkspaceTabs';
import { buildBlankRowPlan, isComparableColumn, isEditable } from '@dbstudio/core-mutation';
import type { TableMeta } from '@dbstudio/core-schema-cache';

export type EditabilityReason = 'ok' | 'no-locate-key' | 'read-only-conn' | 'read-only-role' | 'partial-role';

export interface Editability {
  /** 结构上可安全定位行（B5 红线的技术前提） */
  locatable: boolean;
  /** 当前真的能写 = 有定位键 且 连接非只读 */
  writable: boolean;
  reason: EditabilityReason;
  /** 可直接展示的原因文案（reason === 'ok' 时为空串） */
  message: string;
}

/** 无定位键：表结构不支持安全定位，与连接是否只读无关 */
export const NO_LOCATE_KEY_MESSAGE =
  '该表无主键/唯一键，无法安全定位行，请使用 SQL 编辑。网格已置为只读。';

/** 只读连接：结构上能定位，但当前连接不允许写 */
export const READ_ONLY_CONN_MESSAGE =
  '该连接已标记为「只读」，网格已置为只读：写语句会被主进程的 AST 守卫拦截。如需修改，请到连接设置里取消只读。';

/** 树右键 / 工具栏等入口用的短原因（比 banner 更短，便于 title 与 toast） */
export const READ_ONLY_ACTION_REASON = '该连接已标记为只读，写语句会被主进程 AST 守卫拦截';

/**
 * 解析一张表在当前连接下的可编辑性。
 *
 * @param table       表元数据；`null`/`undefined`（无激活表）一律不可写
 * @param connReadOnly 该表所属连接是否只读
 */
export function resolveEditability(
  table: TableMeta | null | undefined,
  connReadOnly: boolean,
): Editability {
  const locatable = !!table && isEditable(table);
  if (!locatable) {
    return {
      locatable: false,
      writable: false,
      reason: 'no-locate-key',
      message: table?.postgres ? '该 PostgreSQL 对象没有可用的定位键，数据只读。' : NO_LOCATE_KEY_MESSAGE,
    };
  }
  if (connReadOnly) {
    return {
      locatable: true,
      writable: false,
      reason: 'read-only-conn',
      message: READ_ONLY_CONN_MESSAGE,
    };
  }
  if (table.postgres) {
    const pg = table.postgres;
    const actions = [
      pg.canInsert ? '新增行' : null,
      pg.canUpdate ? '修改单元格' : null,
      pg.canDelete ? '删除行' : null,
    ].filter(Boolean);
    if (actions.length === 0) return {
      locatable, writable: false, reason: 'read-only-role', message: '当前 PostgreSQL 角色没有此表的写权限。',
    };
    if (actions.length < 3) return {
      locatable, writable: true, reason: 'partial-role', message: `当前 PostgreSQL 角色可执行：${actions.join('、')}。`,
    };
  }
  return { locatable: true, writable: true, reason: 'ok', message: '' };
}

export function canWritePgCell(table: TableMeta, col: number, insert: boolean): boolean {
  const pg = table.postgres;
  if (!pg) return true;
  const column = table.columns[col];
  const details = column?.postgres;
  if (!details || details.generated) return false;
  return insert ? pg.canInsert && details.insertable : pg.canUpdate && details.updatable && isComparableColumn(column);
}


interface CurrentGrid {
  activeTableId?: string;
  currentSource?: GridDataSource;
  connection?: Pick<ConnectionConfig, 'id' | 'type' | 'readOnly'>;
  activePgDatabase?: string | null;
}

type PasteTab = Pick<TableTabState, 'id' | 'connId' | 'database' | 'tableName' | 'table' | 'payload' | 'staleSchema' | 'loading'>;

/** 一次只接受最后发起的粘贴。切走标签后即使回到同一个数据源，也不恢复旧请求。 */
export class PasteReadGate {
  private sequence = 0;

  cancel(): void {
    this.sequence++;
  }

  begin(target: PasteTab, source: GridDataSource) {
    const request = ++this.sequence;
    const revision = source.revision;
    const reject = (reason: string | null) => ({ ok: false as const, reason });
    return (current: CurrentGrid & { tab: PasteTab | null; saving?: boolean }) => {
      // 失效的读取（包括读取失败）不能覆盖后一次操作的提示。
      if (request !== this.sequence) return reject(null);
      const { tab, connection } = current;
      if (!tab || current.activeTableId !== target.id || tab.id !== target.id) return reject(null);
      if (tab.connId !== target.connId || tab.database !== target.database || tab.tableName !== target.tableName ||
          tab.table !== target.table || tab.loading || tab.staleSchema || !tab.payload ||
          current.currentSource !== source || source.reader.payload !== tab.payload || !gridColumnsMatchTable(tab.table, tab.payload)) {
        return reject('表格数据已变化，请重新选择粘贴位置');
      }
      if (!connection || connection.id !== tab.connId || connection.type !== (tab.table.postgres ? 'postgresql' : 'mysql')) {
        return reject('连接已变化，请重新打开表标签');
      }
      if (connection.readOnly) return reject('该连接为只读模式，不允许粘贴写入');
      if (tab.table.postgres && current.activePgDatabase !== tab.database) {
        return reject('请切回此表所在的 PostgreSQL 数据库后再粘贴');
      }
      if (!isEditable(tab.table)) return reject('该表无主键/唯一键，网格只读，不支持粘贴');
      if (current.saving) return reject('请先处理正在预演或提交的改动，再重新粘贴');
      if (source.revision !== revision) return reject('网格已有新改动，请重新选择粘贴位置');
      return { ok: true as const, table: tab.table };
    };
  }
}

/** 新增空白行共用的入口检查。菜单回调可能晚于标签、载荷或连接状态变化。 */
export function planBlankRowDraft(
  tab: Pick<TableTabState, 'id' | 'connId' | 'database' | 'table' | 'payload' | 'staleSchema'>,
  source: GridDataSource,
  current: CurrentGrid,
) {
  const reject = (reason: string) => ({ ok: false as const, reason });
  const { connection, activeTableId, currentSource, activePgDatabase } = current;
  if (tab.id !== activeTableId) return reject('表标签已切换，请在当前表中新增行');
  if (!connection || connection.id !== tab.connId || connection.type !== (tab.table.postgres ? 'postgresql' : 'mysql')) {
    return reject('连接已变化，请重新打开表标签');
  }
  if (connection.readOnly) return reject('该连接为只读模式，不能新增空白行');
  if (tab.table.postgres && activePgDatabase !== tab.database) {
    return reject('请重载该表，切换到它的 PostgreSQL 数据库后再新增行');
  }
  if (tab.staleSchema || !tab.payload || currentSource !== source || source.reader.payload !== tab.payload ||
      !gridColumnsMatchTable(tab.table, tab.payload)) {
    return reject('表结构或数据已变化，请刷新后再新增行');
  }
  // 定位键与 PostgreSQL INSERT 权限由核心计划统一检查。
  const plan = buildBlankRowPlan(tab.table);
  return plan.rejected ? reject(plan.rejected) : { ok: true as const, plan, successTone: 'ok' as const };
}
