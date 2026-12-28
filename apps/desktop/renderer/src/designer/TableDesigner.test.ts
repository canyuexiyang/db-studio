import { readFileSync } from 'node:fs';
import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { emptyForeignKey, emptyIndex, type TableDesign } from '@dbstudio/core-table-designer';
import { TableDesigner, type TableDesignerProps } from './TableDesigner';

// 让真实设计器的按钮和保存回调跨渲染共享状态。数据库及确认框只用内存替身。
const hooks = vi.hoisted(() => ({
  i: 0, slots: [] as unknown[], cleanup: () => {}, escape: undefined as (() => void) | undefined,
}));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useMemo: (fn: () => unknown) => fn(),
  useRef: (current: unknown) => hooks.slots[hooks.i++] ??= { current },
  useLayoutEffect: (effect: () => () => void) => { hooks.cleanup = effect(); },
  useState(initial: unknown) {
    const i = hooks.i++;
    if (!(i in hooks.slots)) hooks.slots[i] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[i], (value: unknown) => {
      hooks.slots[i] = typeof value === 'function' ? value(hooks.slots[i]) : value;
    }];
  },
}));
vi.mock('../ui/useEscapeClose', () => ({
  useEscapeClose(close: () => void, enabled: boolean) { hooks.escape = enabled ? close : undefined; },
}));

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

function typeSelect(node: unknown, type: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => typeSelect(child, type)).find(Boolean);
  if (!isValidElement<Control & { value?: string }>(node)) return;
  if (node.type === 'select' && node.props.value === type) return node.props;
  return typeSelect(node.props.children, type);
}

it.each([['varchar', 'varchar(255)'], ['date', 'date'], ['bigint', 'bigint UNSIGNED']])(
  '补零列切换为 %s 后去除旧补零，仅数值类型保留无符号，切回也不复用旧宽度', (type, expected) => {
    hooks.slots = [];
    const props: TableDesignerProps = {
      backend: {} as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
      existingTable: { name: 'orders', kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null,
        comment: null, columns: [{ name: 'amount', dataType: 'int(8) zerofill', nullable: false,
          defaultValue: null, comment: null, isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null }] },
      readOnly: false, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger: vi.fn(),
    };
    const render = () => {
      hooks.i = 0;
      return TableDesigner(props);
    };
    const initial = render();
    expect(find(initial, 'designer-save')?.disabled).toBe(true);
    expect(renderToStaticMarkup(initial)).toMatch(/type="checkbox" checked=""/);
    typeSelect(initial, 'int')!.onChange({ target: { value: type } });
    const next = render();
    expect(renderToStaticMarkup(next)).toContain('MODIFY `amount` ' + expected + ' NOT NULL');
    typeSelect(next, type)!.onChange({ target: { value: 'int' } });
    expect(renderToStaticMarkup(render())).not.toMatch(/ZEROFILL|int\(8\)/);
  },
);

it('切换已有隐藏列类型时，清除旧类型的补零和宽度，保留 INVISIBLE', () => {
  hooks.slots = [];
  const field = { name: 'qty', dataType: 'bigint', nullable: false, defaultValue: null, comment: null,
    isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null };
  const props: TableDesignerProps = {
    backend: {} as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
    existingTable: { name: 'orders', kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null,
      comment: null, columns: [field, { ...field, name: 'amount', dataType: 'int(8) zerofill', mysqlInvisible: true }] },
    readOnly: false, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger: vi.fn(),
  };
  const render = () => {
    hooks.i = 0;
    return TableDesigner(props);
  };
  const initial = render();
  expect(find(initial, 'designer-save')?.disabled).toBe(true);
  typeSelect(initial, 'int')!.onChange({ target: { value: 'date' } });
  const next = render();
  expect(find(next, 'designer-save')?.disabled).toBe(false);
  expect(renderToStaticMarkup(next)).toContain('MODIFY `amount` date NOT NULL INVISIBLE');
});

