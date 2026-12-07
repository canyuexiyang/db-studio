import { displayOf, labelOf } from '../../../src/shared/action-catalog.js';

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
      : target === 'grid' ? '.grid-viewport' : '[role="tab"][aria-selected="true"], button';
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
