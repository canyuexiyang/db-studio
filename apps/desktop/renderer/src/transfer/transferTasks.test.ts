import { describe, expect, it, vi } from 'vitest';
import type { Backend } from '../backend';
import { createTransferTasks, type TransferEvent, type TransferKind } from './transferTasks';

function fixture() {
  const listeners = new Map<TransferKind, (event: TransferEvent) => void>();
  const exportCancel = vi.fn(async () => true);
  const tasks = createTransferTasks({
    onTransferEvent: (kind: TransferKind, receive: (event: TransferEvent) => void) => {
      listeners.set(kind, receive);
      return () => listeners.delete(kind);
    },
    exportCancel,
  } as unknown as Backend);
  tasks.connect();
  return { tasks, exportCancel, emit: (kind: TransferKind, event: TransferEvent) => listeners.get(kind)?.(event) };
}

describe('传输任务窗口内存', () => {
  it('开始请求返回前的进度和终态可以回放，部分成功回调仅执行一次', () => {
    const { tasks, emit } = fixture();
    const refresh = vi.fn();
    emit('import', { jobId: 'early', type: 'progress', rowsDone: 9, rowsRead: 10 });
    emit('import', { jobId: 'early', type: 'done', rowsDone: 9, invalidRows: 1 });
    const latest = tasks.register({ jobId: 'early', kind: 'import', title: '样例', onTerminal: refresh });
    expect(latest).toMatchObject({ type: 'done', rowsRead: 10, invalidRows: 1 });
    expect(tasks.read()[0]).toMatchObject({ status: 'partial' });
    emit('import', { jobId: 'early', type: 'progress', rowsDone: 0 });
    emit('import', { jobId: 'early', type: 'done', rowsDone: 1 });
    expect(refresh).toHaveBeenCalledOnce();
    expect(tasks.read()[0].event?.rowsDone).toBe(9);
  });

  it('取消不把已经确认的进度重置为零', async () => {
    const { tasks, emit, exportCancel } = fixture();
    tasks.register({ jobId: 'export', kind: 'export', title: '样例' });
    emit('export', { jobId: 'export', type: 'progress', rowsWritten: 6 });
    await tasks.cancel('export');
    expect(exportCancel).toHaveBeenCalledExactlyOnceWith('export');
    emit('export', { jobId: 'export', type: 'cancelled', rowsWritten: 0 });
    expect(tasks.read()[0]).toMatchObject({ status: 'cancelled', event: { rowsWritten: 6 }, cancelling: false });
    expect(tasks.activeCount()).toBe(0);
  });
});
