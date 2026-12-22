import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Backend } from '../backend';
import { IconClock } from '../ui/icons';
import { useEscapeClose } from '../ui/useEscapeClose';
import { createTransferTasks, isTransferActive, scriptDispositionText, scriptErrorText, xlsxCorrectionText, TRANSFER_KIND, TRANSFER_STATUS, type TransferTask, type TransferTasks } from './transferTasks';

export function useTransferTasks(backend: Backend): TransferTasks {
  const [tasks] = useState(() => createTransferTasks(backend));
  useEffect(() => tasks.connect(), [tasks]);
  return tasks;
}

export function TransferTaskButton({ tasks, onClick }: { tasks: TransferTasks; onClick: () => void }) {
  const active = useSyncExternalStore(tasks.subscribe, tasks.activeCount);
  return (
    <button type="button" className="tb-btn" title="传输任务" onClick={onClick} data-testid="open-transfer-tasks">
      <IconClock size={12} /> 传输任务{active ? ` ${active}` : ''}
    </button>
  );
}

export function TransferTaskCenter({ tasks, onClose }: { tasks: TransferTasks; onClose: () => void }) {
  const jobs = useSyncExternalStore(tasks.subscribe, tasks.read);
  useEscapeClose(onClose, true, ':has(> .transfer-task-center)');
  return (
    <div className="modal-mask" onMouseDown={onClose}>
      <div className="modal transfer-task-center" role="dialog" aria-modal="true" aria-label="传输任务" onMouseDown={(event) => event.stopPropagation()}>
        <header><h2>传输任务</h2></header>
        <div className="transfer-task-list">
          {jobs.length === 0 ? <p>暂无传输任务</p> : null}
          {jobs.map((job) => (
            <article key={job.jobId} className="transfer-task-row">
              <div className="transfer-task-head">
                <div><strong>{job.title}</strong><span>{TRANSFER_KIND[job.kind]} · {job.cancelling ? '正在取消' : TRANSFER_STATUS[job.status]}</span></div>
                {isTransferActive(job.status) && job.status !== 'starting' ? (
                  <button type="button" disabled={job.cancelling} onClick={() => void tasks.cancel(job.jobId)}>取消任务</button>
                ) : null}
              </div>
              <p>{progressText(job)}</p>
              {job.event?.xlsxCorrections ? <p>{xlsxCorrectionText(job.event.xlsxCorrections)}</p> : null}
              {job.kind === 'script' && job.event && (job.status === 'done' || job.status === 'partial' || job.status === 'failed' || job.status === 'cancelled') ?
                <p>{scriptDispositionText(job.event)}。{job.status === 'cancelled' || job.event.fatal ? '中断时尚未收到回执的语句，请到数据库核对。' : ''}</p> : null}
              {job.event ? <TaskIssues task={job} tasks={tasks} /> : null}
              {job.cancelError ? <p role="alert">{job.cancelError}</p> : null}
            </article>
          ))}
        </div>
        <footer><button type="button" onClick={onClose} autoFocus>关闭</button></footer>
      </div>
    </div>
  );
}

function TaskIssues({ task, tasks }: { task: TransferTask; tasks: TransferTasks }) {
  const [notice, setNotice] = useState('');
  const [expanded, setExpanded] = useState(false);
  const event = task.event!;
  const count = (event.invalidDetail?.length ?? 0) + (event.errors?.length ?? 0);
  const message = event.message || event.lastError;
  if (!count && !message) return null;
  return (
    <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
      <summary>错误详情{count ? `（${count} 项）` : ''}</summary>
      {expanded ? <>
        {message ? <p>{message}</p> : null}
        {event.invalidDetail?.map((issue, index) => <p key={`row-${index}`}>第 {issue.fileRow} 行 · {issue.reason}</p>)}
        {event.errors?.map((issue, index) => <p key={`sql-${index}`}>{scriptErrorText(issue)}</p>)}
        {event.invalidDetailsTruncated || event.errorsTruncated ? <p>仅保留已收集的错误样本，明细已截断。</p> : null}
        <button className="xf-retry" onClick={() => void tasks.saveErrorReport(task.jobId).then(
          (saved) => setNotice(saved ? '已导出脱敏报告' : ''), () => setNotice('保存失败，请重试'),
        )}>导出脱敏错误报告</button>
        {notice ? <p role="status">{notice}</p> : null}
      </> : null}
    </details>
  );
}

function progressText({ kind, event, status }: TransferTask): string {
  if (!event) return '准备中';
  if (kind === 'export') return `已处理 ${(event.rowsWritten ?? 0).toLocaleString()} 行`;
  if (kind === 'import') {
    const read = event.totalRows ?? event.rowsRead;
    const parts = [`已确认写入 ${(event.rowsDone ?? 0).toLocaleString()} 行`];
    if (read !== undefined) parts.push(`已读取 ${read.toLocaleString()} 行`);
    if (event.invalidRows) parts.push(`${event.invalidRows.toLocaleString()} 行失败`);
    return parts.join(' · ');
  }
  if (status === 'confirm') return '在脚本窗口中确认后继续执行';
  return `已执行 ${(event.executed ?? 0).toLocaleString()} 条${event.failed ? ` · ${event.failed.toLocaleString()} 条失败` : ''}`;
}
