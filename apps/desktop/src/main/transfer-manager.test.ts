import { mkdtempSync, rmSync } from 'node:fs';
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

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dbstudio-export-test-'));
    postMessage.mockClear();
    transfers = new TransferManager({
      connections: {
        get: () => defaultConnectionConfig({ defaultDatabase: 'connection_default' }),
        passwordFor: async () => null,
      },
      sessions: { isLive: () => true },
      getWindow: () => null,
      fork: () => ({ on: () => undefined, kill: () => true, postMessage }),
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
});
