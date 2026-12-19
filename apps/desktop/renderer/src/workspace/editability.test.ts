import { describe, it, expect } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { GridDataSource } from '../grid/useGridData';
import { applyEditEntry, EditHistory } from '../grid/editHistory';
import { inferToastTone, toastAutoDismissMs } from '../ui/toastTone';
import { applyBlankRowDraft, applyCellDraft } from './pendingChangesModel';
import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';
import {
  canWritePgCell,
  PasteReadGate,
  planBlankRowDraft,
  resolveEditability,
  NO_LOCATE_KEY_MESSAGE,
  READ_ONLY_CONN_MESSAGE,
} from './editability.js';

function col(name: string, over: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'int',
    nullable: false,
    defaultValue: null,
    comment: null,
    isPrimaryKey: false,
    isUnique: false,
    autoIncrement: false,
    charset: null,
    collation: null,
    ...over,
  };
}

function table(columns: ColumnMeta[]): TableMeta {
  return {
    name: 'orders',
    kind: 'table',
    comment: null,
    estimatedRows: null,
    engine: 'InnoDB',
    collation: null,
    columns,
  };
}

const WITH_PK = table([col('id', { isPrimaryKey: true }), col('note')]);
const WITHOUT_KEY = table([col('a'), col('b')]);

describe('resolveEditability（T14）', () => {
  it('有定位键 + 非只读连接 → 可写', () => {
    const r = resolveEditability(WITH_PK, false);
    expect(r).toEqual({ locatable: true, writable: true, reason: 'ok', message: '' });
  });

  it('🔴 有定位键 + 只读连接 → locatable 仍为 true，但 writable=false 且原因指向连接', () => {
    const r = resolveEditability(WITH_PK, true);
    // 关键：两项必须**分开**
    expect(r.locatable).toBe(true);
    expect(r.writable).toBe(false);
    expect(r.reason).toBe('read-only-conn');
    expect(r.message).toBe(READ_ONLY_CONN_MESSAGE);
  });

  it('无定位键 + 非只读连接 → 不可写，原因指向表结构（不是连接）', () => {
    const r = resolveEditability(WITHOUT_KEY, false);
    expect(r.locatable).toBe(false);
    expect(r.writable).toBe(false);
    expect(r.reason).toBe('no-locate-key');
    expect(r.message).toBe(NO_LOCATE_KEY_MESSAGE);
  });

  it('🔴 无定位键 + 只读连接 → 原因取「表结构」而不是「只读连接」', () => {
    // 两种原因同时成立时，表结构问题是更根本的（换连接也解决不了）
    const r = resolveEditability(WITHOUT_KEY, true);
    expect(r.reason).toBe('no-locate-key');
    expect(r.locatable).toBe(false);
  });

  it('反例：无激活表（null/undefined）一律不可写，且不得抛异常', () => {
    for (const t of [null, undefined]) {
      const r = resolveEditability(t, false);
      expect(r.writable).toBe(false);
      expect(r.locatable).toBe(false);
      expect(r.reason).toBe('no-locate-key');
    }
    // 只读连接 + 无激活表：仍然走「无定位键」分支（没有表谈不上可写）
    expect(resolveEditability(null, true).writable).toBe(false);
  });

  it('反例：唯一键（非主键）也算有定位键', () => {
    const uniq = table([col('code', { isUnique: true }), col('v')]);
    expect(resolveEditability(uniq, false).writable).toBe(true);
    expect(resolveEditability(uniq, true).reason).toBe('read-only-conn');
  });

  it('PostgreSQL 分别说明可靠键、连接只读和角色的各项写权限', () => {
    const pg: TableMeta = {
      ...WITH_PK,
      columns: WITH_PK.columns.map((column, index) => ({
        ...column,
        postgres: { oid: 23, attributeNumber: index + 1, typeKind: 'b', generated: false, insertable: true, updatable: false },
      })),
      postgres: { schema: 'audit', oid: 10, key: { kind: 'pk', columns: ['id'] }, canInsert: true, canUpdate: false, canDelete: true },
    };
    expect(resolveEditability(pg, false)).toMatchObject({ locatable: true, writable: true, reason: 'partial-role', message: '当前 PostgreSQL 角色可执行：新增行、删除行。' });
    expect(resolveEditability(pg, true)).toMatchObject({ locatable: true, writable: false, reason: 'read-only-conn' });
    expect(resolveEditability({ ...pg, postgres: { ...pg.postgres!, canInsert: false, canDelete: false } }, false))
      .toMatchObject({ locatable: true, writable: false, reason: 'read-only-role' });
    expect(resolveEditability({ ...pg, postgres: { ...pg.postgres!, key: null } }, false))
      .toMatchObject({ locatable: false, writable: false, reason: 'no-locate-key', message: '该 PostgreSQL 对象没有可用的定位键，数据只读。' });
  });
});

