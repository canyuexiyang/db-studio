import type { ResultMemory } from '../workspace/resultMemory';
import { useLayoutEffect, useEffect, useState } from 'react';
import { ColumnarReader, columnarByteLength, type CellValue, type ColumnarPayload } from '@dbstudio/core-ipc-codec';
import { cellToDisplay } from '@dbstudio/core-clipboard';
import { QueryDialog } from './QueryDialog';

const MAX_SNAPSHOTS = 2;
const MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_COMPARED_CELLS = 20_000;
const MAX_SHOWN_CHANGES = 100;
const MAX_KEY_CHARS = 1024 * 1024;

function equalValues(left: CellValue, right: CellValue): boolean {
  if (left === right) return true;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (left instanceof Uint8Array && right instanceof Uint8Array) {
    return left.length === right.length && left.every((byte, index) => byte === right[index]);
  }
  return false;
}

function matchingColumns(left: ColumnarPayload, right: ColumnarPayload): boolean {
  return left.columns.length === right.columns.length &&
    left.columns.every((column, index) => column.name === right.columns[index].name);
}

function compareRows(previous: ColumnarReader, next: ColumnarReader, pairs: readonly [number, number][]) {
  let changedCells = 0;
  const changes: { row: number; column: string; columnIndex: number; before: string; after: string }[] = [];
  for (const [left, right] of pairs) {
    for (let column = 0; column < previous.columnCount; column++) {
      const before = previous.decodeCell(left, column);
      const after = next.decodeCell(right, column);
      if (equalValues(before, after)) continue;
      changedCells++;
      if (changes.length < MAX_SHOWN_CHANGES) {
        changes.push({ row: right + 1, column: next.columnName(column), columnIndex: column, before: cellToDisplay(before), after: cellToDisplay(after) });
      }
    }
  }
  return { rowsCompared: pairs.length, changedCells, changes };
}

export function compareResultSnapshot(snapshot: ColumnarPayload, current: ColumnarPayload) {
  if (!matchingColumns(snapshot, current)) return null;
  const sharedRows = Math.min(snapshot.rowCount, current.rowCount);
  const rowsCompared = Math.min(sharedRows, Math.floor(MAX_COMPARED_CELLS / Math.max(1, snapshot.columns.length)));
  return {
    ...compareRows(new ColumnarReader(snapshot), new ColumnarReader(current), Array.from({ length: rowsCompared }, (_, row) => [row, row])),
    partial: sharedRows > rowsCompared,
    rowDifference: current.rowCount - snapshot.rowCount,
  };
}

type KeyProblem = 'columns' | 'invalid-key' | 'budget' | 'null-key' | 'duplicate-key';

function indexRows(reader: ColumnarReader, keys: readonly number[]) {
  const rows = new Map<string, number>();
  let available = MAX_KEY_CHARS;
  for (let row = 0; row < reader.rowCount; row++) {
    const parts = [];
    for (const column of keys) {
      const value = reader.decodeCell(row, column);
      if (value === null) return { kind: 'null-key' as const };
      if ((typeof value === 'string' || value instanceof Uint8Array) && value.length > available) return { kind: 'budget' as const };
      // 类型和列边界一同编码，避免空串、大整数和分隔符组成相同的键。
      parts.push(value instanceof Date ? ['date', value.getTime()] :
        value instanceof Uint8Array ? ['binary', Array.from(value)] : [typeof value, String(value)]);
    }
    const key = JSON.stringify(parts);
    available -= key.length;
    if (available < 0) return { kind: 'budget' as const };
    if (rows.has(key)) return { kind: 'duplicate-key' as const };
    rows.set(key, row);
  }
  return { kind: 'ok' as const, rows };
}

export function compareResultSnapshotByKey(snapshot: ColumnarPayload, current: ColumnarPayload, keys: readonly number[]) {
  if (!matchingColumns(snapshot, current)) return { kind: 'columns' as const };
  const width = current.columns.length;
  if (keys.length === 0 || new Set(keys).size !== keys.length ||
    keys.some((key) => !Number.isInteger(key) || key < 0 || key >= width)) return { kind: 'invalid-key' as const };
  const sharedRows = Math.min(snapshot.rowCount, current.rowCount);
  // 只有两侧的键都完整扫描，才能断言某个键只存在于一侧。
  if (columnarByteLength(current) > MAX_SNAPSHOT_BYTES ||
    (snapshot.rowCount + current.rowCount) * keys.length + sharedRows * width * 2 > MAX_COMPARED_CELLS) {
    return { kind: 'budget' as const };
  }
  const previous = new ColumnarReader(snapshot);
  const next = new ColumnarReader(current);
  const before = indexRows(previous, keys);
  if (before.kind !== 'ok') return before;
  const after = indexRows(next, keys);
  if (after.kind !== 'ok') return after;
  const pairs: [number, number][] = [];
  for (const [key, row] of after.rows) {
    const leftRow = before.rows.get(key);
    if (leftRow !== undefined) pairs.push([leftRow, row]);
  }
  return {
    kind: 'ok' as const,
    ...compareRows(previous, next, pairs),
    onlyBefore: snapshot.rowCount - pairs.length,
    onlyAfter: current.rowCount - pairs.length,
  };
}

const KEY_PROBLEMS: Record<KeyProblem, string> = {
  columns: '列名或列顺序不同，无法对比',
  'invalid-key': '请选择用于匹配两份结果的键列',
  budget: '结果超出对比上限，请缩小查询范围',
  'null-key': '所选键列含 NULL，无法唯一匹配',
  'duplicate-key': '所选键列的组合有重复值，请增加键列或缩小查询范围',
};

interface ResultSnapshotsProps {
  memory?: ResultMemory;
  owner?: string;
  payload: ColumnarPayload | null;
  truncated?: boolean;
  onToast?: (message: string) => void;
  onLocate?: (row: number, col: number) => boolean;
}

