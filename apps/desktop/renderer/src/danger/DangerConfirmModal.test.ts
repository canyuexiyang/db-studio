import { isValidElement } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { DangerConfirmModal, resolveDangerRequest } from './DangerConfirmModal';

const input = vi.hoisted(() => ({ value: '' }));
const escape = vi.hoisted(() => vi.fn());
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useId: () => 'confirm-test-field',
  useMemo: (fn: () => unknown) => fn(),
  useEffect() {},
  useRef: () => ({ current: null }),
  useState: () => [input.value, vi.fn()],
}));
vi.mock('../ui/useEscapeClose', () => ({ useEscapeClose: escape }));

it('只按目标连接升级，显式确认优先，展示标题不能更改确认目标', () => {
  const conns = [{ id: 'test', colorTag: null }, { id: 'prod', colorTag: 'red' }];
  const req = { title: '修改表 错误名称：将执行 1 条变更？', statements: ['预览'], targetTable: ' real' };
  for (const connections of [conns, [...conns].reverse()]) {
    expect(resolveDangerRequest('prod', connections, req)).toEqual({ ...req, requireText: ' real' });
    expect(resolveDangerRequest('test', connections, req)).toEqual(req);
    for (const target of ['test', 'prod']) {
      const explicit = { ...req, requireText: '3' };
      expect(resolveDangerRequest(target, connections, explicit)).toEqual(explicit);
    }
  }
});

type Control = {
  'data-testid'?: string; children?: unknown; disabled?: boolean; title?: string; id?: string;
  onClick(): void; onKeyDown(e: { key: string; nativeEvent?: { isComposing?: boolean; keyCode?: number } }): void;
};
function find(node: unknown, id: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, id)).find(Boolean);
  if (!isValidElement<Control>(node)) return;
  return node.props['data-testid'] === id ? node.props : find(node.props.children, id);
}

it.each([
  [' partner', ' partner', true],
  [' partner', 'partner', false],
  [' partner', '  partner', false],
  [' partner', ' partner ', false],
  [' partner', '', false],
  ['orders', '  orders  ', true],
  ['orders', 'Orders', false],
  ['orders', 'orders：将执行', false],
  ['orders', 'orders？', false],
  ['orders', '  ', false],
  ['库.表', '库.表', true],
] as const)('确认目标 %j 输入 %j 按钮和 Enter 一致为 %s', (requireText, value, match) => {
  input.value = value;
  const onResolve = vi.fn();
  const request = { title: '保存', statements: ['仅预览'], requireText };
  const modal = DangerConfirmModal({ request, onResolve });
  const button = find(modal, 'danger-confirm-btn')!;
  expect(button.disabled).toBe(!match);
  if (!match) {
    button.onClick();
    find(modal, 'danger-confirm-input')!.onKeyDown({ key: 'Enter' });
    expect(onResolve).not.toHaveBeenCalled();
  }
});

it.each(['  a  b', '账'.repeat(64), 'C'.repeat(64), '4'])('危险确认将原文 %j 与输入框关联，保留 SQL 和提示中的空白', requireText => {
  input.value = '';
  const request = { title: `核对 ${requireText}`, reason: `目标 ${requireText}`, statements: [`预览  ${requireText}`], requireText };
  const modal = DangerConfirmModal({ request, onResolve: vi.fn() });
  const id = find(modal, 'danger-confirm-input')!.id;
  expect(id).toBeTruthy();
  const html = renderToStaticMarkup(modal);
  expect(html).toContain(`<label for="${id}">`);
  expect(html).toContain(`<b>${requireText}</b>`);
  expect(html).toContain(request.title);
  expect(html).toContain(request.reason);
  expect(html).toContain(`<pre>${request.statements[0]}</pre>`);
});

it.each(['  a  b', '4', 'x'.repeat(64)])('逐字调整 %j 时确认按钮只在不匹配时解释原因，输入法确认和 Esc 不提交', requireText => {
  const request = { title: '核对', statements: ['仅预览'], requireText };
  const onResolve = vi.fn();
  for (const value of ['', requireText.slice(0, -1), requireText, requireText + 'X', requireText]) {
    input.value = value;
    const modal = DangerConfirmModal({ request, onResolve });
    const field = find(modal, 'danger-confirm-input')!;
    const button = find(modal, 'danger-confirm-btn')!;
    expect(button.disabled).toBe(value !== requireText);
    if (button.disabled) {
      expect(button.title).toMatch(/输入/);
      button.onClick();
      field.onKeyDown({ key: 'Enter' });
    } else expect(button.title).toBeUndefined();
    field.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } });
    field.onKeyDown({ key: 'Enter', nativeEvent: { keyCode: 229 } });
    field.onKeyDown({ key: 'Escape' });
    expect(onResolve).not.toHaveBeenCalled();
  }
  const [cancel, enabled, selector] = escape.mock.calls.at(-1)!;
  expect(enabled).toBe(true);
  expect(selector).toBe('[data-testid="danger-confirm"]');
  cancel();
  expect(onResolve.mock.calls).toEqual([[false]]);
});

it('普通确认没有输入框和条件提示，确认仍可用', () => {
  const onResolve = vi.fn();
  const modal = DangerConfirmModal({ request: { title: '普通确认', statements: ['仅预览'] }, onResolve });
  expect(find(modal, 'danger-confirm-input')).toBeUndefined();
  const button = find(modal, 'danger-confirm-btn')!;
  expect(button.disabled).toBe(false);
  expect(button.title).toBeUndefined();
  button.onClick();
  expect(onResolve.mock.calls).toEqual([[true]]);
});

it('高风险弹窗的标题、原因和确认标签保留空白并允许连续长名折行', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  for (const selector of ['.danger-modal > header', '.danger-modal .danger-reason', '.danger-modal .danger-input-row label']) {
    const rule = css.split('}').find(s => s.split('{')[0].includes(selector) && s.includes('overflow-wrap: anywhere;'));
    expect(rule, selector).toContain('white-space: pre-wrap;');
  }
});

it('只对危险确认弹窗禁用按钮降低透明度并还原默认光标', () => {
  const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
  const rule = css.match(/\.danger-modal\s*>\s*footer button:disabled\s*\{([^}]*)\}/)?.[1];
  expect(rule).toContain('opacity: 0.42;');
  expect(rule).toContain('cursor: default;');
});
