/**
 * T32：长文本单值编辑器 —— 换行编辑 + 弹窗内查找（可取消）+ 字符数 + 明确复制对象。
 *
 * 🔴 这个文件是 `React.lazy()` 的目标：**不进首屏 bundle**（AGENTS.md §四.9/10）。
 *    网格滚动路径上不需要它，用户右键「查看完整值」→ 点「编辑」才会拉这个 chunk。
 *
 * 🔴 这里**只能编辑这一个值**：明确拒绝把它长成整行 Form View（任务约束）。
 *    提交动作是把草稿交给宿主的脏格层（`onCommit`），改动范围永远是当前格。
 *
 * Esc 语义（任务原文「Esc 保持原草稿」）：编辑中按 Esc → 退出编辑器但**保留草稿**
 * （草稿状态在父组件里，本组件卸载不丢内容），不是「放弃修改」也不是「关闭弹窗」。
 */

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { measureText, formatTextMetrics } from './textMetrics';
import { DetailSearchBar, useDetailSearch } from './DetailSearch';
import { IconCopy, IconSearch, IconWrap, IconX } from '../ui/icons';

export interface TextValueEditorProps {
  /** 受控草稿文本 */
  value: string;
  onChange: (text: string) => void;
  /** 基准值（已落库 / 已标脏的值）—— 用来判定「草稿有改动」 */
  baseValue: string;
  /** 宿主是否接好了脏格提交（false → 提交按钮 disabled + 中文原因） */
  canCommit: boolean;
  commitDisabledReason?: string;
  /** 提交草稿（父组件负责写脏格） */
  onCommit: () => void;
  /** Esc：退出编辑，**保留草稿** */
  onExitEditing: () => void;
  /** 丢弃草稿回到基准值 */
  onDiscardDraft: () => void;
  /** 复制（带显式对象文案） */
  onCopy: (text: string, label: string) => void;
  /** 让宿主（CellValueModal）在 Esc 时优先调我们的处理 */
  escHookRef?: MutableRefObject<(() => void) | null>;
}

export default function TextValueEditor({
  value,
  onChange,
  baseValue,
  canCommit,
  commitDisabledReason,
  onCommit,
  onExitEditing,
  onDiscardDraft,
  onCopy,
  escHookRef,
}: TextValueEditorProps) {
  const areaRef = useRef<HTMLTextAreaElement | null>(null);

  const [wrap, setWrap] = useState(true);
  const search = useDetailSearch(value);
  const { open: findOpen, setOpen: setFindOpen } = search;

  const metrics = useMemo(() => measureText(value), [value]);
  const dirty = value !== baseValue;

  // 宿主 Esc 钩子：找开→关查找；否则→退出编辑保留草稿（装卸载都要摘干净，避免泄漏）
  useEffect(() => {
    if (!escHookRef) return;
    escHookRef.current = () => {
      if (findOpen) {
        setFindOpen(false);
        return;
      }
      onExitEditing();
    };
    return () => {
      if (escHookRef.current) escHookRef.current = null;
    };
  }, [escHookRef, findOpen, onExitEditing]);

  return (
    <div className="cv-editor">
      <div className="cv-editor-bar" data-testid="cv-editor-bar">
        <button
          type="button"
          className={findOpen ? 'dt-on' : ''}
          onClick={() => setFindOpen((v) => !v)}
          title="在编辑器内查找（Esc 可取消）"
          data-testid="cv-editor-find-toggle"
        >
          <IconSearch size={11} />
          查找
        </button>
        <button
          type="button"
          className={wrap ? 'dt-on' : ''}
          onClick={() => setWrap((v) => !v)}
          title="自动换行（关掉后按行横向滚动）"
          data-testid="cv-editor-wrap-toggle"
        >
          <IconWrap size={11} />
          换行
        </button>
        <span className="cv-editor-metrics" data-testid="cv-editor-metrics">
          {formatTextMetrics(metrics)}
        </span>
        <span className="dt-json-bar-spacer" />
        {dirty ? (
          <span className="cv-draft-badge" data-testid="cv-editor-dirty-badge">
            草稿未写入
          </span>
        ) : null}
        <button type="button" onClick={() => onCopy(value, '当前编辑框里的草稿')} data-testid="cv-editor-copy-draft">
          <IconCopy size={11} />
          复制草稿
        </button>
        <button
          type="button"
          onClick={onDiscardDraft}
          disabled={!dirty}
          title={dirty ? '丢弃草稿，回到基准值' : '草稿与基准值一致，无可丢弃'}
          data-testid="cv-editor-discard"
        >
          <IconX size={11} />
          丢弃草稿
        </button>
        <button
          type="button"
          className="primary"
          onClick={onCommit}
          disabled={!canCommit || !dirty}
          title={!canCommit ? (commitDisabledReason ?? '宿主未提供写脏格的接线') : !dirty ? '草稿与当前值一致，不需要写入' : '写入当前格的待提交值（不会立即入库，走保存预演）'}
          data-testid="cv-editor-commit"
        >
          存为待提交值
        </button>
      </div>

      <DetailSearchBar search={search} onNavigate={(start, length) => {
        areaRef.current?.focus();
        areaRef.current?.setSelectionRange(start, start + length);
      }} />

      <textarea
        ref={areaRef}
        className="cv-editor-area"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={wrap ? undefined : { whiteSpace: 'pre', overflowX: 'auto' }}
        spellCheck={false}
        wrap={wrap ? 'soft' : 'off'}
        data-testid="cv-editor-textarea"
      />

      <div className="cv-editor-foot">
        <span>Esc 退出编辑并保留草稿 · Ctrl/⌘+Enter 不自动提交（避免误写脏格）</span>
        <span className="dt-json-bar-spacer" />
        <button type="button" onClick={onExitEditing} data-testid="cv-editor-exit">
          退出编辑（保留草稿）
        </button>
      </div>
    </div>
  );
}
