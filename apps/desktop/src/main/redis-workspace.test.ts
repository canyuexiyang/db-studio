import { describe, expect, it, vi } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import type { RedisCommandResult, RedisEdit, RedisValueType } from '@dbstudio/core-driver-redis/protocol';
import { RedisWorkspace, type RedisSessionDriver } from './redis-workspace.js';
import { RedisWorkspaceError } from './redis-errors.js';

const db = { connId: 'redis-a', db: 14 };
const key = Uint8Array.of(0xff, 0);
const edit: RedisEdit = { kind: 'remove-set-member', member: Uint8Array.of(0x00) };
const byte = (n: number) => Uint8Array.of(n);

function setup() {
  const config = defaultConnectionConfig({ name: '主连接', type: 'redis', redisAuth: 'none', readOnly: false, group: '生产', colorTag: 'red' });
  const alternate = { ...config, name: '另一个同组连接'.repeat(12) };
  const checkWritable = vi.fn();
  const driver: RedisSessionDriver = {
    engine: 'redis', serverVersion: 'fixture', connected: true,
    connect: vi.fn(async () => ({ serverVersion: 'fixture', elapsedMs: 0 })),
    close: vi.fn(async () => {}), ping: vi.fn(async () => {}),
    cancel: vi.fn(async () => true), abortQuery: vi.fn(), selectDb: vi.fn(async () => {}),
    scan: vi.fn(async () => ({ keys: [], cursor: '18446744073709551614', truncated: false })),
    read: vi.fn(async () => ({ key, type: 'string' as RedisValueType, ttlMs: -1, length: 2, entries: [],
      nextOffset: 1, nextCursor: null, truncated: false })),
    command: vi.fn<RedisSessionDriver['command']>(),
    prepareMutation: vi.fn<RedisSessionDriver['prepareMutation']>(async (database, target) => ({ preview: {
      db: database, key: target, type: 'set', command: 'SREM', args: [target, byte(0)],
      before: true, after: false, expiresAtMs: -1, removesKey: true,
    } })),
    commitMutation: vi.fn<RedisSessionDriver['commitMutation']>(async (_plan, check) => {
      check?.();
      return { status: 'applied', reply: 1 };
    }),
  };
  const workspace = new RedisWorkspace((connId, action) => action({ driver, config: connId === 'redis-b' ? alternate : config, checkWritable, policyEpoch: 1 }));
  return { driver, workspace, checkWritable, config, alternate };
}

