import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { DataGridHandle } from '../grid/DataGrid';
import type { TableTabState, WorkspaceTabsApi } from './useWorkspaceTabs';
import { DataNavigation, sameView, type Visit } from './dataNavigation';

export function useDataNavigation(
  history: DataNavigation, ws: WorkspaceTabsApi, grid: RefObject<DataGridHandle | null>,
  reload: (table: TableTabState, visit: Visit) => Promise<number | null>,
  showTable: () => void,
) {
  const [busy, setBusy] = useState(false);
  const [directions, setDirections] = useState({ back: false, forward: false });
  const active = ws.active?.kind === 'table' ? ws.active : null;
  const currentId = useRef(ws.activeId);
  const restoring = useRef<Visit | null>(null);
  const running = useRef(false);
  const recorded = useRef<{ id: string; payload: TableTabState['payload'] } | null>(null);

  useLayoutEffect(() => {
    currentId.current = ws.activeId;
    history.keepOnly(new Set(ws.tabs.map(tab => tab.id)));
    // 排序和快捷筛选会先回显，再进入草稿保护。只有切换表或确实收到新数据才产生浏览记录。
    if (!active?.payload) recorded.current = null;
    const changed = recorded.current?.id !== active?.id || recorded.current?.payload !== active?.payload;
    if (!running.current && active?.payload && !active.loading && !active.loadError && (changed || restoring.current)) {
      recorded.current = { id: active.id, payload: active.payload };
      const target = restoring.current;
      restoring.current = null;
      if (target && sameView(target, active) && history.restore(target)) {
        const viewport = target.viewport;
        if (viewport) {
          const id = target.id;
          requestAnimationFrame(() => {
            if (currentId.current === id) grid.current?.restoreViewport(viewport);
          });
        }
      } else {
        history.record(active, active.table.postgres ? active.table.columns : undefined, active.table.kind === 'view');
      }
    }
    // 历史本身不保存 React 状态，只有切换或刷新后才需要重算按钮。
    const back = !!history.target(-1);
    const forward = !!history.target(1);
    setDirections(old => old.back === back && old.forward === forward ? old : { back, forward });
  }, [active, ws.tabs, ws.activeId, grid, history, busy]);

  async function go(step: 1 | -1 | Visit) {
    if (running.current || !active || active.loading) return;
    const target = typeof step === 'number' ? history.target(step) : step;
    if (!target) return;
    const table = ws.getTable(target.id);
    if (!table || table.loading) return;
    if (history.current?.id === active.id) history.current.viewport = grid.current?.captureViewport() ?? null;
    running.current = true;
    setBusy(true);
    try {
      if (!table.payload || table.staleSchema || table.loadError || !sameView(target, table)) {
        if (await reload(table, target) === null) return;
        if (currentId.current !== active.id || !ws.getTable(table.id)) return;
      }
      restoring.current = target;
      showTable();
      ws.activate(table.id);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  return {
    go,
    back: !!active && !busy && !active.loading && directions.back,
    forward: !!active && !busy && !active.loading && directions.forward,
  };
}
