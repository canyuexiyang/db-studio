import { useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { IconLink } from '../ui/icons';
import { isImeComposing } from '../ui/imeGuard';
import type { ReferencingRowOption } from './referencingRowsModel';

interface ReferencingRowsModalProps {
  target: { database: string; table: string };
  options: ReferencingRowOption[] | null;
  error: string | null;
  onClose(): void;
  onRetry(): void;
  onOpen(option: ReferencingRowOption): void;
}

export function ReferencingRowsModal({ target, options, error, onClose, onRetry, onOpen }: ReferencingRowsModalProps) {
  const titleId = useId();
  const subtitleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!dialogRef.current?.contains(document.activeElement)) closeRef.current?.focus();
  }, [error, options]);

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
    if (event.key === 'Tab') {
      const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
      if (!buttons.length) return;
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  }

  return (
    <div className="modal-mask" data-testid="referencing-rows-modal" onClick={onClose}>
      <div ref={dialogRef} className="modal referencing-rows-modal" role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={subtitleId}
        onClick={(event) => event.stopPropagation()} onKeyDown={handleKey}>
        <header>
          <h2 id={titleId}>查看引用行</h2>
          <p id={subtitleId}>{target.database}.{target.table}</p>
        </header>
        <div className="body">
          {error ? <p className="referencing-rows-message" role="alert">读取引用关系失败：{error}</p>
            : options === null ? <p className="referencing-rows-message" role="status">正在读取引用关系…</p>
              : options.length === 0 ? <p className="referencing-rows-message" role="status">没有查到引用这张表的外键。</p>
                : (
                  <ul className="referencing-rows-list" aria-label="引用关系">
                    {options.map((option) => {
                      const { relation, filter, unavailableReason } = option;
                      return (
                        <li key={JSON.stringify([relation.database, relation.table, relation.constraintName])}>
                          <div className="referencing-rows-target">
                            <strong><IconLink size={11} /> {relation.database}.{relation.table}</strong>
                            <span>{relation.constraintName} · {relation.columns.join('、')} → {relation.referencedColumns.join('、')}</span>
                            {unavailableReason ? <span>{unavailableReason}</span> : null}
                          </div>
                          <button type="button" data-testid="referencing-rows-open" disabled={!filter} title={unavailableReason}
                            aria-label={`查看 ${relation.database}.${relation.table} 中 ${relation.constraintName} 的引用行`} onClick={() => onOpen(option)}>
                            查看数据
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
        </div>
        <footer>
          {error ? <button type="button" onClick={onRetry}>重试</button> : null}
          <button type="button" ref={closeRef} onClick={onClose}>关闭</button>
        </footer>
      </div>
    </div>
  );
}
