import { describe, expect, it, vi } from 'vitest';
import { PgDriver, PgDriverError } from '@dbstudio/core-driver-postgresql';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { materialize, TypeCode } from '@dbstudio/core-ipc-codec';
import type { PgRelation } from '@dbstudio/core-schema-cache';
import { buildPgOpenTable, pgEditorPreview, pgGridPreview, runPgRead } from './pg-workspace.js';
import { PgSnapshots } from './pg-snapshot.js';
import { executePgPlan, preparePgPlan } from './pg-mutation-plan.js';
import type { ExportStartRequest } from '../shared/ipc-channels.js';

const target = { database: 'workspace', schema: 'Sales.Q4', table: 'Order"x' };
const relation: PgRelation = {
  ...target, name: target.table, oid: 731, kind: 'table', comment: null, estimatedRows: 8,
  inherited: false, canInsert: true, canUpdate: true, canDelete: true,
  columns: [
    { name: 'id', dataType: 'bigint', nullable: false, defaultValue: null, comment: null,
      isPrimaryKey: true, isUnique: true, autoIncrement: false, charset: null, collation: null,
      postgres: { oid: 20, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true } },
    { name: 'note', dataType: 'text', nullable: true, defaultValue: null, comment: null,
      isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null,
      postgres: { oid: 25, attributeNumber: 2, typeKind: 'b', generated: false, insertable: true, updatable: true } },
  ],
  indexes: [{ name: 'pk', primary: true, unique: true, valid: true, ready: true, immediate: true, partial: false, columns: ['id'] }],
};

function mockLiveTable() {
  const driver = new PgDriver({
    host: 'test.example', port: 5432, user: 'user', database: target.database, ssl: false, password: null,
  });
  const seen: string[] = [];
  vi.spyOn(driver, 'query').mockImplementation(async sql => {
    seen.push(sql);
    const data = sql.includes('c.relkind IN') ? [[731, target.schema, target.table, 'r', false, 8, null, false, true, true, true]]
      : sql.includes('FROM pg_attribute a') ? [
        [731, 1, 'id', 20, 'b', 'bigint', true, null, null, '', '', true, true, null],
        [731, 2, 'note', 25, 'b', 'text', false, null, null, '', '', true, true, null],
      ] : sql.includes('FROM pg_index i') ? [[731, 'pk', true, true, true, true, true, false, 'id']] : [];
    return { command: sql, rowCount: null, rows: data, fields: [], oid: 0 };
  });
  return { driver, seen };
}

