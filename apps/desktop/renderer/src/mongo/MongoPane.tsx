import { lazy, Suspense, useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { createPortal } from 'react-dom';
import { ColumnarReader } from '@dbstudio/core-ipc-codec';
import { MONGO_BSON_TYPES, type MongoPage, type MongoQueryOptions } from '@dbstudio/core-driver-mongodb/protocol';
import type { MongoPrepareMutationResult } from '@dbstudio/shared-ipc';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { useEscapeClose } from '../ui/useEscapeClose';
import { isImeComposing } from '../ui/imeGuard';
import {
  addMongoCondition, editableLeafIndex, MONGO_CONDITION_OPERATORS, MONGO_CONDITION_TYPES,
  type MongoConditionLogic, type MongoConditionOperator, type MongoConditionType,
} from './mongoWorkspace';
import { useMongoBrowser } from './useMongoBrowser';

export interface MongoPaneHandle {
  save(): void;
  cancel(): void;
  refresh(): void;
  query(): void;
  focusFilter(): void;
}

type MongoPaneProps = Parameters<typeof useMongoBrowser>[0] & {
  paneRef?: Ref<MongoPaneHandle>;
  connectionName: string;
  environment: string;
  roleLabel: string;
  blocked: boolean;
};

const JsonTreeView = lazy(() => import('../detail/JsonTreeView'));

const ROW_HEIGHT = 32;
const ROW_OVERSCAN = 6;

function MongoDocumentList({ id, page, selected, onSelect, busy }: {
  id: string; page: MongoPage; selected: string | null; onSelect: (token: string) => void; busy: boolean;
}) {
  const reader = useMemo(() => new ColumnarReader(page.payload), [page.payload]);
  const [firstVisible, setFirstVisible] = useState(0);
  const [endVisible, setEndVisible] = useState(16);
  const scroll = useRef<HTMLDivElement | null>(null);
  const updateWindow = useCallback((viewport: HTMLDivElement) => {
    const top = viewport.scrollTop;
    setFirstVisible(Math.max(0, Math.floor(top / ROW_HEIGHT) - ROW_OVERSCAN));
    setEndVisible(Math.ceil((top + viewport.clientHeight) / ROW_HEIGHT) + ROW_OVERSCAN);
  }, []);
  useLayoutEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    viewport.scrollTop = 0;
    updateWindow(viewport);
    const observer = new ResizeObserver(() => updateWindow(viewport));
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [page, updateWindow]);
  const selectedIndex = useMemo(() => selected ? page.rows.findIndex(({ token }) => selected === token) : -1, [page.rows, selected]);
  const first = Math.max(0, Math.min(page.rows.length - 1, firstVisible));
  const stop = Math.min(page.rows.length, endVisible);
  const rowId = (row: number) => `mongo-row-${id}-${row}`;
  const choose = (index: number) => {
    const token = page.rows[index]?.token;
    if (token && !busy) onSelect(token);
  };
  return <section className="mongo-list" aria-label="文档列表">
    <div className="mongo-document-scroll" role="listbox" aria-label="已加载的文档" tabIndex={0} ref={scroll}
      aria-activedescendant={selectedIndex >= first && selectedIndex < stop ? rowId(selectedIndex) : undefined}
      onScroll={(event) => updateWindow(event.currentTarget)}
      onKeyDown={(event) => {
        if (isImeComposing(event.nativeEvent) || event.metaKey || event.ctrlKey || event.altKey || !page.rows.length) return;
        const index = event.key === 'ArrowDown' ? Math.min(selectedIndex + 1, page.rows.length - 1)
          : event.key === 'ArrowUp' ? Math.max(selectedIndex - 1, 0) : -1;
        if (index < 0) return;
        event.preventDefault();
        choose(index);
        const visibleTop = index * ROW_HEIGHT;
        const viewport = event.currentTarget;
        if (visibleTop < viewport.scrollTop) viewport.scrollTop = visibleTop;
        else if (visibleTop + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight) {
          viewport.scrollTop = visibleTop + ROW_HEIGHT - viewport.clientHeight;
        }
      }}>
      <div className="mongo-document-table" style={{ '--mongo-columns': Math.max(1, reader.columnCount) } as React.CSSProperties}>
        <div className="mongo-document-head" aria-hidden="true">
          {page.payload.columns.map((column) => <span key={column.name} title={column.name}>{column.name}</span>)}
        </div>
        <div className="mongo-document-track" style={{ height: page.rows.length * ROW_HEIGHT }}>
          {page.rows.slice(first, stop).map(({ token }, offset) => {
            const row = first + offset;
            return <div key={row} id={rowId(row)} className="mongo-document-row" role="option" aria-selected={row === selectedIndex}
              aria-disabled={!token} style={{ top: row * ROW_HEIGHT }} data-testid="mongo-document-row" onClick={() => {
                scroll.current?.focus();
                choose(row);
              }}>
              {page.payload.columns.map((column, index) => {
                const missing = !!(page.missing[index]?.[row >> 3] & (1 << (row & 7)));
                const type = missing ? '缺失' : MONGO_BSON_TYPES[page.types[index]?.[row]];
                const value = missing ? '—' : reader.decodeCell(row, index);
                const display = type === 'bool' ? String(value === true || value === 1 || value === 'true') : value === '' ? '""' : String(value);
                return <span key={column.name} data-mongo-type={type} title={`${type} · ${display}`}>
                  <code>{display}</code><small>{type}</small>
                </span>;
              })}
            </div>;
          })}
        </div>
      </div>
      {!page.rows.length && <p className="native-data-muted">查询未返回文档</p>}
    </div>
  </section>;
}

