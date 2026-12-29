/**
 * IPC handler 测试 —— 用假的 ipcMain 收集 handler，直接调它们。
 *
 * 这里测的不是 Electron 本身，而是三条契约：
 *  1. 每个 handler 都返回 IpcResult —— 异常绝不冒到 ipcRenderer
 *     （冒过去渲染侧只能收到 "Error invoking remote method"，毫无信息量）
 *  2. 错误码可被渲染层区分（NOT_CONNECTED / READ_ONLY / NOT_FOUND ...）
 *  3. 查询无论成败都进历史（Q5：失败的才是最需要复用的）
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { createConnection as mysqlPeer } from 'mysql2';
import { MongoDriverError } from '@dbstudio/core-driver-mongodb';
import { toOpenTableFilter, type FilterModel } from '@dbstudio/core-filter';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * electron 替身。
 *
 * 🔴 为什么必须有：本文件测的 handler 里有两条真的会碰 electron API ——
 *    V21 的 checkForUpdate 要读 `app.isPackaged` / `app.getVersion()`，
 *    私钥选择要开 `dialog.showOpenDialog`。不替身的话前者直接 TypeError
 *    被 wrap 收敛成 INTERNAL（看起来像"handler 有 bug"，其实是测试环境缺件）。
 *
 * app.isPackaged = false 是**刻意选的口径**：它就是「开发态」，
 * 而 V21 的核心契约正是"开发态不联网、返回中文结论"。
 */
vi.mock('electron', () => ({
  app: { isPackaged: false, getVersion: () => '0.0.0-test', getPath: () => '/tmp' },
  // 无 GUI 会话里 showOpenDialog 弹不出来 —— 替身返回"用户取消"，
  // 与 ipc-handlers 里 try/catch 收敛成 null 的降级路径同口径
  dialog: {
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })),
    showMessageBox: vi.fn(async () => ({ response: 0 })),
  },
  BrowserWindow: { fromWebContents: (contents: { owner?: unknown }) => contents.owner ?? null },
}));

import { dialog } from 'electron';
import { registerIpcHandlers } from './ipc-handlers.js';
import { ConnectionStore } from './connection-store.js';
import { SessionRegistry, realDriverFactory, type DriverLike, type DriverFactory } from './session-registry.js';
import { EVENT_EXPORT, EVENT_SCRIPT, TransferManager, type ForkFn } from './transfer-manager.js';
import { WindowManager } from './window-manager.js';
import { registerCloseGuardIpc } from './window.js';
import { IPC, ERROR_CODES, EVENT_QUERY_PROGRESS } from '../shared/ipc-channels.js';
import { SchemaCache } from '@dbstudio/core-schema-cache';
import { HistoryStore } from '@dbstudio/core-history';
import { SecretStore, type SafeStorageLike } from '@dbstudio/core-secret';
import { defaultConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';
import type { DatabaseMeta, TableMeta } from '@dbstudio/core-schema-cache';
import type { QueryResult, QueryRowObserver, ForeignKeyMeta, ReferencedValueQuery, ReferencedValueLookup } from '@dbstudio/core-driver-mysql';

// ---------- 替身 ----------

class FakeSafeStorage implements SafeStorageLike {
  isEncryptionAvailable() {
    return true;
  }
  encryptString(plain: string) {
    return Buffer.from('s4lt:' + plain, 'utf8');
  }
  decryptString(enc: Buffer) {
    return Buffer.from(enc).toString('utf8').replace(/^s4lt:/, '');
  }
}

class FakeDriver implements DriverLike {
  connectionId = 7;
  serverVersion: string | null = null;
  /**
   * 记录所有到达驱动的 SQL。
   * V10 的结构校验断言靠它证明「被拒的语句一条都没执行」——
   * 只看返回的 IpcResult 不足以区分「前置拒绝」与「执行后失败」。
   */
  readonly calls: { sql: string; values: unknown[] }[] = [];
  handler: (sql: string) => QueryResult = () => ({
    rows: [],
    fields: [],
    affectedRows: 0,
    insertId: null, info: null, warnings: 0,
    elapsedMs: 1,
  });
  throwOn: ((sql: string) => string | null) | null = null;
  introspectResult: DatabaseMeta[] = [];
  gridDdl = 'CREATE TABLE `order` (id INT)';

  async connect() {
    this.serverVersion = '8.4.0-fake';
    return { serverVersion: '8.4.0-fake', elapsedMs: 2 };
  }
  async query(sql: string, _values: unknown[] = []): Promise<QueryResult> {
    this.calls.push({ sql, values: _values });
    const msg = this.throwOn?.(sql);
    if (msg) throw new Error(msg);
    if (sql.startsWith('SHOW CREATE TABLE ')) return {
      rows: [['order', this.gridDdl]], fields: [{ name: 'Table', type: 253 }, { name: 'Create Table', type: 253 }],
      affectedRows: 1, insertId: null, info: null, warnings: 0, elapsedMs: 1,
    };
    return this.handler(sql);
  }
  async introspect() {
    return this.introspectResult;
  }
  /** v0.6.0：刷新路径会先问可见库清单（本文件的测试不触达，按 introspectResult 作答） */
  async listDatabases() {
    return this.introspectResult.map((d) => d.name);
  }
  // C2/C9：DriverLike 扩展出的元数据能力（本文件的测试不触达，给空实现保编译）
  async showCreateObject(_database: string, _name: string, _kind: string): Promise<string> {
    return '';
  }
  async getTableInfo(_database: string, _table: string): Promise<null> {
    return null;
  }
  /**
   * V9：外键与候选值。
   * 🔴 这两个是**有测试触达**的（见「V9 外键导航 handler」段），
   * 所以做成可编程替身而不是空实现 —— 空实现会让「handler 是否正确透传/降级」
   * 测不出来，等于只测了编译通过。
   */
  foreignKeysResult: ForeignKeyMeta[] = [];
  foreignKeysThrow: Error | null = null;
  readonly foreignKeysCalls: { database: string; table: string }[] = [];
  referencedResult: ReferencedValueLookup = { items: [], truncated: false };
  readonly referencedCalls: ReferencedValueQuery[] = [];

  async listForeignKeys(database: string, table: string): Promise<ForeignKeyMeta[]> {
    this.foreignKeysCalls.push({ database, table });
    if (this.foreignKeysThrow) throw this.foreignKeysThrow;
    return this.foreignKeysResult;
  }

  async listReferencingForeignKeys(database: string, table: string) {
    this.foreignKeysCalls.push({ database, table });
    return [{ database: 'child_db', table: 'child', constraintName: 'fk_parent', columns: ['parent_id'], referencedColumns: ['id'] }];
  }
  async lookupReferencedValues(o: ReferencedValueQuery): Promise<ReferencedValueLookup> {
    this.referencedCalls.push(o);
    return this.referencedResult;
  }
  async cancel() {
    return true;
  }
  async close() {
    this.serverVersion = null;
  }
}

/** 假的 ipcMain：把 handler 收进 map，测试直接调 */
class FakeIpcMain {
  readonly handlers = new Map<string, (e: unknown, ...args: unknown[]) => unknown>();
  handle(channel: string, fn: (e: unknown, ...args: unknown[]) => unknown) {
    this.handlers.set(channel, fn);
  }
  /** 按通道调用，模拟渲染侧 invoke */
  call(channel: string, ...args: unknown[]): Promise<any> {
    const h = this.handlers.get(channel);
    if (!h) return Promise.reject(new Error(`No handler for ${channel}`));
    return Promise.resolve(h(null, ...args));
  }
}

let workerJobs: { payload: any; emit: (message: unknown) => void; kill: () => boolean; postMessage: (message: unknown) => void }[];

/**
 * 假窗口 —— 只实现 WindowManager 真正用到的那几个成员。
 *
 * ⚠️ 刻意用**真的 WindowManager** 而不是再写一个替身类：
 *    替身照着被测代码的假设实现，只会跟被测代码一起错。
 *    窗口上限（MAX_WINDOWS）这类判定必须被真的执行到才算测过。
 */
class FakeWin {
  destroyed = false;
  readonly sent: { channel: string; payload: unknown }[] = [];
  webContents = {
    send: (channel: string, payload: unknown) => this.sent.push({ channel, payload }),
  };
  isDestroyed() {
    return this.destroyed;
  }
  on(_evt: string, _cb: () => void) {}
  close() {
    this.destroyed = true;
  }
}

const TABLE: TableMeta = {
  name: 'order',
  kind: 'table',
  comment: null,
  estimatedRows: 100,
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
};

let dir: string;
let ipc: FakeIpcMain;
let driver: FakeDriver;
let connections: ConnectionStore;
let sessions: SessionRegistry;
let history: HistoryStore;
let pushed: { channel: string; payload: unknown }[] = [];
/** V23：真实 WindowManager + 可控的 createWindow 替身（记录被要求打开的初始标签） */
let windows: WindowManager;
let openedWindows: { initialTab: { connId: string; database: string; table: string } | null; title?: string }[];
let aliveWindows: FakeWin[];
let useRealDriver: boolean;

function cfg(over: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return defaultConnectionConfig({
    id: 'c1',
    name: 'test',
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    ...over,
  });
}

function factory(): DriverFactory {
  return (...args) => useRealDriver ? realDriverFactory(...args) : driver;
}

beforeEach(async () => {
  useRealDriver = false;
  dir = mkdtempSync(join(tmpdir(), 'dbstudio-ipc-'));
  driver = new FakeDriver();
  driver.introspectResult = [
    { name: 'app_db', charset: 'utf8mb4', collation: 'utf8mb4_general_ci', tables: [TABLE] },
  ];
  pushed = [];

  const secrets = new SecretStore(new FakeSafeStorage());
  await secrets.init();
  connections = new ConnectionStore(dir, secrets);
  sessions = new SessionRegistry(new SchemaCache(dir), factory());
  history = new HistoryStore(join(dir, 'history.db'));

  ipc = new FakeIpcMain();

  // V23：真 WindowManager（不是替身）—— 窗口上限、broadcast 范围都要真的执行到
  openedWindows = [];
  aliveWindows = [];
  windows = new WindowManager({
    here: '/fake/dist/main',
    createWindow: async (opts) => {
      openedWindows.push(opts);
      const w = new FakeWin();
      aliveWindows.push(w);
      return w as any;
    },
  });

  // 假 fork：worker 永远不会真的跑（这里测的是 handler 契约，不是导出本身）
  workerJobs = [];
  const fakeFork: ForkFn = () => {
    const job = {
      payload: null,
      emit: (_message: unknown) => {},
      kill: vi.fn(() => true),
      postMessage: vi.fn((payload: unknown) => Object.assign(job, { payload })),
    };
    workerJobs.push(job);
    return {
      kill: job.kill,
      on(event, listener) { if (event === 'message') job.emit = listener; },
      postMessage: job.postMessage,
    };
  };
  const transfers = new TransferManager({
    connections,
    sessions,
    getWindow: () => null,
    fork: fakeFork,
  });

  registerIpcHandlers({
    ipcMain: ipc as any,
    connections,
    sessions,
    history,
    secrets,
    transfers,
    getWindow: () => ({
      isDestroyed: () => false,
      webContents: { send: (ch: string, p: unknown) => pushed.push({ channel: ch, payload: p }) },
    }) as any,
    windows,
    makeDriver: factory(),
  });

  /**
   * 关闭询问通道（W 板块）。
   *
   * ⚠️ 必须在这里补上 —— 它由 registerCloseGuardIpc 注册（**全局一次**，
   *    不能放在 registerIpcHandlers 里：多窗口下每个窗口都会调
   *    installCloseGuard，但 ipcMain.handle 重复注册会抛
   *    "second handler"）。所以这里按真实 boot 顺序（main.ts）两个都调，
   *    「所有通道都注册了」才是对**实际启动组合**的断言，而不是对半个 boot。
   */
  registerCloseGuardIpc(ipc as any);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// ---------- 契约 ----------

describe('IPC handler 契约', () => {
  it('MongoDB 专用入口拒绝其他引擎、子框架与自由命令参数', async () => {
    await connections.save({ config: cfg(), promptEveryTime: true });
    const list = ipc.handlers.get('mongo:listDatabases');
    expect(list).toBeDefined();
    const mainFrame = {};
    const sender = Object.assign(new EventEmitter(), { id: 1, mainFrame, isDestroyed: () => false });
    expect(await list?.({ sender, senderFrame: {} }, { connId: 'c1' })).toMatchObject({
      ok: false, error: { code: ERROR_CODES.VALIDATION },
    });
    expect(await list?.({ sender, senderFrame: mainFrame }, { connId: 'c1' })).toMatchObject({
      ok: false, error: { code: ERROR_CODES.NOT_IMPLEMENTED },
    });
    const mongo = defaultConnectionConfig({ id: 'documents', name: 'MongoDB', type: 'mongodb', mongoAuth: 'none' });
    await connections.save({ config: mongo });
    expect(await list?.({ sender, senderFrame: mainFrame }, { connId: mongo.id, command: 'dropDatabase' })).toMatchObject({
      ok: false, error: { code: ERROR_CODES.VALIDATION },
    });
    for (const channel of [IPC.QUERY_RUN, IPC.MUTATION_APPLY, IPC.EXPORT_START, IPC.IMPORT_START, IPC.SCRIPT_START]) {
      expect(await ipc.call(channel, { connId: mongo.id, sql: 'SELECT 1' })).toMatchObject({
        ok: false, error: { code: ERROR_CODES.NOT_IMPLEMENTED },
      });
    }
    expect(driver.calls).toEqual([]);
  });

  it('Redis 必须走专用通道和正确的引擎，拒绝 SQL 与单次传输入口', async () => {
    await connections.save({ config: cfg(), promptEveryTime: true });
    const redis = defaultConnectionConfig({ id: 'kv', name: 'Redis', type: 'redis', redisAuth: 'none' });
    await connections.save({ config: redis });
    expect(await ipc.call(IPC.QUERY_RUN, { connId: redis.id, sql: 'SELECT 1' })).toMatchObject({
      ok: false, error: { code: ERROR_CODES.NOT_IMPLEMENTED },
    });
    expect(await ipc.call(IPC.EXPORT_START, { connId: redis.id })).toMatchObject({
      ok: false, error: { code: ERROR_CODES.NOT_IMPLEMENTED },
    });
    const invoke = ipc.handlers.get('redis:selectDb');
    expect(invoke).toBeDefined();
    const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false });
    expect(await invoke?.({ sender }, { connId: redis.id, db: 0 })).toMatchObject({
      ok: false, error: { code: ERROR_CODES.NOT_CONNECTED },
    });
    expect(await invoke?.({ sender }, { connId: 'c1', db: 0 })).toMatchObject({
      ok: false, error: { code: ERROR_CODES.NOT_IMPLEMENTED },
    });
    expect(driver.calls).toEqual([]);
  });

  it('所有声明的通道都注册了 handler（漏注册会在渲染侧静默失败）', () => {
    for (const ch of Object.values(IPC)) {
      expect(ipc.handlers.has(ch), `通道 ${ch} 未注册 handler`).toBe(true);
    }
  });

  it('🔴 handler 绝不抛异常，一律返回 IpcResult', async () => {
    // 故意制造各种失败：不存在的连接、未连接、非法 SQL
    const cases: Promise<any>[] = [
      ipc.call(IPC.CONN_CONNECT, { id: '不存在' }),
      ipc.call(IPC.SCHEMA_GET, '不存在'),
      ipc.call(IPC.QUERY_RUN, { connId: '不存在', sql: 'SELECT 1' }),
      ipc.call(IPC.MUTATION_APPLY, { connId: '不存在', database: 'd', statements: [] }),
      ipc.call(IPC.CONN_DELETE, '不存在'),
    ];
    const results = await Promise.all(cases);
    for (const r of results) {
      expect(r).toHaveProperty('ok');
      expect(typeof r.ok).toBe('boolean');
    }
  });

  it('未连接时查询返回 NOT_CONNECTED（渲染层据此提示"请先连接"）', async () => {
    const r = await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'SELECT 1' });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.NOT_CONNECTED);
  });

  it('连接不存在的 id 返回 NOT_FOUND', async () => {
    const r = await ipc.call(IPC.CONN_CONNECT, { id: 'nope' });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.NOT_FOUND);
  });
});

