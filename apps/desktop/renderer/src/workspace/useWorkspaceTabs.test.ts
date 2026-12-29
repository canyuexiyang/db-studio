import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DatabaseMeta, TableMeta } from '@dbstudio/core-schema-cache';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { buildUpdate, locateColumns } from '@dbstudio/core-mutation';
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

function db(name: string, ...tables: TableMeta[]): DatabaseMeta {
  return { name, tables, charset: null, collation: null };
}

function uniqueTable(groups: string[][] = [['a'], ['b']]): TableMeta {
  return {
    ...table('t'), uniqueGroups: groups,
    columns: ['a', 'b', 'label'].map((name, i) => ({
      name, dataType: i < 2 ? 'int' : 'varchar(64)', nullable: true, isPrimaryKey: false, isUnique: i < 2,
      defaultValue: null, autoIncrement: false, comment: null, charset: null, collation: null,
    })),
  };
}

describe('已打开表的目录更新', () => {
  const payload = encodeColumnar([[1, 2, 'old']], ['a', 'b', 'label']);
  it('确认时才发现漂移，仅锁定提交的载荷并保留脏稿；旧回执不锁定新结果', () => {
    const ws = createWorkspace();
    const old = uniqueTable();
    const { id } = ws.openTable('c', 'db', old);
    const loading = ws.loadGate.begin(id);
    ws.patchTable(id, { payload, dirtyCount: 2, loading: true });
    ws.rejectGridSchema(id, payload);
    expect(ws.loadGate.isCurrent(id, loading)).toBe(false);
    expect(ws.getTable(id)).toMatchObject({ staleSchema: true, pendingSchema: null, dirtyCount: 2, loading: false });
    expect(ws.getTable(id)?.payload).toBe(payload);
    expect(ws.getTable(id)?.table).toBe(old);
    ws.patchTable(id, { dirtyCount: 0, loadError: '重读失败' });
    expect(ws.getTable(id)?.staleSchema).toBe(true);
    const current = encodeColumnar([[1, 3, 'new']], ['a', 'b', 'label']);
    ws.patchTable(id, { ...projectTabTable(uniqueTable([['a', 'b']])), payload: current,
      staleSchema: false, pendingSchema: undefined, loadError: null });
    ws.rejectGridSchema(id, payload);
    expect(ws.getTable(id)?.staleSchema).toBe(false);
    expect(locateColumns(ws.getTable(id)!.table).map(c => c.name)).toEqual(['a', 'b']);
  });

  it('普通表仅唯一键合并也要重读，并保留未确认放弃的旧载荷和草稿', () => {
    const ws = createWorkspace();
    const old = uniqueTable();
    const { id } = ws.openTable('c', 'db', old);
    const loading = ws.loadGate.begin(id);
    ws.patchTable(id, { payload, dirtyCount: 1, loading: true });
    expect(locateColumns(old).map(c => c.name)).toEqual(['a']);
    const fresh = uniqueTable([['a', 'b']]);
    expect(ws.openTable('c', 'db', fresh)).toEqual({ id, needsLoad: true });
    expect(ws.loadGate.isCurrent(id, loading)).toBe(false);
    expect(ws.getTable(id)).toMatchObject({ staleSchema: true, dirtyCount: 1, loading: false });
    expect(ws.getTable(id)?.payload).toBe(payload);
    expect(ws.getTable(id)?.table).toBe(old);
  });

  it('完整目录到达即锁定旧键，区分连接、数据库、同名例程和 PostgreSQL，重读失败不解锁', () => {
    const ws = createWorkspace();
    const old = uniqueTable();
    const id = ws.openTable('c', 'db', old).id;
    const untouched = [
      ws.openTable('c', 'other', old).id,
      ws.openTable('other', 'db', old).id,
      ws.openTable('c', 'db', old, { pg: { engine: 'postgresql', version: 1, target: 'test', schema: 'public' } }).id,
    ];
    ws.patchTable(id, { payload, dirtyCount: 2 });
    const previous = ws.getTable(id);
    const fresh = uniqueTable([['a', 'b']]);
    const catalog = (input: TableMeta) => [
      db('db', { ...table('t'), kind: 'procedure' }, input), db('other', uniqueTable()),
    ];
    ws.syncSchema('c', catalog({ ...uniqueTable(), estimatedRows: 100 }));
    expect(ws.getTable(id)).toBe(previous);
    ws.syncSchema('c', catalog(fresh));
    for (const other of untouched) expect(ws.getTable(other)?.staleSchema).toBeFalsy();
    expect(ws.getTable(id)).toMatchObject({ staleSchema: true, dirtyCount: 2, loading: false });
    expect(ws.getTable(id)?.payload).toBe(payload);
    expect(ws.getTable(id)?.table).toBe(old);
    ws.patchTable(id, { dirtyCount: 0, loadError: '读取失败' });
    expect(ws.openTable('c', 'db', old)).toEqual({ id, needsLoad: true });
    expect(ws.getTable(id)?.staleSchema).toBe(true);
    const next = encodeColumnar([[1, 3, 'old']], ['a', 'b', 'label']);
    ws.patchTable(id, { ...projectTabTable(fresh), payload: next, staleSchema: false, pendingSchema: undefined, loadError: null });
    expect(ws.openTable('c', 'db', structuredClone(fresh))).toEqual({ id, needsLoad: false });
    const current = ws.getTable(id)!;
    const keys = locateColumns(current.table);
    expect(keys.map(c => c.name)).toEqual(['a', 'b']);
    const update = buildUpdate('db', current.table, [
      { rowId: '0', locate: 'unique', column: 'label', oldValue: 'old', newValue: 'new', locateValues: [1, 3] },
    ]);
    expect(update.sql).toContain('WHERE `a` = ? AND `b` = ? AND `label` = ?');
    expect(update.params).toEqual(['new', 1, 3, 'old']);
  });

  it('临时和延迟标签保留身份，元数据过期时在途请求无法用旧结果解除锁定', () => {
    const ws = createWorkspace();
    const { id } = ws.openTable('c', 'db', uniqueTable(), { temporary: true });
    ws.patchTable(id, { payload, loading: true });
    const deferred = ws.openTable('c', 'db', table('later'), { activate: false }).id;
    ws.patchTable(deferred, { deferred: true, staleSchema: true });
    const held = ws.loadGate.begin(id);
    const fresh = uniqueTable([['a', 'b']]);
    ws.syncSchema('c', [db('db', fresh, { ...uniqueTable(), name: 'later' })]);
    expect(ws.getTable(deferred)).toMatchObject({ deferred: true, staleSchema: true, loading: false });
    expect(ws.loadGate.isCurrent(id, held)).toBe(false);
    expect(ws.getTable(id)).toMatchObject({ temporary: true, staleSchema: true, loading: false });
    expect(ws.getTable(id)?.payload).toBe(payload);
    const retry = ws.loadGate.begin(id);
    ws.patchTable(id, { loading: true });
    ws.syncSchema('c', [db('db', structuredClone(fresh))]);
    expect(ws.loadGate.isCurrent(id, retry)).toBe(true);
    // 又恢复了之前的两个单列键，仍不能接受先前复合键的迟到响应。
    ws.syncSchema('c', [db('db', uniqueTable())]);
    expect(ws.loadGate.isCurrent(id, retry)).toBe(false);
    expect(ws.getTable(id)).toMatchObject({ staleSchema: true, loading: false });
  });

  it('空壳标签激活后，握手回源不打断首次取结构，拿到单表定义后才有可比较的在途请求', () => {
    const ws = createWorkspace();
    const { id } = ws.openTable('c', 'db', table('t'), { activate: false });
    const seq = ws.loadGate.begin(id);
    ws.patchTable(id, { staleSchema: true, loading: true });
    ws.syncSchema('c', [db('db', uniqueTable())]);
    expect(ws.loadGate.isCurrent(id, seq)).toBe(true);
    ws.patchTable(id, { pendingSchema: uniqueTable() });
    ws.syncSchema('c', [db('db', uniqueTable())]);
    expect(ws.loadGate.isCurrent(id, seq)).toBe(true);
    ws.syncSchema('c', [db('db', uniqueTable([['b'], ['a']]))]);
    expect(ws.loadGate.isCurrent(id, seq)).toBe(false);
    expect(ws.getTable(id)).toMatchObject({ loading: false, staleSchema: true, payload: null });
  });
});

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

  it('目录用完整结构比较投影，统计变化不影响网格，隐藏字段或定位键变化立即失效', () => {
    for (const change of ['columns', 'uniqueGroups', 'removed']) {
      const ws = createWorkspace();
      const { id } = ws.openTable('c', 'db', catalog());
      const previous = ws.getTable(id)!;
      const updated = { ...catalog(), estimatedRows: 5 };
      ws.syncSchema('c', [db('db', updated)]);
      expect(ws.getTable(id)).toBe(previous);
      if (change === 'columns') updated.columns[1].mysqlInvisible = undefined;
      if (change === 'uniqueGroups') updated.uniqueGroups = [];
      ws.syncSchema('c', [change === 'removed' ? db('db') : db('db', updated)]);
      expect(ws.getTable(id)?.staleSchema).toBe(true);
      expect(ws.getTable(id)?.table).toBe(previous.table);
      expect(ws.getTable(id)?.catalogTable).toBe(previous.catalogTable);
    }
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
