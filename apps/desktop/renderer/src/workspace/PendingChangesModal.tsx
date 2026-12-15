import { useId, useLayoutEffect, useRef, type KeyboardEvent } from 'react';
import { IconDatabase, IconInfo, IconTable } from '../ui/icons';
import { isImeComposing } from '../ui/imeGuard';
import { formatPendingChangeValue, type PendingChanges, type PendingChangeTarget } from './pendingChangesModel';

interface PendingChangesModalProps {
  changes: PendingChanges;
  documentDrafts?: { id: string; label: string }[];
  onOpenDocument?: (id: string) => void;
  onClose(): void;
  onReveal(target: PendingChangeTarget): void;
  onRevert(target: PendingChangeTarget): void;
  onPreview(tabId: string): void;
  canPreview?(tabId: string): boolean;
}

function PendingValue({ label, value }: { label: string; value: ReturnType<typeof formatPendingChangeValue> }) {
  return (
    <div className="pending-change-value">
      <span className="pending-change-value-title">{label}</span>
      <div className="pending-change-value-content">
        {value.label ? <code className="pending-change-value-kind">{value.label}</code> : null}
        {value.text !== undefined ? <code title={value.text}>{value.text}</code> : null}
      </div>
    </div>
  );
}

export function PendingChangesModal({ changes, documentDrafts = [], onOpenDocument, onClose, onReveal, onRevert, onPreview, canPreview }: PendingChangesModalProps) {
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    const trigger = document.activeElement;
    closeRef.current?.focus();
    return () => {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && trigger instanceof HTMLElement && trigger.isConnected) {
          trigger.focus({ preventScroll: true });
        }
      });
    };
  }, []);

  useLayoutEffect(() => {
    // 撤销后按钮可能随草稿被移出 DOM。给键盘用户一个稳定的下一焦点。
    if (!panelRef.current?.contains(document.activeElement)) closeRef.current?.focus();
  }, [changes]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.defaultPrevented || isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
    }
    if (event.key === 'Tab') {
      const controls = panelRef.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
      if (!controls?.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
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
    <div className="modal-mask pending-changes-mask" data-testid="pending-changes-modal" onClick={onClose}>
      <div
        className="modal pending-changes-modal"
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <header>
          <h2 id={titleId}>未提交修改</h2>
          {changes.tableCount > 0 ? (
            <p className="pending-changes-summary" role="status">
              {changes.tableCount} 张表 · {changes.rowCount} 行 · {changes.itemCount} 处修改
            </p>
          ) : null}
        </header>
        <div className="body pending-changes-body">
          {changes.tableCount === 0 && !documentDrafts.length ? (
            <div className="pending-changes-empty" role="status" data-testid="pending-changes-empty">
              <IconTable size={40} />
              <strong>没有待提交的表格修改</strong>
              <span>编辑单元格或新增行后，草稿会显示在这里。</span>
            </div>
          ) : null}
          {documentDrafts.length > 0 && <section className="pending-change-connection">
            <h3><IconDatabase size={14} /> <span>键与文档草稿</span></h3>
            {documentDrafts.map(({ id, label }) => <div className="pending-change-table-heading" key={id}>
              <h5>{label}</h5><button type="button" onClick={() => onOpenDocument?.(id)}>查看草稿</button>
            </div>)}
          </section>}
          {changes.connections.map((connection) => (
            <section key={connection.id} className="pending-change-connection">
              <h3 title={connection.label}><IconDatabase size={14} /> <span>{connection.label}</span></h3>
              {connection.databases.map((database) => (
                <section key={database.name} className="pending-change-database">
                  <h4 title={database.name}>{database.name}</h4>
                  {database.tables.map((table) => {
                    const disabled = canPreview?.(table.tabId) === false;
                    return (
                      <section key={table.tabId} className="pending-change-table" data-testid="pending-change-table" data-tab-id={table.tabId}>
                        <div className="pending-change-table-heading">
                          <h5 title={table.name}><IconTable /> <span>{table.name}</span></h5>
                          <button
                            type="button"
                            data-testid="pending-changes-preview"
                            aria-label={`预演保存「${table.name}」`}
                            disabled={disabled}
                            title={disabled ? '当前表处于只读状态' : '查看这张表将执行的 SQL'}
                            onClick={() => onPreview(table.tabId)}
                          >
                            预演保存
                          </button>
                        </div>
                        <ul className="pending-change-rows">
                          {table.rows.map(({ row, kind, cells, identity }) => {
                            const rowLabel = `第 ${row + 1} 行`;
                            const rowTarget = { tabId: table.tabId, row };
                            return (
                              <li key={row} className="pending-change-row" data-testid="pending-change-row" data-row={row}>
                                <div className="pending-change-row-heading">
                                  <div className="pending-change-row-label">
                                    <strong>{rowLabel}</strong>
                                    {identity && <code className="pending-row-identity" title={identity}>{identity}</code>}
                                    <span data-kind={kind}>{kind === 'insert' ? '新增行' : '修改行'}</span>
                                  </div>
                                  <div className="pending-change-actions">
                                    <button type="button" data-testid="pending-change-reveal" aria-label={`定位${rowLabel}`} onClick={() => onReveal(rowTarget)}>定位行</button>
                                    <button type="button" data-testid="pending-change-revert" aria-label={`撤销${rowLabel}的${kind === 'insert' ? '新增' : '修改'}`} onClick={() => onRevert(rowTarget)}>
                                      {kind === 'insert' ? '撤销新增' : '撤销整行'}
                                    </button>
                                  </div>
                                </div>
                                {cells.length === 0 ? <p className="pending-change-default">所有列使用默认值</p> : null}
                                {cells.length !== 0 ? (
                                  <ul className="pending-change-cells">
                                    {cells.map((cell) => {
                                      const target = { ...rowTarget, col: cell.col };
                                      const cellLabel = `${rowLabel}「${cell.column}」`;
                                      return (
                                        <li key={cell.col} className="pending-change-cell" data-testid="pending-change-cell" data-col={cell.col}>
                                          <div className="pending-change-cell-column">
                                            <strong title={cell.column}>{cell.column}</strong>
                                            {cell.invalid ? <span className="pending-change-invalid">{cell.invalid}</span> : null}
                                          </div>
                                          <PendingValue label="原值" value={formatPendingChangeValue(cell.readOriginal())} />
                                          <PendingValue label="新值" value={formatPendingChangeValue(cell.value, cell.valueKind)} />
                                          <div className="pending-change-actions">
                                            <button type="button" data-testid="pending-change-reveal" aria-label={`定位${cellLabel}`} onClick={() => onReveal(target)}>定位</button>
                                            <button type="button" data-testid="pending-change-revert" aria-label={`撤销${cellLabel}的修改`} onClick={() => onRevert(target)}>撤销</button>
                                          </div>
                                        </li>
                                      );
                                    })}
                                  </ul>
                                ) : null}
                              </li>
                            );
                          })}
                        </ul>
                      </section>
                    );
                  })}
                </section>
              ))}
            </section>
          ))}
        </div>
        <footer>
          <p id={descriptionId}><IconInfo size={12} /> 删除行会单独打开 SQL 预演。</p>
          <button type="button" ref={closeRef} data-testid="pending-changes-close" onClick={onClose}>关闭</button>
        </footer>
      </div>
    </div>
  );
}
