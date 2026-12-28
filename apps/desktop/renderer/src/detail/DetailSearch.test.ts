import { isValidElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import TextValueEditor from './TextValueEditor';
import JsonTreeView from './JsonTreeView';

// 在 node 下保留实际控件的事件处理器，按依赖重放两个详情组件的 effect。
type Slot = { value?: unknown; deps?: unknown[]; cleanup?: void | (() => void) };
const hooks = vi.hoisted(() => ({ slots: [] as Slot[], index: 0, writes: 0 }));
vi.mock('react', async original => {
  const slot = () => hooks.slots[hooks.index++] ??= {};
  function memo(fn: () => unknown, deps: unknown[]) {
    const s = slot();
    if (!s.deps || deps.some((d, i) => d !== s.deps![i])) {
      s.deps = deps;
      s.value = fn();
    }
    return s.value;
  }
  function effect(fn: () => void | (() => void), deps: unknown[]) {
    const s = slot();
    if (!s.deps || deps.some((d, i) => d !== s.deps![i])) {
      s.cleanup?.();
      s.deps = deps;
      s.cleanup = fn();
    }
  }
  return {
    ...await original<typeof import('react')>(),
    useRef: (current: unknown) => slot().value ??= { current },
    useMemo: memo, useEffect: effect, useLayoutEffect: effect,
    useState(initial: unknown) {
      const s = slot();
      if (!('value' in s)) s.value = typeof initial === 'function' ? initial() : initial;
      return [s.value, (v: unknown) => {
        hooks.writes++;
        s.value = typeof v === 'function' ? v(s.value) : v;
      }];
    },
  };
});

function unmount() {
  hooks.slots.forEach(s => s.cleanup?.());
  hooks.slots = [];
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { setTimeout: vi.fn(setTimeout), clearTimeout });
});
afterEach(() => { unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); });

type Control = {
  children?: unknown; 'data-testid'?: string; disabled?: boolean; ref?: { current: unknown };
  onClick(): void;
  onChange(e: { target: { value?: string; checked?: boolean } }): void;
  onKeyDown(e: { key: string; shiftKey: boolean; nativeEvent: { isComposing: boolean }; preventDefault(): void }): void;
};
function find(node: unknown, id: string): Control | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = find(child, id);
      if (found) return found;
    }
  }
  if (!isValidElement<Control>(node)) return;
  if (typeof node.type === 'function') return find((node.type as (p: Control) => unknown)(node.props), id);
  return node.props['data-testid'] === id ? node.props : find(node.props.children, id);
}

function detail(tree: boolean, padding = 1_100_000) {
  const escHookRef = { current: null as (() => void) | null };
  const onExitEditing = vi.fn();
  const prefix = tree ? 'json-tree-find-' : 'cv-editor-find-';
  let value = JSON.stringify({ a: 'red', gap: 'x'.repeat(padding), b: 'RED' });
  function render() {
    hooks.index = 0;
    return tree ? JsonTreeView({ source: value, escHookRef }) : TextValueEditor({
      value, baseValue: value, escHookRef, canCommit: false, onExitEditing,
      onChange: vi.fn(), onCommit: vi.fn(), onDiscardDraft: vi.fn(), onCopy: vi.fn(),
    });
  }
  // 先让依赖变化引起的状态更新生效，再读取对应控件。
  const control = (name: string) => {
    render();
    return find(render(), prefix + name)!;
  };
  function input(text: string) {
    control('input').onChange({ target: { value: text } });
    render();
  }
  render();
  control('toggle').onClick();
  input('red');
  return {
    control, input, escHookRef, onExitEditing,
    status: () => control('status').children,
    area: () => find(render(), 'cv-editor-textarea')!.ref!,
    replace: (next: string) => { value = next; render(); },
    collapse: () => find(render(), 'json-tree-collapse-all')!.onClick(),
  };
}