describe('Redis 主进程窗口与会话边界', () => {
  it('同组、同 DB、同键的预演返回各自绑定的完整连接名，且拒绝将预演投递到另一连接', async () => {
    const { workspace, config, alternate } = setup();
    const otherDb = { ...db, connId: 'redis-b' };
    const first = await workspace.prepare({ ...db, key, edit }, 1);
    const second = await workspace.prepare({ ...otherDb, key, edit }, 1);
    expect(first.environment).toEqual({ name: config.name, group: '生产', colorTag: 'red', production: true });
    expect(second.environment).toEqual({ name: alternate.name, group: '生产', colorTag: 'red', production: true });
    const approval = { acknowledgeKeyRemoval: true, acknowledgeProduction: true };
    await expect(workspace.confirm({ ...otherDb, ...approval, planId: first.planId }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.confirm({ ...db, ...approval, planId: second.planId }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.confirm({ ...db, ...approval, planId: first.planId }, 1)).resolves.toMatchObject({ status: 'applied' });
    await expect(workspace.confirm({ ...otherDb, ...approval, planId: second.planId }, 1)).resolves.toMatchObject({ status: 'applied' });
  });

  it('命令将纯结果完整交回，空页也保留非零续取句柄', async () => {
    const { driver, workspace } = setup();
    const first: RedisCommandResult = { value: ['77', [key]], cursor: '77', truncated: false };
    vi.mocked(driver.command).mockResolvedValueOnce(first).mockResolvedValueOnce({ value: ['11', []], cursor: '11', truncated: false });
    const initial = await workspace.command({ ...db, args: ['SCAN', '0'] }, 1);
    expect(initial.value).toEqual([initial.cursor, [key]]);
    expect(initial.cursor).not.toBe('77');
    await expect(workspace.command({ ...db, args: ['SCAN', initial.cursor!] }, 2)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.command({ ...db, args: ['SCAN', initial.cursor!, 'MATCH', 'other*'] }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const empty = await workspace.command({ ...db, args: ['SCAN', initial.cursor!] }, 1);
    expect(empty).toMatchObject({ value: [empty.cursor, []], cursor: expect.any(String) });
    expect(empty.cursor).not.toBe('11');
    expect(driver.command).toHaveBeenCalledTimes(2);
    expect(driver.command).toHaveBeenLastCalledWith(14, ['SCAN', '77']);
  });

  it('扫描和值游标绑定窗口、连接、DB、查询选项和物理键，使用一次后失效', async () => {
    const { driver, workspace } = setup();
    const request = { ...db, pattern: byte(97) };
    const scan = await workspace.scan(request, 1);
    expect(scan.keys).toEqual([]);
    expect(scan.cursor).toEqual(expect.any(String));
    expect(scan.cursor).not.toBe('18446744073709551614');
    const next = { ...request, cursor: scan.cursor };
    await expect(workspace.scan(next, 2)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.scan({ ...next, connId: 'redis-b' }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.scan({ ...next, db: 15 }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.scan({ ...next, pattern: byte(98) }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const page = await workspace.scan(next, 1);
    expect(driver.scan).toHaveBeenLastCalledWith(14, expect.objectContaining({ cursor: '18446744073709551614' }));
    await expect(workspace.scan(next, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await workspace.selectDb({ ...db, db: 15 }, 1);
    await expect(workspace.scan({ ...next, cursor: page.cursor }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });

    const detail = await workspace.read({ ...db, key }, 1);
    expect(detail).not.toHaveProperty('nextOffset');
    const read = { ...db, key, cursor: detail.cursor };
    await expect(workspace.read({ ...read, key: byte(0) }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await workspace.read(read, 1);
    expect(driver.read).toHaveBeenLastCalledWith(14, key, { offset: 1, cursor: undefined });
    await expect(workspace.read(read, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
  });

  it('预演必须经原窗口和 DB 确认，生产及删除键分别确认，提交一次后作废', async () => {
    const { driver, workspace } = setup();
    const { planId, environment } = await workspace.prepare({ ...db, key, edit }, 1);
    expect(environment.production).toBe(true);
    const request = { ...db, planId };
    await expect(workspace.confirm(request, 2)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.confirm({ ...request, db: 15 }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    await expect(workspace.confirm(request, 1)).rejects.toThrow('移除键');
    await expect(workspace.confirm({ ...request, acknowledgeKeyRemoval: true }, 1)).rejects.toThrow('生产环境');
    expect(driver.commitMutation).not.toHaveBeenCalled();
    const accepted = { ...request, acknowledgeKeyRemoval: true, acknowledgeProduction: true };
    expect(await workspace.confirm(accepted, 1)).toEqual({ status: 'applied', reply: 1 });
    await expect(workspace.confirm(accepted, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    expect(driver.commitMutation).toHaveBeenCalledTimes(1);
  });

  it('权限在线变化时在发出命令前再次拒绝，过期或会话失效的预演不能重用', async () => {
    const { driver, workspace, checkWritable } = setup();
    const start = () => workspace.prepare({ ...db, key, edit }, 1);
    const accepted = { ...db, acknowledgeKeyRemoval: true, acknowledgeProduction: true };
    const first = await start();
    const wire = vi.fn();
    vi.mocked(driver.commitMutation).mockImplementationOnce(async (_plan, check) => {
      checkWritable.mockImplementationOnce(() => { throw new RedisWorkspaceError('READ_ONLY', '已开启只读'); });
      check?.();
      wire();
      return { status: 'applied', reply: 1 };
    });
    await expect(workspace.confirm({ ...accepted, planId: first.planId }, 1)).rejects.toMatchObject({ code: 'READ_ONLY' });
    expect(wire).not.toHaveBeenCalled();
    const second = await start();
    workspace.invalidateConnection(db.connId);
    await expect(workspace.confirm({ ...accepted, planId: second.planId }, 1)).rejects.toMatchObject({ code: 'SOURCE_CHANGED' });
    const now = Date.now();
    const third = await start();
    const time = vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    try {
      await expect(workspace.confirm({ ...accepted, planId: third.planId }, 1)).rejects.toThrow('已过期');
    } finally {
      time.mockRestore();
    }
    expect(driver.commitMutation).toHaveBeenCalledTimes(1);
  });

  it('仅原窗口能停止当前句柄，操作与停止都结束后才可重新使用', async () => {
    const { driver, workspace } = setup();
    let reply: (page: Awaited<ReturnType<RedisSessionDriver['scan']>>) => void = () => { throw new Error('扫描未开始'); };
    let stop: (ack: boolean) => void = () => { throw new Error('取消未开始'); };
    vi.mocked(driver.scan).mockImplementationOnce(() => new Promise(resolve => { reply = resolve; }));
    vi.mocked(driver.cancel).mockImplementationOnce(() => new Promise(resolve => { stop = resolve; }));
    const operationId = 'scan-1';
    const scanning = workspace.scan({ ...db, operationId }, 1);
    const cancelled = expect(scanning).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(await workspace.cancel(db.connId, operationId, 2)).toBe(false);
    expect(await workspace.cancel('redis-b', operationId, 1)).toBe(false);
    const stopping = workspace.cancel(db.connId, operationId, 1);
    reply({ keys: [], cursor: '1', truncated: false });
    await expect(workspace.scan(db, 1)).rejects.toMatchObject({ code: 'BUSY' });
    stop(true);
    await cancelled;
    expect(await stopping).toBe(true);
    expect(await workspace.scan(db, 1)).toMatchObject({ cursor: expect.any(String) });
  });
});
