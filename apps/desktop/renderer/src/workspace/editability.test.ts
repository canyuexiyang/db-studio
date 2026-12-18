import { describe, it, expect } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { GridDataSource } from '../grid/useGridData';
import { inferToastTone, toastAutoDismissMs } from '../ui/toastTone';
import { applyBlankRowDraft } from './pendingChangesModel';
import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';
import {
  canWritePgCell,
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
