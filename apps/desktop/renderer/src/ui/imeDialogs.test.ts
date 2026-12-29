import { isValidElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CreateDatabaseModal, NamePromptModal } from '../database/DdlDialogs';
import { validateNewName } from '../database/ddlTemplates';
import { SavePreviewModal } from '../grid/SavePreviewModal';
import type { ComposeAwareKeyEvent } from './imeGuard';

// 同一次输入中 React 会先更新受控值，再派发确认候选词的 Enter。
// 让真实输入框的 onChange 和下一次渲染的 onKeyDown 共享状态，不需要 Electron 或数据库。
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
vi.mock('./useEscapeClose', () => ({ useEscapeClose: vi.fn() }));

type Control = {
  children?: unknown; 'data-testid'?: string; disabled?: boolean; value?: string;
  onChange(e: { target: { value: string } }): void;
  onKeyDown(e: ComposeAwareKeyEvent & { key: string }): void;
};
function find(node: unknown, id: string): Control | undefined {
  if (Array.isArray(node)) return node.map(child => find(child, id)).find(Boolean);
  if (!isValidElement<Control>(node)) return;
  return node.props['data-testid'] === id ? node.props : find(node.props.children, id);
}

const cases = [
  ['保存预演', 'preview-gate-input', 'preview-confirm'],
  ['新建数据库', 'create-db-name', 'create-db-ok'],
  ['重命名表', 'rename-table-modal-input', 'rename-table-modal-ok'],
  ['新建子分组', 'group-name-modal-input', 'group-name-modal-ok'],
  ['重命名分组', 'group-name-modal-input', 'group-name-modal-ok'],
] as const;

describe.each(cases)('%s 的输入法确认', (title, fieldId, buttonId) => {
  const name = '客户登记';
  function enterText(value: string) {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const callbacks = { onConfirm, onCancel };
    hooks.values = [];
    function render() {
      hooks.i = 0;
      if (title === '保存预演') return SavePreviewModal({
        ...callbacks, requireText: name, rejected: [],
        statements: [{ sql: 'DELETE FROM 客户登记 WHERE id = ?', params: [1] }],
      });
      if (title === '新建数据库') return CreateDatabaseModal({
        ...callbacks, connName: '测试', defaultCharset: 'utf8mb4', defaultCollation: '',
        existing: [], error: null, busy: false,
      });
      const table = title === '重命名表';
      return NamePromptModal({
        ...callbacks, title, initial: title === '新建子分组' ? '' : '原名称',
        label: table ? '新表名' : '分组名', testId: table ? 'rename-table-modal' : 'group-name-modal',
        validate: v => validateNewName(v, table ? {} : { forbid: [':'] }).error,
      });
    }
    find(render(), fieldId)!.onChange({ target: { value } });
    const modal = render();
    const field = find(modal, fieldId)!;
    expect(field.value).toBe(value);
    return { field, button: find(modal, buttonId)!, onConfirm, onCancel };
  }

  it.each([
    { keyCode: 13, nativeEvent: { keyCode: 13, isComposing: true } },
    { keyCode: 13, nativeEvent: { keyCode: 229 } },
    { keyCode: 229, nativeEvent: { isComposing: false } },
  ])('候选词已符合要求，组合期 Enter 不提交或拦截，普通 Enter 恰好提交一次 #%#', signal => {
    const { field, button, onConfirm, onCancel } = enterText(name);
    expect(button.disabled).toBe(false);
    const event = { ...signal, key: 'Enter', preventDefault: vi.fn(), stopPropagation: vi.fn() };
    field.onKeyDown(event);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
    field.onKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false, keyCode: 13 } });
    expect(onConfirm.mock.calls).toEqual([title === '保存预演' ? [] : title === '新建数据库'
      ? [{ name, charset: 'utf8mb4', collation: '' }] : [name]]);
  });

  it('输入错误时按钮禁用，普通 Enter 也不提交', () => {
    const { field, button, onConfirm } = enterText('错误:名称');
    expect(button.disabled).toBe(true);
    field.onKeyDown({ key: 'Enter', keyCode: 13 });
    expect(onConfirm).not.toHaveBeenCalled();
  });
});
