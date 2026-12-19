import { isValidElement } from 'react';
import { expect, it, vi } from 'vitest';
import { DangerConfirmModal, resolveDangerRequest } from './DangerConfirmModal';

const input = vi.hoisted(() => ({ value: '' }));
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useMemo: (fn: () => unknown) => fn(),
  useEffect() {},
  useRef: () => ({ current: null }),
  useState: () => [input.value, vi.fn()],
}));
vi.mock('../ui/useEscapeClose', () => ({ useEscapeClose() {} }));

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
  'data-testid'?: string; children?: unknown; disabled?: boolean;
  onClick(): void; onKeyDown(e: { key: string }): void;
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