it.each(['numeric(7,2)', 'integer(11)', 'real(8,0)'])('打开已有 %s 列显示其实际类型，改换类型时不沿用参数或增加建表选项', dataType => {
  hooks.slots = [];
  const props: TableDesignerProps = {
    backend: {} as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
    existingTable: { name: 'orders', kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null,
      comment: null, columns: [{ name: 'count', dataType, nullable: false, defaultValue: null, comment: null,
        isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null }] },
    readOnly: false, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger: vi.fn(),
  };
  const render = () => {
    hooks.i = 0;
    return TableDesigner(props);
  };
  const type = dataType.split('(')[0];
  const initial = render();
  expect(renderToStaticMarkup(initial)).toContain('selected="">' + type + '</option>');
  expect(find(initial, 'designer-save')?.disabled).toBe(true);
  typeSelect(initial, type)!.onChange({ target: { value: 'smallint' } });
  const changed = renderToStaticMarkup(render());
  expect(changed).toContain('MODIFY `count` smallint NOT NULL');
  expect(changed).not.toContain('>' + type + '</option>');
  hooks.slots = [];
  props.existingTable = null;
  expect(renderToStaticMarkup(render())).not.toContain('>' + type + '</option>');
});

it.each(['stored', 'virtual', 'default'] as const)('已有 %s 列时区分完整预览与可安全保存的差异', async mysqlExpression => {
  hooks.slots = [];
  const queryRun = vi.fn();
  const confirmDanger = vi.fn().mockResolvedValue(false);
  const field = { name: 'qty', dataType: 'int', nullable: false, defaultValue: null, comment: null,
    isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null };
  const props: TableDesignerProps = {
    backend: { queryRun } as unknown as TableDesignerProps['backend'], database: 'demo', connId: 'test', databases: [],
    existingTable: { name: 'orders', kind: 'table', estimatedRows: null, engine: 'InnoDB', collation: null,
      comment: null, columns: [field, { ...field, name: 'cost', dataType: 'bigint', mysqlExpression,
        defaultValue: mysqlExpression === 'default' ? '(`qty` + 3)' : null }] },
    readOnly: false, onClose: vi.fn(), onToast: vi.fn(), onSaved: vi.fn(), confirmDanger,
  };
  const render = () => {
    hooks.i = 0;
    return TableDesigner(props);
  };
  const get = (name: string) => find(render(), name)!;
  expect(renderToStaticMarkup(render())).toContain('无结构改动');
  get('完整 DDL').onClick();
  expect(renderToStaticMarkup(render())).not.toContain('CREATE TABLE');
  expect(renderToStaticMarkup(render())).toMatch(/生成列|表达式/);
  get('差异视图').onClick();
  typeSelect(render(), 'int')!.onChange({ target: { value: 'smallint' } });
  expect(get('designer-save').disabled).toBe(false);
  expect(renderToStaticMarkup(render())).toContain('MODIFY `qty` smallint NOT NULL');
  typeSelect(render(), 'bigint')!.onChange({ target: { value: 'tinyint' } });
  expect(renderToStaticMarkup(render())).not.toMatch(/MODIFY|CREATE TABLE/);
  expect(get('designer-save').disabled).toBe(true);
  expect(get('designer-save').title).toMatch(/生成列|表达式/);
  await get('designer-save').onClick();
  expect(confirmDanger).not.toHaveBeenCalled();
  typeSelect(render(), 'tinyint')!.onChange({ target: { value: 'bigint' } });
  await get('designer-save').onClick();
  expect(confirmDanger).toHaveBeenCalledOnce();
  expect(confirmDanger.mock.calls[0][0].statements).toEqual(['ALTER TABLE `demo`.`orders` MODIFY `qty` smallint NOT NULL']);
  expect(queryRun).not.toHaveBeenCalled();

  // 只有显式删除整列才能生成 DROP，仍须二次手输目标表名。
  hooks.slots = [];
  props.existingTable!.columns.reverse();
  get('删除字段').onClick();
  await get('designer-save').onClick();
  expect(confirmDanger.mock.calls[1][0]).toMatchObject({
    requireText: 'orders', statements: ['ALTER TABLE `demo`.`orders` DROP COLUMN `cost`'],
  });
  expect(queryRun).not.toHaveBeenCalled();
});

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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const wait = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, wait };
}

