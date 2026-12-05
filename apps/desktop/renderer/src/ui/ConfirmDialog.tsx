/**
 * 0.11.0 FX-03：通用「问一句」确认框 —— 替代 `window.confirm`。
 *
 * ## 为什么换掉 `window.confirm`
 *  1. 样式手册 §7.14 已判为迁移项：Chromium 原生窄框与本项目「Apple 原生精修」
 *     的对话框语言（`.modal-mask` + `.modal`）完全割裂；
 *  2. 原生弹窗会**阻塞渲染进程**，且在 Electron 的 `frame:false` 窗口下层级/焦点
 *     行为不可控；
 *  3. 自动化验证里 Playwright 默认**自动 dismiss** 原生对话框 —— 也就是说
 *     「确认删除」这条链路在门禁里从来没被真正走过（恒真断言）。
 *
 * ## 🔴 红线 16：单槽位安全
 * `useConfirm` 用**单个** pending 槽位。同一时刻若有两个请求，后来的会**顶掉**
 * 前一个 —— 前一个 promise 永不落定。所以：
 *
 *  - **只在「同一时刻不可能并发」的调用点使用**（用户点一下按钮触发一次）；
 *  - 凡有 `for (const t of ws.tabs)` 之类批量循环、或主进程等答复带超时的路径
 *    （如 `beforeCloseTab` / `app:beforeCloseAsk`），**不许**直接套用本 hook ——
 *    那需要 `SingleModalGate` 的占用语义或延长主进程超时，属独立改造。
 *
 * 被顶掉时 `confirm()` 返回 `false`（= 取消），语义对用户安全：宁可不执行，
 * 也不静默执行一个用户没看到的确认。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { IconAlert } from '../ui/icons';
import { isImeComposing } from '../ui/imeGuard';

export interface ConfirmRequest {
  /** 标题（一句说清要做什么） */
  title: string;
  /** 正文说明，可多行（按 \n 拆行渲染） */
  message: string;
  /** 确认按钮文案，默认「确定」 */
  confirmLabel?: string;
  /** 取消按钮文案，默认「取消」 */
  cancelLabel?: string;
  /** 确认按钮是否用危险样式（不可恢复的动作） */
  danger?: boolean;
}

export interface ConfirmDialogProps {
  request: ConfirmRequest;
  onResolve: (confirmed: boolean) => void;
}

export function ConfirmDialog({ request, onResolve }: ConfirmDialogProps) {
  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  // 与 DangerConfirmModal / TabDirtyCloseModal 同口径：Esc 必须能退出（挂 window，
  // 输入框内也不会漏）；Enter = 确认（焦点默认落在确认按钮上）。
  useEffect(() => {
    confirmBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        onResolve(false);
      } else if (e.key === 'Enter' && document.activeElement === confirmBtnRef.current) {
        // 只在焦点确实在确认按钮上时放行 —— 否则在别的按钮上按 Enter 会误确认
        e.preventDefault();
        onResolve(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onResolve]);

  return (
    <div className="modal-mask" data-testid="confirm-dialog" onClick={() => onResolve(false)}>
      <div className="modal confirm-modal" onClick={(e) => e.stopPropagation()}>
        <header className={request.danger ? 'danger' : ''}>
          {request.danger ? <span className="state-dot danger-dot" aria-label="不可恢复" /> : <IconAlert />}
          {request.title}
        </header>
        <div className="body">
          {request.message.split('\n').map((line, i) => (
            <p key={i} className="confirm-line">
              {line || ' '}
            </p>
          ))}
        </div>
        <footer>
          <button onClick={() => onResolve(false)} data-testid="confirm-cancel-btn">
            {request.cancelLabel ?? '取消'}
          </button>
          <button
            ref={confirmBtnRef}
            className={request.danger ? 'primary danger-primary' : 'primary'}
            onClick={() => onResolve(true)}
            data-testid="confirm-ok-btn"
          >
            {request.confirmLabel ?? '确定'}
          </button>
        </footer>
      </div>
    </div>
  );
}

export interface UseConfirmResult {
  /**
   * 问一句。返回 Promise<boolean>（true = 用户确认）。
   * 🔴 同一时刻只允许一个在飞；并发时后来的**顶掉**前一个，前一个 resolve(false)。
   */
  confirm: (request: ConfirmRequest) => Promise<boolean>;
  /** 挂在组件返回值里（pending 为空时渲染 null） */
  dialog: React.ReactElement | null;
}

/**
 * 通用确认 hook。**只用于不会并发的调用点** —— 见文件头红线 16 说明。
 */
export function useConfirm(): UseConfirmResult {
  const [pending, setPending] = useState<ConfirmRequest | null>(null);
  const resolveRef = useRef<((v: boolean) => void) | null>(null);

  const settle = useCallback((v: boolean) => {
    const r = resolveRef.current;
    resolveRef.current = null;
    setPending(null);
    r?.(v);
  }, []);

  const confirm = useCallback((request: ConfirmRequest): Promise<boolean> => {
    // 顶掉上一个（红线 16）：前一个按「取消」落定，绝不悬挂。
    resolveRef.current?.(false);
    return new Promise<boolean>((resolve) => {
      resolveRef.current = resolve;
      setPending(request);
    });
  }, []);

  const dialog = pending ? <ConfirmDialog request={pending} onResolve={settle} /> : null;
  return { confirm, dialog };
}
