import type { HistoryEntry } from '@dbstudio/core-history';

export type QueryHistoryItem = Pick<HistoryEntry, 'id' | 'sql' | 'success' | 'error' | 'connectionId' | 'database' | 'durationMs'> & { schema?: string | null };

export function historyOutcome(entry: Pick<QueryHistoryItem, 'success' | 'error'>): '成功' | '失败' | '已取消' {
  // 主进程已用这条回执持久化取消状态，旧历史记录可直接读取。
  return entry.success ? '成功' : entry.error === '已取消' ? '已取消' : '失败';
}

export function historyEntryDetails(entry: QueryHistoryItem, connections: readonly { id: string; name: string }[]): string {
  const name = connections.find((conn) => conn.id === entry.connectionId)?.name ?? entry.connectionId;
  return [name, entry.database ?? '未指定库', entry.schema, historyOutcome(entry), `${entry.durationMs} ms`].filter(Boolean).join(' · ');
}

export function groupHistoryFavorites(
  entries: readonly HistoryEntry[],
  names: Readonly<Record<string, string>>,
  connections: readonly { id: string; name: string }[],
) {
  const groups = new Map<string, { key: string; label: string; rows: HistoryEntry[] }>();
  for (const row of entries) {
    const name = row.id === undefined ? undefined : names[String(row.id)];
    const key = name ? JSON.stringify([name]) : JSON.stringify([row.connectionId, row.database]);
    let group = groups.get(key);
    if (group === undefined) {
      const conn = connections.find((conn) => conn.id === row.connectionId)?.name ?? row.connectionId;
      group = { key, label: name || `${conn} / ${row.database ?? '未指定库'}`, rows: [] };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  return [...groups.values()];
}
