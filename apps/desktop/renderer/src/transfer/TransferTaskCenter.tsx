import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Backend } from '../backend';
import { IconClock } from '../ui/icons';
import { useEscapeClose } from '../ui/useEscapeClose';
import { createTransferTasks, isTransferActive, type TransferStatus, type TransferTask, type TransferTasks } from './transferTasks';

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

const STATUS: Record<TransferStatus, string> = {
  scanning: '扫描中', confirm: '等待确认', running: '进行中', done: '已完成',
  partial: '部分成功', failed: '失败', cancelled: '已取消',
};
const KIND = { export: '导出', import: '导入', script: 'SQL 脚本' };

export function TransferTaskCenter({ tasks, onClose }: { tasks: TransferTasks; onClose: () => void }) {
  const jobs = useSyncExternalStore(tasks.subscribe, tasks.read);
  useEscapeClose(onClose);
  return (
    <div className="modal-mask" onMouseDown={onClose}>
      <div className="modal transfer-task-center" role="dialog" aria-modal="true" aria-label="传输任务" onMouseDown={(event) => event.stopPropagation()}>
        <header><h2>传输任务</h2></header>
        <div className="transfer-task-list">
          {jobs.length === 0 ? <p>暂无传输任务</p> : null}
          {jobs.map((job) => (
            <article key={job.jobId} className="transfer-task-row">
              <div className="transfer-task-head">
                <div><strong>{job.title}</strong><span>{KIND[job.kind]} · {job.cancelling ? '正在取消' : STATUS[job.status]}</span></div>
                {isTransferActive(job.status) ? (
                  <button type="button" disabled={job.cancelling} onClick={() => void tasks.cancel(job.jobId)}>取消任务</button>
                ) : null}
              </div>
              <p>{progressText(job)}</p>
              {job.event?.message || job.event?.lastError ? <p role="status">{job.event.message || job.event.lastError}</p> : null}
              {job.event?.invalidDetail?.slice(0, 3).map((error, index) => <p key={index}>第 {error.fileRow} 行 · {error.reason}</p>)}
              {job.event?.errors?.slice(0, 3).map((error, index) => <p key={index}>{error.message}</p>)}
              {job.cancelError ? <p role="alert">{job.cancelError}</p> : null}
            </article>
          ))}
        </div>
        <footer><button type="button" onClick={onClose} autoFocus>关闭</button></footer>
      </div>
    </div>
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
