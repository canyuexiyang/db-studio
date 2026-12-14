import { describe, expect, it, vi } from 'vitest';
import { splitStatements } from '@dbstudio/core-sql-editor';
import { runQueryBatch } from './queryBatch';

describe('查询批次', () => {
  it('逐条发布结果，后续请求使用实际会话库，失败重试从原库及断点继续', async () => {
    const spans = splitStatements('USE log_db; SELECT 1; SELECT 2;');
    const after = vi.fn();
    const failed = vi.fn();
    let failSecond = true;
    const execute = vi.fn(async (_span, index: number, database: string | null) => {
      if (index === 1 && failSecond) {
        expect(after).toHaveBeenCalledTimes(1);
        throw new Error('查询失败');
      }
      return { currentDatabase: index === 0 ? 'log_db' : database, elapsedMs: 4, cancelled: false };
    });
    const stopped = await runQueryBatch({ spans, from: 0, database: 'order_db', execute, before: vi.fn(), after, failed });
    expect(stopped).toEqual({ failedIndex: 1, database: 'log_db' });
    expect(execute.mock.calls.map(([, index, database]) => [index, database])).toEqual([[0, 'order_db'], [1, 'log_db']]);
    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ index: 1, database: 'log_db', status: 'failed', elapsedMs: expect.any(Number) }), expect.any(Error));
    failSecond = false;
    await runQueryBatch({ spans, from: stopped.failedIndex!, database: stopped.database, execute, before: vi.fn(), after, failed });
    expect(execute.mock.calls.slice(2).map(([, index, database]) => [index, database])).toEqual([[1, 'log_db'], [2, 'log_db']]);
  });

  it('取消后发布该语句的取消状态，剩余语句未发送', async () => {
    const execute = vi.fn(async () => ({ currentDatabase: null, elapsedMs: 1, cancelled: true }));
    const after = vi.fn();
    const result = await runQueryBatch({
      spans: splitStatements('SELECT 1; SELECT 2'), from: 0, database: 'order_db', execute, before: vi.fn(), after, failed: vi.fn(),
    });
    expect(result).toEqual({ failedIndex: null, database: 'order_db' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledWith({ index: 0, database: 'order_db', status: 'cancelled', elapsedMs: 1 }, expect.anything());
  });
});
