import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { REDIS_EDIT_BYTES, REDIS_PAGE_BYTES, REDIS_PAGE_ITEMS, type RedisArg, type RedisCommandResult, type RedisKeyRef, type RedisScanOptions, type RedisValueType } from '@dbstudio/core-driver-redis/protocol';
import type { RedisOperationRequest, RedisPrepareMutationResult, RedisReadResult } from '@dbstudio/shared-ipc';
import type { Backend } from '../backend';
import type { ResultMemory } from '../workspace/resultMemory';
import { compareRedisBytes, mergeRedisKeys, parseRedisCommand, readRedisBytes } from './redisWorkspace';
import { fieldsFrom, type RedisForm } from './RedisValueEditor';

interface RedisBrowserOptions {
  backend: Backend;
  id: string;
  connId: string;
  db: number;
  active: boolean;
  deferred: boolean;
  readOnly: boolean;
  available: boolean;
  targetValid: boolean;
  ensureConnection: (id: string) => Promise<'ready' | 'failed'>;
  onVisited: (id: string, db: number) => void;
  onDirty: (id: string, count: number) => void;
  onToast: (text: string, tone?: 'warn' | 'error') => void;
  memory: ResultMemory;
}

type Draft = { form: RedisForm; values: ReturnType<typeof fieldsFrom> };
type Operation = { id: string; stoppable: boolean; stopped: boolean };
interface BrowsePage { keys: RedisKeyRef[]; cursor: string | null; note: string }
interface CommandReply { args: RedisArg[]; result: RedisCommandResult; bytes: number }
const emptyPage: BrowsePage = { keys: [], cursor: null, note: '' };
const SCAN_BYTES = 4 * REDIS_PAGE_BYTES;
const SCAN_KEYS = 20_000;

function valueBytes(value: unknown): number {
  if (value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return value.length * 2;
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + valueBytes(item) + 16, 0);
  if (value && typeof value === 'object') return Object.values(value).reduce<number>((total, item) => total + valueBytes(item), 48);
  return 8;
}

