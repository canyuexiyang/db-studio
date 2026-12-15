import { isImeComposing } from '../ui/imeGuard';
import { ACTIONS, ACTIONS_BY_ID, acceleratorOf, displayOf, keySignature, labelOf } from '../../../src/shared/action-catalog.js';

export const WORKSPACE_TARGETS = ['tree', 'sql', 'grid', 'detail'] as const;
export type WorkspaceTarget = (typeof WORKSPACE_TARGETS)[number];
export type QueryFocus = 'split' | 'sql' | 'grid';

export function workspaceFocusCommands() {
  return WORKSPACE_TARGETS.map((target) => ({
    id: `cmd.focus-${target}`,
    action: `focus-${target}`,
    title: labelOf(`focus-${target}`),
    subtitle: displayOf(`focus-${target}`) ?? '',
    badge: '命令',
  }));
}

export function focusWorkspaceTarget(target: WorkspaceTarget): boolean {
  const preferred = target === 'tree' ? '.tree'
    : target === 'sql' ? '[contenteditable="true"]'
      : target === 'grid' ? '.grid-viewport, .redis-key-scroll, .mongo-document-scroll' : '[role="tab"][aria-selected="true"], button';
  for (const region of document.querySelectorAll<HTMLElement>(`[data-workspace-focus="${target}"]`)) {
    if (!region.getClientRects().length) continue;
    const candidate = Array.from(region.querySelectorAll<HTMLElement>(preferred)).find((item) => item.getClientRects().length);
    (candidate ?? region).focus({ preventScroll: true });
    if (region.contains(document.activeElement)) return true;
  }
  return false;
}

export function workspaceFocusHotkey(event: KeyboardEvent): WorkspaceTarget | undefined {
  if (!event.metaKey || !event.altKey || !event.shiftKey || event.ctrlKey) return;
  const position = /^Digit([1-4])$/.exec(event.code);
  return position ? WORKSPACE_TARGETS[Number(position[1]) - 1] : undefined;
}

/** 命令面板与按键从动作目录读取同一组工作区命令。 */
export const workspaceActions = [
  'open-history', 'filter', 'export', 'transfer-tasks', 'data-back', 'data-forward', 'open-object', 'toggle-sidebar', 'toggle-detail', 'maximize-workspace', 'cycle-focus', 'cycle-focus-back',
  'pending-changes', 'next-change', 'prev-change', 'refresh-data', 'open-sql-file', 'save-sql-as',
  'grid-column-finder', 'save', 'refresh-schema', 'open-shortcuts',
] as const;
export type WorkspaceAction = typeof workspaceActions[number];

export const workspaceCommands = workspaceActions.filter(action => action !== 'filter').map((action) => ({
  id: 'cmd.' + action, action, title: labelOf(action), subtitle: displayOf(action) ?? '', badge: '命令',
}));

const bindings = new Map<string, WorkspaceAction>();
for (const id of workspaceActions) {
  for (const alias of ACTIONS_BY_ID[id].aliases ?? []) bindings.set(keySignature(alias), id);
  const accelerator = acceleratorOf(id);
  if (accelerator) bindings.set(keySignature(accelerator), id);
}

export function workspaceActionForKey(e: KeyboardEvent): WorkspaceAction | undefined {
  if (isImeComposing(e) || e.ctrlKey || (!e.metaKey && !e.key.startsWith('F'))) return;
  // macOS 的 Option 会改变 e.key，按物理键位匹配字母。
  const key = e.code.startsWith('Key') ? e.code.slice(3)
    : e.code === 'Backslash' ? '\\' : e.code === 'Slash' ? '/' : e.key;
  return bindings.get(keySignature((e.metaKey ? 'Cmd+' : '') + (e.shiftKey ? 'Shift+' : '') + (e.altKey ? 'Alt+' : '') + key));
}

export function cycleWorkspaceFocus(direction: 1 | -1): void {
  const current = document.activeElement?.closest<HTMLElement>('[data-workspace-focus]')?.dataset.workspaceFocus;
  const targets = direction === 1 ? WORKSPACE_TARGETS : [...WORKSPACE_TARGETS].reverse();
  const start = targets.findIndex((target) => target === current);
  for (let i = 1; i <= targets.length; i++) {
    if (focusWorkspaceTarget(targets[(start + i) % targets.length])) return;
  }
}

const documentBindings = (scope: 'redis' | 'mongo') => new Map(ACTIONS.filter((action) => action.scope === scope).flatMap((action) =>
  [action.accelerator, ...(action.aliases ?? [])].flatMap((key) => key ? [[keySignature(key), action.id] as const] : [])));

const redisBindings = documentBindings('redis');
const mongoBindings = documentBindings('mongo');
export const redisActionForKey = (key: string) => redisBindings.get(keySignature(`Cmd+${key}`));
export const mongoActionForKey = (key: string) => mongoBindings.get(keySignature(`Cmd+${key}`));
