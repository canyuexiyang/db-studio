/**
 * T27：批量关闭遇到脏标签时的**一次性**确认弹窗。
 *
 * 需求点名要消灭的行为：批量关闭 N 个脏表 → 连弹 N 个 window.confirm。
 * 这里一次列出 `plan.dirty` 的全部对象，用户三选一：
 *  - 取消：整批不关（真取消，一个都不关）
 *  - 取消勾选某几行：那几个标签保留（"逐一处理"）
 *  - 确认：勾选中的脏标签 + 全部无改动标签一起关
 *
 * 只做「列清单 + 取舍」，不提供「保存」按钮 —— 保存要走网格的预演链路
 * （App 的 onRequestSave），那是另一个入口，不该在这里另起一套。
 */

import { useEffect, useState } from 'react';
import { IconAlert } from '../ui/icons';
import { useEscapeClose } from '../ui/useEscapeClose';
import type { BatchClosePlan } from './tabContextMenuModel';

export interface TabDirtyCloseModalProps {
  plan: BatchClosePlan;
  onCancel: () => void;
  /** 用户确认后要真正关闭的 id（已剔除"保留"的脏标签） */
  onConfirm: (ids: string[]) => void;
  wholeWindow?: boolean;
  activeTasks?: string[];
}

export function TabDirtyCloseModal({ plan, onCancel, onConfirm, wholeWindow = false, activeTasks = [] }: TabDirtyCloseModalProps) {
  /** 用户选择**保留**的脏标签 id（默认空 = 全部丢弃并关闭） */
  const [kept, setKept] = useState<Set<string>>(() => new Set());

  // 换了一批清单（新的一次批量关闭）时重置勾选 —— 否则上一批的"保留"会漏进来
  useEffect(() => {
    setKept(new Set());
  }, [plan]);

  // 与 DangerConfirmModal 同口径：Esc 必须能退出（挂 window，输入框内也不会漏）
  useEscapeClose(onCancel, true, '[data-testid="tab-dirty-close-modal"]');

  const discardIds = plan.dirty.filter((d) => !kept.has(d.id)).map((d) => d.id);
  const closeIds = [...plan.cleanIds, ...discardIds];
  const dirtyTotal = plan.dirty.reduce((n, d) => n + d.dirtyCount, 0);
  const hasQueryDraft = plan.dirty.some((item) => !item.name);

  return (
    <div className="modal-mask" data-testid="tab-dirty-close-modal" onClick={onCancel}>
      <div className="modal tab-dirty-modal" role="dialog" aria-modal="true" aria-labelledby="tab-dirty-title" onClick={(e) => e.stopPropagation()}>
        <header id="tab-dirty-title">
          <span className="ic">
            <IconAlert />
          </span>
          {plan.dirty.length ? `有 ${plan.dirty.length} 个标签存在未保存改动` : '有传输任务尚未结束'}
        </header>
        <div className="body">
          {activeTasks.length > 0 && (
            <div role="alert" data-testid="close-active-tasks">
              关闭将中断 {activeTasks.length} 个任务，已提交的写入不会撤销。请在任务中心核对进度。
              <ul>{activeTasks.map((name, i) => <li key={i}>{name}</li>)}</ul>
            </div>
          )}
          {plan.dirty.length > 0 && <p className="tab-dirty-summary">
            {!wholeWindow ? `共 ${dirtyTotal} 处未保存改动。取消勾选可保留对应标签。`
              : !hasQueryDraft || window.dbStudioInitialTab ? `关闭窗口会丢弃这 ${dirtyTotal} 处未保存改动。`
                : '关闭窗口会丢弃未提交的表格改动。SQL 草稿可随会话恢复，但不会写入文件，重要内容请先保存。'}
          </p>}
          <ul className="tab-dirty-list">
            {plan.dirty.map((d) => (
              <li
                key={d.id}
                className="tab-dirty-item"
                data-testid="tab-dirty-close-item"
                data-tab-id={d.id}
              >
                <label>
                  {wholeWindow ? null : <input
                    type="checkbox"
                    checked={!kept.has(d.id)}
                    onChange={(e) => {
                      const keep = !e.target.checked;
                      setKept((prev) => {
                        const next = new Set(prev);
                        if (keep) next.add(d.id);
                        else next.delete(d.id);
                        return next;
                      });
                    }}
                    data-testid="tab-dirty-close-keep"
                  />}
                  <span className="tab-dirty-name">{d.objectLabel}</span>
                  <span className="tab-dirty-meta">
                    {d.name ? `${d.dirtyCount} 处未提交改动` : 'SQL 未保存'}
                    {d.connId ? ` · 连接 ${d.connId}` : ''}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </div>
        <footer>
          <button autoFocus onClick={onCancel} data-testid="tab-dirty-close-cancel">
            取消
          </button>
          <button
            className="primary"
            disabled={!wholeWindow && closeIds.length === 0}
            onClick={() => onConfirm(closeIds)}
            title={
              wholeWindow ? '确认关闭当前窗口' : closeIds.length === 0
                ? '所有脏标签都已选择保留，没有可关闭的标签'
                : `丢弃勾选中的未保存改动并关闭 ${closeIds.length} 个标签`
            }
            data-testid="tab-dirty-close-confirm"
          >
            {wholeWindow ? '仍然关闭窗口' : `丢弃并关闭 ${closeIds.length} 个标签`}
          </button>
        </footer>
      </div>
    </div>
  );
}