describe('canWritePgCell', () => {
  it('更新要求可比较的 PostgreSQL 类型，保持插入权限判定', () => {
    const text = col('note', { postgres: {
      oid: 25, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true,
    } });
    const array = col('items', { postgres: { ...text.postgres!, oid: 1009, attributeNumber: 2 } });
    const pg: TableMeta = {
      ...table([text, array]),
      postgres: { schema: 'audit', oid: 10, key: null, canInsert: true, canUpdate: true, canDelete: false },
    };
    expect(canWritePgCell(pg, 0, false)).toBe(true);
    expect(canWritePgCell(pg, 1, true)).toBe(true);
    expect(canWritePgCell(pg, 1, false)).toBe(false);
  });
});

describe('异步读取剪贴板只能改动当前表的原草稿', () => {
  function setup(pg = false) {
    const payload = encodeColumnar([[1, 2]], ['id', 'note']);
    const source = new GridDataSource(payload);
    const meta: TableMeta = pg ? {
      ...WITH_PK,
      columns: WITH_PK.columns.map((column, i) => ({
        ...column,
        postgres: { oid: 23, attributeNumber: i + 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
      })),
      postgres: { schema: 'public', oid: 1, key: { kind: 'pk', columns: ['id'] },
        canInsert: true, canUpdate: true, canDelete: false },
    } : WITH_PK;
    const tab = { id: 't', connId: 'c', database: 'demo', tableName: 'orders', table: meta, payload, loading: false };
    const current = {
      tab, currentSource: source, activeTableId: tab.id, activePgDatabase: 'demo',
      connection: { id: 'c', type: pg ? 'postgresql' as const : 'mysql' as const, readOnly: false },
    };
    const gate = new PasteReadGate();
    const history = new EditHistory();
    const begin = () => gate.begin(tab, source);
    const edit = (value: string) => history.push({
      label: '编辑', changes: [applyCellDraft(source, meta.columns[1], 0, 1, value)],
    });
    return { current, tab, source, gate, history, begin, edit };
  }

  it.each([true, false])('两个请求同时等待，只保留最后发起的一次，先返回旧请求 %s', first => {
    const { source, begin, edit, current, history } = setup();
    const old = begin(), latest = begin();
    const older = () => {
      const check = old(current);
      if (check.ok) edit('11');
      expect(check).toEqual({ ok: false, reason: null });
    };
    const newer = () => {
      expect(latest(current)).toEqual({ ok: true, table: current.tab.table });
      edit('22');
    };
    for (const finish of first ? [older, newer] : [newer, older]) finish();
    expect(source.value(0, 1)).toBe('22');
    expect(history.depth).toEqual({ undo: 1, redo: 0 });
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.value(0, 1)).toBe(2);
    expect(source.dirtyCount).toBe(0);
  });

  it('切离后再返回、较新请求失败或取消均不能复活此前的读取', () => {
    const { gate, current, begin } = setup();
    const old = begin();
    expect(old({ ...current, activeTableId: 'audit' }).ok).toBe(false);
    gate.cancel();
    expect(old(current)).toEqual({ ok: false, reason: null });
    const second = begin();
    const latest = begin();
    expect(latest({ ...current, connection: undefined }).ok).toBe(false);
    expect(second(current).ok).toBe(false);
    expect(old(current).ok).toBe(false);
  });

  it('编辑、撤销、重做和不含脏格的新增行都会使等待中的请求失效', () => {
    const { current, source, history, begin, edit } = setup();
    const old = begin();
    edit('15');
    expect(old(current)).toMatchObject({ ok: false, reason: expect.stringContaining('改动') });
    const beforeUndo = begin();
    applyEditEntry(history.undo()!, 'undo', source);
    expect(source.value(0, 1)).toBe(2);
    expect(old(current).ok).toBe(false);
    expect(beforeUndo(current).ok).toBe(false);
    const beforeRedo = begin();
    applyEditEntry(history.redo()!, 'redo', source);
    expect(beforeRedo(current).ok).toBe(false);
    const beforeBlank = begin();
    const blank = applyBlankRowDraft(source, []);
    expect(beforeBlank(current).ok).toBe(false);
    applyEditEntry(blank, 'undo', source);
    expect(source.extraRows).toBe(0);
    expect(beforeBlank(current).ok).toBe(false);
    expect(begin()(current).ok).toBe(true);
  });

  it.each([false, true])('按返回时的表、数据源和连接权限复查，PG %s', pg => {
    const { current, tab, begin, source } = setup(pg);
    const check = begin();
    expect(check(current).ok).toBe(true);
    for (const changed of [
      { ...current, tab: null }, { ...current, activeTableId: undefined }, { ...current, saving: true },
      { ...current, currentSource: new GridDataSource(tab.payload) },
      { ...current, tab: { ...tab, payload: encodeColumnar([[1, 2]], ['id', 'note']) } },
      { ...current, tab: { ...tab, staleSchema: true } }, { ...current, tab: { ...tab, loading: true } },
      { ...current, tab: { ...tab, database: 'archive' } },
      { ...current, tab: { ...tab, table: WITHOUT_KEY } },
      { ...current, connection: { ...current.connection, id: 'other' } },
      { ...current, connection: { ...current.connection, readOnly: true } },
    ]) expect(check(changed).ok).toBe(false);
    expect(check({ ...current, activePgDatabase: 'archive' }).ok).toBe(!pg);
    expect(source.dirtyCount).toBe(0);
  });
});

