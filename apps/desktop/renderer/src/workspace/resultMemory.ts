import { columnarByteLength, type ColumnarPayload } from '@dbstudio/core-ipc-codec';

export const WINDOW_RESULT_BYTES = 256 * 1024 * 1024;

export interface ResultAllocation {
  payload: ColumnarPayload;
  protected: boolean;
  release: () => void;
}

// 按对象身份计量。保存快照时原结果可能还在，多个持有者只算一次，任一被保护就不能释放。
export class ResultMemory {
  private owners = new Map<string, ResultAllocation[]>();
  private touched = new WeakMap<ColumnarPayload, number>();
  private clock = 0;
  private pending = false;
  private listeners = new Set<() => void>();
  private total = 0;

  constructor(readonly limit = WINDOW_RESULT_BYTES) {}

  bytes = () => this.total;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  report(owner: string, entries: ResultAllocation[]) {
    if (entries.length) this.owners.set(owner, entries);
    else this.owners.delete(owner);
    for (const entry of entries) {
      if (entry.protected || !this.touched.has(entry.payload)) this.touched.set(entry.payload, ++this.clock);
    }
    // 等同一次 React 提交内父子组件都登记完成，再做决定。
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => this.reconcile());
  }

  private reconcile() {
    this.pending = false;
    const groups = new Map<ColumnarPayload, ResultAllocation[]>();
    for (const entries of this.owners.values()) {
      for (const entry of entries) {
        const group = groups.get(entry.payload);
        if (group) group.push(entry);
        else groups.set(entry.payload, [entry]);
      }
    }
    let total = 0;
    const candidates: ColumnarPayload[] = [];
    for (const [payload, group] of groups) {
      total += columnarByteLength(payload);
      if (!group.some(e => e.protected)) candidates.push(payload);
    }
    if (total > this.limit) {
      candidates.sort((a, b) => this.touched.get(a)! - this.touched.get(b)!);
      for (const payload of candidates) {
        if (total <= this.limit) break;
        for (const entry of groups.get(payload)!) entry.release();
        total -= columnarByteLength(payload);
      }
    }
    if (total === this.total) return;
    this.total = total;
    for (const notify of this.listeners) notify();
  }
}
