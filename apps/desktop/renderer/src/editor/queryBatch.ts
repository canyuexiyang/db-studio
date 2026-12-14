import type { SqlStatementSpan } from '@dbstudio/core-sql-editor';

export interface StatementExecution {
  index: number;
  database: string | null;
  elapsedMs: number | null;
  status: 'running' | 'success' | 'cancelled' | 'failed';
}

type BatchOutcome = { currentDatabase?: string | null; elapsedMs: number; cancelled: boolean };

export async function runQueryBatch<T extends BatchOutcome>({
  spans, from, database: initialDatabase, execute, before, after, failed,
}: {
  spans: readonly SqlStatementSpan[];
  from: number;
  database: string | null;
  execute: (span: SqlStatementSpan, index: number, database: string | null) => Promise<T>;
  before: (state: StatementExecution) => void;
  after: (state: StatementExecution, result: T) => void;
  failed: (state: StatementExecution, error: unknown) => void;
}): Promise<{ failedIndex: number | null; database: string | null }> {
  let database = initialDatabase;
  for (let index = from; index < spans.length; index++) {
    const started = performance.now();
    before({ index, database, status: 'running', elapsedMs: null });
    let result: T;
    try {
      result = await execute(spans[index], index, database);
    } catch (error) {
      failed({ index, database, status: 'failed', elapsedMs: Math.round(performance.now() - started) }, error);
      return { failedIndex: index, database };
    }
    // 下条语句显式传回库名。若同连接的其它标签抢先切库，主进程会切回本批的库。
    if (!result.cancelled && result.currentDatabase !== undefined) database = result.currentDatabase;
    after({ index, database, status: result.cancelled ? 'cancelled' : 'success', elapsedMs: result.elapsedMs }, result);
    if (result.cancelled) break;
  }
  return { failedIndex: null, database };
}
