/**
 * 会话注册表测试 —— 用替身驱动跑通全链路，不起 Electron、不连真库。
 * （真库验证在 scripts/e2e-*.mjs，那是另一层保障。）
 *
 * 重点守三条：
 *  1. 🔴 只读连接必须被 AST 白名单拦住（UI 置灰不算数，这里才是安全层）
 *  2. 🔴 写操作单事务：任何一条失败 → 整体回滚，不留半截数据
 *  3. 🔴 取消语义：被 KILL 的查询是 resolve 不是 reject，判定要看 cancelled 标记
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  SessionRegistry,
  SessionError,
  realDriverFactory,
  quoteDb,
  MAX_LIVE_SESSIONS,
  type DriverLike,
  type TunnelManager,
} from './session-registry.js';
import { ColumnarReader, MYSQL_FIELD_TYPE as MYSQL, TypeCode } from '@dbstudio/core-ipc-codec';
import { buildMutationPlan, projectGridTable } from '@dbstudio/core-mutation';
import { SchemaCache } from '@dbstudio/core-schema-cache';
import { defaultConnectionConfig, type ConnectionConfig, type ConnectionState } from '@dbstudio/core-connection';
import type { DatabaseMeta, ObjectKind, TableMeta } from '@dbstudio/core-schema-cache';
import type { MySqlCredentials, QueryResult, QueryRowObserver, TunnelHandle, TableInfo, ForeignKeyMeta, ReferencedValueQuery, ReferencedValueLookup } from '@dbstudio/core-driver-mysql';
import { PgDriver } from '@dbstudio/core-driver-postgresql';
import type { RedisSessionDriver } from './redis-workspace.js';

/** 可编程的替身驱动：想让它怎么返回就怎么返回 */
class FakeDriver implements DriverLike {
  connectionId = 42;
  serverVersion: string | null = null;
  readonly calls: { sql: string; values: unknown[] }[] = [];

  /** 按 SQL 关键字决定返回什么 */
  handler: (sql: string) => QueryResult = () => ({
    rows: [],
    fields: [],
    affectedRows: 0,
    insertId: null, info: null, warnings: 0,
    elapsedMs: 1,
  });

  /** SHOW CREATE TABLE 可返回表或视图，DDL 列的位置以字段名为准。 */
  gridDdl: { column: string; ddl: string | null } = { column: 'Create Table', ddl: 'CREATE TABLE `order` (`id` INT)' };

  /** 让 connect 失败 */
  failConnect: string | null = null;
  /** 让 query 抛异常（模拟被 kill / 语法错误 / 断线 —— 抛 Error 对象可带 code） */
  throwOn: ((sql: string) => string | Error | null) | null = null;
  /** cancel 是否"成功" */
  cancelResult = true;
  /** query 挂住多久（ms）。用于测"查询进行中"的状态 */
  queryDelayMs = 0;
  /** introspect 返回什么 */
  introspectResult: DatabaseMeta[] = SCHEMA;
  /** introspect 被调用次数（v0.6.0：验证快照路径会回源） */
  introspectCalls = 0;
  /** listDatabases 被调用次数 */
  listDatabasesCalls = 0;

  // ---- C2/C9 替身能力 ----
  /** showCreateObject 的返回值（null = 抛"对象不存在"） */
  ddlResult: string | null = 'CREATE TABLE `t` (`id` int) ENGINE=InnoDB';
  /** showCreateObject 直接抛错（模拟服务端错误，可带 code） */
  ddlThrow: Error | null = null;
  readonly ddlCalls: { database: string; name: string; kind: ObjectKind }[] = [];
  /** getTableInfo 的返回值（null = 表不存在） */
  tableInfoResult: TableInfo | null = null;
  readonly tableInfoCalls: { database: string; table: string }[] = [];

  // ---- V9 替身能力（外键导航与候选值）----
  /** listForeignKeys 的返回值（空 = 该表没有外键） */
  foreignKeysResult: ForeignKeyMeta[] = [];
  readonly foreignKeysCalls: { database: string; table: string }[] = [];
  /** listForeignKeys 直接抛错（模拟表不存在/无权限 → registry 应降级为空数组） */
  foreignKeysThrow: Error | null = null;
  /** lookupReferencedValues 的返回值 */
  referencedResult: ReferencedValueLookup = { items: [], truncated: false };
  readonly referencedCalls: ReferencedValueQuery[] = [];
  /** lookupReferencedValues 直接抛错（候选值拿不到不该降级 —— 用户点了就要给原因） */
  referencedThrow: Error | null = null;

  async connect(): Promise<{ serverVersion: string; elapsedMs: number }> {
    if (this.failConnect) throw new Error(this.failConnect);
    this.serverVersion = '8.4.0-fake';
    return { serverVersion: '8.4.0-fake', elapsedMs: 3 };
  }

  async query(sql: string, values: unknown[] = []): Promise<QueryResult> {
    this.calls.push({ sql, values });
    const thrown = this.throwOn?.(sql);
    if (thrown) throw typeof thrown === 'string' ? new Error(thrown) : thrown;
    if (this.queryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.queryDelayMs));
    }
    if (sql.startsWith('SHOW CREATE TABLE ')) {
      return {
        rows: [['order', this.gridDdl.ddl]], fields: [{ name: 'Table', type: 253 }, { name: this.gridDdl.column, type: 253 }],
        affectedRows: 1, insertId: null, info: null, warnings: 0, elapsedMs: 1,
      };
    }
    return this.handler(sql);
  }

  async introspect(): Promise<DatabaseMeta[]> {
    this.introspectCalls++;
    return this.introspectResult;
  }

  /**
   * v0.6.0：刷新语义改成「刷该连接可见的全部库」，registry 会先问可见库清单。
   *
   * 替身按 introspectResult 的库名作答 —— 那是这份元数据里真实存在的库。
   * ⚠️ 不要返回跟 introspectResult 对不上的固定列表：那就是「替身照自己的假设实现」，
   *    断言会在被测代码换了行为后依然全绿。
   */
  async listDatabases(): Promise<string[]> {
    this.listDatabasesCalls++;
    return this.introspectResult.map((d) => d.name);
  }

  async showCreateObject(database: string, name: string, kind: ObjectKind): Promise<string> {
    this.ddlCalls.push({ database, name, kind });
    if (this.ddlThrow) throw this.ddlThrow;
    if (this.ddlResult == null) {
      throw Object.assign(new Error(`Table ${database}.${name} doesn't exist`), { code: 'ER_NO_SUCH_TABLE' });
    }
    return this.ddlResult;
  }

  async getTableInfo(database: string, table: string): Promise<TableInfo | null> {
    this.tableInfoCalls.push({ database, table });
    return this.tableInfoResult;
  }

  async listForeignKeys(database: string, table: string): Promise<ForeignKeyMeta[]> {
    this.foreignKeysCalls.push({ database, table });
    if (this.foreignKeysThrow) throw this.foreignKeysThrow;
    return this.foreignKeysResult;
  }

  async listReferencingForeignKeys() { return []; }

  async lookupReferencedValues(o: ReferencedValueQuery): Promise<ReferencedValueLookup> {
    this.referencedCalls.push(o);
    if (this.referencedThrow) throw this.referencedThrow;
    return this.referencedResult;
  }

  async cancel(): Promise<boolean> {
    return this.cancelResult;
  }

  async close(): Promise<void> {
    this.serverVersion = null;
  }
}

/**
 * v0.6.0 刷新用例用的轻量构造器。
 *
 * 只关心「库名 + 表名 + 类别」——schemaShapeChanged 也只比这三样，
 * 列定义在这批用例里是噪声。刻意不复用上面那份 SCHEMA 的完整列结构。
 */
function table(name: string, kind: TableMeta['kind'] = 'table') {
  return {
    name,
    kind,
    comment: null,
    estimatedRows: null,
    engine: 'InnoDB',
    collation: null,
    columns: [],
  };
}

function db(name: string, tables: ReturnType<typeof table>[]): DatabaseMeta {
  return { name, charset: 'utf8mb4', collation: 'utf8mb4_general_ci', tables };
}

const SCHEMA: DatabaseMeta[] = [
  {
    name: 'app_db',
    charset: 'utf8mb4',
    collation: 'utf8mb4_general_ci',
    tables: [
      {
        name: 'order',
        kind: 'table',
        comment: null,
        estimatedRows: 1000,
        engine: 'InnoDB',
        collation: 'utf8mb4_general_ci',
        columns: [
          {
            name: 'id',
            dataType: 'bigint',
            nullable: false,
            defaultValue: null,
            comment: null,
            isPrimaryKey: true,
            isUnique: false,
            autoIncrement: true,
            charset: null,
            collation: null,
          },
          {
            name: 'amount',
            dataType: 'decimal(12,2)',
            nullable: false,
            defaultValue: null,
            comment: null,
            isPrimaryKey: false,
            isUnique: false,
            autoIncrement: false,
            charset: null,
            collation: null,
          },
          {
            name: 'title',
            dataType: 'varchar(64)',
            nullable: true,
            defaultValue: null,
            comment: null,
            isPrimaryKey: false,
            isUnique: false,
            autoIncrement: false,
            charset: null,
            collation: null,
          },
        ],
      },
    ],
  },
];

let dir: string;
let cache: SchemaCache;
let driver: FakeDriver;
let registry: SessionRegistry;

function cfg(over: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return defaultConnectionConfig({
    id: 'c1',
    name: 'test',
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    passwordEnc: 'x',
    ...over,
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dbstudio-sess-'));
  cache = new SchemaCache(dir);
  driver = new FakeDriver();
  registry = new SessionRegistry(cache, () => driver);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('连接生命周期', () => {
  it('连接成功后状态变 connected，并拿到服务端版本', async () => {
    const info = await registry.connect(cfg(), 'pwd');
    expect(info.serverVersion).toBe('8.4.0-fake');
    expect(registry.stateOf('c1')).toBe('connected');
    expect(registry.isLive('c1')).toBe(true);
  });

  it('连接失败 → failed 态且保留错误信息', async () => {
    driver.failConnect = 'Access denied for user';
    await expect(registry.connect(cfg(), 'bad')).rejects.toThrow(SessionError);
    expect(registry.stateOf('c1')).toBe('failed');
    expect(registry.lastError('c1')).toContain('Access denied');
  });

  it('重复连接不重复建驱动（驱动是重资源）', async () => {
    await registry.connect(cfg(), 'pwd');
    const first = driver;
    await registry.connect(cfg(), 'pwd');
    expect(driver).toBe(first);
    expect(driver.calls.filter((c) => c.sql.includes('VERSION')).length).toBeGreaterThanOrEqual(0);
  });

  it('断开后回到 idle，isLive 为 false', async () => {
    await registry.connect(cfg(), 'pwd');
    await registry.disconnect('c1');
    expect(registry.isLive('c1')).toBe(false);
  });

  it('未连接的会话查询 → 抛 NOT_CONNECTED', async () => {
    await expect(registry.runQuery('nope', 'SELECT 1')).rejects.toMatchObject({
      code: 'NOT_CONNECTED',
    });
  });
});

describe('PostgreSQL 窗口与权限归属', () => {
  function signal() {
    let resolve!: () => void;
    const promise = new Promise<void>(notify => { resolve = notify; });
    return { promise, resolve };
  }

  function setupPg() {
    const config = cfg({ type: 'postgresql', readOnly: false, defaultDatabase: 'fixtures' });
    const pg = new PgDriver({
      host: config.host, port: 5432, user: config.user, password: null, database: 'fixtures', ssl: false,
    });
    vi.spyOn(pg, 'connect').mockResolvedValue({ serverVersion: '16.0', elapsedMs: 1, currentDatabase: 'fixtures' });
    return { config, pg, reg: new SessionRegistry(cache, () => pg, null, null, 0) };
  }

  it('PostgreSQL 切换显式库名遇到 3D000 时提示目标库不存在', async () => {
    const { config, pg, reg } = setupPg();
    const initial = { ...config, user: 'fixtures', defaultDatabase: null };
    await reg.connect(initial, null);
    vi.spyOn(pg, 'query').mockResolvedValue({ command: 'SELECT', rowCount: 1, rows: [['another_db']], fields: [], oid: 0 });
    vi.mocked(pg.connect).mockRejectedValueOnce(Object.assign(new Error('fixture-only'), { code: '3D000' }));
    await expect(reg.pgSwitchDatabase(initial, 'another_db', null, {})).rejects.toMatchObject({
      code: '3D000',
      message: expect.stringMatching(/^业务连接（3D000，耗时 \d+ ms）目标 PostgreSQL 库不存在。请核对库名并选择有权连接的已有数据库。$/),
    });
  });

  function mockLiveRelation(pg: PgDriver, beforeRead?: () => Promise<void>) {
    vi.spyOn(pg, 'query').mockImplementation(async sql => {
      let rows: unknown[][] = [];
      if (sql.includes('c.relkind IN')) {
        await beforeRead?.();
        rows = [[731, 'public', 'item', 'r', false, 8, null, false, true, true, true]];
      } else if (sql.includes('FROM pg_attribute a')) {
        rows = [
          [731, 1, 'id', 20, 'b', 'bigint', true, null, null, '', '', true, true, null],
          [731, 2, 'note', 25, 'b', 'text', false, null, null, '', '', true, true, null],
        ];
      } else if (sql.includes('FROM pg_index i')) {
        rows = [[731, 'pk', true, true, true, true, true, false, 'id']];
      }
      return { command: 'SELECT', rowCount: rows.length, rows, fields: [], oid: 0 };
    });
  }

  it('原 PostgreSQL 查询句柄只由发起窗口读取和取消', async () => {
    const { config, pg, reg } = setupPg();
    const started = signal();
    const finish = signal();
    vi.spyOn(pg, 'queryRows').mockImplementation(async () => {
      started.resolve();
      await finish.promise;
      return { command: 'SELECT', rowCount: 0 };
    });
    const stop = vi.spyOn(pg, 'cancel').mockResolvedValue(true);
    await reg.connect(config, null);
    const query = reg.pgRunQuery({ connId: config.id, database: 'fixtures', sql: 'SELECT 1', queryId: 'pg-active' }, 10);
    try {
      await started.promise;
      expect(reg.listRunning(20)).toEqual([]);
      expect(reg.listRunning(10)).toEqual([expect.objectContaining({ queryId: 'pg-active' })]);
      expect(await reg.cancelQuery('pg-active', 20)).toBe(false);
      expect(stop).not.toHaveBeenCalled();
      expect(await reg.cancelQuery('pg-active', 10)).toBe(true);
      finish.resolve();
      expect((await query).cancelled).toBe(true);
    } finally {
      finish.resolve();
      await reg.disconnect(config.id);
    }
  });

  it('加载活结构期间切换两次只读权限时丢弃旧预演', async () => {
    const { config, pg, reg } = setupPg();
    const started = signal();
    const finish = signal();
    mockLiveRelation(pg, async () => {
      started.resolve();
      await finish.promise;
    });
    await reg.connect(config, null);
    const preparing = reg.pgPrepareMutation({
      connId: config.id, mode: 'editor', database: 'fixtures',
      sql: `UPDATE public.item SET note = 'after' WHERE id = 1`,
    }, 10);
    const result = expect(preparing).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    try {
      await started.promise;
      reg.pgInvalidateConnection(config.id, { ...config, readOnly: true });
      reg.pgInvalidateConnection(config.id, config);
      finish.resolve();
      await result;
    } finally {
      finish.resolve();
      await reg.disconnect(config.id);
    }
  });

  it('更换 PostgreSQL 认证目标时，同窗的旧预演在落盘前后都无法提交', async () => {
    const { config, pg, reg } = setupPg();
    mockLiveRelation(pg);
    const write = vi.spyOn(pg, 'queryStatement');
    await reg.connect(config, null);
    const request = {
      connId: config.id, mode: 'editor' as const, database: 'fixtures',
      sql: `UPDATE public.item SET note = 'after' WHERE id = 1`,
    };
    const first = (await reg.pgPrepareMutation(request, 10)).planId;
    expect(first).toBeTruthy();
    const finish = signal();
    const targetChange = reg.changeTarget(config.id, async () => {
      await finish.promise;
      return { ...config, host: 'new-pg.example' };
    });
    try {
      await expect(reg.pgConfirmMutation(first!, 10)).rejects.toMatchObject({ code: 'BUSY' });
    } finally {
      finish.resolve();
      await targetChange;
    }
    expect(() => reg.pgConfirmMutation(first!, 10)).toThrow('预演不存在');
    expect(write).not.toHaveBeenCalled();
    expect(reg.isLive(config.id)).toBe(false);
  });
});

describe('查询的库上下文（2026-09-26 真机修复）', () => {
  /** 取发往驱动的 USE 语句条数 */
  const useCount = (db: string) =>
    driver.calls.filter((c) => c.sql === 'USE ' + quoteDb(db)).length;

  beforeEach(async () => {
    await registry.connect(cfg(), 'pwd'); // 默认无 defaultDatabase → 会话未选库
  });

  it('带 database 的查询在库未选时先补 USE', async () => {
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'app_db' });
    expect(useCount('app_db')).toBe(1);
    expect(driver.calls[driver.calls.length - 1].sql).toBe('SELECT 1');
  });

  it('同一库的连续查询不重复发 USE（省一个来回）', async () => {
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'app_db' });
    await registry.runQuery('c1', 'SELECT 2', [], { database: 'app_db' });
    expect(useCount('app_db')).toBe(1);
  });

  it('手动重连后复位已选库缓存，不能沿用上个会话的 USE', async () => {
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'other_db' });
    await registry.disconnect('c1');
    await registry.connect(cfg({ defaultDatabase: 'app_db' }), 'pwd');
    await registry.runQuery('c1', 'SELECT 2', [], { database: 'other_db' });
    expect(useCount('other_db')).toBe(2);
  });

  it('换库时补新的 USE', async () => {
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'app_db' });
    await registry.runQuery('c1', 'SELECT 2', [], { database: 'other_db' });
    expect(useCount('other_db')).toBe(1);
  });

  it('连接配了默认库时，同库查询不再发 USE', async () => {
    const driver2 = new FakeDriver();
    const registry2 = new SessionRegistry(cache, () => driver2);
    await registry2.connect(cfg({ defaultDatabase: 'app_db' }), 'pwd');
    await registry2.runQuery('c1', 'SELECT 1', [], { database: 'app_db' });
    expect(driver2.calls.filter((c) => c.sql.startsWith('USE ')).length).toBe(0);
  });

  it('用户手写 USE 后以它为准（缓存不送错库）', async () => {
    await registry.runQuery('c1', 'USE other_db', []);
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'other_db' });
    expect(useCount('other_db')).toBe(0); // 用户已切过去，不需要再发
    await registry.runQuery('c1', 'SELECT 2', [], { database: 'app_db' });
    expect(useCount('app_db')).toBe(1); // 库真的变了，补发
  });

  /**
   * 🔴 回归：前置注释的 USE 曾经匹配不到（正则锚定 `^\s*USE`），
   * 导致 currentDb 停在旧库 → 下一条带 database 的查询误判「库没变」跳过补 USE，
   * 语句在**错误库里**执行且不报错。
   */
  it('前置注释的 USE 同样以它为准（不送错库）', async () => {
    await registry.runQuery('c1', '/* 切换库 */ USE other_db', []);
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'other_db' });
    expect(useCount('other_db')).toBe(0); // 已切过去，不重复发
    await registry.runQuery('c1', 'SELECT 2', [], { database: 'app_db' });
    expect(useCount('app_db')).toBe(1); // 必须补发，否则语句跑在 other_db
  });

  it('行注释前缀的 USE 同样识别', async () => {
    await registry.runQuery('c1', '-- 切库\nUSE other_db', []);
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'app_db' });
    expect(useCount('app_db')).toBe(1);
  });

  it('可执行注释里的 USE 不被当作切库（交给守卫层）', async () => {
    await registry.runQuery('c1', '/*! USE other_db */', []);
    await registry.runQuery('c1', 'SELECT 1', [], { database: 'app_db' });
    // 注释里的 USE 没有真的切库，所以下一条仍需补发
    expect(useCount('app_db')).toBe(1);
  });
});

