import type { Backend } from '../backend';

export type TransferKind = 'export' | 'import' | 'script';
export type TransferStatus = 'scanning' | 'confirm' | 'running' | 'done' | 'partial' | 'failed' | 'cancelled';

export interface TransferEvent {
  jobId: string;
  type: 'scan' | 'progress' | 'done' | 'error' | 'cancelled';
  rowsWritten?: number;
  rowsDone?: number;
  rowsRead?: number;
  totalRows?: number;
  invalidRows?: number;
  executed?: number;
  failed?: number;
  total?: number;
  aborted?: boolean;
  message?: string;
  lastError?: string | null;
  bytes?: number;
  bytesRead?: number;
  totalBytes?: number;
  elapsedMs?: number;
  invalidDetail?: readonly { fileRow: number; reason: string }[];
  errors?: readonly { statement?: number; message?: string }[];
}

export interface TransferTask {
  jobId: string;
  kind: TransferKind;
  title: string;
  status: TransferStatus;
  event: TransferEvent | null;
  cancelling: boolean;
  cancelError?: string;
}

export interface TransferTaskRegistration {
  jobId: string;
  kind: TransferKind;
  title: string;
  onTerminal?: (event: TransferEvent) => void;
}

const types = ['export', 'import', 'script'] as const;
export const isTransferActive = (status: TransferStatus): boolean => status === 'running' || status === 'scanning' || status === 'confirm';

export function createTransferTasks(backend: Backend) {
  const tasks = new Map<string, TransferTask>();
  const unmatched = new Map<string, TransferEvent>();
  const terminalCallbacks = new Map<string, NonNullable<TransferTaskRegistration['onTerminal']>>();
  const listeners = new Set<() => void>();
  let snapshot: TransferTask[] = [];

  function publish(): void {
    snapshot = [...tasks.values()].reverse();
    for (const task of snapshot.filter((item) => !isTransferActive(item.status)).slice(50)) tasks.delete(task.jobId);
    if (tasks.size < snapshot.length) snapshot = snapshot.filter((task) => tasks.has(task.jobId));
    for (const listener of listeners) listener();
  }

  function consume(kind: TransferKind, payload: unknown): void {
    if (!payload || typeof payload !== 'object') return;
    const event = payload as TransferEvent;
    if (typeof event.jobId !== 'string' || !['scan', 'progress', 'done', 'error', 'cancelled'].includes(event.type)) return;
    const current = tasks.get(event.jobId);
    if (!current) {
      const previous = unmatched.get(event.jobId);
      if (!previous || !terminalEvent(previous)) {
        unmatched.set(event.jobId, mergeEvent(previous, event));
        if (unmatched.size > 50) unmatched.delete(unmatched.keys().next().value!);
      }
      return;
    }
    if (kind !== current.kind || !isTransferActive(current.status)) return;
    const merged = mergeEvent(current.event ?? undefined, event);
    const status = transferStatus(kind, merged);
    tasks.set(event.jobId, { ...current, status, event: merged, cancelling: current.cancelling && isTransferActive(status) });
    if (terminalEvent(event)) {
      const callback = terminalCallbacks.get(event.jobId);
      terminalCallbacks.delete(event.jobId);
      callback?.(merged);
    }
    publish();
  }

  return {
    connect() {
      const subscriptions = types.map((kind) => backend.onTransferEvent(kind, (event) => consume(kind, event)));
      return () => subscriptions.forEach((unsubscribe) => unsubscribe());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read: () => snapshot,
    stopping: (jobId: string) => {
      const task = tasks.get(jobId);
      return task?.cancelling || task?.status === 'cancelled';
    },
    activeCount: () => snapshot.filter((task) => isTransferActive(task.status)).length,
    register({ jobId, kind, title, onTerminal }: TransferTaskRegistration): TransferEvent | null {
      if (tasks.has(jobId)) return tasks.get(jobId)?.event ?? null;
      tasks.set(jobId, { jobId, kind, title, status: kind === 'script' ? 'scanning' : 'running', event: null, cancelling: false });
      if (onTerminal) terminalCallbacks.set(jobId, onTerminal);
      const early = unmatched.get(jobId);
      unmatched.delete(jobId);
      if (early) consume(kind, early);
      else publish();
      return early ?? null;
    },
    fail(jobId: string, message: string) {
      const task = tasks.get(jobId);
      if (task && !task.cancelling) consume(task.kind, { jobId, type: 'error', message });
    },
    running(jobId: string) {
      const task = tasks.get(jobId);
      if (task?.status !== 'confirm') return;
      tasks.set(jobId, { ...task, status: 'running' });
      publish();
    },
    async cancel(jobId: string): Promise<void> {
      const task = tasks.get(jobId);
      if (!task || !isTransferActive(task.status) || task.cancelling) return;
      tasks.set(jobId, { ...task, cancelling: true, cancelError: undefined });
      publish();
      try {
        const cancelled = task.kind === 'export' ? await backend.exportCancel(jobId)
          : task.kind === 'import' ? await backend.importCancel(jobId) : await backend.scriptCancel(jobId);
        if (!cancelled && isTransferActive(tasks.get(jobId)?.status ?? 'failed')) throw new Error('取消请求未生效');
      } catch (error) {
        const latest = tasks.get(jobId);
        if (!latest || !isTransferActive(latest.status)) return;
        tasks.set(jobId, { ...latest, cancelling: false, cancelError: error instanceof Error ? error.message : String(error) });
        publish();
      }
    },
  };
}

export type TransferTasks = ReturnType<typeof createTransferTasks>;

function terminalEvent(event: TransferEvent): boolean {
  return event.type === 'done' || event.type === 'error' || event.type === 'cancelled';
}

function mergeEvent(previous: TransferEvent | undefined, event: TransferEvent): TransferEvent {
  const next = { ...previous, ...event };
  if (event.type === 'cancelled') {
    // 主进程被要求 kill 时的计数是占位值，保留最近一次实际进度。
    next.rowsWritten = previous?.rowsWritten ?? event.rowsWritten;
    next.rowsDone = previous?.rowsDone ?? event.rowsDone;
  }
  return next;
}

function transferStatus(kind: TransferKind, event: TransferEvent): TransferStatus {
  if (event.type === 'cancelled') return 'cancelled';
  if (event.type === 'scan') return 'confirm';
  if (event.type === 'progress') return 'running';
  const positive = kind === 'import' ? (event.rowsDone ?? 0) > 0 : kind === 'script' && (event.executed ?? 0) > 0;
  if (event.type === 'error' || event.invalidRows || event.failed || event.aborted) return positive ? 'partial' : 'failed';
  return 'done';
}
