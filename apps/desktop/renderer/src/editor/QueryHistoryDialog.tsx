import { useEffect, useState } from 'react';
import type { HistoryEntry } from '@dbstudio/core-history';
import { pickBackend } from '../backend';
import { useEscapeClose } from '../ui/useEscapeClose';
import { historyEntryDetails } from './queryHistoryModel';

interface QueryHistoryDialogProps {
  connections: readonly { id: string; name: string }[];
  initialConnection: string | null;
  canInsert: boolean;
  reloadKey: number;
  onToggleStar: (id: number, starred: boolean) => Promise<void>;
  onSelect: (entry: HistoryEntry, destination: 'editor' | 'new') => void;
  onClose: () => void;
}

export function QueryHistoryDialog({ connections, initialConnection, canInsert, reloadKey, onToggleStar, onSelect, onClose }: QueryHistoryDialogProps) {
  const [connection, setConnection] = useState(initialConnection ?? '');
  const [keyword, setKeyword] = useState('');
  const [outcome, setOutcome] = useState('');
  const [rows, setRows] = useState<HistoryEntry[] | string | null>(null);
  const [selected, setSelected] = useState<number>();
  useEscapeClose(onClose);

  useEffect(() => {
    let active = true;
    setRows(null);
    const timer = window.setTimeout(() => {
      void pickBackend().historyList(connection || null, 200, {
        keyword,
        success: outcome === '' ? undefined : outcome === 'success',
      }).then((entries) => {
        if (active) setRows(entries);
      }).catch((reason: unknown) => {
        if (active) setRows(String(reason));
      });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [connection, keyword, outcome, reloadKey]);

  const entries = typeof rows === 'string' ? null : rows;
  const entry = entries?.find((row) => row.id === selected) ?? entries?.[0];
  return (
    <div className="modal-mask" onClick={onClose}>
      <section className="modal query-history" role="dialog" aria-modal="true" aria-labelledby="query-history-title" onClick={(e) => e.stopPropagation()}>
        <header id="query-history-title">查询历史</header>
        <div className="body">
          <div className="query-history-filters">
            <input autoFocus aria-label="搜索 SQL" placeholder="搜索 SQL" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
            <select aria-label="连接" value={connection} onChange={(e) => setConnection(e.target.value)}>
              <option value="">所有连接</option>
              {connections.map((conn) => <option key={conn.id} value={conn.id}>{conn.name}</option>)}
            </select>
            <select aria-label="执行结果" value={outcome} onChange={(e) => setOutcome(e.target.value)}>
              <option value="">全部结果</option>
              <option value="success">成功</option>
              <option value="failure">失败或取消</option>
            </select>
          </div>
          {typeof rows === 'string' ? <p role="alert">读取历史失败：{rows}</p> : null}
          {rows === null ? <p role="status">正在读取历史…</p> : null}
          {entries?.length === 0 ? <p>没有匹配的历史记录</p> : null}
          {entries?.length ? (
            <div className="query-history-content">
              <div className="query-history-list" aria-label="历史记录">
                {entries.map((row) => (
                  <button key={row.id} aria-pressed={row.id === entry?.id} onClick={() => setSelected(row.id)} title={row.sql}>
                    <span>{row.sql.replace(/\s+/g, ' ').trim()}</span>
                    <small title={historyEntryDetails(row, connections)}>
                      {row.starred ? '星标 · ' : ''}{historyEntryDetails(row, connections)}
                    </small>
                  </button>
                ))}
              </div>
              <pre tabIndex={0} aria-label="SQL 预览">{entry?.sql}</pre>
            </div>
          ) : null}
        </div>
        <footer>
          <button disabled={entry?.id === undefined} aria-pressed={entry?.starred ?? false} onClick={() => {
            if (entry?.id != null) void onToggleStar(entry.id, !entry.starred);
          }}>
            {entry?.starred ? '取消星标' : '星标'}
          </button>
          <button onClick={onClose}>关闭</button>
          <button disabled={!entry || !canInsert} onClick={() => { if (entry) onSelect(entry, 'editor'); }}>追加到编辑器</button>
          <button className="primary" disabled={!entry} onClick={() => { if (entry) onSelect(entry, 'new'); }}>在新标签打开</button>
        </footer>
      </section>
    </div>
  );
}
