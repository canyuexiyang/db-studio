import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { isImeComposing } from '../ui/imeGuard';

export function QueryDialog({ label, testId, className = '', onClose, children }: {
  label: string;
  testId?: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const dialog = panel.current;
    (dialog?.querySelector<HTMLElement>('[data-dialog-initial-focus]') ?? dialog)?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div className="modal-mask" onClick={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <section className={`modal ${className}`.trimEnd()} role="dialog" aria-modal="true" aria-label={label}
        data-testid={testId} ref={panel} tabIndex={-1} onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}>
        {children}
      </section>
    </div>
  );
}
