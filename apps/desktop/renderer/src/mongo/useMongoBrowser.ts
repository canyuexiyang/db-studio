import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { columnarByteLength } from '@dbstudio/core-ipc-codec';
import { MONGO_RETAINED_ROWS, type MongoBsonType, type MongoCollectionRef, type MongoDocumentDetail, type MongoIndex, type MongoPage, type MongoQueryOptions } from '@dbstudio/core-driver-mongodb/protocol';
import type { MongoPrepareMutationResult, MongoWorkspaceTargetRequest } from '@dbstudio/shared-ipc';
import type { MongoBackend } from '../backend';
import type { ResultMemory } from '../workspace/resultMemory';
import { exactReadbackFilter, mongoDraftEdits, mongoRowIdType, rebaseMongoEdits, sameMongoCollection } from './mongoWorkspace';

interface MongoBrowserOptions {
  backend: MongoBackend;
  id: string;
  connId: string;
  target: MongoCollectionRef;
  active: boolean;
  readOnly: boolean;
  available: boolean;
  targetValid: boolean;
  ensureConnection: (id: string) => Promise<'ready' | 'failed'>;
  onDirty: (id: string, count: number) => void;
  memory: ResultMemory;
  onToast: (message: string, tone?: 'warn' | 'error') => void;
}

interface Operation {
  id: string;
  cancellable: boolean;
  stop?: Promise<boolean>;
  done?: Promise<void>;
}

interface PageCache { first: number; pages: MongoPage[] }
const emptyCache: PageCache = { first: 0, pages: [] };
const emptyDraft = new Map<string, string>();
const TAB_CACHE_LIMIT = 64 * 1024 * 1024;

function pageBytes(page: MongoPage) {
  return columnarByteLength(page.payload) + page.types.reduce((sum, types) => sum + types.byteLength, 0) +
    page.missing.reduce((sum, missing) => sum + missing.byteLength, 0);
}

function documentBytes(detail: MongoDocumentDetail) {
  return 2 * (detail.canonical.length + detail.leaves.reduce((sum, leaf) => sum + leaf.path.join('.').length + leaf.value.length, 0));
}

