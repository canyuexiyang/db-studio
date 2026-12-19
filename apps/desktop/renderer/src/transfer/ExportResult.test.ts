import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Backend } from '../backend';
import { ExportDone } from './ExportModal';
import { TransferTaskCenter } from './TransferTaskCenter';
import { createTransferTasks, type TransferEvent, type TransferKind } from './transferTasks';

// 服务端渲染直接读取当前任务快照，模拟先于任务注册到达的进度和终态。
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}));

describe('XLSX 完成页和传输任务', () => {
  it.each([0, 1, 3, 27])('两处显示一致的 %i 格修正提醒，只有节选才说明上限', count => {
    let emit!: (event: TransferEvent) => void;
    const tasks = createTransferTasks({
      onTransferEvent(kind: TransferKind, receive: typeof emit) {
        if (kind === 'export') emit = receive;
        return () => {};
      },
    } as unknown as Backend);
    tasks.connect();
    const cells = ['Sheet1!AA2', 'Sheet1!B3', 'Sheet2!C4'].slice(0, count);
    const result = { rowsWritten: 7, elapsedMs: 300, bytes: 512, ...(count && { xlsxCorrections: { count, cells } }) };
    emit({ jobId: 'excel', type: 'progress', rowsWritten: 6 });
    emit({ jobId: 'excel', type: 'done', ...result });
    const early = tasks.register({ jobId: 'excel', kind: 'export', title: '示例' });
    expect(early).toMatchObject(result);
    emit({ jobId: 'excel', type: 'progress', rowsWritten: 1 });
    expect(tasks.read()[0]).toMatchObject({ status: 'done', event: result });
    const modal = renderToStaticMarkup(createElement(ExportDone, { result: early! }));
    const center = renderToStaticMarkup(createElement(TransferTaskCenter, { tasks, onClose: () => {} }));
    expect(modal).toContain('共 7 行 · 0.3s · 512 B');
    expect(center).toContain('已处理 7 行');
    for (const html of [modal, center]) {
      if (!count) {
        expect(html).not.toMatch(/清理|截断|单元格/);
        continue;
      }
      expect(html).toContain(count + ' 个单元格');
      expect(html).toContain('清理');
      expect(html).toContain('截断');
      expect(html).toContain(cells.join('、'));
      expect(html.includes('仅列前 3 个')).toBe(count > 3);
      expect(html).not.toContain('错误详情');
    }
  });
});