function MongoQueryBuilder({ apply }: { apply: (path: string, operator: MongoConditionOperator, type: MongoConditionType,
  value: string, logic: MongoConditionLogic) => void }) {
  const [path, setPath] = useState('');
  const [operator, setOperator] = useState<MongoConditionOperator>('$eq');
  const [type, setType] = useState<MongoConditionType>('string');
  const [value, setValue] = useState('');
  const [logic, setLogic] = useState<MongoConditionLogic>('$and');
  return <div className="mongo-condition">
    <input aria-label="字段路径" placeholder="字段路径，如 delivery.city" value={path} onChange={(event) => setPath(event.target.value)} />
    <select aria-label="条件运算符" value={operator} onChange={(event) => setOperator(event.target.value as MongoConditionOperator)}>
      {Object.entries(MONGO_CONDITION_OPERATORS).map(([key, text]) => <option key={key} value={key}>{text}</option>)}
    </select>
    <select aria-label="BSON 类型" disabled={operator === '$exists'} value={operator === '$exists' ? 'bool' : type}
      onChange={(event) => setType(event.target.value as MongoConditionType)}>
      {MONGO_CONDITION_TYPES.map((name) => <option key={name}>{name}</option>)}
    </select>
    <textarea aria-label="条件值" rows={1} value={value} onChange={(event) => setValue(event.target.value)}
      placeholder={operator === '$exists' ? 'true 或 false' : ['$in', '$nin'].includes(operator) ? '列表值，每行一项'
        : type === 'date' ? 'ISO 8601 时间' : type === 'binData' ? '{"base64":"","subType":"00"}' : '条件值'} />
    <select aria-label="组合方式" value={logic} onChange={(event) => setLogic(event.target.value as MongoConditionLogic)}>
      <option value="$and">并且</option><option value="$or">或者</option>
    </select>
    <button type="button" disabled={!path.trim()} onClick={() => apply(path, operator, type, value, logic)}>加入筛选</button>
  </div>;
}

