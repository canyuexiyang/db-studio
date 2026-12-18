import { useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { REDIS_VALUE_TYPES, type RedisCommandValue, type RedisKeyRef, type RedisMutationValue } from '@dbstudio/core-driver-redis/protocol';
import type { RedisPrepareMutationResult } from '@dbstudio/shared-ipc';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { isImeComposing } from '../ui/imeGuard';
import { useEscapeClose } from '../ui/useEscapeClose';
import { fieldsFrom, redisDetailForms, redisEntryForm, redisEntryId, redisEntryLabel,
  RedisBytes, RedisEntryValue, RedisValueEditor, type RedisForm } from './RedisValueEditor';
import { compareRedisBytes, readRedisBytes, redisByteLabel, redisContainsBytes } from './redisWorkspace';
import { useRedisBrowser } from './useRedisBrowser';

export interface RedisPaneHandle {
  save: () => void;
  cancel: () => void;
  refresh: () => void;
  runCommand: () => void;
  focusSearch: () => void;
}

type RedisPaneProps = Parameters<typeof useRedisBrowser>[0] & {
  paneRef?: Ref<RedisPaneHandle>;
  onOpenDb: (db: number) => void;
  catalogNotice: string;
  onEditCount: () => void;
  connectionName: string;
  environment: string;
};

const ROW_HEIGHT = 32;
const ROW_BUFFER = 6;
const ttl = (ms: number | string) => ms === -2 ? '已不存在' : ms === -1 ? '永久' : `${ms} ms`;

function RedisKeyList({ id, keys, selected, onSelect, busy }: {
  id: string; keys: RedisKeyRef[]; selected: RedisKeyRef | null; onSelect: (key: RedisKeyRef) => void; busy: boolean;
}) {
  const [filter, setFilter] = useState('');
  const [sort, setSort] = useState<'key' | 'type' | 'ttlMs' | null>(null);
  const [descending, setDescending] = useState(false);
  const [position, setPosition] = useState(0);
  const [height, setHeight] = useState(360);
  const viewport = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => {
    const needle = readRedisBytes(filter, 'text');
    const matching = filter ? keys.filter((item) => redisContainsBytes(item.key, needle)) : keys;
    if (!sort) return matching;
    const sign = descending ? -1 : 1;
    return [...matching].sort((a, b) => sign * (sort === 'type' ? a.type.localeCompare(b.type) : sort === 'ttlMs'
      ? a.ttlMs === b.ttlMs ? 0 : BigInt(a.ttlMs) < BigInt(b.ttlMs) ? -1 : 1 : compareRedisBytes(a.key, b.key)));
  }, [keys, filter, sort, descending]);
  const selectedIndex = useMemo(() => selected ? rows.findIndex((item) => compareRedisBytes(item.key, selected.key) === 0) : -1, [rows, selected]);
  const first = Math.max(0, Math.min(rows.length - 1, Math.floor(position / ROW_HEIGHT) - ROW_BUFFER));
  const stop = Math.min(rows.length, Math.ceil((position + height) / ROW_HEIGHT) + ROW_BUFFER);
  const rowId = (index: number) => `redis-key-${id}-${index}`;
  const sortHeader = (column: typeof sort, label: string) => <button type="button" title="仅排序已加载的键" onClick={() => {
    setSort(column);
    setDescending(sort === column && !descending);
    if (viewport.current) viewport.current.scrollTop = 0;
  }}>{label}{sort === column ? (descending ? ' ↓' : ' ↑') : ''}</button>;

  return <section className="redis-keys" aria-label="Redis 键列表">
    <div className="redis-local-filter"><input value={filter} data-testid="input-redis-local-filter" aria-label="筛选已加载的键" placeholder="筛选已加载的键"
      onChange={(event) => { setFilter(event.target.value); if (viewport.current) viewport.current.scrollTop = 0; }} />
      {filter && <span>{rows.length} / {keys.length}</span>}</div>
    <div className="redis-key-head">
      {sortHeader('key', '键名')}{sortHeader('type', '类型')}{sortHeader('ttlMs', 'TTL')}
    </div>
    <div className="redis-key-scroll" role="listbox" aria-label="已加载的键" tabIndex={0} ref={(element) => {
      if (viewport.current === element) return;
      viewport.current = element;
      if (element) setHeight(element.clientHeight);
    }}
      aria-activedescendant={selectedIndex >= first && selectedIndex < stop ? rowId(selectedIndex) : undefined}
      onScroll={(event) => { setPosition(event.currentTarget.scrollTop); setHeight(event.currentTarget.clientHeight); }}
      onKeyDown={(event) => {
        if (busy || isImeComposing(event.nativeEvent) || event.metaKey || event.ctrlKey || event.altKey || !rows.length) return;
        const next = event.key === 'ArrowDown' ? Math.min(selectedIndex + 1, rows.length - 1)
          : event.key === 'ArrowUp' ? Math.max(0, selectedIndex - 1)
            : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : -1;
        if (next < 0) return;
        event.preventDefault();
        if (viewport.current) {
          const top = next * ROW_HEIGHT;
          if (top < position) viewport.current.scrollTop = top;
          else if (top + ROW_HEIGHT > position + height) viewport.current.scrollTop = top + ROW_HEIGHT - height;
        }
        onSelect(rows[next]);
      }}>
      <div className="redis-key-track" style={{ height: rows.length * ROW_HEIGHT }}>
        {rows.slice(first, stop).map((item, offset) => {
          const label = redisByteLabel(item.key.subarray(0, 256)) + (item.key.length > 256 ? '…' : '');
          const index = first + offset;
          return <div key={index} id={rowId(index)} role="option" aria-selected={index === selectedIndex}
            className="redis-key-row" data-testid="redis-key-row" data-redis-key={label} style={{ top: index * ROW_HEIGHT }}
            onClick={() => { viewport.current?.focus(); if (!busy) onSelect(item); }}>
            <span title={label}>{label}</span><span>{item.type}</span><span>{ttl(item.ttlMs)}</span>
          </div>;
        })}
      </div>
      {!rows.length && <p className="native-data-muted">当前没有已加载的键</p>}
    </div>
  </section>;
}