export function useMongoBrowser({ backend, id, connId, target, active, readOnly, available, targetValid,
  ensureConnection, onDirty, memory, onToast }: MongoBrowserOptions) {
  const [cache, setCache] = useState(emptyCache);
  const [pageIndex, setPageIndex] = useState(0);
  const [detail, setDetail] = useState<MongoDocumentDetail | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState(emptyDraft);
  const [preview, setPreview] = useState<MongoPrepareMutationResult | null>(null);
  const [indexes, setIndexes] = useState<MongoIndex[] | null>(null);
  const [readback, setReadback] = useState<MongoDocumentDetail | null>(null);
  const [needsReadback, setNeedsReadback] = useState(false);
  const [discardAction, setDiscardAction] = useState<(() => void) | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancellable, setCancellable] = useState(false);
  const [stopping, setStopping] = useState(false);
  const operation = useRef<Operation | null>(null);
  const cursor = useRef<string | null>(null);
  const latestPlan = useRef<MongoPrepareMutationResult | null>(null);
  const confirmDiscard = useRef<(() => void) | null>(null);
  const alive = useRef(false);
  const initial = useRef(false);
  const executed = useRef<MongoQueryOptions>({});
  const lastAvailable = useRef(available);
  const readbackId = useRef<{ literal: string; type: MongoBsonType | undefined; collectionIdentity?: string } | null>(null);
  const canWrite = useRef(false);
  canWrite.current = active && targetValid && !readOnly;
  const base = { connId, workspaceId: id, target };
  const page = cache.pages[pageIndex - cache.first] ?? null;

  function reportError(reason: unknown) {
    setError(reason instanceof Error ? reason.message : String(reason));
  }

  function setCursor(next: string | null) {
    cursor.current = next;
  }

  async function closeCursor() {
    const last = cursor.current;
    if (!last) return;
    setCursor(null);
    await backend.mongoCloseCursor({ ...base, cursor: last });
  }

  function discardPreview() {
    const plan = latestPlan.current;
    if (!plan) return;
    latestPlan.current = null;
    setPreview(null);
    void backend.mongoDiscardMutation({ ...base, planId: plan.planId }).catch(() => onToast('无法释放 MongoDB 预演，计划将自动失效', 'warn'));
  }

  function cancel() {
    const running = operation.current;
    if (!running?.cancellable || running.stop) return;
    setStopping(true);
    running.stop = backend.mongoCancel({ connId, operationId: running.id }).catch((reason) => {
      if (alive.current) reportError(reason);
      return false;
    });
  }

  function run(action: (request: MongoWorkspaceTargetRequest, isCurrent: () => boolean) => Promise<void>, canCancel = true) {
    if (!alive.current || operation.current || !targetValid || !active) return;
    const current: Operation = { id: crypto.randomUUID(), cancellable: canCancel };
    operation.current = current;
    setBusy(true);
    setCancellable(canCancel);
    setError('');
    setNotice('');
    const isCurrent = () => alive.current && !current.stop;
    current.done = (async () => {
      try {
        if (await ensureConnection(connId) !== 'ready' || !isCurrent()) return;
        await action({ ...base, operationId: current.id }, isCurrent);
      } catch (reason) {
        if (isCurrent()) reportError(reason);
      } finally {
        const stopped = await current.stop;
        if (current.stop && alive.current) setNotice(stopped ? '已停止读取' : '已停止等待，请重新查询');
        operation.current = null;
        if (alive.current) {
          setBusy(false);
          setCancellable(false);
          setStopping(false);
        }
      }
    })();
  }

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const running = operation.current;
      if (running?.cancellable && !running.stop) {
        running.stop = backend.mongoCancel({ connId, operationId: running.id }).catch(() => {
          onToast('无法停止 MongoDB 读取', 'warn');
          return false;
        });
      }
      void Promise.resolve(running?.done).then(() => {
        if (!alive.current) return backend.mongoReleaseWorkspace({ connId, workspaceId: id });
      }).catch(() => onToast('无法释放 MongoDB 标签资源', 'warn'));
    };
  }, [backend, connId, id, onToast]);

  useEffect(() => {
    if (!active || readOnly || !targetValid) discardPreview();
  }, [active, readOnly, targetValid]);

  useEffect(() => {
    if (lastAvailable.current && !available) {
      setCursor(null);
      setCache(emptyCache);
      if (!draft.size) { setDetail(null); setSelected(null); }
      else setNeedsReadback(true);
      setReadback(null);
      setIndexes(null);
      discardPreview();
    }
    lastAvailable.current = available;
  }, [available]);

  useLayoutEffect(() => {
    const protectedResult = active || !!draft.size || !!preview || busy;
    const releasePages = () => {
      setCache(emptyCache);
      setNotice('缓存已释放，请重新查询');
      void closeCursor().catch(() => onToast('无法关闭 MongoDB 游标', 'warn'));
    };
    memory.report(id, [
      ...(cache.pages.length ? [{ payload: cache, bytes: cache.pages.reduce((sum, item) => sum + pageBytes(item), 0),
        protected: protectedResult, release: releasePages }] : []),
      ...[detail, readback].flatMap((item) => item ? [{ payload: item, bytes: documentBytes(item), protected: protectedResult,
        release: () => { setDetail(null); setReadback(null); } }] : []),
      ...(draft.size ? [{ payload: draft, bytes: [...draft.values()].reduce((bytes, value) => bytes + value.length * 2, 0),
        protected: true, release: () => undefined }] : []),
    ]);
  }, [memory, id, cache, detail, readback, active, draft, preview, busy]);
  useEffect(() => () => memory.report(id, []), [memory, id]);

  function updateDraft(next: Map<string, string>) {
    setDraft(next);
    onDirty(id, next.size);
  }

  function edit(pointer: string, value: string, original: string) {
    const next = new Map(draft);
    if (value === original) next.delete(pointer);
    else next.set(pointer, value);
    updateDraft(next);
  }

  function guardDraft(action: () => void) {
    if (operation.current || latestPlan.current || confirmDiscard.current) return;
    if (!draft.size) { action(); return; }
    confirmDiscard.current = () => {
      updateDraft(emptyDraft);
      setNeedsReadback(false);
      setReadback(null);
      action();
    };
    setDiscardAction(() => confirmDiscard.current);
  }

  function confirmDraftDiscard(confirmed: boolean) {
    const pending = confirmDiscard.current;
    confirmDiscard.current = null;
    setDiscardAction(null);
    if (confirmed) pending?.();
  }

  function query(options: MongoQueryOptions) {
    guardDraft(() => run(async (request, isCurrent) => {
      await closeCursor();
      if (!isCurrent()) return;
      setCache(emptyCache);
      setDetail(null);
      setSelected(null);
      readbackId.current = null;
      const result = await backend.mongoQuery({ ...request, options });
      if (!isCurrent()) {
        if (result.cursor) await backend.mongoCloseCursor({ ...base, cursor: result.cursor });
        return;
      }
      executed.current = options;
      setCursor(result.cursor);
      setCache({ first: 0, pages: [result] });
      setPageIndex(0);
      setDetail(null);
      setSelected(null);
      setReadback(null);
      setNeedsReadback(false);
    }));
  }

  function pageTurn(delta: 1 | -1) {
    guardDraft(() => {
      const next = pageIndex + delta;
      if (next < cache.first) return;
      if (cache.pages[next - cache.first]) {
        setPageIndex(next);
        setSelected(null);
        setDetail(null);
        return;
      }
      const last = cursor.current;
      if (!last) return;
      run(async (request, isCurrent) => {
        try {
          const result = await backend.mongoNextPage({ ...request, cursor: last });
          if (!isCurrent()) {
            setCursor(null);
            if (result.cursor) await backend.mongoCloseCursor({ ...base, cursor: result.cursor });
            return;
          }
          setCursor(result.cursor);
          const pages = [...cache.pages, result];
          let bytes = pages.reduce((sum, item) => sum + pageBytes(item), 0);
          let first = cache.first;
          const tokenCount = (item: MongoPage) => item.rows.reduce((sum, row) => sum + Number(row.token !== null), 0);
          let retained = pages.reduce((sum, item) => sum + tokenCount(item), 0);
          while (pages.length > 1 && (bytes > TAB_CACHE_LIMIT || retained > MONGO_RETAINED_ROWS)) {
            const removed = pages.shift()!;
            bytes -= pageBytes(removed);
            retained -= tokenCount(removed);
            first++;
          }
          setCache({ first, pages });
          setPageIndex(next);
          setSelected(null);
          setDetail(null);
        } catch (reason) {
          setCursor(null);
          if (isCurrent()) throw new Error(`无法继续翻页，请重新查询。${reason instanceof Error ? reason.message : String(reason)}`);
        }
      });
    });
  }

  useEffect(() => {
    if (!active || !targetValid || initial.current) return;
    let current = true;
    // StrictMode 会先模拟挂载和清理，实际挂载后才发出首次查询。
    queueMicrotask(() => {
      if (!current) return;
      initial.current = true;
      query({});
    });
    return () => { current = false; };
  }, [active, targetValid]);

  function select(rowToken: string) {
    if (rowToken === selected || !page) return;
    const type = mongoRowIdType(page, page.rows.findIndex(({ token }) => token === rowToken));
    guardDraft(() => run(async (request, isCurrent) => {
      const result = await backend.mongoReadDocument({ ...request, rowToken });
      if (!isCurrent()) return;
      const literal = result.editable ? await canonicalId(result.canonical) : null;
      readbackId.current = literal === null ? null : { literal, type, collectionIdentity: result.collectionIdentity };
      if (!isCurrent()) return;
      setSelected(rowToken);
      setDetail(result);
      setReadback(null);
      setNeedsReadback(false);
    }));
  }

  function prepare() {
    if (!selected || !detail?.token || !detail.editable || !canWrite.current || needsReadback || latestPlan.current) return;
    const detailToken = detail.token;
    const edits = mongoDraftEdits(detail.leaves, draft);
    if (!edits.length) { setNotice('没有待提交的文档修改'); return; }
    run(async (request, isCurrent) => {
      const plan = await backend.mongoPrepareMutation({ ...request, rowToken: selected, detailToken, edits });
      if (!isCurrent() || !canWrite.current) { await backend.mongoDiscardMutation({ ...base, planId: plan.planId }); return; }
      latestPlan.current = plan;
      setPreview(plan);
    }, false);
  }

  function commit(acknowledgeProduction: boolean) {
    const plan = latestPlan.current;
    if (!plan || !canWrite.current || operation.current) return;
    latestPlan.current = null;
    setPreview(null);
    run(async (request, isCurrent) => {
      const result = await backend.mongoConfirmMutation({ ...request, planId: plan.planId, acknowledgeProduction }).catch((error: unknown) => {
        // 唯一索引拒绝了写入，但确认入口已经消费预演并使旧详情失效。
        if (isCurrent() && (error as { code?: string } | null)?.code === 'MONGO_DUPLICATE_KEY') setNeedsReadback(true);
        throw error;
      });
      if (!isCurrent()) return;
      if (result.status === 'applied') {
        updateDraft(emptyDraft);
        setDetail(result.document ?? null);
        setNeedsReadback(!result.document);
        setNotice(`${result.modifiedCount ? '已提交' : '值未变化'}，匹配 ${result.matchedCount} 份，修改 ${result.modifiedCount} 份${result.modifiedCount ? '。重新查询可刷新列表。' : ''}`);
        if (result.refreshError) setError(`已提交，刷新失败。${result.refreshError}`);
      } else {
        setNeedsReadback(true);
        setError(result.status === 'unknown' ? `结果未知，请先回读。${result.message}` : `文档已变化。${result.message}`);
      }
    }, false);
  }

  function reread() {
    if (!selected) return;
    run(async (request, isCurrent) => {
      let result: MongoDocumentDetail;
      let rowToken = selected;
      const expected = readbackId.current;
      try {
        result = await backend.mongoReadDocument({ ...request, rowToken });
      } catch (reason) {
        const code = (reason as { code?: string })?.code;
        if (!isCurrent() || (code !== 'SOURCE_CHANGED' && code !== 'MONGO_STALE_DOCUMENT')) throw reason;
        const filter = expected && exactReadbackFilter(expected.literal, expected.type);
        if (!expected?.collectionIdentity) throw new Error('无法确认原集合身份。草稿已保留，请核对其内容后重新查询源集合。');
        if (!filter) throw new Error('该 BSON 类型的 _id 无法在旧会话失效后自动回读。草稿已保留，请核对其内容后重新查询源集合。');
        await closeCursor();
        setCache(emptyCache);
        const fresh = await backend.mongoQuery({ ...request, options: { filter } });
        if (fresh.cursor) await backend.mongoCloseCursor({ ...base, cursor: fresh.cursor });
        if (!isCurrent()) return;
        const freshToken = fresh.rows[0]?.token;
        if (!freshToken || fresh.rows.length !== 1 || mongoRowIdType(fresh, 0) !== expected.type) throw new Error('原文档不存在或无法确认唯一身份，已保留草稿');
        result = await backend.mongoReadDocument({ ...request, rowToken: freshToken });
        if (!isCurrent()) return;
        if (await canonicalId(result.canonical) !== expected.literal) throw new Error('回读的文档身份已变化，已保留草稿');
        rowToken = freshToken;
      }
      if (!isCurrent()) return;
      if (!sameMongoCollection(expected?.collectionIdentity, result.collectionIdentity)) {
        throw new Error('无法确认回读文档仍属于原集合。已保留草稿，无法采用此次回读结果。');
      }
      setSelected(rowToken);
      if (draft.size && detail) setReadback(result);
      else {
        setDetail(result);
        setNeedsReadback(false);
      }
    });
  }

  function acceptReadback() {
    if (!readback || !detail) return;
    run(async (_request, isCurrent) => {
      const next = await rebaseMongoEdits(detail, readback, draft);
      if (!isCurrent()) return;
      if (next.arraysChanged.length) {
        setError(`数组内容或顺序已变化，无法把草稿安全应用到原下标。已保留草稿。涉及字段 ${next.arraysChanged.join('、')}`);
        return;
      }
      if (next.removed.length) { setError(`以下字段已不存在、不可编辑或类型变化，请先处理草稿。${next.removed.join('、')}`); return; }
      setDetail(readback);
      setReadback(null);
      setNeedsReadback(false);
      updateDraft(next.edits);
      setNotice(next.edits.size ? '已采用回读值，请核对修改后重新预演' : '回读值与草稿一致，无需再次提交');
    }, false);
  }

  return {
    page, pageIndex, canGoBack: pageIndex > cache.first && !!page,
    canGoForward: !!cache.pages[pageIndex - cache.first + 1] || !!cursor.current,
    busy, cancellable, stopping, error, notice, indexes, selected, detail, draft, sourceId: readbackId.current?.literal, readback, needsReadback, preview, discardAction,
    query, refresh: () => query(executed.current), pageTurn, select, edit, prepare, commit, discardPreview, cancel, reread, acceptReadback,
    confirmDraftDiscard,
    discardDraft: () => guardDraft(() => {
      if (readback) setDetail(readback);
      else if (needsReadback) { setDetail(null); setSelected(null); }
    }),
    loadIndexes: () => run(async (request, isCurrent) => {
      const { operationId, target, connId } = request;
      const result = await backend.mongoListIndexes({ operationId, target, connId });
      if (isCurrent()) setIndexes(result);
    }),
  };
}

/** 从 Canonical EJSON 取原始 BSON 身份字面量，避免转换数字或包装对象。 */
async function canonicalId(source: string): Promise<string | null> {
  const { parseJsonRoot, childrenOf } = await import('../detail/jsonTreeModel');
  const root = parseJsonRoot(source);
  const id = root && childrenOf(source, root).find((node) => node.key === '_id');
  return id ? source.slice(id.start, id.end) : null;
}
