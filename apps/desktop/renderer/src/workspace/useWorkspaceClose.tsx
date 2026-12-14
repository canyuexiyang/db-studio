import { useCallback, useEffect, useRef, useState } from 'react';
import { hasIpc } from '../backend';
import { SingleModalGate } from './singleModalGate';
import { TabDirtyCloseModal } from './TabDirtyCloseModal';
import { isTransferActive, type TransferTasks } from '../transfer/transferTasks';
import { planBatchClose, planWindowClose, type BatchClosePlan } from './tabContextMenuModel';
import type { WorkspaceTabsApi } from './useWorkspaceTabs';

/** 标签关闭和窗口关闭统一走同一套未保存清单。 */
export function useWorkspaceClose(ws: WorkspaceTabsApi, tasks: TransferTasks) {
  // DDL 回执可能晚于下一次编辑。关闭时必须用最新清单。
  const latestTabs = useRef(ws.tabs);
  latestTabs.current = ws.tabs;
  // 编辑后立即 ⌘W 可能早于面板的 fileDirty effect，优先读取编辑事务同步记录。
  const currentTabs = useCallback(() => latestTabs.current.map((tab) => {
    if (tab.kind !== 'query') return tab;
    const draft = ws.getQueryDraft(tab.id);
    return draft ? { ...tab, fileDirty: draft.dirty } : tab;
  }), [ws.getQueryDraft]);
  const closeGate = useRef(new SingleModalGate<string[] | null>());
  const [pendingClose, setPendingClose] = useState<{ plan: BatchClosePlan; wholeWindow: boolean } | null>(null);

  const confirmClose = useCallback((plan: BatchClosePlan, wholeWindow = false): Promise<string[] | null> => {
    if (closeGate.current.busy) return Promise.resolve(null);
    if (!plan.needsConfirm) return Promise.resolve(plan.closableIds);
    return new Promise((resolve) => {
      if (closeGate.current.tryAcquire(resolve)) setPendingClose({ plan, wholeWindow });
      else resolve(null);
    });
  }, []);

  const finishClose = useCallback((ids: string[] | null) => {
    setPendingClose(null);
    closeGate.current.release()?.(ids);
  }, []);

  const requestCloseTabs = useCallback((ids: string[]) => {
    void confirmClose(planBatchClose(currentTabs(), ids)).then((confirmed) => {
      for (const id of confirmed ?? []) ws.closeTab(id);
    });
  }, [confirmClose, currentTabs, ws]);

  const requestCloseTab = useCallback((id: string) => requestCloseTabs([id]), [requestCloseTabs]);

  /** 原生窗口关闭与应用退出复用同一份未保存改动清单。 */
  useEffect(() => {
    if (!hasIpc()) return;
    return window.dbStudio.on('app:beforeCloseAsk', (payload) => {
      const { requestId } = payload as { requestId: number };
      void window.dbStudio.replyBeforeClose('pending', requestId).then(async (reply) => {
        if (!reply.ok) return;
        const tabs = currentTabs();
        const plan = planWindowClose(tabs, tasks.activeCount());
        const ids = await confirmClose(plan, true);
        await window.dbStudio.replyBeforeClose(ids !== null, requestId);
      }).catch(() => undefined);
    });
  }, [currentTabs, confirmClose, tasks]);

  const workspaceCloseDialog = pendingClose ? (
    <TabDirtyCloseModal
      plan={pendingClose.plan}
      wholeWindow={pendingClose.wholeWindow}
      activeTasks={pendingClose.wholeWindow ? tasks.read().filter(t => isTransferActive(t.status)).map(t => t.title) : []}
      onCancel={() => finishClose(null)}
      onConfirm={finishClose}
    />
  ) : null;

  return { requestCloseTab, requestCloseTabs, workspaceCloseDialog };
}
