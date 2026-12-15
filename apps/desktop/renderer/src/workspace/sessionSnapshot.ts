/**
 * F4 会话恢复 —— 标签页记忆（只存轻量元数据）。
 *
 * 为什么不存整份 tab 状态：
 *  - table tab 的 payload 可能几十万行（列式 ArrayBuffer），序列化进
 *    localStorage 既超配额又慢 —— 恢复时重拉数据才是正确语义；
 *  - table 元数据（TableMeta）可能过期，恢复时经 schemaGetTable 重新拿。
 *
 * 因此 query tab 只存连接、库和最新编辑器正文，
 * table tab 只存 {connId, database, tableName}。上限 20 个标签，
 * 超出时保留【前面的】（打开顺序即用户心智顺序，截尾可预期）。
 *
 * 损坏策略：restorePlan 对任何不合法的输入整体返回空数组 ——
 * 会话恢复是"锦上添花"，宁可少恢复也不让启动被脏数据搞崩。
 */

import type { MongoCollectionRef } from '@dbstudio/core-driver-mongodb/protocol';
import type { QueryDraft, WorkspaceTab } from './useWorkspaceTabs';
import type { PgWorkspaceTarget } from './postgresWorkspace';

export const SESSION_STORAGE_KEY = 'dbstudio.session.v1';
/** 最多记忆 20 个标签（localStorage 单键 5MB 配额下足够安全） */
export const SESSION_MAX_TABS = 20;
/** 延续单份草稿的 200 Ki 字符上限。超限时不保存残缺 SQL。 */
export const SESSION_MAX_SQL_CHARS = 200 * 1024;
/** 为 localStorage 常见的 5 MiB 配额和同源设置预留空间，包含 JSON 转义开销。 */
const SESSION_MAX_ENCODED_SQL_CHARS = 2 * 1024 * 1024;

export interface RestoredQueryTab {
  kind: 'query';
  /** null = 未绑定连接（恢复后由 App 按现有上下文兜底） */
  connId: string | null;
  database: string | null;
  initialSql: string;
  draftDirty?: true;
  sqlOmitted?: true;
  pg?: PgWorkspaceTarget;
}

export interface RestoredTableTab {
  kind: 'table';
  connId: string;
  database: string;
  tableName: string;
  pg?: PgWorkspaceTarget;
}

export interface RestoredRedisTab {
  kind: 'redis';
  version: 1;
  connId: string;
  db: number;
  target: string;
}

export interface RestoredMongoTab {
  kind: 'mongo';
  version: 1;
  connId: string;
  collection: MongoCollectionRef;
  target: string;
}

export type RestoredTab = RestoredQueryTab | RestoredTableTab | RestoredRedisTab | RestoredMongoTab;

export interface SessionSnapshot {
  version: 1;
  savedAt: number;
  tabs: RestoredTab[];
  /**
   * P2-18e：关闭前激活的是第几个标签（下标，不是 id）。
   *
   * 🔴 为什么存下标不存 id：恢复时 tab id 是**重新生成**的，旧 id 必然失效。
   *    在「恢复顺序 = 保存顺序」的前提下，下标才是稳定的那个量。
   *    以前这个字段干脆不存，于是重启后总是落在最后恢复的那个标签上
   *    （而不是用户关窗时正在看的那张表）。
   */
  activeIndex: number;
}

/**
 * 序列化当前标签页。
 *
 * @param activeId 用于算出 `activeIndex`（恢复时按它激活）。
 *                 存的是【下标】：tab id 每次启动都重新生成，存 id 没有意义。
 */