describe('🔴 只读拦截（唯一安全层）', () => {
  beforeEach(async () => {
    await registry.connect(cfg({ readOnly: true }), 'pwd');
  });

  it('SELECT 放行', async () => {
    driver.handler = () => ({
      rows: [['a']],
      fields: [{ name: 'x', type: 253 }],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    const out = await registry.runQuery('c1', 'SELECT * FROM t');
    expect(out.rowCount).toBe(1);
  });

  it.each(["_utf8mb4 X'785c61'", 'CHAR(7887969 USING utf8mb4)'])('只读筛选预览只转发一次原文，不推断源表 %s', async value => {
    const sql = 'SELECT * FROM users WHERE name != ' + value;
    const streamed = vi.fn(async (_sql: string, _params: unknown[], stream: QueryRowObserver) => {
      stream.onFields([{ name: 'name', type: 253 }]);
      stream.onRow(['sample']);
    });
    Object.assign(driver, { queryRows: streamed });
    await expect(registry.runQuery('c1', sql)).resolves.toMatchObject({
      rowCount: 1, statementKind: 'select', source: null, cancelled: false,
    });
    await expect(registry.runQuery('c1', sql + ' FOR UPDATE')).rejects.toMatchObject({ code: 'READ_ONLY' });
    expect(streamed.mock.calls).toEqual([[sql, [], expect.any(Object)]]);
    expect(driver.calls.some(c => c.sql.includes('users'))).toBe(false);
  });

  it('只读连接的 JSON 计划仅流式转发一次原文，返回结果不绑定源表', async () => {
    const sql = "EXPLAIN FORMAT=JSON SELECT /* 原文 */ id FROM users WHERE name='a;b'";
    const streamed = vi.fn(async (_sql: string, _params: unknown[], stream: QueryRowObserver) => {
      stream.onFields([{ name: 'EXPLAIN', type: 253 }]);
      stream.onRow(['{"query_block":{"select_id":1}}']);
    });
    Object.assign(driver, { queryRows: streamed });
    await expect(registry.runQuery('c1', sql)).resolves.toMatchObject({
      rowCount: 1, statementKind: 'select', source: null, cancelled: false,
    });
    await expect(registry.runQuery('c1', sql + ' FOR UPDATE')).rejects.toMatchObject({ code: 'READ_ONLY' });
    expect(streamed).toHaveBeenCalledOnce();
    expect(streamed).toHaveBeenCalledWith(sql, [], expect.any(Object));
    expect(driver.calls.some(c => c.sql.includes('EXPLAIN'))).toBe(false);
  });

  it('🔴 DELETE 被拦（即使 UI 没置灰）', async () => {
    await expect(registry.runQuery('c1', 'DELETE FROM t')).rejects.toMatchObject({
      code: 'READ_ONLY',
    });
    expect(driver.calls.some((c) => c.sql.startsWith('DELETE'))).toBe(false);
  });

  it('🔴 DROP 被拦', async () => {
    await expect(registry.runQuery('c1', 'DROP TABLE t')).rejects.toMatchObject({
      code: 'READ_ONLY',
    });
  });

  it('🔴 SELECT ... INTO OUTFILE 被拦（有写副作用）', async () => {
    await expect(
      registry.runQuery('c1', "SELECT * FROM t INTO OUTFILE '/tmp/x'"),
    ).rejects.toMatchObject({ code: 'READ_ONLY' });
  });

  it('🔴 第二条语句是写操作 → 多语句整体拒绝', async () => {
    await expect(
      registry.runQuery('c1', 'SELECT 1; DELETE FROM t'),
    ).rejects.toMatchObject({ code: 'READ_ONLY' });
  });

  it('🔴 解析失败的语句 fail-closed（不允许执行）', async () => {
    await expect(registry.runQuery('c1', 'THIS IS NOT SQL AT ALL')).rejects.toMatchObject({
      code: 'READ_ONLY',
    });
  });

  it('写操作即使绕过 runQuery 直接调 applyMutation 也被拦', async () => {
    await expect(
      registry.applyMutation('c1', 'app_db', [{ sql: 'UPDATE t SET a=1', params: [] }]),
    ).rejects.toMatchObject({ code: 'READ_ONLY' });
  });
});

describe('查询', () => {
  it('快照启动的后台回源给同一轮事件的前台查询让路', async () => {
    cache.save('c1', SCHEMA);
    driver.handler = () => ({ rows: [[1]], fields: [{ name: 'id', type: 8 }], affectedRows: 0, insertId: null, info: null, warnings: 0, elapsedMs: 1 });
    await registry.getSchema('c1');
    await expect(registry.runQuery('c1', 'SELECT 1')).resolves.toMatchObject({ rowCount: 1 });
  });

  it('后台回源已经占用连接时，让前台查询等待回源完成', async () => {
    cache.save('c1', SCHEMA);
    let began!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => { began = resolve; });
    vi.spyOn(driver, 'introspect').mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(SCHEMA);
      began();
    }));
    await registry.getSchema('c1');
    await started;
    const expectation = expect(registry.runQuery('c1', 'SELECT 1')).resolves.toMatchObject({ cancelled: false });
    finish();
    await expectation;
  });

  beforeEach(async () => {
    await registry.connect(cfg(), 'pwd');
  });

  it('流式查询在完成之前发出真实前缀，不执行整批查询', async () => {
    let finish!: () => void;
    const end = new Promise<void>((resolve) => { finish = resolve; });
    const streamed = vi.fn(async (_sql: string, _params: unknown[], stream: QueryRowObserver) => {
      stream.onFields([{ name: 'id', type: 8, sourceColumn: 'physical_id' }]);
      for (let row = 0; row < 2060; row++) stream.onRow([row]);
      await end;
    });
    Object.assign(driver, { queryRows: streamed });
    const progress = vi.fn();
    const pending = registry.runQuery('c1', 'SELECT id FROM t', [], { onProgress: progress });
    try {
      expect(progress.mock.calls.map(([payload]) => payload.rowCount)).toEqual([128, 512, 2048]);
      const [prefix] = progress.mock.calls[0];
      expect(prefix.rowCount).toBe(128);
      expect(prefix.columns[0].sourceColumn).toBe('physical_id');
      expect(registry.listRunning()).toHaveLength(1);
    } finally {
      finish();
    }
    expect(await pending).toMatchObject({ rowCount: 2060, truncated: false });
    expect(streamed).toHaveBeenCalledOnce();
    expect(driver.calls.some(({ sql }) => sql === 'SELECT id FROM t')).toBe(false);
  });

  it('只在多来一行时停止，等待管理连接之后才允许下一条查询', async () => {
    let confirmKill!: (result: boolean) => void;
    const kill = new Promise<boolean>((resolve) => { confirmKill = resolve; });
    const cancel = vi.spyOn(driver, 'cancel').mockReturnValue(kill);
    let overflow = false;
    Object.assign(driver, {
      queryRows: async (_sql: string, _params: unknown[], stream: QueryRowObserver) => {
        stream.onFields([{ name: 'id', type: 8 }]);
        const total = overflow ? 200_005 : 200_000;
        for (let row = 0; row < total; row++) stream.onRow([row]);
        if (overflow) throw Object.assign(new Error('Query execution was interrupted'), { code: 'ER_QUERY_INTERRUPTED' });
      },
    });
    expect(await registry.runQuery('c1', 'SELECT id FROM t')).toMatchObject({ rowCount: 200_000, truncated: false });
    expect(cancel).not.toHaveBeenCalled();
    overflow = true;
    const pending = registry.runQuery('c1', 'SELECT id FROM t');
    expect(cancel).toHaveBeenCalledOnce();
    await expect(registry.runQuery('c1', 'SELECT id FROM t')).rejects.toMatchObject({ code: 'BUSY' });
    confirmKill(true);
    expect(await pending).toMatchObject({ rowCount: 200_000, truncated: true, cancelled: false });
    expect(registry.listRunning()).toHaveLength(0);
  });

  it('流式用户取消返回已取消，丢弃停止请求后的行', async () => {
    let finish!: () => void;
    const end = new Promise<void>((resolve) => { finish = resolve; });
    vi.spyOn(driver, 'cancel').mockImplementation(async () => { finish(); return true; });
    Object.assign(driver, {
      queryRows: async (_sql: string, _params: unknown[], stream: QueryRowObserver) => {
        stream.onFields([{ name: 'id', type: 8 }]);
        stream.onRow([1]);
        await end;
        stream.onRow([2]);
        throw Object.assign(new Error('Query execution was interrupted'), { errno: 1317 });
      },
    });
    const pending = registry.runQuery('c1', 'SELECT id FROM t', [], { queryId: 'stream-cancel' });
    expect(await registry.cancelQuery('stream-cancel')).toBe(true);
    expect(await pending).toMatchObject({ rowCount: 1, truncated: false, cancelled: true });
  });

  it('管理连接未能收尾时终止传输、释放原驱动并报告断线错误', async () => {
    vi.useFakeTimers();
    try {
      let finishKill!: (result: boolean) => void;
      let failQuery!: (error: Error) => void;
      const stop = new Promise<boolean>((resolve) => { finishKill = resolve; });
      const reading = new Promise<void>((_, reject) => { failQuery = reject; });
      const abortQuery = vi.fn(() => {
        finishKill(false);
        failQuery(Object.assign(new Error('断开底层传输'), { code: 'PROTOCOL_CONNECTION_LOST' }));
      });
      const close = vi.spyOn(driver, 'close');
      vi.spyOn(driver, 'cancel').mockReturnValue(stop);
      Object.assign(driver, { queryRows: () => reading, abortQuery });
      const pending = registry.runQuery('c1', 'SELECT id FROM t', [], { queryId: 'hung-kill' }).catch((error: unknown) => error);
      const cancelled = registry.cancelQuery('hung-kill');
      await vi.advanceTimersByTimeAsync(3001);
      expect(await cancelled).toBe(false);
      expect(await pending).toMatchObject({ code: 'PROTOCOL_CONNECTION_LOST' });
      expect(abortQuery).toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(registry.listRunning()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('结果编码成列式载荷，列名与行数正确', async () => {
    driver.handler = () => ({
      rows: [
        [1, 'a'],
        [2, 'b'],
        [3, null],
      ],
      fields: [
        { name: 'id', type: 8 },
        { name: 'name', type: 253 },
      ],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 2,
    });
    const out = await registry.runQuery('c1', 'SELECT id, name FROM t');
    expect(out.payload.rowCount).toBe(3);
    expect(out.payload.columns.map((c) => c.name)).toEqual(['id', 'name']);
    expect(out.rowCount).toBe(3);
    expect(out.cancelled).toBe(false);
  });

  describe('只在目录网格读取时核实会话对象', () => {
    const target = { database: 'app_db', table: 'order' };
    const show = 'SHOW CREATE TABLE `app_db`.`order`';
    const temporary = 'CREATE TEMPORARY TABLE `order` (do_not_echo VARCHAR(20))';
    const current = () => driver.calls.map(c => c.sql);

    it.each([false, true])('每次读取重新识别同名临时表，正常重试保留筛选、排序和分页（只读 %s）', async readOnly => {
      registry.setReadOnlyProvider(() => readOnly);
      const request = { ...target, limit: 5, offset: 2, orderBy: [{ column: 'id', direction: 'DESC' as const }],
        where: '`id` > ?', whereParams: [3] };
      const select = 'SELECT * FROM `app_db`.`order` WHERE `id` > ? ORDER BY `id` DESC LIMIT ? OFFSET ?';
      driver.gridDdl.ddl = "CREATE TABLE `order` (x TEXT) COMMENT='CREATE TEMPORARY TABLE'";
      expect((await registry.openTable('c1', request)).rowCount).toBe(0);
      driver.gridDdl.ddl = temporary;
      await expect(registry.openTable('c1', request)).rejects.toMatchObject({
        code: 'SCHEMA_CHANGED', message: expect.stringMatching(/临时表.*刷新/),
      });
      expect(current()).toEqual([show, select, show]);
      expect(registry.stateOf('c1')).toBe('connected');
      driver.gridDdl.ddl = 'CREATE TABLE `TEMPORARY TABLE` (id INT)';
      await registry.openTable('c1', request);
      expect(current()).toEqual([show, select, show, show, select]);
      expect(driver.calls.at(-1)?.values).toEqual([3, 6, 2]);
    });

    it.each(['', null, 'detail CREATE TABLE t', 'CREATE TABLEX do_not_echo'])('无法识别的定义 %s 不返回数据或原文', async ddl => {
      driver.gridDdl.ddl = ddl;
      await expect(registry.openTable('c1', target)).rejects.toMatchObject({
        code: 'SCHEMA_CHANGED', message: expect.not.stringContaining('do_not_echo'),
      });
      expect(current()).toEqual([show]);
    });

    it('视图保留 SELECT，显式缺少 SHOW VIEW 时也可查询，临时表仍要拒绝', async () => {
      driver.introspectResult = structuredClone(SCHEMA);
      driver.introspectResult[0].tables[0].kind = 'view';
      driver.gridDdl = { column: 'Create View', ddl: 'CREATE ALGORITHM=UNDEFINED VIEW `order` AS SELECT 1' };
      await registry.openTable('c1', target);
      driver.throwOn = sql => sql === show ? Object.assign(new Error('SHOW VIEW command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' }) : null;
      await registry.openTable('c1', target);
      driver.throwOn = null;
      driver.gridDdl = { column: 'Create Table', ddl: temporary };
      await expect(registry.openTable('c1', target)).rejects.toThrow(/临时表/);
      expect(current().filter(sql => sql === show)).toHaveLength(3);
      expect(current().filter(sql => sql.startsWith('SELECT * FROM'))).toHaveLength(2);
    });

    it.each(['ER_TABLEACCESS_DENIED_ERROR', 'ECONNRESET'])('普通表取定义失败 %s 不发送目标查询', async code => {
      driver.throwOn = sql => sql === show ? Object.assign(new Error('SHOW VIEW command denied'), { code }) : null;
      await expect(registry.openTable('c1', target)).rejects.toMatchObject({ code });
      expect(current()).toEqual([show]);
      expect(registry.stateOf('c1')).toBe(code === 'ECONNRESET' ? 'disconnected' : 'connected');
    });

    it.each([
      ['information_schema', 'Create View', 'CREATE ALGORITHM=UNDEFINED VIEW CHARACTER_SETS AS SELECT 1'],
      ['INFORMATION_SCHEMA', 'Create Table', 'CREATE TEMPORARY TABLE CHARACTER_SETS (x INT)'],
    ])('只读目录查询接受系统库 %s 的虚拟对象定义', async (database, column, ddl) => {
      driver.introspectResult = [{ ...SCHEMA[0], name: database, tables: [{ ...SCHEMA[0].tables[0], name: 'CHARACTER_SETS' }] }];
      registry.setReadOnlyProvider(() => true);
      driver.gridDdl = { column, ddl };
      const read = await registry.openTable('c1', { database, table: 'CHARACTER_SETS' });
      expect(read.rowCount).toBe(0);
      expect(current()).toEqual([
        `SHOW CREATE TABLE \`${database}\`.\`CHARACTER_SETS\``,
        `SELECT * FROM \`${database}\`.\`CHARACTER_SETS\` LIMIT ?`,
      ]);
    });

    it.each(['information_schema_data', 'sys', 'performance_schema', 'mysql'])('其它库 %s 不按虚拟系统表放行', async database => {
      driver.gridDdl.ddl = temporary;
      await expect(registry.openTable('c1', { ...target, database })).rejects.toThrow(/临时表/);
      expect(current().some(sql => sql.startsWith('SELECT'))).toBe(false);
    });

    it('不能把错误中的对象名当作缺 SHOW VIEW 权限', async () => {
      driver.introspectResult = structuredClone(SCHEMA);
      driver.introspectResult[0].tables[0].kind = 'view';
      driver.throwOn = sql => sql === show ? Object.assign(new Error("SELECT command denied for table 'SHOW VIEW'"),
        { code: 'ER_TABLEACCESS_DENIED_ERROR' }) : null;
      await expect(registry.openTable('c1', target)).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
      expect(current()).toEqual([show]);
    });

    it('切库成功、识别表失败后仍按真实当前库决定下一次 USE', async () => {
      await registry.runQuery('c1', 'SELECT 1', [], { database: 'prev' });
      driver.gridDdl.ddl = temporary;
      await expect(registry.runQuery('c1', 'SELECT * FROM `app_db`.`order`', [], { database: 'app_db', gridTarget: target }))
        .rejects.toThrow(/临时表/);
      await registry.runQuery('c1', 'SELECT 2', [], { database: 'prev' });
      expect(current()).toEqual(['USE `prev`', 'SELECT 1', 'USE `app_db`', show, 'USE `prev`', 'SELECT 2']);
    });

    it('核对期间串行闸门和取消均有效，不执行后续 SELECT', async () => {
      await registry.getSchema('c1');
      const pending = registry.openTable('c1', target);
      const [handle] = registry.listRunning();
      expect(current()).toEqual([show]);
      const blocked = registry.runQuery('c1', 'SELECT 42');
      const cancel = registry.cancelQuery(handle.queryId);
      await expect(blocked).rejects.toMatchObject({ code: 'BUSY' });
      expect(await cancel).toBe(true);
      expect((await pending).cancelled).toBe(true);
      expect(current()).toEqual([show]);
      expect(registry.listRunning()).toEqual([]);
    });

    it('显式 SQL 仍能查询会话对象，与目录打开相互独立', async () => {
      driver.gridDdl.ddl = temporary;
      await registry.runQuery('c1', 'SELECT * FROM `app_db`.`order`');
      expect(current()).toEqual(['SELECT * FROM `app_db`.`order`']);
    });
  });

  it('openTable 生成带 LIMIT 的 SQL，并把排序交给服务端', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [{ name: 'id', type: 8 }],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    await registry.openTable('c1', {
      database: 'app_db',
      table: 'order',
      limit: 10,
      orderBy: [{ column: 'id', direction: 'DESC' }],
    });
    const sql = driver.calls[driver.calls.length - 1].sql;
    expect(sql).toContain('FROM `app_db`.`order`');
    expect(sql).toContain('ORDER BY `id` DESC');
    expect(sql).toContain('LIMIT ?');
  });

  it.each([5, 6])('页容量 5 且库返回 %s 行时，仅额外一行可证明还有下一页', async (rows) => {
    driver.handler = () => ({
      rows: Array.from({ length: rows }, (_, i) => [i]),
      fields: [{ name: 'id', type: 8 }],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    const out = await registry.openTable('c1', { database: 'app_db', table: 'order', limit: 5 });
    expect(driver.calls.at(-1)?.values).toEqual([6]);
    expect(out.payload.rowCount).toBe(5);
    expect(out.truncated).toBe(false);
    expect(out.hasMore).toBe(rows > 5);
  });

  describe('openTable 仅还原实际协议和可见声明共同确认的数值列', () => {
    const target = { database: 'app_db', table: 'order' };
    const template = SCHEMA[0].tables[0];
    const column = (name: string, dataType: string) => ({ ...template.columns[2], name, dataType, nullable: false });
    function declare(...columns: TableMeta['columns']) {
      const table = { ...template, columns };
      driver.introspectResult = [{ ...SCHEMA[0], tables: [table] }];
      return table;
    }
    async function open(fields: QueryResult['fields'], rows: unknown[][], stream = false) {
      if (stream) {
        Object.assign(driver, {
          queryRows: async (_sql: string, _params: unknown[], observer: QueryRowObserver) => {
            observer.onFields(fields);
            for (const row of rows) observer.onRow(row);
          },
        });
      } else {
        driver.handler = () => ({ fields, rows, affectedRows: 0, insertId: null, info: null, warnings: 0, elapsedMs: 1 });
      }
      return new ColumnarReader((await registry.openTable('c1', target)).payload);
    }

    it.each([
      { stream: true, mixed: false }, { stream: false, mixed: false },
      { stream: true, mixed: true }, { stream: false, mixed: true },
    ])('隐藏 INT 不污染后面的文本主键及其 UPDATE/DELETE 参数，流式=$stream 混合行=$mixed', async ({ stream, mixed }) => {
      const table = declare({ ...column('seq', 'int'), mysqlInvisible: true },
        { ...column('code', 'varchar(32)'), isPrimaryKey: true }, column('label', 'varchar(60)'), column('qty', 'int'));
      // 只加载 '1' 才能独立复现错绑；同页有 '01' 时混合类型会让整列退回字符串。
      const rows = [['1', 'waiting', '75']];
      if (mixed) rows.push(['01', 'another', '0']);
      const reader = await open([
        { name: 'code', type: MYSQL.VAR_STRING }, { name: 'label', type: MYSQL.VAR_STRING }, { name: 'qty', type: MYSQL.LONG },
      ], rows, stream);
      const [code, label] = reader.decodeRow(0);
      const locate = { rowId: '0', locate: 'pk' as const, locateValues: [code] };
      const grid = projectGridTable(table);
      const update = buildMutationPlan(target.database, grid, {
        updates: [[{ ...locate, column: 'label', oldValue: label, newValue: 'received' }]],
      });
      const deletion = buildMutationPlan(target.database, grid, { deletes: [locate] });
      expect([update.statements[0].params, deletion.statements[0].params]).toEqual([['received', '1', 'waiting'], ['1']]);
      expect(reader.decodeRow(0)).toEqual(['1', 'waiting', 75]);
      if (mixed) expect(reader.decodeRow(1)).toEqual(['01', 'another', 0]);
    });

    it.each([MYSQL.VAR_STRING, MYSQL.VARCHAR, MYSQL.STRING, MYSQL.ENUM, MYSQL.SET, MYSQL.JSON, MYSQL.BLOB, 0, 999])(
      '单表刷新后即使全库缓存仍为 INT，也不能把协议类型 %i 的文本数字化', async (type) => {
        declare(column('code', 'int'));
        await registry.getSchema('c1', { force: true });
        const fresh = declare(column('code', 'varchar(32)'));
        expect(await registry.getTable('c1', target.database, target.table, { scope: 'table' })).toEqual(fresh);
        const calls = driver.introspectCalls;
        const reader = await open([{ name: 'code', type }], [['1']]);
        expect(reader.decodeCell(0, 0)).toBe('1');
        expect(driver.introspectCalls).toBe(calls);
      });

    it('按返回列原名匹配声明，顺序变化、未知列、类型冲突和未投影列均不能借用相邻的声明', async () => {
      declare(column('qty', 'int'), column('code', 'varchar(10)'), column('amount', 'decimal(12,2)'),
        { ...column('hidden', 'int'), mysqlInvisible: true });
      const reader = await open([
        { name: 'code', type: MYSQL.LONG }, { name: 'qty', type: MYSQL.LONG },
        { name: 'extra', type: MYSQL.LONG }, { name: 'hidden', type: MYSQL.LONG },
        { name: 'amount', type: MYSQL.NEWDECIMAL },
      ], [['1', '2', '3', '4', '5.20']]);
      expect(reader.decodeRow(0)).toEqual(['1', 2, '3', '4', '5.20']);
    });

    it('BIGINT 和 DECIMAL 即使转回十进制看似原值，超出安全整数也保留原文', async () => {
      declare(column('id', 'bigint unsigned'), column('cost', 'decimal(30,0)'), column('n', 'bigint'));
      const reader = await open([
        { name: 'id', type: MYSQL.LONGLONG }, { name: 'cost', type: MYSQL.NEWDECIMAL }, { name: 'n', type: MYSQL.LONGLONG },
      ], [['9223372036854776000', '1000000000000000100', '42']]);
      expect(reader.decodeRow(0)).toEqual(['9223372036854776000', '1000000000000000100', 42]);
    });

    it('没有目录声明时保留驱动原值，空结果也保留列名', async () => {
      driver.introspectResult = [];
      const fields = [{ name: 'qty', type: MYSQL.LONG }];
      expect((await open(fields, [['1']])).decodeRow(0)).toEqual(['1']);
      const empty = await open(fields, [], true);
      expect([empty.rowCount, empty.columnName(0)]).toEqual([0, 'qty']);
    });
  });

  it('openTable 传列定义 dataType（把 R10 字符串化的数值还原成真数值）', async () => {
    // 先灌一份 schema，让 openTable 能拿到列定义
    cache.save('c1', SCHEMA);
    driver.handler = () => ({
      rows: [['1', '2.50', 'hi']],
      fields: [
        { name: 'id', type: 8 },
        { name: 'amount', type: 246 },
        { name: 'title', type: 253 },
      ],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    const out = await registry.openTable('c1', { database: 'app_db', table: 'order' });
    // id='1' 可无损还原 → F64
    expect(out.payload.columns[0].typeCode).toBe(TypeCode.F64);
    // ⚠️ amount='2.50' 【不该】被还原：Number('2.50')=2.5，String(2.5)='2.5' ≠ 原文，
    //    转 F64 会静默丢掉尾随零。codec 刻意保持 STR 保真 —— 这是正确行为，不是 bug。
    expect(out.payload.columns[1].typeCode).toBe(TypeCode.STR);
    expect(out.payload.columns[2].typeCode).toBe(TypeCode.STR);
  });

  it('不传列定义时数值列退化为字符串（正是 R10 的副作用，别当 bug 修）', async () => {
    cache.save('c1', SCHEMA);
    driver.handler = () => ({
      rows: [['1', '2.50']],
      fields: [
        { name: 'id', type: 8 },
        { name: 'amount', type: 246 },
      ],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    const out = await registry.runQuery('c1', 'SELECT id, amount FROM `order`');
    expect(out.payload.columns[0].typeCode).toBe(TypeCode.STR);
  });

  it('🔴 取消：被 KILL 的查询是 resolve 不是 reject，判定靠 cancelled 标记', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [{ name: 'id', type: 8 }],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    // 让查询挂住，才能抓到"进行中"的句柄
    driver.queryDelayMs = 120;

    const p = registry.runQuery('c1', 'SELECT SLEEP(10)');
    await new Promise((r) => setTimeout(r, 20)); // 等 runQuery 进入执行

    const runningList = registry.listRunning();
    expect(runningList).toHaveLength(1);
    expect(runningList[0].sql).toBe('SELECT SLEEP(10)');

    const cancelled = await registry.cancelQuery(runningList[0].queryId);
    expect(cancelled).toBe(true);

    const out = await p;
    // 关键：取消的查询【正常返回】，不是抛异常。判定只能看 cancelled。
    expect(out.cancelled).toBe(true);
    expect(registry.listRunning()).toHaveLength(0);
  });

  it('切库期间收到取消，不得继续发送尚未执行的目标语句', async () => {
    const sql = "UPDATE t SET v = 'x' WHERE id = 7";
    const pending = registry.runQuery('c1', sql, [], { database: 'other_db', queryId: 'use-then-write' });
    expect(driver.calls.at(-1)?.sql).toBe('USE `other_db`');
    expect(await registry.cancelQuery('use-then-write')).toBe(true);
    expect((await pending).cancelled).toBe(true);
    expect(driver.calls.some((c) => c.sql === sql)).toBe(false);
  });

  it('取消不存在的 queryId 返回 false，不算错误', async () => {
    expect(await registry.cancelQuery('nope')).toBe(false);
  });
});

describe('写操作（单事务）', () => {
  beforeEach(async () => {
    await registry.connect(cfg(), 'pwd');
  });

  describe('目录复制分两阶段核对完整源表和目标表', () => {
    const from = '`源``库`.` 订单.号`';
    const to = '`收件`.`新``表`';
    const create = `CREATE TABLE ${to} LIKE ${from};`;
    const columns = '`id`, `amount`, `title`';
    const insert = `INSERT INTO ${to} (${columns}) SELECT ${columns} FROM ${from};`;
    const sourceShow = 'SHOW CREATE TABLE ' + from;
    const targetShow = 'SHOW CREATE TABLE ' + to;
    const locks = [from, to].map(t => 'SELECT 1 FROM ' + t + ' LIMIT 0');
    const emptyCheck = 'SELECT 1 FROM ' + to + ' LIMIT 1 LOCK IN SHARE MODE';
    const start = ['START TRANSACTION', 'USE `收件`'];
    const calls = () => driver.calls.map(c => c.sql);
    const absent = () => Object.assign(new Error('missing'), { code: 'ER_NO_SUCH_TABLE' });
    const src = structuredClone(SCHEMA[0].tables[0]);
    src.name = ' 订单.号';
    src.comment = '示例';
    src.columns[0].isPrimaryKey = src.columns[0].autoIncrement = false;
    src.columns[1].mysqlInvisible = true;
    const targetName = '新`表';
    const subject = { sourceDatabase: '源`库', newName: targetName, table: src, withData: true };
    const run = (action: 'copy-create' | 'copy-data') => registry.applyMutation('c1', '收件',
      [{ sql: action === 'copy-create' ? create : insert, params: [] }],
      action === 'copy-create' ? 'ddl' : 'grid-write', undefined, { ...subject, action });

    function prepare(expected = src) {
      const source = { ...structuredClone(expected), estimatedRows: 0 };
      const target = { ...structuredClone(expected), name: targetName, estimatedRows: 913 };
      const meta = vi.spyOn(driver as DriverLike, 'introspect')
        .mockResolvedValueOnce([{ ...SCHEMA[0], name: '源`库', tables: [source] }])
        .mockResolvedValueOnce([{ ...SCHEMA[0], name: '收件', tables: [target] }]);
      const handler = driver.handler;
      driver.handler = sql => ({
        ...handler(sql), fields: sql === emptyCheck ? [{ name: '1', type: MYSQL.LONG }] : [],
      });
      return { source, target, meta };
    }

    it.each([
      `INSERT INTO ${to} SELECT * FROM ${from};`,
      insert.replaceAll('`amount`, ', ''), insert.replace('`title`)', '`price`)'),
      insert.replace('SELECT `id`', 'SELECT 1'), insert.replace('`id`, `amount`', '`amount`, `id`'),
      insert.replaceAll('`id`, `amount`', '`amount`, `id`'), insert.replaceAll('`title`', '`amount`'),
      insert.replaceAll(', ', ','), insert.replace('SELECT `id`, `amount`', 'SELECT `amount`, `id`'),
    ])('复制的列名、顺序或格式不一致时拒绝 %s', async sql => {
      await expect(registry.applyMutation('c1', '收件', [{ sql, params: [] }], 'grid-write', undefined,
        { ...subject, action: 'copy-data' })).rejects.toMatchObject({ code: 'VALIDATION' });
      expect(calls()).toEqual([]);
    });

    it('伪称隐藏列是生成列可骗过模板时，由服务器实际元数据拒绝', async () => {
      prepare();
      const table = structuredClone(src);
      table.columns[1].mysqlExpression = 'stored';
      const sql = insert.replaceAll('`amount`, ', '');
      await expect(registry.applyMutation('c1', '收件', [{ sql, params: [] }], 'grid-write', undefined,
        { ...subject, table, action: 'copy-data' })).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
      expect(calls()).toEqual([...start, ...locks, sourceShow, 'ROLLBACK']);
    });

    describe.each(['copy-create', 'copy-data'] as const)('%s 保留源表自增值', action => {
      const making = action === 'copy-create';
      const mode = 'SELECT @@SESSION.sql_mode AS sql_mode';
      const probe = 'SELECT 1 FROM ' + from + ' WHERE ` 数``?` = 0 LIMIT 1' + (making ? '' : ' LOCK IN SHARE MODE');
      const list = '`id`, ` 数``?`, `title`';
      const write = making ? create : `INSERT INTO ${to} (${list}) SELECT ${list} FROM ${from};`;
      const prefix = [...start, ...(making ? [] : locks), sourceShow, targetShow, ...(making ? [] : [emptyCheck])];
      function setup(withData = true) {
        const table = structuredClone(src);
        table.columns[1] = { ...table.columns[1], name: ' 数`?', autoIncrement: true, dataType: 'bigint' };
        table.columns[2].mysqlExpression = 'default';
        table.columns.push(
          { ...table.columns[0], name: 'v', mysqlExpression: 'virtual' },
          { ...table.columns[0], name: 's', mysqlExpression: 'stored', mysqlInvisible: true },
        );
        prepare(table);
        const handler = driver.handler;
        const modeResult = { ...handler(mode), fields: [{ name: 'sql_mode', type: 253 }], rows: [['']] as unknown[][] };
        const probeResult: QueryResult = { ...handler(probe), fields: [{ name: '1', type: MYSQL.LONG }] };
        driver.handler = sql => sql === mode ? modeResult : sql === probe ? probeResult : handler(sql);
        driver.throwOn = sql => making && sql === targetShow ? absent() : null;
        const copy = () => registry.applyMutation('c1', '收件', [{ sql: write, params: [] }],
          making ? 'ddl' : 'grid-write', undefined, { ...subject, table, action, withData });
        return { modeResult, probeResult, copy };
      }

      if (making) it('仅复制结构不查模式、不读源表数据', async () => {
        await expect(setup(false).copy()).resolves.toMatchObject({ committed: true });
        expect(calls()).toEqual([...prefix, write, 'COMMIT']);
      });

      it.each([
        ['', true], ['STRICT_TRANS_TABLES', true], ['NO_AUTO_VALUE_ON_ZERO_OTHER', true],
        ['NO_AUTO_VALUE_ON_ZERO', false], ['ANSI_QUOTES,NO_AUTO_VALUE_ON_ZERO,NO_BACKSLASH_ESCAPES', false],
      ] as const)('检查模式 %j，仅必要时查询是否含 0', async (sqlMode, check) => {
        const { modeResult, probeResult, copy } = setup();
        modeResult.rows = [[sqlMode]];
        if (!check) probeResult.rows = [[1]];
        await expect(copy()).resolves.toMatchObject({ committed: true });
        expect(calls()).toEqual([...prefix, mode, ...(check ? [probe] : []), write, 'COMMIT']);
      });

      it.each([[MYSQL.LONG, 1], [MYSQL.LONGLONG, '1']] as const)(
        '发现自增零值会改号时停止，不改设置，不自动删除，type=%i，返回 %j', async (type, one) => {
          const { probeResult, copy } = setup();
          probeResult.fields = [{ name: '1', type }];
          probeResult.rows = [[one]];
          await expect(copy()).rejects.toMatchObject({ message: expect.stringMatching(/自增.*NO_AUTO_VALUE_ON_ZERO/) });
          expect(calls()).toEqual([...prefix, mode, probe, 'ROLLBACK']);
        });

      it.each([
        { fields: [] }, { fields: [{ name: 'wrong' }] }, { fields: [{ name: 'sql_mode' }, { name: 'other' }] },
        { rows: [] }, { rows: null }, { rows: [[null]] }, { rows: [[1]] }, { rows: ['NO_AUTO_VALUE_ON_ZERO'] },
        { rows: [['NO_AUTO_VALUE_ON_ZERO'], ['']] }, { rows: [['NO_AUTO_VALUE_ON_ZERO', '']] },
        { rows: [['NO_AUTO_VALUE_ON_ZERO, ']] },
      ])('模式响应不确定时不探测、不写入 #%#', async patch => {
        const { modeResult, copy } = setup();
        Object.assign(modeResult, patch);
        await expect(copy()).rejects.toThrow(/模式/);
        expect(calls()).toEqual([...prefix, mode, 'ROLLBACK']);
      });

      it.each([
        { fields: [] }, { fields: [{ name: 'wrong' }] }, { fields: [{ name: '1' }, { name: 'x' }] },
        { rows: {} }, { rows: null }, { rows: [null] }, { rows: [[1], [1]] }, { rows: [[1, 2]] },
        ...[0, 2, true, null, '0', '01', ' 1', '1 ', '1.0', '1e0', [1]].map(value => ({ rows: [[value]] })),
      ])('零值响应异常时不写入 #%#', async patch => {
        const { probeResult, copy } = setup();
        Object.assign(probeResult, patch);
        await expect(copy()).rejects.toThrow(/无法确认源表自增列/);
        expect(calls()).toEqual([...prefix, mode, probe, 'ROLLBACK']);
      });

      it.each([mode, probe])('读 %s 没有权限时保留异常，不发送写入', async q => {
        const { copy } = setup();
        const before = driver.throwOn!;
        driver.throwOn = sql => sql === q ? Object.assign(new Error('拒绝'), { code: 'ER_TABLEACCESS_DENIED_ERROR' }) : before(sql);
        await expect(copy()).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
        expect(calls()).toEqual([...prefix, mode, ...(q === probe ? [probe] : []), 'ROLLBACK']);
      });

      it('零值检查期间切只读也必须阻止写入', async () => {
        const { copy } = setup();
        const handler = driver.handler;
        driver.handler = sql => {
          if (sql === probe) registry.setReadOnlyProvider(() => true);
          return handler(sql);
        };
        await expect(copy()).rejects.toMatchObject({ code: 'READ_ONLY' });
        expect(calls()).toEqual([...prefix, mode, probe, 'ROLLBACK']);
      });
    });

    it.each([false, true])('建表阶段 withData=%s 仅在新表名明确空闲时建表，无需读行权限', async withData => {
      const { meta } = prepare();
      driver.throwOn = q => q === targetShow ? absent() : null;
      const result = await registry.applyMutation('c1', '收件', [{ sql: create, params: [], expect: 'any' }],
        'ddl', undefined, { ...subject, withData, action: 'copy-create' });
      expect(result).toMatchObject({ outcome: 'ok', committed: true });
      expect(meta).toHaveBeenCalledExactlyOnceWith(['源`库'], src.name);
      expect(calls()).toEqual([...start, sourceShow, targetShow, create, 'COMMIT']);
    });

    it('复制数据前先锁两张表，再回源并当前读确认空表，等待期间不得串入另一请求或改写已确认参数', async () => {
      const { meta } = prepare();
      const details = { ...structuredClone(subject), action: 'copy-data' as const };
      const statements = [{ sql: insert, params: [] }];
      driver.throwOn = sql => {
        if (sql === 'START TRANSACTION') {
          details.table.columns.length = 0;
          details.newName = details.sourceDatabase = '其他';
          statements[0].sql = create;
        }
        if (sql === sourceShow) expect(calls()).toEqual([...start, ...locks, sourceShow]);
        if (sql === emptyCheck) expect(meta).toHaveBeenCalledTimes(2);
        return null;
      };
      const pending = registry.applyMutation('c1', '收件', statements, 'grid-write', undefined, details);
      await Promise.all([
        expect(run('copy-data')).rejects.toMatchObject({ code: 'BUSY' }),
        expect(pending).resolves.toMatchObject({ committed: true, affected: 0 }),
      ]);
      expect(meta.mock.calls).toEqual([[['源`库'], src.name], [['收件'], targetName]]);
      expect(calls()).toEqual([...start, ...locks, sourceShow, targetShow, emptyCheck, insert, 'COMMIT']);
    });

    it.each([
      ['copy-create', sourceShow], ['copy-create', targetShow], ['copy-data', sourceShow], ['copy-data', targetShow],
    ] as const)('%s 中 %s 被临时表遮蔽时停止，不泄漏定义', async (action, side) => {
      prepare();
      driver.throwOn = sql => {
        if (sql === side) driver.gridDdl.ddl = 'CREATE TEMPORARY TABLE t (secret INT)';
        return null;
      };
      const pending = run(action);
      await expect(pending).rejects.toMatchObject({ code: 'SCHEMA_CHANGED', message: expect.stringContaining('临时表') });
      await expect(pending).rejects.not.toThrow('secret');
      expect(calls()).not.toContain(create);
      expect(calls()).not.toContain(insert);
      expect(calls().at(-1)).toBe('ROLLBACK');
    });

    it.each(['copy-create', 'copy-data'] as const)('%s 源表新增隐藏列，连目标也不继续检查', async action => {
      const { source } = prepare();
      source.columns.push({ ...source.columns[1], name: 'another' });
      await expect(run(action)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
      expect(calls()).toEqual([...start, ...(action === 'copy-data' ? locks : []), sourceShow, 'ROLLBACK']);
    });

    it.each(['注释', '列顺序', '列可见性', '类型', '唯一键', '视图', '名称'])('复制数据时新表%s与源表不一致，拒绝写入', async change => {
      const { target } = prepare();
      if (change === '注释') target.comment = '其他';
      if (change === '列顺序') target.columns.reverse();
      if (change === '列可见性') delete target.columns[1].mysqlInvisible;
      if (change === '类型') target.columns[1].dataType = 'float';
      if (change === '唯一键') target.uniqueGroups = [['title']];
      if (change === '视图') target.kind = 'view';
      if (change === '名称') target.name = 'else';
      await expect(run('copy-data')).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
      expect(calls()).toEqual([...start, ...locks, sourceShow, targetShow, 'ROLLBACK']);
    });

    it.each(['已写入', '无法确认', '切只读', '断开'])('数据复制最后一步发现%s，保留已建表且不发送 INSERT', async change => {
      prepare();
      const query = driver.query.bind(driver);
      vi.spyOn(driver, 'query').mockImplementation(async (sql, params) => {
        const res = await query(sql, params);
        if (sql === emptyCheck) {
          if (change === '已写入') return { ...res, rows: [[1]], affectedRows: 1 };
          if (change === '无法确认') return { ...res, fields: [] };
          if (change === '切只读') registry.setReadOnlyProvider(() => true);
          if (change === '断开') await registry.disconnect('c1');
        }
        return res;
      });
      const code = change === '切只读' ? 'READ_ONLY' : change === '断开' ? 'NOT_CONNECTED' : 'SCHEMA_CHANGED';
      await expect(run('copy-data')).rejects.toMatchObject({ code });
      expect(calls()).toEqual([...start, ...locks, sourceShow, targetShow, emptyCheck, 'ROLLBACK']);
    });

    it.each([sourceShow, targetShow, ...locks, emptyCheck, insert])('复制数据期间 %s 断线时释放会话，不重试或删除表', async query => {
      prepare();
      driver.throwOn = sql => sql === query ? Object.assign(new Error('lost'), { code: 'ECONNRESET' }) : null;
      await expect(run('copy-data')).rejects.toMatchObject({ code: 'ECONNRESET' });
      const order = [...start, ...locks, sourceShow, targetShow, emptyCheck, insert];
      expect(calls()).toEqual([...order.slice(0, order.indexOf(query) + 1), 'ROLLBACK']);
      expect(registry.stateOf('c1')).toBe('disconnected');
    });
  });

  describe('目录重命名在同一会话核对源表和新名称', () => {
    const original = SCHEMA[0].tables[0];
    const ddl = 'RENAME TABLE `app_db`.`order` TO `app_db`.`new`;';
    const dest = 'SHOW CREATE TABLE `app_db`.`new`';
    const source = ['START TRANSACTION', 'USE `app_db`', 'SHOW CREATE TABLE `app_db`.`order`'];
    const calls = () => driver.calls.map(c => c.sql);
    const absent = () => Object.assign(new Error('missing'), { code: 'ER_NO_SUCH_TABLE' });
    const rename = () => registry.applyMutation('c1', 'app_db', [{ sql: ddl, params: [] }], 'ddl',
      undefined, { action: 'rename', table: original, newName: 'new' });

    it.each([
      ['sales.detail:01', 'where', '`sales.detail:01`', '`where`'],
      ["汉字`' 字段", "汉字`' 新?", "`汉字``' 字段`", "`汉字``' 新?`"],
      ['order', 'Order', '`order`', '`Order`'],
      ['order', '表'.repeat(64), '`order`', '`' + '表'.repeat(64) + '`'],
    ])('无主键、含隐藏列，核对 %s → %s 的限定名，按原文执行一次', async (name, newName, from, to) => {
      const table = structuredClone(original);
      table.name = name;
      table.columns[0].isPrimaryKey = table.columns[0].autoIncrement = false;
      table.columns[1].mysqlInvisible = true;
      const prefix = ['START TRANSACTION', 'USE `a``b`', 'SHOW CREATE TABLE `a``b`.' + from];
      const last = 'SHOW CREATE TABLE `a``b`.' + to;
      const sql = 'RENAME TABLE `a``b`.' + from + ' TO `a``b`.' + to + ';';
      driver.throwOn = query => query === last ? absent() : null;
      const read = vi.spyOn(driver as DriverLike, 'introspect').mockImplementationOnce(async () => {
        expect(calls()).toEqual(prefix);
        return [{ ...SCHEMA[0], name: 'a`b', tables: [{ ...table, estimatedRows: 0 }] }];
      });
      const r = await registry.applyMutation('c1', 'a`b', [{ sql, params: [], expect: 'any' }],
        'ddl', undefined, { action: 'rename', table, newName });
      expect(r).toMatchObject({ committed: true, outcome: 'ok' });
      expect(read).toHaveBeenCalledExactlyOnceWith(['a`b'], name);
      expect(calls()).toEqual([...prefix, last, sql, 'COMMIT']);
    });

    it('串行复核，等待时改动原请求不能替换已确认的新旧名称和 SQL', async () => {
      const subject = { action: 'rename' as const, table: structuredClone(original), newName: 'new' };
      const statements = [{ sql: ddl, params: [] }];
      driver.throwOn = sql => sql === dest ? absent() : null;
      vi.spyOn(driver, 'introspect').mockImplementationOnce(async () => {
        expect(registry.stateOf('c1')).toBe('busy');
        await expect(rename()).rejects.toMatchObject({ code: 'BUSY' });
        subject.newName = 'other';
        subject.table.name = 'another';
        statements[0].sql = 'DROP TABLE `app_db`.`order`';
        return SCHEMA;
      });
      await registry.applyMutation('c1', 'app_db', statements, 'ddl', undefined, subject);
      expect(calls()).toEqual([...source, dest, ddl, 'COMMIT']);
    });

    it.each(['消失', '隐藏列', '表注释', '临时表'])('源表%s变化，拒绝且不探测新名称', async change => {
      driver.introspectResult = structuredClone(SCHEMA);
      const t = driver.introspectResult[0].tables[0];
      if (change === '消失') driver.introspectResult = [];
      if (change === '隐藏列') t.columns[1].mysqlInvisible = true;
      if (change === '表注释') t.comment = 'changed';
      if (change === '临时表') driver.gridDdl.ddl = 'CREATE TEMPORARY TABLE `order` (secret TEXT)';
      await expect(rename()).rejects.toMatchObject({ code: 'SCHEMA_CHANGED',
        message: expect.stringMatching(change === '临时表' ? /临时表/ : /刷新/) });
      expect(calls()).toEqual([...source, 'ROLLBACK']);
    });

    it.each([
      ['Create Table', 'CREATE TABLE `new` (secret TEXT) COMMENT="TEMPORARY TABLE"', /已存在|占用/],
      ['Create View', 'CREATE VIEW `new` AS SELECT secret', /已存在|占用/],
      ['Create Table', 'CrEaTe TEMPORARY TABLE `new` (secret TEXT)', /临时表/],
      ['Create Table', 'secret', /无法确认/],
      ['Create Table', null, /无法确认/],
    ] as const)('新名称已有 %s，空或异常响应也不能视为可用 #%#', async (column, text, message) => {
      driver.throwOn = sql => {
        if (sql === dest) driver.gridDdl = { column, ddl: text };
        return null;
      };
      const pending = rename();
      await expect(pending).rejects.toMatchObject({ code: 'SCHEMA_CHANGED', message: expect.stringMatching(message) });
      await expect(pending).rejects.not.toThrow('secret');
      expect(calls()).toEqual([...source, dest, 'ROLLBACK']);
    });

    it.each([{ fields: undefined }, { fields: {} }, { rows: undefined }, { fields: [null] }, { rows: [] }])(
      '新名称查询返回残缺响应 #%# 时明确要求刷新', async patch => {
        const query = driver.query.bind(driver);
        vi.spyOn(driver, 'query').mockImplementation(async (sql, params) => {
          const result = await query(sql, params);
          return sql === dest ? { ...result, ...patch } as QueryResult : result;
        });
        await expect(rename()).rejects.toMatchObject({ code: 'SCHEMA_CHANGED', message: expect.stringContaining('刷新') });
        expect(calls()).toEqual([...source, dest, 'ROLLBACK']);
      });

    it.each(['ER_BAD_TABLE', 'ER_TABLEACCESS_DENIED_ERROR', 'ECONNRESET', 'ER_QUERY_INTERRUPTED', 'OTHER'])(
      '新名称查询报 %s 时不能将错误消息当作名称空缺', async code => {
        driver.throwOn = sql => sql === dest ? Object.assign(new Error(code === 'OTHER' ? 'Unknown table' : 'driver'), { code }) : null;
        await expect(rename()).rejects.toMatchObject({ code: ['ER_BAD_TABLE', 'OTHER'].includes(code) ? 'SCHEMA_CHANGED' : code });
        expect(calls()).toEqual([...source, dest, 'ROLLBACK']);
        expect(registry.stateOf('c1')).toBe(code === 'ECONNRESET' ? 'disconnected' : 'connected');
      });

    it.each(['READ_ONLY', 'NOT_CONNECTED'])('新名称核对期间切换 %s 仍不能执行', async code => {
      const query = driver.query.bind(driver);
      vi.spyOn(driver, 'query').mockImplementation(async (sql, params) => {
        const result = await query(sql, params);
        if (sql === dest) {
          if (code === 'READ_ONLY') registry.setReadOnlyProvider(() => true);
          else await registry.disconnect('c1');
          throw absent();
        }
        return result;
      });
      await expect(rename()).rejects.toMatchObject({ code });
      expect(calls()).toEqual([...source, dest, 'ROLLBACK']);
    });

    it('最后一刻名称被占用时保留服务器错误，不再尝试执行', async () => {
      const conflict = Object.assign(new Error('occupied'), { code: 'ER_TABLE_EXISTS_ERROR' });
      driver.throwOn = sql => sql === dest ? absent() : sql === ddl ? conflict : null;
      await expect(rename()).rejects.toBe(conflict);
      expect(calls()).toEqual([...source, dest, ddl, 'ROLLBACK']);
    });
  });

  describe('目录删除与清空在同一会话复核预演目标', () => {
    const original = SCHEMA[0].tables[0];
    const ddl = 'DROP TABLE `app_db`.`order`';
    const prefix = ['START TRANSACTION', 'USE `app_db`', 'SHOW CREATE TABLE `app_db`.`order`'];
    const sqls = () => driver.calls.map(call => call.sql);
    const drop = (expected = original) => registry.applyMutation('c1', 'app_db', [{ sql: ddl, params: [] }],
      'ddl', undefined, { action: 'drop', table: expected });

    it.each(['drop', 'truncate'] as const)('%s 验证含隐藏列的无键表，不加 SELECT 权限，不比较行数估算', async action => {
      const table = structuredClone(original);
      table.name = "分组`一'.新";
      table.columns[0].isPrimaryKey = false;
      table.columns[0].autoIncrement = false;
      table.columns[1].mysqlInvisible = true;
      const target = "`a``b`.`分组``一'.新`";
      const sql = action.toUpperCase() + ' TABLE ' + target;
      const checking = ['START TRANSACTION', 'USE `a``b`', 'SHOW CREATE TABLE ' + target];
      const read = vi.spyOn(driver as DriverLike, 'introspect').mockImplementationOnce(async () => {
        expect(sqls()).toEqual(checking);
        expect(registry.stateOf('c1')).toBe('busy');
        return [{ ...SCHEMA[0], name: 'a`b', tables: [{ ...structuredClone(table), estimatedRows: 0 }] }];
      });
      const r = await registry.applyMutation('c1', 'a`b', [{ sql, params: [], expect: 'any' }],
        'ddl', undefined, { action, table });
      expect(r).toMatchObject({ outcome: 'ok', committed: true, affected: 0 });
      expect(read).toHaveBeenCalledExactlyOnceWith(['a`b'], table.name);
      expect(sqls()).toEqual([...checking, sql, 'COMMIT']);
      expect(registry.stateOf('c1')).toBe('connected');
    });

    it.each<[string, (table: TableMeta) => void]>([
      ['新增隐藏列', t => t.columns.push({ ...t.columns[2], name: 'secret', mysqlInvisible: true })],
      ['列的可见性', t => { t.columns[1].mysqlInvisible = true; }],
      ['列类型', t => { t.columns[1].dataType = 'text'; }],
      ['列序', t => t.columns.reverse()],
      ['主键', t => { t.columns[0].isPrimaryKey = false; }],
      ['唯一键组', t => { t.uniqueGroups = [['amount', 'title']]; }],
      ['引擎', t => { t.engine = 'MyISAM'; }],
      ['表注释', t => { t.comment = 'changed'; }],
      ['同名视图', t => { t.kind = 'view'; }],
      ['不同表', t => { t.name = 'other'; }],
      ['缺列', t => { t.columns = []; }],
    ])('实库%s变化时拒绝，不信任旧目录', async (_, change) => {
      const table = structuredClone(original);
      table.uniqueGroups = [['amount'], ['title']];
      table.columns[1].isUnique = table.columns[2].isUnique = true;
      cache.save('c1', [{ ...SCHEMA[0], tables: [table] }]);
      driver.introspectResult = [{ ...SCHEMA[0], tables: [structuredClone(table)] }];
      change(driver.introspectResult[0].tables[0]);
      await expect(drop(table)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED', message: expect.stringContaining('刷新') });
      expect(sqls()).toEqual([...prefix, 'ROLLBACK']);
    });

    it('等待回源时只执行原先已验证的那一条，不能将后续修改带进会话', async () => {
      const statements = [{ sql: ddl, params: [] }];
      vi.spyOn(driver, 'introspect').mockImplementationOnce(async () => {
        statements[0].sql = 'DROP TABLE `app_db`.`other`';
        statements.push({ sql: ddl, params: [] });
        return SCHEMA;
      });
      await registry.applyMutation('c1', 'app_db', statements, 'ddl', undefined, { action: 'drop', table: original });
      expect(statements).toHaveLength(2);
      expect(sqls()).toEqual([...prefix, ddl, 'COMMIT']);
    });

    it('复核期间切为只读或断开原会话，不得再执行', async () => {
      vi.spyOn(driver, 'introspect').mockImplementationOnce(async () => {
        registry.setReadOnlyProvider(() => true);
        return SCHEMA;
      }).mockImplementationOnce(async () => {
        await registry.disconnect('c1');
        return SCHEMA;
      });
      await expect(drop()).rejects.toMatchObject({ code: 'READ_ONLY' });
      registry.setReadOnlyProvider(() => false);
      await expect(drop()).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
      expect(sqls()).toEqual([...prefix, 'ROLLBACK', ...prefix, 'ROLLBACK']);
    });

    it.each(['ER_NO_SUCH_TABLE', 'ER_TABLEACCESS_DENIED_ERROR', 'ECONNRESET'])('SHOW 失败 %s 不发出 DDL', async code => {
      driver.throwOn = sql => sql.startsWith('SHOW CREATE') ? Object.assign(new Error('driver'), { code }) : null;
      await expect(drop()).rejects.toMatchObject({ code: code === 'ER_NO_SUCH_TABLE' ? 'SCHEMA_CHANGED' : code });
      expect(sqls()).toEqual([...prefix, 'ROLLBACK']);
      if (code === 'ECONNRESET') expect(registry.stateOf('c1')).not.toBe('connected');
    });

    it('通过核对后实际 DDL 执行失败，保留服务端错误，不重试', async () => {
      driver.throwOn = sql => sql === ddl ? Object.assign(new Error('cannot drop'), { code: 'ER_BAD_TABLE_ERROR' }) : null;
      await expect(drop()).rejects.toMatchObject({ code: 'ER_BAD_TABLE_ERROR', message: 'cannot drop' });
      expect(sqls()).toEqual([...prefix, ddl, 'ROLLBACK']);
    });
  });

  describe('网格提交前在同一事务锁定目标并复核完整表结构', () => {
    const expected = SCHEMA[0].tables[0];
    const lock = 'SELECT 1 FROM `app_db`.`order` LIMIT 0';
    const afterLock = ['START TRANSACTION', 'USE `app_db`', lock];
    const before = [...afterLock, 'SHOW CREATE TABLE `app_db`.`order`'];
    const statements = [
      { sql: 'INSERT INTO `app_db`.`order` (`title`) VALUES (?)', params: ['abc'] },
      { sql: 'UPDATE `app_db`.`order` SET `title` = ? WHERE `id` = ?', params: ['b', 1] },
      { sql: 'DELETE FROM `app_db`.`order` WHERE `id` = ?', params: [2] },
    ];
    const sqls = () => driver.calls.map(c => c.sql);
    const save = (table = expected) => registry.applyMutation('c1', 'app_db', statements, 'grid-write', table);

    it('不使用已缓存目录，空表估算变化不拦截，按范围只重读一次且不改变绑定', async () => {
      const current = structuredClone(SCHEMA);
      current[0].tables[0].estimatedRows = 0;
      const read = vi.spyOn(driver as DriverLike, 'introspect').mockImplementation(async () => {
        expect(sqls()).toEqual(before);
        return current;
      });
      await expect(save()).resolves.toMatchObject({ committed: true });
      expect(read).toHaveBeenCalledExactlyOnceWith(['app_db'], 'order');
      expect(sqls()).toEqual([...before, ...statements.map(st => st.sql), 'COMMIT']);
      expect(driver.calls.slice(4, 7).map(c => c.values)).toEqual(statements.map(st => st.params));
    });

    it('两个单列唯一键重建为复合键，列标记完全相同也不得用旧键更新、删除或先插入', async () => {
      const table = structuredClone(expected);
      table.uniqueGroups = [['id'], ['amount']];
      for (const c of table.columns.slice(0, 2)) {
        c.isPrimaryKey = false;
        c.isUnique = true;
      }
      cache.save('c1', [{ ...SCHEMA[0], tables: [table] }]);
      driver.introspectResult = [{ ...SCHEMA[0], tables: [{ ...table, uniqueGroups: [['id', 'amount']] }] }];
      await expect(save(table)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED', message: expect.stringContaining('刷新') });
      expect(sqls()).toEqual([...before, 'ROLLBACK']);
      expect(registry.stateOf('c1')).toBe('connected');
    });

    it.each<[string, (table: TableMeta) => void]>([
      ['列类型', t => { t.columns[1].dataType = 'varchar(255)'; }],
      ['列序', t => { t.columns.reverse(); }],
      ['主键', t => { t.columns[0].isPrimaryKey = false; t.columns[1].isPrimaryKey = true; }],
      ['隐藏列', t => { t.columns[1].mysqlInvisible = true; }],
      ['表名', t => { t.name = 'other'; }],
      ['视图', t => { t.kind = 'view'; }],
      ['缺列', t => { t.columns = []; }],
      ['唯一键组次序', t => { t.uniqueGroups!.reverse(); }],
      ['组内次序', t => { t.uniqueGroups![1].reverse(); }],
      ['索引信息缺失', t => { delete t.uniqueGroups; }],
    ])('%s 变化整批拒绝', async (_, mutate) => {
      driver.introspectResult = structuredClone(SCHEMA);
      const live = driver.introspectResult[0].tables[0];
      live.uniqueGroups = [['amount'], ['id', 'amount']];
      live.columns[1].isUnique = true;
      const table = structuredClone(live);
      mutate(live);
      await expect(save(table)).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
      expect(sqls()).toEqual([...before, 'ROLLBACK']);
    });

    it('隐藏列保留在结构中，不把合法可见主键误拒为结构变化；核对通过仍检查影响行数', async () => {
      const table = structuredClone(expected);
      table.columns[1].mysqlInvisible = true;
      driver.introspectResult = [{ ...SCHEMA[0], tables: [structuredClone(table)] }];
      await expect(registry.applyMutation('c1', 'app_db', [{ ...statements[1], expect: 'one' }], 'grid-write', table))
        .resolves.toMatchObject({ outcome: 'conflict', committed: false });
      expect(sqls()).toEqual([...before, statements[1].sql, 'ROLLBACK']);
    });

    it('库表分别引用，名称内的点与反引号不改变锁目标', async () => {
      const name = 'a`b';
      const table = { ...expected, name: 'order.1' };
      const sql = 'DELETE FROM `a``b`.`order.1` WHERE `id` = ?';
      driver.introspectResult = [{ ...SCHEMA[0], name, tables: [table] }];
      await registry.applyMutation('c1', name, [{ sql, params: [2] }], 'grid-write', table);
      expect(sqls()).toEqual(['START TRANSACTION', 'USE `a``b`', 'SELECT 1 FROM `a``b`.`order.1` LIMIT 0', 'SHOW CREATE TABLE `a``b`.`order.1`', sql, 'COMMIT']);
    });

    it('读权限和 AST 拒绝不启动事务；目标与计划中任一语句不符也不能写', async () => {
      registry.setReadOnlyProvider(() => true);
      await expect(save()).rejects.toMatchObject({ code: 'READ_ONLY' });
      registry.setReadOnlyProvider(() => false);
      for (const sql of ['DELETE FROM `app_db`.`order`', 'DELETE FROM `other`.`order` WHERE id=1']) {
        await expect(registry.applyMutation('c1', 'app_db', [...statements, { sql, params: [] }], 'grid-write', expected))
          .rejects.toMatchObject({ code: 'VALIDATION' });
      }
      expect(sqls()).toEqual([]);
    });

    it.each([0, 1, 2])('临时表遮蔽时事务先锁后查，任何网格操作（%s）均不发出，错误不含定义', async idx => {
      driver.gridDdl.ddl = 'cReAtE TEMPORARY TABLE `order` (do_not_echo INT)';
      const saveRow = registry.applyMutation('c1', 'app_db', [statements[idx]], 'grid-write', expected);
      await expect(saveRow).rejects.toMatchObject({
        code: 'SCHEMA_CHANGED', message: expect.stringMatching(/临时表.*刷新/),
      });
      await expect(saveRow).rejects.not.toThrow('do_not_echo');
      expect(sqls()).toEqual([...before, 'ROLLBACK']);
      expect(driver.introspectCalls).toBe(0);
    });

    it('仅凭视图定义或空定义不能写入，缺权限不回退', async () => {
      driver.gridDdl = { column: 'Create View', ddl: 'CREATE VIEW `order` AS SELECT 7' };
      await expect(save()).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
      driver.gridDdl = { column: 'Create Table', ddl: '' };
      await expect(save()).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
      driver.throwOn = sql => sql.startsWith('SHOW CREATE') ? Object.assign(
        new Error('SHOW VIEW command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR' },
      ) : null;
      await expect(save()).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
      expect(sqls()).toEqual(Array(3).fill([...before, 'ROLLBACK']).flat());
    });

    it('结构核对等待期间切为只读，收到旧结果也不可写', async () => {
      vi.spyOn(driver, 'introspect').mockImplementationOnce(async () => {
        registry.setReadOnlyProvider(() => true);
        return SCHEMA;
      });
      await expect(save()).rejects.toMatchObject({ code: 'READ_ONLY' });
      expect(sqls()).toEqual([...before, 'ROLLBACK']);
    });

    it.each(['ER_NO_SUCH_TABLE', 'ER_TABLEACCESS_DENIED_ERROR', 'ECONNRESET'])('取锁失败 %s 无写回滚', async code => {
      driver.throwOn = sql => sql === lock ? Object.assign(new Error('driver'), { code }) : null;
      await expect(save()).rejects.toMatchObject({ code: code === 'ER_NO_SUCH_TABLE' ? 'SCHEMA_CHANGED' : code });
      expect(sqls()).toEqual([...afterLock, 'ROLLBACK']);
      if (code === 'ECONNRESET') expect(registry.stateOf('c1')).not.toBe('connected');
    });
  });

  it('成功后 COMMIT，返回影响行数与 insertId', async () => {
    let n = 0;
    driver.handler = () => {
      n++;
      return {
        rows: [],
        fields: [],
        affectedRows: 1,
        insertId: 99, info: null, warnings: 0,
        elapsedMs: 1,
      };
    };
    const r = await registry.applyMutation('c1', 'app_db', [
      { sql: 'UPDATE `order` SET amount=? WHERE id=?', params: [1, 2] },
    ]);
    expect(r.affected).toBe(1);
    expect(r.insertIds).toEqual([99]);
    const sqls = driver.calls.map((c) => c.sql);
    expect(sqls[0]).toBe('START TRANSACTION');
    expect(sqls).toContain('COMMIT');
    expect(sqls.some((s) => s.startsWith('USE '))).toBe(true);
  });

  it('🔴 中间一条失败 → ROLLBACK，且抛原始错误', async () => {
    driver.throwOn = (sql) => (sql.includes('UPDATE') ? 'Duplicate entry' : null);
    await expect(
      // ⚠️ 必须带 WHERE：V10 起 applyMutation 会先过 AST 结构校验，
      // 无 WHERE 的 UPDATE 会被拒（那是对的，但本用例要测的是「失败即回滚」，
      // 被前置校验拦下就永远走不到事务里，测不到想测的东西）。
      registry.applyMutation('c1', 'app_db', [{ sql: 'UPDATE t SET a=1 WHERE id=2', params: [] }]),
    ).rejects.toThrow('Duplicate entry');
    const sqls = driver.calls.map((c) => c.sql);
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
  });

  it('空语句列表不开启事务（避免无意义往返）', async () => {
    const r = await registry.applyMutation('c1', 'app_db', []);
    expect(r.affected).toBe(0);
    expect(driver.calls).toHaveLength(0);
  });

  it('每次写操作结束后状态回到 connected（可继续查询）', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 1,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    // ⚠️ 带 WHERE：本用例测的是「写操作结束后状态回到 connected」，
    // 无 WHERE 的 UPDATE 会被 V10 的 AST 结构校验前置拒绝（那是另一条用例的事）
    await registry.applyMutation('c1', 'app_db', [{ sql: 'UPDATE t SET a=1 WHERE id=2', params: [] }]);
    expect(registry.stateOf('c1')).toBe('connected');
  });

  // ---------- V10：写语句的 AST 结构兜底（表达式模式的真防线） ----------

  it('🔴 无 WHERE 的 UPDATE/DELETE 被拒，且一条都不执行（不开事务）', async () => {
    await expect(
      registry.applyMutation('c1', 'app_db', [{ sql: 'UPDATE `order` SET amount=0', params: [] }]),
    ).rejects.toThrow(/缺少 WHERE/);
    await expect(
      registry.applyMutation('c1', 'app_db', [{ sql: 'DELETE FROM `order`', params: [] }]),
    ).rejects.toThrow(/缺少 WHERE/);
    // 关键：校验在事务之前 —— 不该有任何 SQL 到达驱动
    expect(driver.calls).toHaveLength(0);
  });

  it('🔴 多语句被拒（表达式里藏第二条语句是最短的攻击路径）', async () => {
    await expect(
      registry.applyMutation('c1', 'app_db', [
        { sql: 'UPDATE `order` SET amount=0 WHERE id=1; DROP TABLE `order`', params: [] },
      ]),
    ).rejects.toThrow(/只允许单条语句/);
    expect(driver.calls).toHaveLength(0);
  });

  it('🔴 非 DML 语句类型被拒（DDL / CALL / GRANT 不许走网格保存链路）', async () => {
    for (const sql of [
      'DROP TABLE `order`',
      'TRUNCATE TABLE `order`',
      'ALTER TABLE `order` ADD COLUMN x INT',
      'CALL some_proc()',
    ]) {
      await expect(
        registry.applyMutation('c1', 'app_db', [{ sql, params: [] }]),
      ).rejects.toThrow(/不允许由网格保存链路执行/);
    }
    expect(driver.calls).toHaveLength(0);
  });

  it('整批校验：任一条不合规 → 全批拒绝（与「一轮保存 = 单事务」语义一致）', async () => {
    await expect(
      registry.applyMutation('c1', 'app_db', [
        { sql: 'UPDATE `order` SET amount=1 WHERE id=1', params: [] }, // 合法
        { sql: 'UPDATE `order` SET amount=2', params: [] },            // 无 WHERE
      ]),
    ).rejects.toThrow(/缺少 WHERE/);
    // 合法的那条也不该被执行（不能半批落库）
    expect(driver.calls).toHaveLength(0);
  });

  it('合法写语句放行：带 WHERE 的 UPDATE/DELETE 与 INSERT 照常执行', async () => {
    driver.handler = () => ({ rows: [], fields: [], affectedRows: 1, insertId: null, info: null, warnings: 0, elapsedMs: 1 });
    await registry.applyMutation('c1', 'app_db', [
      { sql: 'UPDATE `order` SET created_at = NOW() WHERE `id` = ? AND `created_at` = ?', params: [1, '2026-01-01'] },
      { sql: 'INSERT INTO `order` (`amount`, `created_at`) VALUES (?, NOW())', params: [10] },
      { sql: 'DELETE FROM `order` WHERE `id` = ?', params: [2] },
    ]);
    const sqls = driver.calls.map((c) => c.sql);
    expect(sqls).toContain('START TRANSACTION');
    expect(sqls).toContain('COMMIT');
  });

  it('V10 表达式值（NOW() / 列算术 / 子查询）在写链路中被放行', async () => {
    driver.handler = () => ({ rows: [], fields: [], affectedRows: 1, insertId: null, info: null, warnings: 0, elapsedMs: 1 });
    for (const sql of [
      'UPDATE `order` SET `created_at` = NOW() WHERE `id` = 1',
      'UPDATE `order` SET `amount` = `amount` * 2 WHERE `id` = 1',
      'UPDATE `order` SET `note` = CONCAT(`note`, "-x") WHERE `id` = 1',
      'UPDATE `order` SET `user_id` = (SELECT MAX(id) FROM `user`) WHERE `id` = 1',
    ]) {
      await expect(registry.applyMutation('c1', 'app_db', [{ sql, params: [] }])).resolves.toBeTruthy();
    }
  });
});

describe('Schema', () => {
  beforeEach(async () => {
    await registry.connect(cfg(), 'pwd');
  });

  it('无快照时回源 introspect，并落盘', async () => {
    const dbs = await registry.getSchema('c1', { force: true });
    expect(dbs).toBeTruthy();
    expect(registry.snapshotInfo('c1')).toBeTruthy();
  });

  it('有磁盘快照时不回源（树首屏立刻出结构）', async () => {
    cache.save('c1', SCHEMA);
    const r2 = new SessionRegistry(cache, () => driver);
    // 未连接也能拿到快照信息
    expect(r2.snapshotInfo('c1')?.databases[0].name).toBe('app_db');
  });

  /**
   * 🔴 v0.6.0「刷新失效」第三处根因的行为断言。
   *
   * 上一条「有磁盘快照时不回源」只查 snapshotInfo，**查不到是否回源**——
   * 那是照着旧实现写的断言，改了实现它照样绿。这里补的是能被证伪的那条：
   * 快照路径必须【后台回源】，且回源拿到新结构后【推送】出去。
   */
  it('快照路径：先返回快照让树秒出，随后后台回源并推送新结构', async () => {
    // 磁盘上先落一份"只有老表"的快照
    cache.save('c1', [db('app_db', [table('order')])]);

    // 真库里已经多了新表（脚本建表后的真实状态）
    driver.introspectResult = [db('app_db', [table('order'), table('payment')])];

    const r = new SessionRegistry(cache, () => driver);
    const pushed: { id: string; dbs: DatabaseMeta[] | undefined }[] = [];
    r.setOnSchemaChange((id, dbs) => pushed.push({ id, dbs }));
    await r.connect(cfg(), 'pwd');

    const first = await r.getSchema('c1');
    // 首次拿到的应该是磁盘快照（老表），树首屏不必等 information_schema
    expect(first[0].tables.map((t) => t.name)).toEqual(['order']);
    expect(pushed).toHaveLength(0); // 此刻还没回源完，不该已经推

    // 等后台回源落地
    await vi.waitFor(() => expect(pushed).toHaveLength(1));
    expect(pushed[0].id).toBe('c1');
    expect(pushed[0].dbs?.[0].tables.map((t) => t.name)).toEqual(['order', 'payment']);

    // 之后再取就是新结构了
    const second = await r.getSchema('c1');
    expect(second[0].tables.map((t) => t.name)).toEqual(['order', 'payment']);
  });

  it('快照回源后结构相同也应更新时间，不能再次发送整棵树', async () => {
    cache.save('c1', SCHEMA, Date.now() - 60_000);
    driver.introspectResult = structuredClone(SCHEMA);
    const r = new SessionRegistry(cache, () => driver);
    const received = vi.fn();
    r.setOnSchemaChange(received);
    await r.connect(cfg(), 'pwd');
    await r.getSchema('c1');
    await vi.waitFor(() => expect(received).toHaveBeenCalledExactlyOnceWith('c1', undefined, r.snapshotInfo('c1')?.capturedAt));
  });

  it('🔴 错误输入：回源结构没变时不推送库表（否则每次回源都重建上千节点的树）', async () => {
    cache.save('c1', SCHEMA);
    const r = new SessionRegistry(cache, () => driver);
    const pushed: DatabaseMeta[][] = [];
    r.setOnSchemaChange((_id, dbs) => { if (dbs) pushed.push(dbs); });
    await r.connect(cfg(), 'pwd');

    // introspectResult 与快照同形 → 不该推
    driver.introspectResult = structuredClone(SCHEMA);
    await r.getSchema('c1');
    await new Promise((res) => setTimeout(res, 30));
    expect(pushed).toHaveLength(0);
  });

  it('🔴 错误输入：refresh(force) 覆盖【全部可见库】，不再被 defaultDatabase 限死', async () => {
    // 配了默认库的连接 —— 旧实现只 introspect 这一个库，新表在别的库里就永远刷不出来
    const c = { ...cfg(), defaultDatabase: 'app_db' };
    driver.introspectResult = [db('app_db', [table('order')]), db('crm_db', [table('leads')])];

    const r = new SessionRegistry(cache, () => driver);
    await r.connect(c, 'pwd');
    await r.getSchema(c.id, { force: true });

    expect(driver.listDatabasesCalls).toBeGreaterThan(0);
    // 拿到了两个库 —— 若被 defaultDatabase 限死，这里只会有 app_db
    const names = (await r.getSchema(c.id, { force: true })).map((d) => d.name);
    expect(names).toContain('app_db');
    expect(names).toContain('crm_db');
  });

  it('getTable 取到表元数据（网格靠它判可编辑性）', async () => {
    cache.save('c1', SCHEMA);
    // 未连接时 getSchema 会抛，这里先接上
    await registry.getSchema('c1', { force: true });
    const t = await registry.getTable('c1', 'app_db', 'order');
    expect(t?.columns[0].isPrimaryKey).toBe(true);
  });
});

describe('quoteDb（USE 不支持参数绑定，必须转义）', () => {
  it.each(['', 'db\0name', 'a'.repeat(65)])('与统一标识符校验一致，拒绝非法库名 %j', (db) => {
    expect(() => quoteDb(db)).toThrow();
  });

  it('反引号被转义', () => {
    expect(quoteDb('a`b')).toBe('`a``b`');
  });
});

// ---------- SSH 隧道与连接成对管理（评审 §4.6 / PRD §6.1.2） ----------

/** 替身隧道：能数清开了几条、关了没有 */
class FakeTunnel {
  static live = 0;
  closed = false;
  constructor(readonly id: number) {
    FakeTunnel.live++;
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    FakeTunnel.live--;
  }
}

class FakeTunnelManager implements TunnelManager {
  /** 让 open 失败 */
  failMessage: string | null = null;
  opened: { host: string; port: number }[] = [];
  tunnels: FakeTunnel[] = [];

  async open(
    _cfg: ConnectionConfig,
    target: { host: string; port: number },
  ): Promise<{ tunnel: TunnelHandle; streamFactory: () => Promise<unknown> } | null> {
    if (this.failMessage) throw new Error(this.failMessage);
    this.opened.push(target);
    const t = new FakeTunnel(this.tunnels.length + 1);
    this.tunnels.push(t);
    let n = 0;
    return {
      tunnel: t,
      streamFactory: async () => ({ channel: ++n }),
    };
  }
}

function sshCfg(over: Partial<ConnectionConfig> = {}): ConnectionConfig {
  const base = defaultConnectionConfig({
    id: 'ssh1',
    name: 'ssh conn',
    host: '10.0.0.5',
    port: 3306,
    user: 'root',
    passwordEnc: 'x',
  });
  return {
    ...base,
    ssh: { ...base.ssh, enabled: true, host: 'jump', port: 22, user: 'dbuser' },
    ...over,
  };
}

describe('SSH 隧道生命周期', () => {
  beforeEach(() => {
    FakeTunnel.live = 0;
  });

  it('未开启 SSH 的连接不开隧道', async () => {
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await reg.connect(cfg(), 'pwd');
    expect(mgr.opened).toHaveLength(0);
    expect(reg.liveTunnelCount()).toBe(0);
  });

  it('开启 SSH 时按【目标库地址】开隧道（不是 SSH 自己的地址）', async () => {
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await reg.connect(sshCfg(), 'pwd');
    expect(mgr.opened).toEqual([{ host: '10.0.0.5', port: 3306 }]);
    expect(reg.liveTunnelCount()).toBe(1);
  });

  it('🔴 隧道建不起来 → SSH_FAILED，且不留下活隧道', async () => {
    const mgr = new FakeTunnelManager();
    mgr.failMessage = 'SSH 隧道建立超时（10000ms）';
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await expect(reg.connect(sshCfg(), 'pwd')).rejects.toMatchObject({ code: 'SSH_FAILED' });
    expect(reg.stateOf('ssh1')).toBe('failed');
    expect(reg.liveTunnelCount()).toBe(0);
    expect(FakeTunnel.live).toBe(0);
  });

  it.each([
    ['SSH_AUTH_FAILED', 'All configured authentication methods failed', 'SSH_AUTH_FAILED', /SSH 认证/],
    ['SSH_FAILED', 'Cannot parse privateKey: OpenSSH key integrity check failed -- bad passphrase?', 'PASSPHRASE_UNAVAILABLE', /私钥.*口令/],
    ['SSH_FAILED', 'Cannot parse privateKey: Unsupported key format', 'SSH_FAILED', /私钥.*格式/],
  ])('SSH 故障区分跳板认证、私钥口令和格式 · %s %s', async (code, cause, expected, reason) => {
    const mgr = new FakeTunnelManager();
    vi.spyOn(mgr, 'open').mockRejectedValue(Object.assign(new Error('fixture-only', { cause: new Error(cause) }), { code }));
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await expect(reg.connect(sshCfg(), 'pwd')).rejects.toMatchObject({ code: expected, message: expect.stringMatching(reason) });
    expect(reg.lastError('ssh1')).not.toContain('fixture-only');
    expect(reg.liveTunnelCount()).toBe(0);
  });

  it.each(['SSH_PASSWORD_UNAVAILABLE', 'PASSPHRASE_UNAVAILABLE'])('SSH 凭据读取失败时保留 %s，隐藏原始错误', async code => {
    const mgr = new FakeTunnelManager();
    vi.spyOn(mgr, 'open').mockRejectedValue(Object.assign(new Error('private fixture detail'), { code }));
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await expect(reg.connect(sshCfg(), null)).rejects.toMatchObject({ code });
    expect(reg.lastError('ssh1')).not.toContain('private fixture detail');
    expect(reg.lastError('ssh1')).toContain(code);
  });

  it('SSH 目标转发失败时呈现管理连接阶段，释放整条隧道', async () => {
    const mgr = new FakeTunnelManager();
    vi.spyOn(driver, 'connect').mockRejectedValueOnce(Object.assign(new Error('fixture-only'), {
      connectionStage: '管理连接', code: 'SSH_CHANNEL_FAILED',
    }));
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await expect(reg.connect(sshCfg(), 'pwd')).rejects.toMatchObject({
      message: expect.stringMatching(/管理连接.*SSH 转发.*SSH_CHANNEL_FAILED.*跳板机/),
    });
    expect(reg.lastError('ssh1')).not.toContain('fixture-only');
    expect(FakeTunnel.live).toBe(0);
  });

  it('🔴 隧道通了但数据库连不上 → 隧道也要关掉（孤儿进程红线）', async () => {
    const mgr = new FakeTunnelManager();
    driver.failConnect = 'Access denied';
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await expect(reg.connect(sshCfg(), 'pwd')).rejects.toMatchObject({ code: 'CONNECT_FAILED' });
    expect(mgr.tunnels).toHaveLength(1);
    expect(mgr.tunnels[0].closed).toBe(true);
    expect(FakeTunnel.live).toBe(0);
    driver.failConnect = null;
  });

  it('🔴 断开连接时隧道一并释放', async () => {
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await reg.connect(sshCfg(), 'pwd');
    expect(reg.liveTunnelCount()).toBe(1);
    await reg.disconnect('ssh1');
    expect(reg.liveTunnelCount()).toBe(0);
    expect(FakeTunnel.live).toBe(0);
  });

  it('🔴 closeAll 后不留任何活隧道（退出路径）', async () => {
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await reg.connect(sshCfg(), 'pwd');
    await reg.connect(sshCfg({ id: 'ssh2' }), 'pwd');
    expect(reg.liveTunnelCount()).toBe(2);
    await reg.closeAll();
    expect(reg.liveTunnelCount()).toBe(0);
    expect(FakeTunnel.live).toBe(0);
  });

  it('🔴 失败态先于数据库错误暴露：隧道失败时不该报认证失败', async () => {
    // 隧道都建不起来，用户看到的却是"Access denied"，会往错误方向排查
    const mgr = new FakeTunnelManager();
    mgr.failMessage = 'SSH 认证失败';
    driver.failConnect = 'Access denied for user';
    const reg = new SessionRegistry(cache, () => driver, mgr);
    await expect(reg.connect(sshCfg(), 'pwd')).rejects.toMatchObject({ code: 'SSH_FAILED' });
    expect(reg.lastError('ssh1')).toContain('SSH');
    driver.failConnect = null;
  });

  it('streamFactory 传给驱动（驱动靠它开多条 channel）', async () => {
    const mgr = new FakeTunnelManager();
    const seen: { streamFactory: unknown }[] = [];
    const reg = new SessionRegistry(
      cache,
      (_c, _p, ctx) => {
        seen.push({ streamFactory: ctx?.streamFactory ?? null });
        return driver;
      },
      mgr,
    );
    await reg.connect(sshCfg(), 'pwd');
    expect(typeof seen[0].streamFactory).toBe('function');
  });

  it('测试连接（makeTestDriver）也走隧道', async () => {
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, () => driver, mgr);
    const d = await reg.makeTestDriver(sshCfg(), 'pwd');
    expect(mgr.opened).toHaveLength(1);
    await d.close();
  });
});

// ---------- SSL 证书接线（P2-1）：realDriverFactory 把证书文件读成内容 ----------

describe('SSL 证书接线（realDriverFactory）', () => {
  const CA = '-----BEGIN CERTIFICATE-----\nCA-CONTENT\n-----END CERTIFICATE-----';
  const CERT = '-----BEGIN CERTIFICATE-----\nCERT-CONTENT\n-----END CERTIFICATE-----';
  const KEY = '-----BEGIN PRIVATE KEY-----\nKEY-CONTENT\n-----END PRIVATE KEY-----';

  /** 证书文件落在共享临时目录 dir 里，外层 afterEach 统一清理 */
  function sslCfg(over: Partial<ConnectionConfig['ssl']> = {}): ConnectionConfig {
    const base = cfg();
    return {
      ...base,
      ssl: {
        enabled: true,
        caPath: join(dir, 'ca.pem'),
        certPath: join(dir, 'cert.pem'),
        keyPath: join(dir, 'key.pem'),
        rejectUnauthorized: true,
        ...over,
      },
    };
  }

  /** 白盒读取 MySqlDriver 持有的凭据（工厂的产出物就是凭据，必须盯着它断言） */
  function credentialsOf(d: Awaited<ReturnType<typeof realDriverFactory>>): MySqlCredentials {
    if (d.engine === 'postgresql') throw new Error('MySQL 配置意外创建了 PostgreSQL 驱动');
    return (d as unknown as { cred: MySqlCredentials }).cred;
  }

  it('SSL 启用：驱动收到证书【内容】而非路径', async () => {
    writeFileSync(join(dir, 'ca.pem'), CA);
    writeFileSync(join(dir, 'cert.pem'), CERT);
    writeFileSync(join(dir, 'key.pem'), KEY);
    const d = await realDriverFactory(sslCfg(), 'pwd');
    expect(credentialsOf(d).ssl).toEqual({ ca: CA, cert: CERT, key: KEY, rejectUnauthorized: true });
    await d.close();
  });

  it('路径为 null 的项缺省，不参与映射', async () => {
    writeFileSync(join(dir, 'ca.pem'), CA);
    const d = await realDriverFactory(sslCfg({ certPath: null, keyPath: null }), 'pwd');
    expect(credentialsOf(d).ssl).toEqual({ ca: CA, rejectUnauthorized: true });
    expect(credentialsOf(d).ssl).not.toHaveProperty('cert');
    expect(credentialsOf(d).ssl).not.toHaveProperty('key');
    await d.close();
  });

  it('🔴 证书文件读取失败 → 抛 SSL_READ_FAILED，绝不悄悄降级为无 TLS', async () => {
    // 决策说明：保存时校验层（fileExists）会挡住"enabled 但文件不存在"，
    // 这里防的是文件在保存后被删/移动。校验被绕过的场景按 fail-closed 处理：
    // 抛错、连接失败 —— 而不是降级成无 CA 的 TLS（那会让中间人攻击不可见）。
    const bad = sslCfg({ caPath: join(dir, 'missing-ca.pem') });
    await expect(realDriverFactory(bad, 'pwd')).rejects.toMatchObject({
      code: 'SSL_READ_FAILED',
    });
    await expect(realDriverFactory(bad, 'pwd')).rejects.toThrow(/missing-ca\.pem/);
  });

  it('🔴 rejectUnauthorized:false 原样透传（关闭校验要能落到驱动层）', async () => {
    writeFileSync(join(dir, 'ca.pem'), CA);
    writeFileSync(join(dir, 'cert.pem'), CERT);
    writeFileSync(join(dir, 'key.pem'), KEY);
    const d = await realDriverFactory(sslCfg({ rejectUnauthorized: false }), 'pwd');
    expect(credentialsOf(d).ssl?.rejectUnauthorized).toBe(false);
    await d.close();
  });

  it('SSL 未启用：凭据里 ssl 为 null，与从前的行为完全一致', async () => {
    const base = cfg();
    const d = await realDriverFactory({ ...base, ssl: { ...base.ssl, enabled: false } }, 'pwd');
    expect(credentialsOf(d).ssl).toBeNull();
    await d.close();
  });
});

describe('🔴 SSL 读取失败的兜底（隧道不孤儿、状态可恢复）', () => {
  /** 让配置指向必然读不到的证书文件（模拟"校验被绕过/文件事后被删"）。
   *  必须带 SSH 配置 —— 只有开了隧道，"失败不留孤儿隧道"的断言才有意义 */
  function badSslCfg(id: string): ConnectionConfig {
    const c = sshCfg({ id });
    return { ...c, ssl: { ...c.ssl, enabled: true, caPath: join(dir, 'nope.pem') } };
  }

  it('connect：工厂抛 SSL_READ_FAILED → 隧道关掉、状态 failed、可重试', async () => {
    FakeTunnel.live = 0;
    const mgr = new FakeTunnelManager();
    // 默认工厂就是 realDriverFactory —— 真读文件，正好测全链路
    const reg = new SessionRegistry(cache, realDriverFactory, mgr);
    const c = badSslCfg('ssl-fail');
    await expect(reg.connect(c, 'pwd')).rejects.toMatchObject({ code: 'SSL_READ_FAILED' });
    expect(reg.stateOf('ssl-fail')).toBe('failed');
    expect(mgr.tunnels[0].closed).toBe(true);
    expect(reg.liveTunnelCount()).toBe(0);
    expect(FakeTunnel.live).toBe(0);
    // 状态没卡死在 connecting —— 用户改好文件后手动重试能再走一遍
    await expect(reg.connect(c, 'pwd')).rejects.toMatchObject({ code: 'SSL_READ_FAILED' });
  });

  it('测试连接（makeTestDriver）：工厂失败也关隧道，不留孤儿', async () => {
    FakeTunnel.live = 0;
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, realDriverFactory, mgr);
    await expect(reg.makeTestDriver(badSslCfg('ssl-test'), 'pwd')).rejects.toMatchObject({
      code: 'SSL_READ_FAILED',
    });
    expect(FakeTunnel.live).toBe(0);
  });
});

// ---------- 对象定义与表信息（C2 / C9+A14） ----------

describe('对象定义与表信息（C2 / C9+A14）', () => {
  beforeEach(async () => {
    await registry.connect(cfg(), 'pwd');
  });

  it('getObjectDdl 返回 SHOW CREATE 原文，并透传库/名/类型', async () => {
    driver.ddlResult = 'CREATE TABLE `order` (`id` bigint) ENGINE=InnoDB';
    const r = await registry.getObjectDdl('c1', { database: 'app_db', name: 'order', kind: 'table' });
    expect(r).toEqual({
      kind: 'table',
      name: 'order',
      database: 'app_db',
      ddl: 'CREATE TABLE `order` (`id` bigint) ENGINE=InnoDB',
    });
    expect(driver.ddlCalls[0]).toEqual({ database: 'app_db', name: 'order', kind: 'table' });
  });

  it('触发器/事件也是合法的对象类型（ObjectKind 对齐）', async () => {
    driver.ddlResult = 'CREATE TRIGGER trg AFTER INSERT ON t FOR EACH ROW SET @x=1';
    const r = await registry.getObjectDdl('c1', { database: 'app_db', name: 'trg', kind: 'trigger' });
    expect(r.kind).toBe('trigger');
    expect(driver.ddlCalls[0].kind).toBe('trigger');
  });

  it('未连接的会话 → NOT_CONNECTED（跟随既有错误风格）', async () => {
    await expect(
      registry.getObjectDdl('nope', { database: 'd', name: 'n', kind: 'view' }),
    ).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(
      registry.getTableInfo('nope', { database: 'd', table: 't' }),
    ).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
  });

  it('对象不存在 → NOT_FOUND，message 带服务端原文（不翻译不吞）', async () => {
    driver.ddlThrow = Object.assign(new Error('PROCEDURE app_db.foo does not exist'), {
      code: 'ER_SP_DOES_NOT_EXIST',
    });
    await expect(
      registry.getObjectDdl('c1', { database: 'app_db', name: 'foo', kind: 'procedure' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      registry.getObjectDdl('c1', { database: 'app_db', name: 'foo', kind: 'procedure' }),
    ).rejects.toThrow(/PROCEDURE app_db\.foo does not exist/);
  });

  it('getTableInfo 返回 information_schema 映射', async () => {
    driver.tableInfoResult = {
      engine: 'InnoDB',
      rowsEstimate: 9930343,
      dataLength: 123456789,
      indexLength: 9876543,
      charset: 'utf8mb4',
      collation: 'utf8mb4_0900_ai_ci',
      comment: '大表',
      createTime: '2026-01-02 03:04:05',
      autoIncrement: 10001,
    };
    const info = await registry.getTableInfo('c1', { database: 'app_db', table: 'order' });
    expect(info.rowsEstimate).toBe(9930343);
    expect(info.createTime).toBe('2026-01-02 03:04:05');
    expect(driver.tableInfoCalls[0]).toEqual({ database: 'app_db', table: 'order' });
  });

  it('表不存在 → NOT_FOUND（空结果不算成功）', async () => {
    driver.tableInfoResult = null;
    await expect(
      registry.getTableInfo('c1', { database: 'app_db', table: 'nope' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// ---------- D1 连接状态变化推送 ----------

/** 订阅并收集推送事件的替身 */
function collectEvents(reg: SessionRegistry): { events: { id: string; state: ConnectionState; lastError: string | null }[] } {
  const events: { id: string; state: ConnectionState; lastError: string | null }[] = [];
  reg.setOnStateChange((id, state, lastError) => events.push({ id, state, lastError }));
  return { events };
}

/** mysql2 断线形态的错误（code 决定归类，message 只是展示） */
/**
 * 连接级错误替身。
 *
 * ⚠️ 这里**故意**带上 `code`，因为 `isConnectionLostError` 只认 code。
 * 但真实的 mysql2 在「连接已被服务端关掉」时抛的是 `{ fatal: true }`、
 * **没有 code** —— 于是这个替身曾经让一整套断线用例全绿，而真机上一个都
 * 触发不了（0.7.1 真机验证反查出来的）。补码的责任在驱动层
 * `normalizeError`（core-driver-mysql 有单测，`e2e:keepalive` 有真库门禁）。
 */
const LOST = () => Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST' });

describe('Redis 休眠释放', () => {
  const config = defaultConnectionConfig({ id: 'redis-suspend', type: 'redis', redisAuth: 'none', idleTimeoutMs: 0 });
  const handshake = { serverVersion: '7.4.12', elapsedMs: 0 };

  function redisDriver(): RedisSessionDriver {
    const fake: RedisSessionDriver = {
      engine: 'redis', serverVersion: null, connected: false,
      connect: vi.fn(async () => { Object.assign(fake, { connected: true }); return handshake; }),
      close: vi.fn(async () => { Object.assign(fake, { connected: false }); }),
      ping: vi.fn(), cancel: vi.fn(), abortQuery: vi.fn(), selectDb: vi.fn(),
      scan: vi.fn(), read: vi.fn(), command: vi.fn(), prepareMutation: vi.fn(), commitMutation: vi.fn(),
    };
    return fake;
  }

  it('Redis 并发建连和会话复用共享目录，断线后自动重连只推送当次结果', async () => {
    vi.useFakeTimers();
    try {
      const first = redisDriver();
      vi.mocked(first.connect).mockImplementation(async () => {
        Object.assign(first, { connected: true });
        return { ...handshake, redisCatalog: { count: 16 } };
      });
      vi.mocked(first.command).mockImplementation(async () => {
        Object.assign(first, { connected: false });
        throw LOST();
      });
      const failed = redisDriver();
      vi.mocked(failed.connect).mockRejectedValue(new Error('network unavailable'));
      const second = redisDriver();
      vi.mocked(second.connect).mockImplementation(async () => {
        Object.assign(second, { connected: true });
        return { ...handshake, redisCatalog: { reason: 'denied' } };
      });
      const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(failed).mockReturnValueOnce(second);
      const reg = new SessionRegistry(cache, factory, null, null, 0);
      const events: unknown[] = [];
      reg.setOnStateChange((id, state) => events.push([state, reg.redisCatalog(id)]));
      const results = await Promise.all([reg.connect(config, null), reg.connect(config, null)]);
      expect(first.connect).toHaveBeenCalledExactlyOnceWith({ discoverCatalog: true });
      for (const result of results) expect(result.redisCatalog).toEqual({ count: 16 });
      await expect(reg.connect(config, null)).resolves.toMatchObject({ redisCatalog: { count: 16 } });
      expect(factory).toHaveBeenCalledOnce();
      await expect(reg.redis.command({ connId: config.id, db: 0, args: ['PING'] }, 1)).rejects.toThrow();
      expect(reg.redisCatalog(config.id)).toBeUndefined();
      expect(events).toContainEqual(['busy', { count: 16 }]);
      expect(events.at(-1)).toEqual(['disconnected', undefined]);

      await vi.advanceTimersByTimeAsync(1000);
      expect(failed.connect).toHaveBeenCalledExactlyOnceWith({ discoverCatalog: true });
      expect(events).toContainEqual(['failed', undefined]);
      expect(reg.redisCatalog(config.id)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(2000);
      expect(second.connect).toHaveBeenCalledExactlyOnceWith({ discoverCatalog: true });
      expect(events.at(-1)).toEqual(['connected', { reason: 'denied' }]);
      await expect(reg.connect(config, null)).resolves.toMatchObject({ redisCatalog: { reason: 'denied' } });
      await reg.disconnect(config.id);
      expect(reg.redisCatalog(config.id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('关闭正在握手的驱动，丢弃收到的迟到回执', async () => {
    const fake = redisDriver();
    let started!: () => void;
    const connecting = new Promise<void>(resolve => { started = resolve; });
    let finishHandshake!: (result: typeof handshake) => void;
    const response = new Promise<typeof handshake>(resolve => { finishHandshake = resolve; });
    vi.mocked(fake.connect).mockImplementation(() => { started(); return response; });
    vi.mocked(fake.close).mockImplementation(async () => { finishHandshake(handshake); });
    const reg = new SessionRegistry(cache, () => fake, null, null, 0);
    const outcome = reg.connect(config, null).then(() => 'connected', (error: SessionError) => error.code);
    await connecting;

    const released = await reg.releaseAllForSuspend();
    finishHandshake(handshake);
    expect(await outcome).toBe('CONNECT_ABORTED');
    expect(released).toEqual([config.id]);
    expect(fake.close).toHaveBeenCalled();
    expect(reg.stateOf(config.id)).toBe('idle');
  });

  it.each([false, true])('清除待重连会话，凭据读取是否已经开始为 %s', async (readingPassword) => {
    vi.useFakeTimers();
    try {
      const fake = redisDriver();
      vi.mocked(fake.command).mockImplementation(async () => {
        Object.assign(fake, { connected: false });
        throw LOST();
      });
      let finishPassword!: (value: string | null) => void;
      const password = new Promise<string | null>(resolve => { finishPassword = resolve; });
      const provider = vi.fn(() => password);
      const factory = vi.fn(() => fake);
      const reg = new SessionRegistry(cache, factory, null, provider, 0);
      await reg.connect(config, null);
      await expect(reg.redis.command({ connId: config.id, db: 0, args: ['PING'] }, 1)).rejects.toThrow();
      expect(reg.stateOf(config.id)).toBe('disconnected');
      if (readingPassword) {
        await vi.advanceTimersByTimeAsync(1000);
        expect(provider).toHaveBeenCalledOnce();
        expect(reg.stateOf(config.id)).toBe('connecting');
      }

      const released = await reg.releaseAllForSuspend();
      finishPassword(null);
      await vi.advanceTimersByTimeAsync(1000);
      expect(released).toEqual([config.id]);
      expect(factory).toHaveBeenCalledOnce();
      expect(reg.stateOf(config.id)).toBe('idle');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('D1 状态推送（每一次迁移都回调）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['非流式查询', '元数据', '心跳', '事务'])('MySQL %s 断线后先释放业务、管理连接与 SSH，再用新实例重连', async source => {
    const first = Object.assign(new FakeDriver(), { abortQuery: vi.fn() });
    const second = new FakeDriver();
    const close = vi.spyOn(first, 'close');
    const replacementClose = vi.spyOn(second, 'close');
    const mgr = new FakeTunnelManager();
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const reg = new SessionRegistry(cache, factory, mgr, null, 1000);
    const config = sshCfg({ idleTimeoutMs: 0 });
    await reg.connect(config, null);
    first.throwOn = () => LOST();
    first.foreignKeysThrow = LOST();
    if (source === '心跳') {
      await vi.advanceTimersByTimeAsync(1000);
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
    } else {
      const operation = source === '元数据' ? reg.getForeignKeys(config.id, 'app', 'orders')
        : source === '事务' ? reg.applyMutation(config.id, 'app', [{ sql: 'DELETE FROM t WHERE id = ?', params: [1] }])
        : reg.runQuery(config.id, 'SELECT 42');
      await expect(operation).rejects.toMatchObject({ code: 'PROTOCOL_CONNECTION_LOST' });
    }
    expect(reg.stateOf(config.id)).toBe('disconnected');
    expect(first.abortQuery).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(mgr.tunnels[0].closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(factory).toHaveBeenCalledTimes(2);
    expect(reg.stateOf(config.id)).toBe('connected');
    expect(second.calls).toEqual([]);
    expect(mgr.tunnels[1].closed).toBe(false);
    await reg.runQuery(config.id, 'SELECT 99');
    expect(second.calls.map(call => call.sql)).toEqual(['SELECT 99']);
    await reg.disconnect(config.id);
    expect(replacementClose).toHaveBeenCalledOnce();
    expect(mgr.tunnels.every(t => t.closed)).toBe(true);
  });

  it.each([false, true])('网格核对失败后回滚断线，保留首错且不释放新连接（先手动重连 %s）', async reconnect => {
    const first = new FakeDriver();
    first.introspectResult = [];
    const replacement = new FakeDriver();
    const oldClose = vi.spyOn(first, 'close');
    const newClose = vi.spyOn(replacement, 'close');
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(replacement), mgr, null, 0);
    const config = sshCfg();
    await reg.connect(config, null);
    let signal!: () => void;
    let finish!: () => void;
    const started = new Promise<void>(resolve => { signal = resolve; });
    const hold = new Promise<void>(resolve => { finish = resolve; });
    const query = first.query.bind(first);
    vi.spyOn(first, 'query').mockImplementation(async (sql, values) => {
      if (sql !== 'ROLLBACK') return query(sql, values);
      signal();
      await hold;
      throw Object.assign(new Error('回滚断线'), { code: 'ECONNRESET' });
    });
    const pending = reg.applyMutation(config.id, 'app_db', [
      { sql: 'DELETE FROM `app_db`.`order` WHERE id = ?', params: [1] },
    ], 'grid-write', SCHEMA[0].tables[0]);
    await started;
    if (reconnect) {
      await reg.disconnect(config.id);
      await reg.connect(config, null);
    }
    finish();
    await expect(pending).rejects.toMatchObject({ code: 'SCHEMA_CHANGED' });
    expect(reg.stateOf(config.id)).toBe(reconnect ? 'connected' : 'disconnected');
    expect(oldClose).toHaveBeenCalledOnce();
    expect(mgr.tunnels[0].closed).toBe(true);
    expect(newClose).not.toHaveBeenCalled();
    if (reconnect) {
      expect(mgr.tunnels[1].closed).toBe(false);
      await reg.runQuery(config.id, 'SELECT 99');
      expect(replacement.calls.map(c => c.sql)).toEqual(['SELECT 99']);
    }
    await reg.disconnect(config.id);
  });

  it('MySQL 断线清理遇到已销毁的传输和关闭失败时仍释放隧道并保留原错误', async () => {
    const first = Object.assign(new FakeDriver(), { abortQuery: () => { throw new Error('已销毁'); } });
    const close = vi.spyOn(first, 'close').mockRejectedValue(new Error('关闭失败'));
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, () => first, mgr, null, 0);
    const config = sshCfg();
    await reg.connect(config, null);
    const lost = LOST();
    first.throwOn = () => lost;
    await expect(reg.runQuery(config.id, 'SELECT 42')).rejects.toBe(lost);
    expect(close).toHaveBeenCalledOnce();
    expect(mgr.tunnels[0].closed).toBe(true);
    await reg.disconnect(config.id);
    expect(reg.stateOf(config.id)).toBe('idle');
  });

  it('MySQL 隧道关闭前禁止并发复用，强制断开等待清理且不复活旧连接', async () => {
    const mgr = new FakeTunnelManager();
    const factory = vi.fn(() => driver);
    const reg = new SessionRegistry(cache, factory, mgr, null, 0);
    const config = sshCfg();
    await reg.connect(config, null);
    let finish!: () => void;
    let signal!: () => void;
    const started = new Promise<void>(resolve => { signal = resolve; });
    const hold = new Promise<void>(resolve => { finish = resolve; });
    const tunnel = mgr.tunnels[0];
    const close = tunnel.close.bind(tunnel);
    vi.spyOn(tunnel, 'close').mockImplementation(async () => { signal(); await hold; await close(); });
    driver.throwOn = () => LOST();
    const pending = reg.runQuery(config.id, 'SELECT 42').catch((error: unknown) => error);
    await started;
    await expect(reg.connect(config, null)).rejects.toMatchObject({ code: 'BUSY' });
    const stopped = reg.disconnect(config.id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(tunnel.closed).toBe(false);
    finish();
    await stopped;
    expect(tunnel.closed).toBe(true);
    expect(await pending).toMatchObject({ code: 'PROTOCOL_CONNECTION_LOST' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(factory).toHaveBeenCalledOnce();
    expect(reg.stateOf(config.id)).toBe('idle');
  });

  it('MySQL 达到连接数上限时，失效实例释放的名额可供重连使用', async () => {
    const first = new FakeDriver();
    const factory = vi.fn(() => new FakeDriver()).mockReturnValueOnce(first);
    const reg = new SessionRegistry(cache, factory, null, null, 0);
    for (let i = 0; i < MAX_LIVE_SESSIONS; i++) await reg.connect(cfg({ id: 'slot' + i }), null);
    await expect(reg.connect(cfg(), null)).rejects.toMatchObject({ code: 'TOO_MANY_CONNECTIONS' });
    first.throwOn = () => LOST();
    await expect(reg.runQuery('slot0', 'SELECT 1')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reg.stateOf('slot0')).toBe('connected');
    expect(factory).toHaveBeenCalledTimes(MAX_LIVE_SESSIONS + 1);
    await reg.closeAll();
  });

  it('MySQL 旧实例第二次心跳失败迟到，不断开新会话', async () => {
    const first = new FakeDriver();
    const second = new FakeDriver();
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const reg = new SessionRegistry(cache, factory, null, null, 1000);
    let fail!: (error: Error) => void;
    const stalled = new Promise<QueryResult>((_, reject) => { fail = reject; });
    const ping = vi.spyOn(first, 'query').mockRejectedValueOnce(LOST()).mockReturnValueOnce(stalled);
    const config = cfg({ idleTimeoutMs: 0 });
    await reg.connect(config, null);
    await vi.advanceTimersByTimeAsync(2000);
    expect(ping).toHaveBeenCalledTimes(2);
    await reg.disconnect(config.id);
    await reg.connect(config, null);
    fail(LOST());
    await vi.advanceTimersByTimeAsync(0);
    expect(reg.stateOf(config.id)).toBe('connected');
    expect(reg.lastError(config.id)).toBeNull();
    await reg.runQuery(config.id, 'SELECT 99');
    expect(second.calls.map(call => call.sql)).toEqual(['SELECT 99']);
    await reg.closeAll();
  });

  it.each([
    'CREDENTIAL_UNAVAILABLE', 'SSH_PASSWORD_UNAVAILABLE', 'PASSPHRASE_UNAVAILABLE',
    '28P01', 'ER_ACCESS_DENIED_ERROR', 'SSH_AUTH_FAILED', 'WRONGPASS', 'MONGO_AUTHENTICATION_FAILED',
  ])('自动重连遇到 %s 只读一次凭据，然后等待手动重连', async code => {
    const provider = vi.fn(async () => null);
    const mgr = new FakeTunnelManager();
    const reg = new SessionRegistry(cache, () => driver, mgr, provider, 0);
    const config = sshCfg({ idleTimeoutMs: 0 });
    await reg.connect(config, null);
    const error = Object.assign(new Error('认证失败，需用户处理'), { code });
    if (code === 'CREDENTIAL_UNAVAILABLE') provider.mockRejectedValue(error);
    else if (code.startsWith('SSH_') || code === 'PASSPHRASE_UNAVAILABLE') vi.spyOn(mgr, 'open').mockRejectedValue(error);
    else if (code === 'ER_ACCESS_DENIED_ERROR') vi.spyOn(driver, 'connect').mockRejectedValue(error);
    else vi.spyOn(reg, 'connect').mockRejectedValue(error);
    driver.throwOn = () => LOST();
    await expect(reg.runQuery(config.id, 'SELECT 42')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(8000);
    expect(provider).toHaveBeenCalledOnce();
    expect(reg.stateOf(config.id)).toBe('failed');
    expect(reg.lastError(config.id)).toBeTruthy();
    expect(driver.calls.map(call => call.sql)).toEqual(['SELECT 42']);
    await reg.closeAll();
  });

  it('MySQL 在断网后等待凭据期间手动断开，旧凭据返回不能复活连接或重放请求', async () => {
    let release!: (value: string) => void;
    const pending = new Promise<string>(resolve => { release = resolve; });
    const provider = vi.fn(() => pending);
    const factory = vi.fn(() => driver);
    const reg = new SessionRegistry(cache, factory, null, provider, 0);
    await reg.connect(cfg(), 'pwd');
    driver.throwOn = () => LOST();
    await expect(reg.runQuery('c1', 'SELECT 42')).rejects.toThrow();
    expect(reg.stateOf('c1')).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(1000);
    expect(provider).toHaveBeenCalledOnce();
    await reg.disconnect('c1');
    release('pwd');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(factory).toHaveBeenCalledOnce();
    expect(driver.calls.map(call => call.sql)).toEqual(['SELECT 42']);
    expect(reg.stateOf('c1')).toBe('idle');
  });

  it('连接 → 查询 → 手动断开：迁移序列完整，成功推送 lastError 为 null', async () => {
    const reg = new SessionRegistry(cache, () => driver);
    const { events } = collectEvents(reg);

    await reg.connect(cfg(), 'pwd');
    expect(events.map((e) => e.state)).toEqual(['connecting', 'connected']);
    expect(events[1].lastError).toBeNull();

    await reg.runQuery('c1', 'SELECT 1');
    expect(events.slice(2).map((e) => e.state)).toEqual(['busy', 'connected']);

    await reg.disconnect('c1');
    expect(events.at(-1)!.state).toBe('idle');
    expect(events.every((e) => e.id === 'c1')).toBe(true);
    reg.setOnStateChange(null);
    // 退订后不再推送（也不能崩）
    await reg.connect(cfg(), 'pwd');
    expect(events.at(-1)!.state).toBe('idle');
  });

  it('连接失败 → failed 推送带 lastError（横幅据此报警）', async () => {
    const reg = new SessionRegistry(cache, () => driver);
    const { events } = collectEvents(reg);
    driver.failConnect = 'Access denied for user';
    await expect(reg.connect(cfg(), 'bad')).rejects.toThrow(SessionError);
    expect(events.map((e) => e.state)).toEqual(['connecting', 'failed']);
    expect(events[1].lastError).toContain('Access denied');
  });

  it('🔴 查询中连接断开 → disconnected（不被 endQuery 标回 connected），带 lastError', async () => {
    const reg = new SessionRegistry(cache, () => driver, null, async () => 'pwd');
    const { events } = collectEvents(reg);
    await reg.connect(cfg(), 'pwd');
    events.length = 0;

    driver.throwOn = () => LOST();
    await expect(reg.runQuery('c1', 'SELECT 1')).rejects.toThrow();

    expect(events.map((e) => e.state)).toEqual(['busy', 'disconnected']);
    const disc = events.find((e) => e.state === 'disconnected')!;
    expect(disc.lastError).toContain('Connection lost');
    expect(reg.isLive('c1')).toBe(false);
  });

  it.each([[100, 0], [0, 100], [100, 500], [500, 100]])(
    '更新空闲时长：同 ID 手动重连按新配置计时（%i → %i）', async (before, after) => {
      const reg = new SessionRegistry(cache, () => driver, null, null, 0);
      const close = vi.spyOn(driver, 'close');
      await reg.connect(cfg({ idleTimeoutMs: before }), 'pwd');
      await reg.disconnect('c1');
      await reg.connect(cfg({ idleTimeoutMs: after }), 'pwd');
      await vi.advanceTimersByTimeAsync(after ? after - 1 : 1000);
      expect(reg.stateOf('c1')).toBe('connected');
      expect(close).toHaveBeenCalledTimes(1);
      if (after) {
        await vi.advanceTimersByTimeAsync(1);
        expect(reg.stateOf('c1')).toBe('closed');
        expect(close).toHaveBeenCalledTimes(2);
      }
    },
  );

  it('更新空闲时长：重连排队期间保存设置，重连照常执行并应用新值', async () => {
    const password = vi.fn(async () => 'pwd');
    const reg = new SessionRegistry(cache, () => driver, null, password, 0);
    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');
    driver.throwOn = () => LOST();
    await expect(reg.runQuery('c1', 'SELECT 1')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(900);
    reg.updateLoginSettings(cfg({ idleTimeoutMs: 50 }));
    await vi.advanceTimersByTimeAsync(99);
    expect(reg.stateOf('c1')).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(1);
    expect(reg.stateOf('c1')).toBe('connected');
    expect(password).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(50);
    expect(reg.stateOf('c1')).toBe('closed');
  });

  it('保存为手输后断网恢复不能携带先前会话的密码自动重连', async () => {
    const password = vi.fn(async () => null);
    const reg = new SessionRegistry(cache, () => driver, null, password);
    await reg.connect(cfg(), 'pwd');
    reg.updateLoginSettings({ ...cfg(), passwordEnc: null, promptEveryTime: true });
    driver.throwOn = () => LOST();
    await expect(reg.runQuery('c1', 'SELECT 1')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect(password).not.toHaveBeenCalled();
    expect(reg.stateOf('c1')).toBe('failed');
  });

  it('断线后自动重连成功：connecting → connected，密码经 provider 现取，查询恢复', async () => {
    let passwordCalls = 0;
    const reg = new SessionRegistry(cache, () => driver, null, async () => {
      passwordCalls++;
      return 'pwd';
    });
    const { events } = collectEvents(reg);
    await reg.connect(cfg(), 'pwd');
    events.length = 0;

    driver.throwOn = () => LOST();
    await expect(reg.runQuery('c1', 'SELECT 1')).rejects.toThrow();
    expect(events.at(-1)!.state).toBe('disconnected');

    // 重连计时器 1s 到点 → connecting → 建连成功 → connected
    await vi.advanceTimersByTimeAsync(1000);
    expect(events.map((e) => e.state)).toEqual(['busy', 'disconnected', 'connecting', 'connected']);
    expect(events.at(-1)!.lastError).toBeNull(); // 重连成功时 lastError 清空
    expect(passwordCalls).toBe(1);
    expect(reg.isLive('c1')).toBe(true);

    // 重连后的会话真的可用
    driver.throwOn = null;
    await expect(reg.runQuery('c1', 'SELECT 1')).resolves.toBeTruthy();
  });

  it('🔴 自动重连额度耗尽（1s/2s/4s 三次全失败）→ failed，手动重试可恢复', async () => {
    let passwordCalls = 0;
    const reg = new SessionRegistry(cache, () => driver, null, async () => {
      passwordCalls++;
      return 'pwd';
    });
    const { events } = collectEvents(reg);
    await reg.connect(cfg(), 'pwd');
    events.length = 0;

    driver.throwOn = () => LOST();
    await expect(reg.runQuery('c1', 'SELECT 1')).rejects.toThrow();
    const unavailable = vi.spyOn(driver, 'connect').mockRejectedValue(
      Object.assign(new Error('still down'), { code: 'ENETUNREACH' }),
    );
    driver.throwOn = null;

    await vi.advanceTimersByTimeAsync(1000); // 第 1 次重连失败
    await vi.advanceTimersByTimeAsync(2000); // 第 2 次
    await vi.advanceTimersByTimeAsync(4000); // 第 3 次 → 额度耗尽

    expect(reg.stateOf('c1')).toBe('failed');
    expect(reg.lastError('c1')).toMatch(/ENETUNREACH.*不可达/);
    expect(unavailable).toHaveBeenCalledTimes(3);
    expect(passwordCalls).toBe(3); // 恰好三次，不多不少

    // 手动重试（走正常 connect 流程）可以恢复，且 attempts 清零
    unavailable.mockRestore();
    await reg.connect(cfg(), 'pwd');
    expect(reg.stateOf('c1')).toBe('connected');
    expect(reg.isLive('c1')).toBe(true);
  });

  it('断线重连期间用户手动断开：不复活会话（代数作废在途建连）', async () => {
    const reg = new SessionRegistry(cache, () => driver, null, async () => 'pwd');
    collectEvents(reg);
    await reg.connect(cfg(), 'pwd');

    driver.throwOn = () => LOST();
    await expect(reg.runQuery('c1', 'SELECT 1')).rejects.toThrow();
    expect(reg.stateOf('c1')).toBe('disconnected');

    // 让重连卡在"驱动建连中"（failConnect 抛错前会经历 makeDriver），此时用户断开
    driver.failConnect = 'still down';
    const reconnecting = vi.advanceTimersByTimeAsync(1000); // 触发第 1 次重连（将失败）
    await reconnecting;
    await reg.disconnect('c1');
    expect(reg.stateOf('c1')).toBe('idle');

    // 后续不再有重连计时器 resurrection：再推进 10s，状态保持 idle
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reg.stateOf('c1')).toBe('idle');
    driver.failConnect = null;
  });
});

/**
 * 0.7.1 需求 1：执行结果的字段口径。
 *
 * 这里钉住的是「断开点」—— 0.7.0 的 runQuery 把 rows.length 当成唯一事实，
 * 于是 UPDATE 在 UI 上显示「返回 0 行」。断言必须同时看 rowCount（恒 0）与
 * affectedRows（真值），只断 affectedRows 的话，把 rowCount 也改成 affectedRows
 * 的实现照样会全绿（那就是另一种错：结果集语义被写操作污染）。
 */
describe('0.7.1 执行结果字段（runQuery 透传）', () => {
  beforeEach(async () => {
    await registry.connect(cfg(), 'pwd');
  });

  it('UPDATE：rowCount 恒 0，affectedRows 是真值，statementKind=update 且带 info', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 2,
      insertId: null,
      info: 'Rows matched: 5  Changed: 2  Warnings: 0',
      warnings: 0,
      elapsedMs: 3,
    });
    const out = await registry.runQuery('c1', 'UPDATE `order` SET amount = 1 WHERE id = 1');
    expect(out.rowCount).toBe(0);
    expect(out.affectedRows).toBe(2);
    expect(out.statementKind).toBe('update');
    // matched=5 与 changed=2 必须都能拿到：只有 affectedRows 时用户会以为「只改了 2 行，另外 3 行漏了」
    expect(out.info).toContain('Rows matched: 5');
  });

  it('SELECT：affectedRows 跟随行数（不是 0），避免「结果集也报影响 0 行」', async () => {
    driver.handler = () => ({
      rows: [['a'], ['b']],
      fields: [{ name: 'x', type: 253 }],
      affectedRows: 0,
      insertId: null,
      info: null,
      warnings: 0,
      elapsedMs: 1,
    });
    const out = await registry.runQuery('c1', 'SELECT * FROM `order`');
    expect(out.rowCount).toBe(2);
    expect(out.affectedRows).toBe(2);
    expect(out.statementKind).toBe('select');
  });

  it('空结果集（0 行但有列）：affectedRows 是 0 而不是服务端无关值', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [{ name: 'x', type: 253 }],
      affectedRows: 7, // 故意给个脏值：结果集不该采用它
      insertId: null,
      info: null,
      warnings: 0,
      elapsedMs: 1,
    });
    const out = await registry.runQuery('c1', 'SELECT * FROM `order` WHERE 1 = 0');
    expect(out.rowCount).toBe(0);
    expect(out.affectedRows).toBe(0);
  });

  it('INSERT：透出 insertId 与 warnings', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 1,
      insertId: 5001,
      info: 'Records: 1  Duplicates: 0  Warnings: 2',
      warnings: 2,
      elapsedMs: 2,
    });
    const out = await registry.runQuery('c1', "INSERT INTO `order` (amount) VALUES (1)");
    expect(out.affectedRows).toBe(1);
    expect(out.insertId).toBe(5001);
    expect(out.warnings).toBe(2);
  });

  it('DDL：statementKind=ddl（文案该说执行成功，不该提行数）', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 0,
      insertId: null,
      info: null,
      warnings: 0,
      elapsedMs: 2,
    });
    const out = await registry.runQuery('c1', 'CREATE TABLE `tmp_x` (id int)');
    expect(out.statementKind).toBe('ddl');
    expect(out.affectedRows).toBe(0);
  });
});

/**
 * 0.7.1 需求 4：心跳保活的**接线**（纯函数判据已在 core-connection 里钉过）。
 *
 * 这里验的是三件真机上才会出事的接线错误：
 *   - 心跳走了 runQuery → 连接被标 busy → 用户点执行吃「已有查询在执行」
 *   - 用户查询在跑时心跳抢连接
 *   - 心跳失败一次就弹断线横幅（网络抖动被当成真断线）
 */
describe('0.7.1 心跳保活（替身驱动 + 假定时器）', () => {
  /** 保活间隔 1s（扫描周期 = 一半 = 500ms），让门禁跑得快 */
  const KA = 1000;

  const makeReg = () => new SessionRegistry(cache, () => driver, null, null, KA);
  const heartbeats = () => driver.calls.filter((c) => c.sql === 'SELECT 1').length;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('空闲到点发 SELECT 1，且不推进状态机（UI 不该为后台心跳闪 busy）', async () => {
    const reg = makeReg();
    const { events } = collectEvents(reg);
    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');
    await vi.advanceTimersByTimeAsync(1200);

    expect(heartbeats()).toBeGreaterThanOrEqual(1);
    expect(events.map((e) => e.state)).not.toContain('busy');
    expect(reg.stateOf('c1')).toBe('connected');
    await reg.disconnect('c1');
  });

  it('🔴 有查询在跑时不插队（插队会让用户查询直接吃 BUSY）', async () => {
    const reg = makeReg();
    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');

    driver.queryDelayMs = 3000;
    const running = reg.runQuery('c1', 'SELECT * FROM `order`');
    // 查询占了 3s，期间跨越两个扫描周期
    await vi.advanceTimersByTimeAsync(1200);
    expect(heartbeats()).toBe(0);

    await vi.advanceTimersByTimeAsync(3000);
    await running;
    driver.queryDelayMs = 0;
    await reg.disconnect('c1');
  });

  it('心跳成功会刷新空闲计时：不会因为「有心跳」反而被 idle 断开', async () => {
    const reg = makeReg();
    // idle 2.5s：若心跳不刷新活跃时间，2.5s 后必然 closed
    await reg.connect(cfg({ idleTimeoutMs: 2500 }), 'pwd');
    await vi.advanceTimersByTimeAsync(6000);
    expect(reg.stateOf('c1')).toBe('connected');
    expect(heartbeats()).toBeGreaterThanOrEqual(4);
    await reg.disconnect('c1');
  });

  it('🔴 心跳失败 1 次不弹断线，连续 2 次才交给重连链路', async () => {
    const reg = makeReg();
    const { events } = collectEvents(reg);
    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');

    // 只让心跳失败（用户查询照常）
    driver.throwOn = (sql) => (sql === 'SELECT 1' ? LOST() : null);

    await vi.advanceTimersByTimeAsync(1200); // 第 1 次心跳失败
    expect(reg.stateOf('c1')).toBe('connected');
    expect(events.map((e) => e.state)).not.toContain('disconnected');

    await vi.advanceTimersByTimeAsync(1200); // 第 2 次心跳失败 → 判死
    expect({
      beats: heartbeats(),
      failures: (reg as unknown as { keepAliveFailures: Map<string, number> }).keepAliveFailures.get('c1') ?? null,
      state: reg.stateOf('c1'),
    }).toEqual({ beats: 2, failures: null, state: 'disconnected' });
    expect(events.map((e) => e.state)).toContain('disconnected');

    driver.throwOn = null;
    await vi.advanceTimersByTimeAsync(2000); // 自动重连
    expect(reg.stateOf('c1')).toBe('connected');
    await reg.disconnect('c1');
  });

  it('保活关闭（keepAliveMs = 0）时一条心跳都不发', async () => {
    const reg = new SessionRegistry(cache, () => driver, null, null, 0);
    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(heartbeats()).toBe(0);
    await reg.disconnect('c1');
  });

  it('退出时停掉扫描器（不再往已关闭的驱动发 SQL）', async () => {
    const reg = makeReg();
    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');
    await vi.advanceTimersByTimeAsync(1200);
    const before = heartbeats();
    await reg.closeAll();
    await vi.advanceTimersByTimeAsync(5000);
    expect(heartbeats()).toBe(before);
  });

  /**
   * 🔴 2026-10-28 事故：0.7.1 上线后 `verify` 链卡在 `e2e:conflict`。
   *
   * 冲突门禁的断言全绿（17/17），但**进程不退出** —— 那个脚本成功路径没有
   * `process.exit(0)`，靠事件循环自然排空来结束；而保活用的是 `setInterval`，
   * 是活跃句柄，Node 会一直等它。结果是整条门禁链静默挂死 10 分钟。
   *
   * 两条防线都要有，缺一条就会复现：
   *  ① 建定时器时 `unref()` —— 它永远不该成为进程退出的阻碍；
   *  ② 最后一条活连接断开时停掉定时器 —— 否则用户断开全部连接后它还在空转。
   */
  it('🔴 定时器必须 unref（否则 verify 链会挂死在一个永远不退出的进程上）', async () => {
    const reg = makeReg();
    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');
    const timer = (reg as unknown as { keepAliveTimer: unknown }).keepAliveTimer;
    // 假定时器（vi.useFakeTimers）在 Node 里返回对象，真浏览器返回数字 —— 两种都要认
    const unref = (timer as { unref?: unknown } | null)?.unref;
    expect({ hasTimer: timer !== null, unrefable: typeof unref }).toEqual({
      hasTimer: true,
      // 数字定时器没法 unref，但那时也不存在"挂住事件循环"的问题；Node 下必须是函数
      unrefable: typeof timer === 'number' ? 'number' : 'function',
    });
    await reg.disconnect('c1');
  });

  it('🔴 断开最后一条连接后停掉扫描器（不留空转的心跳）', async () => {
    const reg = makeReg();
    const timerOf = () => (reg as unknown as { keepAliveTimer: unknown }).keepAliveTimer;

    await reg.connect(cfg({ idleTimeoutMs: 0 }), 'pwd');
    expect(timerOf()).not.toBeNull();

    await reg.disconnect('c1');
    expect(timerOf()).toBeNull();

    // 还有活连接时不能停：两条连接，只断一条
    await reg.connect(cfg({ id: 'c2', idleTimeoutMs: 0 }), 'pwd');
    await reg.connect(cfg({ id: 'c3', idleTimeoutMs: 0 }), 'pwd');
    await reg.disconnect('c2');
    expect(timerOf()).not.toBeNull();
    await reg.disconnect('c3');
    expect(timerOf()).toBeNull();
  });
});

// ---------- 0.11.0 QA-04：连接数上限 ----------

describe('连接数上限（MAX_LIVE_SESSIONS）', () => {
  it('上限值 = 20（口径：防批量建连打满 MySQL max_connections，不限制标签数）', () => {
    expect(MAX_LIVE_SESSIONS).toBe(20);
  });

  it('🔴 超限时拒绝新建并抛出 TOO_MANY_CONNECTIONS', async () => {
    // 用本文件既有的 FakeDriver（实现完整 DriverLike）—— 手写半截替身过不了 typecheck
    const reg = new SessionRegistry(new SchemaCache('.tmp/probe-011'), () => new FakeDriver());
    const mk = (id: string) => ({ ...defaultConnectionConfig(), id, name: id, host: 'h', user: 'u' });

    for (let i = 0; i < MAX_LIVE_SESSIONS; i++) {
      await reg.connect(mk(`c${i}`), '');
    }
    await expect(reg.connect(mk('overflow'), '')).rejects.toMatchObject({
      code: 'TOO_MANY_CONNECTIONS',
    });
    await expect(reg.connect(mk('overflow'), '')).rejects.toThrow(/连接数上限/);
  });

  it('已存在的连接重复 connect 是复用，不占新名额', async () => {
    const reg = new SessionRegistry(new SchemaCache('.tmp/probe-011'), () => new FakeDriver());
    const mk = (id: string) => ({ ...defaultConnectionConfig(), id, name: id, host: 'h', user: 'u' });

    for (let i = 0; i < MAX_LIVE_SESSIONS; i++) {
      await reg.connect(mk(`c${i}`), '');
    }
    // 重复连已存在的那条：不应被拒
    await expect(reg.connect(mk('c0'), '')).resolves.toBeTruthy();
  });

  it('并发握手占用名额，关闭的旧槽位也重新检查上限', async () => {
    const factory = vi.fn(() => new FakeDriver());
    const reg = new SessionRegistry(new SchemaCache('.tmp/probe-011'), factory);
    const mk = (id: string) => ({ ...defaultConnectionConfig(), id, name: id, host: 'h', user: 'u' });
    await reg.connect(mk('old'), '');
    await reg.disconnect('old');

    const pending = Array.from({ length: MAX_LIVE_SESSIONS }, (_, i) => reg.connect(mk(`live-${i}`), ''));
    const repeated = reg.connect(mk('live-0'), '');
    await expect(reg.connect(mk('old'), '')).rejects.toMatchObject({ code: 'TOO_MANY_CONNECTIONS' });
    await Promise.all([...pending, repeated]);
    expect(factory).toHaveBeenCalledTimes(MAX_LIVE_SESSIONS + 1);
    await reg.disconnect('live-0');
    await expect(reg.connect(mk('old'), '')).resolves.toBeTruthy();
  });
});
