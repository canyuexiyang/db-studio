import { describe, expect, it, vi } from 'vitest';
import type { Backend } from '../backend';
import { createTransferTasks, scriptErrorText, type TransferEvent, type TransferKind } from './transferTasks';

function fixture() {
  const listeners = new Map<TransferKind, (event: TransferEvent) => void>();
  const exportCancel = vi.fn(async () => true);
  const saveBinary = vi.fn(async (_name: string, _data: ArrayBuffer) => 'saved');
  const tasks = createTransferTasks({
    onTransferEvent: (kind: TransferKind, receive: (event: TransferEvent) => void) => {
      listeners.set(kind, receive);
      return () => listeners.delete(kind);
    },
    exportCancel,
    saveBinary,
  } as unknown as Backend);
  tasks.connect();
  return { tasks, exportCancel, saveBinary, emit: (kind: TransferKind, event: TransferEvent) => listeners.get(kind)?.(event) };
}

describe('传输任务窗口内存', () => {
  it('脚本窗口和任务中心的错误文案区分语句序号和原文件行号，旧结果保留原样', () => {
    const issue = { no: 2, message: '列不存在', sql: 'SELECT private_data' };
    expect(scriptErrorText({ ...issue, line: 7 })).toBe('第 2 条 · 第 7 行 · 列不存在');
    expect(scriptErrorText(issue)).toBe('第 2 条 · 列不存在');
    for (const line of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, '7', '=2+2']) {
      expect(scriptErrorText({ ...issue, line: line as number })).toBe('第 2 条 · 列不存在');
    }
  });

  it.each([false, true])('脚本报告沿用行号与语句序号两列，拒绝无效行号和原始错误内容（早到 %s）', async early => {
    const { tasks, emit, saveBinary } = fixture();
    const register = () => tasks.register({ jobId: 'script', kind: 'script', title: 'private.sql' });
    if (!early) register();
    const lines = [7, 7, undefined, 0, -2, 3.5, Number.MAX_SAFE_INTEGER + 1, '=2+2', Number.MAX_SAFE_INTEGER];
    const errors = lines.map((line, i) => ({
      no: i + 2, line: line as number | undefined, message: 'private_data', sql: 'SELECT private_data', errno: 1054,
    }));
    emit('script', { jobId: 'script', type: 'done', failed: 12, errorsTruncated: true, errors });
    if (early) register();
    await tasks.saveErrorReport('script');
    const csv = new TextDecoder('utf8', { ignoreBOM: true }).decode(saveBinary.mock.calls[0][1]);
    const [header, ...records] = csv.trimEnd().split('\r\n');
    expect(header).toBe('\ufeff类型,阶段,已确认写入行数,已执行,已确认提交,已回滚,结果未知,失败计数,样本说明,行号,语句序号,原因');
    expect(records).toEqual(['7', '7', '', '', '', '', '', '', '9007199254740991'].map((line, i) =>
      `SQL 脚本,失败,,,,,,12,仅包含已收集的样本,${line},${i + 2},MySQL 错误 1054`));
  });

  it('定点数越界错误报告不导出原值', async () => {
    const { tasks, emit, saveBinary } = fixture();
    tasks.register({ jobId: 'price', kind: 'import', title: '示例' });
    emit('import', { jobId: 'price', type: 'done', rowsDone: 0, invalidRows: 1,
      invalidDetail: [{ fileRow: 9, reason: '1234.5678', reasonCode: 'decimal' }] });
    await tasks.saveErrorReport('price');
    const csv = new TextDecoder().decode(saveBinary.mock.calls[0][1]);
    expect(csv).toContain('9,,定点数超出字段范围或精度');
    expect(csv).not.toContain('1234.5678');
  });

  it('传输错误报告按整数越界分类，不导出原值', async () => {
    const { tasks, emit, saveBinary } = fixture();
    tasks.register({ jobId: 'range', kind: 'import', title: '示例' });
    emit('import', { jobId: 'range', type: 'done', rowsDone: 0, invalidRows: 1,
      invalidDetail: [{ fileRow: 3, reason: '9999999999', reasonCode: 'range' }] });
    await tasks.saveErrorReport('range');
    const csv = new TextDecoder().decode(saveBinary.mock.calls[0][1]);
    expect(csv).toContain('3,,整数超出字段范围');
    expect(csv).not.toContain('9999999999');
  });

  it('Unicode 导入错误报告保留行号和固定原因，不复制输入原文', async () => {
    const { tasks, emit, saveBinary } = fixture();
    tasks.register({ jobId: 'bad', kind: 'import', title: '示例' });
    emit('import', { jobId: 'bad', type: 'done', rowsDone: 1, invalidRows: 1,
      invalidDetail: [{ fileRow: 7, reason: '私密\ud800', reasonCode: 'unicode' }] });
    await tasks.saveErrorReport('bad');
    const csv = new TextDecoder().decode(saveBinary.mock.calls[0][1]);
    expect(csv).toContain('7,,Unicode 字符不完整');
    expect(csv).not.toMatch(/私密|�/);
  });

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

  it('脚本的成功应答全部回滚时不显示部分成功', () => {
    const { tasks, emit } = fixture();
    tasks.register({ jobId: 'script', kind: 'script', title: '例子' });
    emit('script', { jobId: 'script', type: 'done', executed: 3, committed: 0, rolledBack: 3, failed: 1, aborted: true });
    expect(tasks.read()[0]).toMatchObject({ status: 'failed', event: { executed: 3, rolledBack: 3 } });
  });

  it('脚本被取消时，保留已确认提交数，把尚未处置的写入归入未知', () => {
    const { tasks, emit } = fixture();
    tasks.register({ jobId: 'script', kind: 'script', title: '例子' });
    emit('script', { jobId: 'script', type: 'progress', executed: 5, committed: 3, pending: 2 });
    emit('script', { jobId: 'script', type: 'cancelled' });
    expect(tasks.read()[0]).toMatchObject({ status: 'cancelled', event: { committed: 3, unknown: 2, pending: 0 } });
  });

  it('任务中心保存全部已收集的错误样本，包含截断与序号，只输出脱敏原因', async () => {
    const { tasks, emit, saveBinary } = fixture();
    const privateValue = 'private-value-x';
    tasks.register({ jobId: 'import', kind: 'import', title: '/Users/private/path' });
    emit('import', { jobId: 'import', type: 'done', rowsDone: 3, invalidRows: 5, invalidDetailsTruncated: true,
      invalidDetail: [2, 3, 4, 6].map((fileRow) => ({ fileRow, reason: `非法数值 ${privateValue}`, reasonCode: 'number' })) });
    await tasks.saveErrorReport('import');
    const [name, bytes] = saveBinary.mock.calls[0];
    const csv = new TextDecoder().decode(bytes);
    expect(name).toBe('传输错误报告.csv');
    expect(csv).toContain('数值格式不正确');
    expect(csv).toMatch(/6,.*,数值格式不正确/);
    expect(csv).toContain('仅包含已收集的样本');
    expect(csv).not.toContain(privateValue);
    expect(csv).not.toContain('/Users/private/path');
  });

  it('启动 IPC 返回前即计入活动任务，返回后原位接续早到的状态', async () => {
    const { tasks, emit } = fixture();
    let resolve!: (value: { jobId: string }) => void;
    const launched = tasks.start({ kind: 'import', title: '导入目标' }, () => new Promise((done) => { resolve = done; }));
    expect(tasks.activeCount()).toBe(1);
    expect(tasks.read()[0]).toMatchObject({ status: 'starting', title: '导入目标' });
    emit('import', { jobId: 'job', type: 'progress', rowsDone: 5 });
    resolve({ jobId: 'job' });
    expect(await launched).toMatchObject({ jobId: 'job', early: { rowsDone: 5 } });
    expect(tasks.activeCount()).toBe(1);
    expect(tasks.read()).toMatchObject([{ jobId: 'job', status: 'running' }]);
  });

  it('启动失败立即清掉占位，窗口关闭时不会继续提示有任务', async () => {
    const { tasks } = fixture();
    const started = tasks.start({ kind: 'script', title: '脚本' }, async () => { throw new Error('取消凭据'); });
    expect(tasks.activeCount()).toBe(1);
    await expect(started).rejects.toThrow('取消凭据');
    expect(tasks.activeCount()).toBe(0);
    expect(tasks.read()).toEqual([]);
  });
});
