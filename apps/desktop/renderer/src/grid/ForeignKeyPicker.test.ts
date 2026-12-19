import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ForeignKeyPicker, type ForeignKeyPickerProps } from './ForeignKeyPicker';

// Vitest 没有 DOM。保留组件的事件处理器，按依赖重放 effect 和清理，用虚拟时钟控制防抖。
type Slot = { value?: unknown; deps?: unknown[]; cleanup?: (() => void) | void };
const hooks = vi.hoisted(() => ({ index: 0, slots: [] as Slot[], writes: 0 }));
vi.mock('react', async original => {
  const slot = () => hooks.slots[hooks.index++] ??= {};
  function changed(s: Slot, deps: unknown[]) {
    if (s.deps && deps.every((d, i) => d === s.deps![i])) return false;
    s.deps = deps;
    return true;
  }
  function effect(fn: () => void | (() => void), deps: unknown[]) {
    const s = slot();
    if (changed(s, deps)) { s.cleanup?.(); s.cleanup = fn(); }
  }
  return {
    ...await original<typeof import('react')>(),
    useRef: (current: unknown) => slot().value ??= { current },
    useCallback(fn: unknown, deps: unknown[]) {
      const s = slot();
      if (changed(s, deps)) s.value = fn;
      return s.value;
    },
    useState(initial: unknown) {
      const s = slot();
      if (!('value' in s)) s.value = initial;
      return [s.value, (value: unknown) => {
        hooks.writes++;
        s.value = typeof value === 'function' ? value(s.value) : value;
      }];
    },
    useEffect: effect, useLayoutEffect: effect,
  };
});

function unmount() { hooks.slots.forEach(s => s.cleanup?.()); }
beforeEach(() => {
  hooks.slots = [];
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout, clearTimeout, innerWidth: 1200, innerHeight: 800,
    addEventListener: vi.fn(), removeEventListener: vi.fn() });
});
afterEach(() => { unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); });

type Lookup = ForeignKeyPickerProps['lookup'];
type Result = Awaited<ReturnType<Lookup>>;
const result = (...values: string[]) => ({ items: values.map(value => ({ value, label: value })), truncated: false });
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
function pending() {
  let resolve!: (value: Result) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Result>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
type Control = { children?: unknown; 'data-testid'?: string; onClick: () => void; onChange: (e: { target: { value: string } }) => void };
function find(node: unknown, id: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, id)).find(Boolean);
  if (!isValidElement<Control>(node)) return;
  return node.props['data-testid'] === id ? node.props : find(node.props.children, id);
}

async function picker() {
  hooks.index = 0;
  const lookup = vi.fn<Lookup>(async (_, kw) => kw ? result(kw) : { ...result('1000', '1001'), truncated: true });
  const props: ForeignKeyPickerProps = { lookup, onClose: vi.fn(), onPick: vi.fn(), anchor: { x: 5, y: 5, width: 160 },
    fk: { column: 'user_id', referencedDatabase: 'db', referencedTable: 'user', referencedColumn: 'id', displayColumn: null } };
  function render() {
    hooks.index = 0;
    return ForeignKeyPicker(props);
  }
  const view = () => renderToStaticMarkup(render());
  const input = (value: string) => { find(render(), 'fk-filter')!.onChange({ target: { value } }); render(); };
  function press(key: string, isComposing = false) {
    const e = { key, nativeEvent: { isComposing }, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    render().props.onKeyDown(e);
    return e;
  }
  render();
  await wait(0);
  expect(view()).toContain('1000');
  return { props, lookup, render, view, input, press };
}

describe('外键候选值只接受当前可见结果', () => {
  it('防抖开始即撤下旧选项、截断提示和键盘光标，过期点击无效，清空恢复默认', async () => {
    const { props, lookup, render, input, view, press } = await picker();
    const oldItem = find(render(), 'fk-item')!;
    press('ArrowDown');
    input('1678');
    oldItem.onClick();
    press('Enter');
    expect(props.onPick).not.toHaveBeenCalled();
    expect(view()).not.toMatch(/fk-item|仅显示前/);
    await wait(199);
    input(' 1789 ');
    await wait(200);
    expect(lookup.mock.calls.map(c => c[1])).toEqual([null, '1789']);
    expect(view()).toContain('1789');
    press('Enter');
    expect(props.onPick).toHaveBeenCalledWith('1789');
  });

  it.each(['', '   '])('清空为 %j 重新加载默认项，迟到错误不出现', async value => {
    const { lookup, input, view } = await picker();
    const old = pending();
    lookup.mockReturnValueOnce(old.promise);
    input('1726');
    await wait(200);
    input(value);
    await wait(200);
    old.reject(new Error('旧错误'));
    await wait(0);
    expect(lookup.mock.calls.map(c => c[1])).toEqual([null, '1726', null]);
    expect(view()).toContain('1001');
    expect(view()).toContain('仅显示前');
    expect(view()).not.toContain('旧错误');
  });

  it('加载期间不能选中已隐藏的项，下一次防抖期间不接纳上一次结果', async () => {
    const { props, lookup, input, view, press } = await picker();
    const old = pending();
    lookup.mockReturnValueOnce(old.promise);
    input('1778');
    await wait(200);
    press('ArrowDown');
    expect(press('Enter').stopPropagation).toHaveBeenCalled();
    expect(props.onPick).not.toHaveBeenCalled();
    input('1791');
    old.resolve({ ...result('1778'), truncated: true });
    await wait(199);
    expect(view()).not.toMatch(/fk-item|1778|仅显示前/);
    await wait(1);
    press('Enter');
    expect(props.onPick).toHaveBeenCalledWith('1791');
  });

  it.each(['无结果', '无权限', '失败'])('%s 时拦截 Enter，组合输入与 Esc 保持原操作', async status => {
    const { props, lookup, view, input, press } = await picker();
    if (status === '失败') lookup.mockRejectedValueOnce(new Error('读取失败'));
    else lookup.mockResolvedValueOnce(status === '无结果' ? result() : null);
    input('1811');
    await wait(200);
    expect(view()).toContain(status === '失败' ? '读取失败' : status === '无结果' ? '没有候选值' : '无权限');
    const key = press('Enter');
    expect(key.preventDefault).toHaveBeenCalledOnce();
    expect(key.stopPropagation).toHaveBeenCalledOnce();
    expect(props.onPick).not.toHaveBeenCalled();
    expect(press('Enter', true).preventDefault).not.toHaveBeenCalled();
    press('Escape', true);
    expect(props.onClose).not.toHaveBeenCalled();
    press('Escape');
    expect(props.onClose).toHaveBeenCalledOnce();
  });

  it('回调引用变化不重复查询，键盘与点击仍填入原值', async () => {
    const { props, lookup, render, press } = await picker();
    props.lookup = (fk, keyword) => lookup(fk, keyword);
    render();
    await wait(250);
    expect(lookup).toHaveBeenCalledOnce();
    press('ArrowDown');
    press('Enter');
    expect(props.onPick).toHaveBeenLastCalledWith('1001');
    press('ArrowUp');
    find(render(), 'fk-item')!.onClick();
    expect(props.onPick).toHaveBeenLastCalledWith('1000');
  });

  it('卸载后丢弃在途结果', async () => {
    const { input, lookup } = await picker();
    const old = pending();
    lookup.mockReturnValueOnce(old.promise);
    input('1203');
    await wait(200);
    unmount();
    const before = hooks.writes;
    old.resolve(result('1203'));
    await wait(0);
    expect(hooks.writes).toBe(before);
  });
});