export function ResultSnapshots({ memory, owner, payload, truncated = false, onToast, onLocate }: ResultSnapshotsProps) {
  const [snapshots, setSnapshots] = useState<{ payload: ColumnarPayload; truncated: boolean }[]>([]);
  useLayoutEffect(() => {
    if (!memory || !owner) return;
    const key = 'snapshots/' + owner;
    memory.report(key, snapshots.map(({ payload }) => ({ payload, protected: true, release: () => {} })));
    return () => memory.report(key, []);
  }, [memory, owner, snapshots]);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState(0);
  const [result, setResult] = useState<ReturnType<typeof compareResultSnapshot> | undefined>(undefined);
  const [keyResult, setKeyResult] = useState<ReturnType<typeof compareResultSnapshotByKey>>();
  const [byKey, setByKey] = useState(false);
  const [keys, setKeys] = useState<number[]>([]);
  const clear = () => { setResult(undefined); setKeyResult(undefined); };
  const close = () => setOpen(false);
  useEffect(() => {
    setKeys([]);
    setResult(undefined);
    setKeyResult(undefined);
  }, [payload]);

  const save = () => {
    if (!payload) return;
    if (columnarByteLength(payload) > MAX_SNAPSHOT_BYTES) {
      onToast?.('结果超过 32 MiB，无法保存快照');
      return;
    }
    setSnapshots((items) => [{ payload, truncated }, ...items].slice(0, MAX_SNAPSHOTS));
    setSelected(0);
    clear();
    onToast?.('已保存结果快照');
  };

  if (!open && !payload) return null;
  return (
    <>
      <button className="sql-mini-btn" disabled={!payload} onClick={() => { clear(); setKeys([]); setOpen(true); }}>结果快照</button>
      {open ? (
        <QueryDialog className="result-snapshots" label="结果快照" onClose={close}>
            <header>结果快照</header>
            <div className="body">
              {snapshots.length ? (
                <div className="result-snapshot-controls">
                  <select aria-label="选择要对比的快照" value={selected} onChange={(e) => { setSelected(Number(e.target.value)); clear(); }}>
                    {snapshots.map((item, index) => <option key={index} value={index}>快照 {index + 1} · {item.payload.rowCount} 行{item.truncated ? ' · 已截断' : ''}</option>)}
                  </select>
                  <select aria-label="对比方式" value={byKey ? 'key' : 'position'} onChange={(e) => { setByKey(e.target.value === 'key'); clear(); }}>
                    <option value="position">按返回位置</option>
                    <option value="key">按键列匹配</option>
                  </select>
                </div>
              ) : <p>尚未保存快照</p>}
              {snapshots.length > 0 && byKey && payload ? (
                <fieldset className="result-snapshot-keys">
                  <legend>选择键列（可选多列）</legend>
                  {payload.columns.map((column, index) => (
                    <label key={index} title={column.name}>
                      <input type="checkbox" checked={keys.includes(index)} onChange={(event) => {
                        setKeys(event.target.checked ? [...keys, index] : keys.filter((key) => key !== index));
                        clear();
                      }} />
                      {column.name}{payload.columns.some((other, i) => i !== index && other.name === column.name) ? `（列 ${index + 1}）` : ''}
                    </label>
                  ))}
                </fieldset>
              ) : null}
              {snapshots.length > 0 && (truncated || snapshots[selected]?.truncated) ? (
                <p>有结果已截断，仅对比已载入的行。</p>
              ) : null}
              {result === null ? <p role="alert">列名或列顺序不同，无法对比</p> : null}
              {keyResult && keyResult.kind !== 'ok' ? <p role="alert">{KEY_PROBLEMS[keyResult.kind]}</p> : null}
              {keyResult?.kind === 'ok' ? (
                <p role="status">匹配 {keyResult.rowsCompared} 行，发现 {keyResult.changedCells} 处不同。
                  仅在快照中 {keyResult.onlyBefore} 行，仅在当前结果中 {keyResult.onlyAfter} 行。
                  {keyResult.changedCells > keyResult.changes.length ? ' 显示前 100 处差异。' : ''}
                </p>
              ) : null}
              {result ? (
                <>
                  <p role="status">对比 {result.rowsCompared} 行，发现 {result.changedCells} 处不同。行数差 {result.rowDifference}。
                    {result.partial ? ' 超出上限的行未对比。' : ''}
                    {result.changedCells > result.changes.length ? ' 显示前 100 处差异。' : ''}
                  </p>
                </>
              ) : null}
              <div className="result-snapshot-changes">
                {(keyResult?.kind === 'ok' ? keyResult.changes : result?.changes)?.map((change, index) => (
                  <div key={index}>
                    {onLocate ? (
                      <button type="button" className="sql-locate-link" onClick={() => {
                        if (onLocate(change.row - 1, change.columnIndex)) close();
                      }}>当前第 {change.row} 行 · {change.column}</button>
                    ) : <>当前第 {change.row} 行 · {change.column}</>}
                    {' · '}{change.before} → {change.after}
                  </div>
                ))}
              </div>
            </div>
            <footer>
              <button data-dialog-initial-focus onClick={close}>关闭</button>
              <button disabled={!payload} onClick={save}>保存当前结果</button>
              <button className="primary" disabled={!payload || snapshots.length === 0} onClick={() => {
                const previous = snapshots[selected];
                if (payload && previous) {
                  if (byKey) setKeyResult(compareResultSnapshotByKey(previous.payload, payload, keys));
                  else setResult(compareResultSnapshot(previous.payload, payload));
                }
              }}>与当前结果对比</button>
            </footer>
        </QueryDialog>
      ) : null}
    </>
  );
}
