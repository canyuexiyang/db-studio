import { useEffect, useState } from 'react';
import type { HistoryEntry } from '@dbstudio/core-history';
import { pickBackend } from '../backend';
import { useEscapeClose } from '../ui/useEscapeClose';
import { groupHistoryFavorites, historyEntryDetails } from './queryHistoryModel';

const HISTORY_GROUPS_KEY = 'dbstudio.favoriteHistoryGroups.v1';

function loadHistoryGroups(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(HISTORY_GROUPS_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([id, value]) => /^\d+$/.test(id) && typeof value === 'string'));
  } catch {
    return {};
  }
}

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
  const [favorites, setFavorites] = useState(false);
  const [names, setNames] = useState(loadHistoryGroups);
  const [groupError, setGroupError] = useState(false);
  const [rows, setRows] = useState<HistoryEntry[] | string | null>(null);
  const [selected, setSelected] = useState<number>();
  useEscapeClose(onClose, true, ':has(> .query-history)');

  useEffect(() => {
    let active = true;
    setRows(null);
    const timer = window.setTimeout(() => {
      void pickBackend().historyList(connection || null, 200, {
        keyword,
        success: outcome === '' ? undefined : outcome === 'success',
        starred: favorites ? true : undefined,
      }).then((entries) => {
        if (active) setRows(entries);
      }).catch((reason: unknown) => {
        if (active) setRows(String(reason));
      });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [connection, favorites, keyword, outcome, reloadKey]);

  const entries = typeof rows === 'string' ? null : rows;
  const groups = entries && favorites ? groupHistoryFavorites(entries, names, connections) : null;
  const entry = entries?.find((row) => row.id === selected) ?? entries?.[0];
  const historyRow = (row: HistoryEntry) => {
    const details = historyEntryDetails(row, connections);
    return (
      <button key={row.id} aria-pressed={row.id === entry?.id} onClick={() => { setSelected(row.id); setGroupError(false); }} title={row.sql}>
        <span>{row.sql.replace(/\s+/g, ' ').trim()}</span>
        <small title={details}>{row.starred && !favorites ? '星标 · ' : ''}{details}</small>
      </button>
    );
  };
  return (
    <div className="modal-mask" onClick={onClose}>
      <section className="modal query-history" role="dialog" aria-modal="true" aria-labelledby="query-history-title" onClick={(e) => e.stopPropagation()}>
        <header id="query-history-title">查询历史</header>
        <div className="body">
          <div className="query-history-filters">
            <input autoFocus aria-label="搜索 SQL" placeholder="搜索 SQL" value={keyword} onChange={(e) => setKeyword(e.target.value)} />
            <select aria-label="历史范围" value={favorites ? 'favorites' : 'all'} onChange={(e) => setFavorites(e.target.value === 'favorites')}>
              <option value="all">全部记录</option>
              <option value="favorites">收藏</option>
            </select>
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
                {groups ? groups.map((group) => (
                  <section key={group.key} aria-label={group.label}>
                    <h3 title={group.label}>{group.label}</h3>
                    {group.rows.map(historyRow)}
                  </section>
                )) : entries.map(historyRow)}
              </div>
              <div>
                <pre tabIndex={0} aria-label="SQL 预览">{entry?.sql}</pre>
                {favorites && entry?.id !== undefined ? (
                  <form className="query-history-group" key={entry.id} onSubmit={(event) => {
                    event.preventDefault();
                    const name = String(new FormData(event.currentTarget).get('group') ?? '').trim();
                    const next = loadHistoryGroups();
                    const id = String(entry.id);
                    if (name) next[id] = name;
                    else delete next[id];
                    try {
                      localStorage.setItem(HISTORY_GROUPS_KEY, JSON.stringify(next));
                      setNames(next);
                      setGroupError(false);
                    } catch {
                      setGroupError(true);
                    }
                  }}>
                    <label>
                      收藏分组
                      <input name="group" defaultValue={names[String(entry.id)] ?? ''} maxLength={60} placeholder="按连接与库分组" />
                    </label>
                    <button className="sql-mini-btn" type="submit" title="留空保存可恢复按连接与库分组">保存分组</button>
                    {groupError ? <small role="alert">无法保存收藏分组</small> : null}
                  </form>
                ) : null}
              </div>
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