function pendingSave() {
  hooks.slots = [];
  hooks.cleanup = () => {};
  const response = deferred<boolean>();
  const confirmDanger = vi.fn().mockReturnValueOnce(response.wait).mockResolvedValue(false);
  const queryRun = vi.fn().mockResolvedValue({ cancelled: false });
  const onToast = vi.fn();
  const table = { name: 'orders', kind: 'table' as const, estimatedRows: null, engine: 'InnoDB', collation: null,
    comment: null, columns: [{ name: 'id', dataType: 'int', nullable: false, defaultValue: null, comment: null,
      isPrimaryKey: true, isUnique: false, autoIncrement: false, charset: null, collation: null }] };
  const schemaGetTable = vi.fn().mockResolvedValue({ table });
  const props: TableDesignerProps = {
    backend: { queryRun, schemaGetTable } as unknown as TableDesignerProps['backend'],
    existingTable: table, readOnly: false, connId: 'test', database: 'demo', databases: [],
    onClose: vi.fn(), onSaved: vi.fn(), onToast, confirmDanger,
  };
  function render() {
    hooks.i = 0;
    return TableDesigner(props);
  }
  const get = (name: string) => find(render(), name)!;
  get('designer-add-column').onClick();
  get('col-name-1').onChange({ target: { value: 'trial' } });
  return { response, props, queryRun, schemaGetTable, confirmDanger, onToast, table, get, render };
}

it('同一次事件重复保存只确认一次，异步同意后仅执行一次', async () => {
  const { get, response, props, confirmDanger, queryRun } = pendingSave();
  const save = get('designer-save');
  const first = save.onClick();
  const second = save.onClick();
  response.resolve(true);
  await Promise.all([first, second]);
  expect(confirmDanger).toHaveBeenCalledOnce();
  expect(queryRun).toHaveBeenCalledOnce();
  expect(props.onSaved).toHaveBeenCalledOnce();
  expect(props.onClose).toHaveBeenCalledOnce();
});

it('等待确认时卸载，迟到的同意不执行', async () => {
  const { get, response, props, queryRun } = pendingSave();
  const pending = get('designer-save').onClick();
  hooks.cleanup();
  response.resolve(true);
  await pending;
  expect(queryRun).not.toHaveBeenCalled();
  expect(props.onClose).not.toHaveBeenCalled();
  expect(props.onSaved).not.toHaveBeenCalled();
});

it.each(['取消', '抛错'])('等待确认禁止取消、遮罩、Esc 和改动，确认框%s后原样恢复', async result => {
  const { get, render, props, response, confirmDanger, queryRun, onToast } = pendingSave();
  const before = renderToStaticMarkup(render());
  const pending = get('designer-save').onClick();
  expect(get('designer-save').disabled).toBe(true);
  expect(get('designer-save').title).toMatch(/确认/);
  expect(get('designer-save').children).toMatch(/确认/);
  expect(get('designer-cancel').disabled).toBe(true);
  expect(get('col-name-1').disabled).toBe(true);
  expect(get('下移').disabled).toBe(true);
  expect(get('designer-add-column').disabled).toBe(true);
  expect(hooks.escape).toBeUndefined();
  render().props.onClick?.();
  if (result === '取消') response.resolve(false);
  else response.reject(Error('模拟确认异常'));
  await pending;
  if (result === '抛错') expect(onToast).toHaveBeenCalledWith(expect.stringMatching(/失败|无法|未能/));
  expect(props.onClose).not.toHaveBeenCalled();
  expect(queryRun).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(render())).toBe(before);
  expect(hooks.escape).toBeDefined();
  await get('designer-save').onClick();
  expect(confirmDanger).toHaveBeenCalledTimes(2);
  expect(confirmDanger.mock.calls[1]).toEqual(confirmDanger.mock.calls[0]);
});

