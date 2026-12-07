import { useCallback, useEffect, useRef, useState } from 'react';
import { hasIpc } from '../backend';
import { SingleModalGate } from './singleModalGate';
import { TabDirtyCloseModal } from './TabDirtyCloseModal';
import { planBatchClose, type BatchClosePlan } from './tabContextMenuModel';
import type { WorkspaceTabsApi } from './useWorkspaceTabs';

/** 标签关闭和窗口关闭统一走同一套未保存清单。 */
export function useWorkspaceClose(ws: WorkspaceTabsApi) {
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
    void confirmClose(planBatchClose(ws.tabs, ids)).then((confirmed) => {
      for (const id of confirmed ?? []) ws.closeTab(id);
    });
  }, [confirmClose, ws]);

  const requestCloseTab = useCallback((id: string) => requestCloseTabs([id]), [requestCloseTabs]);

  /** 原生窗口关闭与应用退出复用同一份未保存改动清单。 */
  useEffect(() => {
    if (!hasIpc()) return;
    return window.dbStudio.on('app:beforeCloseAsk', (payload) => {
      const { requestId } = payload as { requestId: number };
      void window.dbStudio.replyBeforeClose('pending', requestId).then(async (reply) => {
        if (!reply.ok) return;
        const plan = planBatchClose(ws.tabs, ws.tabs.map((tab) => tab.id));
        const ids = await confirmClose(plan, true);
        await window.dbStudio.replyBeforeClose(ids !== null, requestId);
      }).catch(() => undefined);
    });
  }, [ws.tabs, confirmClose]);

  const workspaceCloseDialog = pendingClose ? (
    <TabDirtyCloseModal
      plan={pendingClose.plan}
      wholeWindow={pendingClose.wholeWindow}
      onCancel={() => finishClose(null)}
      onConfirm={finishClose}
    />
  ) : null;

  return { requestCloseTab, requestCloseTabs, workspaceCloseDialog };
}
