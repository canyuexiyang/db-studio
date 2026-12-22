import type { Backend } from '../backend';
import type { ExportResult } from '@dbstudio/core-export';
import type { ScriptErrorDetail } from '@dbstudio/shared-ipc';

export type TransferKind = 'export' | 'import' | 'script';
export type TransferStatus = 'starting' | 'scanning' | 'confirm' | 'running' | 'done' | 'partial' | 'failed' | 'cancelled';
type ScriptIssue = Omit<ScriptErrorDetail, 'sql'>;

export interface TransferEvent extends Partial<ExportResult> {
  jobId: string;
  type: 'scan' | 'progress' | 'done' | 'error' | 'cancelled';
  rowsDone?: number;
  rowsRead?: number;
  totalRows?: number;
  invalidRows?: number;
  executed?: number;
  committed?: number;
  rolledBack?: number;
  unknown?: number;
  pending?: number;
  affectedRows?: number;
  failed?: number;
  total?: number;
  aborted?: boolean;
  message?: string;
  lastError?: string | null;
  bytesRead?: number;
  totalBytes?: number;
  fatal?: boolean;
  invalidDetailsTruncated?: boolean;
  errorsTruncated?: boolean;
  invalidDetail?: readonly { fileRow: number; column?: string; reason: string; reasonCode?: string }[];
  errors?: readonly ScriptIssue[];
}

function scriptLine(line?: number): string {
  return typeof line === 'number' && Number.isSafeInteger(line) && line > 0 ? String(line) : '';
}

export function scriptErrorText(issue: ScriptIssue): string {
  const line = scriptLine(issue.line);
  return `第 ${issue.no} 条 · ${line ? `第 ${line} 行 · ` : ''}${issue.message}`;
}

