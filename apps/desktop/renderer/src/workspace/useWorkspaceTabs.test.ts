import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { locateColumns } from '@dbstudio/core-mutation';
import { gridColumnsMatchTable } from '../grid/useGridData';
import { projectTabTable, useWorkspaceTabs, type WorkspaceTabsApi } from './useWorkspaceTabs';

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
  function catalog(): TableMeta {
    return {
      ...table('orders'), uniqueGroups: [['id', 'part'], ['code']],
      columns: ['id', 'part', 'code', 'amount'].map((name, i) => ({
        name, dataType: 'int', nullable: false, isPrimaryKey: i < 2, isUnique: i < 3, defaultValue: null,
        autoIncrement: false, comment: null, charset: null, collation: null, mysqlInvisible: i === 1 ? true : undefined,
      })),
    };
  }

  it('重复开表保留投影、目录、旧载荷和脏草稿，排序与筛选重载沿用同一列身份', () => {
    const ws = createWorkspace();
    const schema = catalog();
    const { id } = ws.openTable('c', 'db', schema);
    const payload = encodeColumnar([[1, 3, 4]], ['id', 'code', 'amount'].map(name => ({ name, typeCode: 3 })));
    ws.patchTable(id, { payload, dirtyCount: 1 });
    const initial = ws.getTable(id)!;
    expect(initial.catalogTable).toBe(schema);
    expect(initial.table.columns.map(c => c.name)).toEqual(['id', 'code', 'amount']);
    expect(locateColumns(initial.table).map(c => c.name)).toEqual(['code']);
    expect(gridColumnsMatchTable(initial.table, payload)).toBe(true);
    expect(gridColumnsMatchTable(initial.table, { columns: payload.columns.toReversed() })).toBe(false);
    expect(gridColumnsMatchTable(initial.table, { columns: payload.columns.slice(1) })).toBe(false);
    for (const input of [schema, structuredClone(schema), initial.table]) {
      expect(ws.openTable('c', 'db', input)).toEqual({ id, needsLoad: false });
    }
    for (const input of [schema, initial.table]) {
      const reloaded = projectTabTable(input, initial);
      expect(reloaded.table).toBe(initial.table);
      expect(reloaded.catalogTable).toBe(schema);
    }
    expect(ws.getTable(id)).toBe(initial);
    expect(initial.payload).toBe(payload);
    expect(initial.dirtyCount).toBe(1);
  });

  it.each(['visibility', 'uniqueGroups'])('重读 %s 改变先锁定旧表，匹配新载荷后才切换两份元数据', what => {
    const ws = createWorkspace();
    const { id } = ws.openTable('c', 'db', catalog());
    const payload = encodeColumnar([], ['id', 'code', 'amount'].map(name => ({ name, typeCode: 3 })));
    ws.patchTable(id, { payload, dirtyCount: 1 });
    const old = ws.getTable(id)!;
    const fresh = catalog();
    if (what === 'visibility') fresh.columns[1].mysqlInvisible = undefined;
    else fresh.uniqueGroups = [['code', 'part']];
    expect(ws.openTable('c', 'db', fresh)).toEqual({ id, needsLoad: true });
    const locked = ws.getTable(id)!;
    expect(locked.staleSchema).toBe(true);
    expect(locked.table).toBe(old.table);
    expect(locked.catalogTable).toBe(old.catalogTable);
    expect(locked.payload).toBe(payload);
    expect(locked.dirtyCount).toBe(1);
    const next = projectTabTable(fresh, locked);
    expect(next.catalogTable ?? next.table).toBe(fresh);
    expect(gridColumnsMatchTable(next.table, payload)).toBe(what !== 'visibility');
    expect(locateColumns(next.table).map(c => c.name)).toEqual(what === 'visibility' ? ['id', 'part'] : []);
  });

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
