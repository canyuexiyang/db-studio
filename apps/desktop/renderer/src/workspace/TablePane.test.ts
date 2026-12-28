import { isValidElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TablePane, type TablePaneProps } from './TablePane';

// 保留实际按钮回调，以同一份载荷重绘，模拟目录变化时计数还在途。
type Slot = { value?: unknown; deps?: unknown[]; cleanup?: (() => void) | void };
const hooks = vi.hoisted(() => ({ index: 0, slots: [] as Slot[] }));
vi.mock('react', async original => {
  const slot = () => hooks.slots[hooks.index++] ??= {};
  function effect(run: () => void | (() => void), deps: unknown[]) {
    const s = slot();
    if (s.deps && deps.every((d, i) => d === s.deps![i])) return;
    s.cleanup?.();
    s.deps = deps;
    s.cleanup = run();
  }
  return {
    ...await original<typeof import('react')>(),
    useImperativeHandle() {},
    useRef: (current: unknown) => slot().value ??= { current },
    useState(initial: unknown) {
      const s = slot();
      if (!('value' in s)) s.value = initial;
      return [s.value, (value: unknown) => { s.value = value; }];
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    useEffect: effect, useLayoutEffect: effect,
  };
});

function pane() {
  hooks.slots = [];
  const queryCountTable = vi.fn<(request: { queryId: string }) => Promise<string>>().mockResolvedValue('7');
  const queryCancel = vi.fn().mockResolvedValue(true);
  const backend = { queryCountTable, queryCancel };
  const source = {};
  const table = { name: 'orders', columns: [{ name: 'id', dataType: 'int', isPrimaryKey: true }] };
  const payload = { columns: [{ name: 'id' }], rowCount: 1 };
  const current = { id: 't', table, payload, filter: null, sorts: [], loadError: null };
  type ElementProps = { 'data-testid'?: string; disabled?: boolean; title?: string; children?: unknown; onClick(): void };
  function render(changes = {}) {
    hooks.index = 0;
    const props = { backend, tab: { ...current, ...changes }, source, active: true, handlers: {} };
    const root = TablePane(props as unknown as TablePaneProps);
    let button!: ElementProps;
    let output: unknown;
    function visit(node: unknown) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!isValidElement<ElementProps>(node)) return;
      if (node.props['data-testid'] === 'table-count') button = node.props;
      if (node.type === 'output') output = node.props.children;
      visit(node.props.children);
    }
    visit(root);
    return { button, output };
  }
  return { render, queryCountTable, queryCancel };
}

describe.each([
  ['筛选含隐藏列', { loadError: { kind: 'hidden-column', message: '未查询' } }],
  ['结构刷新未重载', { staleSchema: true }],
  ['载荷列不匹配', { payload: { columns: [{ name: 'old_id' }], rowCount: 1 } }],
] as const)('表计数：%s', (_, blocked) => {
  it('清掉旧计数、禁用按钮并在实际回调阻断，正常恢复后可再计数', async () => {
    const { render, queryCountTable } = pane();
    render().button.onClick();
    await Promise.resolve();
    expect(render().output).toEqual(['7', ' 行（精确）']);
    const state = render(blocked);
    expect(state.output).toBeUndefined();
    expect(state.button.disabled).toBe(true);
    expect(state.button.title).toContain('请先');
    state.button.onClick();
    expect(queryCountTable).toHaveBeenCalledTimes(1);
    const recovered = render();
    expect(recovered.output).toBeUndefined();
    expect(recovered.button.disabled).toBe(false);
    recovered.button.onClick();
    await Promise.resolve();
    expect(render().output).toEqual(['7', ' 行（精确）']);
  });

  it('主动取消在途请求，恢复后迟到的旧计数不会重新显示', async () => {
    const { render, queryCountTable, queryCancel } = pane();
    let finish!: (value: string) => void;
    queryCountTable.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render().button.onClick();
    render(blocked);
    expect(queryCancel).toHaveBeenCalledExactlyOnceWith(queryCountTable.mock.calls[0][0].queryId);
    render();
    finish('19');
    await Promise.resolve();
    expect(render().output).toBeUndefined();
  });
});
