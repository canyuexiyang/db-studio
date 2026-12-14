import type { HistoryEntry } from '@dbstudio/core-history';
import { splitStatements } from '@dbstudio/core-sql-editor';
import { isTrivia, tokenizeSql } from '@dbstudio/core-sql-editor/tokens';

export type QueryHistoryItem = Pick<HistoryEntry, 'id' | 'sql' | 'success' | 'error' | 'connectionId' | 'database' | 'durationMs'>;

export function historyOutcome(entry: Pick<QueryHistoryItem, 'success' | 'error'>): '成功' | '失败' | '已取消' {
  // 主进程已用这条回执持久化取消状态，旧历史记录可直接读取。
  return entry.success ? '成功' : entry.error === '已取消' ? '已取消' : '失败';
}

export function historyEntryDetails(entry: QueryHistoryItem, connections: readonly { id: string; name: string }[]): string {
  const name = connections.find((conn) => conn.id === entry.connectionId)?.name ?? entry.connectionId;
  return `${name} · ${entry.database ?? '未指定库'} · ${historyOutcome(entry)} · ${entry.durationMs} ms`;
}

/** 追加历史只增加正文。先按编辑器的拆句规则确认新语句不会被未闭合的字符串或注释吞掉。 */
export function historyAppendText(draft: string, sql: string): string | null {
  if (!draft.trim()) return sql;
  if (splitStatements(`${draft}\n;`).at(-1)?.terminated === false) return null;

  const tokens = tokenizeSql(draft);
  const last = tokens.filter((token) => !isTrivia(token)).at(-1);
  if (!last || last.raw === ';') return `\n\n${sql}`;
  // 行尾注释会吞掉同行的分号，分号须放到下一行。
  const tail = tokens.at(-1);
  const terminator = tail?.kind === 'comment' && !tail.raw.startsWith('/*') ? '\n;' : ';';
  return `${terminator}\n\n${sql}`;
}
