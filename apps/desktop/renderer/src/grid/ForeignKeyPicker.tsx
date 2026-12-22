/**
 * V9 外键候选值下拉（DataGrip「Navigation by foreign keys」的编辑半边）
 *
 * 编辑外键列时，在单元格下方浮出引用表的候选值：点选 = 填进编辑框。
 * 与「跳转到引用行」是同一份元数据的两个用法 —— 一个改视角，一个改值。
 *
 * 🔴 三条约束：
 *  1. **候选值必须带 limit**（宿主侧 buildReferencedValuesSql 已钳制），
 *     这里再显式传 limit，绝不为「下拉好看一点」去全表扫描；
 *  2. 拉取失败/引用表拿不到 → 显示原因并保留手输能力，**不静默失效**
 *     （V1-V7 那轮的核心教训：能看见但没反应，比没有更伤）；
 *  3. 浮层挂 fixed（与右键菜单同款），否则会被 .grid-viewport 的 overflow 裁掉。
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { IconLink, IconX } from '../ui/icons';
import type { GridForeignKey } from './DataGrid';
import { isImeComposing } from '../ui/imeGuard';

/** 单次候选值上限（服务端 LIMIT，超出提示继续输入过滤） */
const LOOKUP_LIMIT = 200;

type Candidate = { value: unknown; label: string };
type Candidates = { items: Candidate[]; truncated: boolean };

export interface ForeignKeyPickerProps {
  fk: GridForeignKey;
  /** 单元格视口坐标（浮层定位基准） */
  anchor: { x: number; y: number; width: number; element?: Element | null };
  lookup: (fk: GridForeignKey, keyword: string | null) => Promise<Candidates | null>;
  /** 选中一个候选值（value 已转成网格文本口径） */
  onPick: (value: string | null) => void;
  onClose: () => void;
}

function pickerPlacement(anchor: ForeignKeyPickerProps['anchor']): React.CSSProperties {
  // DOMRect 是视口坐标，fixed 的 inset 和宽高则受 body 缩放影响。
  const zoom = window.document?.body.currentCSSZoom || 1;
  const height = window.innerHeight / zoom;
  const width = window.innerWidth / zoom;
  const rect = anchor.element?.getBoundingClientRect();
  const left = Math.max(4, Math.min((rect?.left ?? anchor.x) / zoom, width - 280 - 4));
  const top = (rect?.bottom ?? anchor.y) / zoom + 2;
  const bottom = height - (rect?.top ?? anchor.y) / zoom + 2;
  // 选空间较大的一侧；即使缩窗后原单元格离开视口，浮层也要留在窗口内。
  const inset = Math.max(4, Math.min(top, bottom));
  return { left, ...(top <= bottom ? { top: inset } : { bottom: inset }), maxHeight: Math.floor(height - inset - 4) };
}

function revealCandidate(list: HTMLDivElement | null, index: number) {
  const item = list?.children[index];
  if (!list || !item) return;
  const outer = list.getBoundingClientRect();
  const inner = item.getBoundingClientRect();
  const zoom = list.currentCSSZoom || 1;
  // 只改列表自身，给缩放后的亚像素取整留出余量。scrollIntoView 还会滚动祖先。
  if (inner.top < outer.top) list.scrollTop -= Math.ceil((outer.top - inner.top) / zoom) + 1;
  else if (inner.bottom > outer.bottom) list.scrollTop += Math.ceil((inner.bottom - outer.bottom) / zoom) + 1;
}