export function serializeSession(
  tabs: WorkspaceTab[],
  activeId: string | null,
  getQueryDraft?: (id: string) => QueryDraft | undefined,
): SessionSnapshot {
  const kept = tabs.filter(t => t.kind !== 'table' || !t.temporary).slice(0, SESSION_MAX_TABS);
  const at = activeId ? kept.findIndex((t) => t.id === activeId) : -1;
  const out: RestoredTab[] = [];
  let remaining = SESSION_MAX_ENCODED_SQL_CHARS;
  for (const t of kept) {
    if (t.kind === 'query') {
      const draft = getQueryDraft?.(t.id);
      const sql = draft?.sql ?? t.initialSql;
      const dirty = draft?.dirty ?? t.initialDraftDirty;
      const encodedLength = sql.length <= SESSION_MAX_SQL_CHARS ? JSON.stringify(sql).length : Infinity;
      const tab: RestoredQueryTab = {
        kind: 'query',
        connId: t.connId,
        database: t.database,
        initialSql: '',
        ...(t.pg ? { pg: t.pg } : {}),
      };
      if (encodedLength <= remaining) {
        tab.initialSql = sql;
        if (dirty) tab.draftDirty = true;
        remaining -= encodedLength;
      } else {
        tab.sqlOmitted = true;
      }
      out.push(tab);
    } else if (t.kind === 'redis') {
      out.push({ kind: 'redis', version: 1, connId: t.connId, db: t.db, target: t.target });
    } else if (t.kind === 'mongo') {
      out.push({ kind: 'mongo', version: 1, connId: t.connId, collection: t.collection, target: t.target });
    } else {
      // table tab：只记"去哪重开"，payload/table 一概不存（恢复时重拉）
      out.push({ kind: 'table', connId: t.connId, database: t.database, tableName: t.tableName, ...(t.pg ? { pg: t.pg } : {}) });
    }
  }
  // 激活项没进前 20（或 activeId 已失效）→ 落到第 0 个，恢复出的标签至少是可见的
  return { version: 1, savedAt: Date.now(), tabs: out, activeIndex: at > 0 ? at : 0 };
}

/** 旧格式沿用整体校验，版本化的 PostgreSQL 条目单独跳过。 */
function parseTab(raw: unknown): RestoredTab | null | 'skip' {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'redis') {
    if (r.version !== 1 || typeof r.connId !== 'string' || !r.connId || typeof r.target !== 'string' || !r.target ||
      typeof r.db !== 'number' || !Number.isSafeInteger(r.db) || r.db < 0) return 'skip';
    return { kind: 'redis', version: 1, connId: r.connId, db: r.db, target: r.target };
  }
  if (r.kind === 'mongo') {
    const ref = r.collection as Partial<MongoCollectionRef> | undefined;
    if (r.version !== 1 || typeof r.connId !== 'string' || !r.connId || typeof r.target !== 'string' || !r.target ||
      typeof ref?.database !== 'string' || !ref.database || typeof ref.collection !== 'string' || !ref.collection ||
      (ref.kind !== 'collection' && ref.kind !== 'view' && ref.kind !== 'other')) return 'skip';
    return { kind: 'mongo', version: 1, connId: r.connId, target: r.target,
      collection: { database: ref.database, collection: ref.collection, kind: ref.kind } };
  }
  const invalid = r.pg === undefined ? null : 'skip';
  let pg: PgWorkspaceTarget | undefined;
  if (r.pg !== undefined) {
    const scope = r.pg as Partial<PgWorkspaceTarget> | null;
    if (scope?.engine !== 'postgresql' || scope.version !== 1 || !scope.target ||
      typeof scope.target !== 'string' || (scope.schema !== null && typeof scope.schema !== 'string') ||
      typeof r.connId !== 'string' || !r.connId || typeof r.database !== 'string' || !r.database ||
      (r.kind === 'table' && !scope.schema)) return 'skip';
    pg = { engine: scope.engine, version: scope.version, schema: scope.schema, target: scope.target };
  }
  const target = pg ? { pg } : {};
  if (r.kind === 'query') {
    const connIdOk = typeof r.connId === 'string' || r.connId === null;
    const dbOk = typeof r.database === 'string' || r.database === null;
    if (!connIdOk || !dbOk || typeof r.initialSql !== 'string') return invalid;
    const omitted = r.sqlOmitted === true || r.initialSql.length > SESSION_MAX_SQL_CHARS;
    return {
      kind: 'query',
      connId: r.connId as string | null,
      database: r.database as string | null,
      initialSql: omitted ? '' : r.initialSql,
      ...(omitted ? { sqlOmitted: true } : r.draftDirty === true ? { draftDirty: true } : {}),
      ...target,
    };
  }
  if (r.kind === 'table') {
    // 三个定位字段必须是非空字符串，否则恢复不了
    if (
      typeof r.connId !== 'string' || !r.connId ||
      typeof r.database !== 'string' || !r.database ||
      typeof r.tableName !== 'string' || !r.tableName
    ) {
      return invalid;
    }
    return { kind: 'table', connId: r.connId, database: r.database, tableName: r.tableName, ...target };
  }
  return invalid;
}

