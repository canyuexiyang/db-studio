import { readFileSync } from 'node:fs';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { emptyForeignKey, emptyIndex, type TableDesign } from '@dbstudio/core-table-designer';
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
  if (p['data-testid'] === name || p.title === name || p.children === name || (Array.isArray(p.children) && p.children[0] === name)) return p;
  return find(p.children, name);
}

it('只读连接仍可编辑并查看两种预览，权限切换不丢草稿，直接调用也不能保存', async () => {
  hooks.slots = [];
  const queryRun = vi.fn();
  const confirmDanger = vi.fn().mockResolvedValue(false);
  const props: TableDesignerProps = {
    backend: { queryRun } as unknown as TableDesignerProps['backend'], database: 'demo', connId: 'ro', databases: [],
    existingTable: { name: 'orders', kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null,
      comment: null, columns: [{ name: 'id', dataType: 'int', nullable: false, defaultValue: null, comment: null,
        isPrimaryKey: true, isUnique: false, autoIncrement: false, charset: null, collation: null }] },
    readOnly: true, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
  };
  function render() {
    hooks.i = 0;
    return TableDesigner(props);
  }
  const get = (name: string) => find(render(), name)!;
  const save = () => get('designer-save');
  expect(save().title).toContain('只读');
  props.readOnly = false;
  expect(save().title).toContain('没有结构改动');
  expect(save().disabled).toBe(true);
  props.readOnly = true;
  expect(get('designer-add-column').disabled).toBe(false);
  get('designer-add-column').onClick();
  get('col-name-1').onChange({ target: { value: 'extra' } });
  expect(renderToStaticMarkup(render())).toMatch(/ALTER TABLE .* ADD COLUMN .*extra/);
  get('完整 DDL').onClick();
  expect(renderToStaticMarkup(render())).toMatch(/CREATE TABLE [\s\S]*extra/);
  expect(save().disabled).toBe(true);
  expect(save().title).toContain('只读');
  await save().onClick();
  expect(confirmDanger).not.toHaveBeenCalled();
  props.readOnly = false;
  expect(save().disabled).toBe(false);
  expect(save().title).toBeUndefined();
  await save().onClick();
  expect(confirmDanger).toHaveBeenCalledOnce();
  props.readOnly = true;
  await save().onClick();
  expect(save().disabled).toBe(true);
  expect(confirmDanger).toHaveBeenCalledOnce();
  expect(queryRun).not.toHaveBeenCalled();
});

it('新建表也服从只读权限，模拟执行中显示原因并阻止再次提交', async () => {
  hooks.slots = [];
  let finish!: () => void;
  const queryRun = vi.fn(() => new Promise(resolve => { finish = () => resolve({ cancelled: true }); }));
  const confirmDanger = vi.fn().mockResolvedValue(true);
  const props: TableDesignerProps = {
    backend: { queryRun } as unknown as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
    existingTable: null, readOnly: true, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
  };
  const get = (name: string) => {
    hooks.i = 0;
    return find(TableDesigner(props), name)!;
  };
  get('designer-table-name').onChange({ target: { value: 'new_table' } });
  expect(get('designer-save').disabled).toBe(true);
  await get('designer-save').onClick();
  expect(confirmDanger).not.toHaveBeenCalled();
  props.readOnly = false;
  const pending = get('designer-save').onClick();
  await vi.waitFor(() => expect(queryRun).toHaveBeenCalledOnce());
  for (const name of ['designer-save', 'designer-cancel']) {
    expect(get(name).disabled).toBe(true);
    expect(get(name).title).toContain('执行中');
  }
  await get('designer-save').onClick();
  expect(confirmDanger).toHaveBeenCalledOnce();
  finish();
  await pending;
  expect(get('designer-save').disabled).toBe(false);
  expect(get('designer-save').title).toBeUndefined();
});

it('表设计器底栏只对禁用按钮降低透明度并还原默认光标', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const style = css.match(/\.designer-modal\s*>\s*footer button:disabled\s*\{([^}]*)\}/)?.[1];
  expect(style).toMatch(/opacity:\s*0\.42;/);
  expect(style).toMatch(/cursor:\s*default;/);
});

it.each([true, false])('添加未选字段的索引后可继续编辑或删除，改表模式 %s', editing => {
  hooks.slots = [];
  const confirmDanger = vi.fn();
  const props: TableDesignerProps = {
    backend: {} as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
    existingTable: editing ? { name: 'orders', kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null,
      comment: null, columns: [{ name: 'id', dataType: 'int', nullable: false, defaultValue: null, comment: null,
        isPrimaryKey: true, isUnique: false, autoIncrement: false, charset: null, collation: null }] } : null,
    readOnly: false, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
  };
  function render() {
    hooks.i = 0;
    return TableDesigner(props);
  }
  const get = (name: string) => find(render(), name)!;
  if (editing) {
    get('designer-add-column').onClick();
    get('col-name-1').onChange({ target: { value: 'pending' } });
  } else get('designer-table-name').onChange({ target: { value: 'orders' } });
  get('索引').onClick();
  const before = renderToStaticMarkup(render());
  expect(before).toMatch(editing ? /ADD COLUMN/ : /CREATE TABLE/);
  get('designer-add-index').onClick();
  get('＋ 加字段').onClick();
  const pending = renderToStaticMarkup(render());
  expect(pending).not.toMatch(/ALTER TABLE|CREATE TABLE/);
  expect(pending).toMatch(/选.*索引字段/);
  expect(get('designer-save').disabled).toBe(true);
  expect(get('designer-save').title).toMatch(/选.*索引字段/);
  get('designer-save').onClick();
  expect(confirmDanger).not.toHaveBeenCalled();
  get('删除').onClick();
  expect(get('designer-save').disabled).toBe(false);
  expect(renderToStaticMarkup(render())).toBe(before);
});