function MongoPreview({ plan, connectionName, sourceId, onDiscard, onCommit }: {
  plan: MongoPrepareMutationResult; connectionName: string; sourceId?: string; onDiscard: () => void; onCommit: (production: boolean) => void;
}) {
  const [production, setProduction] = useState(false);
  const { preview, environment } = plan;
  useEscapeClose(onDiscard, true, '[data-testid="mongo-mutation-preview"]');
  return createPortal(<div className="modal-mask" data-testid="mongo-mutation-preview" onClick={onDiscard}>
    <div className="modal mongo-preview-dialog" role="dialog" aria-modal="true" aria-label="MongoDB 写入预演" onClick={(event) => event.stopPropagation()}>
      <header>MongoDB 写入预演</header>
      <div className="body">
        <p>{connectionName} · {environment.group || '未分组'}{environment.production ? ' · 生产环境' : ''}</p>
        <p>库 <code>{preview.database}</code> · 集合 <code>{preview.collection}</code> · <code>{preview.operation}</code> · 1 份文档</p>
        {sourceId && <p className="mongo-preview-id" title={sourceId}>源文档 <code>_id</code> <code>{sourceId}</code></p>}
        <ol className="mongo-preview-changes" data-testid="mongo-preview-changes">
          {preview.changes.map(({ path, type, before, after }) => <li key={JSON.stringify(path)}>
            <strong><code>{path.join('.')}</code></strong><span>{type}</span>
            <dl><dt>当前值</dt><dd><pre>{before}</pre></dd><dt>新值</dt><dd><pre>{after}</pre></dd></dl>
          </li>)}
        </ol>
        {([['查看补丁', preview.update], ['查看选项', preview.options], ['查看过滤器', preview.filter]] as const).map(([label, value]) =>
          <details key={label}><summary>{label}</summary><pre tabIndex={0}>{value}</pre></details>)}
        {environment.production && <label><input type="checkbox" checked={production}
          onChange={(event) => setProduction(event.target.checked)} />我确认修改生产环境的此文档</label>}
      </div>
      <footer><button autoFocus type="button" onClick={onDiscard}>取消</button><button type="button" className="primary"
        disabled={environment.production && !production} data-testid="mongo-confirm" onClick={() => onCommit(production)}>确认执行</button></footer>
    </div>
  </div>, document.body);
}

