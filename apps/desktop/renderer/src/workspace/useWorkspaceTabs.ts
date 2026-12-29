import type { QueryFocus } from './workspaceFocus';
/**
 * 多标签工作区状态（P0-4，PRD §三栏布局 + §9.1 快捷键）
 *
 * 模型：
 *  - table tab：connId/database/tableName + 已加载数据（payload/sorts/filter/truncated/queryMs）
 *               —— 切换保留全部状态（PRD：「关闭/切接保留状态」）
 *  - query tab：编辑器文档由 SqlEditorPanel 实例自持（DOM 隐藏保留），
 *               这里只存 id/title/connId/database
 *
 * 关闭语义（PRD §8.5）：table tab 有脏单元格 → 调用方必须先确认（App 层接
 * confirmDanger / window.confirm），本 hook 只提供数据，不做 UI。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ColumnarPayload } from '@dbstudio/core-ipc-codec';
import type { SortSpec } from '@dbstudio/core-grid-view';
import type { FilterModel } from '@dbstudio/core-filter';
import type { DatabaseMeta, TableMeta } from '@dbstudio/core-schema-cache';
import { projectGridTable } from '@dbstudio/core-mutation';
import type { MongoCollectionRef } from '@dbstudio/core-driver-mongodb/protocol';
import type { PgWorkspaceTarget } from './postgresWorkspace';
import type { TableLoadError } from './tableReload';
import { RequestGate } from './requestGate';
// P1-7：排序 / 固定的纯逻辑（单测在 workspace/tabOrder.test.ts）
import { applyPin, moveTabOrder } from './tabOrder';

export interface TableTabState {
  id: string;
  kind: 'table';
  title: string;
  /**
   * P1-7：固定标签。
   * 固定的标签始终排在左侧（applyPin 负责重排），且**不被「关闭其他 / 关闭右侧」
   * 波及** —— 这条是 tabContextMenuModel 的 isClosable 钩子接的线。
   */
  pinned?: boolean;
  connId: string;
  database: string;
  tableName: string;
  pg?: PgWorkspaceTarget;
  pgNodeKey?: string;
  /** 与当前 SELECT * 的列位置一一对应。 */
  table: TableMeta;
  /** 仅当网格投影不同于完整结构时保留原表。两者随载荷一起更新。 */
  catalogTable?: TableMeta;
  // ---- 数据状态（切换保留） ----
  payload: ColumnarPayload | null;
  released?: boolean;
  sorts: SortSpec[];
  filter: FilterModel | null;
  truncated: boolean;
  hasMore?: boolean;
  stableOrder?: boolean;
  snapshotQueryId?: string | null;
  /** 结构已经变化，旧结果只允许查看，成功重载后解除。 */
  staleSchema?: boolean;
  /** 过期期间最后获知的目录结构（null 表示已移除或无法确认）。只做版本比较，不能用来定位旧行。 */
  pendingSchema?: TableMeta | null;
  deferred?: boolean;
  temporary?: boolean;
  queryMs: number | null;
  loading: boolean;
  /**
   * T47：最近一次加载的**真实错误**（null = 没出错）。
   *
   * 为什么进 tab 状态而不是只 toast：空白区要能区分「零行」与「查挂了」。
   * 只靠 toast 的话，用户关掉提示后面对空白网格无从判断，切走再切回来
   * 更是完全看不到失败过。
   */
  loadError: TableLoadError | null;
  /** 脏单元格计数（关闭拦截用） */
  dirtyCount: number;
}

/** 刷新/翻页传入的是投影，首次打开或重新读取结构传入的是完整表。 */
export function projectTabTable(input: TableMeta, current?: Pick<TableTabState, 'table' | 'catalogTable'> | null) {
  if (current && (input === current.table || input === current.catalogTable)) {
    return { table: current.table, catalogTable: current.catalogTable };
  }
  const table = projectGridTable(input);
  return { table, catalogTable: table === input ? undefined : input };
}