describe('PostgreSQL 主进程构造', () => {
  it('按原始 schema 和表名逐段引用，筛选与分页绑定连续，按唯一键补稳定排序', () => {
    const page = buildPgOpenTable({
      connId: 'one', target, limit: 25, offset: 75, orderBy: [{ column: 'note', direction: 'DESC' }],
      filter: { groups: [{ id: 'g', logic: 'AND', conditions: [{ id: 'c', column: 'id', operator: 'eq', value: '9007199254740993' }] }] },
    }, relation, 63);
    expect(page.sql).toBe('SELECT "id", "note" FROM "Sales.Q4"."Order""x" WHERE "id" = $1 ORDER BY "note" DESC, "id" ASC LIMIT $2 OFFSET $3');
    expect(page.params).toEqual(['9007199254740993', 26, 75]);
    expect(page.stableOrder).toBe(true);
    expect(page.estimatedRows).toBeNull();
  });

  it('冲突回读仅按活结构的完整键绑定等值条件，最多返回两行', () => {
    const composite: PgRelation = {
      ...relation,
      columns: [...relation.columns, {
        ...relation.columns[0], name: 'token', dataType: 'bytea',
        postgres: { ...relation.columns[0].postgres, oid: 17, attributeNumber: 3 },
      }],
      indexes: [{ ...relation.indexes[0], columns: ['token', 'id'] }],
    };
    const bytes = Uint8Array.of(0, 255);
    const probe = { columns: ['token', 'id'], values: [bytes, '9007199254740993'] };
    const build = (overrides = {}) => buildPgOpenTable({ connId: 'one', target, probe, ...overrides }, composite, 63);
    const page = build();
    expect(page.sql).toBe('SELECT "id", "note", "token" FROM "Sales.Q4"."Order""x" WHERE "token" = $1 AND "id" = $2 LIMIT $3');
    expect(page.params).toEqual([bytes, '9007199254740993', 2]);
    expect(page.limit).toBe(2);
    expect(page.estimatedRows).toBeNull();
    const invalid = [
      { probe: { columns: ['id', 'token'], values: [...probe.values].reverse() } },
      { probe: { columns: ['id', 'id'], values: probe.values } },
      { probe: { columns: ['token', 'id'], values: [bytes] } },
      { probe: { columns: ['token', 'id'], values: [bytes, null] } },
      { probe: { columns: ['token', 'id'], values: [bytes, 2 ** 53] } },
      { probe: { columns: ['token', 'id'], values: [bytes, { raw: '1' }] } },
      { probe: { columns: ['token', 'id'], values: ['00ff', '1'] } },
      { offset: 0 }, { orderBy: [] }, { filter: { groups: [] } }, { limit: 500 },
    ];
    for (const options of invalid) expect(() => build(options)).toThrow();
  });

  it('预演保留原来的键和旧值，只生成修改列的参数化 SQL', () => {
    const preview = pgGridPreview({
      mode: 'grid', connId: 'one', target,
      edits: [{ rowId: 'row', locate: 'pk', locateValues: ['9007199254740993'], column: 'note', oldValue: 'before', newValue: 'after' }],
      deletes: [], inserts: [],
    }, relation);
    expect(preview.rejected).toEqual([]);
    expect(preview.statements).toHaveLength(1);
    expect(preview.statements[0].sql).toBe('UPDATE "Sales.Q4"."Order""x" SET "note" = $1 WHERE "id" = $2 AND "note" = $3 RETURNING "id"');
    expect(preview.statements[0].params).toEqual(['after', '9007199254740993', 'before']);
  });

  it('第二句非法时拒绝整批预演，写语句必须有可信的完整目标', () => {
    const req = { mode: 'editor' as const, connId: 'one', database: 'workspace' };
    expect(() => pgEditorPreview({ ...req, sql: 'SELECT 1; DELETE FROM public.events' }, false)).toThrow('位置');
    expect(() => pgEditorPreview({ ...req, sql: 'UPDATE public.events SET title = 3 WHERE id = 4' }, true)).toThrow('只读');
    const validated = pgEditorPreview({ ...req, sql: 'SELECT 1; UPDATE public.events SET title = 3 WHERE id = 4' }, false);
    expect(validated.map(statement => statement.target)).toEqual([null, { database: 'workspace', schema: 'public', table: 'events' }]);
  });

  it('第二条写入未命中时回滚整轮，不回填首条结果', async () => {
    const { driver, seen } = mockLiveTable();
    const assertWritable = vi.fn();
    const { plan } = await preparePgPlan(driver, {
      connId: 'conn', mode: 'grid', target, inserts: [], deletes: [],
      edits: ['1', '2'].map(rowId => ({
        rowId, locate: 'pk', locateValues: [rowId], column: 'note', oldValue: null, newValue: 'updated',
      })),
    }, assertWritable);
    expect(plan?.statements).toHaveLength(2);
    vi.spyOn(driver, 'queryStatement')
      .mockResolvedValueOnce({ command: 'UPDATE', rowCount: 1, rows: [['1']], fields: [], oid: 0 })
      .mockResolvedValueOnce({ command: 'UPDATE', rowCount: 0, rows: [], fields: [], oid: 0 });
    const result = await executePgPlan(driver, plan!, assertWritable, () => false);
    expect(result).toMatchObject({ outcome: 'conflict', committed: false, completed: 1, results: [], returned: [] });
    expect(result.conflicts).toEqual([expect.objectContaining({ actual: 0, refId: '2' })]);
    expect(seen).toContain('ROLLBACK');
    expect(seen).not.toContain('COMMIT');
    expect(seen.filter(sql => sql.includes('c.relkind IN'))).toHaveLength(2);
  });

  it('连接在已提交请求未收到回执时中断，保留未知状态且不重发', async () => {
    const { driver, seen } = mockLiveTable();
    const assertWritable = vi.fn();
    const { plan } = await preparePgPlan(driver, {
      connId: 'conn', mode: 'editor', database: target.database,
      sql: 'UPDATE "Sales.Q4"."Order""x" SET note = \'updated\' WHERE id = 1',
    }, assertWritable);
    expect(plan?.statements).toHaveLength(1);
    const execute = vi.spyOn(driver, 'queryStatement').mockRejectedValue(new PgDriverError('08006', '连接断开'));
    const result = await executePgPlan(driver, plan!, assertWritable, () => false);
    expect(result).toMatchObject({ outcome: 'unknown', committed: false, completed: 0 });
    expect(seen).not.toContain('ROLLBACK');
    expect(execute).toHaveBeenCalledOnce();
  });

  it('未收到回滚确认时断开会话，回执不声称普通冲突已经回滚', async () => {
    const { driver } = mockLiveTable();
    const assertWritable = vi.fn();
    const { plan } = await preparePgPlan(driver, {
      connId: 'conn', mode: 'grid', target, inserts: [], deletes: [],
      edits: [{ rowId: '1', locate: 'pk', locateValues: ['1'], column: 'note', oldValue: null, newValue: 'updated' }],
    }, assertWritable);
    expect(plan?.statements).toHaveLength(1);
    const query = vi.mocked(driver.query).getMockImplementation()!;
    vi.spyOn(driver, 'query').mockImplementation((sql, params) => {
      if (sql === 'ROLLBACK') return Promise.reject(new Error('回滚没有回执'));
      return query(sql, params);
    });
    vi.spyOn(driver, 'queryStatement').mockResolvedValue({ command: 'UPDATE', rowCount: 0, rows: [], fields: [], oid: 0 });
    const abort = vi.spyOn(driver, 'abortQuery');
    expect(await executePgPlan(driver, plan!, assertWritable, () => false)).toMatchObject({
      outcome: 'failed', committed: false, conflicts: [], error: { code: '08006' },
    });
    expect(abort).toHaveBeenCalledOnce();
  });

  it('结果字段按位置保留大整数与空字节，表达式会关闭源行定位', async () => {
    const driver = new PgDriver({ host: 'example.test', port: 5432, user: 'user', database: 'workspace', ssl: false, password: null });
    const fields = [
      { name: 'same', tableID: 731, columnID: 1, dataTypeID: 20, dataTypeSize: 8, dataTypeModifier: -1, format: 'text' },
      { name: 'same', tableID: 0, columnID: 0, dataTypeID: 17, dataTypeSize: -1, dataTypeModifier: -1, format: 'text' },
    ];
    vi.spyOn(driver, 'queryRows').mockImplementation(async (_sql, _params, observer) => {
      observer.onFields(fields);
      observer.onRow(['9007199254740993', Buffer.alloc(0)]);
      return { command: 'SELECT', rowCount: 1 };
    });
    const result = await runPgRead(driver, { sql: 'SELECT id, expression', params: [], relation, queryId: 'q' });
    expect(result.payload.columns.map(column => [column.name, column.typeCode])).toEqual([['same', TypeCode.STR], ['same', TypeCode.BIN]]);
    expect(result.source).toBeNull();
    expect(materialize(result.payload)).toEqual([['9007199254740993', new Uint8Array()]]);
    const cfg = defaultConnectionConfig({ id: 'one', type: 'postgresql' });
    const window = {};
    const grants = new PgSnapshots();
    const snapshotQueryId = grants.remember(window, cfg, result, target);
    const requested = {
      connId: cfg.id, database: 'workspace', table: target.table, snapshotSchema: target.schema,
      format: 'csv', outputPath: '/tmp/not-written.csv',
      scope: 'snapshot', snapshotRowCount: 1, snapshotColumnIndices: [1, 0], snapshotQueryId,
      columns: [{ name: 'same', dataType: 'bytea' }, { name: 'same', dataType: 'bigint' }],
    } satisfies ExportStartRequest;
    expect(() => grants.assertExport(window, cfg, requested)).not.toThrow();
    expect(grants.remember(window, cfg, result, { ...target, schema: 'audit' })).not.toBe(snapshotQueryId);
    expect(() => grants.assertExport(window, cfg, requested)).not.toThrow();
    expect(() => grants.assertExport({}, cfg, requested)).toThrow('不属于');
    expect(() => grants.assertExport(window, cfg, { ...requested, snapshotSchema: 'audit' })).toThrow('不属于');
    expect(() => grants.assertExport(window, cfg, { ...requested, snapshotQueryId: snapshotQueryId + 'a' })).toThrow('不属于');
    expect(() => grants.assertExport(window, cfg, { ...requested, sql: 'SELECT 1' })).toThrow('仅支持');
    expect(() => grants.assertExport(window, cfg, { ...requested, snapshotColumnIndices: [1, 1] })).toThrow('行列范围');
  });
});

it.each(['\\x00ff', '\\x', '00ff'])('PostgreSQL bytea 文本 %s 在打开表时按原文绑定', (value) => {
  const withBytes: PgRelation = {
    ...relation,
    columns: [...relation.columns, {
      ...relation.columns[1], name: 'bytes', dataType: 'bytea',
      postgres: { ...relation.columns[1].postgres, oid: 17, attributeNumber: 3 },
    }],
  };
  const page = buildPgOpenTable({
    connId: 'one', target, limit: 20,
    filter: { groups: [{ id: 'g', logic: 'AND', conditions: [
      { id: 'c', column: 'bytes', operator: 'eq', value, exactValue: 'literal' },
    ] }] },
  }, withBytes, 63);
  expect(page.sql).toContain('WHERE "bytes" = $1 ORDER BY "id" ASC LIMIT $2 OFFSET $3');
  expect(page.params).toEqual([value, 21, 0]);
});