function RedisPreview({ plan, onClose, onCommit }: {
  plan: RedisPrepareMutationResult; onClose: () => void; onCommit: (remove: boolean, production: boolean) => void;
}) {
  const [remove, setRemove] = useState(false);
  const [production, setProduction] = useState(false);
  const { preview, environment } = plan;
  useEscapeClose(onClose, true, '[data-testid="dialog-redis-preview"]');
  const show = (value: RedisMutationValue) => Array.isArray(value)
    ? value.map(({ field, value }, index) => <div key={index}><RedisBytes value={field} complete /> <RedisBytes value={value} complete /></div>)
    : value instanceof Uint8Array ? <RedisBytes value={value} complete /> : value === null ? '不存在' : String(value);
  return createPortal(<div className="modal-mask" data-testid="dialog-redis-preview" onClick={onClose}>
    <div className="modal redis-preview" role="dialog" aria-modal="true" aria-label="Redis 命令预演" onClick={(event) => event.stopPropagation()}>
      <header>Redis 命令预演</header>
      <div className="body">
        <p data-testid="redis-preview-connection" title={environment.name}>连接 {environment.name}</p>
        <p>{environment.group || '未分组'} · {environment.production ? '生产环境' : '普通连接'} · DB {preview.db} · {preview.type}</p>
        <p>键 <RedisBytes value={preview.key} complete /></p>
        <p>原到期时刻 {preview.expiresAtMs === -1 ? '永久' : `${preview.expiresAtMs} ms（Unix 时间戳）`}</p>
        <strong>{preview.command}</strong>
        <ol>{preview.args.map((arg, index) => <li key={index}>
          {arg instanceof Uint8Array ? <RedisBytes value={arg} complete /> : <code>{JSON.stringify(arg)}</code>}
        </li>)}</ol>
        <dl><dt>当前值</dt><dd>{show(preview.before)}</dd><dt>提交值</dt><dd>{show(preview.after)}</dd></dl>
        <p>本次确认执行一项命令。执行结果不会自动回滚。</p>
        {preview.removesKey && <label className="redis-check"><input type="checkbox" checked={remove} onChange={(event) => setRemove(event.target.checked)} />我确认移除最后一个成员后，此键会消失</label>}
        {environment.production && <label className="redis-check"><input type="checkbox" checked={production} onChange={(event) => setProduction(event.target.checked)} />我确认修改生产环境的此键</label>}
      </div>
      <footer><button autoFocus onClick={onClose}>取消</button><button className="primary" data-testid="btn-redis-confirm"
        disabled={preview.removesKey && !remove || environment.production && !production} onClick={() => onCommit(remove, production)}>确认执行</button></footer>
    </div>
  </div>, document.body);
}

function RedisReply({ value }: { value: RedisCommandValue }) {
  if (value === null) return <code>(nil)</code>;
  if (value instanceof Uint8Array) return <RedisBytes value={value} complete />;
  if (Array.isArray(value)) return <ol>{value.map((item, index) => <li key={index}><RedisReply value={item} /></li>)}</ol>;
  return <code>{String(value)}</code>;
}


