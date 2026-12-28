import { createElement, isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { buildTree, flattenAll, flattenTree } from '@dbstudio/core-tree-view';
import { TreeView, type TreeViewProps } from './TreeView';

const connection = (id: string, group = '测试') => ({ ...defaultConnectionConfig(), id, name: id, group });
const shared = {
  name: 'shared', charset: null, collation: null,
  tables: [{ name: 'orders', kind: 'table' as const, comment: null, engine: null, collation: null,
    estimatedRows: 1, columns: [] }],
};
const roots = buildTree({
  connections: [connection('a'), connection('b'), connection('empty', '其他'),
    { ...connection('pg', '其他'), type: 'postgresql' }],
  schemas: { a: [{ ...shared, name: 'first' }, shared], b: [shared], empty: [] },
});
const all = flattenAll(roots);
const expanded = new Set(all.map(f => f.node.key));

type Row = {
  'data-node-key'?: string;
  'data-conn-id'?: string;
  'data-node-kind'?: string;
  style: { paddingLeft: number };
  onClick(): void;
};

/** 用真实树和组件取得可见行及对应的事件，避免仅验证扁平数组。 */
function render(overrides: Partial<TreeViewProps> = {}, query = '') {
  const onSelectNode = vi.fn();
  const onNewDatabase = vi.fn();
  const props = {
    roots, expanded, activeKey: null, onSelectNode, onNewDatabase,
    onExpandedChange: vi.fn(), onOpenObject: vi.fn(), ...overrides,
  };
  let rows: Row[] = [];
  let keyDown!: (key: string) => void;
  function Capture() {
    const tree = TreeView(props);
    rows = [];
    function visit(node: unknown) {
      if (Array.isArray(node)) { node.forEach(visit); return; }
      if (!isValidElement<Row & { children?: unknown; value: string; onChange(e: {target: {value: string}}): void }>(node)) return;
      if (node.type === 'input' && query !== node.props.value) node.props.onChange({ target: { value: query } });
      if (node.props['data-node-kind']) rows.push(node.props);
      else visit(node.props.children);
    }
    visit(tree);
    keyDown = key => tree.props.onKeyDown({ key, preventDefault() {} });
    return tree;
  }
  renderToStaticMarkup(createElement(Capture));
  return { rows, actions: rows.filter(r => r['data-node-kind'] === 'add-database'), keyDown, onSelectNode, onNewDatabase };
}

describe('连接树的新建数据库入口', () => {
  it('每个展开的 MySQL 连接在全部可见后代之后仅追加一行，缩进始终与库同级', () => {
    const { rows, actions, onNewDatabase } = render();
    expect(actions).toHaveLength(3);
    expect(rows.filter(r => r['data-node-key']).map(r => r['data-node-key'])).toEqual(all.map(f => f.node.key));
    for (const id of ['a', 'b', 'empty']) {
      const index = rows.findIndex(row => row['data-node-key'] === 'conn:' + id);
      const conn = rows[index];
      const action = actions.find(row => row['data-conn-id'] === id)!;
      expect(action.style.paddingLeft).toBe(conn.style.paddingLeft + 15);
      const end = rows.indexOf(action);
      expect(end).toBeGreaterThan(index);
      if (id === 'empty') expect(end).toBe(index + 1);
      else expect(rows[end - 1]['data-node-kind']).toBe('kind');
      if (rows[end + 1]) expect(rows[end + 1].style.paddingLeft).toBeLessThanOrEqual(conn.style.paddingLeft);
      action.onClick();
      expect(onNewDatabase).toHaveBeenLastCalledWith(id);
    }
    expect(onNewDatabase).toHaveBeenCalledTimes(3);
  });

  it('收起末库后紧接库行，收起连接或分组、搜索、无回调时不插入多余入口', () => {
    const open = new Set(expanded);
    open.delete('db:a:shared');
    open.delete('conn:b');
    open.delete(roots.find(group => group.label === '其他')!.key);
    const { rows, actions } = render({ expanded: open });
    expect(actions.map(row => row['data-conn-id'])).toEqual(['a']);
    expect(rows[rows.indexOf(actions[0]) - 1]['data-node-key']).toBe('db:a:shared');
    expect(render({ onNewDatabase: undefined }).actions).toEqual([]);
    const search = render({}, 'orders');
    expect(search.actions).toEqual([]);
    expect(search.rows.some(r => r['data-node-kind'] === 'object')).toBe(true);
  });

  it('键盘下移仍跳到下一条真实树节点，不能触发新建', () => {
    const flat = flattenTree(roots, expanded);
    const index = flat.findIndex(f => f.node.key === 'conn:b');
    const { keyDown, onSelectNode, onNewDatabase } = render({ activeKey: flat[index - 1].node.key });
    keyDown('ArrowDown');
    expect(onSelectNode).toHaveBeenCalledExactlyOnceWith(flat[index].node);
    expect(onNewDatabase).not.toHaveBeenCalled();
  });
});