// ---------- 连接 ----------

describe('连接 handler', () => {
  it('CONN_CREATE 不能覆盖现有 PostgreSQL 目标，也不能让同 id 并发创建双双成功', async () => {
    const pg = cfg({ id: 'pg-once', type: 'postgresql', defaultDatabase: 'orders', postgres: { sslMode: 'disable' } });
    const create = (host: string) => ipc.call(IPC.CONN_CREATE, { config: { ...pg, host }, promptEveryTime: true });
    expect(await create('pg-original.example')).toMatchObject({ ok: true });
    expect(await create('other.example')).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(connections.get(pg.id)?.host).toBe('pg-original.example');

    pg.id = 'pg-race';
    const results = await Promise.all([create('pg-first.example'), create('pg-other.example')]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results.filter(result => !result.ok)).toEqual([expect.objectContaining({ error: expect.objectContaining({ code: 'VALIDATION' }) })]);
    expect(connections.get(pg.id)?.host).toBe(results.find(result => result.ok)?.data.host);
  });
  it('多窗口时连接可改名，但不可切换到不同目标', async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    windows.register(new FakeWin() as any);
    windows.register(new FakeWin() as any);
    expect((await ipc.call(IPC.CONN_UPDATE, { config: cfg({ name: '新名字' }) })).ok).toBe(true);
    expect(await ipc.call(IPC.CONN_UPDATE, { config: cfg({ host: 'db.example.com' }) })).toMatchObject({ ok: false, error: { code: ERROR_CODES.BUSY } });
    expect(connections.get('c1')).toMatchObject({ host: '127.0.0.1', name: '新名字' });
  });

  it('更新空闲时长：保存成功才调整在线计时，不重开驱动或切走活动库', async () => {
    vi.useFakeTimers();
    try {
      const connect = vi.spyOn(driver, 'connect');
      const close = vi.spyOn(driver, 'close');
      const original = await connections.save({ config: cfg({ idleTimeoutMs: 100 }), password: 'pwd' });
      expect(await ipc.call(IPC.CONN_CONNECT, { id: 'c1' })).toMatchObject({ ok: true });
      await sessions.runQuery('c1', 'SELECT 1', [], { database: 'app_db' });
      const update = (idleTimeoutMs: number, name = 'test') =>
        ipc.call(IPC.CONN_UPDATE, { config: cfg({ idleTimeoutMs, name }) });
      expect(await update(0)).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(200);
      expect(sessions.stateOf('c1')).toBe('connected');
      const result = await sessions.runQuery('c1', 'SELECT 2');
      expect(result.currentDatabase).toBe('app_db');
      expect(await update(100)).toMatchObject({ ok: true });
      await vi.advanceTimersByTimeAsync(90);
      expect(await update(0, '')).toMatchObject({ ok: false });
      expect(connections.get('c1')).toMatchObject({ idleTimeoutMs: 100, passwordEnc: original.passwordEnc });
      expect(connect).toHaveBeenCalledOnce();
      expect(close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10);
      expect(sessions.stateOf('c1')).toBe('closed');
      expect(close).toHaveBeenCalledOnce();
    } finally {
      await sessions.closeAll();
      vi.useRealTimers();
    }
  });

  it('换目标后断开驱动并丢弃旧快照，改名称保留当前会话', async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    expect((await ipc.call(IPC.CONN_CONNECT, { id: 'c1' })).ok).toBe(true);
    expect((await ipc.call(IPC.SCHEMA_REFRESH, 'c1')).ok).toBe(true);
    expect(sessions.snapshotInfo('c1')).not.toBeNull();
    expect((await ipc.call(IPC.CONN_UPDATE, { config: cfg({ name: '新名字' }) })).ok).toBe(true);
    expect(sessions.isLive('c1')).toBe(true);
    expect((await ipc.call(IPC.CONN_UPDATE, { config: cfg({ host: 'db.example.com' }) })).ok).toBe(true);
    expect(connections.get('c1')?.host).toBe('db.example.com');
    expect(sessions.isLive('c1')).toBe(false);
    expect(driver.serverVersion).toBeNull();
    expect(sessions.snapshotInfo('c1')).toBeNull();
  });

  it('旧快照删除失败时保留原目标、会话和磁盘快照', async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    expect((await ipc.call(IPC.CONN_CONNECT, { id: 'c1' })).ok).toBe(true);
    expect((await ipc.call(IPC.SCHEMA_REFRESH, 'c1')).ok).toBe(true);
    const cached = sessions.snapshotInfo('c1');
    expect(cached).not.toBeNull();
    const remove = vi.spyOn(SchemaCache.prototype, 'remove').mockImplementationOnce(() => { throw new Error('缓存目录不可写'); });
    try {
      expect(await ipc.call(IPC.CONN_UPDATE, { config: cfg({ host: 'db.example.com' }) })).toMatchObject({ ok: false });
      expect(connections.get('c1')?.host).toBe('127.0.0.1');
      expect(JSON.parse(readFileSync(connections.filePath, 'utf8')).connections[0].host).toBe('127.0.0.1');
      expect(sessions.isLive('c1')).toBe(true);
      expect(sessions.snapshotInfo('c1')).toEqual(cached);
    } finally {
      remove.mockRestore();
    }
  });

  it('connList 返回连接与状态', async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    const r = await ipc.call(IPC.CONN_LIST);
    expect(r.ok).toBe(true);
    expect(r.data.connections).toHaveLength(1);
    expect(r.data.states['c1'].state).toBe('idle');
  });

  it('🔴 connList 不泄露密码（明文和密文都不出主进程）', async () => {
    await connections.save({ config: cfg(), password: 'topsecret' });
    const r = await ipc.call(IPC.CONN_LIST);
    const raw = JSON.stringify(r);
    expect(raw).not.toContain('topsecret');
    // 密文同样不该出主进程：渲染层只需要知道"有没有存密码"
    expect(raw).not.toContain(Buffer.from('s4lt:topsecret').toString('base64'));
    // 但仍要能区分"已保存密码"与"未保存"
    expect(r.data.connections[0].passwordEnc).toBe('');
    expect(r.data.connections[0].promptEveryTime).toBe(false);
  });

  it('未保存密码的连接仍显示为 null（而非空串，语义要清楚）', async () => {
    await connections.save({ config: cfg(), password: 'x', promptEveryTime: true });
    const r = await ipc.call(IPC.CONN_LIST);
    expect(r.data.connections[0].passwordEnc).toBeNull();
    expect(r.data.connections[0].promptEveryTime).toBe(true);
  });

  it('🔴 connCreate 返回的也不含密文', async () => {
    const r = await ipc.call(IPC.CONN_CREATE, { config: cfg(), password: 'topsecret' });
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain(Buffer.from('s4lt:topsecret').toString('base64'));
    // 但确实存进去了
    expect(await connections.passwordFor('c1')).toBe('topsecret');
  });

  it('connConnect 成功并推送状态事件', async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    const r = await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
    expect(r.ok).toBe(true);
    expect(r.data.state).toBe('connected');
    expect(r.data.serverVersion).toBe('8.4.0-fake');
    expect(pushed.some((p) => p.channel === 'event:connState')).toBe(true);
  });

  it('promptEveryTime 连接未传密码 → 明确报错而不是拿空密码去试', async () => {
    await connections.save({ config: cfg(), password: 'x', promptEveryTime: true });
    const r = await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
    expect(r.ok).toBe(false);
    expect(r.error.message).toContain('每次手动输入密码');
  });

  it('connTest 失败时 ok=true 但带 message（测试失败是预期结果，不是 handler 异常）', async () => {
    driver.throwOn = () => null; // connect 正常
    const origConnect = driver.connect.bind(driver);
    driver.connect = async () => {
      throw new Error('Access denied');
    };
    const r = await ipc.call(IPC.CONN_TEST, { config: cfg(), password: 'bad' });
    expect(r.ok).toBe(true);
    expect(r.data.ok).toBe(false);
    expect(r.data.message).toContain('Access denied');
    driver.connect = origConnect;
  });

  it('connTest 成功返回服务端版本', async () => {
    const r = await ipc.call(IPC.CONN_TEST, { config: cfg(), password: 'pwd' });
    expect(r.ok).toBe(true);
    expect(r.data.ok).toBe(true);
    expect(r.data.serverVersion).toBe('8.4.0-fake');
  });

  function checkDiagnosis(test: any, saved: any, config: ConnectionConfig, pattern: RegExp) {
    expect(test).toMatchObject({ ok: true, data: { ok: false, message: expect.stringMatching(pattern) } });
    expect(saved).toMatchObject({ ok: false, error: { message: expect.stringMatching(pattern) } });
    expect(test.data.message).toContain(`耗时 ${test.data.elapsedMs} ms`);
    expect(saved.error.message).toMatch(/耗时 \d+ ms/);
    const withoutElapsed = (text: string) => text.replace(/耗时 \d+ ms/, '');
    expect(withoutElapsed(saved.error.message)).toBe(withoutElapsed(test.data.message));
    expect(sessions.lastError(config.id)).toBe(saved.error.message);
    expect(saved.error.message).not.toContain('fixture-only');
  }

  it.each(['mysql', 'postgresql', 'redis'] as const)('回环拒绝 %s 建连，测试和正式连接定位一致', async (type) => {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    await new Promise<void>(resolve => server.close(() => resolve()));
    if (!address || typeof address === 'string') throw new Error('回环端口不可用');
    useRealDriver = true;
    const config = cfg({ type, port: address.port,
      ...(type === 'redis' ? { redisAuth: 'password', user: '', ssl: cfg().ssl } : {}),
    });
    await connections.save({ config, password: 'fixture-only' });
    const test = await ipc.call(IPC.CONN_TEST, { config });
    const saved = await ipc.call(IPC.CONN_CONNECT, { id: config.id });
    checkDiagnosis(test, saved, config, /ECONNREFUSED.*拒绝.*端口/);
    expect(test.data.code).toBe('ECONNREFUSED');
    expect(saved.error.code).toBe(type === 'mysql' ? 'CONNECT_FAILED' : 'ECONNREFUSED');
    expect(test.data.message).not.toContain(config.host);
  });

  it.each([
    ['无首包', /业务连接.*等待首包.*ETIMEDOUT.*超时/],
    ['管理连接超时', /管理连接.*等待首包.*ETIMEDOUT.*超时/],
    ['握手中断', /业务连接.*握手.*PROTOCOL_CONNECTION_LOST.*中断/],
    ['TLS 协商失败', /业务连接.*TLS.*HANDSHAKE_NO_SSL_SUPPORT/],
    ['认证拒绝', /业务连接.*认证.*ER_ACCESS_DENIED_ERROR.*密码/],
  ] as const)('MySQL 回环故障定位与释放 · %s', async (scenario, pattern) => {
    useRealDriver = true;
    const sockets = new Set<Socket>();
    let connectionsSeen = 0;
    const server = createServer(socket => {
      sockets.add(socket);
      const id = ++connectionsSeen;
      // 旧驱动忽略定制超时，兜底关掉模拟服务，避免测试等待默认十秒。
      const stop = setTimeout(() => socket.destroy(), 1000);
      socket.once('close', () => { clearTimeout(stop); sockets.delete(socket); });
      if (scenario === '无首包' || (scenario === '管理连接超时' && id % 2 === 0)) return;
      if (scenario === '握手中断') {
        socket.end(Buffer.from([80, 0, 0, 0, 10]));
        return;
      }
      const peer = mysqlPeer({ stream: socket, isServer: true, connectTimeout: 0 });
      peer.on('error', () => {});
      peer.serverHandshake({
        protocolVersion: 10, serverVersion: '8.0.99', connectionId: id,
        statusFlags: 2, characterSet: 45, capabilityFlags: 0x88201,
        authCallback: (_reply: unknown, respond: (err: null, rejected?: object) => void) => {
          if (scenario === '认证拒绝') respond(null, { code: 1045, message: 'fixture-only' });
          else respond(null);
        },
      });
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('回环端口不可用');
      const config = cfg({ port: address.port, mysqlConnectTimeoutMs: 120,
        ssl: { ...cfg().ssl, enabled: scenario === 'TLS 协商失败' } });
      await connections.save({ config, password: 'fixture-only' });
      const test = await ipc.call(IPC.CONN_TEST, { config });
      const saved = await ipc.call(IPC.CONN_CONNECT, { id: config.id });
      checkDiagnosis(test, saved, config, pattern);
      expect(saved.error.code).toBe(scenario === '认证拒绝' ? 'ER_ACCESS_DENIED_ERROR' : 'CONNECT_FAILED');
      if (scenario === '无首包' || scenario === '管理连接超时') {
        expect(test.data.elapsedMs).toBeGreaterThanOrEqual(100);
        expect(test.data.code).toBe('ETIMEDOUT');
      }
      expect(connectionsSeen).toBe(scenario === '管理连接超时' ? 4 : 2);
      await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 500 });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('首次连接网络不可达后只在手动重试时重新建连，保留凭据且错误不泄露连接串', async () => {
    const config = cfg();
    await connections.save({ config, password: 'fixture-only' });
    const connect = vi.spyOn(driver, 'connect').mockRejectedValueOnce(Object.assign(
      new Error('mysql://fixture-only@internal.invalid'), { code: 'ENETUNREACH' },
    ));
    const failed = await ipc.call(IPC.CONN_CONNECT, { id: config.id });
    expect(failed.error.message).toMatch(/ENETUNREACH.*不可达.*VPN/);
    expect(failed.error.message).not.toContain('fixture-only');
    expect(sessions.stateOf(config.id)).toBe('failed');
    expect(connect).toHaveBeenCalledOnce();
    expect(await connections.passwordFor(config.id)).toBe('fixture-only');
    expect(await ipc.call(IPC.CONN_CONNECT, { id: config.id })).toMatchObject({ ok: true });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(driver.calls).toEqual([]);
  });

  it('诊断忽略未知驱动字段，不能把原始连接串伪装成阶段传给渲染层', async () => {
    vi.spyOn(driver, 'connect').mockRejectedValueOnce(Object.assign(new Error('fixture-only'), {
      connectionStage: 'mysql://fixture-only@internal.invalid', code: 'UNKNOWN',
    }));
    const test = await ipc.call(IPC.CONN_TEST, { config: cfg(), password: 'fixture-only' });
    expect(test.data.message).toMatch(/^业务连接.*CONNECT_FAILED/);
    expect(test.data.message).not.toContain('fixture-only');
  });

  it('MongoDB 保留驱动错误类别和原生错误码，定位网络与认证失败', async () => {
    const config = cfg({ type: 'mongodb', mongoAuth: 'password' });
    await connections.save({ config, password: 'fixture-only' });
    for (const [code, native, pattern] of [
      ['MONGO_DISCONNECTED', 'ENOTFOUND', /DNS.*ENOTFOUND.*域名/],
      ['MONGO_AUTHENTICATION_FAILED', 18, /认证.*18.*密码/],
    ] as const) {
      vi.spyOn(driver, 'connect').mockRejectedValue(new MongoDriverError(code, 'MongoDB 测试', false, native));
      const test = await ipc.call(IPC.CONN_TEST, { config });
      const saved = await ipc.call(IPC.CONN_CONNECT, { id: config.id });
      checkDiagnosis(test, saved, config, pattern);
      expect(test.data.code).toBe(code);
      expect(saved.error.code).toBe(code);
    }
  });

  it('MySQL 超时保存重开后仍生效，传输 worker 与交互连接使用同一设置', async () => {
    const config = cfg({ mysqlConnectTimeoutMs: 3210 });
    await connections.save({ config, password: 'fixture-only' });
    const secrets = new SecretStore(new FakeSafeStorage());
    await secrets.init();
    const reopened = new ConnectionStore(dir, secrets);
    expect(reopened.get(config.id)?.mysqlConnectTimeoutMs).toBe(3210);
    expect(await ipc.call(IPC.CONN_CONNECT, { id: config.id })).toMatchObject({ ok: true });
    const res = await ipc.call(IPC.EXPORT_START, {
      connId: config.id, format: 'csv', outputPath: join(dir, 'query.csv'), database: 'app_db',
      table: 'orders', sql: 'SELECT 1',
    });
    expect(res.ok).toBe(true);
    expect(workerJobs.at(-1)!.payload.connection.connectTimeout).toBe(3210);
    await ipc.call(IPC.EXPORT_CANCEL, res.data.jobId);
  });

  it.each(['连接', '测试', '导出'])('%s 等待解密时同一连接密码被替换，放弃原请求', async (action) => {
    const config = cfg();
    await connections.save({ config, password: 'old' });
    if (action === '导出') expect(await ipc.call(IPC.CONN_CONNECT, { id: config.id })).toMatchObject({ ok: true });
    const dial = vi.spyOn(driver, 'connect');
    vi.spyOn(connections, 'passwordFor').mockImplementationOnce(async () => {
      await connections.save({ config, password: 'new' });
      return 'old';
    });
    if (action === '连接') {
      const result = await ipc.call(IPC.CONN_CONNECT, { id: config.id });
      expect(result).toMatchObject({ ok: false, error: { code: 'BUSY' } });
      expect(dial).not.toHaveBeenCalled();
    } else if (action === '测试') {
      const result = await ipc.call(IPC.CONN_TEST, { config });
      expect(result).toMatchObject({ ok: true, data: { ok: false, code: 'BUSY' } });
      expect(dial).not.toHaveBeenCalled();
    } else {
      const result = await ipc.call(IPC.EXPORT_START, {
        connId: config.id, format: 'csv', outputPath: join(dir, 'query.csv'), database: 'app_db',
        table: 'orders', sql: 'SELECT 1',
      });
      expect(result).toMatchObject({ ok: false, error: { code: 'BUSY' } });
      expect(workerJobs).toHaveLength(0);
    }
  });

  async function checkHandshake(
    options: Partial<ConnectionConfig>,
    respond: (socket: Socket, request: Buffer) => void,
    expected: { code: string; message: RegExp },
  ) {
    useRealDriver = true;
    const sockets = new Set<Socket>();
    const handshakes: Buffer[] = [];
    const server = createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      socket.once('data', request => {
        handshakes.push(request);
        respond(socket, request);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试监听地址不可用');
    const config = cfg({ ...options, port: address.port });
    const password = config.redisAuth === 'none' ? undefined : 'fixture-only';
    try {
      const test = await ipc.call(IPC.CONN_TEST, { config, password });
      expect(test).toMatchObject({ ok: true, data: { ok: false, code: expected.code, message: expect.stringMatching(expected.message) } });
      expect(test.data.message).not.toContain('fixture-only');
      expect(connections.get(config.id)).toBeNull();
      await connections.save({ config, password });
      const saved = await ipc.call(IPC.CONN_CONNECT, { id: config.id });
      expect(saved).toMatchObject({ ok: false, error: { code: expected.code } });
      checkDiagnosis(test, saved, config, expected.message);
      expect(handshakes).toHaveLength(2);
      return test.data.message as string;
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }

  it('PostgreSQL SSLRequest 收到 N 时提示核对 TLS 服务端口及可信本地明文配置', async () => {
    const message = await checkHandshake({ type: 'postgresql', postgres: { sslMode: 'verify-full' } }, (socket, request) => {
      expect(request.equals(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]))).toBe(true);
      socket.write('N');
    }, { code: 'POSTGRES_ERROR', message: /不支持 TLS.*可信本地.*传输加密.*关闭（disable）/ });
    expect(message).toContain('业务连接');
  });

  it('PostgreSQL 初始库不存在时保留 SQLSTATE 并解释留空行为', async () => {
    await checkHandshake({ type: 'postgresql', defaultDatabase: '', postgres: { sslMode: 'disable' } }, (socket, request) => {
      expect(request.includes(Buffer.from('database\0root\0'))).toBe(true);
      const body = Buffer.from('SFATAL\0C3D000\0Mfixture-only\0\0');
      const header = Buffer.from([0x45, 0, 0, 0, 0]);
      header.writeUInt32BE(body.length + 4, 1);
      socket.end(Buffer.concat([header, body]));
    }, { code: '3D000', message: /「默认数据库」留空.*用户名同名.*postgres/ });
  });

  it('Redis 回环实测仅正式握手发现目录，连接、复用、推送与列表一致，IPC 拒绝 CONFIG', async () => {
    useRealDriver = true;
    const commands: string[][] = [];
    const server = createServer(socket => {
      // 本例只接收无二进制参数的 RESP2 握手命令，兼容 CLIENT 帧合包。
      let pending = '';
      socket.on('data', chunk => {
        pending += chunk.toString();
        const lines = pending.split('\r\n');
        while (lines.length > 1) {
          const length = Number(lines[0].slice(1)) * 2 + 1;
          if (length >= lines.length) break;
          const args = lines.splice(0, length).filter((_, index) => index > 0 && index % 2 === 0);
          if (args[0] !== 'CLIENT') commands.push(args);
          if (args[0] === 'INFO') socket.write('+redis_version:7.4.12\r\n');
          else if (args[0] === 'CONFIG') socket.write('*2\r\n$9\r\ndatabases\r\n$2\r\n16\r\n');
          else socket.write('+OK\r\n');
        }
        pending = lines.join('\r\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试监听地址不可用');
    const config = cfg({
      type: 'redis', user: '', port: address.port, redisAuth: 'none', ssl: cfg().ssl, redisDb: 3, redisDbCount: 8,
    });
    try {
      const test = await ipc.call(IPC.CONN_TEST, { config });
      expect(test).toMatchObject({ ok: true, data: { ok: true } });
      expect(test.data.redisCatalog).toBeUndefined();
      expect(commands).toEqual([['INFO', 'server'], ['SELECT', '3']]);
      commands.length = 0;
      await connections.save({ config });
      const live = { state: 'connected', redisCatalog: { count: 16 } };
      for (let i = 0; i < 2; i++) {
        expect(await ipc.call(IPC.CONN_CONNECT, { id: config.id })).toMatchObject({ ok: true, data: live });
        expect(pushed.at(-1)).toMatchObject({ channel: 'event:connState', payload: { ...live, id: config.id } });
      }
      const listed = await ipc.call(IPC.CONN_LIST);
      expect(listed.data.states[config.id]).toMatchObject(live);
      expect(listed.data.connections[0].redisDbCount).toBe(8);
      const sender = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false });
      const invoke = ipc.handlers.get(IPC.REDIS_RUN_COMMAND)!;
      expect(await invoke({ sender }, { connId: config.id, db: 1, args: ['CONFIG', 'GET', 'databases'] }))
        .toMatchObject({ ok: false, error: { code: 'REDIS_INVALID_COMMAND' } });
      expect(commands).toEqual([['INFO', 'server'], ['SELECT', '3'], ['CONFIG', 'GET', 'databases']]);
      await ipc.call(IPC.CONN_DISCONNECT, config.id);
      expect((await ipc.call(IPC.CONN_LIST)).data.states[config.id].redisCatalog).toBeUndefined();
    } finally {
      await sessions.disconnect(config.id);
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('Redis TLS 握手收到明文时保留握手错误码并提示核对端口协议', async () => {
    await checkHandshake({ type: 'redis', redisAuth: 'none', user: '', ssl: { ...cfg().ssl, enabled: true } },
      (socket, request) => {
        expect(request[0]).toBe(0x16);
        socket.end('-ERR Protocol error\r\n');
      }, { code: 'ERR_SSL_WRONG_VERSION_NUMBER', message: /TLS 握手失败.*核对.*端口.*TLS/ });
  });

  it('Redis 仅密码认证被拒时保留 WRONGPASS 并说明 ACL 用户应选择的模式', async () => {
    const message = await checkHandshake({
      type: 'redis', redisAuth: 'password', user: '', ssl: { ...cfg().ssl, enabled: false },
    }, (socket, request) => {
      expect(request.toString().startsWith('*2\r\n$4\r\nAUTH\r\n')).toBe(true);
      socket.write('-WRONGPASS fixture-only\r\n+OK\r\n+OK\r\n');
    }, { code: 'WRONGPASS', message: /仅密码.*default.*ACL 用户名与密码/ });
    expect(message).not.toContain('TLS');
  });

  it('测试连接不会把旧凭据自动发送给编辑后的数据库地址或 SSH 跳板', async () => {
    const config = cfg();
    config.ssh = { ...config.ssh, enabled: true, host: 'old-jump', user: 'ssh-user', authType: 'password' };
    await connections.save({ config, password: 'old-db', sshPassword: 'old-ssh' });
    const dial = vi.spyOn(sessions, 'makeTestDriver');
    const sameTarget = await ipc.call(IPC.CONN_TEST, { config });
    expect(sameTarget).toMatchObject({ ok: true, data: { ok: true } });
    expect(dial.mock.calls.at(-1)?.slice(1)).toEqual(['old-db', { sshPassword: 'old-ssh', passphrase: null }]);
    dial.mockClear();

    const changed = { ...config, ssh: { ...config.ssh, host: 'new-jump' } };
    const missingSsh = await ipc.call(IPC.CONN_TEST, { config: changed, password: 'new-db' });
    expect(missingSsh).toMatchObject({ ok: true, data: { ok: false } });
    expect(dial).not.toHaveBeenCalled();
    const missingDb = await ipc.call(IPC.CONN_TEST, { config: { ...config, host: 'other-db' } });
    expect(missingDb).toMatchObject({ ok: true, data: { ok: false } });
    expect(dial).not.toHaveBeenCalled();

    expect(await ipc.call(IPC.CONN_TEST, { config: changed, password: 'new-db', sshPassword: 'new-ssh' }))
      .toMatchObject({ ok: true, data: { ok: true } });
    expect(dial.mock.calls.at(-1)?.slice(1)).toEqual(['new-db', { sshPassword: 'new-ssh', passphrase: null }]);
  });

  it('connDelete 会先断开活动连接', async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
    const r = await ipc.call(IPC.CONN_DELETE, 'c1');
    expect(r.ok).toBe(true);
    expect(r.data).toBe(true);
    expect(connections.get('c1')).toBeNull();
  });
});

it('文件选择跟随发起 IPC 的窗口', async () => {
  vi.mocked(dialog.showOpenDialog).mockClear();
  const owner = new FakeWin();
  const result = await ipc.handlers.get(IPC.SQL_FILE_PICK)?.({ sender: { owner } });
  expect(result).toEqual({ ok: true, data: null });
  expect(dialog.showOpenDialog).toHaveBeenCalledWith(owner, expect.objectContaining({ title: '打开 SQL 文件' }));
});

it('默认清空查询历史时保留星标，明确指定后可清空全部', async () => {
  const row = { connectionId: 'c1', database: null, success: true, error: null, durationMs: 1, rowCount: 1, executedAt: Date.now() };
  history.addHistory({ ...row, sql: 'SELECT 1' });
  history.addHistory({ ...row, sql: 'SELECT 2' });
  const favorite = history.listHistory('c1').find((entry) => entry.sql === 'SELECT 2')!;
  history.setStarred(favorite.id!, true);
  expect(await ipc.call(IPC.HISTORY_CLEAR, { connId: 'c1' })).toEqual({ ok: true, data: 1 });
  expect(history.listHistory('c1').map((entry) => entry.sql)).toEqual(['SELECT 2']);
  expect(await ipc.call(IPC.HISTORY_CLEAR, { connId: 'c1', includeStarred: true })).toEqual({ ok: true, data: 1 });
  expect(history.listHistory('c1')).toEqual([]);
});

it('表维护回执的 Error 行让执行和历史一起标记失败', async () => {
  await connections.save({ config: cfg(), password: 'pwd' });
  await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
  driver.handler = () => ({
    rows: [['app_db.order', 'check', 'Error', 'Table is corrupt']],
    fields: ['Table', 'Op', 'Msg_type', 'Msg_text'].map((name) => ({ name, type: 253 })),
    affectedRows: 0, insertId: null, info: null, warnings: 0, elapsedMs: 1,
  });
  const reply = await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'CHECK TABLE `app_db`.`order`' });
  expect(reply).toMatchObject({ ok: false, error: { message: 'Table is corrupt' } });
  expect(history.listHistory('c1')[0]).toMatchObject({ success: false, error: 'Table is corrupt' });
});

// ---------- 查询与历史 ----------

describe('查询与历史', () => {
  beforeEach(async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
  });

  it('queryRun 返回列式载荷', async () => {
    driver.handler = () => ({
      rows: [
        ['1', 'a'],
        ['2', null],
      ],
      fields: [
        { name: 'id', type: 8 },
        { name: 'title', type: 253 },
      ],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 3,
    });
    const r = await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'SELECT * FROM `order`' });
    expect(r.ok).toBe(true);
    expect(r.data.payload.rowCount).toBe(2);
    expect(r.data.rowCount).toBe(2);
  });

  it('查询预览只发送到原请求窗口，且早于执行完成', async () => {
    let finish!: () => void;
    const end = new Promise<void>((resolve) => { finish = resolve; });
    Object.assign(driver, {
      queryRows: async (_sql: string, _params: unknown[], stream: QueryRowObserver) => {
        stream.onFields([{ name: 'id', type: 8 }]);
        for (let row = 0; row < 135; row++) stream.onRow([row]);
        await end;
      },
    });
    const send = vi.fn();
    const pending = ipc.handlers.get(IPC.QUERY_RUN)!({ sender: { isDestroyed: () => false, send } }, {
      connId: 'c1', sql: 'SELECT id FROM `order`', queryId: 'query', progressId: 'statement',
    });
    try {
      expect(send).toHaveBeenCalledExactlyOnceWith(EVENT_QUERY_PROGRESS, expect.objectContaining({
        queryId: 'query', progressId: 'statement', loadedRows: 128, payload: expect.objectContaining({ rowCount: 128 }),
      }));
      expect(pushed.some((event) => event.channel === EVENT_QUERY_PROGRESS)).toBe(false);
      expect(history.listHistory('c1', 10)).toHaveLength(0);
    } finally {
      finish();
    }
    expect(await pending).toMatchObject({ ok: true, data: { rowCount: 135 } });
    expect(history.listHistory('c1', 10)).toHaveLength(1);
  });

  it('🔴 查询失败也要进历史（Q5：失败的才是最需要复用的）', async () => {
    driver.throwOn = () => 'You have an error in your SQL syntax';
    const r = await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'SELEKT 1' });
    expect(r.ok).toBe(false);

    const list = history.listHistory('c1', 10);
    expect(list).toHaveLength(1);
    expect(list[0].sql).toBe('SELEKT 1');
    expect(list[0].success).toBe(false);
    expect(list[0].error).toContain('SQL syntax');
  });

  it('驱动正常返回的已取消查询不能记为执行成功', async () => {
    const queryId = 'cancel-before-return';
    const pending = ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'SELECT SLEEP(10)', queryId });
    expect(await ipc.call(IPC.QUERY_CANCEL, queryId)).toMatchObject({ ok: true, data: true });
    expect(await pending).toMatchObject({ ok: true, data: { cancelled: true } });
    expect(history.listHistory('c1', 1)[0]).toMatchObject({ success: false, error: '已取消' });
  });

  it('成功的查询进历史并记录行数与耗时', async () => {
    driver.handler = () => ({
      rows: [['1']],
      fields: [{ name: 'id', type: 8 }],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 5,
    });
    await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'SELECT id FROM `order`' });
    const list = history.listHistory('c1', 10);
    expect(list[0].success).toBe(true);
    expect(list[0].rowCount).toBe(1);
    expect(list[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  /**
   * 0.7.1 需求 1（T06）：历史里的行数口径。
   *
   * 🔴 反例值很明确：旧实现把 `rowCount`（写操作恒 0）写进历史，
   *    于是「我刚才到底改了几行」在历史面板里永远是 0。
   */
  it('0.7.1 UPDATE 进历史记的是影响行数，不是 0', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 4,
      insertId: null,
      info: 'Rows matched: 4  Changed: 4  Warnings: 0',
      warnings: 0,
      elapsedMs: 2,
    });
    const r = await ipc.call(IPC.QUERY_RUN, {
      connId: 'c1',
      sql: 'UPDATE `order` SET title = "x" WHERE id > 0',
    });
    expect(r.ok).toBe(true);
    expect(r.data.affectedRows).toBe(4);
    expect(r.data.statementKind).toBe('update');

    const list = history.listHistory('c1', 10);
    expect(list[0].sql).toContain('UPDATE');
    expect(list[0].rowCount).toBe(4);
  });

  it('queryOpenTable 走 buildOpenTableSql（带 LIMIT 与服务端排序）', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [{ name: 'id', type: 8 }],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    const r = await ipc.call(IPC.QUERY_OPEN_TABLE, {
      connId: 'c1',
      database: 'app_db',
      table: 'order',
      limit: 10,
      orderBy: [{ column: 'id', direction: 'ASC' }],
    });
    expect(r.ok).toBe(true);
    expect(r.data.truncated).toBe(false);
  });

  describe('只读表格正则筛选', () => {
    const target = { connId: 'c1', database: 'app_db', table: 'order' };
    const pattern = "^O'Reilly\\?中文$";
    const filter: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
      { id: 'n', column: 'id', operator: 'gt', value: '42' },
      { id: 'r', column: 'title', operator: 'regexp', value: pattern },
    ] }] };
    const from = ' FROM `app_db`.`order` WHERE (`id` > ? AND `title` REGEXP CONCAT(?))';

    beforeEach(async () => {
      expect((await ipc.call(IPC.CONN_UPDATE, { config: cfg({ readOnly: true }) })).ok).toBe(true);
      driver.handler = () => ({
        rows: [['3']], fields: [{ name: 'n', type: 8 }], elapsedMs: 1,
        affectedRows: 0, insertId: null, info: null, warnings: 0,
      });
    });

    it('会话临时表不能经目录筛选或计数显示，定义原文不进入回执或历史', async () => {
      driver.gridDdl = 'CREATE TEMPORARY TABLE `order` (do_not_echo INT)';
      const open = await ipc.call(IPC.QUERY_OPEN_TABLE, { ...target, where: '`id` > ?', whereParams: [3] });
      const count = await ipc.call(IPC.QUERY_COUNT_TABLE, { ...target, filter, queryId: 'count-temporary' });
      for (const result of [open, count]) {
        expect(result).toMatchObject({ ok: false, error: { code: 'SCHEMA_CHANGED', message: expect.stringContaining('临时表') } });
        expect(JSON.stringify(result)).not.toContain('do_not_echo');
      }
      expect(driver.calls.map(call => call.sql)).toEqual(Array(2).fill('SHOW CREATE TABLE `app_db`.`order`'));
      expect(history.listHistory('c1', 10)).toEqual([]);
    });

    it('原样交给只读守卫，查询的筛选参数先于分页参数且只发一次', async () => {
      const built = toOpenTableFilter(filter)!;
      const result = await ipc.call(IPC.QUERY_OPEN_TABLE, {
        ...target, where: built.where, whereParams: built.params, limit: 10, offset: 2,
      });
      expect(result).toMatchObject({ ok: true, data: { rowCount: 1 } });
      expect(driver.calls.filter(c => c.sql.startsWith('SELECT'))).toEqual([
        { sql: 'SELECT *' + from + ' LIMIT ? OFFSET ?', values: ['42', pattern, 11, 2] },
      ]);
    });

    it('计数使用相同绑定，逻辑不合法时拒绝且不发送', async () => {
      const count = (model: FilterModel) => ipc.call(IPC.QUERY_COUNT_TABLE, { ...target, filter: model, queryId: 'rx-count' });
      const group = filter.groups[0];
      for (const invalid of [{ ...group, logic: 'BAD' }, { ...group, join: 'BAD' },
        { ...group, conditions: [{ ...group.conditions[0], logic: 'BAD' }] }]) {
        expect(await count({ groups: [invalid] } as FilterModel)).toMatchObject({
          ok: false, error: { code: ERROR_CODES.VALIDATION },
        });
      }
      expect(await count(filter)).toMatchObject({ ok: true, data: '3' });
      expect(driver.calls.filter(c => c.sql.startsWith('SELECT'))).toEqual([
        { sql: 'SELECT COUNT(*)' + from, values: ['42', pattern] },
      ]);
    });

    it('驱动返回正则错误时保留原因且不重试', async () => {
      driver.throwOn = sql => sql.includes('REGEXP') ? '正则格式无效' : null;
      const result = await ipc.call(IPC.QUERY_COUNT_TABLE, { ...target, filter, queryId: 'bad-pattern' });
      expect(result).toMatchObject({ ok: false, error: { message: expect.stringContaining('正则格式无效') } });
      expect(driver.calls.filter(c => c.sql.includes('REGEXP'))).toHaveLength(1);
    });
  });

  it('🔴 只读连接的写查询被拦（UI 置灰不算数，这里才是安全层）', async () => {
    await ipc.call(IPC.CONN_DISCONNECT, 'c1');
    await connections.save({ config: cfg({ readOnly: true }), password: 'pwd' });
    await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });

    const r = await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'DELETE FROM `order`' });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.READ_ONLY);
  });

  it('在线切换只读立即作用于同一会话的 SQL 与网格，不需要重连', async () => {
    const update = (readOnly: boolean) =>
      ipc.call(IPC.CONN_UPDATE, { config: cfg({ readOnly }) });
    const sql = 'UPDATE `order` SET title = ? WHERE id = ?';
    const write = () => ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: "UPDATE `order` SET title = 'a' WHERE id = 1" });
    expect((await update(true)).ok).toBe(true);
    expect((await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'SELECT 1' })).ok).toBe(true);
    expect(await write()).toMatchObject({ ok: false, error: { code: ERROR_CODES.READ_ONLY } });
    await expect(sessions.applyMutation('c1', 'app_db', [{ sql, params: ['a', 1] }]))
      .rejects.toMatchObject({ code: ERROR_CODES.READ_ONLY });
    expect(driver.calls.some((c) => c.sql.startsWith('UPDATE'))).toBe(false);
    expect((await update(false)).ok).toBe(true);
    expect((await write()).ok).toBe(true);
    expect(driver.calls.filter((c) => c.sql.startsWith('UPDATE'))).toHaveLength(1);
  });

  it('historySearch 能搜到执行过的语句', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    await ipc.call(IPC.QUERY_RUN, { connId: 'c1', sql: 'SELECT * FROM user_profile' });
    const r = await ipc.call(IPC.HISTORY_SEARCH, { keyword: 'user_profile' });
    expect(r.ok).toBe(true);
    expect(r.data).toHaveLength(1);
  });
});