export function MongoPane({ paneRef, connectionName, environment, roleLabel, blocked, ...props }: MongoPaneProps) {
  const browser = useMongoBrowser({ ...props, targetValid: props.targetValid && !blocked });
  const { active, id, target, readOnly } = props;
  const [filter, setFilter] = useState('');
  const [projection, setProjection] = useState('');
  const [sort, setSort] = useState('');
  const [pipeline, setPipeline] = useState('');
  const [paths, setPaths] = useState('');
  const [queryError, setQueryError] = useState('');
  const [raw, setRaw] = useState(false);
  const [editPointer, setEditPointer] = useState<string | null>(null);
  const [inspector, setInspector] = useState<'document' | 'indexes' | 'fields'>('document');
  const filterRef = useRef<HTMLTextAreaElement>(null);
  const queryBox = useRef<HTMLDetailsElement>(null);
  const leaves = useMemo(() => editableLeafIndex(browser.detail?.leaves ?? []), [browser.detail]);
  const selected = useRef(browser.selected);
  if (selected.current !== browser.selected) { selected.current = browser.selected; setEditPointer(null); }
  const canEdit = !readOnly && !!browser.detail?.editable && !browser.needsReadback;
  const editableLeaf = canEdit && editPointer ? leaves.get(editPointer) : undefined;
  const unavailable = browser.busy || !props.targetValid || blocked;

  function query() {
    setQueryError('');
    const options: MongoQueryOptions = { paths: paths.split(',').map((part) => part.trim()).filter(Boolean) };
    if (pipeline.trim()) options.pipeline = pipeline;
    else {
      if (filter.trim()) options.filter = filter;
      if (projection.trim()) options.projection = projection;
      if (sort.trim()) options.sort = sort;
    }
    browser.query(options);
  }

  useImperativeHandle(paneRef, () => ({
    save: browser.prepare, cancel: browser.cancel, refresh: browser.refresh, query,
    focusFilter() { if (queryBox.current) queryBox.current.open = true; filterRef.current?.focus(); },
  }));

  return <div className={`ws-tab-pane${active ? '' : ' hidden'}`} data-tab-id={id}>
    <section className="native-data-pane mongo-pane" data-testid="mongo-workspace" data-workspace-focus="grid" tabIndex={-1}
      aria-label={`MongoDB ${target.database} ${target.collection}`}>
      <div className="native-data-title">
        <strong>{target.kind === 'view' ? '视图' : '文档浏览器'}</strong>
        <span className="native-data-identity" title={`${connectionName} · ${environment} · ${target.database} · ${target.collection}`}>
          {connectionName} · {environment} · {target.database} · {target.collection}
        </span>
        <span className="mongo-role" data-testid="mongo-role">{roleLabel}</span>
      </div>
      <details className="mongo-query" ref={queryBox} open>
        <summary>查询条件</summary>
        <form onSubmit={(event) => { event.preventDefault(); query(); }}>
          <div className="mongo-query-fields">
            <label>筛选<textarea ref={filterRef} data-testid="mongo-filter" disabled={!!pipeline.trim()} rows={1} value={filter} placeholder="{}" onChange={(event) => setFilter(event.target.value)} /></label>
            <label>投影<textarea data-testid="mongo-projection" disabled={!!pipeline.trim()} rows={1} value={projection} placeholder={'{"_id":1}'} onChange={(event) => setProjection(event.target.value)} /></label>
            <label>排序<textarea data-testid="mongo-sort" disabled={!!pipeline.trim()} rows={1} value={sort} placeholder={'{"_id":1}'} onChange={(event) => setSort(event.target.value)} /></label>
            <label>聚合管道<textarea data-testid="mongo-pipeline" rows={1} value={pipeline} placeholder="[]" onChange={(event) => setPipeline(event.target.value)} /></label>
            <label>显示字段<input data-testid="mongo-paths" value={paths} placeholder="用逗号分隔路径" onChange={(event) => setPaths(event.target.value)} /></label>
          </div>
          <div className="native-data-actions mongo-query-actions">
            {!pipeline.trim() && <details><summary>构造筛选条件</summary><MongoQueryBuilder apply={(...args) => {
              try { setFilter(addMongoCondition(filter, ...args)); setQueryError(''); }
              catch (reason) { setQueryError(reason instanceof Error ? reason.message : String(reason)); }
            }} /></details>}
            <button className="primary" type="submit" data-testid="mongo-run" disabled={unavailable}>{pipeline.trim() ? '运行聚合' : '查询'}</button>
            <button type="button" data-testid="mongo-stop" onClick={browser.cancel} disabled={!browser.cancellable || browser.stopping}>
              {browser.stopping ? '正在停止…' : '停止读取'}
            </button>
          </div>
        </form>
      </details>
      <div className="native-data-summary" aria-live="polite">
        <span>{browser.busy ? '正在读取…' : browser.page ? `第 ${browser.pageIndex + 1} 页 · ${browser.page.rows.length} 份文档${browser.page.truncated ? ' · 已截断' : ''}` : blocked ? '当前节点不接受业务请求' : '等待查询'}</span>
        <button type="button" data-testid="mongo-previous-page" disabled={unavailable || !browser.canGoBack} onClick={() => browser.pageTurn(-1)}>上一页</button>
        <button type="button" data-testid="mongo-next-page" disabled={unavailable || !browser.canGoForward} onClick={() => browser.pageTurn(1)}>下一页</button>
      </div>
      {(queryError || browser.error || browser.notice) && <p className="native-data-message" role={queryError || browser.error ? 'alert' : 'status'}>
        {queryError || browser.error || browser.notice}
      </p>}
      <div className="mongo-browser">
        {browser.page ? <MongoDocumentList key={browser.pageIndex} id={id} page={browser.page} selected={browser.selected} busy={unavailable}
          onSelect={(token) => { setInspector('document'); browser.select(token); }} /> : <div />}
        <section className="native-data-detail mongo-detail" aria-label="MongoDB 详情">
          <header className="native-data-actions">
            <button type="button" aria-pressed={inspector === 'document'} onClick={() => setInspector('document')}>文档</button>
            <button type="button" data-testid="mongo-inferred-fields" aria-pressed={inspector === 'fields'} onClick={() => setInspector('fields')}>字段推断</button>
            <button type="button" data-testid="mongo-indexes" aria-pressed={inspector === 'indexes'} disabled={unavailable || target.kind === 'view'}
              onClick={() => { setInspector('indexes'); browser.loadIndexes(); }}>索引</button>
          </header>
          {inspector === 'fields' && <div className="mongo-detail-body">
            <p>推断，来自已加载的 {browser.page?.sampleSize ?? 0} 份文档</p>
            {browser.page?.fields.map((field) => <button key={field.path} type="button" className="mongo-field"
              title="加入显示字段，下次查询生效" onClick={() => setPaths((value) => [...new Set([...value.split(',').map((part) => part.trim()).filter(Boolean), field.path])].join(', '))}>
              <code>{field.path}</code><span>{field.count} · {field.types.join(' / ')}</span>
            </button>)}
          </div>}
          {inspector === 'indexes' && <div className="mongo-detail-body">
            {browser.indexes?.map((index) => <div className="mongo-index" key={index.name}><code>{index.name}</code>{index.unique && <span>唯一</span>}
              <span>{index.key.map(({ path, direction }) => `${path} ${direction}`).join('，')}</span></div>)}
            {browser.indexes?.length === 0 && <p>当前没有可见索引</p>}
          </div>}
          {inspector === 'document' && <>
            {browser.detail && <>
              <div className="native-data-actions">
                <button type="button" data-testid="mongo-tree" aria-pressed={!raw} onClick={() => setRaw(false)}>文档树</button>
                <button type="button" data-testid="mongo-canonical" aria-pressed={raw} onClick={() => setRaw(true)}>Canonical EJSON</button>
                {canEdit && <button type="button" data-testid="mongo-preview" disabled={!browser.draft.size || unavailable} onClick={browser.prepare}>预演修改</button>}
                {browser.draft.size > 0 && <button type="button" disabled={unavailable} onClick={browser.discardDraft}>放弃草稿</button>}
                {!browser.draft.size && !canEdit && <span>{readOnly ? '只读连接' : '当前结果只读'}</span>}
              </div>
              {editableLeaf && editPointer && <div className="native-data-edit mongo-leaf-edit">
                <label><code>{editableLeaf.path.join('.')}</code> · {editableLeaf.type}
                  <textarea rows={2} autoFocus data-testid="mongo-leaf-input" disabled={browser.busy}
                    value={browser.draft.get(editPointer) ?? editableLeaf.value}
                    onChange={(event) => browser.edit(editPointer, event.target.value, editableLeaf.value)} />
                </label>
                <button type="button" onClick={() => setEditPointer(null)}>收起</button>
              </div>}
              {raw ? <pre className="mongo-detail-body" data-testid="mongo-canonical-value">{browser.detail.canonical}</pre>
                : <Suspense fallback={<p className="native-data-muted">构建文档树…</p>}><JsonTreeView source={browser.detail.canonical} renderAction={(pointer) => {
                  const leaf = leaves.get(pointer);
                  return canEdit && leaf ? <button type="button" data-testid="mongo-edit-leaf" data-mongo-path={JSON.stringify(leaf.path)}
                    disabled={unavailable} title={`编辑 ${leaf.path.join('.')}（${leaf.type}）`}
                    onClick={() => setEditPointer(pointer)}>{browser.draft.has(pointer) ? '草稿' : '编辑'} · {leaf.type}</button> : null;
                }} /></Suspense>}
            </>}
            {!browser.detail && <p className="native-data-muted">选择文档查看详情</p>}
            {browser.needsReadback && <div className="mongo-detail-body" data-testid="mongo-readback">
              <p>请核对服务器中的文档，再决定是否提交剩余草稿。</p>
              <button type="button" data-testid="mongo-reread" disabled={unavailable || !browser.selected} onClick={browser.reread}>回读源文档</button>
              {browser.readback && <>
                <pre>{browser.readback.canonical}</pre>
                <button type="button" data-testid="mongo-accept-readback" disabled={unavailable} onClick={browser.acceptReadback}>采用回读值</button>
              </>}
            </div>}
          </>}
        </section>
      </div>
      {active && browser.preview && <MongoPreview connectionName={connectionName} sourceId={browser.sourceId} plan={browser.preview} onDiscard={browser.discardPreview} onCommit={browser.commit} />}
      {active && browser.discardAction && createPortal(<ConfirmDialog request={{ title: '放弃文档草稿',
        message: '此文档有待提交的修改。继续操作会放弃这些修改。', confirmLabel: '放弃草稿', danger: true }}
        onResolve={browser.confirmDraftDiscard} />, document.body)}
    </section>
  </div>;
}
