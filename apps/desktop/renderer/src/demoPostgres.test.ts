import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { ColumnarReader } from '@dbstudio/core-ipc-codec';
import { buildWhere, type FilterCondition, type FilterModel } from '@dbstudio/core-filter';
import { postgresDemo } from './demoPostgres';
import { DataNavigation } from './workspace/dataNavigation';
import { planCellFilterValue } from './grid/filterBarModel';
import { HEX_PREVIEW_BYTES } from './detail/hex';

describe('PostgreSQL 浏览器演示', () => {
  it('目录每次独立返回，同名表不会串 schema，数值与空二进制保真', () => {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo' });
    const demo = postgresDemo(() => config);
    demo.connect(config.id);
    const one = demo.catalog(config.id).database!;
    const two = demo.catalog(config.id).database!;
    expect(one).not.toBe(two);
    expect(one.schemas[0].objects[0]).not.toBe(two.schemas[0].objects[0]);
    expect(one.schemas.map((schema) => schema.objects[0].name)).toEqual(['orders', 'orders']);
    const open = (schema: string) => new ColumnarReader(demo.openTable({
      connId: config.id, target: { database: 'demo', schema, table: 'orders' },
    }).payload);
    expect(open('public').decodeCell(0, 1)).not.toBe(open('audit').decodeCell(0, 1));
    expect(open('public').decodeCell(0, 2)).toBe('9007199254740993.01');
    expect(open('public').decodeCell(1, 5)).toEqual(new Uint8Array());
    expect(open('public').decodeCell(2, 5)).toBeNull();
  });

  it('写入计划一次性使用，切只读后拒绝确认，仅修改演示目标', () => {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo' });
    const demo = postgresDemo(() => config);
    demo.connect(config.id);
    const target = { database: 'demo', schema: 'audit', table: 'orders' };
    const prepare = () => demo.prepare({
      mode: 'grid', connId: config.id, target, inserts: [], deletes: [],
      edits: [{ rowId: '0', column: 'note', oldValue: 'audit 示例', newValue: '改动', locate: 'pk', locateValues: [1] }],
    });
    expect(() => prepare()).toThrow('只读');
    config.readOnly = false;
    const preview = prepare();
    expect(preview.statements[0].sql).toContain('"audit"."orders"');
    expect(preview.statements[0].params).toContain('改动');
    config.readOnly = true;
    expect(() => demo.confirm(preview.planId!)).toThrow('只读');
    config.readOnly = false;
    const id = prepare().planId!;
    const result = demo.confirm(id);
    expect(result.committed).toBe(true);
    expect(result.results[0].info).toContain('演示');
    expect(() => demo.confirm(id)).toThrow('已失效');
    const valueAt = (schema: string) => new ColumnarReader(demo.openTable({
      connId: config.id, target: { ...target, schema },
    }).payload).decodeCell(0, 1);
    expect(valueAt('audit')).toBe('改动');
    expect(valueAt('public')).toBe('public 示例');
  });

  it('按 PostgreSQL 类型预演，写入冲突时按原键回读当前值并保留其他行', () => {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const demo = postgresDemo(() => config);
    demo.connect(config.id);
    const target = { database: 'demo', schema: 'audit', table: 'orders' };
    const edit = (rowId: string, id: number, oldValue: string, newValue: string) => ({
      rowId, column: 'note', oldValue, newValue, locate: 'pk' as const, locateValues: [id],
    });
    const prepare = (edits: ReturnType<typeof edit>[]) =>
      demo.prepare({ mode: 'grid', connId: config.id, target, edits, inserts: [], deletes: [] });
    const stale = prepare([edit('1', 2, '', '应回滚'), edit('0', 1, 'audit 示例', '待提交')]);
    expect(stale.statements[1]).toMatchObject({
      refId: '0', params: ['待提交', 1, 'audit 示例'], paramTypes: ['text', 'integer', 'text'],
      probe: { columns: ['id'], values: [1] },
    });
    expect(demo.confirm(prepare([edit('0', 1, 'audit 示例', '库中现值')]).planId!).committed).toBe(true);
    const result = demo.confirm(stale.planId!);
    expect(result).toMatchObject({ committed: false, outcome: 'conflict', conflicts: [{ index: 1, refId: '0' }] });
    const probe = (id: number) => new ColumnarReader(demo.openTable({
      connId: config.id, target, probe: { columns: ['id'], values: [id] },
    }).payload);
    const current = probe(1);
    expect(current.rowCount).toBe(1);
    expect(current.decodeCell(0, 1)).toBe('库中现值');
    expect(probe(2).decodeCell(0, 1)).toBe('');
    expect(probe(42).rowCount).toBe(0);
  });
});