describe('新增空白行在写入草稿前重新核验', () => {
  function fixture(type: 'mysql' | 'postgresql' = 'mysql') {
    const table: TableMeta = type === 'mysql' ? WITH_PK : {
      ...WITH_PK,
      columns: WITH_PK.columns.map((column, index) => ({
        ...column,
        postgres: { oid: 23, attributeNumber: index + 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
      })),
      postgres: { schema: 'public', oid: 1, key: { kind: 'pk', columns: ['id'] }, canInsert: true, canUpdate: false, canDelete: false },
    };
    const payload = encodeColumnar([[1, 2]], ['id', 'note']);
    const source = new GridDataSource(payload);
    const tab = { id: 'tab', connId: 'connection', database: 'demo', table, payload, staleSchema: false };
    const current = {
      activeTableId: tab.id, currentSource: source, activePgDatabase: 'demo',
      connection: { id: tab.connId, type, readOnly: false },
    };
    return { source, tab, current };
  }

  it.each(['mysql', 'postgresql'] as const)('%s 同一入口切换只读时按当前状态拒绝，恢复可写后允许', type => {
    const { source, tab, current } = fixture(type);
    source.setDirty(0, 1, '现有草稿');
    const draft = () => planBlankRowDraft(tab, source, current);
    expect(draft()).toMatchObject({ ok: true, plan: { needsInput: ['id', 'note'] } });
    current.connection = { ...current.connection, readOnly: true };
    expect(draft()).toMatchObject({ ok: false, reason: expect.stringContaining('只读') });
    expect(source.extraRows).toBe(0);
    expect(source.isBlankRow(1)).toBe(false);
    expect(source.dirtyCount).toBe(1);
    expect(source.value(0, 1)).toBe('现有草稿');
    current.connection.readOnly = false;
    expect(draft().ok).toBe(true);
  });

  it('成功新增后完整必填说明自动消失，拒绝时保留原警告', () => {
    const { source, tab, current } = fixture();
    const result = planBlankRowDraft(tab, source, current);
    if (!result.ok) throw new Error(result.reason);
    applyBlankRowDraft(source, result.plan.edits);
    expect(source.isBlankRow(1)).toBe(true);
    expect(result.plan.summary).toContain('id、note 必须填写');
    expect(result.successTone ?? inferToastTone(result.plan.summary)).toBe('ok');
    expect(toastAutoDismissMs(result.successTone)).toBe(3200);
    current.connection.readOnly = true;
    const denied = planBlankRowDraft(tab, source, current);
    if (denied.ok) throw new Error('只读连接不能新增');
    expect(denied).not.toHaveProperty('successTone');
    expect(toastAutoDismissMs(inferToastTone(denied.reason))).toBeNull();
  });

  it('只允许在当前 PostgreSQL 库新增，要求可用定位键和 INSERT 权限', () => {
    const { source, tab, current } = fixture('postgresql');
    const draft = () => planBlankRowDraft(tab, source, current);
    expect(draft().ok).toBe(true);
    current.activePgDatabase = 'archive';
    expect(draft()).toMatchObject({ ok: false, reason: expect.stringContaining('PostgreSQL 数据库') });
    current.activePgDatabase = tab.database;
    const pg = tab.table.postgres!;
    tab.table.postgres = { ...pg, canInsert: false, canUpdate: true };
    expect(draft()).toMatchObject({ ok: false, reason: expect.stringContaining('INSERT') });
    tab.table.postgres = { ...pg, key: null };
    expect(draft()).toMatchObject({ ok: false, reason: expect.stringContaining('主键') });
    tab.table.postgres = pg;
    expect(draft().ok).toBe(true);
  });

  it('MySQL 不检查 PostgreSQL 当前库，仍拒绝无定位键表', () => {
    const { source, tab, current } = fixture();
    expect(planBlankRowDraft(tab, source, { ...current, activePgDatabase: null }).ok).toBe(true);
    tab.table = table([col('id'), col('note')]);
    expect(planBlankRowDraft(tab, source, current)).toMatchObject({ ok: false, reason: expect.stringContaining('主键') });
  });

  it('切换标签、连接失效、旧数据源、载荷更换、结构待刷新和列错序均不产生计划', () => {
    const { source, tab, current } = fixture();
    for (const result of [
      planBlankRowDraft(tab, source, { ...current, activeTableId: 'other' }),
      planBlankRowDraft(tab, source, { ...current, connection: undefined }),
      planBlankRowDraft(tab, source, { ...current, connection: { ...current.connection, id: 'other' } }),
      planBlankRowDraft(tab, source, { ...current, currentSource: new GridDataSource(tab.payload) }),
      planBlankRowDraft({ ...tab, payload: null }, source, current),
      planBlankRowDraft({ ...tab, payload: encodeColumnar([], ['id', 'note']) }, source, current),
      planBlankRowDraft({ ...tab, staleSchema: true }, source, current),
      planBlankRowDraft({ ...tab, table: table([col('note'), col('id', { isPrimaryKey: true })]) }, source, current),
    ]) {
      expect(result).toMatchObject({ ok: false, reason: expect.stringMatching(/标签|连接|刷新/) });
      expect(result).not.toHaveProperty('plan');
    }
    expect(source.extraRows).toBe(0);
    expect(source.dirtyCount).toBe(0);
  });
});