export function ForeignKeyPicker({ fk, anchor, lookup, onPick, onClose }: ForeignKeyPickerProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const follow = useRef(true);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const [style, setStyle] = useState<React.CSSProperties | null>(null);
  const [keyword, setKeyword] = useState('');
  const [result, setResult] = useState<(Candidates & { seq: number; error?: string }) | null>(null);
  const loading = result === null;
  const { items = [], truncated, error } = result ?? {};
  /** 高亮项（键盘上下移动） */
  const [cursor, setCursor] = useState(0);
  /** 竞态守卫：只认最后一次请求的结果 */
  const reqSeq = useRef(0);

  useLayoutEffect(() => {
    const position = () => setStyle(pickerPlacement(anchor));
    position();
    window.addEventListener('resize', position);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(document.body);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [anchor]);

  useLayoutEffect(() => {
    if (follow.current) revealCandidate(listRef.current, cursor);
  }, [cursor, style]);

  // 宿主重渲染可能重建回调，只有实际外键或输入变化才重新查。
  const lookupRef = useRef(lookup);
  useLayoutEffect(() => { lookupRef.current = lookup; }, [lookup]);

  useLayoutEffect(() => {
    const seq = ++reqSeq.current;
    const kw = keyword.trim() || null;
    follow.current = true;
    if (listRef.current) listRef.current.scrollTop = 0;
    setResult(null);
    setCursor(0);
    const timer = window.setTimeout(async () => {
      if (seq !== reqSeq.current) return;
      try {
        const res = await lookupRef.current(fk, kw);
        if (seq !== reqSeq.current) return;
        setResult(res ? { ...res, seq } : { seq, items: [], truncated: false, error: '拿不到引用表的候选值（连接未就绪或无权限）' });
      } catch (e) {
        if (seq !== reqSeq.current) return;
        setResult({ seq, items: [], truncated: false, error: e instanceof Error ? e.message : String(e) });
      }
    }, kw ? 200 : 0);
    return () => {
      ++reqSeq.current;
      window.clearTimeout(timer);
    };
  }, [keyword, fk.column, fk.referencedDatabase, fk.referencedTable, fk.referencedColumn, fk.displayColumn]);

  // 点外关闭（放行浮层内部）
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && rootRef.current?.contains(e.target)) return;
      onClose();
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  function pick(item: Candidate) {
    if (result?.seq !== reqSeq.current) return;
    // 网格的值口径是文本（R10：BIGINT 也以字符串到达），这里保持一致
    onPick(item.value === null || item.value === undefined ? null : String(item.value));
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (isImeComposing(e)) return;
    if (e.key !== 'Escape' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Enter') return;
    // 等待、失败或没有候选时也不能把 Enter 交给底层编辑器提交。
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') return onClose();
    if (result?.seq !== reqSeq.current || !items.length) return;
    if (e.key === 'Enter') {
      if (items[cursor]) pick(items[cursor]);
      return;
    }
    follow.current = true;
    const next = Math.max(0, Math.min(items.length - 1, cursor + (e.key === 'ArrowDown' ? 1 : -1)));
    if (next === cursor) revealCandidate(listRef.current, next);
    else setCursor(next);
  }

  return (
    <div className="gd-fk-picker" ref={rootRef} style={style ?? pickerPlacement(anchor)} data-testid="fk-picker" onKeyDown={onKeyDown}>
      <div className="gd-fk-head">
        <IconLink size={11} />
        <span className="gd-fk-title" title={`${fk.referencedTable}.${fk.referencedColumn}`}>
          {fk.referencedTable}.{fk.referencedColumn}
        </span>
        <span className="gd-tool-spacer" />
        <button type="button" className="gd-tool-btn" title="关闭（Esc）" onClick={onClose}>
          <IconX size={11} />
        </button>
      </div>

      <input
        className="gd-fk-filter"
        type="text"
        autoFocus
        data-testid="fk-filter"
        placeholder="输入过滤（服务端 LIKE，最多 200 条）"
        value={keyword}
        onChange={(e) => {
          if (e.target.value === keyword) return;
          // 在防抖计时前就作废旧响应和旧按钮的点击事件。
          ++reqSeq.current;
          setKeyword(e.target.value);
        }}
      />

      <div className="gd-fk-list" data-testid="fk-list" ref={listRef}
        onWheel={() => { follow.current = false; }}
        onPointerDown={() => { follow.current = false; }}>
        {error ? <div className="gd-fk-error">{error}</div> : null}
        {loading ? <div className="gd-fk-empty">加载中…</div> : null}
        {!loading && items.length === 0 && !error ? (
          <div className="gd-fk-empty">没有候选值（可继续手输）</div>
        ) : null}
        {!loading &&
          items.map((it, i) => (
            <button
              type="button"
              key={`${String(it.value)}-${i}`}
              className={`gd-fk-item${i === cursor ? ' gd-on' : ''}`}
              data-testid="fk-item"
              onMouseEnter={() => { if (!follow.current && result?.seq === reqSeq.current) setCursor(i); }}
              onMouseMove={e => {
                // 键盘滚动会让静止鼠标下方的元素更换。真正移动后才交还指针。
                if (result?.seq !== reqSeq.current || (pointer.current?.x === e.clientX && pointer.current.y === e.clientY)) return;
                pointer.current = { x: e.clientX, y: e.clientY };
                follow.current = false;
                if (cursor !== i) setCursor(i);
              }}
              onClick={() => pick(it)}
            >
              <span className="gd-fk-value">{it.value === null || it.value === undefined ? 'NULL' : String(it.value)}</span>
              {it.label && it.label !== String(it.value) ? <span className="gd-fk-label">{it.label}</span> : null}
            </button>
          ))}
      </div>

      {truncated ? (
        <div className="gd-fk-foot">仅显示前 {LOOKUP_LIMIT} 条，请输入关键字继续过滤</div>
      ) : (
        <div className="gd-fk-foot gd-fk-foot-dim">↑↓ 选择 · Enter 填入 · Esc 关闭</div>
      )}
    </div>
  );
}