// ---------- 写操作 ----------

describe('写操作 handler', () => {
  beforeEach(async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
  });

  describe.each(['copy-create', 'copy-data'] as const)('目录复制 %s 的 IPC 契约', action => {
    const create = action === 'copy-create';
    const mode = create ? 'ddl' : 'grid-write';
    const tableDdl = { action, table: TABLE, newName: 'order', sourceDatabase: 'app_db', withData: true };
    const sql = create ? 'CREATE TABLE `dest`.`order` LIKE `app_db`.`order`;'
      : 'INSERT INTO `dest`.`order` (`id`, `title`) SELECT `id`, `title` FROM `app_db`.`order`;';
    const stmt = { sql, params: [] };
    const request = { connId: 'c1', database: 'dest', tableDdl, mode, statements: [stmt] };

    it.each([
      ...[{ withData: undefined }, { withData: 'true' }, { withData: create ? 1 : false },
        { sourceDatabase: '' }, { sourceDatabase: 'other' }, { sourceDatabase: undefined },
        { newName: undefined }, { newName: ' order ' }, { newName: 'other' }, { table: null },
        { table: { ...TABLE, kind: 'view' } }, { table: { ...TABLE, columns: [] } },
        { action: create ? 'copy-data' : 'copy-create' }].map(patch => ({ tableDdl: { ...tableDdl, ...patch } })),
      { tableDdl: { ...tableDdl, table: { ...TABLE, columns: TABLE.columns.map(c =>
        ({ ...c, autoIncrement: false, mysqlExpression: 'virtual' })) } } },
      { database: ' dest' }, { gridTable: TABLE }, { statements: [] }, { statements: [stmt, stmt] },
      { mode: undefined }, { mode: create ? 'grid-write' : 'ddl' },
      ...[{ params: [1] }, { params: null }, { params: undefined }, { expect: 'one' }, { kind: 'insert' },
        { sql: sql.slice(0, -1) }, { sql: sql.replace('app_db', 'other') }, { sql: sql.replace('dest', 'other') },
        { sql: sql.toLowerCase() }].map(patch => ({ statements: [{ ...stmt, ...patch }] })),
      { database: 'app_db', statements: [{ ...stmt, sql: sql.replace('dest', 'app_db') }] },
    ])('不完整声明或与预演不一致 #%#，事务前拒绝', async patch => {
      await expect(ipc.call(IPC.MUTATION_APPLY, { ...request, ...patch })).resolves.toMatchObject({
        ok: false, error: { code: 'VALIDATION' },
      });
      expect(driver.calls).toEqual([]);
      expect(history.listHistory('c1', 10)).toEqual([]);
    });

    it('跨库同名通过原有 AST 校验，逐步写入历史', async () => {
      const read = vi.spyOn(driver as DriverLike, 'introspect');
      for (const name of ['app_db', 'dest']) read.mockResolvedValueOnce([{ name, tables: [TABLE], charset: null, collation: null }]);
      driver.throwOn = q => {
        if (create && q === 'SHOW CREATE TABLE `dest`.`order`') throw Object.assign(new Error('missing'), { code: 'ER_NO_SUCH_TABLE' });
        return null;
      };
      const handler = driver.handler;
      const modeSql = 'SELECT @@SESSION.sql_mode AS sql_mode';
      driver.handler = q => q === modeSql
        ? { ...handler(q), fields: [{ name: 'sql_mode', type: 253 }], rows: [['NO_AUTO_VALUE_ON_ZERO']] }
        : { ...handler(q), fields: [{ name: '1', type: 3 }] };
      await expect(ipc.call(IPC.MUTATION_APPLY, request)).resolves.toMatchObject({ ok: true, data: { committed: true } });
      expect(read.mock.calls).toEqual(create ? [[['app_db'], 'order']] : [[['app_db'], 'order'], [['dest'], 'order']]);
      expect(driver.calls.filter(c => c.sql === modeSql)).toHaveLength(1);
      expect(driver.calls.map(c => c.sql).slice(-2)).toEqual([sql, 'COMMIT']);
      expect(history.listHistory('c1', 10)).toEqual([expect.objectContaining({ sql, success: true, database: 'dest' })]);
    });
  });

  describe('目录重命名从 IPC 传入同库目标和新名称', () => {
    const sql = 'RENAME TABLE `app_db`.`order` TO `app_db`.`new`;';
    const stmt = { sql, params: [] };
    const subject = { action: 'rename', table: TABLE, newName: 'new' };
    const request = { connId: 'c1', database: 'app_db', mode: 'ddl', tableDdl: subject, statements: [stmt] };
    const dest = 'SHOW CREATE TABLE `app_db`.`new`';

    it.each([
      ...['order', ' new', 'new ', 'new.name', 'new:name', 'new/name', 'n\tew', 'n\0ew', 'n\new',
        'n\u007few', 'n\u009few', 'n\ud800ew', 'n'.repeat(65), '', null, undefined, 1, ['new'], {}].map(newName => ({
        tableDdl: { ...subject, newName },
        statements: [{ ...stmt, sql: sql.replace('new', String(newName)) }],
      })),
      { tableDdl: { ...subject, action: 'drop' }, statements: [{ ...stmt, sql: 'DROP TABLE `app_db`.`order`' }] },
      { tableDdl: { ...subject, newName: 'other' } }, { tableDdl: { ...subject, action: 'drop' } },
      { statements: [] }, { statements: [stmt, stmt] }, { gridTable: TABLE }, { mode: 'grid-write' },
      ...[{ sql: sql.slice(0, -1) }, { sql: sql.replace('`order`', '`other`') },
        { sql: sql.replace('TO `app_db`', 'TO `other`') }, { sql: 'DROP TABLE `app_db`.`order`' },
        { params: [0] }, { expect: 'one' }, { kind: 'delete' }].map(patch => ({ statements: [{ ...stmt, ...patch }] })),
    ])('非法名称或预演不匹配 #%# 在发起任何查询前拒绝', async patch => {
      await expect(ipc.call(IPC.MUTATION_APPLY, { ...request, ...patch })).resolves.toMatchObject({
        ok: false, error: { code: 'VALIDATION' },
      });
      expect(driver.calls).toEqual([]);
      expect(history.listHistory('c1', 10)).toEqual([]);
    });

    it('同名临时表拒绝且不记成功，解决后再次确认仅执行一次', async () => {
      driver.introspectResult = [{ name: 'app_db', tables: [TABLE], charset: null, collation: null }];
      driver.throwOn = q => {
        if (q === dest) driver.gridDdl = 'CREATE TEMPORARY TABLE `new` (do_not_echo INT)';
        return null;
      };
      const blocked = await ipc.call(IPC.MUTATION_APPLY, request);
      expect(blocked).toMatchObject({ ok: false, error: { code: 'SCHEMA_CHANGED', message: expect.stringContaining('临时表') } });
      expect(JSON.stringify(blocked)).not.toContain('do_not_echo');
      expect(history.listHistory('c1', 10)).toEqual([]);
      driver.gridDdl = 'CREATE TABLE `order` (id INT)';
      driver.throwOn = q => {
        if (q === dest) throw Object.assign(new Error('missing'), { code: 'ER_NO_SUCH_TABLE' });
        return null;
      };
      await expect(ipc.call(IPC.MUTATION_APPLY, request)).resolves.toMatchObject({ ok: true, data: { committed: true } });
      const prefix = ['START TRANSACTION', 'USE `app_db`', 'SHOW CREATE TABLE `app_db`.`order`', dest];
      expect(driver.calls.map(c => c.sql)).toEqual([...prefix, 'ROLLBACK', ...prefix, sql, 'COMMIT']);
      expect(history.listHistory('c1', 10)).toEqual([expect.objectContaining({ sql, success: true })]);
    });
  });

  describe('目录表危险操作必须对上原始预演', () => {
    const stmt = { sql: 'DROP TABLE `app_db`.`order`', params: [] };
    const origin = { action: 'drop', table: TABLE };
    const request = { connId: 'c1', database: 'app_db', mode: 'ddl', tableDdl: origin, statements: [stmt] };

    it.each([
      { statements: [] }, { statements: null }, { statements: [null] }, { statements: { length: 1, 0: stmt } },
      { statements: [stmt, stmt] }, { statements: [{ sql: stmt.sql }] },
      ...[{ params: null }, { params: [1] }, { params: '' }, { kind: 'delete' }, { expect: 'one' }, { expect: null },
        { sql: stmt.sql + ';' }, { sql: 'DROP TABLE `order`' }, { sql: 'DROP TABLE `app_db`.`other`' },
        { sql: 'TRUNCATE TABLE `app_db`.`order`' }].map(patch => ({ statements: [{ ...stmt, ...patch }] })),
      { gridTable: TABLE }, { mode: 'grid-write' }, { mode: 'ddl-other' }, { database: '' }, { database: 'other' },
      { tableDdl: null }, { tableDdl: {} }, { tableDdl: { ...origin, action: 'other' } },
      { tableDdl: { ...origin, table: null } },
      ...[{ kind: 'view' }, { postgres: {} }, { name: '' }, { columns: undefined }, { columns: [] },
        { engine: undefined }, { collation: false }, { comment: {} }, { uniqueGroups: [['missing']] },
        { columns: [{ ...TABLE.columns[0], dataType: '' }] },
        { columns: [{ ...TABLE.columns[0], postgres: {} }] },
        { columns: [{ ...TABLE.columns[0], autoIncrement: null }] },
        { columns: [{ ...TABLE.columns[0], isUnique: true }], uniqueGroups: [] },
      ].map(patch => ({ tableDdl: { ...origin, table: { ...TABLE, ...patch } } })),
    ])('异常请求 #%# 在启动事务前拒绝，不记成功', async patch => {
      const r = await ipc.call(IPC.MUTATION_APPLY, { ...request, ...patch });
      expect(r).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
      expect(driver.calls).toEqual([]);
      expect(history.listHistory('c1', 10)).toEqual([]);
    });

    it.each(['drop', 'truncate'])('%s 遇同名临时表，保留真实原因，不能触碰任一表', async action => {
      driver.gridDdl = 'CREATE TEMPORARY TABLE `order` (do_not_echo INT)';
      const result = await ipc.call(IPC.MUTATION_APPLY, {
        ...request, tableDdl: { action, table: TABLE },
        statements: [{ sql: action.toUpperCase() + ' TABLE `app_db`.`order`', params: [] }],
      });
      expect(result).toMatchObject({ ok: false, error: { code: 'SCHEMA_CHANGED', message: expect.stringMatching(/临时表.*刷新/) } });
      expect(JSON.stringify(result)).not.toContain('do_not_echo');
      expect(driver.calls.map(c => c.sql)).toEqual(['START TRANSACTION', 'USE `app_db`', 'SHOW CREATE TABLE `app_db`.`order`', 'ROLLBACK']);
      expect(history.listHistory('c1', 10)).toEqual([]);
    });

    it('逐目标请求第一张已变化时第二张仍独立核验，只记录已执行的一张', async () => {
      const second = { ...TABLE, name: 'other' };
      const sql = 'DROP TABLE `app_db`.`other`';
      const read = vi.spyOn(driver as DriverLike, 'introspect');
      read.mockResolvedValueOnce([]).mockResolvedValueOnce([{ name: 'app_db', tables: [second], charset: null, collation: null }]);
      const first = await ipc.call(IPC.MUTATION_APPLY, request);
      const next = await ipc.call(IPC.MUTATION_APPLY, {
        ...request, tableDdl: { action: 'drop', table: second }, statements: [{ sql, params: [] }],
      });
      expect(first).toMatchObject({ ok: false, error: { code: 'SCHEMA_CHANGED' } });
      expect(next).toMatchObject({ ok: true, data: { committed: true, outcome: 'ok' } });
      expect(read.mock.calls).toEqual([[['app_db'], 'order'], [['app_db'], 'other']]);
      expect(driver.calls.map(c => c.sql).filter(s => s.startsWith('DROP'))).toEqual([sql]);
      expect(history.listHistory('c1', 10)).toEqual([expect.objectContaining({ sql, success: true })]);
    });
  });

  it('网格预演的完整结构经 IPC 传到事务，表消失时返回刷新提示且无写入及成功历史', async () => {
    driver.introspectResult = [];
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1', database: 'app_db', gridTable: structuredClone(TABLE),
      statements: [{ sql: 'DELETE FROM `app_db`.`order` WHERE `id` = ?', params: [1] }],
    });
    expect(r).toMatchObject({ ok: false, error: { code: 'SCHEMA_CHANGED', message: expect.stringContaining('刷新') } });
    expect(driver.calls.map(c => c.sql).slice(-3)).toEqual([
      'SELECT 1 FROM `app_db`.`order` LIMIT 0', 'SHOW CREATE TABLE `app_db`.`order`', 'ROLLBACK',
    ]);
    expect(driver.calls.some(c => c.sql.startsWith('DELETE'))).toBe(false);
    expect(history.listHistory('c1', 10).some(h => h.success)).toBe(false);
  });

  it('mutationApply 成功返回影响行数', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 2,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [{ sql: 'UPDATE `order` SET title=? WHERE id=?', params: ['x', 1] }],
    });
    expect(r.ok).toBe(true);
    expect(r.data.affected).toBe(2);
    // P0-1 对照组：真正提交的批次，历史仍须记成功 + 真实行数
    const hist = history.listHistory('c1', 10);
    expect(hist[0].success).toBe(true);
    expect(hist[0].rowCount).toBe(2);
  });

  // ---------- T08 / R15：逐条预期行数契约 ----------

  it('🔴 T08：expect=one 但命中 0 行 → 冲突、整批回滚、committed=false', async () => {
    driver.handler = () => ({
      rows: [],
      fields: [],
      affectedRows: 0,
      insertId: null, info: null, warnings: 0,
      elapsedMs: 1,
    });
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [{ sql: 'UPDATE `order` SET title=? WHERE id=?', params: ['x', 1], expect: 'one', kind: 'update' }],
    });
    expect(r.ok).toBe(true);
    expect(r.data.outcome).toBe('conflict');
    expect(r.data.committed).toBe(false);
    expect(r.data.affected).toBe(0);
    expect(r.data.conflicts).toHaveLength(1);
    expect(r.data.conflicts[0].actual).toBe(0);
    expect(r.data.conflicts[0].index).toBe(0);
    // 必须真的回滚（只看返回值不足以区分「没执行」与「执行后回滚」）
    expect(driver.calls.some((c) => /ROLLBACK/i.test(c.sql))).toBe(true);
    // 🔴 P0-1：整批已回滚，历史绝不能再写成「success / 影响 N 行」。
    //    旧实现无条件 success:true，用户回看历史会以为改动已生效。
    const hist = history.listHistory('c1', 10);
    expect(hist).toHaveLength(1);
    expect(hist[0].success).toBe(false);
    expect(hist[0].rowCount).toBe(0);
    expect(hist[0].error).toContain('回滚');
  });

  it('🔴 T08：命中多行 → ambiguous（定位缺陷，绝不能继续）', async () => {
    driver.handler = () => ({ rows: [], fields: [], affectedRows: 3, insertId: null, info: null, warnings: 0, elapsedMs: 1 });
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [{ sql: 'UPDATE `order` SET title=? WHERE id=?', params: ['x', 1], expect: 'one', kind: 'update' }],
    });
    expect(r.ok).toBe(true);
    expect(r.data.outcome).toBe('ambiguous');
    expect(r.data.conflicts[0].actual).toBe(3);
  });

  it('🔴 T08：多语句「前面成功、后面冲突」→ 整批回滚，先成功的也撤销', async () => {
    let seen = 0;
    driver.handler = (sql) => {
      const isUpdate = /^UPDATE/i.test(sql.trim());
      if (isUpdate) seen++;
      return {
        rows: [],
        fields: [],
        // 第 1 条 UPDATE 命中 1 行（成功），第 2 条命中 0 行（冲突）
        affectedRows: isUpdate ? (seen === 1 ? 1 : 0) : 0,
        insertId: null, info: null, warnings: 0,
        elapsedMs: 1,
      };
    };
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [
        { sql: 'UPDATE `order` SET a=? WHERE id=?', params: [1, 1], expect: 'one', kind: 'update' },
        { sql: 'UPDATE `order` SET b=? WHERE id=?', params: [2, 2], expect: 'one', kind: 'update' },
      ],
    });
    expect(r.data.outcome).toBe('conflict');
    expect(r.data.conflicts[0].index).toBe(1);
    // 冲突前已执行 1 条 —— 它也被回滚了（不是「提交了一部分」）
    expect(r.data.conflicts[0].executedBefore).toBe(1);
    expect(driver.calls.some((c) => /COMMIT/i.test(c.sql))).toBe(false);
    expect(driver.calls.some((c) => /ROLLBACK/i.test(c.sql))).toBe(true);
  });

  it('🔴 T08：mode=ddl 时 DROP 命中 0 行**不算冲突**（DROP IF EXISTS 已删表就是 0）', async () => {
    driver.handler = () => ({ rows: [], fields: [], affectedRows: 0, insertId: null, info: null, warnings: 0, elapsedMs: 1 });
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      mode: 'ddl',
      statements: [{ sql: 'DROP TABLE IF EXISTS `tmp_x`', params: [] }],
    });
    expect(r.ok).toBe(true);
    expect(r.data.outcome).toBe('ok');
    expect(r.data.committed).toBe(true);
  });

  it('🔴 T08/p0：grid-write 入口拒绝 DDL（表达式防线不能为 DDL 开口子）', async () => {
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [{ sql: 'DROP TABLE `tmp_x`', params: [] }],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.VALIDATION);
    expect(driver.calls.some((c) => /START TRANSACTION/i.test(c.sql))).toBe(false);
  });

  it('🔴 T08/p0：ddl 入口只放行 DDL，不允许偷跑 SELECT/INSERT', async () => {
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      mode: 'ddl',
      statements: [{ sql: 'INSERT INTO `t` (a) VALUES (1)', params: [] }],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.VALIDATION);
  });

  it('🔴 T08/p0：ddl 入口仍禁止多语句拼接', async () => {
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      mode: 'ddl',
      statements: [{ sql: 'DROP TABLE `a`; DROP TABLE `b`', params: [] }],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.VALIDATION);
  });

  it('🔴 只读连接在 handler 层再拦一次（纵深防御）', async () => {
    await ipc.call(IPC.CONN_DISCONNECT, 'c1');
    await connections.save({ config: cfg({ readOnly: true }), password: 'pwd' });
    await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });

    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [{ sql: 'UPDATE `order` SET title=? WHERE id=?', params: ['x', 1] }],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.READ_ONLY);
  });

  it('写操作失败时返回错误而非崩溃', async () => {
    driver.throwOn = (sql) => (sql.includes('UPDATE') ? 'Duplicate entry' : null);
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      // ⚠️ 必须带 WHERE：本用例要测「驱动层报错 → IpcResult 包装」，
      // 无 WHERE 的 UPDATE 会被 V10 的 AST 结构校验前置拒绝（VALIDATION，
      // 根本走不到驱动），那就测不到想测的错误传播路径。
      statements: [{ sql: 'UPDATE `order` SET title=1 WHERE id=2', params: [] }],
    });
    expect(r.ok).toBe(false);
    expect(r.error.message).toContain('Duplicate entry');
  });

  // ---------- V10：写语句结构兜底（handler 层同样能观察到） ----------

  it('🔴 无 WHERE 的 UPDATE 在 handler 层被拒（VALIDATION，不到达驱动）', async () => {
    const before = driver.calls.length;
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [{ sql: 'UPDATE `order` SET title=1', params: [] }],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.VALIDATION);
    expect(r.error.message).toContain('WHERE');
    expect(driver.calls.length).toBe(before);
  });

  it('🔴 表达式值（NOW()）走正常写链路放行，不被误拦', async () => {
    driver.handler = () => ({ rows: [], fields: [], affectedRows: 1, insertId: null, info: null, warnings: 0, elapsedMs: 1 });
    const r = await ipc.call(IPC.MUTATION_APPLY, {
      connId: 'c1',
      database: 'app_db',
      statements: [{ sql: 'UPDATE `order` SET created_at = NOW() WHERE id = ?', params: [1] }],
    });
    expect(r.ok).toBe(true);
    expect(r.data.affected).toBe(1);
  });
});