export function useRedisBrowser({ backend, id, connId, db, active, deferred, readOnly, available, targetValid,
  ensureConnection, onVisited, onDirty, onToast, memory }: RedisBrowserOptions) {
  const [page, setPage] = useState<BrowsePage>(emptyPage);
  const [search, setSearch] = useState('');
  const [mode, setMode] = useState<NonNullable<RedisScanOptions['match']>>('prefix');
  const [keyType, setKeyType] = useState<RedisValueType | ''>('');
  const [selected, setSelected] = useState<RedisKeyRef | null>(null);
  const [detail, setDetail] = useState<RedisReadResult | null>(null);
  const [stringBytes, setStringBytes] = useState<Uint8Array | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<RedisPrepareMutationResult | null>(null);
  const [command, setCommand] = useState('');
  const [reply, setReply] = useState<CommandReply | null>(null);
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [fault, setFault] = useState('');
  const [notice, setNotice] = useState('');
  const [needsReadback, setNeedsReadback] = useState(false);
  const [discardAction, setDiscardAction] = useState<(() => void) | null>(null);
  const queryRef = useRef<RedisScanOptions>({});
  const liveOperation = useRef<Operation | null>(null);
  const latestPreview = useRef(preview);
  latestPreview.current = preview;
  const canPreview = useRef(false);
  canPreview.current = active && !readOnly && targetValid;
  const alive = useRef(false);
  const initial = useRef(false);
  const lastAvailable = useRef(available);
  const discard = (plan: RedisPrepareMutationResult) => {
    void backend.redisDiscardMutation({ connId, planId: plan.planId }).catch((error: Error) => {
      if (alive.current) onToast(error.message, 'warn');
    });
  };

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      const operation = liveOperation.current;
      if (operation?.stoppable) {
        operation.stopped = true;
        void backend.redisCancel({ connId, operationId: operation.id }).catch((error: Error) => onToast(error.message, 'warn'));
      }
      const plan = latestPreview.current;
      if (plan) discard(plan);
    };
  }, [backend, connId, onToast]);

  const closePreview = () => {
    if (latestPreview.current) discard(latestPreview.current);
    latestPreview.current = null;
    setPreview(null);
  };

  useEffect(() => {
    if (readOnly || !active || !targetValid) closePreview();
  }, [active, readOnly, targetValid]);

  useEffect(() => {
    if (lastAvailable.current && !available) {
      setPage(emptyPage);
      setDetail(null);
      setStringBytes(null);
      setReply(null);
      if (draft) setNeedsReadback(true);
      closePreview();
    }
    lastAvailable.current = available;
  }, [available]);

  const retained = useMemo(() => [
    { payload: page, bytes: valueBytes(page.keys), release: () => setPage(emptyPage) },
    ...(detail ? [{ payload: detail, bytes: valueBytes(detail), release: () => setDetail(null) }] : []),
    ...(stringBytes ? [{ payload: stringBytes, bytes: stringBytes.byteLength, release: () => setStringBytes(null) }] : []),
    ...(reply ? [{ payload: reply, bytes: reply.bytes, release: () => setReply(null) }] : []),
    ...(draft ? [{ payload: draft, bytes: valueBytes(draft.values), release: () => undefined }] : []),
    ...(preview ? [{ payload: preview, bytes: valueBytes(preview), release: () => undefined }] : []),
  ], [page, detail, stringBytes, reply, draft, preview]);
  useLayoutEffect(() => {
    memory.report(id, retained.map((allocation) => ({ ...allocation, protected: !!(active || draft || preview || busy) })));
  }, [memory, id, retained, draft, preview, busy, active]);
  useEffect(() => () => memory.report(id, []), [memory, id]);

  function fail(error: unknown) {
    const text = error instanceof Error ? error.message : String(error);
    setFault(text);
    onToast(text, 'error');
  }

  function run(action: (target: RedisOperationRequest, operation: Operation) => Promise<void>, stoppable = true) {
    if (liveOperation.current || !targetValid || !active) return;
    const operation = { id: crypto.randomUUID(), stoppable, stopped: false };
    liveOperation.current = operation;
    setBusy(true);
    setFault('');
    setNotice('');
    void (async () => {
      try {
        if (await ensureConnection(connId) !== 'ready') return;
        if (!alive.current || operation.stopped) return;
        await action({ connId, db, operationId: operation.id }, operation);
      } catch (error) {
        if (alive.current && !operation.stopped) fail(error);
      } finally {
        liveOperation.current = null;
        if (alive.current) {
          if (operation.stopped) setNotice('已停止读取');
          setBusy(false);
          setStopping(false);
        }
      }
    })();
  }

  function cancel() {
    const operation = liveOperation.current;
    if (!operation?.stoppable || operation.stopped) return;
    operation.stopped = true;
    setStopping(true);
    void backend.redisCancel({ connId, operationId: operation.id }).catch((error) => {
      if (alive.current) fail(error);
    });
  }

  function updateDraft(next: Draft | null) {
    setDraft(next);
    onDirty(id, next ? 1 : 0);
  }

  function guardDraft(action: () => void) {
    if (liveOperation.current || latestPreview.current || discardAction) return;
    if (draft) setDiscardAction(() => () => { updateDraft(null); setNeedsReadback(false); action(); });
    else action();
  }

  function scan(restart: boolean, searchHex = false) {
    initial.current = true;
    const exec = () => {
      if (restart) {
        let pattern: Uint8Array;
        try { pattern = readRedisBytes(search, searchHex ? 'hex' : 'text'); }
        catch (error) { fail(error); return; }
        setPage(emptyPage);
        setSelected(null);
        setDetail(null);
        setStringBytes(null);
        queryRef.current = { pattern, match: mode, type: keyType || undefined, count: REDIS_PAGE_ITEMS };
      }
      run(async (target, operation) => {
        const result = await backend.redisScan({ ...target, ...queryRef.current, cursor: restart ? null : page.cursor });
        if (!alive.current || operation.stopped) return;
        onVisited(connId, db);
        const keys = mergeRedisKeys(restart ? [] : page.keys, result.keys);
        const tooMuch = keys.length > SCAN_KEYS || valueBytes(keys) > SCAN_BYTES || memory.bytes() + valueBytes(result.keys) > memory.limit;
        setPage({ keys: tooMuch ? (restart ? [] : page.keys) : keys, cursor: tooMuch ? null : result.cursor,
          note: tooMuch ? '已达到加载预算。请缩小搜索范围后重新扫描。' : result.truncated ? '该批次达到读取预算，部分键已截断。' : '' });
      });
    };
    if (restart) guardDraft(exec);
    else if (page.cursor !== null && !busy) exec();
  }

  useEffect(() => {
    if (!active || deferred || initial.current) return;
    // React 的开发环境会先探测一次挂载，延迟到本轮提交后发起首个请求。
    const timer = setTimeout(() => { if (!initial.current) scan(true); }, 0);
    return () => clearTimeout(timer);
  }, [active, deferred]);

  async function readKey(target: RedisOperationRequest, operation: Operation, key: RedisKeyRef, cursor?: string | null) {
    const result = await backend.redisRead({ ...target, key: key.key, cursor });
    if (!alive.current || operation.stopped) return;
    if (memory.bytes() + valueBytes(result) > memory.limit) throw new Error('此窗口已达到 Redis 数据读取预算，请关闭其他结果后再试');
    setDetail(result);
    setSelected({ key: result.key, type: result.type, ttlMs: result.ttlMs });
    setPage((current) => ({ ...current, keys: result.type === 'none' ? current.keys.filter((item) => compareRedisBytes(item.key, key.key) !== 0)
      : current.keys.map((item) => item === key || compareRedisBytes(item.key, key.key) === 0 ? { key: item.key, type: result.type, ttlMs: result.ttlMs } : item) }));
    setStringBytes((previous) => {
      const chunk = result.entries[0];
      if (chunk?.type !== 'string' || result.length === null || result.length > REDIS_EDIT_BYTES || result.truncated) return null;
      if (chunk.offset === 0) return chunk.value;
      if (!cursor || !previous || previous.byteLength !== chunk.offset) return null;
      const joined = new Uint8Array(previous.length + chunk.value.length);
      joined.set(previous);
      joined.set(chunk.value, previous.length);
      return joined;
    });
    setNeedsReadback(false);
  }

  function select(key: RedisKeyRef) {
    if (selected && compareRedisBytes(key.key, selected.key) === 0 && detail) return;
    guardDraft(() => {
      setSelected(key);
      setDetail(null);
      setStringBytes(null);
      run((target, operation) => readKey(target, operation, key));
    });
  }

  function reread() {
    if (selected) run((target, operation) => readKey(target, operation, selected));
  }

  function nextDetail() {
    if (selected && detail?.cursor) run((target, operation) => readKey(target, operation, selected, detail.cursor));
  }

  function prepare() {
    if (!selected || !draft || readOnly || needsReadback || latestPreview.current) return;
    try {
      const edit = draft.form.edit(draft.values);
      run(async (target, operation) => {
        const prepared = await backend.redisPrepareMutation({ ...target, key: selected.key, edit }).catch((error: unknown) => {
          if (alive.current && !operation.stopped && edit.kind === 'set-string' &&
              (error as { code?: string } | null)?.code === 'REDIS_MUTATION_CHANGED') {
            setNeedsReadback(true);
          }
          throw error;
        });
        if (!alive.current || operation.stopped || !canPreview.current) { discard(prepared); return; }
        latestPreview.current = prepared;
        setPreview(prepared);
      });
    } catch (error) { fail(error); }
  }

  function commit(acknowledgeKeyRemoval: boolean, acknowledgeProduction: boolean) {
    const plan = latestPreview.current;
    if (!plan || !selected || readOnly) return;
    run(async (target, operation) => {
      const result = await backend.redisConfirmMutation({ ...target, planId: plan.planId, acknowledgeKeyRemoval, acknowledgeProduction });
      if (!alive.current || operation.stopped) return;
      if (result.status !== 'applied') {
        setNeedsReadback(true);
        throw new Error(result.status === 'unknown' ? `结果未知，请先回读。${result.message}` : `值已发生变化，请先回读。${result.message}`);
      }
      updateDraft(null);
      const text = `已提交 ${plan.preview.command}${typeof result.reply === 'string' && plan.preview.type === 'stream' ? ` · ${result.reply}` : ''}`;
      setNotice(text);
      try {
        if (result.refreshError) throw new Error(result.refreshError);
        await readKey(target, operation, selected);
      } catch (error) { fail(new Error(`已提交，刷新失败。${error instanceof Error ? error.message : String(error)}`)); }
    }, false);
    latestPreview.current = null;
    setPreview(null);
  }

  function runCommand(resume = false) {
    try {
      const parsed = resume ? null : parseRedisCommand(command);
      const args: RedisArg[] = parsed ? [parsed.command, ...parsed.args] : [...(reply?.args ?? [])];
      if (resume) {
        if (!reply?.result.cursor) return;
        args[args[0] === 'SCAN' ? 1 : 2] = reply.result.cursor;
      }
      run(async (target, operation) => {
        const result = await backend.redisRunCommand({ ...target, args });
        if (!alive.current || operation.stopped) return;
        const bytes = valueBytes(result) + valueBytes(args);
        if (memory.bytes() + bytes > memory.limit) throw new Error('此窗口已达到 Redis 数据读取预算，请关闭其他结果后再试');
        setReply({ args, result, bytes });
      });
    } catch (error) { fail(error); }
  }

  return { page, search, setSearch, mode, setMode, keyType, setKeyType, selected, detail,
    fullString: detail?.type === 'string' && stringBytes?.byteLength === detail.length ? stringBytes : undefined,
    draft, setDraft: updateDraft, preview, closePreview, command, setCommand, reply, runCommand,
    busy, stopping, canStop: busy && liveOperation.current?.stoppable === true, fault, notice, needsReadback,
    select, scan, reread, nextDetail, prepare, commit, cancel, guardDraft,
    discardAction, finishDiscard: (confirmed: boolean) => { setDiscardAction(null); if (confirmed) discardAction?.(); },
  };
}
