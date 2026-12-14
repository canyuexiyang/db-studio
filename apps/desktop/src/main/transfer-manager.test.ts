import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { TransferManager, type TransferManagerDeps } from './transfer-manager.js';

vi.mock('electron', () => ({ utilityProcess: {}, dialog: {} }));

describe('导出任务派发', () => {
  let directory: string;
  let transfers: TransferManager;
  const postMessage = vi.fn<(job: unknown) => void>();
  let worker: EventEmitter;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dbstudio-export-test-'));
    postMessage.mockClear();
    worker = new EventEmitter();
    transfers = new TransferManager({
      connections: {
        get: () => defaultConnectionConfig({ defaultDatabase: 'connection_default' }),
        passwordFor: async () => null,
      },
      sessions: { isLive: () => true, isChangingTarget: () => false },
      getWindow: () => null,
      fork: () => Object.assign(worker, { kill: () => true, postMessage }),
    } as unknown as TransferManagerDeps);
  });

  afterEach(() => {
    transfers.cancelAll();
    rmSync(directory, { recursive: true, force: true });
  });

  function request(database: string, sql: string) {
    return {
      connId: 'conn',
      format: 'csv' as const,
      outputPath: join(directory, 'rows.csv'),
      database,
      table: 'records',
      sql,
      params: ["a'?中"],
    };
  }

  it('SQL 占位符和参数值分别派发给导出 worker', async () => {
    const req = request('records_db', 'SELECT `name` FROM `records` WHERE `name` = ?');
    await transfers.exportStart(req);
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      sql: req.sql,
      params: ["a'?中"],
      connection: expect.objectContaining({ database: 'records_db' }),
    }));
  });

  it('带参数的写语句依旧不能派发', async () => {
    await expect(transfers.exportStart(request('records_db', 'DELETE FROM `records` WHERE `name` = ?')))
      .rejects.toMatchObject({ code: 'READ_ONLY' });
    expect(postMessage).not.toHaveBeenCalled();
  });

  it('拒绝无库上下文的重查，保留相同情况下的快照导出', async () => {
    const req = request('', 'SELECT 1 AS id');
    await expect(transfers.exportStart(req)).rejects.toThrow('无法确定查询使用的数据库');
    expect(postMessage).not.toHaveBeenCalled();

    const rows = [[1]];
    await transfers.exportStart({ ...req, sql: null, rows, columns: [{ name: 'id', dataType: 'int' }] });
    expect(postMessage).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      rows,
      connection: expect.objectContaining({ database: '' }),
    }));
  });

  it('快照逐批确认，拒绝所有者不符与同时发送，取消释放在途批次且保留原文件', async () => {
    const req = { ...request('', ''), sql: null, scope: 'snapshot' as const, snapshotRowCount: 2,
      columns: [{ name: 'id', dataType: 'int' }] };
    writeFileSync(req.outputPath, '原文件');
    const { jobId } = await transfers.exportStart(req);
    const batch = { jobId, offset: 0, rows: [[1]] };
    await expect(transfers.exportSnapshotWrite(batch, {} as never)).rejects.toThrow('任务不存在');
    const first = transfers.exportSnapshotWrite(batch);
    const receipt = vi.fn();
    void first.then(receipt);
    await expect(transfers.exportSnapshotWrite(batch)).rejects.toThrow('尚未写入');
    expect(receipt).not.toHaveBeenCalled();
    worker.emit('message', { type: 'snapshot-ack', jobId, offset: 1 });
    await first;
    expect(receipt).toHaveBeenCalledOnce();
    await expect(transfers.exportSnapshotWrite(batch)).rejects.toThrow('批次');
    const second = transfers.exportSnapshotWrite({ ...batch, offset: 1, rows: [[2]] });
    const failed = expect(second).rejects.toThrow('已取消');
    expect(await transfers.exportCancel(jobId)).toBe(true);
    await failed;
    expect(readFileSync(req.outputPath, 'utf8')).toBe('原文件');
  });
});