// ---------- V9：外键导航 handler ----------

describe('V9 外键导航 handler', () => {
  beforeEach(async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
  });

  it('返回外键列表（复合外键的列顺序原样透传，不重排）', async () => {
    driver.foreignKeysResult = [
      {
        constraintName: 'fk_order_user',
        columns: ['user_id'],
        referencedDatabase: 'app_db',
        referencedTable: 'user',
        referencedColumns: ['id'],
        onDelete: 'RESTRICT',
        onUpdate: 'CASCADE',
      },
      {
        constraintName: 'fk_compound',
        columns: ['a', 'b'],
        referencedDatabase: 'app_db',
        referencedTable: 'other',
        referencedColumns: ['x', 'y'],
        onDelete: null,
        onUpdate: null,
      },
    ];
    const r = await ipc.call(IPC.SCHEMA_GET_FOREIGN_KEYS, { connId: 'c1', database: 'app_db', table: 'order' });
    expect(r.ok).toBe(true);
    expect(r.data).toHaveLength(2);
    // 🔴 顺序即语义：错位会让「本表第1列 = 引用表第2列」，跳转定位到错误的行
    expect(r.data[1].columns).toEqual(['a', 'b']);
    expect(r.data[1].referencedColumns).toEqual(['x', 'y']);
    expect(driver.foreignKeysCalls).toEqual([{ database: 'app_db', table: 'order' }]);
  });

  it('没有外键 → 空数组（不是错误）', async () => {
    driver.foreignKeysResult = [];
    const r = await ipc.call(IPC.SCHEMA_GET_FOREIGN_KEYS, { connId: 'c1', database: 'app_db', table: 'order' });
    expect(r.ok).toBe(true);
    expect(r.data).toEqual([]);
  });

  it('反向外键 IPC 使用请求中的连接读取，并保留子表所在的库', async () => {
    const req = { connId: 'c1', database: 'app_db', table: 'parent' };
    const result = await ipc.call(IPC.SCHEMA_GET_REFERENCING_FOREIGN_KEYS, req);
    expect(result.ok).toBe(true);
    expect(result.data).toEqual([{ database: 'child_db', table: 'child', constraintName: 'fk_parent', columns: ['parent_id'], referencedColumns: ['id'] }]);
    expect((await ipc.call(IPC.SCHEMA_GET_REFERENCING_FOREIGN_KEYS, { ...req, connId: 'missing' })).ok).toBe(false);
    expect(driver.foreignKeysCalls).toEqual([{ database: 'app_db', table: 'parent' }]);
  });

  it('首次拉取结构返回对应快照的采集时间，命中内存不虚报当前时间', async () => {
    const first = await ipc.call(IPC.SCHEMA_GET, 'c1');
    const capturedAt = sessions.snapshotInfo('c1')?.capturedAt;
    expect(capturedAt).toBeGreaterThan(0);
    expect(first).toMatchObject({ ok: true, data: { databases: driver.introspectResult, capturedAt } });
    expect(await ipc.call(IPC.SCHEMA_GET, 'c1')).toEqual(first);
  });

  it('只读连接可读取反向关系及精确单表元数据', async () => {
    expect((await ipc.call(IPC.CONN_UPDATE, { config: cfg({ readOnly: true }) })).ok).toBe(true);
    const target = { connId: 'c1', database: 'app_db', table: 'order' };
    expect((await ipc.call(IPC.SCHEMA_GET_REFERENCING_FOREIGN_KEYS, target)).ok).toBe(true);
    const introspect = vi.spyOn(driver, 'introspect');
    const result = await ipc.call(IPC.SCHEMA_GET_TABLE, { ...target, options: { scope: 'table' } });
    expect(result).toMatchObject({ ok: true, data: { fromCache: false, table: { name: 'order' } } });
    expect(introspect).toHaveBeenCalledExactlyOnceWith(['app_db'], 'order');
    introspect.mockClear();
    const data = await ipc.call(IPC.QUERY_OPEN_TABLE, { ...target, table: 'uncached_child', where: '`id` = ?', whereParams: ['7'], limit: 1 });
    expect(data.ok).toBe(true);
    expect(introspect).toHaveBeenCalledExactlyOnceWith(['app_db'], 'uncached_child');
    expect(driver.calls.at(-1)?.values[0]).toBe('7');
    await sessions.getSchema('c1');
    introspect.mockClear();
    expect((await ipc.call(IPC.QUERY_OPEN_TABLE, { ...target, limit: 1 })).ok).toBe(true);
    expect(introspect).not.toHaveBeenCalled();
  });

  it('🔴 表不存在/无权限 → 降级为空数组，不冒泡成「打开表失败」', async () => {
    driver.foreignKeysThrow = Object.assign(new Error("Table 'app_db.nope' doesn't exist"), {
      code: 'ER_NO_SUCH_TABLE',
    });
    const r = await ipc.call(IPC.SCHEMA_GET_FOREIGN_KEYS, { connId: 'c1', database: 'app_db', table: 'nope' });
    expect(r.ok).toBe(true);
    expect(r.data).toEqual([]);
  });

  it('候选值：透传 keyword/limit，返回 items + truncated', async () => {
    driver.referencedResult = {
      items: [
        { value: '1', label: '张三' },
        { value: '2', label: '李四' },
      ],
      truncated: true,
    };
    const r = await ipc.call(IPC.SCHEMA_GET_REFERENCED_VALUES, {
      connId: 'c1',
      database: 'app_db',
      table: 'user',
      valueColumn: 'id',
      displayColumn: 'name',
      keyword: '张',
      limit: 200,
    });
    expect(r.ok).toBe(true);
    expect(r.data.items).toHaveLength(2);
    expect(r.data.truncated).toBe(true);
    expect(driver.referencedCalls[0]).toMatchObject({
      database: 'app_db',
      table: 'user',
      valueColumn: 'id',
      displayColumn: 'name',
      keyword: '张',
      limit: 200,
    });
  });

  it('候选值：displayColumn/keyword 缺省 → 归一为 null（驱动层不判 undefined）', async () => {
    const r = await ipc.call(IPC.SCHEMA_GET_REFERENCED_VALUES, {
      connId: 'c1',
      database: 'app_db',
      table: 'user',
      valueColumn: 'id',
    });
    expect(r.ok).toBe(true);
    expect(driver.referencedCalls[0].displayColumn).toBeNull();
    expect(driver.referencedCalls[0].keyword).toBeNull();
  });

  it('🔴 候选值拿不到时**不降级**：错误要冒泡（用户点了下拉就必须给原因）', async () => {
    // 与外键列表的降级刻意相反：静默返回空列表 = 「点了没反应」，
    // 正是 V1-V7 那轮要修的头号缺陷形态。
    const r = await ipc.call(IPC.SCHEMA_GET_REFERENCED_VALUES, {
      connId: '不存在',
      database: 'app_db',
      table: 'user',
      valueColumn: 'id',
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.NOT_CONNECTED);
  });
});