it('新建表名超长或字段含 NUL 时保留输入，改正后恢复正常预览', () => {
  hooks.slots = [];
  const confirmDanger = vi.fn();
  const props: TableDesignerProps = {
    backend: {} as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
    existingTable: null, readOnly: false, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
  };
  const render = () => {
    hooks.i = 0;
    return TableDesigner(props);
  };
  const control = (name: string) => find(render(), name)!;
  const change = (key: string, value: string) => control(key).onChange({ target: { value } });
  for (const [key, value, reason] of [['designer-table-name', 'x'.repeat(65), '64'], ['col-name-0', 'a\0b', 'NUL']]) {
    change(key, value);
    expect(control(key)).toHaveProperty('value', value);
    expect(renderToStaticMarkup(render())).toContain(reason);
    expect(renderToStaticMarkup(render())).not.toContain('CREATE TABLE');
    expect(control('designer-save').disabled).toBe(true);
    control('designer-save').onClick();
    expect(confirmDanger).not.toHaveBeenCalled();
    change(key, 'z'.repeat(64));
    expect(renderToStaticMarkup(render())).toContain('CREATE TABLE');
    expect(control('designer-save').disabled).toBe(false);
  }
});

it.each(['新建表', '添加列', '删除列', '删除主键'])('%s 将真实 SQL 目标交给确认框，取消不执行', async mode => {
  hooks.slots = [];
  const creating = mode === '新建表';
  const targetTable = creating ? 'sample_data' : ' partner';
  const confirmDanger = vi.fn().mockResolvedValue(false);
  const queryRun = vi.fn();
  const props: TableDesignerProps = {
    backend: { queryRun } as unknown as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
    existingTable: creating ? null : {
      name: targetTable, kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null, comment: null,
      columns: ['code', 'id'].map(name => ({
        name, dataType: 'int', nullable: false, defaultValue: null, comment: null, isUnique: false,
        isPrimaryKey: mode === '删除主键' && name === 'code', autoIncrement: false, charset: null, collation: null,
      })),
    },
    readOnly: false, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
  };
  const get = (name: string) => {
    hooks.i = 0;
    return find(TableDesigner(props), name)!;
  };
  if (creating) get('designer-table-name').onChange({ target: { value: '  sample_data  ' } });
  else if (mode === '添加列') {
    get('designer-add-column').onClick();
    get('col-name-2').onChange({ target: { value: 'extra' } });
  } else get('删除字段').onClick();
  expect(get('designer-save').disabled).toBe(false);
  await get('designer-save').onClick();
  expect(confirmDanger).toHaveBeenCalledOnce();
  const req = confirmDanger.mock.calls[0][0];
  expect(req.statements[0]).toContain(creating ? 'CREATE TABLE `demo`.`sample_data`' : 'ALTER TABLE `demo`.` partner`');
  if (mode === '删除主键') expect(req.statements.join(';')).toContain('DROP PRIMARY KEY');
  expect(req.targetTable).toBe(targetTable);
  expect(req.requireText ?? null).toBe(mode.startsWith('删除') ? targetTable : null);
  expect(queryRun).not.toHaveBeenCalled();
});

it.each([true, false])('部分执行后重读成功 %s，确认范围和剩余索引外键保持一致', async refreshed => {
  hooks.slots = [];
  const table = { name: 'orders', kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null,
    comment: null, columns: ['id', 'num'].map(name => ({ name, dataType: 'int', nullable: false,
      defaultValue: null, comment: null, isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null })) } as const;
  const queryRun = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(Error('模拟中断'))
    .mockResolvedValueOnce({}).mockResolvedValueOnce({ cancelled: true });
  const schemaGetTable = vi.fn(async () => {
    if (!refreshed) throw Error('无法重读');
    return { table };
  });
  const confirmDanger = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
  const props: TableDesignerProps = {
    backend: { queryRun, schemaGetTable } as unknown as TableDesignerProps['backend'], database: 'demo', connId: 'test',
    databases: [], readOnly: false, onClose: vi.fn(), onSaved: vi.fn(), onToast: vi.fn(), existingTable: table, confirmDanger,
  };
  const get = (name: string) => {
    hooks.i = 0;
    return find(TableDesigner(props), name)!;
  };
  get('designer-save');
  const draft = hooks.slots[0] as TableDesign;
  for (const column of ['id', 'num']) {
    draft.indexes.push({ ...emptyIndex(), columns: [{ column, prefixLength: '' }] });
    draft.foreignKeys.push({ ...emptyForeignKey(), columns: [column], refTable: 'customers', refColumns: [column] });
  }
  await get('designer-save').onClick();
  const first = confirmDanger.mock.calls[0][0].statements;
  expect(first).toHaveLength(4);
  const pending = () => hooks.slots[0] as TableDesign;
  expect(pending().indexes).toEqual(draft.indexes.slice(refreshed ? 1 : 0));
  expect(get('designer-save').disabled).toBe(!refreshed);
  await get('designer-save').onClick();
  if (refreshed) {
    expect(confirmDanger.mock.calls[1][0].statements).toEqual(first.slice(1));
    expect(pending().indexes).toEqual([]);
    expect(pending().foreignKeys).toEqual(draft.foreignKeys);
    await get('designer-save').onClick();
    expect(confirmDanger.mock.calls[2][0].statements).toEqual(first.slice(2));
  } else expect(confirmDanger).toHaveBeenCalledOnce();
  expect(queryRun).toHaveBeenCalledTimes(refreshed ? 4 : 2);
  expect(schemaGetTable).toHaveBeenCalledTimes(refreshed ? 2 : 1);
});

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
    database: 'demo', connId: 'test', databases: [], readOnly: false, onClose, onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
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