describe('PostgreSQL 单元格二进制快筛', () => {
  const target = { database: 'demo', schema: 'public', table: 'orders' };
  const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo' });
  const demo = postgresDemo(() => config);
  demo.connect(config.id);
  const open = (filter?: FilterModel) => demo.openTable({ connId: config.id, target, filter });
  const { payload, table: { columns } } = open();
  const reader = new ColumnarReader(payload);
  const model = (criterion: Omit<FilterCondition, 'id' | 'column'>): FilterModel => ({
    groups: [{ id: 'g', logic: 'AND', conditions: [{ id: 'c', column: 'bytes', ...criterion }] }],
  });
  const ids = (filter: FilterModel) => {
    const view = new ColumnarReader(open(filter).payload);
    return Array.from({ length: view.rowCount }, (_, i) => view.decodeCell(i, 0));
  };

  it.each([[0, '\\x00ff', 1, 2], [1, '\\x', 2, 1]] as const)(
    '第 %i 行的字节绑定、重开改为不等于及浏览历史恢复完全一致',
    (row, expected, equal, unequal) => {
      const bytes = reader.decodeCell(row, 5);
      if (!(bytes instanceof Uint8Array)) throw new Error('演示数据缺少二进制值');
      const plan = planCellFilterValue(bytes);
      if (!plan.ok || plan.value === null) throw new Error('未生成条件');
      expect(plan.value).toBe(expected);
      expect(plan.label).toBe('(二进制 ' + bytes.length + ' B)');
      const filter = model({ operator: 'eq', value: plan.value, exactValue: 'literal' });
      expect(buildWhere(filter, { dialect: 'postgresql', columns })).toMatchObject({
        sql: '"bytes" = $1', params: [expected], preview: 'WHERE "bytes" = \'' + expected + '\'',
      });
      expect(ids(filter)).toEqual([equal]);
      const history = new DataNavigation();
      history.record({ id: 'pg', sorts: [], filter }, columns);
      // 完整筛选器切换运算符会移除 exactValue，保留输入框里的文字。
      const edited = model({ operator: 'ne', value: plan.value });
      history.record({ id: 'pg', sorts: [], filter: edited }, columns);
      expect(buildWhere(edited, { dialect: 'postgresql', columns })).toMatchObject({
        sql: '"bytes" <> $1', params: [expected],
      });
      expect(ids(edited)).toEqual([unequal]);
      expect(history.restore(history.target(-1)!)).toBe(true);
      expect(ids(history.current.filter!)).toEqual([equal]);
      expect(ids(history.filters('pg')[0].model)).toEqual([unequal]);
    },
  );

  it('普通输入不猜测十六进制，保留显式十六进制与 NULL 的语义', () => {
    expect(ids(model({ operator: 'eq', value: '00ff' }))).toEqual([]);
    expect(ids(model({ operator: 'eq', value: '0,255' }))).toEqual([]);
    expect(ids(model({ operator: 'eq', value: '\\x00FF' }))).toEqual([1]);
    expect(ids(model({ operator: 'eq', value: '00ff', exactValue: 'hex' }))).toEqual([1]);
    expect(ids(model({ operator: 'isNull' }))).toEqual([3]);
    expect(planCellFilterValue(null)).toEqual({ ok: true, value: null, label: null });
    expect(planCellFilterValue('00ff')).toEqual({ ok: true, value: '00ff', label: '00ff' });
  });

  it('二进制列的文字或 NULL 草稿按当前值处理，提示不暴露输入', () => {
    expect(planCellFilterValue('\\x00ff', true)).toEqual({ ok: true, value: '\\x00ff', label: '(二进制)' });
    expect(planCellFilterValue(null, true)).toEqual({ ok: true, value: null, label: null });
  });

  it('快筛只编码当前视图范围，超过预览上限拒绝整值且不泄露内容', () => {
    const part = new Uint8Array([1, 0, 255, 2]).subarray(1, 3);
    expect(planCellFilterValue(part)).toMatchObject({ ok: true, value: '\\x00ff' });
    const atLimit = planCellFilterValue(new Uint8Array(HEX_PREVIEW_BYTES));
    expect(atLimit).toMatchObject({ ok: true, value: '\\x' + '00'.repeat(HEX_PREVIEW_BYTES) });
    const tooBig = planCellFilterValue(new Uint8Array(HEX_PREVIEW_BYTES + 1).fill(255));
    expect(tooBig).toEqual({ ok: false, reason: expect.stringMatching(/2049 字节.*上限 2048 字节.*无法完整筛选/) });
    expect(JSON.stringify(tooBig)).not.toContain('ff');
  });
});