it('执行和重读过程中锁住移动，下一次确认取消仍保留旧失败报告', async () => {
  const { get, render, response, table, confirmDanger, queryRun, schemaGetTable } = pendingSave();
  const execute = deferred<void>();
  const refresh = deferred<{ table: typeof table }>();
  queryRun.mockReturnValueOnce(execute.wait);
  schemaGetTable.mockReturnValueOnce(refresh.wait);
  const pending = get('designer-save').onClick();
  response.resolve(true);
  await vi.waitFor(() => expect(queryRun).toHaveBeenCalledOnce());
  expect(get('下移').disabled).toBe(true);
  expect(get('designer-save').title).toMatch(/执行/);
  execute.reject(Error('模拟字段错误'));
  await vi.waitFor(() => expect(schemaGetTable).toHaveBeenCalledOnce());
  expect(get('下移').disabled).toBe(true);
  expect(get('designer-cancel').disabled).toBe(true);
  refresh.resolve({ table });
  await pending;
  const before = renderToStaticMarkup(render());
  expect(before).toContain('模拟字段错误');
  const retry = deferred<boolean>();
  confirmDanger.mockReturnValueOnce(retry.wait);
  const next = get('designer-save').onClick();
  expect(get('designer-failure')).toBeDefined();
  expect(get('designer-failure-close').disabled).toBe(true);
  retry.resolve(false);
  await next;
  expect(renderToStaticMarkup(render())).toBe(before);
  expect(queryRun).toHaveBeenCalledOnce();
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
  const retry = get('designer-save').onClick();
  if (!locked) {
    expect(get('designer-cancel').disabled).toBe(true);
    get('designer-cancel').onClick();
    expect(onClose).not.toHaveBeenCalled();
  }
  await retry;
  expect(get('designer-cancel').disabled).toBe(false);
  expect(confirmDanger).toHaveBeenCalledTimes(locked ? 1 : 2);
  expect(queryRun).toHaveBeenCalledTimes(editing ? 2 : 1);
  if (mode === '重读成功') {
    expect(confirmDanger.mock.calls[1][0].statements).toEqual(['ALTER TABLE `demo`.`orders` ADD COLUMN `updated` varchar NULL']);
  }
  get('designer-cancel').onClick();
  expect(onClose).toHaveBeenCalledOnce();
});

// 确认第二条失败后，只有第一条成功的字段可以出现在新基线。
it.each(['正常', '换表', '多列', '少列', '未落表', '同名', '不同定义', '改长度', '原名', '位置', '主键', '备注', '默认值'])(
  '部分成功后重读出现%s，保留原有报告和草稿且只允许确认无漂移的后续语句', async change => {
    const { get, render, table, queryRun, schemaGetTable, confirmDanger, response } = pendingSave();
    get('designer-add-column').onClick();
    get('col-name-2').onChange({ target: { value: 'later' } });
    const old = { ...table.columns[0] };
    const added = { ...old, name: 'trial', dataType: 'varchar', nullable: true, isPrimaryKey: false };
    const columns = [old, added];
    if (change === '多列') columns.push({ ...added, name: 'outside' });
    if (change === '少列') columns.shift();
    if (change === '未落表') columns.pop();
    if (change === '同名') columns.push({ ...added, name: 'later' });
    if (change === '不同定义') columns.push({ ...old, name: 'later' });
    if (change === '改长度') added.dataType = 'varchar(43)';
    if (change === '原名') old.name = 'ID';
    if (change === '位置') columns.reverse();
    if (change === '主键') added.isPrimaryKey = true;
    if (change === '备注') Object.assign(old, { comment: '来自其他变更' });
    if (change === '默认值') Object.assign(old, { defaultValue: '' });
    schemaGetTable.mockResolvedValue({ table: { ...table, name: change === '换表' ? 'other' : table.name, columns } });
    queryRun.mockResolvedValueOnce({}).mockRejectedValueOnce(Error('模拟中断'));
    const draft = hooks.slots[0];
    response.resolve(true);
    await get('designer-save').onClick();
    const locked = change !== '正常';
    expect(get('designer-save').disabled).toBe(locked);
    expect(renderToStaticMarkup(render())).toContain('模拟中断');
    if (locked) {
      expect(hooks.slots[0]).toBe(draft);
      expect(hooks.slots[1]).toBe(table);
      expect(get('designer-save').title).toContain('重新打开');
      expect(get('designer-failure-close')).toBeUndefined();
      expect(renderToStaticMarkup(render())).not.toMatch(/outside|other|MODIFY|DROP COLUMN/);
    }
    get('col-name-2').onChange({ target: { value: 'adjusted' } });
    get('完整 DDL').onClick();
    expect(get('designer-save').disabled).toBe(locked);
    await get('designer-save').onClick();
    expect(confirmDanger).toHaveBeenCalledTimes(locked ? 1 : 2);
    if (!locked) expect(confirmDanger.mock.calls[1][0].statements).toEqual(['ALTER TABLE `demo`.`orders` ADD COLUMN `adjusted` varchar NULL']);
    expect(queryRun).toHaveBeenCalledTimes(2);
  },
);