it('百万字符边界、跨块定位与截断提示沿用编辑器原有规则', () => {
  const d = detail(false, 0);
  const text = 'x'.repeat(199_999) + 'red' + 'x'.repeat(799_798) + 'red';
  d.replace(text.padEnd(1_000_000, 'x'));
  expect(d.status()).toBe('第 1/2 处');
  expect(vi.getTimerCount()).toBe(0);
  d.replace(text.padEnd(1_000_001, 'x'));
  expect(d.status()).toMatch(/搜索中.*1 处/);
  d.control('stop').onClick();
  const area = { focus: vi.fn(), setSelectionRange: vi.fn() };
  d.area().current = area;
  d.control('next').onClick();
  expect(area.focus).toHaveBeenCalledOnce();
  expect(area.setSelectionRange).toHaveBeenCalledWith(199_999, 200_002);
  d.replace('red'.repeat(5001));
  expect(d.status()).toBe('1/5000+ 处（命中过多，已截断）');
  expect(d.control('stop').disabled).toBe(true);
});

describe.each([false, true])('详情查找生命周期，JSON 树=%s', tree => {
  it('停止会撤销定时器，已排队的回调也不能覆盖已找到的结果', () => {
    const d = detail(tree);
    expect(d.status()).toMatch(/搜索中.*1 (处|个节点)/);
    const pending = vi.mocked(window.setTimeout).mock.calls.at(-1)![0] as () => void;
    d.control('stop').onClick();
    expect(d.status()).toMatch(/已取消.*1 (处|个节点)/);
    expect(vi.getTimerCount()).toBe(0);
    pending();
    vi.runAllTimers();
    expect(d.status()).toMatch(/已取消.*1 (处|个节点)/);
    expect(d.control('stop').disabled).toBe(true);
    expect(d.control('next').disabled).toBe(false);
  });

  it('大文本重搜、大小写、换词和内容变化均从首个命中开始', () => {
    const d = detail(tree);
    vi.runAllTimers();
    d.control('next').onClick();
    expect(d.status()).toContain('2/2');
    d.control('case').onChange({ target: { checked: true } });
    d.status();
    vi.runAllTimers();
    expect(d.status()).toContain('1/1');
    d.control('case').onChange({ target: { checked: false } });
    d.status();
    vi.runAllTimers();
    d.control('next').onClick();
    d.input('RED');
    vi.runAllTimers();
    expect(d.status()).toContain('1/2');
    d.control('next').onClick();
    if (tree) d.collapse();
    else d.replace('RED' + 'x'.repeat(1_100_000));
    d.status();
    vi.runAllTimers();
    expect(d.status()).toContain('1/1');
  });

  it('换词、Esc 与卸载令旧任务失效，重新打开可以再搜', () => {
    const d = detail(tree);
    const pending = vi.mocked(window.setTimeout).mock.calls.at(-1)![0] as () => void;
    d.input('missing');
    pending();
    vi.runAllTimers();
    expect(d.status()).toBe('无匹配');
    d.input('red');
    d.escHookRef.current!();
    expect(d.control('input')).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(d.onExitEditing).not.toHaveBeenCalled();
    d.control('toggle').onClick();
    d.input('RED');
    expect(d.status()).toContain('搜索中');
    const last = vi.mocked(window.setTimeout).mock.calls.at(-1)![0] as () => void;
    unmount();
    const writes = hooks.writes;
    last();
    vi.runAllTimers();
    expect(hooks.writes).toBe(writes);
    expect(d.escHookRef.current).toBeNull();
  });

  it('短文本同步定位，输入法回车不移动，Shift+Enter 向前循环', () => {
    const d = detail(tree, 0);
    expect(d.status()).toContain('1/2');
    const e = { key: 'Enter', shiftKey: true, nativeEvent: { isComposing: true }, preventDefault: vi.fn() };
    d.control('input').onKeyDown(e);
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(d.status()).toContain('1/2');
    e.nativeEvent.isComposing = false;
    d.control('input').onKeyDown(e);
    expect(e.preventDefault).toHaveBeenCalledOnce();
    expect(d.status()).toContain('2/2');
    d.control('next').onClick();
    expect(d.status()).toContain('1/2');
    d.input('');
    expect(d.status()).toBe('输入要查找的内容');
    expect(d.control('prev').disabled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
