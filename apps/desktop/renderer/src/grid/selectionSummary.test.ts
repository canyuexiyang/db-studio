import { SelectionModel } from '@dbstudio/core-grid-view';
import { isValidElement } from 'react';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataGrid, type DataGridProps } from './DataGrid';
import { GridDataSource } from './useGridData';

// 无 DOM：保留同一网格的选择模型和记忆值，按 React 更新顺序先清理旧 effect 再订阅。
type Slot = { value?: unknown; deps?: unknown[]; cleanup?: void | (() => void) };
const hooks = vi.hoisted(() => ({ slots: [] as Slot[], index: 0, pending: [] as (() => void)[] }));
vi.mock('react', async original => {
  const slot = () => hooks.slots[hooks.index++] ??= {};
  function changed(s: Slot, deps?: unknown[]) {
    if (deps && s.deps && deps.every((d, i) => d === s.deps![i])) return false;
    s.deps = deps;
    return true;
  }
  function memo(fn: () => unknown, deps: unknown[]) {
    const s = slot();
    if (changed(s, deps)) s.value = fn();
    return s.value;
  }
  function effect(fn: () => void | (() => void), deps: unknown[]) {
    const s = slot();
    if (!changed(s, deps)) return;
    s.cleanup?.();
    hooks.pending.push(() => { s.cleanup = fn(); });
  }
  return {
    ...await original<typeof import('react')>(),
    useId: () => 'grid', useImperativeHandle: () => {},
    useRef: (current: unknown) => slot().value ??= { current },
    useState(initial: unknown) {
      const s = slot();
      if (!('value' in s)) s.value = typeof initial === 'function' ? initial() : initial;
      return [s.value, (v: unknown) => { s.value = typeof v === 'function' ? v(s.value) : v; }];
    },
    useMemo: memo, useCallback: (fn: unknown, deps: unknown[]) => memo(() => fn, deps),
    useLayoutEffect: effect, useEffect: effect,
  };
});

function unmount() {
  hooks.slots.splice(0).forEach(slot => slot.cleanup?.());
  hooks.pending.length = 0;
}
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

type GridNode = {
  className?: string; children?: unknown;
  onKeyDown(event: { key: string; preventDefault(): void; isComposing?: boolean }): void;
  onMouseDown(event: { type: string; button: number; target: unknown }): void;
};
function find(node: unknown, className: string): GridNode | undefined {
  if (Array.isArray(node)) return node.map(n => find(n, className)).find(Boolean);
  if (!isValidElement<GridNode>(node)) return;
  return node.props.className === className ? node.props : find(node.props.children, className);
}

function grid(postgres: boolean, options: Partial<DataGridProps> = {}) {
  const source = new GridDataSource(encodeColumnar([[1, 'a'], [2, 'b'], [3, 'c']],
    [{ name: 'id', typeCode: 1 }, { name: 'name', typeCode: 3 }]));
  const columns = ['id', 'name'].map(name => ({ name, dataType: '', width: 100 }));
  return (onSelectionSummary?: DataGridProps['onSelectionSummary']) => {
    hooks.index = 0;
    const view = DataGrid({ source, postgres, columns, editable: false, sorts: [], onSelectionSummary, ...options,
      onSortChange() {}, onSave() {}, onPaste() {}, onDeleteRows() {}, onCellEdited() {} });
    hooks.pending.splice(0).forEach(run => run());
    const selection = hooks.slots.map(s => (s.value as { current?: unknown } | null)?.current)
      .find(value => value instanceof SelectionModel)!;
    return { selection, view };
  };
}

describe.each([false, true])('可见表格选中摘要 postgres=%s', postgres => {
  it('隐藏时撤下，重激活时重报同一组选区；内联回调更新不重复回报', () => {
    const render = grid(postgres);
    const report = vi.fn();
    render(report).selection.selectAll();
    render(report);
    expect(report).toHaveBeenLastCalledWith({ rows: 3, cells: 6 });
    report.mockClear();
    render();
    expect(report.mock.calls).toEqual([[null]]);
    render(s => report(s));
    render(s => report(s));
    expect(report.mock.calls).toEqual([[null], [{ rows: 3, cells: 6 }]]);
  });

  it('后台勾选行不报告，激活后立即回报，关闭使用最新回调撤回', () => {
    const render = grid(postgres);
    const rows = render().selection;
    rows.clearRanges(); // 行号单击先清除默认的 1×1 选区
    rows.selectRowOnly(1);
    rows.toggleRow(2);
    render();
    const first = vi.fn(), last = vi.fn();
    render(first);
    expect(first.mock.calls).toEqual([[{ rows: 2, cells: 4 }]]);
    render(last);
    unmount();
    expect(first).toHaveBeenCalledTimes(1);
    expect(last.mock.calls).toEqual([[null]]);
  });

  it('重渲染、选区统计与输入法不抢走树预览，明确键盘移动恢复本表焦点', () => {
    const onGridNavigate = vi.fn(), onActiveCellChange = vi.fn();
    const render = grid(postgres, { onGridNavigate, onActiveCellChange });
    render();
    const { view } = render(vi.fn());
    const viewport = find(view, 'grid-viewport')!;
    viewport.onKeyDown({ key: 'ArrowDown', isComposing: true, preventDefault() {} });
    expect(onGridNavigate).not.toHaveBeenCalled();
    viewport.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
    render(vi.fn());
    expect(onGridNavigate).toHaveBeenCalledTimes(1);
    expect(onActiveCellChange).toHaveBeenLastCalledWith({ row: 1, col: 0 });
  });

  it('连续两次主动点击同一格都能从树预览切回，空闲回报不算用户操作', () => {
    const onGridNavigate = vi.fn();
    const render = grid(postgres, { onGridNavigate });
    class Cell {
      closest() { return { dataset: { col: '0' }, parentElement: { dataset: { row: '0' } } }; }
    }
    vi.stubGlobal('Element', Cell);
    vi.stubGlobal('window', { addEventListener() {}, removeEventListener() {} });
    for (let i = 0; i < 2; i++) {
      const { view } = render();
      find(view, 'grid-rows')!.onMouseDown({ type: 'mousedown', button: 0, target: new Cell() });
      expect(render().selection.focus).toEqual({ row: 0, col: 0 });
    }
    expect(onGridNavigate).toHaveBeenCalledTimes(2);
  });
});
