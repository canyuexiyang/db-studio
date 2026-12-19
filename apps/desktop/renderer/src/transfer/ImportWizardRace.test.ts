import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ImportPeekResult } from '../../../src/shared/ipc-channels.js';
import type { Backend } from '../backend';
import { DEMO_TABLE_META } from '../demoData';
import { ImportWizard } from './ImportWizard';

// 在无 DOM 的测试进程中保留向导自身的状态和事件处理器，手动交付每次选择及采样的结果。
type Effect = () => void | (() => void);
const hooks = vi.hoisted(() => ({ index: 0, slots: [] as unknown[], effects: [] as Effect[] }));
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState(initial: unknown) {
    const i = hooks.index++;
    if (!(i in hooks.slots)) hooks.slots[i] = initial;
    return [hooks.slots[i], (value: unknown) => {
      hooks.slots[i] = typeof value === 'function' ? value(hooks.slots[i]) : value;
    }];
  },
  useRef: (current: unknown) => hooks.slots[hooks.index++] ??= { current },
  useMemo: (make: () => unknown) => make(),
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: Effect) => hooks.effects.push(effect),
  useLayoutEffect: (effect: Effect) => hooks.effects.push(effect),
}));
vi.mock('../ui/useEscapeClose', () => ({ useEscapeClose() {} }));

function pending<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>(done => setImmediate(done));
const sample = (...data: string[]): ImportPeekResult => ({
  format: 'csv', delimiter: ',', rows: [['remark'], ...data.map(value => [value])],
});

type Control = { onClick?: () => void; onChange?: (event: { target: { value: string } }) => void; disabled?: boolean };
function find(node: unknown, name: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, name)).find(Boolean);
  if (!isValidElement<Control & { 'data-testid'?: string; children?: unknown }>(node)) return;
  const props = node.props;
  return props['data-testid'] === name || props.children === name ? props : find(props.children, name);
}

function wizard() {
  hooks.slots = [];
  const pick = vi.fn<Backend['importPickPath']>();
  const peek = vi.fn<Backend['importPeek']>();
  const toast = vi.fn();
  const backend = { importPickPath: pick, importPeek: peek, onTransferEvent: () => () => {} } as unknown as Backend;
  function render(initialFilePath?: string) {
    hooks.index = 0;
    hooks.effects = [];
    return ImportWizard({ backend, initialFilePath, table: DEMO_TABLE_META, connId: 'c', database: 'db',
      onClose: vi.fn(), onToast: toast, onImported: vi.fn() });
  }
  function mount(path?: string) {
    render(path);
    const cleanups = hooks.effects.map(effect => effect());
    return () => cleanups.forEach(cleanup => cleanup?.());
  }
  const click = async (name: string) => { find(render(), name)!.onClick!(); await tick(); };
  return { pick, peek, toast, render, mount, click };
}

describe('导入向导的异步预览', () => {
  it.each(['成功', '空样本', '失败'])('第二份已进入步骤三，第一份迟到的%s不再生效', async outcome => {
    const { pick, peek, toast, render, click } = wizard();
    const first = pending<ImportPeekResult>();
    pick.mockResolvedValueOnce('old.csv').mockResolvedValueOnce('new.csv');
    peek.mockReturnValueOnce(first.promise).mockResolvedValueOnce(sample('新文件'));
    await click('import-pick-file');
    await click('import-pick-file');
    expect(peek.mock.calls.map(call => call[0])).toEqual(['old.csv', 'new.csv']);
    await click('import-next-3');
    const before = renderToStaticMarkup(render());
    expect(before).toContain('data-testid="import-preview"');
    expect(before).toContain('新文件');
    if (outcome === '失败') first.reject(new Error('旧文件'));
    else first.resolve(outcome === '成功' ? sample('旧文件') : { ...sample(), format: 'csv', rows: [] });
    await tick();
    expect(renderToStaticMarkup(render())).toBe(before);
    expect(toast).not.toHaveBeenCalled();
  });

  it('旧选择框返回路径时不再开始采样，取消重选保留原映射，确认重选后旧样本不能继续', async () => {
    const { pick, peek, render, click } = wizard();
    const oldPick = pending<string | null>();
    const next = pending<ImportPeekResult>();
    pick.mockReturnValueOnce(oldPick.promise).mockResolvedValueOnce('header.csv').mockResolvedValueOnce(null).mockResolvedValueOnce('new.csv');
    peek.mockResolvedValueOnce(sample()).mockReturnValueOnce(next.promise);
    await click('import-pick-file');
    await click('import-pick-file');
    oldPick.resolve('old.csv');
    await tick();
    expect(peek.mock.calls.map(call => call[0])).toEqual(['header.csv']);
    const header = renderToStaticMarkup(render());
    await click('重新选择文件…');
    expect(renderToStaticMarkup(render())).toBe(header);
    await click('重新选择文件…');
    expect(find(render(), 'import-next-3')?.disabled ?? true).toBe(true);
    expect(renderToStaticMarkup(render())).not.toContain('header.csv');
    next.resolve(sample('新文件'));
    await tick();
    expect(renderToStaticMarkup(render())).toContain('new.csv');
    expect(find(render(), 'import-next-3')?.disabled).toBe(false);
  });

  it('拖入新文件后，之前的分隔符重读不能覆盖新样本', async () => {
    const { peek, render, mount } = wizard();
    const reparse = pending<ImportPeekResult>();
    peek.mockResolvedValueOnce(sample('原始')).mockReturnValueOnce(reparse.promise).mockResolvedValueOnce(sample('新文件'));
    const cleanup = mount('old.csv');
    await tick();
    find(render('old.csv'), 'import-delimiter')!.onChange!({ target: { value: ';' } });
    cleanup();
    mount('new.csv');
    await tick();
    expect(peek.mock.calls.map(call => call[0])).toEqual(['old.csv', 'old.csv', 'new.csv']);
    const before = renderToStaticMarkup(render('new.csv'));
    expect(before).toContain('new.csv');
    expect(find(render('new.csv'), 'import-next-3')?.disabled).toBe(false);
    reparse.resolve({ ...sample('旧数据'), delimiter: ';' });
    await tick();
    expect(renderToStaticMarkup(render('new.csv'))).toBe(before);
  });

  it('首次拖入已开始读取后，StrictMode 对同一路径重放挂载仍只采样一次并接收其结果', async () => {
    const { peek, render, mount } = wizard();
    const delayed = pending<ImportPeekResult>();
    peek.mockReturnValue(delayed.promise);
    const cleanup = mount('drop-one.csv');
    await tick();
    expect(peek).toHaveBeenCalledOnce();
    cleanup();
    mount('drop-one.csv');
    await tick();
    expect(peek).toHaveBeenCalledOnce();
    delayed.resolve(sample('一次采样'));
    await tick();
    expect(renderToStaticMarkup(render('drop-one.csv'))).toContain('drop-one.csv');
    expect(find(render('drop-one.csv'), 'import-next-3')?.disabled).toBe(false);
  });

  it.each(['取消', '卸载'])('%s 后不再弹出异步读取错误', async action => {
    const { peek, toast, mount, click } = wizard();
    const delayed = pending<ImportPeekResult>();
    peek.mockReturnValueOnce(delayed.promise);
    const cleanup = mount('dropped.csv');
    await tick();
    expect(peek).toHaveBeenCalledOnce();
    if (action === '取消') await click('取消');
    else cleanup();
    delayed.reject(new Error('迟到的错误'));
    await tick();
    expect(toast).not.toHaveBeenCalled();
  });
});
