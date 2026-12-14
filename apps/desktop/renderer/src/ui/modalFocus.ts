import { isImeComposing } from './imeGuard';

const maskSelector = '.modal-mask';
const tabbableSelector = 'button,input,select,textarea,a[href],summary,[tabindex],[contenteditable="true"]';

export function topModal(): HTMLElement | null {
  let top: HTMLElement | null = null;
  let highest = 0;
  for (const mask of document.querySelectorAll<HTMLElement>(maskSelector)) {
    const style = getComputedStyle(mask);
    if (mask.hidden || style.display === 'none' || style.visibility === 'hidden') continue;
    const z = Number(style.zIndex) || 0;
    if (!top || z >= highest) {
      top = mask;
      highest = z;
    }
  }
  return top;
}

export function isModalEscape(event: KeyboardEvent): boolean {
  return event.key === 'Escape' && !event.defaultPrevented && !isImeComposing(event) &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.repeat;
}

function tabbable(mask: HTMLElement): HTMLElement[] {
  return [...mask.querySelectorAll<HTMLElement>(tabbableSelector)].filter((element) =>
    element.closest(maskSelector) === mask && element.tabIndex >= 0 &&
    !element.matches(':disabled') && !element.closest('[inert]') && element.getClientRects().length !== 0 &&
    getComputedStyle(element).visibility === 'visible');
}

function focusInside(mask: HTMLElement, el = tabbable(mask)[0]): void {
  const panel = el ?? mask.querySelector<HTMLElement>(':scope > :first-child') ?? mask;
  if (!el && !panel.hasAttribute('tabindex')) panel.tabIndex = -1;
  panel.focus({ preventScroll: true });
}

export function installModalFocus(root: HTMLElement): void {
  let current: HTMLElement | null = null;
  let lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const restoreTo = new WeakMap<HTMLElement, HTMLElement>();
  const nested = new MutationObserver((records) => {
    if (records.some((record) => [...record.addedNodes, ...record.removedNodes].some((node) =>
      node instanceof Element && (node.matches(maskSelector) || node.querySelector(maskSelector))))) sync();
  });

  function sync() {
    const next = topModal();
    if (current === next) return;
    const previous = current;
    current = next;
    nested.disconnect();
    if (next) {
      if (lastFocus && !next.contains(lastFocus) && !restoreTo.has(next)) restoreTo.set(next, lastFocus);
      // 仅在已打开的遮罩里观察嵌套弹窗，网格滚动不会触发观察器。
      nested.observe(next, { childList: true, subtree: true });
      if (next.parentElement) nested.observe(next.parentElement, { childList: true });
    }
    const active = document.activeElement;
    if (next?.contains(active)) return;
    const opener = previous && !previous.isConnected ? restoreTo.get(previous) : null;
    if (opener?.isConnected && (next?.contains(opener) || (!next && active === document.body))) {
      opener.focus({ preventScroll: true });
    } else if (next) {
      focusInside(next);
    }
  }

  const outer = new MutationObserver(() => {
    const app = root.firstElementChild;
    if (app) outer.observe(app, { childList: true });
    sync();
  });
  outer.observe(root, { childList: true });
  outer.observe(document.body, { childList: true });

  document.addEventListener('focusin', (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    // 有 autofocus 的弹窗可能先触发 focusin，后进入 MutationObserver。
    const mask = target.closest<HTMLElement>(maskSelector);
    if (mask && mask !== current) sync();
    if (current?.isConnected && !current.contains(target)) {
      focusInside(current);
    } else {
      lastFocus = target;
    }
  });

  window.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.defaultPrevented || isImeComposing(event) || event.metaKey || event.altKey || event.ctrlKey) return;
    const mask = topModal();
    if (!mask) return;
    const items = tabbable(mask);
    const first = items[0];
    const last = items.at(-1);
    const active = document.activeElement;
    if ((event.shiftKey ? active === first : active === last) || !items.some((item) => item === active)) {
      event.preventDefault();
      focusInside(mask, event.shiftKey ? last : first);
    }
  }, true);
}