export interface QueryTabState {
  id: string;
  kind: 'query';
  title: string;
  /** P1-7：固定标签（同 TableTabState.pinned） */
  pinned?: boolean;
  /** null = 未绑定连接（用户还没连过库时开的首个查询页） */
  connId: string | null;
  database: string | null;
  pg?: PgWorkspaceTarget;
  initialSql: string;
  initialDraftDirty?: boolean;
  fileDirty?: boolean;
  focusMode?: QueryFocus;
}

export interface RedisTabState {
  id: string;
  kind: 'redis';
  title: string;
  pinned?: boolean;
  connId: string;
  db: number;
  target: string;
  deferred: boolean;
  dirtyCount: number;
}

export interface MongoTabState {
  id: string;
  kind: 'mongo';
  title: string;
  pinned?: boolean;
  connId: string;
  database: string;
  collection: MongoCollectionRef;
  target: string;
  dirtyCount: number;
}

export type WorkspaceTab = TableTabState | QueryTabState | RedisTabState | MongoTabState;

export function isDocumentTab(tab: WorkspaceTab | null | undefined): tab is RedisTabState | MongoTabState {
  return tab?.kind === 'redis' || tab?.kind === 'mongo';
}

export interface QueryDraft {
  sql: string;
  dirty: boolean;
}

let tabSeq = 0;
function nextTabId(kind: WorkspaceTab['kind']): string {
  tabSeq += 1;
  return `${kind[0]}${tabSeq}`;
}

export interface WorkspaceTabsApi {
  tabs: WorkspaceTab[];
  activeId: string | null;
  active: WorkspaceTab | null;
  draftRevision: number;
  loadGate: RequestGate;
  syncSchema(connId: string, databases: DatabaseMeta[]): void;
  rejectGridSchema(id: string, payload: ColumnarPayload): void;
  recordQueryDraft(id: string, sql: string, dirty: boolean): void;
  getQueryDraft(id: string): QueryDraft | undefined;
  /**
   * 同库同名表已开 → 复用（聚焦），否则新开。
   * `opts.activate === false` = 只建不抢焦点（P2-18e 会话恢复用）。
   */
  openTable(
    connId: string,
    database: string,
    table: TableMeta,
    opts?: { activate?: boolean; temporary?: boolean; pg?: PgWorkspaceTarget; pgNodeKey?: string },
  ): { id: string; needsLoad: boolean };
  newQuery(connId: string | null, database: string | null, initialSql?: string, initialDraftDirty?: boolean, pg?: PgWorkspaceTarget): string;
  openRedis(connId: string, db: number, target: string, deferred?: boolean): string;
  openMongo(connId: string, collection: MongoCollectionRef, target: string, deferred?: boolean): string;
  setDocumentDirty(id: string, dirtyCount: number): void;
  closeTab(id: string): void;
  activate(id: string): void;
  /** 切换到左/右邻 tab（⌘Shift+[ / ]） */
  cycle(delta: -1 | 1): void;
  /** 跳到第 N 个（⌘1..9） */
  jumpTo(index: number): void;
  /** P1-7：拖拽排序（下标口径 = tabs 数组下标） */
  moveTab(from: number, to: number): void;
  /** P1-7：固定 / 取消固定（固定的标签排左侧，且不参与批量关闭） */
  togglePin(id: string): void;
  /** 更新某个 tab 的局部状态（table tab 数据刷新） */
  patchTable(id: string, patch: Partial<TableTabState>): void;
  /** query tab 改连接/库上下文 */
  patchQuery(id: string, patch: Partial<QueryTabState>): void;
  getTable(id: string): TableTabState | null;
}

