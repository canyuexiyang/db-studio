import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { useWorkspaceTabs, type WorkspaceTabsApi } from './useWorkspaceTabs';

function createWorkspace(): WorkspaceTabsApi {
  let workspace!: WorkspaceTabsApi;
  function CaptureWorkspace() {
    workspace = useWorkspaceTabs();
    return null;
  }
  // 只创建 hook 实例，不提交后续状态更新，模拟网络回执早于下一次 React 提交。
  renderToStaticMarkup(createElement(CaptureWorkspace));
  return workspace;
}

function table(name: string): TableMeta {
  return { name, kind: 'table', comment: null, engine: null, collation: null, estimatedRows: null, columns: [] };
}

describe('工作区发起异步请求前的标签身份', () => {
  it('在下一次渲染前就能确认新建的目标仍存在，也能识别其已关闭', () => {
    const ws = createWorkspace();
    const { id } = ws.openTable('c1', 'db', table('orders'), { activate: false });
    expect(ws.getTable(id)?.tableName).toBe('orders');
    ws.closeTab(id);
    expect(ws.getTable(id)).toBeNull();
  });

  it('替换临时预览后，旧对象的迟到请求无法再找到标签', () => {
    const ws = createWorkspace();
    const { id: previous } = ws.openTable('c1', 'db', table('orders'), { temporary: true });
    const { id: latest } = ws.openTable('c1', 'db', table('users'), { temporary: true });
    expect(ws.getTable(previous)).toBeNull();
    expect(ws.getTable(latest)?.tableName).toBe('users');
  });
});

it('同一连接和 DB 复用 Redis 标签，另一 DB 独立，旧连接目标不被复用', () => {
  const ws = createWorkspace();
  const previous = ws.openRedis('cache', 3, 'original');
  expect(ws.openRedis('cache', 3, 'original')).toBe(previous);
  expect(ws.openRedis('cache', 0, 'original')).not.toBe(previous);
  expect(ws.openRedis('cache', 3, 'replaced')).not.toBe(previous);
});
