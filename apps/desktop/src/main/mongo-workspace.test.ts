import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { SchemaCache } from '@dbstudio/core-schema-cache';
import type { MongoMutationPreview, MongoPage, MongoRole } from '@dbstudio/core-driver-mongodb/protocol';
import { SessionRegistry } from './session-registry.js';
import type { MongoSessionDriver } from './mongo-workspace.js';

const target = { database: 'shop', collection: 'orders.2026', kind: 'collection' as const };
const query = { connId: 'mongo-a', workspaceId: 'workspace-a', target, options: {} };
const config = defaultConnectionConfig({ id: query.connId, type: 'mongodb', mongoAuth: 'none', colorTag: 'red', readOnly: false });
const preview: MongoMutationPreview = { database: target.database, collection: target.collection, operation: 'updateOne',
  filter: '{}', update: '{}', options: '{}', changes: [] };

function page(cursor: string | null, token: string): MongoPage {
  return { payload: encodeColumnar([['_id']], ['_id']), types: [], missing: [], fields: [],
    sampleSize: 0, rows: [{ token }], cursor, truncated: false, editable: true };
}

function makeDriver(initialRole: MongoRole = 'standalone') {
  let role = initialRole;
  let notify: (() => void) | null = null;
  const driver = {
    engine: 'mongodb' as const, get role() { return role; }, serverVersion: '8.0.40', connected: true,
    connect: vi.fn(async () => ({ serverVersion: '8.0.40', elapsedMs: 1, mongoRole: role })),
    close: vi.fn(async () => {}), ping: vi.fn(async () => {}), cancel: vi.fn(async () => true), abortQuery: vi.fn(),
    listDatabases: vi.fn(async () => ['shop']), listCollections: vi.fn(async () => [target]), listIndexes: vi.fn(async () => []),
    query: vi.fn(async () => page('private-cursor', 'private-row')),
    nextPage: vi.fn(async () => page(null, 'private-row-second')),
    closeCursor: vi.fn(async () => {}), releaseDocuments: vi.fn(),
    readDocument: vi.fn(async () => ({ canonical: '{}', token: 'private-detail', editable: true, leaves: [] })),
    prepareMutation: vi.fn(async () => ({ preview })),
    applyMutation: vi.fn<MongoSessionDriver['applyMutation']>(async (_mutation, check) => {
      check?.();
      return { status: 'applied', matchedCount: 1, modifiedCount: 1, acknowledged: true };
    }),
    setOnRoleChange: vi.fn((callback: (() => void) | null) => { notify = callback; }),
  };
  return Object.assign(driver, {
    changeRole(next: MongoRole) {
      if (next === role) return;
      role = next;
      notify?.();
    },
  }) satisfies MongoSessionDriver;
}

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'dbstudio-mongo-scope-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function setup(initialRole?: MongoRole) {
  const driver = makeDriver(initialRole);
  const nextDriver = makeDriver();
  let connections = 0;
  const registry = new SessionRegistry(new SchemaCache(root), () => connections++ === 0 ? driver : nextDriver, null, null, 0);
  return { driver, registry, nextDriver, workspace: registry.mongo };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('MongoDB 主进程工作区', () => {
  it('禁用保活后仍广播 MongoDB 降级与恢复，释放后忽略旧驱动报告', async () => {
    const { driver, nextDriver, registry } = setup('primary');
    const events: (MongoRole | null | undefined)[] = [];
    registry.setOnStateChange(id => { events.push(registry.mongoRole(id)); });
    await expect(registry.connect(config, null)).resolves.toMatchObject({ mongoRole: 'primary' });
    expect(events.at(-1)).toBe('primary');
    driver.changeRole('secondary');
    expect(events.at(-1)).toBe('secondary');
    driver.changeRole('primary');
    expect(events.slice(-2)).toEqual(['secondary', 'primary']);
    expect(driver.ping).not.toHaveBeenCalled();

    const lateReport = driver.setOnRoleChange.mock.calls[0][0];
    await registry.disconnect(config.id);
    expect(driver.setOnRoleChange).toHaveBeenLastCalledWith(null);
    expect(events.at(-1)).toBeNull();
    await expect(registry.connect(config, null)).resolves.toMatchObject({ mongoRole: 'standalone' });
    const count = events.length;
    driver.changeRole('secondary');
    lateReport?.();
    expect(events).toHaveLength(count);
    expect(events.at(-1)).toBe('standalone');
    expect(nextDriver.ping).not.toHaveBeenCalled();
    await registry.disconnect(config.id);
  });

  it('游标和行标识绑定连接、窗口、标签及结构化目标，旧游标只能使用一次', async () => {
    const { driver, registry, workspace } = setup();
    await registry.connect(config, null);
    const initial = await workspace.query(query, 1);
    expect(initial.cursor).not.toBe('private-cursor');
    expect(initial.rows[0].token).not.toBe('private-row');
    const next = { ...query, cursor: initial.cursor! };
    const read = { ...query, rowToken: initial.rows[0].token! };
    await expect(workspace.nextPage(next, 2)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.nextPage({ ...next, workspaceId: 'other-tab' }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.nextPage({ ...next, target: { ...target, collection: 'other' } }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.readDocument(read, 2)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(driver.nextPage).not.toHaveBeenCalled();
    expect((await workspace.nextPage(next, 1)).cursor).toBeNull();
    expect(driver.nextPage).toHaveBeenCalledExactlyOnceWith('private-cursor');
    await expect(workspace.nextPage(next, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const detail = await workspace.readDocument(read, 1);
    expect(detail.token).not.toBe('private-detail');
    expect(driver.readDocument).toHaveBeenCalledExactlyOnceWith(target, 'private-row');
    await registry.disconnect(config.id);
  });

  it('重新读取详情、重新预演和只读切换都使旧计划失效，确认只能执行一次', async () => {
    const { driver, registry, workspace } = setup();
    await registry.connect(config, null);
    const { rows } = await workspace.query(query, 1);
    const read = { ...query, rowToken: rows[0].token! };
    const edits = [{ path: ['city'], value: '"上海"' }];
    const first = await workspace.readDocument(read, 1);
    const current = await workspace.readDocument(read, 1);
    await expect(workspace.prepare({ ...read, detailToken: first.token!, edits }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const intent = { ...read, detailToken: current.token!, edits };
    const stale = await workspace.prepare(intent, 1);
    const priorPolicy = await workspace.prepare(intent, 1);
    const confirm = { ...query, acknowledgeProduction: true };
    await expect(workspace.confirm({ ...confirm, planId: stale.planId }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    registry.mongoPolicyChanged(config.id, { ...config, readOnly: true });
    await expect(workspace.confirm({ ...confirm, planId: priorPolicy.planId }, 1)).rejects.toMatchObject({ code: 'READ_ONLY' });
    registry.mongoPolicyChanged(config.id, config);
    await expect(workspace.confirm({ ...confirm, planId: priorPolicy.planId }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const { planId } = await workspace.prepare(intent, 1);
    await expect(workspace.confirm({ ...confirm, planId }, 2)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.confirm({ ...confirm, planId, acknowledgeProduction: false }, 1)).rejects.toMatchObject({ code: 'VALIDATION' });
    expect(driver.applyMutation).not.toHaveBeenCalled();
    expect(await workspace.confirm({ ...confirm, planId }, 1)).toMatchObject({ status: 'applied', modifiedCount: 1 });
    await expect(workspace.confirm({ ...confirm, planId }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(driver.applyMutation).toHaveBeenCalledTimes(1);
    await registry.disconnect(config.id);
  });

  it('关闭窗口与休眠释放游标、原始行与会话，重连后拒绝原窗口的旧标识', async () => {
    const { driver, registry, nextDriver, workspace } = setup();
    await registry.connect(config, null);
    const closed = await workspace.query(query, 1);
    await workspace.releaseOwner(1);
    await workspace.releaseOwner(1);
    expect(driver.closeCursor).toHaveBeenCalledExactlyOnceWith('private-cursor');
    expect(driver.releaseDocuments).toHaveBeenCalledExactlyOnceWith(['private-row']);
    await expect(workspace.readDocument({ ...query, rowToken: closed.rows[0].token! }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const pending = await workspace.query(query, 1);
    expect(await registry.releaseAllForSuspend()).toEqual([config.id]);
    expect(driver.closeCursor).toHaveBeenCalledTimes(2);
    expect(driver.close).toHaveBeenCalledTimes(1);
    await registry.connect(config, null);
    await expect(workspace.nextPage({ ...query, cursor: pending.cursor! }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(nextDriver.nextPage).not.toHaveBeenCalled();
    await registry.disconnect(config.id);
  });

  it('提交等待驱动核对结构期间切换只读，发送前重新检查当前权限', async () => {
    const { driver, registry, workspace } = setup();
    let readOnly = false;
    registry.setReadOnlyProvider(() => readOnly);
    await registry.connect(config, null);
    const { rows } = await workspace.query(query, 1);
    const read = { ...query, rowToken: rows[0].token! };
    const detail = await workspace.readDocument(read, 1);
    const { planId } = await workspace.prepare({ ...read, detailToken: detail.token!, edits: [{ path: ['city'], value: '"上海"' }] }, 1);
    const confirming = deferred<void>();
    const send = deferred<void>();
    const write = vi.fn();
    driver.applyMutation.mockImplementationOnce(async (_plan, authorize) => {
      confirming.resolve();
      await send.promise;
      authorize?.();
      write();
      return { status: 'applied', modifiedCount: 1, matchedCount: 1, acknowledged: true };
    });
    const pending = workspace.confirm({ ...query, planId, acknowledgeProduction: true }, 1);
    const result = expect(pending).rejects.toMatchObject({ code: 'READ_ONLY' });
    await confirming.promise;
    readOnly = true;
    send.resolve();
    await result;
    expect(write).not.toHaveBeenCalled();
    await registry.disconnect(config.id);
  });

  it('取消只接受发起窗口和操作 ID，读操作与停止过程都结束前拒绝后续操作', async () => {
    const { driver, registry, workspace } = setup();
    await registry.connect(config, null);
    const initial = await workspace.query(query, 1);
    const readStarted = deferred<void>();
    const read = deferred<MongoPage>();
    const stop = deferred<boolean>();
    driver.nextPage.mockImplementationOnce(() => { readStarted.resolve(); return read.promise; });
    driver.cancel.mockImplementationOnce(() => stop.promise);
    const operationId = 'active-operation';
    const more = workspace.nextPage({ ...query, cursor: initial.cursor!, operationId }, 1);
    const result = expect(more).rejects.toMatchObject({ code: 'CANCELLED' });
    await readStarted.promise;
    expect(await workspace.cancel(config.id, operationId, 2)).toBe(false);
    expect(await workspace.cancel(config.id, 'other-operation', 1)).toBe(false);
    const cancelled = workspace.cancel(config.id, operationId, 1);
    read.resolve(page('private-next', 'no-rendered-row'));
    await expect(workspace.listDatabases({ connId: config.id }, 1)).rejects.toMatchObject({ code: 'BUSY' });
    stop.resolve(true);
    await result;
    expect(await cancelled).toBe(true);
    expect(driver.closeCursor).toHaveBeenCalledExactlyOnceWith('private-next');
    expect(await workspace.listDatabases({ connId: config.id }, 1)).toEqual(['shop']);
    await registry.disconnect(config.id);
  });
});