// ---------- Schema 与诊断 ----------

describe('Schema 与诊断', () => {
  beforeEach(async () => {
    await connections.save({ config: cfg(), password: 'pwd' });
    await ipc.call(IPC.CONN_CONNECT, { id: 'c1' });
  });

  it('schemaGetTable 返回表元数据（网格靠它判可编辑性）', async () => {
    const r = await ipc.call(IPC.SCHEMA_GET_TABLE, { connId: 'c1', database: 'app_db', table: 'order' });
    expect(r.ok).toBe(true);
    expect(r.data.table.columns[0].isPrimaryKey).toBe(true);
  });

  it('表不存在 → NOT_FOUND', async () => {
    const r = await ipc.call(IPC.SCHEMA_GET_TABLE, { connId: 'c1', database: 'app_db', table: 'nope' });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.NOT_FOUND);
  });

  it('schemaSearchColumn 按字段名反查表', async () => {
    const r = await ipc.call(IPC.SCHEMA_SEARCH_COLUMN, { connId: 'c1', column: 'title' });
    expect(r.ok).toBe(true);
    expect(r.data).toContain('app_db.order');
  });

  it('appDiagnostics 返回内存与活动连接数', async () => {
    const r = await ipc.call(IPC.APP_DIAGNOSTICS);
    expect(r.ok).toBe(true);
    expect(r.data.liveConnections).toBe(1);
    expect(typeof r.data.memMb).toBe('number');
  });

  it('secretState 返回凭据子系统状态', async () => {
    const r = await ipc.call(IPC.SECRET_STATE);
    expect(r.ok).toBe(true);
    expect(r.data.available).toBe(true);
  });

  // ---------- V21 / V23：两个「应用级」handler ----------

  it('V21：appCheckUpdate 在开发态返回 available=false 与中文说明（不联网）', async () => {
    const r = await ipc.call(IPC.APP_CHECK_UPDATE);
    expect(r.ok).toBe(true);
    expect(r.data.available).toBe(false);
    // 开发态必须给中文结论，不能是英文堆栈
    expect(r.data.message).toContain('开发模式');
  });

  it('V23：appOpenWindow 把库表名透传给窗口管理器', async () => {
    const r = await ipc.call(IPC.APP_OPEN_WINDOW, { connId: 'c1', database: 'app_db', table: 'order' });
    expect(r.ok).toBe(true);
    expect(r.data.opened).toBe(true);
    expect(openedWindows).toHaveLength(1);
    expect(openedWindows[0].initialTab).toEqual({ connId: 'c1', database: 'app_db', table: 'order' });
    // 标题也带上库表名，窗口列表/自动化可辨认
    expect(openedWindows[0].title).toBe('app_db.order');
  });

  it('V23：缺字段时按「空窗口」打开，而不是报错', async () => {
    const r = await ipc.call(IPC.APP_OPEN_WINDOW, { connId: 'c1' });
    expect(r.ok).toBe(true);
    expect(openedWindows[0].initialTab).toBeNull();
  });

  it('🔴 V23：窗口数达上限 → 失败并带中文原因（绝不静默失败）', async () => {
    // 先占满上限（MAX_WINDOWS = 4）
    for (let i = 0; i < 4; i++) await ipc.call(IPC.APP_OPEN_WINDOW, { connId: 'c1', database: 'd', table: 't' });
    const before = openedWindows.length;
    const r = await ipc.call(IPC.APP_OPEN_WINDOW, { connId: 'c1', database: 'd', table: 't' });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.VALIDATION);
    expect(r.error.message).toContain('最多同时打开');
    expect(openedWindows.length).toBe(before); // 没有多开
  });

  it('导出：不存在的连接返回 NOT_FOUND（不再返回 NOT_IMPLEMENTED，已实现）', async () => {
    const r = await ipc.call(IPC.EXPORT_START, {
      connId: 'no-such-conn',
      format: 'csv',
      outputPath: '/tmp/x.csv',
      database: 'app_db',
      table: 'order',
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.NOT_FOUND);
  });

  it('导出失败、取消保留旧文件，成功后才替换', async () => {
    const outputPath = join(dir, 'existing.csv');
    writeFileSync(outputPath, '上一版');
    const req = { format: 'csv', outputPath, database: 'app_db', table: 'orders',
      rows: [[1]], columns: [{ name: 'id', dataType: 'int' }] };

    for (const outcome of ['error', 'cancel', 'done']) {
      const res = await ipc.call(IPC.EXPORT_START, req);
      expect(res.ok).toBe(true);
      const { payload, emit } = workerJobs.at(-1)!;
      expect(payload.outputPath).not.toBe(outputPath);
      writeFileSync(payload.outputPath, '这一版');
      expect(readFileSync(outputPath, 'utf8')).toBe('上一版');
      const duplicate = await ipc.call(IPC.EXPORT_START, req);
      expect(duplicate.ok).toBe(false);
      expect(duplicate.error.message).toContain('已有任务正在导出');
      if (outcome === 'cancel') {
        await ipc.call(IPC.EXPORT_CANCEL, res.data.jobId);
      } else {
        emit({ type: outcome, jobId: res.data.jobId });
      }
      expect(readFileSync(outputPath, 'utf8')).toBe(outcome === 'done' ? '这一版' : '上一版');
      expect(existsSync(payload.outputPath)).toBe(false);
    }
  });

  it('导出前拒绝多条查询和连接状态变更', async () => {
    const req = { format: 'csv', outputPath: join(dir, 'query.csv'), database: 'app_db', table: 'orders' };
    for (const sql of ['SELECT 1; SELECT 2', 'USE app_db']) {
      const res = await ipc.call(IPC.EXPORT_START, { ...req, sql });
      expect(res.ok).toBe(false);
      expect(res.error.code).toBe(ERROR_CODES.READ_ONLY);
    }
    expect(workerJobs).toHaveLength(0);
  });

  describe('脚本扫描与确认', () => {
    async function scriptFixture() {
      const config = cfg();
      await connections.save({ config, password: 'pwd' });
      expect(await ipc.call(IPC.CONN_CONNECT, { id: config.id })).toMatchObject({ ok: true });
      const filePath = join(dir, 'read.sql');
      writeFileSync(filePath, 'SELECT 1;');
      const request = { connId: config.id, database: 'app_db', filePath };
      const sender = () => ({ sender: Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() }) });
      const owner = sender();
      const other = sender();
      const start = ipc.handlers.get(IPC.SCRIPT_START)!;
      const confirm = ipc.handlers.get(IPC.SCRIPT_CONFIRM)!;
      const cancel = ipc.handlers.get(IPC.SCRIPT_CANCEL)!;
      const started = await start(owner, request) as { ok: boolean; data: { jobId: string } };
      expect(started.ok).toBe(true);
      const { jobId } = started.data;
      const worker = workerJobs.at(-1)!;
      const scan = () => worker.emit({ type: 'scan', jobId, stats: { statements: 1 } });
      return { config, request, owner, other, start, confirm, cancel, jobId, worker, scan };
    }

    it('切只读后拒绝启动和已扫描确认，只允许发起窗口处置并释放任务', async () => {
      const { config, request, owner, other, start, confirm, cancel, jobId, worker, scan } = await scriptFixture();
      scan();
      expect(owner.sender.send).toHaveBeenCalledWith(EVENT_SCRIPT, expect.objectContaining({ type: 'scan', jobId }));
      expect(other.sender.send).not.toHaveBeenCalled();
      expect(await ipc.call(IPC.CONN_UPDATE, { config: { ...config, readOnly: true } })).toMatchObject({ ok: true });
      expect(await start(owner, request)).toMatchObject({ ok: false, error: { code: ERROR_CODES.READ_ONLY } });
      expect(await confirm(other, jobId)).toEqual({ ok: true, data: false });
      expect(worker.kill).not.toHaveBeenCalled();
      expect(await confirm(owner, jobId)).toMatchObject({ ok: false, error: { code: ERROR_CODES.READ_ONLY } });
      expect(worker.postMessage).toHaveBeenCalledTimes(1);
      expect(worker.kill).toHaveBeenCalledOnce();
      expect(owner.sender.listenerCount('destroyed')).toBe(0);
      expect(await confirm(owner, jobId)).toEqual({ ok: true, data: false });
      expect(await cancel(owner, jobId)).toEqual({ ok: true, data: false });
    });

    it('只允许发起窗口确认已完成扫描的脚本一次，正常取消仍可停止任务', async () => {
      const { owner, other, confirm, cancel, jobId, worker, scan } = await scriptFixture();
      expect(await confirm(owner, jobId)).toEqual({ ok: true, data: false });
      scan();
      expect(await confirm(other, jobId)).toEqual({ ok: true, data: false });
      expect(await cancel(other, jobId)).toEqual({ ok: true, data: false });
      expect(await confirm(owner, jobId)).toEqual({ ok: true, data: true });
      expect(await confirm(owner, jobId)).toEqual({ ok: true, data: false });
      expect(worker.postMessage).toHaveBeenCalledTimes(2);
      expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'execute' });
      expect(await cancel(owner, jobId)).toEqual({ ok: true, data: true });
      expect(worker.kill).toHaveBeenCalledOnce();
    });
  });

  it('任务进度只通知发起窗口，其他窗口无法取消，发起方销毁后清理临时文件', async () => {
    const sender = () => Object.assign(new EventEmitter(), { isDestroyed: vi.fn(() => false), send: vi.fn() });
    const owner = sender();
    const other = sender();
    const outputPath = join(dir, 'owner.csv');
    const start = ipc.handlers.get(IPC.EXPORT_START)!;
    const cancel = ipc.handlers.get(IPC.EXPORT_CANCEL)!;
    const res = await start({ sender: owner }, { format: 'csv', outputPath, database: 'app_db', table: 'orders',
      rows: [[1]], columns: [{ name: 'id', dataType: 'int' }] }) as { ok: boolean; data: { jobId: string } };
    expect(res.ok).toBe(true);
    const { jobId } = res.data;
    const worker = workerJobs.at(-1)!;
    writeFileSync(worker.payload.outputPath, '暂存');
    worker.emit({ type: 'progress', jobId, rowsWritten: 1 });
    expect(owner.send).toHaveBeenCalledWith(EVENT_EXPORT, expect.objectContaining({ type: 'progress', jobId }));
    expect(other.send).not.toHaveBeenCalled();
    expect(await cancel({ sender: other }, jobId)).toMatchObject({ ok: true, data: false });
    expect(existsSync(worker.payload.outputPath)).toBe(true);
    owner.isDestroyed.mockReturnValue(true);
    owner.emit('destroyed');
    worker.emit({ type: 'done', jobId });
    expect(existsSync(worker.payload.outputPath)).toBe(false);
    expect(existsSync(outputPath)).toBe(false);
    expect(owner.send).toHaveBeenCalledTimes(1);
  });

  it('导入：只读连接在 handler 层被拦（纵深防御，同 mutationApply）', async () => {
    await connections.save({
      config: cfg({ id: 'ro1', name: 'ro', readOnly: true }),
      password: 'pw',
    });
    const r = await ipc.call(IPC.IMPORT_START, {
      connId: 'ro1',
      filePath: '/tmp/nonexistent.csv',
      format: 'csv',
      hasHeader: true,
      database: 'app_db',
      table: 'order',
      mapping: [],
      columns: [],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe(ERROR_CODES.READ_ONLY);
  });
});

