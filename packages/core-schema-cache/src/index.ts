/**
 * Schema 缓存 —— 服务「树首屏 ≤500ms」（PRD §6.1.5 / R11）
 *
 * 依据：docs/engineering/TECH-REVIEW-v1.0.md §4.5
 *  - 连接成功后异步拉取：库 → 表/视图/存储过程 → 字段
 *  - 落盘快照 userData/schema-cache/<connId>.json，带版本号与 TTL（7 天）
 *  - 下次打开【先渲染快照，再后台刷新】
 *  - 过期则标记「元数据可能过期」并提供刷新入口
 *  - 额外：columnName → tableName[] 倒排索引（Q2 按字段名搜表，成本 ~0.5d）
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pgLocateColumns, type PgColumnDetails, type PgTableDetails } from './postgresql';

export * from './postgresql';

export const SCHEMA_CACHE_VERSION = 2;
export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 天

/**
 * 树/元数据里的对象类别。
 *
 * trigger/event 是 C1 加入的：跟随 procedure/function 的既有表示方式 ——
 * 挂在 DatabaseMeta.tables 里用 kind 区分，而不是另立列表。
 * 这样树的分类渲染（core-tree-view 的 OBJECT_KIND_ORDER）、快照、缓存查询
 * 全部天然复用同一套结构，旧快照（没有这两类）读入也不受影响。
 */
export type ObjectKind = 'table' | 'view' | 'procedure' | 'function' | 'trigger' | 'event';

export interface ColumnMeta {
  name: string;
  /** 完整类型串，如 varchar(64)、decimal(12,2) */
  dataType: string;
  nullable: boolean;
  defaultValue: string | null;
  comment: string | null;
  /** 是否主键列 */
  isPrimaryKey: boolean;
  /** 是否唯一键列 */
  isUnique: boolean;
  /** 是否自增 */
  autoIncrement: boolean;
  /** MySQL 未建模的生成列或默认表达式。只传类别，不用额外的服务器表达式生成 DDL。 */
  mysqlExpression?: 'virtual' | 'stored' | 'default';
  /** MySQL EXTRA 中明确声明的隐藏列，保留可见性时不复用原始 EXTRA。 */
  mysqlInvisible?: true;
  /** 字符集（可空） */
  charset: string | null;
  /** 排序规则（可空） */
  collation: string | null;
  postgres?: PgColumnDetails;
}

export interface TableMeta {
  name: string;
  kind: ObjectKind;
  comment: string | null;
  /** 估算行数（Information Schema 的 TABLE_ROWS，仅 InnoDB 近似值） */
  estimatedRows: number | null;
  engine: string | null;
  collation: string | null;
  columns: ColumnMeta[];
  /** MySQL 唯一索引按组保留列顺序。旧快照可能只有列级 isUnique 标记。 */
  uniqueGroups?: string[][];
  postgres?: PgTableDetails;
  /**
   * 触发器专有（kind === 'trigger'）：作用的目标表。
   * 来自 information_schema.TRIGGERS.EVENT_OBJECT_TABLE。
   * 可选字段 —— 旧快照文件没有这些键，读入不能崩（快照兼容红线）。
   */
  triggerTable?: string | null;
  /** 触发器专有：ACTION_TIMING（BEFORE / AFTER） */
  triggerTiming?: string | null;
  /** 触发器专有：EVENT_MANIPULATION（INSERT / UPDATE / DELETE） */
  triggerEvent?: string | null;
}

export interface DatabaseMeta {
  name: string;
  charset: string | null;
  collation: string | null;
  tables: TableMeta[];
}

export interface SchemaSnapshot {
  version: number;
  connectionId: string;
  /** 快照生成时间（epoch ms） */
  capturedAt: number;
  databases: DatabaseMeta[];
  /** 字段名 → 表名列表（Q2 倒排索引），小写键 */
  columnIndex: Record<string, string[]>;
}

/** 缓存状态：决定 UI 是否提示「可能过期」 */
export interface CacheState {
  snapshot: SchemaSnapshot | null;
  /** 是否过期（超过 TTL） */
  stale: boolean;
  /** 快照年龄（ms），无快照时为 null */
  ageMs: number | null;
  /** 版本是否兼容（不兼容则不可用，需整份重建） */
  compatible: boolean;
}

/** v1 将函数索引的 SQL NULL 写成字符串 "null"，只有存在歧义的旧快照需要回源。 */
function compatibleSnapshot(snapshot: SchemaSnapshot): boolean {
  if (snapshot?.version !== SCHEMA_CACHE_VERSION && snapshot?.version !== 1) return false;
  if (!Array.isArray(snapshot.databases)) return false;
  for (const db of snapshot.databases) {
    if (!Array.isArray(db?.tables)) return false;
    for (const table of db.tables) {
      if (!Array.isArray(table?.columns)) return false;
      if (table.uniqueGroups === undefined) continue;
      if (!Array.isArray(table.uniqueGroups)) return false;
      for (const group of table.uniqueGroups) {
        if (!Array.isArray(group) || group.some(name => typeof name !== 'string')) return false;
        if (snapshot.version === 1 && group.includes('null')) return false;
      }
    }
  }
  return true;
}

export class SchemaCache {
  private readonly dir: string;

  constructor(userDataDir: string) {
    this.dir = join(userDataDir, 'schema-cache');
    mkdirSync(this.dir, { recursive: true });
  }

