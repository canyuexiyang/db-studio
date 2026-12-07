import { useState } from 'react';
import { ColumnarReader, columnarByteLength, type CellValue, type ColumnarPayload } from '@dbstudio/core-ipc-codec';
import { cellToDisplay } from '@dbstudio/core-clipboard';
import { useEscapeClose } from '../ui/useEscapeClose';

const MAX_SNAPSHOTS = 2;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_COMPARED_CELLS = 20_000;
const MAX_SHOWN_CHANGES = 100;

function equalValues(left: CellValue, right: CellValue): boolean {
  if (left === right) return true;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return left.length === right.length && left.every((byte, index) => byte === right[index]);
  }
  return false;
}

export function compareResultSnapshot(snapshot: ColumnarPayload, current: ColumnarPayload) {
  const width = snapshot.columns.length;
  if (width !== current.columns.length || snapshot.columns.some((col, index) => col.name !== current.columns[index].name)) {
    return null;
  }
  const previous = new ColumnarReader(snapshot);
  const next = new ColumnarReader(current);
  const sharedRows = Math.min(snapshot.rowCount, current.rowCount);
  const rowsCompared = Math.min(sharedRows, Math.floor(MAX_COMPARED_CELLS / Math.max(1, width)));
  let changedCells = 0;
  const changes: { row: number; column: string; before: string; after: string }[] = [];
  for (let row = 0; row < rowsCompared; row++) {
    for (let column = 0; column < width; column++) {
      const before = previous.decodeCell(row, column);
      const after = next.decodeCell(row, column);
      if (equalValues(before, after)) continue;
      changedCells++;
      if (changes.length < MAX_SHOWN_CHANGES) {
        changes.push({ row: row + 1, column: snapshot.columns[column].name, before: cellToDisplay(before), after: cellToDisplay(after) });
      }
    }
  }
  return {
    rowsCompared, changedCells, changes,
    partial: sharedRows > rowsCompared,
    rowDifference: current.rowCount - snapshot.rowCount,
  };
}

interface ResultSnapshotsProps {
  payload: ColumnarPayload | null;
  onToast?: (message: string) => void;
}

export function ResultSnapshots({ payload, onToast }: ResultSnapshotsProps) {
  const [snapshots, setSnapshots] = useState<ColumnarPayload[]>([]);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(0);
  const [result, setResult] = useState<ReturnType<typeof compareResultSnapshot> | undefined>(undefined);
  const close = () => setOpen(false);
  useEscapeClose(close, open);

  const save = () => {
    if (!payload) return;
    if (columnarByteLength(payload) > MAX_SNAPSHOT_BYTES) {
      onToast?.('结果超过 32 MiB，无法保存快照');
      return;
    }
    setSnapshots((items) => [payload, ...items].slice(0, MAX_SNAPSHOTS));
    setSelected(0);
    setResult(undefined);
    onToast?.('已保存结果快照');
  };

  if (!open && !payload) return null;
  return (
    <>
      <button className="sql-mini-btn" disabled={!payload} onClick={() => { setResult(undefined); setOpen(true); }}>结果快照</button>
      {open ? (
        <div className="modal-mask" onClick={close}>
          <section className="modal result-snapshots" role="dialog" aria-modal="true" aria-labelledby="result-snapshot-title" onClick={(e) => e.stopPropagation()}>
            <header id="result-snapshot-title">结果快照</header>
            <div className="body">
              <p>本标签保留两份快照，按行顺序对比。</p>
              {snapshots.length ? (
                <select aria-label="选择要对比的快照" value={selected} onChange={(e) => { setSelected(Number(e.target.value)); setResult(undefined); }}>
                  {snapshots.map((item, index) => <option key={index} value={index}>快照 {index + 1} · {item.rowCount} 行</option>)}
                </select>
              ) : <p>尚未保存快照</p>}
              {result === null ? <p role="alert">列名或列顺序不同，无法对比</p> : null}
              {result ? (
                <>
                  <p role="status">对比 {result.rowsCompared} 行，发现 {result.changedCells} 处不同。行数差 {result.rowDifference}。
                    {result.partial ? ' 超出上限的行未对比。' : ''}
                    {result.changedCells > result.changes.length ? ' 显示前 100 处差异。' : ''}
                  </p>
                  <div className="result-snapshot-changes">
                    {result.changes.map((change, index) => (
                      <div key={index}>第 {change.row} 行 · {change.column} · {change.before} → {change.after}</div>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
            <footer>
              <button autoFocus onClick={close}>关闭</button>
              <button disabled={!payload} onClick={save}>保存当前结果</button>
              <button className="primary" disabled={!payload || snapshots.length === 0} onClick={() => {
                const previous = snapshots[selected];
                if (payload && previous) setResult(compareResultSnapshot(previous, payload));
              }}>与当前结果对比</button>
            </footer>
          </section>
        </div>
      ) : null}
    </>
  );
}
