import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { TableDesigner, type TableDesignerProps } from './TableDesigner';

// 让真实设计器的按钮和保存回调跨渲染共享状态。数据库及确认框只用内存替身。
const hooks = vi.hoisted(() => ({ i: 0, slots: [] as unknown[] }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useMemo: (fn: () => unknown) => fn(),
  useState(initial: unknown) {
    const i = hooks.i++;
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[i], (value: unknown) => {
      hooks.slots[i] = typeof value === 'function' ? value(hooks.slots[i]) : value;
    }];
  },
}));
vi.mock('../ui/useEscapeClose', () => ({ useEscapeClose() {} }));

type Control = {
  'data-testid'?: string; children?: unknown; disabled?: boolean; title?: string;
  onClick(): void; onChange(event: { target: { value: string } }): void;
};
function find(node: unknown, name: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, name)).find(Boolean);
  if (!isValidElement<Control>(node)) return;
  const p = node.props;
  return p['data-testid'] === name || p.children === name ? p : find(p.children, name);
}

it.each(['重读失败', '重读成功', '新建表'] as const)('%s 时区分阻塞错误与可收起报告', async mode => {
  hooks.slots = [];
  const editing = mode !== '新建表';
  const locked = mode === '重读失败';
  const col = (name: string) => ({ name, dataType: 'varchar', nullable: true, defaultValue: null, comment: null,
    isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null });
  const table = { name: 'orders', engine: 'InnoDB', comment: null, collation: null, columns: [col('id')] };
  const queryRun = vi.fn().mockRejectedValue(new Error('模拟保存失败'));
  if (editing) queryRun.mockResolvedValueOnce({ cancelled: false });
  const schemaGetTable = vi.fn(async () => {
    if (locked) throw new Error('模拟重读失败');
    return { table: { ...table, columns: [col('id'), col('added')] } };
  });
  const confirmDanger = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  const onClose = vi.fn();
  const props: TableDesignerProps = {
    backend: { queryRun, schemaGetTable } as unknown as TableDesignerProps['backend'],
    existingTable: editing ? table as TableDesignerProps['existingTable'] : null,
    database: 'demo', connId: 'test', databases: [], onClose, onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
  };
  function render() {
    hooks.i = 0;
    return TableDesigner(props);
  }
  const get = (name: string) => find(render(), name)!;
  const change = (name: string, value: string) => get(name).onChange({ target: { value } });
  if (editing) {
    get('designer-add-column').onClick();
    change('col-name-1', 'added');
    get('designer-add-column').onClick();
    change('col-name-2', 'pending');
  } else change('designer-table-name', 'orders');

  expect(get('designer-save').disabled).toBe(false);
  get('designer-save').onClick();
  await vi.waitFor(() => expect(get('designer-failure')).toBeDefined());
  expect(schemaGetTable).toHaveBeenCalledTimes(editing ? 1 : 0);
  expect(get('designer-save').disabled).toBe(locked);
  if (locked) expect(renderToStaticMarkup(render())).toContain('重新打开表设计器');
  get('designer-failure-close')?.onClick();
  expect(Boolean(get('designer-failure'))).toBe(locked);
  change(editing ? 'col-name-2' : 'designer-table-name', 'updated');
  if (editing) get('完整 DDL').onClick();
  expect(get('designer-save').disabled).toBe(locked);
  if (locked) expect(get('designer-save').title).toContain('重新打开表设计器');
  if (locked) expect(renderToStaticMarkup(render())).toContain('重新打开表设计器');
  // 直接调用回调，验证绕开按钮 disabled 也不能再次确认旧语句。
  get('designer-save').onClick();
  expect(confirmDanger).toHaveBeenCalledTimes(locked ? 1 : 2);
  expect(queryRun).toHaveBeenCalledTimes(editing ? 2 : 1);
  if (mode === '重读成功') {
    expect(confirmDanger.mock.calls[1][0].statements).toEqual(['ALTER TABLE `demo`.`orders` ADD COLUMN `updated` varchar NULL']);
  }
  get('designer-cancel').onClick();
  expect(onClose).toHaveBeenCalledOnce();
});
