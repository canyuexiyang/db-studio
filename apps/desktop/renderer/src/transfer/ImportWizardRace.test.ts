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
const escapeClose = vi.hoisted(() => vi.fn());
vi.mock('../ui/useEscapeClose', () => ({ useEscapeClose: escapeClose }));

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

type Control = { onClick?: () => void; onChange?: (event: { target: { value: string } }) => void; disabled?: boolean;
  title?: string; value?: string };
function find(node: unknown, name: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, name)).find(Boolean);
  if (!isValidElement<Control & { 'data-testid'?: string; children?: unknown }>(node)) return;
  const props = node.props;
  return props['data-testid'] === name || props.children === name || (node.type === 'select' && props.value === name)
    ? props : find(props.children, name);
}

function wizard(table = DEMO_TABLE_META, database = 'db') {
  hooks.slots = [];
  const close = vi.fn();
  const start = vi.fn();
  const pick = vi.fn<Backend['importPickPath']>();
  const peek = vi.fn<Backend['importPeek']>();
  const toast = vi.fn();
  const backend = { importPickPath: pick, importPeek: peek, importStart: start, onTransferEvent: () => () => {} } as unknown as Backend;
  function render(initialFilePath?: string) {
    hooks.index = 0;
    hooks.effects = [];
    return ImportWizard({ backend, initialFilePath, table, connId: 'c', database,
      onClose: close, onToast: toast, onImported: vi.fn() });
  }
  function mount(path?: string) {
    render(path);
    const cleanups = hooks.effects.map(effect => effect());
    return () => cleanups.forEach(cleanup => cleanup?.());
  }
  const click = async (name: string) => { find(render(), name)!.onClick!(); await tick(); };
  return { pick, peek, toast, render, mount, click, close, start };
}

describe('导入向导校验目标标识符', () => {
  it('表头冲突提示跳过，手动跳过另一列后预览与启动参数只包含剩余原名', async () => {
    const columns = ['rate', ' rate', 'note', 'extra'].map(name => ({ ...DEMO_TABLE_META.columns[0], name, dataType: 'int' }));
    const { peek, pick, click, render, start } = wizard({ ...DEMO_TABLE_META, name: 't', columns });
    pick.mockResolvedValueOnce('rates.csv');
    peek.mockResolvedValueOnce({ ...sample(), rows: [['RATE', 'rate', ' rate', 'Note'], ['9', '1', '2', '3']] });
    start.mockResolvedValue({ jobId: 'mock' });
    await click('import-pick-file');
    expect(renderToStaticMarkup(render())).toMatch(/RATE[^<]*跳过/);
    await click('重新自动映射');
    find(render(), 'note')!.onChange!({ target: { value: '' } });
    await click('import-next-3');
    await click('import-preview-sql');
    expect(renderToStaticMarkup(render())).toContain('INSERT INTO `db`.`t` (`rate`, ` rate`) VALUES (&#x27;1&#x27;, &#x27;2&#x27;);');
    await click('import-next-4');
    await click('import-confirm');
    expect(start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mapping: [null, 'rate', ' rate', null] }));
  });

  const meta = (name: string, column: string) => ({ ...DEMO_TABLE_META, name,
    columns: [column, 'safe'].map(n => ({ ...DEMO_TABLE_META.columns[0], name: n, dataType: 'int' })) });
  const long = '列'.repeat(65);
  it.each([['a\0b', 't', 'remark'], ['db', '', 'remark'], ['db', long, 'remark'], ['db', 't', long],
    ['db', 't', {} as string]])('目标不合法时保持可编辑，说明原因并允许退出（%s / %s / %s）', async (db, name, column) => {
    const { peek, pick, click, render, start, close } = wizard(meta(name, column), db);
    pick.mockResolvedValueOnce('input.csv');
    peek.mockResolvedValueOnce(sample('1'));
    await click('import-pick-file');
    const view = render();
    const reason = find(view, 'import-next-3')?.title;
    expect(reason).toMatch(/导入目标|标识符|映射/);
    expect(find(view, 'import-next-3')?.disabled).toBe(true);
    const html = renderToStaticMarkup(view);
    expect(html).toContain('data-testid="import-mapping"');
    expect(html).toContain('>' + reason + '<');
    expect(html).not.toContain('全部通过');
    expect(escapeClose.mock.lastCall?.[1]).toBe(true);
    escapeClose.mock.lastCall![0]();
    expect(close).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  });

  it('自动匹配到缺失列名不能作为用户手动跳过并提交其余列', async () => {
    const { peek, pick, click, render, start } = wizard(meta('t', null as unknown as string));
    pick.mockResolvedValueOnce('data.csv');
    peek.mockResolvedValueOnce({ ...sample(), rows: [['other', 'safe'], ['1', '2']] });
    await click('import-pick-file');
    expect(find(render(), 'import-next-3')?.disabled).toBe(true);
    expect(renderToStaticMarkup(render())).toContain('列映射');
    expect(start).not.toHaveBeenCalled();
  });

  it('待确认时目标失效也会提示并禁用导入，允许退回重新映射', async () => {
    const table = meta('t', 'remark');
    const { peek, pick, click, render, start } = wizard(table);
    pick.mockResolvedValueOnce('data.csv');
    peek.mockResolvedValueOnce(sample('7'));
    await click('import-pick-file');
    await click('import-next-3');
    await click('import-next-4');
    table.name = '';
    expect(find(render(), 'import-confirm')?.disabled).toBe(true);
    expect(renderToStaticMarkup(render())).toContain('无法预览');
    await click('上一步');
    expect(find(render(), 'import-next-4')?.disabled).toBe(true);
    expect(renderToStaticMarkup(render())).not.toContain('全部通过');
    expect(start).not.toHaveBeenCalled();
  });

  it('改映射后解除错误，反引号名称可正常预演并保留待确认状态', async () => {
    const { peek, pick, click, render, start } = wizard(meta('minutes`24', long), 'data`base');
    pick.mockResolvedValueOnce('file.csv');
    peek.mockResolvedValueOnce(sample('1'));
    await click('import-pick-file');
    expect(find(render(), 'import-next-3')?.disabled).toBe(true);
    find(render(), long)!.onChange!({ target: { value: 'safe' } });
    expect(find(render(), 'import-next-3')?.disabled).toBe(false);
    await click('import-next-3');
    await click('import-preview-sql');
    expect(renderToStaticMarkup(render())).toContain('INSERT INTO `data``base`.`minutes``24` (`safe`) VALUES');
    expect(find(render(), 'import-next-4')?.disabled).toBe(false);
    await click('import-next-4');
    expect(find(render(), 'import-confirm')).toBeDefined();
    expect(start).not.toHaveBeenCalled();
  });
});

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
