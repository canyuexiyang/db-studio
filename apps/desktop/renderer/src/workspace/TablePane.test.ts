import { isValidElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { DataGrid, type GridColumn } from '../grid/DataGrid';
import { buildUpdateCopy } from '../grid/rowKeyCopy';
import { GridDataSource } from '../grid/useGridData';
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
  type GridProps = {
    columns: GridColumn[]; locateColumns: string[]; editable: boolean; onUndo(): void;
    onFollowForeignKey?: unknown; onLookupForeignKeyValues?: unknown; onFindReferencingRows?: unknown;
  };
  const onUndo = vi.fn();
  const handlers = { onFollowForeignKey: vi.fn(), onLookupForeignKeyValues: vi.fn(), onFindReferencingRows: vi.fn() };
  function render(changes = {}, readOnly = false) {
    hooks.index = 0;
    const props = { backend, tab: { ...current, ...changes }, source, active: true, handlers, onUndo, readOnly };
    const root = TablePane(props as unknown as TablePaneProps);
    let button!: ElementProps;
    let output: unknown;
    let grid: GridProps | undefined;
    let banner: unknown;
    function visit(node: unknown) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!isValidElement<ElementProps>(node)) return;
      if (node.props['data-testid'] === 'table-count') button = node.props;
      if (node.props['data-testid'] === 'readonly-banner') banner = node.props.children;
      if (node.type === DataGrid) grid = node.props as unknown as GridProps;
      if (node.type === 'output') output = node.props.children;
      visit(node.props.children);
    }
    visit(root);
    return { button, output, grid, banner };
  }
  return { render, queryCountTable, queryCancel, onUndo };
}

it('旧载荷与旧结构配对时可查看、撤销，过期定位键不能复制 UPDATE，重读后恢复新复合键', () => {
  const { render, onUndo } = pane();
  const names = ['a', 'b', 'label'];
  const table = {
    name: 'orders', kind: 'table', uniqueGroups: [['a'], ['b']],
    columns: names.map((name, i) => ({ name, dataType: i < 2 ? 'int' : 'varchar(64)', isUnique: i < 2 })),
  };
  const initial = { table, payload: encodeColumnar([[1, 2, 'old']], names) };
  const fresh = { ...table, uniqueGroups: [['a', 'b']] };
  const selection = { ranges: [], focusRow: 0, columnIndexes: [0, 1, 2] };
  const readonly = render(initial, true).grid!;
  expect(readonly.editable).toBe(false);
  expect(readonly.locateColumns).toEqual(['a']);
  expect(readonly.onFollowForeignKey).toBeTypeOf('function');
  expect(readonly.onFindReferencingRows).toBeTypeOf('function');
  expect(readonly.onLookupForeignKeyValues).toBeTypeOf('function');
  const { grid, banner } = render({ ...initial, staleSchema: true, pendingSchema: fresh }, true);
  expect(grid?.editable).toBe(false);
  expect(banner).toMatch(/结构.*刷新/);
  grid!.onUndo();
  expect(onUndo).toHaveBeenCalledWith('t');
  expect(grid!.locateColumns).toEqual([]);
  expect(grid!.onFollowForeignKey).toBeUndefined();
  expect(grid!.onFindReferencingRows).toBeUndefined();
  expect(grid!.onLookupForeignKeyValues).toBeUndefined();
  const source = new GridDataSource(initial.payload);
  expect(buildUpdateCopy(source, grid!.columns, grid!.locateColumns, selection, 'db', 'orders'))
    .toEqual({ text: '', reason: '无法复制 UPDATE：缺少表名或定位键' });
  expect(render({ ...initial, table: { ...table, columns: [...table.columns].reverse() } }).grid).toBeUndefined();
  const payload = encodeColumnar([[1, 3, 'old']], names);
  const next = render({ table: fresh, payload }).grid!;
  expect(next.editable).toBe(true);
  expect(next.locateColumns).toEqual(['a', 'b']);
  expect(buildUpdateCopy(new GridDataSource(payload), next.columns, next.locateColumns, selection, 'db', 'orders').text)
    .toBe("UPDATE `db`.`orders` SET `label` = 'old' WHERE `a` = 1 AND `b` = 3;");
});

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
