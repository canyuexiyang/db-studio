import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const passwordFor = vi.fn(async () => null);
  const getTable = vi.fn(async () => ({
    columns: [{ name: 'hidden', dataType: 'int', mysqlInvisible: true }, { name: 'id', dataType: 'int' }],
  }));
  let worker: EventEmitter;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'dbstudio-export-test-'));
    postMessage.mockClear();
    passwordFor.mockClear();
    getTable.mockClear();
    worker = new EventEmitter();
    transfers = new TransferManager({
      connections: {
        get: () => defaultConnectionConfig({ defaultDatabase: 'connection_default' }),
        passwordFor,
      },
      sessions: { isLive: () => true, isChangingTarget: () => false, getTable },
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

  describe('导入预检与首次执行', () => {
    const request = (filePath: string) => ({ connId: 'c', format: 'csv' as const, filePath,
      database: 'db', table: 'people', hasHeader: true, mapping: ['name'], columns: [] });

    it('启动时已消失的已预检路径返回 SOURCE_CHANGED，旧直调仍为 NOT_FOUND', async () => {
      const req = request(join(directory, 'gone.csv'));
      await expect(transfers.importStart({ ...req, sourceVersion: 'sample' })).rejects.toMatchObject({
        code: 'SOURCE_CHANGED', message: expect.stringContaining('重新预检'),
      });
      await expect(transfers.importStart(req)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(passwordFor).not.toHaveBeenCalled();
      expect(postMessage).not.toHaveBeenCalled();
    });

    it('预览错误保留版本失效原因，缺少文件版本的预览不能流入向导', async () => {
      const filePath = join(directory, 'changed.csv');
      writeFileSync(filePath, 'name\nnew');
      const error = transfers.peekImportFile(filePath);
      worker.emit('message', { error: '需要重新预检', code: 'SOURCE_CHANGED' });
      await expect(error).rejects.toMatchObject({ code: 'SOURCE_CHANGED', message: '需要重新预检' });
      const missing = transfers.peekImportFile(filePath);
      worker.emit('message', { preview: { format: 'csv', rows: [['name'], ['new']], delimiter: ',' } });
      await expect(missing).rejects.toThrow(/版本/);
    });

    it('原样传递预览工作进程的版本给首次执行，无需 retryRows', async () => {
      const filePath = join(directory, 'valid.csv');
      writeFileSync(filePath, 'name\nnew');
      const pending = transfers.peekImportFile(filePath);
      const preview = { format: 'csv', rows: [['name'], ['new']], delimiter: ',', sourceVersion: 'version' };
      worker.emit('message', { preview });
      const sample = await pending;
      expect(sample).toEqual(preview);
      await transfers.importStart({ ...request(filePath), sourceVersion: sample.sourceVersion });
      expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ filePath, sourceVersion: 'version', retryRows: undefined }));
    });
  });

  it('无效 CSV 分隔符在取凭据、建暂存目录和启动导出任务前拒绝，原文件不变', async () => {
    const req = request('records_db', 'SELECT 1 AS id');
    writeFileSync(req.outputPath, '原文件');
    for (const value of ['', '"', ',"', '\r', '\n', '\0', '\ud800', '\udfff', 'abcde', false, 1, {}]) {
      const options = { delimiter: value as string };
      await expect(transfers.exportStart({ ...req, options })).rejects.toThrow('分隔符');
      await expect(transfers.exportStart({ ...req, sql: null, rows: [[1]], options })).rejects.toThrow('分隔符');
    }
    expect(passwordFor).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
    expect(readdirSync(directory)).toEqual(['rows.csv']);
    expect(readFileSync(req.outputPath, 'utf8')).toBe('原文件');
  });

  it.each(['csv', 'markdown', 'xlsx', 'json', 'sql'] as const)('%s 仅对 CSV 检查分隔符', async format => {
    const options = { delimiter: format === 'csv' ? '𠀀𠀀' : '"' };
    await transfers.exportStart({ ...request('records_db', 'SELECT 1'), format, options });
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ format, options }));
  });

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

  it.each([false, true])('单表核对标记随列签名传递，字段异常时保留原文件与清理暂存（带筛选 %s）', async filtered => {
    const columns = [{ name: 'id', dataType: 'int' }];
    const input = request('records_db', 'SELECT * FROM records WHERE id = ?');
    const req = { ...input, sql: filtered ? input.sql : null,
      verifyTableColumns: true, columns, params: filtered ? ['10'] : [] };
    writeFileSync(req.outputPath, '原文件');
    const { jobId } = await transfers.exportStart(req);
    const job = postMessage.mock.calls[0][0] as { outputPath: string };
    expect(job).toMatchObject({ columns, verifyTableColumns: true, params: req.params });
    expect(getTable).not.toHaveBeenCalled();
    expect(job.outputPath).not.toBe(req.outputPath);
    writeFileSync(job.outputPath, '半截内容');
    worker.emit('message', { type: 'error', fatal: true, message: '列变化', jobId });
    worker.emit('message', { type: 'done', jobId });
    expect(readFileSync(req.outputPath, 'utf8')).toBe('原文件');
    expect(readdirSync(directory)).toEqual(['rows.csv']);
  });

  it('旧表任务缺失表头时按 SELECT * 排除目录隐藏列', async () => {
    await transfers.exportStart({ ...request('records_db', ''), sql: null, params: [] });
    expect(getTable).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      columns: [{ name: 'id', dataType: 'int' }],
    }));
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