  private pathFor(connectionId: string): string {
    // 连接 ID 可能含路径分隔符，做一次安全化，防止越权写入
    const safe = connectionId.replace(/[^a-zA-Z0-9._-]/g, '_');
    return join(this.dir, `${safe}.json`);
  }

  // ---------- 写 ----------

  save(connectionId: string, databases: DatabaseMeta[], capturedAt = Date.now()): SchemaSnapshot {
    const snapshot: SchemaSnapshot = {
      version: SCHEMA_CACHE_VERSION,
      connectionId,
      capturedAt,
      databases,
      columnIndex: buildColumnIndex(databases),
    };
    writeFileSync(
      this.pathFor(connectionId),
      JSON.stringify(snapshot),
      'utf8',
    );
    return snapshot;
  }

  // ---------- 读 ----------

  load(connectionId: string, ttlMs = DEFAULT_TTL_MS): CacheState {
    const p = this.pathFor(connectionId);
    if (!existsSync(p)) {
      return { snapshot: null, stale: true, ageMs: null, compatible: false };
    }

    let raw: SchemaSnapshot;
    try {
      raw = JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      // 快照损坏：当作没有快照，但不要把异常抛给调用方
      return { snapshot: null, stale: true, ageMs: null, compatible: false };
    }

    if (!compatibleSnapshot(raw)) return { snapshot: null, stale: true, ageMs: null, compatible: false };
    const ageMs = Date.now() - raw.capturedAt;
    const stale = ageMs > ttlMs;

    return {
      snapshot: raw,
      stale,
      ageMs,
      compatible: true,
    };
  }

  /** 快速判断：有没有可立即渲染的快照（树首屏用） */
  hasUsable(connectionId: string, ttlMs = DEFAULT_TTL_MS): boolean {
    const s = this.load(connectionId, ttlMs);
    return s.snapshot !== null;
  }

  remove(connectionId: string): void {
    const p = this.pathFor(connectionId);
    if (existsSync(p)) rmSync(p, { force: true });
  }

  clear(): void {
    // 只删本目录的 .json，不做递归删除
    for (const f of readdirSync(this.dir)) {
      if (f.endsWith('.json')) rmSync(join(this.dir, f), { force: true });
    }
  }

  // ---------- 查询（纯内存，基于已加载快照） ----------

  /** 列出所有库名 */
  listDatabases(snap: SchemaSnapshot): string[] {
    return snap.databases.map((d) => d.name);
  }

  /** 列出某库下的表/视图 */
  listTables(snap: SchemaSnapshot, database: string, kind?: ObjectKind): TableMeta[] {
    const db = snap.databases.find((d) => d.name === database);
    if (!db) return [];
    return kind ? db.tables.filter((t) => t.kind === kind) : db.tables;
  }

  /** 取某张表的元数据 */
  getTable(snap: SchemaSnapshot, database: string, table: string): TableMeta | null {
    const db = snap.databases.find((d) => d.name === database);
    if (!db) return null;
    return db.tables.find((t) => t.name === table) ?? null;
  }

  /** Q2：按字段名反查包含该字段的表（返回 "db.table" 形式） */
  findTablesByColumn(snap: SchemaSnapshot, columnName: string): string[] {
    return snap.columnIndex[columnName.toLowerCase()] ?? [];
  }

  // ---------- 行定位策略（B5 / R4） ----------

  /** 判断表的行定位策略 —— 决定网格能否编辑 */
  locateStrategy(table: TableMeta): 'pk' | 'unique' | 'none' {
    if (table.postgres) return pgLocateColumns(table).length > 0 ? table.postgres.key?.kind ?? 'none' : 'none';
    const cols = this.locateColumns(table);
    if (!cols.length) return 'none';
    return cols[0].isPrimaryKey ? 'pk' : 'unique';
  }

  /** 网格是否可编辑（无唯一键则只读，这是红线） */
  isEditable(table: TableMeta): boolean {
    return this.locateStrategy(table) !== 'none';
  }

  /** 取用于 WHERE 定位的列 */
  locateColumns(table: TableMeta): ColumnMeta[] {
    if (table.postgres) return pgLocateColumns(table);
    const pk = table.columns.filter((c) => c.isPrimaryKey);
    if (pk.length > 0) return pk;
    if (table.uniqueGroups === undefined) return table.columns.filter(c => c.isUnique);
    for (const group of table.uniqueGroups) {
      const columns = group.map(name => table.columns.find(c => c.name === name));
      if (columns.length && columns.every((c): c is ColumnMeta => !!c)) return columns;
    }
    return [];
  }
}

// ---------- 纯函数 ----------

/** 构建 字段名 → ["db.table", ...] 倒排索引（Q2） */
export function buildColumnIndex(databases: DatabaseMeta[]): Record<string, string[]> {
  const idx: Record<string, string[]> = {};
  for (const db of databases) {
    for (const t of db.tables) {
      for (const c of t.columns) {
        const key = c.name.toLowerCase();
        (idx[key] ??= []).push(`${db.name}.${t.name}`);
      }
    }
  }
  // 去重（同一库表内重复列名理论上不会出现，但防御性处理）
  for (const k of Object.keys(idx)) {
    idx[k] = [...new Set(idx[k])];
  }
  return idx;
}