/**
 * 从任意输入（通常是 JSON.parse 的结果）算恢复计划。
 * 任何一层损坏（非对象 / 版本不符 / tabs 不是数组 / 任何一条不合法）→ 空数组。
 *
 * @param isKnown 连接"还在不在"的判据（由调用方拿当前连接列表回答）。
 *   🔴 快照是**上次退出时**的，里面的 connId 可能已经被删了（或换过机器/userData）。
 *     恢复出一个指向不存在连接的标签，状态栏会显示「连接：未知」
 *     （`connStates` 里没有它），而执行按钮只判 `!connId` 所以照样可点 ——
 *     一点必然 NOT_CONNECTED。**比不恢复更糟**：用户看到的是"能点但必然失败"。
 *     所以恢复前先核一遍连接还在不在，不传判据 = 不过滤（兼容既有单测）。
 */
export function restorePlan(
  snapshot: unknown,
  isKnown: (connId: string, tab: RestoredTab) => boolean = () => true,
): RestoredTab[] {
  return planWithSource(snapshot, isKnown)?.tabs ?? [];
}

/**
 * 恢复计划 + 每一项在**原始** tabs 数组里的下标。
 *
 * 下标是给 P2-18e 的 activeIndex 用的：被筛掉（连接已删）的标签会让下标错位，
 * 必须按"原下标 → 新下标"换算，不能直接把存的 activeIndex 当新下标用。
 */
interface PlanResult {
  tabs: RestoredTab[];
  sourceIndexes: number[];
}

function planWithSource(
  snapshot: unknown,
  isKnown: (connId: string, tab: RestoredTab) => boolean = () => true,
): PlanResult | null {
  if (typeof snapshot !== 'object' || snapshot === null) return null;
  const s = snapshot as Record<string, unknown>;
  if (s.version !== 1) return null;
  if (!Array.isArray(s.tabs)) return null;
  const tabs: RestoredTab[] = [];
  const sourceIndexes: number[] = [];
  for (let i = 0; i < s.tabs.length; i++) {
    const tab = parseTab(s.tabs[i]);
    if (tab === 'skip') continue;
    if (!tab) return null; // 一条损坏即整体放弃：半份恢复计划比不恢复更让人困惑
    if (tab.connId !== null && !isKnown(tab.connId, tab)) continue;
    tabs.push(tab);
    sourceIndexes.push(i);
    if (tabs.length >= SESSION_MAX_TABS) break;
  }
  return { tabs, sourceIndexes };
}

/** 读取持久化的会话快照；没有/损坏返回 null */
export function loadSessionSnapshot(isKnown?: (connId: string, tab: RestoredTab) => boolean): SessionSnapshot | null {
  try {
    const raw = localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    const plan = planWithSource(parsed, isKnown);
    if (!plan || plan.tabs.length === 0) return null;
    const rec = parsed as Record<string, unknown>;
    const savedAt = typeof rec.savedAt === 'number' ? (rec.savedAt as number) : 0;
    /**
     * P2-18e：activeIndex 也要跟着"筛掉已删连接"换算。
     * 旧快照没有这个字段（那时压根没存）→ 落到 0，与改造前行为一致。
     */
    const rawIdx = typeof rec.activeIndex === 'number' && Number.isInteger(rec.activeIndex) ? rec.activeIndex : -1;
    const at = plan.sourceIndexes.indexOf(rawIdx);
    return { version: 1, savedAt, tabs: plan.tabs, activeIndex: at >= 0 ? at : 0 };
  } catch {
    return null;
  }
}

/** 持久化会话快照；写失败静默（配额满/隐私模式只影响下次启动） */
export function saveSessionSnapshot(snapshot: SessionSnapshot): void {
  try {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(snapshot));
  } catch {
    // 同上：静默降级
  }
}

/** 清除会话记忆（全部标签关干净时调用，避免下次启动恢复出"上次早已关闭"的标签） */
export function clearSessionSnapshot(): void {
  try {
    localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // 静默
  }
}