describe('PostgreSQL 演示筛选遵守 AND、OR 优先级与括号', () => {
  const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo' });
  const demo = postgresDemo(() => config);
  demo.connect(config.id);
  const target = { database: 'demo', schema: 'public', table: 'orders' };
  const eq = (value: number, logic?: 'AND' | 'OR'): FilterCondition => ({
    id: 'c' + value, column: 'id', operator: 'eq', value: String(value), logic,
  });
  const evaluate = (groups: FilterModel['groups']) => {
    const filter = { groups };
    const { payload, table } = demo.openTable({ connId: config.id, target, filter });
    const view = new ColumnarReader(payload);
    return {
      sql: buildWhere(filter, { dialect: 'postgresql', columns: table.columns }).sql,
      ids: Array.from({ length: view.rowCount }, (_, i) => view.decodeCell(i, 0)),
    };
  };

  it('组内继承 OR，行内 AND 优先', () => {
    expect(evaluate([{ id: 'g', logic: 'OR', conditions: [eq(1), eq(2), eq(3, 'AND')] }]))
      .toEqual({ sql: '("id" = $1 OR "id" = $2 AND "id" = $3)', ids: [1] });
  });

  it('组间 OR 后的默认 AND 先计算', () => {
    expect(evaluate([
      { id: 'a', logic: 'AND', conditions: [eq(1)] },
      { id: 'b', logic: 'AND', join: 'OR', conditions: [eq(2)] },
      { id: 'c', logic: 'AND', conditions: [eq(3)] },
    ])).toEqual({ sql: '"id" = $1 OR "id" = $2 AND "id" = $3', ids: [1] });
  });

  it('多个交错 AND 与 OR 保留每个 OR 分支，SQL NULL 只被 IS NULL 命中', () => {
    expect(evaluate([{ id: 'g', logic: 'AND', conditions: [
      eq(1), { id: 'a', column: 'note', operator: 'isNotNull' },
      eq(2, 'OR'), { id: 'b', column: 'note', operator: 'ne', value: '' },
      eq(3, 'OR'), { id: 'c', column: 'note', operator: 'isNull' },
    ] }])).toEqual({
      sql: '("id" = $1 AND "note" IS NOT NULL OR "id" = $2 AND "note" <> $3 OR "id" = $4 AND "note" IS NULL)',
      ids: [1, 3],
    });
  });

  it('组内括号先于组间 AND，空组、停用条件与未完成条件不改变连接符', () => {
    expect(evaluate([
      { id: 'a', logic: 'OR', conditions: [eq(1), eq(2)] },
      { id: 'b', logic: 'OR', join: 'OR', conditions: [{ ...eq(3), enabled: false }] },
      { id: 'c', logic: 'AND', join: 'OR', conditions: [] },
      { id: 'd', logic: 'AND', conditions: [{ ...eq(3, 'OR'), column: '' }, eq(2, 'OR')] },
    ])).toEqual({ sql: '("id" = $1 OR "id" = $2) AND "id" = $3', ids: [2] });
    expect(evaluate([{ id: 'g', logic: 'OR', conditions: [{ ...eq(1), enabled: false }] }]))
      .toEqual({ sql: '', ids: [1, 2, 3] });
  });

  it('命中前面的 OR 分支后，后续无效列仍须报错', () => {
    expect(() => evaluate([{ id: 'g', logic: 'OR', conditions: [eq(1), eq(2), { ...eq(3), column: 'missing' }] }]))
      .toThrow('演示表中找不到筛选列');
  });
});