export function xlsxCorrectionText({ count, cells }: NonNullable<ExportResult['xlsxCorrections']>): string {
  const sample = count > cells.length ? `（仅列前 ${cells.length} 个）` : '';
  return `请核对 ${count} 个单元格，已清理非法字符或截断超长文本${sample}。${cells.join('、')}`;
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
export const isTransferActive = (status: TransferStatus): boolean => status === 'starting' || status === 'running' || status === 'scanning' || status === 'confirm';
export const TRANSFER_STATUS: Record<TransferStatus, string> = {
  starting: '启动中', scanning: '扫描中', confirm: '等待确认', running: '进行中', done: '已完成',
  partial: '部分成功', failed: '失败', cancelled: '已取消',
};
export const TRANSFER_KIND = { export: '导出', import: '导入', script: 'SQL 脚本' };

export function scriptDispositionText(event: TransferEvent): string {
  return [
    `已确认提交 ${(event.committed ?? 0).toLocaleString()} 条写入或结构变更语句`,
    event.rolledBack ? `已回滚 ${event.rolledBack.toLocaleString()} 条` : '',
    event.unknown ? `${event.unknown.toLocaleString()} 条结果未知` : '',
    event.pending ? `${event.pending.toLocaleString()} 条等待提交` : '',
  ].filter(Boolean).join(' · ');
}

export function createTransferTasks(backend: Backend) {
  const tasks = new Map<string, TransferTask>();
  const unmatched = new Map<string, TransferEvent>();
  const terminalCallbacks = new Map<string, NonNullable<TransferTaskRegistration['onTerminal']>>();
  const listeners = new Set<() => void>();
  let snapshot: TransferTask[] = [];
  let launchSequence = 0;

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
        unmatched.set(event.jobId, mergeEvent(kind, previous, event));
        if (unmatched.size > 50) unmatched.delete(unmatched.keys().next().value!);
      }
      return;
    }
    if (kind !== current.kind || !isTransferActive(current.status)) return;
    const merged = mergeEvent(kind, current.event ?? undefined, event);
    const status = transferStatus(kind, merged);
    tasks.set(event.jobId, { ...current, status, event: merged, cancelling: current.cancelling && isTransferActive(status) });
    if (terminalEvent(event)) {
      const callback = terminalCallbacks.get(event.jobId);
      terminalCallbacks.delete(event.jobId);
      callback?.(merged);
    }
    publish();
  }

  function register({ jobId, kind, title, onTerminal }: TransferTaskRegistration): TransferEvent | null {
    if (tasks.has(jobId)) return tasks.get(jobId)?.event ?? null;
    tasks.set(jobId, { jobId, kind, title, status: kind === 'script' ? 'scanning' : 'running', event: null, cancelling: false });
    if (onTerminal) terminalCallbacks.set(jobId, onTerminal);
    const early = unmatched.get(jobId);
    unmatched.delete(jobId);
    if (early) consume(kind, early);
    else publish();
    return early ?? null;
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
    async saveErrorReport(jobId: string) {
      const task = tasks.get(jobId);
      if (!task?.event) return null;
      const bytes = new TextEncoder().encode(errorReportCsv(task, task.event));
      return backend.saveBinary('传输错误报告.csv', bytes.buffer as ArrayBuffer);
    },
    register,
    async start(task: Omit<TransferTaskRegistration, 'jobId'>, launch: () => Promise<{ jobId: string }>) {
      // 凭据等待与 IPC 启动都在 worker 返回 jobId 之前，关闭窗口仍需看见这段任务。
      const temporaryId = `starting-${++launchSequence}`;
      tasks.set(temporaryId, { jobId: temporaryId, kind: task.kind, title: task.title, status: 'starting', event: null, cancelling: false });
      publish();
      try {
        const { jobId } = await launch();
        tasks.delete(temporaryId);
        return { jobId, early: register({ ...task, jobId }) };
      } finally {
        if (tasks.delete(temporaryId)) publish();
      }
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
      if (!task || task.status === 'starting' || !isTransferActive(task.status) || task.cancelling) return;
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

export function startTransferTask(tasks: TransferTasks | undefined, task: Omit<TransferTaskRegistration, 'jobId'>,
  launch: () => Promise<{ jobId: string }>): Promise<{ jobId: string; early?: TransferEvent | null }> {
  return tasks ? tasks.start(task, launch) : launch();
}

function terminalEvent(event: TransferEvent): boolean {
  return event.type === 'done' || event.type === 'error' || event.type === 'cancelled';
}

function mergeEvent(kind: TransferKind, previous: TransferEvent | undefined, event: TransferEvent): TransferEvent {
  const next = { ...previous, ...event };
  if (event.type === 'cancelled') {
    // 主进程被要求 kill 时的计数是占位值，保留最近一次实际进度。
    next.rowsWritten = previous?.rowsWritten ?? event.rowsWritten;
    next.rowsDone = previous?.rowsDone ?? event.rowsDone;
  }
  if (kind === 'script' && (event.type === 'cancelled' || event.fatal) && next.pending) {
    next.unknown = (next.unknown ?? 0) + next.pending;
    next.pending = 0;
  }
  return next;
}

function transferStatus(kind: TransferKind, event: TransferEvent): TransferStatus {
  if (event.type === 'cancelled') return 'cancelled';
  if (event.type === 'scan') return 'confirm';
  if (event.type === 'progress') return 'running';
  const positive = kind === 'import' ? (event.rowsDone ?? 0) > 0 : kind === 'script' && (event.committed ?? 0) > 0;
  if (event.type === 'error' || event.invalidRows || event.failed || event.aborted || event.unknown) return positive ? 'partial' : 'failed';
  return 'done';
}

const IMPORT_ISSUE_LABELS = new Map([
  ['not-null', '字段必填'], ['empty', '字段不接受空字符串'], ['number', '数值格式不正确'],
  ['integer', '整数字段收到小数'], ['datetime', '日期时间无效'], ['enum', '值不在允许的枚举范围内'],
  ['length', '超出字段长度上限'], ['unicode', 'Unicode 字符不完整'], ['range', '整数超出字段范围'],
  ['decimal', '定点数超出字段范围或精度'],
]);

function errorReportCsv(task: TransferTask, event: TransferEvent): string {
  // 只输出固定短语与有限数值。原始错误消息可能包含行值、SQL、文件路径或凭据。
  const number = (value?: number) => Number.isSafeInteger(value) ? String(value) : '';
  const common = [TRANSFER_KIND[task.kind], TRANSFER_STATUS[task.status], number(event.rowsDone ?? event.affectedRows),
    number(event.executed), number(event.committed), number(event.rolledBack), number(event.unknown),
    number(event.invalidRows ?? event.failed), event.invalidDetailsTruncated || event.errorsTruncated ? '仅包含已收集的样本' : ''];
  const rows = [];
  for (const issue of event.invalidDetail ?? []) {
    rows.push([number(issue.fileRow), '', IMPORT_ISSUE_LABELS.get(issue.reasonCode ?? '') ?? '数据校验未通过']);
  }
  for (const issue of event.errors ?? []) {
    rows.push([scriptLine(issue.line), number(issue.no), Number.isInteger(issue.errno) ? `MySQL 错误 ${issue.errno}` : '语句执行结果未确认']);
  }
  if (event.message || event.lastError) rows.unshift(['', '', '任务异常，详见本机任务详情']);
  return '\ufeff类型,阶段,已确认写入行数,已执行,已确认提交,已回滚,结果未知,失败计数,样本说明,行号,语句序号,原因\r\n' +
    rows.map((row) => [...common, ...row].join(',')).join('\r\n') + '\r\n';
}