// ---------- 文件选择：私钥不越 IPC 边界 ----------

describe('file:pickPrivateKey', () => {
  /**
   * 这条红线值得单独一个 describe：
   * 私钥**内容**一旦越过 IPC 进渲染进程，任何 XSS 或依赖包投毒都能把它带出去。
   * 所以这里只能返回路径 —— 读文件与权限校验都在主进程 tunnel-manager 里做。
   */
  it('🔴 只返回路径，不返回私钥内容', async () => {
    // 测试环境的 getWindow 是替身；无真实 dialog 时 handler 应安全返回 null
    const r = await ipc.call(IPC.FILE_PICK_PRIVATE_KEY);
    expect(r.ok).toBe(true);
    // 无论返回值是 null 还是路径，都绝不能包含 PEM 内容
    const raw = JSON.stringify(r);
    expect(raw).not.toContain('BEGIN OPENSSH PRIVATE KEY');
    expect(raw).not.toContain('BEGIN RSA PRIVATE KEY');
  });

  it('返回类型是 string 或 null（不返回 File/Object）', async () => {
    const r = await ipc.call(IPC.FILE_PICK_PRIVATE_KEY);
    expect(['string', 'object']).toContain(typeof r.data);
    if (typeof r.data === 'object') expect(r.data).toBeNull();
  });
});
