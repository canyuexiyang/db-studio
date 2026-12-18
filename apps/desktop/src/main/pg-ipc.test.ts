import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';
import { PgDriver } from '@dbstudio/core-driver-postgresql';
import type { SchemaCache } from '@dbstudio/core-schema-cache';
import { IPC, ok, type ConnectionCredentials } from '../shared/ipc-channels.js';
import { registerPgIpcHandlers } from './pg-ipc.js';
import { SessionRegistry } from './session-registry.js';

function setup(overrides: Partial<ConnectionConfig> = {}) {
  const config = defaultConnectionConfig({
    type: 'postgresql', id: 'pg', user: 'tester', defaultDatabase: 'a',
    passwordEnc: 'Zml4dHVyZQ==', idleTimeoutMs: 0, ...overrides,
  });
  const connections = {
    get: vi.fn(() => ({ ...config })),
    passwordFor: vi.fn(async (): Promise<string | null> => 'fixture'),
    sshCredentialsFor: vi.fn(async () => ({ password: null, passphrase: null })),
  };
  const drivers: PgDriver[] = [];
  const makeDriver = vi.fn((cfg: ConnectionConfig, password: string | null) => {
    const database = cfg.defaultDatabase || cfg.user;
    const driver = new PgDriver({ host: cfg.host, port: cfg.port, user: cfg.user, database, password, ssl: false });
    vi.spyOn(driver, 'connect').mockImplementation(async () => {
      if (password !== 'fixture') throw Object.assign(new Error(), { code: '28P01' });
      return { currentDatabase: database, serverVersion: '16', elapsedMs: 1 };
    });
    vi.spyOn(driver, 'close');
    vi.spyOn(driver, 'query').mockImplementation(async sql => {
      const rows = sql.includes('FROM pg_database') ? [['a'], ['b'], ['c']] : [];
      return { command: 'SELECT', rowCount: rows.length, rows, fields: [], oid: 0 };
    });
    drivers.push(driver);
    return driver;
  });
  const sessions = new SessionRegistry({} as SchemaCache, makeDriver, null, connections.passwordFor, 0);
  const windows = { count: vi.fn(() => 1) };
  const transfers = { hasConnectionTask: vi.fn(() => false) };
  let handler!: (event: unknown, request: unknown) => Promise<unknown>;
  const ipcMain = { handle(channel: string, fn: typeof handler) { if (channel === IPC.PG_SWITCH_DATABASE) handler = fn; } };
  const deps = { ipcMain, connections, windows, transfers, sessions };
  registerPgIpcHandlers(deps as unknown as Parameters<typeof registerPgIpcHandlers>[0], async action => ok(await action()));
  const switchTo = (database: string, credentials?: ConnectionCredentials) =>
    handler({}, { connId: config.id, database, credentials });
  const connect = () => sessions.connect(config, 'fixture');
  return { config, connect, switchTo, sessions, connections, windows, transfers, drivers };
}

afterEach(() => { vi.useRealTimers(); });

