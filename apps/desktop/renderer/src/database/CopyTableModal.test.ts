import { isValidElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { CopyTableModal } from './DdlDialogs';

const hooks = vi.hoisted(() => ({ i: 0, values: [] as unknown[] }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useMemo: (compute: () => unknown) => compute(),
  useState(initial: unknown) {
    const i = hooks.i++;
    if (!(i in hooks.values)) hooks.values[i] = initial;
    return [hooks.values[i], (value: unknown) => { hooks.values[i] = value; }];
  },
}));
vi.mock('../ui/useEscapeClose', () => ({ useEscapeClose: vi.fn() }));

type Control = {
  'data-testid'?: string; children?: unknown; disabled?: boolean;
  onChange(e: { target: { value: string; checked?: boolean } }): void;
  onClick(): void;
};
function find(node: unknown, id: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, id)).find(Boolean);
  if (!isValidElement<Control>(node)) return;
  return node.props['data-testid'] === id ? node.props : find(node.props.children, id);
}

it.each([' archive', 'archive ', '', '  ', 'bad.name'])('目标库 %j 不可用时禁用复制，明确改选后恢复', invalid => {
  hooks.values = [];
  const onConfirm = vi.fn();
  const render = (busy = false) => {
    hooks.i = 0;
    return CopyTableModal({ database: 'app', table: 'orders', columns: [{ name: 'id' }], databases: ['app', invalid, 'archive'],
      existingByDb: { app: ['orders'], archive: [] }, busy, error: null, onCancel: vi.fn(), onConfirm });
  };
  const change = (id: string, value: string) => find(render(), id)!.onChange({ target: { value } });
  change('copy-table-db', invalid);
  const blocked = render();
  const html = renderToStaticMarkup(blocked);
  expect(html).not.toContain('data-testid="copy-table-sql"');
  expect(find(blocked, 'copy-table-error')?.children).toMatch(/目标库/);
  expect(find(blocked, 'copy-table-ok')?.disabled).toBe(true);
  find(blocked, 'copy-table-ok')!.onClick();
  expect(onConfirm).not.toHaveBeenCalled();
  change('copy-table-db', 'archive');
  change('copy-table-name', ' orders ');
  const recovered = render();
  expect(find(recovered, 'copy-table-error')).toBeUndefined();
  expect(renderToStaticMarkup(recovered)).toContain('CREATE TABLE `archive`.`orders` LIKE `app`.`orders`;');
  expect(renderToStaticMarkup(recovered)).toContain('INSERT INTO `archive`.`orders` (`id`) SELECT `id` FROM `app`.`orders`;');
  expect(find(render(true), 'copy-table-ok')?.disabled).toBe(true);
  expect(find(recovered, 'copy-table-ok')?.disabled).toBe(false);
  find(recovered, 'copy-table-ok')!.onClick();
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ name: 'orders', targetDatabase: 'archive', withData: true });
});

it.each(['Archive', '__proto__'])('跨库复制目标 %s 从目录消失时显式展示失效选择，回源或手动改选才恢复', target => {
  hooks.values = [];
  const onConfirm = vi.fn();
  const render = (databases: string[]) => {
    hooks.i = 0;
    return CopyTableModal({ database: 'app', table: 'orders', columns: [{ name: 'id' }], databases,
      existingByDb: Object.fromEntries(databases.map(d => [d, []])), busy: false, error: null,
      onCancel: vi.fn(), onConfirm });
  };
  const full = ['app', target, 'archive'];
  const retired = ['app', 'archive'];
  find(render(full), 'copy-table-db')!.onChange({ target: { value: target } });
  const before = renderToStaticMarkup(render(full));
  expect(before).toContain('CREATE TABLE `' + target + '`.`orders_copy`');
  const blocked = render(retired);
  expect(find(blocked, 'copy-table-error')?.children).toMatch(/目标库.*重新选择/);
  const html = renderToStaticMarkup(blocked);
  expect(html).not.toContain('data-testid="copy-table-sql"');
  expect(html).not.toContain('CREATE TABLE `');
  expect(html).not.toContain('INSERT INTO `');
  const option = html.split('<option').find(item => item.startsWith(' ') && item.includes('value="' + target + '"'));
  expect(option).toMatch(/^[^>]*disabled=""/);
  expect(option).toMatch(/^[^>]*selected=""/);
  expect(find(blocked, 'copy-table-ok')?.disabled).toBe(true);
  find(blocked, 'copy-table-ok')!.onClick();
  expect(onConfirm).not.toHaveBeenCalled();
  expect(renderToStaticMarkup(render(full))).toBe(before);
  find(render(retired), 'copy-table-db')!.onChange({ target: { value: 'archive' } });
  find(render(retired), 'copy-table-ok')!.onClick();
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ name: 'orders_copy', targetDatabase: 'archive', withData: true });
});

it('完整预览显示实际写入的隐藏列和默认值，列不可用时只能改选仅结构', () => {
  hooks.values = [];
  const onConfirm = vi.fn();
  const render = (generatedOnly = false) => {
    hooks.i = 0;
    const columns = [
      { name: 'generated', mysqlExpression: 'stored' },
      { name: 'hidden', mysqlInvisible: true },
      { name: 'v', mysqlExpression: 'virtual' },
      { name: 'price', mysqlExpression: 'default' },
    ] as const;
    return CopyTableModal({ database: 'app', table: 'orders', columns: generatedOnly ? columns.slice(0, 1) : columns,
      databases: ['app'], existingByDb: { app: ['orders'] }, busy: false, error: null, onCancel: vi.fn(), onConfirm });
  };
  expect(renderToStaticMarkup(render())).toContain(
    'INSERT INTO `app`.`orders_copy` (`hidden`, `price`) SELECT `hidden`, `price` FROM `app`.`orders`;');
  const blocked = render(true);
  expect(renderToStaticMarkup(blocked)).not.toContain('data-testid="copy-table-sql"');
  expect(find(blocked, 'copy-table-error')?.children).toMatch(/可写列/);
  expect(find(blocked, 'copy-table-ok')?.disabled).toBe(true);
  find(blocked, 'copy-table-ok')!.onClick();
  expect(onConfirm).not.toHaveBeenCalled();
  find(blocked, 'copy-table-withdata')!.onChange({ target: { value: '', checked: false } });
  const schemaOnly = render(true);
  expect(find(schemaOnly, 'copy-table-error')).toBeUndefined();
  expect(renderToStaticMarkup(schemaOnly)).toContain('CREATE TABLE `app`.`orders_copy` LIKE `app`.`orders`;');
  expect(renderToStaticMarkup(schemaOnly)).not.toContain('INSERT INTO');
  find(schemaOnly, 'copy-table-ok')!.onClick();
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ name: 'orders_copy', targetDatabase: 'app', withData: false });
});
