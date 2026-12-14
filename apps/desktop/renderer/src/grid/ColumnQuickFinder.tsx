import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { rankColumns } from './columnFinder';
import { IconSearch, IconX } from '../ui/icons';
import { isImeComposing } from '../ui/imeGuard';

type FinderColumn = {
  name: string;
  dataType: string;
  comment?: string | null;
  isPrimaryKey?: boolean;
  sourceTable?: string | null;
};

export interface ColumnQuickFinderProps {
  columns: readonly FinderColumn[];
  onPick: (index: number) => void;
  onClose: () => void;
  isHidden: (index: number) => boolean;
}

/** 命中高亮：不用 <mark> 的默认黄底（深色主题下刺眼），跟主题走 --accent */
const MARK_STYLE = { background: 'transparent', color: 'var(--accent)', fontWeight: 700 } as const;

/** 把命中下标渲染成高亮片段（未命中的整段保持原样，不逐字符拆 —— 省 DOM 节点） */
function Highlighted({ text, matches }: { text: string; matches: readonly number[] }): ReactNode {
  if (matches.length === 0) return <>{text}</>;
  const set = new Set(matches);
  const parts: ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    const hit = set.has(i);
    let j = i;
    while (j < text.length && set.has(j) === hit) j++;
    parts.push(
      hit ? (
        <mark key={i} style={MARK_STYLE}>
          {text.slice(i, j)}
        </mark>
      ) : (
        <span key={i}>{text.slice(i, j)}</span>
      ),
    );
    i = j;
  }
  return <>{parts}</>;
}

export function ColumnQuickFinder({ columns, onPick, onClose, isHidden }: ColumnQuickFinderProps) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const activeRef = useRef<HTMLLIElement>(null);

  // 输入变化就重新打分；rankColumns 是纯函数，列集合通常不变，缓存足够
  const hits = useMemo(() => rankColumns(columns, query, columns.length), [columns, query]);

  // 挂载即聚焦：浮层是 ⌘F12 唤起的，用户接下来的动作一定是打字
  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  // 结果集变短时把选中项拉回范围内（比如从 8 条筛到 2 条，光标不能停在 7）
  const activeIndex = hits.length === 0 ? -1 : Math.min(active, hits.length - 1);

  // 键盘移动选中项时把它滚进可视区（结果超过一屏时才有意义）
  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex]);

  function move(delta: number): void {
    const n = hits.length;
    if (n === 0) return;
    const from = activeIndex < 0 ? 0 : activeIndex;
    setActive((((from + delta) % n) + n) % n);
  }

  /**
   * 键盘全挂根节点：输入框内的按键冒泡到这里统一处理。
   * stopPropagation 是为了不让 ⌘K / ⌘W 之类的全局快捷键在浮层里被触发。
   */
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    e.stopPropagation();
    // T13：组合期放行（Enter 确认候选词不该直接采纳高亮项）
    if (isImeComposing(e)) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      (e.target === inputRef.current ? closeRef.current : inputRef.current)?.focus();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    } else if (e.target !== inputRef.current) {
      return;
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      move(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      move(-1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      const hit = hits[activeIndex];
      if (hit) onPick(hit.index);
    }
  }

  return createPortal(
    <div
      className="modal-mask"
      onMouseDown={(event) => {
        // 遮罩的默认聚焦会覆盖网格刚恢复的焦点。
        event.preventDefault();
        onClose();
      }}
      onKeyDown={onKeyDown}
    >
      {/* 面板上阻止冒泡：点面板自己不该触发遮罩的"点外面关闭" */}
      <div
        className="palette cqf"
        onMouseDown={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="定位列"
        aria-modal="true"
      >
        <input
          ref={inputRef}
          role="combobox"
          aria-label="列名"
          aria-autocomplete="list"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
          value={query}
          placeholder="输入列名定位"
          spellCheck={false}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0); // 换了关键词就回到第一条，别停在旧位置上
          }}
        />

        <ul id={listId} role="listbox" aria-label="匹配列">
          {hits.map((hit, i) => (
            <li
              key={hit.index}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === activeIndex}
              ref={i === activeIndex ? activeRef : undefined}
              className={i === activeIndex ? 'active' : undefined}
              onMouseMove={() => setActive(i)}
              onClick={() => onPick(hit.index)}
              title={hit.column.comment ?? undefined}
            >
              <span className="cqf-name">
                <Highlighted text={hit.column.name} matches={hit.matches} />
              </span>
              <span className="sub">{hit.column.sourceTable ?? hit.column.dataType}</span>
              {isHidden(hit.index) ? <span className="badge">已隐藏</span>
                : hit.column.isPrimaryKey ? <span className="badge">PK</span>
                : null}
            </li>
          ))}
        </ul>
        {hits.length === 0 ? <div className="cqf-empty" role="status">没有匹配的列</div> : null}

        <div className="palette-foot">
          <span className="hint">
            <IconSearch size={12} />
            ↑↓ 选择 · Enter 跳转
          </span>
          <span className="spacer" />
          <span aria-live="polite">{hits.length} / {columns.length} 列</span>
          <button ref={closeRef} type="button" className="gd-tool-btn" onClick={onClose} aria-label="关闭定位列" title="关闭（Esc）">
            <IconX size={13} />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
