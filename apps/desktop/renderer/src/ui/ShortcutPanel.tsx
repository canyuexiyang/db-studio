/**
 * 0.11.0 UX-01：快捷键一览面板（⇧⌘/ = ⌘?）。
 *
 * ## 为什么需要
 * 27 个键位散在三处：`action-catalog.ts`（事实源）、`main/menu.ts`（原生菜单）、
 * `prefs/preferences.ts`（偏好设置里的精简一览）。用户想查「撤销是哪个键」时
 * 没有任何一处列全，只能翻文档。
 *
 * ## 🔴 唯一事实源纪律
 * 面板内容**全部**从 `ACTIONS` 派生 —— 不许在这里另建一份清单。
 * 「同一个动作的键位被三处各写一遍」正是 action-catalog 当初要解决的问题
 * （见其头注的 R05 冲突表），面板要是自己再抄一遍，就成了第四处漂移。
 *
 * 唯一的手写补充是 `EXTRA_HINTS`：原生菜单 role（⌘Z/⌘C/⌘V）与页面 keydown 专有
 * 键（空格/Enter/Esc/⌘⇧[）—— 它们不属动作目录，与 `prefs/preferences.ts` 的
 * HINT_SEEDS 同源同口径。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
/**
 * 相对路径而不是 alias：目录源文件在 `apps/desktop/src/shared/`，渲染层 alias 表里
 * 没有它（与 `prefs/preferences.ts` 同口径，见该文件 import 处的说明）。
 */
import { ACTIONS, type ActionEntry, type ActionScope } from '../../../src/shared/action-catalog.js';
import { IconSearch, IconX } from './icons';
import { useEscapeClose } from './useEscapeClose';

/** 不属动作目录、但用户会问的键（原生 role 与页面 keydown 专有） */
const EXTRA_HINTS: readonly { keys: string; label: string; scope: ActionScope }[] = [
  { keys: '⌘Z / ⌘⇧Z', label: '撤销 / 重做编辑', scope: 'global' },
  { keys: '⌘C / ⌘V', label: '复制 / 粘贴单元格', scope: 'grid' },
  { keys: '⌘A', label: '全选（清空列选区与行勾选）', scope: 'grid' },
  { keys: '⌥↑ / ⌥↓', label: '递进选区：列 → 行 → 全表', scope: 'grid' },
  { keys: '⌘⌥↑', label: '把当前列加入/移出列选区', scope: 'grid' },
  { keys: '⌘⇧[ / ⌘⇧]', label: '上一个 / 下一个标签', scope: 'global' },
  { keys: '空格', label: '勾选当前行', scope: 'grid' },
  { keys: 'Enter', label: '编辑当前单元格', scope: 'grid' },
  { keys: 'Esc', label: '取消编辑 / 清空列选区 / 关闭面板', scope: 'global' },
];

const SCOPE_LABELS: Record<ActionScope, string> = {
  global: '全局',
  table: '表标签',
  grid: '数据网格',
  sql: 'SQL 编辑器',
  redis: 'Redis 键浏览器',
  mongo: 'MongoDB 文档浏览器',
  tree: '对象树',
  dialog: '对话框',
};

const SCOPE_ORDER: readonly ActionScope[] = ['global', 'table', 'grid', 'sql', 'redis', 'mongo', 'tree', 'dialog'];

interface Row {
  keys: string;
  label: string;
  when: string;
  scope: ActionScope;
  /** 主键位之外的别名（面板里跟在主键位后面，标「或」） */
  aliasKeys: string[];
}

function toRows(actions: readonly ActionEntry[]): Row[] {
  const rows: Row[] = [];
  for (const a of actions) {
    const keys = a.display ?? '—';
    rows.push({
      keys,
      label: a.label,
      when: a.availableWhen,
      scope: a.scope,
      aliasKeys: a.displayAliases ?? [],
    });
  }
  for (const h of EXTRA_HINTS) {
    rows.push({ keys: h.keys, label: h.label, when: '', scope: h.scope, aliasKeys: [] });
  }
  return rows;
}

const SHORTCUT_ROWS = toRows(ACTIONS);

export function shortcutGroups(query: string, currentScope?: ActionScope | null) {
  const q = query.trim().toLowerCase();
  const hit = q ? SHORTCUT_ROWS.filter((row) =>
    row.label.toLowerCase().includes(q) ||
    row.keys.toLowerCase().includes(q) ||
    row.aliasKeys.some((key) => key.toLowerCase().includes(q)) ||
    row.when.toLowerCase().includes(q)) : SHORTCUT_ROWS;
  return SCOPE_ORDER.map((scope) => ({
    scope,
    title: SCOPE_LABELS[scope],
    rows: hit.filter((row) => row.scope === scope && (!currentScope || scope === currentScope || scope === 'global')),
  })).filter((group) => group.rows.length > 0);
}

export interface ShortcutPanelProps {
  onClose: () => void;
  focusScope?: ActionScope | null;
}

export function ShortcutPanel({ onClose, focusScope }: ShortcutPanelProps) {
  const [query, setQuery] = useState('');
  const [currentOnly, setCurrentOnly] = useState(Boolean(focusScope));
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEscapeClose(onClose, true, '[data-testid="shortcut-panel"]');

  const grouped = useMemo(() => shortcutGroups(query, currentOnly ? focusScope : null), [query, currentOnly, focusScope]);

  const total = grouped.reduce((n, g) => n + g.rows.length, 0);

  return (
    <div className="modal-mask" data-testid="shortcut-panel" onClick={onClose}>
      <div className="modal shortcut-modal" onClick={(e) => e.stopPropagation()}>
        <header>
          <span>快捷键一览</span>
          <span className="spacer" />
          <span className="shortcut-count" data-testid="shortcut-count">
            {total} 项
          </span>
          <button className="icon-btn" onClick={onClose} aria-label="关闭" title="关闭（Esc）">
            <IconX size={12} />
          </button>
        </header>
        <div className="shortcut-search">
          <IconSearch size={12} />
          <input
            ref={inputRef}
            value={query}
            placeholder="搜索动作名、键位或可用条件…"
            onChange={(e) => setQuery(e.target.value)}
            data-testid="shortcut-search"
          />
        </div>
        <div className="body shortcut-body">
          {focusScope ? (
            <button type="button" aria-pressed={currentOnly} onClick={() => setCurrentOnly((value) => !value)}>
              {currentOnly ? '显示全部区域' : '只显示当前区域'}
            </button>
          ) : null}
          {grouped.length === 0 ? (
            <p className="shortcut-empty">没有匹配的快捷键</p>
          ) : (
            grouped.map((g) => (
              <section key={g.scope} className="shortcut-group">
                <h4>{g.title}</h4>
                {g.rows.map((r, i) => (
                  <div key={`${g.scope}-${i}`} className="shortcut-row">
                    <span className="shortcut-label">
                      {r.label}
                      {r.when ? <em className="shortcut-when">{r.when}</em> : null}
                    </span>
                    <span className="shortcut-keys">
                      <kbd>{r.keys}</kbd>
                      {r.aliasKeys.map((k) => (
                        <span key={k} className="shortcut-alias">
                          或 <kbd>{k}</kbd>
                        </span>
                      ))}
                    </span>
                  </div>
                ))}
              </section>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