export function RedisPane({ paneRef, onOpenDb, catalogNotice, onEditCount, connectionName, environment, ...props }: RedisPaneProps) {
  const browser = useRedisBrowser(props);
  const { active, db, id, readOnly, targetValid } = props;
  const [dbInput, setDbInput] = useState(String(db));
  const [searchHex, setSearchHex] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const numericDb = Number(dbInput);
  const validDb = /^[0-9]+$/.test(dbInput) && Number.isSafeInteger(numericDb);
  const unavailable = browser.busy || !targetValid;
  const search = () => browser.scan(true, searchHex);
  const edit = (form: RedisForm) => browser.guardDraft(() => browser.setDraft({ form, values: fieldsFrom(form) }));
  const detailForms = browser.detail ? redisDetailForms(browser.detail) : [];
  const unknown = browser.detail?.type === 'other';
  const missing = browser.detail?.type === 'none';

  useImperativeHandle(paneRef, () => ({ save: () => {
    if (readOnly || !browser.draft || browser.needsReadback) props.onToast(readOnly ? '该连接为只读' : browser.needsReadback ? '请回读当前值后再预演' : '此标签没有待提交的 Redis 草稿');
    else browser.prepare();
  }, cancel: browser.cancel, refresh: search,
    runCommand: () => { if (commandsOpen) browser.runCommand(); }, focusSearch: () => searchRef.current?.focus() }));

  return <div className={`ws-tab-pane${active ? '' : ' hidden'}`} data-tab-id={id}>
    <section className="native-data-pane redis-pane" data-testid="pane-redis" data-workspace-focus="grid" tabIndex={-1} aria-label={`Redis DB ${db}`}>
      <div className="native-data-title">
        <strong>键浏览器</strong>
        <span className="native-data-identity" title={`${connectionName} · ${environment}`}>{connectionName} · {environment} · DB {db}{readOnly ? ' · 只读' : ''}</span>
        <form className="redis-db" onSubmit={(event) => { event.preventDefault(); if (validDb) onOpenDb(numericDb); }}>
          <label htmlFor={`redis-db-${id}`}>DB</label><input id={`redis-db-${id}`} data-testid="input-redis-db" inputMode="numeric" value={dbInput}
            aria-invalid={dbInput !== '' && !validDb} onChange={(event) => setDbInput(event.target.value)} />
          <button type="submit" data-testid="btn-redis-open-db" disabled={!validDb || unavailable}>打开</button>
        </form>
      </div>
      {targetValid && props.available && catalogNotice && <div className="native-data-message native-data-actions"
        role="status" data-testid="status-redis-catalog">
        <span>{catalogNotice}</span>
        <button type="button" data-testid="btn-redis-edit-count" onClick={onEditCount}>设置逻辑库总数</button>
      </div>}
      <form className="redis-filters" onSubmit={(event) => { event.preventDefault(); search(); }}>
        <input ref={searchRef} data-testid="input-redis-search" aria-label="查找键" placeholder={searchHex ? '以十六进制字节查找' : '输入前缀或模式'}
          value={browser.search} onChange={(event) => browser.setSearch(event.target.value)} />
        <select aria-label="搜索规则" data-testid="select-redis-match" value={browser.mode} onChange={(event) => browser.setMode(event.target.value === 'glob' ? 'glob' : 'prefix')}>
          <option value="prefix">前缀</option><option value="glob">通配模式</option>
        </select>
        <select aria-label="键类型" data-testid="select-redis-type" value={browser.keyType} onChange={(event) => browser.setKeyType(event.target.value as typeof browser.keyType)}>
          <option value="">全部类型</option>{REDIS_VALUE_TYPES.map((type) => <option key={type}>{type}</option>)}
        </select>
        <label className="redis-check"><input type="checkbox" checked={searchHex} onChange={(event) => setSearchHex(event.target.checked)} />十六进制</label>
        <button type="submit" className="primary" data-testid="btn-redis-search" disabled={unavailable}>扫描</button>
        <button type="button" data-testid="btn-redis-next" onClick={() => browser.scan(false)} disabled={!browser.page.cursor || unavailable}>继续扫描</button>
        {browser.canStop && <button type="button" data-testid="btn-redis-cancel" onClick={browser.cancel} disabled={browser.stopping}>{browser.stopping ? '正在停止…' : '停止读取'}</button>}
      </form>
      <div className="native-data-summary" aria-live="polite">
        <span data-testid="status-redis-scan">已加载 {browser.page.keys.length} 个键 · 仅排序已加载的键 · 扫描期间键可能变化</span>
        {browser.busy ? <span>正在处理…</span> : browser.page.note && <span>{browser.page.note}</span>}
      </div>
      {!targetValid && <p className="native-data-message" role="alert">连接目标已变更。请从连接树打开新标签。</p>}
      {browser.fault && <p className="native-data-message" role="alert" data-testid="status-redis-error">{browser.fault}</p>}
      {browser.notice && <p className="native-data-message" role="status" data-testid="status-redis-result">{browser.notice}</p>}
      <div className="redis-browser">
        <RedisKeyList id={id} keys={browser.page.keys} selected={browser.selected} busy={unavailable} onSelect={browser.select} />
        <section className="native-data-detail" aria-label="键详情">
          {!browser.selected && <p className="native-data-muted">选择一个键查看详情</p>}
          {browser.selected && <header>
            <strong><RedisBytes value={browser.selected.key} complete /></strong>
            <span data-testid="status-redis-type">{browser.detail?.type ?? browser.selected.type}</span>
            <span data-testid="status-redis-ttl">{ttl(browser.detail?.ttlMs ?? browser.selected.ttlMs)}</span>
            {browser.detail?.length !== null && browser.detail?.length !== undefined && <span>{browser.detail.length} {browser.detail.type === 'string' ? '字节' : '项'}</span>}
            <button type="button" data-testid="btn-redis-readback" onClick={browser.reread} disabled={unavailable}>回读当前值</button>
          </header>}
          {unknown && <p className="native-data-muted">当前类型无值编辑器</p>}
          {missing && <p className="native-data-muted">键已不存在</p>}
          {browser.detail?.truncated && <p className="native-data-muted">达到读取预算，本页只展示局部值</p>}
          {browser.detail?.type === 'string' && !browser.fullString && <p className="native-data-muted">可查看当前分片。完整值 ≤ 1 MiB 且读完后才可编辑。</p>}
          {browser.detail?.type === 'zset' && <p className="native-data-muted">分值顺序由 Redis 返回</p>}
          {browser.needsReadback && <p className="native-data-muted">已保留草稿。回读当前值后才能重新预演。</p>}
          {!!browser.detail?.entries.length && <div className="redis-values">{browser.detail.entries.map((entry) => {
            const form = !readOnly && redisEntryForm(entry, browser.fullString);
            return <div className="redis-value-row" key={redisEntryId(entry)}>
              <span>{redisEntryLabel(entry)}</span><RedisEntryValue entry={entry} />
              {form && <button type="button" data-testid="btn-redis-edit" onClick={() => edit(form)} disabled={unavailable || browser.needsReadback}>{form.label}</button>}
            </div>;
          })}</div>}
          {(browser.detail?.cursor || !readOnly && detailForms.length > 0) && <div className="native-data-actions">
            {browser.detail?.cursor && <button type="button" data-testid="btn-redis-next-value" disabled={unavailable} onClick={browser.nextDetail}>下一批值</button>}
            {!readOnly && detailForms.map((form) => <button type="button" key={form.label} disabled={unavailable || browser.needsReadback}
              onClick={() => edit(form)}>{form.label}</button>)}
          </div>}
          {browser.draft && <RedisValueEditor form={browser.draft.form} values={browser.draft.values}
            onChange={(values) => browser.draft && browser.setDraft({ ...browser.draft, values })}
            onCancel={() => browser.setDraft(null)} onPreview={browser.prepare} disabled={unavailable || readOnly || browser.needsReadback} />}
        </section>
      </div>
      <details className="redis-command" onToggle={(event) => setCommandsOpen(event.currentTarget.open)}>
        <summary>只读命令</summary>
        <form className="redis-filters" onSubmit={(event) => { event.preventDefault(); browser.runCommand(); }}>
          <input value={browser.command} aria-label="Redis 命令" placeholder='PING 或 TYPE "键 名"' data-testid="input-redis-command"
            spellCheck={false} onPaste={(event) => {
              if (/[\r\n]/u.test(event.clipboardData.getData('text'))) { event.preventDefault(); props.onToast('一次只允许执行一条命令', 'warn'); }
            }} onChange={(event) => browser.setCommand(event.target.value)} />
          <button type="submit" data-testid="btn-redis-command" disabled={unavailable || !browser.command.trim()}>执行</button>
          {browser.reply?.result.cursor && browser.reply.result.cursor !== '0' && <button type="button" disabled={unavailable} onClick={() => browser.runCommand(true)}>继续取命令结果</button>}
        </form>
        <p className="native-data-muted">单条受限命令。含空格的参数用双引号，字节参数用 hex:。</p>
        {browser.reply && <div className="redis-reply" data-testid="status-redis-command">
          <RedisReply value={browser.reply.result.value} />{browser.reply.result.truncated && <p>已截断</p>}
        </div>}
      </details>
    </section>
    {active && browser.preview && <RedisPreview key={browser.preview.planId} plan={browser.preview} onClose={browser.closePreview} onCommit={browser.commit} />}
    {active && browser.discardAction && createPortal(<ConfirmDialog request={{ title: '放弃 Redis 修改', message: '此键有未提交草稿。继续操作会丢弃草稿。', confirmLabel: '放弃修改', danger: true }} onResolve={browser.finishDiscard} />, document.body)}
  </div>;
}
