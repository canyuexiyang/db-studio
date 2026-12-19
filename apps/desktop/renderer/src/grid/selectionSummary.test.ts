import { SelectionModel } from '@dbstudio/core-grid-view';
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
afterEach(unmount);

function grid(postgres: boolean) {
  const source = new GridDataSource(encodeColumnar([[1, 'a'], [2, 'b'], [3, 'c']],
    [{ name: 'id', typeCode: 1 }, { name: 'name', typeCode: 3 }]));
  const columns = ['id', 'name'].map(name => ({ name, dataType: '', width: 100 }));
  return (onSelectionSummary?: DataGridProps['onSelectionSummary']) => {
    hooks.index = 0;
    DataGrid({ source, postgres, columns, editable: false, sorts: [], onSelectionSummary,
      onSortChange() {}, onSave() {}, onPaste() {}, onDeleteRows() {}, onCellEdited() {} });
    hooks.pending.splice(0).forEach(run => run());
    return hooks.slots.map(s => (s.value as { current?: unknown } | null)?.current)
      .find(value => value instanceof SelectionModel)!;
  };
}

describe.each([false, true])('可见表格选中摘要 postgres=%s', postgres => {
  it('隐藏时撤下，重激活时重报同一组选区；内联回调更新不重复回报', () => {
    const render = grid(postgres);
    const report = vi.fn();
    render(report).selectAll();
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
    const rows = render();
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
});
