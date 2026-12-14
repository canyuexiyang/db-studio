import { expect, it } from 'vitest';
import { workspaceActionForKey } from './workspaceFocus';
import { isImeComposing } from '../ui/imeGuard';

it.each([
  ['J', false, false, 'toggle-detail'], ['L', true, false, 'filter'],
  ['T', false, true, 'transfer-tasks'], ['H', true, false, 'open-history'],
  ['E', true, false, 'export'], ['M', true, false, 'pending-changes'],
  ['S', true, false, 'save-sql-as'], ['S', false, false, 'save'],
] as const)('键位 %s 对应工作区命令，组合输入时不派发', (char, shiftKey, altKey, action) => {
  const e = { key: char.toLowerCase(), code: 'Key' + char, metaKey: true, shiftKey, altKey } as KeyboardEvent;
  expect(workspaceActionForKey(e)).toBe(action);
  expect(isImeComposing({ nativeEvent: { isComposing: true } })).toBe(true);
  expect(workspaceActionForKey({ ...e, isComposing: true } as KeyboardEvent)).toBeUndefined();
});