describe('PostgreSQL 切库凭据和会话归属', () => {
  it('同一连接按已保存凭据切换三库，拒绝旧库请求，配置默认库保持不变', async () => {
    const { config, connect, switchTo, sessions, connections, drivers } = setup();
    await connect();
    for (const database of ['b', 'c', 'a']) {
      const previous = drivers.at(-1)!;
      await expect(switchTo(database)).resolves.toMatchObject({ data: { currentDatabase: database, state: 'connected' } });
      expect(previous.close).toHaveBeenCalledOnce();
      await expect(sessions.pgRunQuery({ connId: config.id, database: previous.database, sql: 'SELECT 1' }, 1))
        .rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    }
    expect(connections.passwordFor).toHaveBeenCalledTimes(3);
    expect(config.defaultDatabase).toBe('a');
    await sessions.disconnect(config.id);
  });

  it('非默认库空闲释放后重新连接该库，主动断开后按配置连接', async () => {
    vi.useFakeTimers();
    const { config, connect, sessions, drivers } = setup({ idleTimeoutMs: 500 });
    await connect();
    await sessions.pgSwitchDatabase(config, 'b', 'fixture', {});
    await vi.advanceTimersByTimeAsync(501);
    expect(sessions.stateOf(config.id)).toBe('closed');
    expect(drivers[1].close).toHaveBeenCalledOnce();
    await expect(connect()).resolves.toMatchObject({ currentDatabase: 'b' });
    await sessions.disconnect(config.id);
    await expect(connect()).resolves.toMatchObject({ currentDatabase: 'a' });
    await sessions.disconnect(config.id);
  });

  it('切库不会强制改成手输，网络中断后使用原库自动重连', async () => {
    vi.useFakeTimers();
    const { config, connect, sessions, drivers, connections } = setup();
    await connect();
    await sessions.pgSwitchDatabase(config, 'b', 'fixture', {});
    vi.mocked(drivers[1].query).mockRejectedValueOnce(Object.assign(new Error(), { code: 'ECONNRESET' }));
    await expect(sessions.pgCatalog(config, true)).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(sessions.stateOf(config.id)).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(1001);
    expect(connections.passwordFor).toHaveBeenCalledOnce();
    expect(sessions.stateOf(config.id)).toBe('connected');
    expect(drivers[2].database).toBe('b');
    await sessions.disconnect(config.id);
  });

  it('空闲清理尚未结束时重连，不会被旧驱动的收尾覆盖', async () => {
    vi.useFakeTimers();
    const { config, connect, sessions, drivers } = setup({ idleTimeoutMs: 500 });
    await connect();
    await sessions.pgSwitchDatabase(config, 'b', 'fixture', {});
    let finish!: () => void;
    vi.mocked(drivers[1].close).mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(501);
    expect(drivers[1].close).toHaveBeenCalledOnce();
    const pending = connect();
    await vi.advanceTimersByTimeAsync(0);
    finish();
    await expect(pending).resolves.toMatchObject({ currentDatabase: 'b' });
    await vi.advanceTimersByTimeAsync(0);
    await expect(sessions.pgSwitchDatabase(config, 'b', 'fixture', {})).resolves.toMatchObject({ currentDatabase: 'b' });
    await sessions.disconnect(config.id);
    expect(drivers[2].close).toHaveBeenCalledOnce();
  });

  it('既没有已存密码又未提供本次凭据时保留原会话', async () => {
    const { config, connect, switchTo, connections, sessions, drivers } = setup({ passwordEnc: null });
    await connect();
    connections.passwordFor.mockResolvedValueOnce(null);
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(drivers[0].close).not.toHaveBeenCalled();
    await sessions.disconnect(config.id);
  });

  it('明确手输 SSH 密码但未提供时保留原会话', async () => {
    const { config, connect, switchTo, sessions, drivers } = setup();
    config.ssh = { ...config.ssh, enabled: true, authType: 'password', promptEveryTime: true };
    await connect();
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(drivers[0].close).not.toHaveBeenCalled();
    await sessions.disconnect(config.id);
  });

  it('明确手输缺少密码时拒绝，不读取已存凭据', async () => {
    const { config, connect, switchTo, sessions, connections } = setup({ promptEveryTime: true, passwordEnc: null });
    await connect();
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(connections.passwordFor).not.toHaveBeenCalled();
    await expect(switchTo('b', { password: 'fixture' })).resolves.toMatchObject({ data: { currentDatabase: 'b' } });
    await sessions.disconnect(config.id);
  });

  it('没有活动会话不能绕过目录校验，已核准的切库认证失败后可用本次密码重试', async () => {
    const { config, connect, switchTo, sessions, drivers } = setup();
    await expect(switchTo('b', { password: 'fixture' })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(drivers).toHaveLength(0);
    await connect();
    await expect(switchTo('b', { password: 'invalid' })).rejects.toMatchObject({ code: '28P01' });
    expect(drivers[1].close).toHaveBeenCalledOnce();
    expect(sessions.isLive(config.id)).toBe(false);
    await expect(switchTo('c')).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    await expect(switchTo('b', { password: 'fixture' })).resolves.toMatchObject({ data: { currentDatabase: 'b' } });
    await sessions.disconnect(config.id);
  });

  it('多窗口、传输、无权限和等待期间改目标均在释放原库前拒绝', async () => {
    const { config, connect, switchTo, windows, transfers, connections, sessions, drivers } = setup();
    await connect();
    windows.count.mockReturnValueOnce(2);
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'BUSY' });
    transfers.hasConnectionTask.mockReturnValueOnce(false).mockReturnValueOnce(true);
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'BUSY' });
    await expect(switchTo('inaccessible')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    connections.get.mockReturnValueOnce(config).mockReturnValueOnce({ ...config, user: 'other' });
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    connections.get.mockReturnValueOnce(config).mockReturnValueOnce({ ...config, passwordEnc: 'cm90YXRlZA==' });
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(drivers).toHaveLength(1);
    expect(drivers[0].close).not.toHaveBeenCalled();
    await sessions.disconnect(config.id);
  });

  it('目录检查中禁止并发切库，若有其他窗口打开则保留原库', async () => {
    const { config, connect, switchTo, windows, sessions, drivers } = setup();
    await connect();
    vi.mocked(drivers[0].query).mockImplementationOnce(async () => {
      await expect(switchTo('c')).rejects.toMatchObject({ code: 'BUSY' });
      windows.count.mockReturnValue(2);
      return { command: 'SELECT', rowCount: 2, rows: [['a'], ['b']], fields: [], oid: 0 };
    });
    await expect(switchTo('b')).rejects.toMatchObject({ code: 'BUSY' });
    expect(drivers[0].close).not.toHaveBeenCalled();
    await sessions.disconnect(config.id);
  });

  it('有查询在途时禁止切库，原会话仍可用', async () => {
    const { config, connect, switchTo, sessions, drivers } = setup();
    await connect();
    vi.mocked(drivers[0].query).mockImplementationOnce(async () => {
      await expect(switchTo('b')).rejects.toMatchObject({ code: 'BUSY' });
      throw Object.assign(new Error(), { code: '42501' });
    });
    await expect(sessions.pgCatalog(config, true)).rejects.toMatchObject({ code: '42501' });
    expect(sessions.isLive(config.id)).toBe(true);
    expect(drivers[0].close).not.toHaveBeenCalled();
    await sessions.disconnect(config.id);
  });

  it.each(['CREDENTIAL_UNAVAILABLE', 'SSH_PASSWORD_UNAVAILABLE', 'PASSPHRASE_UNAVAILABLE'])(
    '%s 可以交给凭据补录流程，保留原会话', async code => {
      const { config, connect, switchTo, connections, sessions, drivers } = setup();
      await connect();
      const source = code === 'CREDENTIAL_UNAVAILABLE' ? connections.passwordFor : connections.sshCredentialsFor;
      source.mockRejectedValueOnce(Object.assign(new Error(), { code }));
      await expect(switchTo('b')).rejects.toMatchObject({ code });
      expect(drivers[0].close).not.toHaveBeenCalled();
      await sessions.disconnect(config.id);
    },
  );
});