it.each(['drop', 'modify'])('待执行 %s 的原字段有变化时，即使剩余 SQL 完全相同也不允许重试', async action => {
  for (const done of [0, 1, 2]) {
    for (const patch of done === 2 ? [{}] : [{}, { nullable: false }, { autoIncrement: true }, { dataType: 'varchar(12)' },
      { comment: '别的会话' }, { defaultValue: 'NEW' }, { charset: 'gbk' }, { collation: 'utf8mb4_bin' }, { name: 'NOTE' }]) {
      const { get, table, queryRun, schemaGetTable, confirmDanger, response } = pendingSave();
      const draft = hooks.slots[0] as TableDesign;
      const note = { ...table.columns[0], name: 'note', isPrimaryKey: false, dataType: 'varchar', nullable: true };
      table.columns.push(note);
      if (action === 'modify') draft.columns.push({ ...draft.columns[1], key: 'note', originalName: 'note', name: 'note', length: '53' });
      draft.indexes.push({ ...emptyIndex(), columns: [{ column: 'id', prefixLength: '' }] });
      const columns: NonNullable<TableDesignerProps['existingTable']>['columns'] = [table.columns[0]];
      if (done < 2 || action !== 'drop') columns.push({ ...note, dataType: done === 2 ? 'varchar(53)' : 'varchar', ...patch });
      if (done) columns.push({ ...note, name: 'trial' });
      schemaGetTable.mockResolvedValue({ table: { ...table, columns } });
      for (let i = 0; i < done; i++) queryRun.mockResolvedValueOnce({});
      queryRun.mockRejectedValueOnce(Error('模拟中断'));
      response.resolve(true);
      await get('designer-save').onClick();
      const locked = Object.keys(patch).length > 0;
      expect(get('designer-save').disabled, JSON.stringify({ done, patch })).toBe(locked);
      await get('designer-save').onClick();
      const sql = confirmDanger.mock.calls[0][0].statements;
      expect(sql).toHaveLength(3);
      if (locked) expect(confirmDanger).toHaveBeenCalledOnce();
      else expect(confirmDanger.mock.calls[1][0].statements).toEqual(sql.slice(done));
      expect(queryRun).toHaveBeenCalledTimes(done + 1);
    }
  }
});

it.each([0, 1, 2, 3])('主键改动前后中断，已成功 %i 条时按主键当前状态允许重试', async done => {
  const { get, table, queryRun, schemaGetTable, confirmDanger, response } = pendingSave();
  const draft = hooks.slots[0] as TableDesign;
  draft.columns[0].isPrimaryKey = false;
  Object.assign(draft.columns[1], { isPrimaryKey: true, nullable: false });
  draft.indexes.push({ ...emptyIndex(), columns: [{ column: 'id', prefixLength: '' }] });
  const id = { ...table.columns[0], isPrimaryKey: done < 2 };
  const columns = [id];
  if (done) columns.push({ ...id, name: 'trial', dataType: 'varchar', isPrimaryKey: done === 3 });
  schemaGetTable.mockResolvedValue({ table: { ...table, columns } });
  for (let i = 0; i < done; i++) queryRun.mockResolvedValueOnce({});
  queryRun.mockResolvedValueOnce({ cancelled: true });
  response.resolve(true);
  await get('designer-save').onClick();
  expect(get('designer-save').disabled).toBe(false);
  await get('designer-save').onClick();
  const sql = confirmDanger.mock.calls[0][0].statements;
  expect(sql).toHaveLength(4);
  expect(confirmDanger.mock.calls[1][0].statements).toEqual(sql.slice(done));
});
