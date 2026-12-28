import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isImeComposing } from '../ui/imeGuard';
import { matchesToRows, type RowSearchIndex } from './jsonTreeModel';
import { cancelSearch, runSearch, SEARCH_INITIAL_STATE } from './textSearch';

const SYNC_SEARCH_LIMIT = 1_000_000;
const SEARCH_CHUNK_CHARS = 200_000;

/** 编辑器按文本偏移跳转，树按当前可见的节点去重。重建索引也要开始新一轮查找。 */
export function useDetailSearch(source: string | RowSearchIndex) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [hits, setHits] = useState(SEARCH_INITIAL_STATE);
  const interrupt = useRef<(() => void) | null>(null);
  const tree = typeof source !== 'string';
  const text = tree ? source.text : source;

  useLayoutEffect(() => {
    // 新结果首次显示时就从第一项开始，不能沿用旧查找的第 n 项。
    setCursor(0);
    if (!open || !query) {
      setHits(SEARCH_INITIAL_STATE);
      return;
    }
    const budget = text.length <= SYNC_SEARCH_LIMIT ? Infinity : SEARCH_CHUNK_CHARS;
    let timer: number | undefined;
    let state = SEARCH_INITIAL_STATE;
    function tick() {
      if (state.cancelled || state.done) return;
      state = runSearch(text, { text: query, caseSensitive }, state, budget);
      setHits(state);
      if (!state.done) timer = window.setTimeout(tick, 0);
    }
    // 停止和卸载都要作废闭包中的搜索状态，防止已出队的回调继续发布命中。
    interrupt.current = () => {
      state = cancelSearch(state);
      window.clearTimeout(timer);
    };
    tick();
    return () => {
      interrupt.current?.();
      interrupt.current = null;
    };
  }, [open, source, query, caseSensitive]);

  function stop() {
    interrupt.current?.();
    setHits(cancelSearch(hits));
  }

  const matches = useMemo(() => tree ? matchesToRows(source, hits.matches) : hits.matches, [source, hits.matches]);
  return { open, setOpen, query, setQuery, caseSensitive, setCaseSensitive, hits, cursor, setCursor,
    stop, matches, tree, length: text.length };
}

export function DetailSearchBar({ search, onNavigate }: {
  search: ReturnType<typeof useDetailSearch>;
  onNavigate: (position: number, length: number) => void;
}) {
  if (!search.open) return null;
  const { tree, query, matches, cursor, hits, length } = search;
  const id = tree ? 'json-tree-find' : 'cv-editor-find';
  const count = matches.length;
  const stopped = hits.done || hits.cancelled || !query;
  const noHit = tree ? '没有命中' : '没有命中，无法跳转';
  function gotoHit(delta: number) {
    if (!count) return;
    const next = (cursor + delta + count) % count;
    search.setCursor(next);
    onNavigate(matches[next], query.length);
  }

  function statusText() {
    if (!query) return '输入要查找的内容';
    if (hits.cancelled) return tree ? `已取消（找到 ${count} 个节点）` : `已取消（保留找到的 ${count} 处）`;
    if (!hits.done) {
      const pct = Math.min(100, Math.floor(hits.scanned / Math.max(1, length) * 100));
      return tree ? `搜索中… ${pct}%（已命中 ${count} 个节点）` : `搜索中… 已扫描 ${pct}%（${count} 处）`;
    }
    if (!count) return '无匹配';
    if (tree) return `${cursor + 1}/${count} 个节点`;
    return hits.truncated ? `${cursor + 1}/${count}+ 处（命中过多，已截断）` : `第 ${cursor + 1}/${count} 处`;
  }

  return (
    <div className="cv-find" data-testid={id}>
      <input
        value={query}
        onChange={(e) => search.setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || isImeComposing(e)) return;
          e.preventDefault();
          gotoHit(e.shiftKey ? -1 : 1);
        }}
        placeholder={tree ? '查找键或值（Esc 取消）' : '查找内容（Esc 取消）'}
        data-testid={id + '-input'}
      />
      <label className="cv-find-cs">
        <input type="checkbox" checked={search.caseSensitive} onChange={(e) => search.setCaseSensitive(e.target.checked)} data-testid={id + '-case'} />
        区分大小写
      </label>
      <button type="button" disabled={!count} onClick={() => gotoHit(-1)} data-testid={id + '-prev'}
        title={count ? (tree ? '上一个节点' : '上一处') : noHit}>上一个</button>
      <button type="button" disabled={!count} onClick={() => gotoHit(1)} data-testid={id + '-next'}
        title={count ? (tree ? '下一个节点' : '下一处') : noHit}>下一个</button>
      <button type="button" disabled={stopped} onClick={search.stop} data-testid={id + '-stop'}
        title={stopped ? (tree ? '搜索已结束' : '搜索已结束，无需停止') : (tree ? '停止搜索（已找到的保留）' : '停止搜索（已找到的内容保留）')}>停止</button>
      <span className="cv-find-status" data-testid={id + '-status'}>{statusText()}</span>
    </div>
  );
}