export function useWorkspaceTabs(onLeaveTable?: (id: string) => void): WorkspaceTabsApi {
  const [tabs, renderTabs] = useState<WorkspaceTab[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draftRevision, setDraftRevision] = useState(0);
  const [loadGate] = useState(() => new RequestGate());
  const tabsRef = useRef(tabs);
  // 请求有可能在下一次 React 提交之前返回。同步维护最新清单，关闭或替换的标签立刻失效。
  const setTabs = useCallback((update: (latest: WorkspaceTab[]) => WorkspaceTab[]) => {
    const next = update(tabsRef.current);
    tabsRef.current = next;
    renderTabs(next);
  }, []);
  const queryDrafts = useRef(new Map<string, QueryDraft>());
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  // 编辑热路径只写引用。快照可在 pagehide 直接读取最后一次编辑，无需等 React 渲染。
  const recordQueryDraft = useCallback((id: string, sql: string, dirty: boolean) => {
    queryDrafts.current.set(id, { sql, dirty });
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => setDraftRevision((previous) => previous + 1), 400);
  }, []);
  const getQueryDraft = useCallback((id: string) => queryDrafts.current.get(id), []);
  useEffect(() => () => clearTimeout(draftTimer.current), []);

  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const activate = useCallback((id: string) => {
    if (!tabsRef.current.some((tab) => tab.id === id)) return;
    const old = activeIdRef.current;
    if (old && old !== id) onLeaveTable?.(old);
    setActiveId(id);
  }, [onLeaveTable]);

  // 旧结果、列投影、编辑历史必须保持配对。这里只锁定，成功读回新数据才能换键。
  const checkSchema = useCallback((tab: TableTabState, next: TableMeta | null) => {
    if (tab.pg || tab.table.postgres) {
      return next && tab.table !== next && JSON.stringify(tab.table.columns) !== JSON.stringify(next.columns)
        ? { ...tab, staleSchema: true } : tab;
    }
    if (tab.catalogTable && next === tab.table) return tab;
    const previous = tab.pendingSchema === undefined ? tab.catalogTable ?? tab.table : tab.pendingSchema;
    if (previous === next || (previous && next && previous.kind === next.kind &&
      JSON.stringify(previous.uniqueGroups) === JSON.stringify(next.uniqueGroups) &&
      JSON.stringify(previous.columns) === JSON.stringify(next.columns))) return tab;
    // 请求已发出时，即使新旧列名一致也不能用旧响应解除锁定。重复推送同一目录不打断重读。
    if (tab.loading) loadGate.begin(tab.id);
    return { ...tab, staleSchema: true, pendingSchema: next, loading: false };
  }, [loadGate]);

  const syncSchema = useCallback((connId: string, databases: DatabaseMeta[]) => {
    // 仅在完整目录到达时查找本连接已开的 MySQL 表。其它库不遍历列，例程同名不参与。
    const current = tabsRef.current;
    const next = current.map(tab => {
      if (tab.kind !== 'table' || tab.connId !== connId || tab.pg || tab.table.postgres || tab.deferred) return tab;
      // 首次激活的空壳标签尚未取到单表定义，不能把握手期间的目录推送误当作旧数据失效。
      if (!tab.payload && !tab.table.columns.length && tab.pendingSchema === undefined) return tab;
      const db = databases.find(db => db.name === tab.database);
      const table = db?.tables.find(t => t.name === tab.tableName && (t.kind === 'table' || t.kind === 'view'));
      return checkSchema(tab, table ?? null);
    });
    if (next.some((tab, i) => tab !== current[i])) setTabs(() => next);
  }, [checkSchema, setTabs]);

  /**
   * 打开表 tab。
   *
   * `needsLoad` 同时考虑已有载荷与元数据变化。
   */
  const openTable = useCallback(
    (
      connId: string,
      database: string,
      table: TableMeta,
      /**
       * P2-18e：`activate: false` = 只建标签不抢焦点。
       * 会话恢复要一次建 N 张表，而每张表的加载是异步的 —— 谁最后加载完谁抢走焦点，
       * 于是"关闭前看的第 2 张表"重启后变成"第 3 张"。恢复期一律不抢，
       * 全部建完后由 App 统一激活目标标签。
       */
      opts?: { activate?: boolean; temporary?: boolean; pg?: PgWorkspaceTarget; pgNodeKey?: string },
    ): { id: string; needsLoad: boolean } => {
      // 复用：同连接同库同表 → 聚焦既有 tab（Navicat 习惯）
      const existing = tabsRef.current.find(
        (t): t is TableTabState =>
          t.kind === 'table' && t.connId === connId && t.database === database && t.tableName === table.name &&
          t.pg?.schema === opts?.pg?.schema && t.pg?.target === opts?.pg?.target,
      );
      const shouldActivate = opts?.activate !== false;
      if (existing) {
        const checked = checkSchema(existing, table);
        if (checked !== existing || existing.deferred || (!opts?.temporary && existing.temporary) || (opts?.pgNodeKey && existing.pgNodeKey !== opts.pgNodeKey)) {
          // 显式开表已负责读取，激活恢复标签的 effect 不应再请求一次。
          setTabs(ts => ts.map(t => t.id === existing.id && t.kind === 'table'
            ? { ...checked, deferred: false, temporary: !!opts?.temporary && t.temporary, pgNodeKey: opts?.pgNodeKey ?? t.pgNodeKey }
            : t));
        }
        if (shouldActivate) activate(existing.id);
        return { id: existing.id, needsLoad: existing.payload === null || !!checked.staleSchema };
      }
      const id = nextTabId('table');
      const tab: TableTabState = {
        id,
        kind: 'table',
        title: opts?.pg?.schema ? `${opts.pg.schema}.${table.name}` : table.name,
        temporary: !!opts?.temporary,
        connId,
        database,
        tableName: table.name,
        pg: opts?.pg,
        pgNodeKey: opts?.pgNodeKey,
        ...projectTabTable(table),
        payload: null,
        sorts: [],
        filter: null,
        truncated: false,
        queryMs: null,
        loading: false,
        loadError: null,
        dirtyCount: 0,
      };
      setTabs(ts => {
        // 仅替换未编辑、未固定的临时预览；编辑和手动固定都立即转为常驻。
        const i = tab.temporary ? ts.findIndex(t => t.kind === 'table' && t.temporary && !t.pinned && !t.dirtyCount) : -1;
        return i < 0 ? [...ts, tab] : ts.map((t, index) => index === i ? tab : t);
      });
      if (shouldActivate) activate(id);
      return { id, needsLoad: true };
    },
    [activate, checkSchema, setTabs],
  );

  const newQuery = useCallback(
    (
      connId: string | null,
      database: string | null,
      initialSql = 'SELECT * FROM ',
      initialDraftDirty?: boolean,
      pg?: PgWorkspaceTarget,
    ): string => {
      const id = nextTabId('query');
      const tab: QueryTabState = {
        id, kind: 'query', title: `查询 ${tabSeq}`, connId, database, initialSql,
        initialDraftDirty, fileDirty: initialDraftDirty, pg,
      };
      setTabs((ts) => [...ts, tab]);
      activate(id);
      return id;
    },
    [activate, setTabs],
  );

  const openRedis = useCallback((connId: string, db: number, target: string, deferred = false): string => {
    const current = tabsRef.current.find((tab): tab is RedisTabState =>
      tab.kind === 'redis' && tab.connId === connId && tab.db === db && tab.target === target);
    const id = current?.id ?? nextTabId('redis');
    if (!current) setTabs((tabs) => [...tabs, { id, kind: 'redis', title: `DB ${db}`, connId, db, target, deferred, dirtyCount: 0 }]);
    else if (current.deferred && !deferred) setTabs((tabs) => tabs.map((tab) => tab === current ? { ...current, deferred: false } : tab));
    if (!deferred) activate(id);
    return id;
  }, [activate, setTabs]);

  const openMongo = useCallback((connId: string, collection: MongoCollectionRef, target: string, deferred = false): string => {
    const current = tabsRef.current.find((tab) => tab.kind === 'mongo' && tab.connId === connId && tab.target === target &&
      tab.database === collection.database && tab.collection.collection === collection.collection && tab.collection.kind === collection.kind);
    const id = current?.id ?? nextTabId('mongo');
    if (!current) setTabs((tabs) => [...tabs, { id, kind: 'mongo', title: collection.collection,
      connId, database: collection.database, collection, target, dirtyCount: 0 }]);
    if (!deferred) activate(id);
    return id;
  }, [activate, setTabs]);

  const setDocumentDirty = useCallback((id: string, dirtyCount: number) => {
    setTabs((tabs) => tabs.map((tab) => isDocumentTab(tab) && tab.id === id && tab.dirtyCount !== dirtyCount
      ? { ...tab, dirtyCount } : tab));
  }, [setTabs]);

  const closeTab = useCallback((id: string) => {
    queryDrafts.current.delete(id);
    loadGate.clear(id);
    setTabs((ts) => {
      const idx = ts.findIndex((t) => t.id === id);
      if (idx < 0) return ts;
      const next = ts.filter((t) => t.id !== id);
      // 关掉的是激活 tab → 激活邻位（优先右，没有则左）
      setActiveId((cur) => {
        if (cur !== id) return cur;
        return next[Math.min(idx, next.length - 1)]?.id ?? null;
      });
      return next;
    });
  }, [loadGate, setTabs]);

  const cycle = useCallback((delta: -1 | 1) => {
    const cur = tabsRef.current;
    if (cur.length === 0) return;
    const idx = cur.findIndex((t) => t.id === activeId);
    const next = cur[(idx + delta + cur.length) % cur.length];
    if (next) activate(next.id);
  }, [activeId, activate]);

  const jumpTo = useCallback((index: number) => {
    const t = tabsRef.current[index];
    if (t) activate(t.id);
  }, [activate]);

  /**
   * P1-7：拖拽排序。
   * 排序只改顺序、**不碰 activeId** —— 用户拖的是位置，不是选中的那张表。
   */
  const moveTab = useCallback((from: number, to: number) => {
    setTabs((ts) => {
      const next = moveTabOrder(ts, from, to);
      return next === ts ? ts : (next as WorkspaceTab[]);
    });
  }, [setTabs]);

  /** P1-7：固定 / 取消固定（固定时排序与左侧固定块一致，见 tabOrder.applyPin） */
  const togglePin = useCallback((id: string) => {
    setTabs((ts) => {
      const cur = ts.find((t) => t.id === id);
      if (!cur) return ts;
      return applyPin(ts.map(t => t.kind === 'table' && t.id === id && t.temporary
        ? { ...t, temporary: false } : t), id, !cur.pinned);
    });
  }, [setTabs]);

  const patchTable = useCallback((id: string, patch: Partial<TableTabState>) => {
    setTabs(ts => {
      const pin = !!patch.dirtyCount && ts.some(t => t.id === id && t.kind === 'table' && t.temporary);
      const next = ts.map(t => t.id === id && t.kind === 'table'
        ? { ...t, ...patch, temporary: pin ? false : t.temporary } : t);
      return pin ? applyPin(next, id, true) : next;
    });
  }, [setTabs]);

  const patchQuery = useCallback((id: string, patch: Partial<QueryTabState>) => {
    setTabs((ts) => ts.map((t) => (t.id === id && t.kind === 'query' ? { ...t, ...patch } : t)));
  }, [setTabs]);

  const getTable = useCallback(
    (id: string): TableTabState | null => {
      const t = tabsRef.current.find((x) => x.id === id);
      return t && t.kind === 'table' ? t : null;
    },
    [],
  );

  // 事务内的复核只返回失败原因，不能用旧回执锁住某次成功重读后的新载荷。
  const rejectGridSchema = useCallback((id: string, payload: ColumnarPayload) => {
    const tab = getTable(id);
    if (!tab || tab.payload !== payload || tab.pg || tab.table.postgres) return;
    loadGate.begin(id);
    patchTable(id, { staleSchema: true, pendingSchema: null, loading: false });
  }, [getTable, loadGate, patchTable]);

  const active = useMemo(() => tabs.find((t) => t.id === activeId) ?? null, [tabs, activeId]);

  return {
    tabs,
    activeId,
    active,
    draftRevision,
    loadGate,
    syncSchema,
    rejectGridSchema,
    recordQueryDraft,
    getQueryDraft,
    openTable,
    newQuery,
    openRedis,
    openMongo,
    setDocumentDirty,
    closeTab,
    activate,
    cycle,
    jumpTo,
    moveTab,
    togglePin,
    patchTable,
    patchQuery,
    getTable,
  };
}
