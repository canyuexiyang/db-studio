import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { ColumnarReader } from '@dbstudio/core-ipc-codec';
import { buildWhere, type FilterCondition, type FilterModel } from '@dbstudio/core-filter';
import { postgresDemo } from './demoPostgres';
import { parseDemoTimestamp } from './demoPgTimestamp';
import { DataNavigation } from './workspace/dataNavigation';
import { appendFilterGroups, buildInGroups, planCellFilterValue, planColumnQuickFilter, planInValues, splitInInput } from './grid/filterBarModel';
import { HEX_PREVIEW_BYTES, isHexTruncated, toHexText } from './detail/hex';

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

describe('PostgreSQL 演示表的 integer 主键', () => {
  const idEdit = (newValue: unknown, id = 1) => ({
    rowId: String(id - 1), column: 'id', oldValue: id, newValue, locate: 'pk' as const, locateValues: [id],
  });
  const noteEdit = { ...idEdit('改动'), column: 'note', oldValue: 'public 示例' };
  const insert = (id: unknown, tempId = '3') => ({ tempId, values: { id, note: '新增' } });
  function setup() {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const demo = postgresDemo(() => config);
    const connId = config.id;
    const target = { database: 'demo', schema: 'public', table: 'orders' };
    demo.connect(connId);
    type Request = Extract<Parameters<typeof demo.prepare>[0], { mode: 'grid' }>;
    const prepare = (changes: Partial<Pick<Request, 'edits' | 'inserts' | 'deletes'>>) =>
      demo.prepare({ mode: 'grid', connId, target, edits: [], inserts: [], deletes: [], ...changes });
    const read = (id?: number) => {
      const probe = id === undefined ? undefined : { columns: ['id'], values: [id] };
      const result = new ColumnarReader(demo.openTable({ connId, target, probe }).payload);
      return Array.from({ length: result.rowCount }, (_, row) => [result.decodeCell(row, 0), result.decodeCell(row, 1)]);
    };
    return { config, prepare, confirm: demo.confirm, read };
  }

  it.each([
    ['1_2', 12], ['+0o_14', 12], ['-0x3_e8', -1000], ['0B_1101', 13],
    ['-0', 0], [' +0_0100\t', 100], ['-0x80000000', -2147483648], ['2_147_483_647', 2147483647],
  ] as const)('主键 %s 预演保留原绑定，提交和回读使用精确整数', (value, expected) => {
    for (const adding of [true, false]) {
      const { prepare, confirm, read } = setup();
      const plan = prepare(adding ? { inserts: [insert(value)] } : { edits: [idEdit(value), noteEdit] });
      expect(plan.rejected).toEqual([]);
      expect(plan.statements[0].params[0]).toBe(value);
      if (!adding) expect(plan.statements[0].probe).toEqual({ columns: ['id'], values: [1] });
      expect(confirm(plan.planId!)).toMatchObject({ committed: true, completed: 1 });
      expect(read(expected)).toEqual([[expected, adding ? '新增' : '改动']]);
      expect(read(1)).toEqual(adding ? [[1, 'public 示例']] : []);
      expect(read().length).toBe(adding ? 4 : 3);
      expect(() => confirm(plan.planId!)).toThrow('已失效');
    }
  });

  it('拒绝不符合 int4 词法和范围的主键，不能提交同批其他修改或回显值', () => {
    const { prepare, read } = setup();
    const before = read();
    for (const value of ['2147483648', '-2147483649', '0x80000000', '1.0', '7e1', '0b2', '1__2', '', ' ', 'NaN', '机密']) {
      for (const adding of [true, false]) {
        const plan = prepare(adding ? { edits: [noteEdit], inserts: [insert(value)] } : { edits: [noteEdit, idEdit(value)] });
        expect(plan.planId).toBeNull();
        expect(plan.rejected).toEqual([{
          rowId: adding ? '3' : '0', column: 'id', reason: expect.stringMatching(/integer/),
        }]);
        expect(plan.rejected[0].reason).not.toContain('机密');
      }
    }
    for (const value of [null, 4.5, NaN, Infinity]) {
      expect(prepare({ inserts: [insert(value)] }).planId).toBeNull();
      expect(prepare({ edits: [idEdit(value)] }).planId).toBeNull();
    }
    expect(prepare({ inserts: [{ tempId: '3', values: { note: '没有主键' } }] }).planId).toBeNull();
    expect(read()).toEqual(before);
  });

  it('拒绝占用已有主键、交换主键或同批产生相同主键，允许更新自己和复用已释放的键', () => {
    const { prepare, confirm, read } = setup();
    const before = read();
    for (const changes of [
      { edits: [idEdit('0x_2')] }, { inserts: [insert('0002')] },
      { edits: [idEdit('2'), idEdit('1', 2)] }, { edits: [idEdit('12'), idEdit('0xC', 2)] },
      { edits: [idEdit('-0')], inserts: [insert('0')] }, { inserts: [insert('10'), insert('0b1010', '4')] },
    ]) {
      const plan = prepare(changes);
      expect(plan.planId).toBeNull();
      expect(plan.rejected[0]).toMatchObject({ column: 'id', reason: expect.stringMatching(/重复|已存在/) });
      expect(read()).toEqual(before);
    }
    expect(confirm(prepare({ edits: [idEdit('+01')] }).planId!).committed).toBe(true);
    const plan = prepare({ edits: [idEdit('4'), noteEdit], inserts: [insert('1')] });
    expect(confirm(plan.planId!).committed).toBe(true);
    expect(read()).toEqual([[1, '新增'], [2, ''], [3, null], [4, '改动']]);
  });

  it.each([false, true])('确认时重新检查跨计划主键冲突，整批不生效且预演仅用一次，新增 %s', adding => {
    const { prepare, confirm, read } = setup();
    const changes = adding ? { inserts: [insert('0xD')], edits: [noteEdit] } : { edits: [noteEdit, idEdit('0xD')] };
    const stale = prepare(changes);
    expect(stale.planId).toBeTruthy();
    expect(confirm(prepare({ inserts: [insert('13')] }).planId!).committed).toBe(true);
    const before = read();
    const result = confirm(stale.planId!);
    expect(result).toMatchObject({ committed: false, completed: 0, results: [] });
    expect(result.error?.message ?? result.conflicts[0]?.reason).toMatch(/重复|已存在/);
    expect(() => confirm(stale.planId!)).toThrow('已失效');
    expect(read()).toEqual(before);
    expect(read(1)).toEqual([[1, 'public 示例']]);
  });
});

describe('PostgreSQL 演示写入的列类型和整批保护', () => {
  const names = ['id', 'note', 'amount', 'created_at', 'data', 'bytes'];
  function setup() {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const demo = postgresDemo(() => config);
    const connId = config.id;
    const target = { database: 'demo', schema: 'public', table: 'orders' };
    demo.connect(connId);
    type Request = Extract<Parameters<typeof demo.prepare>[0], { mode: 'grid' }>;
    const prepare = (changes: Partial<Pick<Request, 'edits' | 'inserts' | 'deletes'>>) =>
      demo.prepare({ mode: 'grid', connId, target, edits: [], inserts: [], deletes: [], ...changes });
    const read = () => {
      const view = new ColumnarReader(demo.openTable({ connId, target }).payload);
      return Array.from({ length: view.rowCount }, (_, r) => names.map((_, c) => view.decodeCell(r, c)));
    };
    const before = read();
    const edit = (column: string, newValue: unknown, id = 1) => ({
      rowId: String(id - 1), column, newValue, oldValue: before[id - 1][names.indexOf(column)],
      locate: 'pk' as const, locateValues: [id],
    });
    return { edit, prepare, confirm: demo.confirm, before, read };
  }

  it.each([
    ['note', ['隐私\0', '\ud800', '\udffe'], '🦋'],
    ['amount', ['', '1e-16384', '1e131072', '1.2.3', '隐私'], '9007199254740993.0000001'],
    ['created_at', ['', '2025-02-29', '2026-01-02 25:00', '隐私'], '2024-02-29T23:59:59.123456Z'],
    ['data', ['', '{"x":1e131072,"x":null}', '{"x":"\\u0000"}', '"\\ud800"', '[隐私]'], 'null'],
    ['bytes', ['\\400', '\\x0', '\\x0 0', '\\q隐私'], '\\000\\377'],
  ] as const)('%s 非法时拒绝混合写入，不回显值，修正后可新建一次性预演', (column, invalid, valid) => {
    for (const adding of [false, true]) {
      const { edit, prepare, confirm, read, before } = setup();
      const plan = (value: string) => prepare({
        edits: [edit('note', '同批改动', 2), ...(adding ? [] : [edit(column, value)])],
        deletes: [{ rowId: '2', locate: 'pk', locateValues: [3] }],
        inserts: [{ tempId: '3', values: { id: 4 } }, { tempId: '4', values: { id: 5, ...(adding ? { [column]: value } : {}) } }],
      });
      for (const value of invalid) {
        const rejected = plan(value);
        expect(rejected.planId).toBeNull();
        expect(rejected.rejected).toEqual([{ rowId: adding ? '4' : '0', column, reason: expect.stringMatching(/无效|不符合|不能/) }]);
        expect(JSON.stringify(rejected)).not.toContain('隐私');
        expect(read()).toEqual(before);
      }
      const repaired = plan(valid);
      expect(repaired.rejected).toEqual([]);
      expect(confirm(repaired.planId!).committed).toBe(true);
      expect(() => confirm(repaired.planId!)).toThrow('已失效');
      const rows = read();
      expect(rows.map(row => row[0])).toEqual([1, 2, 4, 5]);
      expect(rows[1][1]).toBe('同批改动');
      expect(rows[adding ? 3 : 0][names.indexOf(column)]).toEqual(column === 'bytes' ? Uint8Array.of(0, 255) : valid);
    }
  });

  it('新增与修改保留空串、SQL NULL 和 JSON null，原始绑定与输入草稿不变', () => {
    const { edit, prepare, confirm, read } = setup();
    const changes = {
      edits: [edit('note', ''), edit('amount', null), edit('created_at', null), edit('data', 'null'), edit('bytes', '')],
      inserts: [
        { tempId: '3', values: { id: 4, note: 'NULL', amount: 9007199254740993n, data: null, bytes: '\\x00 ff 01' } },
        { tempId: '4', values: { id: 5, note: null, amount: null, data: '""', bytes: null } },
      ],
    };
    const original = structuredClone(changes);
    const plan = prepare(changes);
    expect(changes).toEqual(original);
    expect(plan.statements[0].params.slice(0, 5)).toEqual(['', null, null, 'null', '']);
    expect(plan.statements[1].params).toEqual([4, 'NULL', '9007199254740993', null, '\\x00 ff 01']);
    expect(confirm(plan.planId!).committed).toBe(true);
    const rows = read();
    expect(rows[0]).toEqual([1, '', null, null, 'null', new Uint8Array()]);
    expect(rows[3]).toEqual([4, 'NULL', '9007199254740993', null, null, Uint8Array.of(0, 255, 1)]);
    expect(rows[4]).toEqual([5, null, null, null, '""', null]);
  });

  it('预演冻结二进制视图，提交时旧值变化则拒绝整批且已消耗计划不可重用', () => {
    const { edit, prepare, confirm, read } = setup();
    const bytes = Uint8Array.of(255, 0, 2, 3).subarray(1, 3);
    const first = prepare({ edits: [edit('bytes', bytes)] });
    const stale = prepare({ edits: [edit('note', '不能写入', 2), edit('bytes', '\\x01')] });
    bytes[0] = 99;
    expect(confirm(first.planId!).committed).toBe(true);
    expect(confirm(stale.planId!)).toMatchObject({ committed: false, completed: 0 });
    expect(() => confirm(stale.planId!)).toThrow('已失效');
    expect(read()[0][5]).toEqual(Uint8Array.of(0, 2));
    expect(read()[1][1]).toBe('');
  });
});

describe('PostgreSQL 演示原键回读、分页和估算', () => {
  const probe = (value: unknown) => ({ columns: ['id'], values: [value] });
  const eq = { column: 'id', operator: 'eq', value: '1' };
  function setup() {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const demo = postgresDemo(() => config);
    const connId = config.id;
    const target = { database: 'demo', schema: 'public', table: 'orders' };
    demo.connect(connId);
    // 模拟 IPC 边界的异常载荷，覆盖 TS 调用方通常传不进来的 null 和非数组。
    const open = (input: Record<string, unknown>) => {
      const result = demo.openTable({ connId, target, ...input });
      const view = new ColumnarReader(result.payload);
      return { ids: Array.from({ length: view.rowCount }, (_, i) => view.decodeCell(i, 0)),
        hasMore: result.hasMore, estimatedRows: result.estimatedRows, stableOrder: result.stableOrder };
    };
    const empty = () => {
      const plan = demo.prepare({
        mode: 'grid', connId, target, edits: [], inserts: [],
        deletes: [1, 2, 3].map(id => ({ rowId: String(id), locate: 'pk', locateValues: [id] })),
      });
      expect(demo.confirm(plan.planId!).committed).toBe(true);
    };
    return { open, empty };
  }

  it('原键按 int4 比较，接受等价进制、显式正号和安全整数，未命中也不估算', () => {
    const { open } = setup();
    for (const value of [2, 2n, '\t+002\n', '0_2', '0b10', '0o2', '0x_2']) {
      expect(open({ probe: probe(value) })).toEqual({ ids: [2], hasMore: false, estimatedRows: null, stableOrder: true });
      expect(open({ probe: probe(value), limit: 2 }).ids).toEqual([2]);
    }
    for (const value of ['-0', -2147483648, '0x7fff_ffff', 42n]) {
      expect(open({ probe: probe(value) })).toEqual({ ids: [], hasMore: false, estimatedRows: null, stableOrder: true });
    }
  });

  it('回读拒绝不完整的键、不可绑定的类型和任何无关请求参数，不回落到全表', () => {
    const { open, empty } = setup();
    const malformed = [
      null, false, 0, [], {}, { columns: ['note'], values: [1] }, { columns: ['id', 'id'], values: [1, 1] },
      { columns: ['id'], values: [1, 2] }, { columns: { 0: 'id', length: 1 }, values: [1] },
      { columns: ['id'], values: { 0: 1, length: 1 } },
      ...[null, undefined, false, true, NaN, 1.2, Number.MAX_SAFE_INTEGER + 1, 2147483648n, -2147483649,
        '', '2.0', '1e0', '隐私', '\0', '\ud800', [1], {}, Uint8Array.of(0, 0, 0, 2)].map(probe),
    ];
    for (const extra of [{ offset: 0 }, { offset: -1 }, { offset: null }, { limit: 0 }, { limit: 1 }, { limit: null },
      { orderBy: [] }, { orderBy: null }, { filter: null }, { filter: { groups: [] } }]) {
      expect(() => open({ probe: probe(1), ...extra })).toThrow(/回读/);
    }
    for (const clear of [false, true]) {
      if (clear) empty();
      for (const key of malformed) expect(() => open({ probe: key })).toThrow(/^(?!.*隐私).*回读/);
    }
  });

  it('无有效 WHERE 才返回全表估算，分页不改变估算或稳定排序', () => {
    const { open, empty } = setup();
    for (const filter of [null, {}, { groups: [] }, { groups: [{}] }, { groups: [{ conditions: null }] },
      { groups: [{ conditions: [{ ...eq, enabled: false }, { ...eq, column: '' }, { ...eq, operator: 'between' }] }] }]) {
      expect(open({ filter, offset: 1, limit: 1 })).toEqual({ ids: [2], hasMore: true, estimatedRows: 3, stableOrder: true });
    }
    expect(open({ offset: -1, limit: 0 })).toEqual({ ids: [], hasMore: true, estimatedRows: 3, stableOrder: true });
    expect(open({ offset: 1.25, limit: NaN }).ids).toEqual([1, 2, 3]);
    expect(open({ offset: 2, limit: 1 })).toEqual({ ids: [3], hasMore: false, estimatedRows: 3, stableOrder: true });
    const filter = { groups: [{ conditions: [eq] }] };
    expect(open({ filter, offset: 1 })).toEqual({ ids: [], hasMore: false, estimatedRows: null, stableOrder: true });
    empty();
    expect(open({ filter }).estimatedRows).toBeNull();
    expect(open({ filter: { groups: [] } }).estimatedRows).toBe(0);
  });

  it('只有参与 SQL 的条件与连接符需要校验，空表也拒绝不合法输入', () => {
    const { open, empty } = setup();
    for (const criterion of [
      ...['id', 'amount', 'created_at', 'data', 'note'].map(column => ({ ...eq, column, value: '00', exactValue: 'hex' })),
      { ...eq, column: 'note', operator: 'unknown' }, { ...eq, column: 'amount', operator: 'contains' },
      { ...eq, column: 'note', value: '隐私\0' }, { ...eq, column: 'note', operator: 'in', values: ['文字', '\ud800'] },
    ]) {
      expect(() => open({ filter: { groups: [{ conditions: [criterion] }] } })).toThrow(/^(?!.*隐私).+/);
      const filter = { groups: [{ conditions: [{ ...criterion, enabled: false }] }] };
      expect(open({ filter }).estimatedRows).toBe(3);
    }
    const second = { ...eq, value: '2' };
    const first = { conditions: [eq], join: 'unused' };
    expect(open({ filter: { groups: [first, { conditions: [second], join: 'OR' }] } }).ids).toEqual([1, 2]);
    for (const groups of [
      [{ conditions: [eq, second], logic: 'xor' }], [{ conditions: [eq, { ...second, logic: 'and' }] }],
      [first, { join: '', conditions: [second] }],
    ]) expect(() => open({ filter: { groups } })).toThrow(/筛选无效/);
    empty();
    expect(() => open({ filter: { groups: [{ conditions: [{ ...eq, operator: 'unknown' }] }] } })).toThrow();
  });
});

describe('PostgreSQL 演示表的排序与分页', () => {
  const asc = (column: string) => ({ column, direction: 'ASC' as const });
  const desc = (column: string) => ({ column, direction: 'DESC' as const });
  function setup(extra: Record<string, unknown>[] = []) {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const demo = postgresDemo(() => config);
    const connId = config.id;
    const target = { database: 'demo', schema: 'public', table: 'orders' };
    demo.connect(connId);
    if (extra.length) {
      const plan = demo.prepare({
        mode: 'grid', connId, target, edits: [], deletes: [],
        inserts: extra.map((values, index) => ({ tempId: String(index), values })),
      });
      expect(plan.rejected).toEqual([]);
      expect(demo.confirm(plan.planId!).committed).toBe(true);
    }
    return (options: Omit<Parameters<typeof demo.openTable>[0], 'connId' | 'target'> = {}) => {
      const { payload, hasMore } = demo.openTable({ connId, target, ...options });
      const reader = new ColumnarReader(payload);
      return { ids: Array.from({ length: reader.rowCount }, (_, i) => reader.decodeCell(i, 0)), hasMore };
    };
  }

  it.each([
    ['id', [1, 2, 3], [3, 2, 1]],
    ['note', [2, 1, 3], [3, 1, 2]],
    ['amount', [2, 1, 3], [3, 1, 2]],
    ['bytes', [2, 1, 3], [3, 1, 2]],
    ['data', [2, 1, 3], [3, 1, 2]],
    ['created_at', [1, 2, 3], [2, 3, 1]],
  ] as const)('种子列 %s 升序空值在后，降序在前，同值按主键升序', (column, ascending, descending) => {
    const open = setup();
    expect(open({ orderBy: [asc(column)] }).ids).toEqual(ascending);
    expect(open({ orderBy: [desc(column)] }).ids).toEqual(descending);
  });

  it('默认按主键排序，重复列使用末次方向并保留首次优先级，不覆盖显式主键方向', () => {
    const open = setup([{ id: 10, note: '' }, { id: -5 }, { id: -2, note: '' }]);
    expect(open().ids).toEqual([-5, -2, 1, 2, 3, 10]);
    expect(open({ orderBy: [] }).ids).toEqual(open().ids);
    const orderBy = [asc('note'), desc('id'), desc('note')];
    expect(open({ orderBy }).ids).toEqual([3, -5, 1, 10, 2, -2]);
    expect(open({ orderBy: [desc('note')] }).ids).toEqual([-5, 3, 1, -2, 2, 10]);
    expect(open({ orderBy: [desc('id')] }).ids).toEqual([10, 3, 2, 1, -2, -5]);
    expect(open().ids).toEqual([-5, -2, 1, 2, 3, 10]);
    expect(open({ probe: { columns: ['id'], values: [-5] } })).toEqual({ ids: [-5], hasMore: false });
  });

  it('numeric 精确保留负数、指数、特殊值、大整数旁的微小差异和小数尾零', () => {
    const open = setup([
      { id: 7, amount: '9007199254740993.009999' }, { id: 6, amount: '-0.0001' },
      { id: 9, amount: '-Infinity' }, { id: 4, amount: 'NaN' }, { id: 8, amount: 'Infinity' },
      { id: 5, amount: '-2.1e3' }, { id: -2, amount: '21020e-3' }, { id: 10, amount: '-0' },
    ]);
    expect(open({ orderBy: [asc('amount')] }).ids).toEqual([9, 5, 6, 10, -2, 2, 7, 1, 8, 4, 3]);
    expect(open({ orderBy: [desc('amount')] }).ids).toEqual([3, 4, 8, 1, 7, -2, 2, 10, 6, 5, 9]);
  });

  it('timestamptz 按同一时刻排序，微秒、无穷、NULL 与二级排序在分页后不丢失', () => {
    const open = setup([
      { id: 4, created_at: '2026-12-14T09:02:03.123456+08:00' },
      { id: 5, created_at: '2026-12-13 20:02:03.123457-05' },
      { id: 6, created_at: '0001-12-31' }, { id: 7, created_at: '0099-02-28' },
      { id: 8, created_at: '2026-12-14T16:02:03.123455+1500' },
      { id: 9, created_at: 'epoch' }, { id: 10, created_at: '+infinity' },
      { id: 11, created_at: '-INFINITY' }, { id: 12, created_at: '294276-12-31 23:59:59.999999' },
    ]);
    const orderBy = [asc('created_at')];
    expect(open({ orderBy }).ids).toEqual([11, 6, 7, 9, 8, 1, 4, 5, 12, 10, 2, 3]);
    expect(open({ orderBy: [desc('created_at'), desc('id')] }).ids).toEqual([3, 2, 10, 12, 5, 4, 1, 8, 9, 7, 6, 11]);
    const match = (criterion: Omit<FilterCondition, 'id' | 'column'>, offset = 0, limit = 100) => {
      const filter = appendFilterGroups(null, [{ conditions: [{ ...criterion, column: 'created_at' }] }]);
      return open({ filter, orderBy, offset, limit });
    };
    const value = '2026-12-14T01:02:03.123456Z';
    expect(match({ operator: 'eq', value }).ids).toEqual([1, 4]);
    expect(match({ operator: 'ne', value }).ids).toEqual([11, 6, 7, 9, 8, 5, 12, 10]);
    expect(match({ operator: 'lt', value }).ids).toEqual([11, 6, 7, 9, 8]);
    expect(match({ operator: 'lte', value }).ids).toEqual([11, 6, 7, 9, 8, 1, 4]);
    expect(match({ operator: 'gt', value }).ids).toEqual([5, 12, 10]);
    expect(match({ operator: 'gte', value }, 1, 3)).toEqual({ ids: [4, 5, 12], hasMore: true });
    expect(match({ operator: 'between', value, value2: '2026-12-14 01:02:03.123457' }).ids).toEqual([1, 4, 5]);
    expect(match({ operator: 'in', values: [value, 'infinity'] }).ids).toEqual([1, 4, 10]);
    expect(match({ operator: 'notIn', values: ['1970-01-01', value, '-infinity'] }).ids).toEqual([6, 7, 8, 5, 12, 10]);
    expect(match({ operator: 'isNull', value: '无效旧值' }).ids).toEqual([2, 3]);
    expect(match({ operator: 'isNotNull' }).ids).toEqual([11, 6, 7, 9, 8, 1, 4, 5, 12, 10]);
  });

  it.each([
    ['2026-12-14 01:02:03.123456', ['2026-12-14t01:02:03.1234555z', ' 2026-12-14 01:02:03.1234565000 UTC ']],
    ['2026-12-14 01:02:03.123457', ['2026-12-14T01:02:03.123456789012345678901234567890Z']],
    ['2024-03-01', ['2024-02-29 24:00', '2024-02-29 23:59:60Z', '2024-02-29 23:59:59.9999995']],
    ['2000-02-29 01:03:00.5', ['2000-02-29 01:02:60.5', '2000-02-29T02:05:03.500000+1:2:3']],
    ['2024-01-02 00:01:02.5', ['2024-01-02 01:02.5', '2024-1-2 0:1:2.5']],
    ['2024-01-01 16:00:00', ['2024-01-02+08', '2024-01-02 00:00:00.+0800', '20240101T160000Z']],
    ['2024-01-01 18:30:00', ['2024-01-02 00:00:00+530', '2024-01-01 17:30:00-1']],
    ['294276-12-31 16:00', ['294277-01-01+08', '294276-12-31 24:00+08']],
    ['1970-01-01', ['EPOCH', '1969-12-31 08:00:01-15:59:59', '1970-01-01 00:00:00.0000005']],
  ] as const)('timestamptz 对齐 UTC 与微秒舍入 %s', (stored, values) => {
    const open = setup([{ id: 4, created_at: stored }]);
    for (const value of values) {
      const filter = appendFilterGroups(null, [{ conditions: [{ column: 'created_at', operator: 'eq', value }] }]);
      expect(open({ filter }).ids, value).toEqual(stored === '2026-12-14 01:02:03.123456' ? [1, 4] : [4]);
    }
  });

  it.each([
    ['1970-01-01America/New_York', '1970-01-01 05:00Z'],
    ['1970-01-01 00:00 Africa/Monrovia', '1970-01-01 00:44:30Z'],
    ['20261214T090203.123456ASIA/SHANGHAI', '2026-12-14 01:02:03.123456Z'],
    ['2026-12-14 06:47:03.123456\tasia/kathmandu', '2026-12-14 01:02:03.123456Z'],
    ['2024-02-29 24:00 America/Argentina/Buenos_Aires', '2024-03-01 03:00Z'],
    ['2024-02-29 23:59:59.9999995 Etc/GMT+5', '2024-03-01 05:00Z'],
    ['9999-12-31 23:59:59.999999 Etc/UTC', '9999-12-31 23:59:59.999999Z'],
    ['2018-03-11 02:30:00.000001 America/New_York', '2018-03-11 07:30:00.000001Z'],
    ['2018-11-04 01:30:00.000001 America/New_York', '2018-11-04 06:30:00.000001Z'],
    ['2024-03-10 02:59:59.9999995 America/New_York', '2024-03-10 08:00Z'],
    ['2024-03-10 02:59:60 America/New_York', '2024-03-10 07:00Z'],
    ['2024-11-03 00:59:59.9999995 America/New_York', '2024-11-03 05:00Z'],
    ['2024-11-03 00:59:60.111111 America/New_York', '2024-11-03 06:00:00.111111Z'],
    ['2024-10-06 02:15 Australia/Lord_Howe', '2024-10-05 15:45Z'],
    ['2024-04-07 01:45 Australia/Lord_Howe', '2024-04-06 15:15Z'],
    ['2024-10-27 01:30 Europe/Dublin', '2024-10-27 01:30Z'],
    ['2024-09-29 03:00 Pacific/Chatham', '2024-09-28 14:15Z'],
    ['1986-01-01 00:10 Asia/Kathmandu', '1985-12-31 18:40Z'],
    ['2011-12-30 12:34:56.000001 Pacific/Apia', '2011-12-30 22:34:56.000001Z'],
    ['2011-12-30 23:59:59.9999995 Pacific/Apia', '2011-12-31 10:00Z'],
    ['2011-12-30 24:00 Pacific/Apia', '2011-12-30 10:00Z'],
  ])('地区时间按 PostgreSQL 16 的跳变与微秒规则转换 %s', (text, utc) => {
    expect(parseDemoTimestamp(text)).toBe(parseDemoTimestamp(utc));
  });

  it('地区时间参与单值、区间、清单与分页排序，保留微秒和 SQL 空值', () => {
    const local = '2026-12-13 20:02:03.123456 America/New_York';
    const open = setup([
      { id: 4, created_at: local },
      { id: 5, created_at: '2026-12-14 09:02:03.123457 Asia/Shanghai' },
    ]);
    const match = (criterion: Omit<FilterCondition, 'id' | 'column'>) => open({
      filter: appendFilterGroups(null, [{ conditions: [{ ...criterion, column: 'created_at' }] }]),
    }).ids;
    expect(match({ operator: 'eq', value: local })).toEqual([1, 4]);
    expect(match({ operator: 'gt', value: local })).toEqual([5]);
    expect(match({ operator: 'between', value: local, value2: '2026-12-14 02:02:03.123457 Europe/Berlin' })).toEqual([1, 4, 5]);
    expect(match({ operator: 'in', values: [local, 'epoch'] })).toEqual([1, 4]);
    expect(match({ operator: 'notIn', values: [local] })).toEqual([5]);
    expect(open({ orderBy: [asc('created_at')], offset: 1, limit: 2 })).toEqual({ ids: [4, 5], hasMore: true });
    expect(() => match({ operator: 'in', values: [local, '2024-01-01 Asia/Unknown'] })).toThrow(/时间戳无效/);
  });

  it('地区时区限定在演示支持的年份，超界时可改用明确偏移', () => {
    for (const year of [1969, 10000]) {
      expect(() => parseDemoTimestamp(year + '-12-31 America/New_York')).toThrow(/1970.*9999.*偏移/);
      expect(parseDemoTimestamp(year + '-12-31 -05')).toBe(parseDemoTimestamp(year + '-12-31 05:00Z'));
    }
  });

  it('拒绝未知、歧义、POSIX 和非法地区名，不回显输入', () => {
    for (const zone of ['CST', 'EST5EDT', 'SystemV/EST5EDT', 'GMT+8', 'right/Etc/UTC', 'Etc/Unknown',
      'Europe/', 'Asia//Shanghai', 'Asia/Shanghai+08', 'Asia/Ｓhanghai', 'America/Private', '/Asia/Shanghai']) {
      expect(() => parseDemoTimestamp('2024-01-01 12:00 ' + zone)).toThrow(/^PostgreSQL 演示时间戳无效，请检查日期、时间和时区$/);
    }
  });

  it.each(['\u00a0', '\u2007', '\u3000', '\ufeff'])('时间戳拒绝非 ASCII 空白 %#', space => {
    for (const text of [
      space + '2026-12-13' + space, '2026-12-14' + space + '12:00:00',
      'epoch' + space, '2026-01-01 00:00:00' + space + '+08',
    ]) expect(() => parseDemoTimestamp(text)).toThrow(/时间戳无效/);
  });

  it('时间戳仍接受 ASCII 空白，超长小数秒和超长时区不得当成合法输入', () => {
    for (const space of [' ', '\t', '\r', '\n', ' '.repeat(180)]) {
      expect(parseDemoTimestamp(space + 'epoch' + space)).toBe(0n);
      expect(parseDemoTimestamp('1970-01-01' + space + '08:00:00' + space + '+08')).toBe(0n);
    }
    expect(() => parseDemoTimestamp('2024-01-02 03:04:05.' + '0'.repeat(200) + '12Z')).toThrow(/时间戳无效/);
    expect(() => parseDemoTimestamp('2024-01-02 03:04:05+' + '0'.repeat(160) + '08')).toThrow(/时间戳无效/);
  });

  it.each([
    ['1970-01-01 00:00:00.', 130, 'Z'],
    ['1970-01-01 00:08:00+', 129, '08'],
    ['1970-01-01T08:00:00.', 123, '+08:00'],
  ] as const)('时间戳字段容量边界 %s', (start, limit, end) => {
    expect(parseDemoTimestamp(start + '0'.repeat(limit) + end)).toBe(0n);
    expect(() => parseDemoTimestamp(start + '0'.repeat(limit + 1) + end)).toThrow(/时间戳无效/);
  });

  it('拒绝无效日历、时分秒、偏移和范围，停用及未填完时不解析条件', () => {
    const open = setup();
    const match = (criterion: Omit<FilterCondition, 'id' | 'column'>) => open({
      filter: appendFilterGroups(null, [{ conditions: [{ ...criterion, column: 'created_at' }] }]),
    });
    for (const value of [
      '', '0000-01-01', '0100-02-29', '1900-02-29', '2026-02-29', '2024-02-30', '2024-13-01', '2026-01-00',
      '2024-01-01 24:00:00.000001', '2024-01-01 23:59:60.1', '2024-01-01 01:60:00', '2024-01-01 01:02:61',
      '2024-01-01T00:00+16', '2024-01-01 00:00-10:60', '2024-01-01 00:00+01:02:60', '2024-01-01-08',
      '294276-12-31 24:00', '294276-12-31 23:59:59.9999995', '294277-01-01 08:00+08', '+epoch', '私密原文',
    ]) {
      expect(() => match({ operator: 'eq', value }), value).toThrow(/^PostgreSQL 演示时间戳无效，请检查日期、时间和时区$/);
    }
    expect(() => match({ operator: 'in', values: ['2026-12-14T01:02:03.123456Z', '错误'] })).toThrow(/时间戳无效/);
    expect(() => match({ operator: 'between', value: 'epoch', value2: '错误' })).toThrow(/时间戳无效/);
    expect(match({ operator: 'eq', value: '错误', enabled: false }).ids).toEqual([1, 2, 3]);
    expect(match({ operator: 'between', value: '错误', value2: '' }).ids).toEqual([1, 2, 3]);
  });

  const dataFilter = (criterion: Omit<FilterCondition, 'id' | 'column'>) =>
    appendFilterGroups(null, [{ conditions: [{ column: 'data', ...criterion }] }]);

  it('jsonb 区分 SQL NULL、JSON null 和字符串，键排序去重后比较所有成员', () => {
    const open = setup([
      { id: 4, data: 'null' }, { id: 5, data: '"null"' },
      { id: 6, data: '{"x":[1.00,{"foo":true,"bar":null}],"z":false}' },
      { id: 7, data: '{"__proto__":{"changed":1},"constructor":"a","prototype":false}' },
      { id: 8, data: '"😀"' }, { id: 9, data: '{"demo":0,"demo":true}' },
    ]);
    const match = (criterion: Omit<FilterCondition, 'id' | 'column'>) => open({ filter: dataFilter(criterion) }).ids;
    expect(match({ operator: 'eq', value: ' \n{ "demo": false, "\\u0064emo":true }\t' })).toEqual([1, 9]);
    expect(match({ operator: 'eq', value: '{"z":false,"x":[10e-1,{"bar":null,"foo":true}]}' })).toEqual([6]);
    expect(match({ operator: 'eq', value: '{"prototype":false,"constructor":"a","__proto__":{"changed":1.0}}' })).toEqual([7]);
    expect(Object.hasOwn(Object.prototype, 'changed')).toBe(false);
    expect(match({ operator: 'ne', value: 'null' })).toEqual([1, 2, 5, 6, 7, 8, 9]);
    expect(match({ operator: 'in', values: ['null', '"\\uD83D\\uDE00"', '{ }'] })).toEqual([2, 4, 8]);
    expect(match({ operator: 'notIn', values: ['"null"', ' { "demo": true } '] })).toEqual([2, 4, 6, 7, 8]);
    expect(match({ operator: 'isNull', value: '旧值' })).toEqual([3]);
    expect(match({ operator: 'isNotNull' })).toEqual([1, 2, 4, 5, 6, 7, 8, 9]);
  });

  it('jsonb 数字按精确十进制比较，不折叠大整数、超长尾数与非零极小值', () => {
    const open = setup([
      { id: 4, data: '9007199254740993' }, { id: 5, data: '9007199254740992' },
      { id: 6, data: '1.00000000000000001' }, { id: 7, data: '1' },
      { id: 8, data: '1e131071' }, { id: 9, data: '1e-16383' },
      { id: 10, data: '-0.00' }, { id: 11, data: '0e131072' }, { id: 12, data: '-1e-16383' },
    ]);
    expect(open({ orderBy: [asc('data')] }).ids).toEqual([12, 10, 11, 9, 7, 6, 5, 4, 8, 2, 1, 3]);
    const filter = dataFilter({ operator: 'in', values: ['90071992547409930e-1', '1.000000000000000010', '10e131070', '0.1e-16382'] });
    expect(open({ filter, orderBy: [desc('data')] }).ids).toEqual([8, 4, 6, 9]);
  });

  it('jsonb 根空数组在 null 之前，嵌套空数组在布尔值之后，键按长度归位再逐字节比较', () => {
    const pre = ['null', '""', '"é"', '"中"', '"\\ue000"', '"𐀀"', '-1', '0', '1', 'false', 'true'];
    const post = ['[null]', '[true]', '[null,null]', '{}', '{"a":0}', '{"aaaa":0}', '{"b":-1}',
      '{"1":1,"222":2}', '{"a":0,"aa":1}', '{"ab":false,"b":0}'];
    const nested = [...pre, '[]', ...post];
    for (const values of [
      ['[]', ...pre, ...post], nested.map(item => '[' + item + ']'), nested.map(item => '{"v":' + item + '}'),
    ]) {
      const open = setup(values.map((data, i) => ({ id: values.length + 3 - i, data })));
      const filter = appendFilterGroups(null, [{ conditions: [{ column: 'id', operator: 'gte', value: '4' }] }]);
      const ids = values.map((_, i) => values.length + 3 - i);
      expect(open({ filter, orderBy: [asc('data')] }).ids).toEqual(ids);
      expect(open({ filter, orderBy: [desc('data')], offset: 3, limit: 12 }))
        .toEqual({ ids: ids.toReversed().slice(3, 15), hasMore: true });
    }
  });

  it('无效 jsonb 在清单首项已匹配和重复键被覆盖时也不能放过或回显', () => {
    const open = setup();
    for (const value of [
      '', '私密原文', '[true,]', '[1 2]', '[00]', '{\u00a0}', '1_0', '0x1', '+1', '1.', '1e', 'NaN', 'Infinity',
      '"\\z"', '"\\uD800"', '"\\uDC00"', '"\\u0000"', '{"\\u0000":1}', '{"a":1,"\\uDFFF":0}', '"原文\0"',
      '{"v":"\\ud800","v":1}', '{"v":"\\u0000","v":1}', '{"v":1e131072,"v":1}', '0.00e-16382', '1e-16384',
    ]) {
      const filter = dataFilter({ operator: 'in', values: ['{"demo":true}', value] });
      expect(() => open({ filter }), value).toThrow(/^PostgreSQL 演示 jsonb 输入无效，请检查格式、字符和数值范围$/);
    }
    expect(open({ filter: dataFilter({ operator: 'eq', value: '错误', enabled: false }) }).ids).toEqual([1, 2, 3]);
    for (const operator of ['contains', 'gt'] as const) {
      expect(() => open({ filter: dataFilter({ operator, value: 'null' }) })).toThrow(/筛选无效/);
    }
  });

  it('极深、超长和过多成员的 jsonb 输入受控拒绝，后续查询仍可用', () => {
    const open = setup();
    for (const value of [
      '['.repeat(10000) + '0' + ']'.repeat(10000), '"' + 'x'.repeat(2 ** 21) + '"', '[' + '0,'.repeat(100000) + '0]',
    ]) {
      expect(() => open({ filter: dataFilter({ operator: 'eq', value }) })).toThrow(/jsonb 输入过大或嵌套过深/);
    }
    expect(open({ filter: dataFilter({ operator: 'eq', value: '{ }' }) }).ids).toEqual([2]);
  });

  it('text 按 UTF-8 字节比较，bytea 区分前缀、无符号字节和空串', () => {
    const open = setup([
      { id: 4, note: '🌙', bytes: Uint8Array.of(0, 255, 0) },
      { id: 5, note: '\ue000', bytes: Uint8Array.of(0, 10) },
      { id: 6, note: 'Z', bytes: Uint8Array.of(0, 2) },
      { id: 7, note: 'a', bytes: Uint8Array.of(255) },
      { id: 8, note: 'aa', bytes: Uint8Array.of(127) },
    ]);
    expect(open({ orderBy: [asc('note')] }).ids).toEqual([2, 6, 7, 8, 1, 5, 4, 3]);
    expect(open({ orderBy: [asc('bytes')] }).ids).toEqual([2, 6, 5, 1, 4, 8, 7, 3]);
  });

  it('bytea 文本与原始字节按同一字节序比较，空串、同值、分页和 NULL 互不混淆', () => {
    const open = setup([
      { id: 4, bytes: '\\000\\377' }, { id: 5, bytes: '\\x00 02' }, { id: 6, bytes: '00ff' },
      { id: 7, bytes: '\\\\' }, { id: 8, bytes: '🍏' }, { id: 9, bytes: Uint8Array.of(255) },
      { id: 10, bytes: '\\x' },
    ]);
    expect(open({ orderBy: [asc('bytes')] }).ids).toEqual([2, 10, 5, 1, 4, 6, 7, 8, 9, 3]);
    expect(open({ orderBy: [desc('bytes'), desc('id')], offset: 4, limit: 4 }))
      .toEqual({ ids: [6, 4, 1, 5], hasMore: true });
    const match = (value: string) => open({
      filter: appendFilterGroups(null, [{ conditions: [{ column: 'bytes', operator: 'eq', value }] }]),
    }).ids;
    expect(match('\\x00ff')).toEqual([1, 4]);
    expect(match('00ff')).toEqual([6]);
    expect(match('\\134')).toEqual([7]);
    expect(match('\\xF0 9F 8D 8F')).toEqual([8]);
    expect(match('')).toEqual([2, 10]);
  });

  it('bytea 接受全部 256 个八进制字节以及混合 UTF-8 和反斜杠转义', () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const open = setup([{ id: 4, bytes }, { id: 5, bytes: new TextEncoder().encode('foo\\bar中文') }]);
    const match = (value: string) => open({
      filter: appendFilterGroups(null, [{ conditions: [{ column: 'bytes', operator: 'eq', value }] }]),
    }).ids;
    expect(match(Array.from(bytes, byte => '\\' + byte.toString(8).padStart(3, '0')).join(''))).toEqual([4]);
    expect(match('\\x ' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('\r\n\t') + ' ')).toEqual([4]);
    expect(match('foo\\\\bar中文')).toEqual([5]);
    expect(match('foo\\134bar\\344\\270\\255\\346\\226\\207')).toEqual([5]);
  });

  it('筛选后按多键排序再分页，空页与末页准确报告剩余行', () => {
    const open = setup([{ id: 9, amount: '4' }, { id: 6, amount: '4' }, { id: 4, amount: '-1' }]);
    const filter = appendFilterGroups(null, [{ conditions: [{ column: 'amount', operator: 'gte', value: '0' }] }]);
    const page = (offset: number, limit: number) => open({ filter, orderBy: [asc('amount'), desc('id')], offset, limit });
    expect(page(0, 0)).toEqual({ ids: [], hasMore: true });
    expect(page(0, 2)).toEqual({ ids: [9, 6], hasMore: true });
    expect(page(2, 2)).toEqual({ ids: [2, 1], hasMore: false });
    expect(page(4, 2)).toEqual({ ids: [], hasMore: false });
    expect(page(-1, 1)).toEqual({ ids: [9], hasMore: true });
    expect(page(0, -1)).toEqual({ ids: [], hasMore: true });
  });

  it('无效列或方向不会退化为主键排序，即便查询没有匹配行', () => {
    const open = setup();
    const filter = appendFilterGroups(null, [{ conditions: [{ column: 'id', operator: 'eq', value: '99' }] }]);
    expect(() => open({ orderBy: [asc('missing')], filter })).toThrow('排序列或方向无效');
    expect(() => open({ orderBy: [{ column: 'id', direction: 'wrong' as 'ASC' }] })).toThrow('排序列或方向无效');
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
        sql: '"bytes" = $1', params: [expected], preview: "WHERE \"bytes\" = E'\\" + expected + "'",
      });
      expect(ids(filter)).toEqual([equal]);
      const history = new DataNavigation();
      history.record({ id: 'pg', sorts: [], filter }, columns);
      // 完整筛选器切换运算符会移除 exactValue，保留输入框里的文字。
      const edited = model({ operator: 'ne', value: plan.value });
      history.record({ id: 'pg', sorts: [], filter: edited }, columns);
      expect(buildWhere(edited, { dialect: 'postgresql', columns })).toMatchObject({
        sql: '"bytes" <> $1', params: [expected], preview: "WHERE \"bytes\" <> E'\\" + expected + "'",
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

  it('十六进制和传统转义只按解码后的内容比较，否定运算仍排除 SQL NULL', () => {
    expect(ids(model({ operator: 'eq', value: '\\x 00 \n\tFF\r' }))).toEqual([1]);
    expect(ids(model({ operator: 'ne', value: '\\000\\377' }))).toEqual([2]);
    expect(ids(model({ operator: 'in', values: ['\\x ', '\\000\\377'] }))).toEqual([1, 2]);
    expect(ids(model({ operator: 'notIn', values: ['00ff', '\\x00 ff'] }))).toEqual([2]);
    expect(ids(model({ operator: 'eq', value: '', exactValue: 'hex' }))).toEqual([2]);
    expect(ids(model({ operator: 'isNotNull', value: '\\q' }))).toEqual([1, 2]);
    expect(ids(model({ operator: 'eq', value: '\\q', enabled: false }))).toEqual([1, 2, 3]);
  });

  it('无效字节串明确拒绝且不回显，显式十六进制和允许的操作符与正式查询一致', () => {
    for (const value of [
      '\\', '\\X00FF', '\\q', '\\40', '\\400', '\\308', '\\389', '\\x0', '\\x0 0',
      '\\x00\vff', '\\x00\fff', '\\x00\u00a0ff', '\\xGG', '\0', '\uD808', '私密内容\\invalid',
    ]) {
      expect(() => ids(model({ operator: 'eq', value }))).toThrow(/^PostgreSQL 演示 bytea 输入无效$/);
    }
    for (const invalid of [
      model({ operator: 'eq', value: '00 ff', exactValue: 'hex' }),
      model({ operator: 'gt', value: '\\x00' }),
      model({ operator: 'contains', value: 'foo' }),
    ]) {
      expect(() => buildWhere(invalid, { dialect: 'postgresql', columns })).toThrow();
      expect(() => ids(invalid)).toThrow();
    }
    expect(ids(model({ operator: 'eq', value: '\\x00ff' }))).toEqual([1]);
  });

  it('清单后置的错误项即使命中首项或演示表为空也必须报错', () => {
    const filter = model({ operator: 'in', values: ['\\x00ff', '', '\\x0'] });
    expect(() => ids(filter)).toThrow(/bytea 输入无效/);
    const writable = postgresDemo(() => ({ ...config, readOnly: false }));
    const connId = config.id;
    writable.connect(connId);
    const plan = writable.prepare({
      mode: 'grid', connId, target, edits: [], inserts: [],
      deletes: [1, 2, 3].map(id => ({ rowId: String(id), locate: 'pk', locateValues: [id] })),
    });
    expect(writable.confirm(plan.planId!).committed).toBe(true);
    expect(writable.openTable({ connId, target }).rowCount).toBe(0);
    expect(() => writable.openTable({ connId, target, filter })).toThrow(/bytea 输入无效/);
    const timeFilter = appendFilterGroups(null, [{ conditions: [
      { column: 'created_at', operator: 'notIn', values: ['epoch', '2023-02-29'] },
    ] }]);
    expect(() => writable.openTable({ connId, target, filter: timeFilter })).toThrow(/时间戳无效/);
    const dataFilter = appendFilterGroups(null, [{ conditions: [
      { column: 'data', operator: 'notIn', values: ['null', '{"v":1e131072,"v":1}'] },
    ] }]);
    expect(() => writable.openTable({ connId, target, filter: dataFilter })).toThrow(/jsonb 输入无效/);
  });

  it('二进制列的文字或 NULL 草稿按当前值处理，提示不暴露输入', () => {
    expect(planCellFilterValue('\\x00ff', true)).toEqual({ ok: true, value: '\\x00ff', label: '(二进制)' });
    expect(planCellFilterValue(null, true)).toEqual({ ok: true, value: null, label: null });
  });

  it('快筛只编码当前视图范围，详情预览上限保持 2048 字节', () => {
    expect(HEX_PREVIEW_BYTES).toBe(2048);
    const part = new Uint8Array([1, 0, 255, 2]).subarray(1, 3);
    expect(planCellFilterValue(part)).toMatchObject({ ok: true, value: '\\x00ff' });
    const atLimit = planCellFilterValue(new Uint8Array(HEX_PREVIEW_BYTES));
    expect(atLimit).toMatchObject({ ok: true, value: '\\x' + '00'.repeat(HEX_PREVIEW_BYTES) });
  });

  it.each([2049, 65535, 65536])('%i 字节保留视图的尾字节、编辑前后绑定和完整历史', length => {
    const view = new Uint8Array(length + 4).fill(255).subarray(2, length + 2);
    for (let i = 0; i < length; i++) view[i] = i & 255;
    view[length - 1] = 3;
    const expected = '\\x' + Buffer.from(view).toString('hex');
    const plan = planCellFilterValue(view, true);
    if (!plan.ok || plan.value === null) throw new Error('快筛拒绝了可完整绑定的值');
    expect(plan.value).toBe(expected);
    expect(plan.label).toBe('(二进制 ' + length + ' B)');
    expect(isHexTruncated(view)).toBe(true);
    expect(toHexText(view)).toBe(toHexText(view.subarray(0, 2048)));
    view[length - 1] = 4;
    expect(planCellFilterValue(view)).toMatchObject({ ok: true, value: expected.slice(0, -2) + '04' });

    const history = new DataNavigation();
    for (const operator of ['eq', 'ne'] as const) {
      const filter = model({ operator, value: plan.value, exactValue: operator === 'eq' ? 'literal' : undefined });
      const op = operator === 'eq' ? '=' : '<>';
      const built = buildWhere(filter, { dialect: 'postgresql', columns });
      expect(built).toEqual({
        sql: '"bytes" ' + op + ' $1', params: [expected], preview: 'WHERE "bytes" ' + op + " E'\\" + expected + "'",
      });
      history.record({ id: 'pg', sorts: [], filter }, columns);
      expect(history.current.filterLabel).toBe(built.preview);
    }
    expect(history.restore(history.target(-1)!)).toBe(true);
    expect(history.current.filter!.groups[0].conditions[0]).toMatchObject({ operator: 'eq', value: expected });
    expect(history.filters('pg')[0].model.groups[0].conditions[0]).toMatchObject({ operator: 'ne', value: expected });
  });

  it('从 65537 字节起在读取内容前拒绝，原因只含长度和上限', () => {
    const bytes = new Uint8Array(65537).fill(255);
    const tooBig = planCellFilterValue(bytes);
    expect(tooBig).toEqual({ ok: false, reason: '二进制值有 65537 字节，超过快筛上限 65536 字节，无法完整筛选' });
    expect(JSON.stringify(tooBig)).not.toContain('ff');
    const unreadable = new Proxy(bytes, {
      get(target, key) {
        if (key === 'byteLength') return target.byteLength;
        throw new Error('超过上限不应访问字节内容');
      },
    });
    expect(planCellFilterValue(unreadable, true)).toEqual(tooBig);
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

  it('未标记组保留原有优先级，跨组快筛约束所有 OR 分支并可反复切换连接方式', () => {
    const original: FilterModel = { groups: [
      { id: 'a', logic: 'AND', conditions: [eq(1)] },
      { id: 'b', logic: 'AND', join: 'AND', conditions: [eq(2)] },
    ] };
    const model = planColumnQuickFilter(original, 'note', 'in', "'',NULL").build('apply')!;
    expect(evaluate(model.groups).ids).toEqual([]);
    model.groups[1].join = 'OR';
    expect(evaluate(model.groups)).toEqual({
      sql: '("id" = $1 OR "id" = $2) AND ("note" IN ($3) OR "note" IS NULL)', ids: [2],
    });
    model.groups[2].join = 'OR';
    expect(evaluate(model.groups).ids).toEqual([1, 2, 3]);
    model.groups[2].join = 'AND';
    expect(evaluate(model.groups).ids).toEqual([2]);
    delete model.groups[2].joinAllPrevious;
    expect(evaluate(model.groups)).toEqual({
      sql: '"id" = $1 OR "id" = $2 AND ("note" IN ($3) OR "note" IS NULL)', ids: [1, 2],
    });
  });

  it('快筛后追加手工 OR 再快筛，只在新出现的 OR 外补括号', () => {
    const original: FilterModel = { groups: [
      { id: 'a', logic: 'AND', conditions: [eq(1)] },
      { id: 'b', logic: 'AND', join: 'OR', conditions: [eq(2)] },
    ] };
    const first = planColumnQuickFilter(original, 'note', 'eq', "''").build('apply')!;
    const extra = appendFilterGroups(first, [{ join: 'OR', conditions: [{ column: 'id', operator: 'eq', value: '3' }] }]);
    const final = planColumnQuickFilter(extra, 'note', 'isNull', '').build('apply')!;
    expect(evaluate(final.groups)).toEqual({
      sql: '(("id" = $1 OR "id" = $2) AND "note" = $3 OR "id" = $4) AND "note" IS NULL', ids: [3],
    });
    final.groups[2].conditions[0].enabled = false;
    expect(evaluate(final.groups)).toEqual({
      sql: '("id" = $1 OR "id" = $2 OR "id" = $3) AND "note" IS NULL', ids: [3],
    });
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

describe('PostgreSQL 演示多值与文本筛选', () => {
  const target = { database: 'demo', schema: 'public', table: 'orders' };
  function setup() {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const demo = postgresDemo(() => config);
    const connId = config.id;
    demo.connect(connId);
    function evaluate(filter: FilterModel) {
      const { payload, table } = demo.openTable({ connId, target, filter });
      const view = new ColumnarReader(payload);
      return {
        ...buildWhere(filter, { dialect: 'postgresql', columns: table.columns }),
        ids: Array.from({ length: view.rowCount }, (_, i) => view.decodeCell(i, 0)),
      };
    }
    return {
      evaluate,
      match: (condition: Omit<FilterCondition, 'id' | 'column'>, column = 'note') =>
        evaluate(appendFilterGroups(null, [{ conditions: [{ column, ...condition }] }])),
      replaceNote(newValue: string) {
        const plan = demo.prepare({
          mode: 'grid', connId, target, inserts: [], deletes: [],
          edits: [{ rowId: '0', column: 'note', oldValue: 'public 示例', newValue, locate: 'pk', locateValues: [1] }],
        });
        expect(demo.confirm(plan.planId!).committed).toBe(true);
      },
    };
  }

  it('列头多值快筛拆出 NULL，正向取并集，反向取交集', () => {
    const { evaluate } = setup();
    const plan = planInValues(splitInInput('public 示例,NULL'));
    const quick = (negative: boolean) => evaluate(appendFilterGroups(null, buildInGroups('note', plan, negative).groups));
    expect(quick(false)).toMatchObject({ sql: '("note" IN ($1) OR "note" IS NULL)', params: ['public 示例'], ids: [1, 3] });
    expect(quick(true)).toMatchObject({ sql: '("note" NOT IN ($1) AND "note" IS NOT NULL)', params: ['public 示例'], ids: [2] });
  });

  it('完整筛选器区分空串、文本 NULL 与数据库 NULL，排除也不误选空值', () => {
    const { match, replaceNote } = setup();
    replaceNote('NULL');
    expect(match({ operator: 'in', values: ['NULL'] }).ids).toEqual([1]);
    expect(match({ operator: 'notIn', values: ['NULL'] }).ids).toEqual([2]);
    expect(match({ operator: 'in', values: ['NULL', ''] }).ids).toEqual([1, 2]);
    expect(match({ operator: 'in', values: [] }).ids).toEqual([1, 2, 3]);
    expect(match({ operator: 'notIn', values: [''], enabled: false }).ids).toEqual([1, 2, 3]);
  });

  it.each([
    ['gt', '>', '', [1]], ['gt', '>', 'Z', [1]], ['gt', '>', 'public 示例', []],
    ['gte', '>=', '', [1, 2]], ['gte', '>=', 'public 示例', [1]],
    ['lt', '<', '', []], ['lt', '<', 'public 示例', [2]],
    ['lte', '<=', '', [2]], ['lte', '<=', 'public 示例', [1, 2]],
  ] as const)('文本 %s 比较 %s %j 保留空串，排除 SQL NULL', (operator, op, value, ids) => {
    const { match } = setup();
    expect(match({ operator, value })).toMatchObject({ sql: '"note" ' + op + ' $1', params: [value], ids });
  });

  it('按 C 排序比较 BMP 与补充平面字符，闭区间不交换反向端点', () => {
    const { match, replaceNote } = setup();
    // UTF-16 代理对首项小于 U+E000，但 U+10000 对应的 UTF-8 字节排在它之后。
    const lower = '\ue000', upper = '\u{10000}';
    replaceNote(upper);
    expect(match({ operator: 'gt', value: lower }).ids).toEqual([1]);
    expect(match({ operator: 'lte', value: lower }).ids).toEqual([2]);
    expect(match({ operator: 'between', value: lower, value2: upper })).toMatchObject({
      sql: '"note" BETWEEN $1 AND $2', params: [lower, upper], ids: [1],
    });
    expect(match({ operator: 'between', value: upper, value2: upper }).ids).toEqual([1]);
    expect(match({ operator: 'between', value: upper, value2: lower }).ids).toEqual([]);
  });

  it('比较保留前后空格、换行和组合字符，不进行修剪或规范化', () => {
    const { match, replaceNote } = setup();
    const note = ' e\u0301\n ';
    replaceNote(note);
    expect(match({ operator: 'lt', value: ' é' }).ids).toEqual([1, 2]);
    expect(match({ operator: 'gt', value: note.slice(0, -1) }).ids).toEqual([1]);
    expect(match({ operator: 'lte', value: note.slice(0, -1) }).ids).toEqual([2]);
    expect(match({ operator: 'between', value: note, value2: note + ' ' })).toMatchObject({
      ids: [1], params: [note, note + ' '],
    });
  });

  it('未填完区间及停用比较不参与筛选，启用后与 LIKE 和 IN 共用原条件', () => {
    const { match, evaluate } = setup();
    for (const [value, value2] of [['', 'a'], ['a', '']]) {
      expect(match({ operator: 'between', value, value2 })).toMatchObject({ ids: [1, 2, 3], sql: '', params: [] });
    }
    const filter = appendFilterGroups(null, [{ conditions: [
      { column: 'note', operator: 'gt', value: '', enabled: false },
      { column: 'note', operator: 'in', values: ['', 'public 示例'] },
      { column: 'note', operator: 'notContains', value: '%' },
    ] }]);
    expect(evaluate(filter)).toMatchObject({ ids: [1, 2], params: ['', 'public 示例', '%\\%%'] });
    filter.groups[0].conditions[0].enabled = true;
    expect(evaluate(filter)).toMatchObject({ ids: [1], params: ['', '', 'public 示例', '%\\%%'] });
  });

  it('bytea 多值逐项沿用等值语义，分开普通文本、十六进制、零字节和 NULL', () => {
    const { match } = setup();
    expect(match({ operator: 'in', values: ['00ff', '0,255'] }, 'bytes').ids).toEqual([]);
    expect(match({ operator: 'in', values: ['00ff', '\\x00FF'] }, 'bytes').ids).toEqual([1]);
    expect(match({ operator: 'in', values: ['\\x00ff', '\\x'] }, 'bytes').ids).toEqual([1, 2]);
    expect(match({ operator: 'notIn', values: ['\\x'] }, 'bytes').ids).toEqual([1]);
    expect(match({ operator: 'notIn', values: ['\\x00ff'] }, 'bytes').ids).toEqual([2]);
  });

  it('前后缀和排除包含区分大小写，空模式只接受非 NULL 文本', () => {
    const { match } = setup();
    expect(match({ operator: 'startsWith', value: 'pub' }).ids).toEqual([1]);
    expect(match({ operator: 'startsWith', value: 'Pub' }).ids).toEqual([]);
    expect(match({ operator: 'endsWith', value: '示例' }).ids).toEqual([1]);
    expect(match({ operator: 'notContains', value: '示例' }).ids).toEqual([2]);
    expect(match({ operator: 'startsWith', value: '' }).ids).toEqual([1, 2]);
    expect(match({ operator: 'endsWith', value: '' }).ids).toEqual([1, 2]);
    expect(match({ operator: 'notContains', value: '' }).ids).toEqual([]);
  });

  it('真实编译转义的百分号、下划线与反斜杠在演示中逐字匹配', () => {
    const { match, replaceNote } = setup();
    const token = '%_\\';
    expect(match({ operator: 'notContains', value: '%' }).ids).toEqual([1, 2]);
    expect(match({ operator: 'endsWith', value: '_' }).ids).toEqual([]);
    replaceNote(token + "O'Reilly" + token);
    const escaped = '\\%\\_\\\\';
    expect(match({ operator: 'startsWith', value: token })).toMatchObject({ params: [escaped + '%'], ids: [1] });
    expect(match({ operator: 'endsWith', value: token })).toMatchObject({ params: ['%' + escaped], ids: [1] });
    expect(match({ operator: 'notContains', value: token })).toMatchObject({ params: ['%' + escaped + '%'], ids: [2] });
    expect(match({ operator: 'contains', value: "O'Reilly" }).ids).toEqual([1]);
  });
});

describe('PostgreSQL 演示按列类型精确筛选数字', () => {
  function setup() {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const connId = config.id;
    const target = { database: 'demo', schema: 'public', table: 'orders' };
    const demo = postgresDemo(() => config);
    demo.connect(connId);
    const match = (criterion: Omit<FilterCondition, 'id' | 'column'>, column = 'amount') => {
      const filter = appendFilterGroups(null, [{ conditions: [{ ...criterion, column }] }]);
      const { payload, table } = demo.openTable({ connId, target, filter });
      const view = new ColumnarReader(payload);
      return {
        ...buildWhere(filter, { dialect: 'postgresql', columns: table.columns }),
        ids: Array.from({ length: view.rowCount }, (_, row) => view.decodeCell(row, 0)),
      };
    };
    const replace = (newValue: string) => {
      const plan = demo.prepare({
        connId, mode: 'grid', target, inserts: [], deletes: [],
        edits: [{ rowId: '0', column: 'amount', locate: 'pk', locateValues: [1], oldValue: '9007199254740993.01', newValue }],
      });
      expect(demo.confirm(plan.planId!).committed).toBe(true);
    };
    return { match, replace };
  }

  it.each(['21.02000', '+021.0200', '2102e-2', '2.102E+1', ' +.21020e2 ', '2_1.0_2'])(
    'numeric 按值匹配 %s，保留编译参数原文及 NULL 语义', value => {
      const { match } = setup();
      expect(match({ operator: 'eq', value })).toMatchObject({ ids: [2], sql: '"amount" = $1', params: [value] });
      expect(match({ operator: 'ne', value }).ids).toEqual([1]);
      expect(match({ operator: 'in', values: [value, '9.00719925474099301e15'] }).ids).toEqual([1, 2]);
      expect(match({ operator: 'notIn', values: [value, '-0.00'] }).ids).toEqual([1]);
    },
  );

  it('大于 2^53 与长小数的相邻值不合并，区间两端均包含且不交换反向端点', () => {
    const { match } = setup();
    expect(match({ operator: 'eq', value: '9007199254740993.00' }).ids).toEqual([]);
    expect(match({ operator: 'gt', value: '9007199254740993.009999999999999' }).ids).toEqual([1]);
    expect(match({ operator: 'gte', value: '9.00719925474099301e15' }).ids).toEqual([1]);
    expect(match({ operator: 'lt', value: '21.02000000000000000000001' }).ids).toEqual([2]);
    expect(match({ operator: 'lte', value: '21.019999999999999999999' }).ids).toEqual([]);
    expect(match({ operator: 'between', value: '+21.020', value2: '9007199254740993.01' })).toMatchObject({
      ids: [1, 2], sql: '"amount" BETWEEN $1 AND $2', params: ['+21.020', '9007199254740993.01'],
    });
    expect(match({ operator: 'between', value: '1e20', value2: '-12' }).ids).toEqual([]);
  });

  it('PostgreSQL 特殊值满足 -Infinity < 负数 < 0 < Infinity < NaN，NaN 等于自身', () => {
    const { match, replace } = setup();
    replace('NaN');
    expect(match({ operator: 'gt', value: '+inf' }).ids).toEqual([1]);
    expect(match({ operator: 'eq', value: 'nAn' }).ids).toEqual([1]);
    expect(match({ operator: 'ne', value: 'nan' }).ids).toEqual([2]);
    expect(match({ operator: 'between', value: '-Infinity', value2: 'Infinity' }).ids).toEqual([2]);
    const negative = setup();
    negative.replace('-.002');
    expect(negative.match({ operator: 'gt', value: '-0.00201' }).ids).toEqual([1, 2]);
    expect(negative.match({ operator: 'lt', value: '-0.00199' }).ids).toEqual([1]);
    const zero = setup();
    zero.replace('-0.000');
    expect(zero.match({ operator: 'eq', value: '+0' }).ids).toEqual([1]);
    expect(zero.match({ operator: 'lt', value: '-0' }).ids).toEqual([]);
  });

  it('int4 使用十进制或 PG 16 进制前缀，接受上下界但拒绝指数和越界', () => {
    const { match } = setup();
    for (const value of ['002', '+2', '\t0002\n', '0x_2', '0b10', '0o2', '0_2']) {
      expect(match({ operator: 'eq', value }, 'id').ids).toEqual([2]);
    }
    expect(match({ operator: 'between', value: '-0x80000000', value2: '2147483647' }, 'id').ids).toEqual([1, 2, 3]);
    expect(match({ operator: 'gte', value: '+02' }, 'id').ids).toEqual([2, 3]);
    expect(match({ operator: 'notIn', values: ['0b10', '0x3'] }, 'id').ids).toEqual([1]);
    for (const value of ['1.0', '1e0', 'NaN', 'Inf', '-2147483649', '2147483648', '0x80000000', '0o8', '0b2']) {
      expect(() => match({ operator: 'eq', value }, 'id'), value).toThrow(/integer/);
    }
  });

  it('numeric 按 PG 位数和指数上下界校验，超大指数不展开', () => {
    const { match } = setup();
    for (const value of ['1e131071', '1e+1_0', '0x_15', '1.e2', '.2E+1', '1e-16383', '0e1073741823']) {
      expect(match({ operator: 'eq', value }).ids).toEqual([]);
    }
    for (const value of ['', ' ', 'NULL', '1.e', '1.2.3', '+NaN', '-NaN', '0xA.1', '1._0', '0__0', '1e_2',
      '\u00a021.02\u00a0', '0e-16384', '1.0e-16383', '1e131072', '0e1073741824', '1e' + '9'.repeat(10000)]) {
      expect(() => match({ operator: 'eq', value }), value.slice(0, 40)).toThrow(/numeric/);
    }
  });

  it('清单全部元素和第二端点先校验，停用及未完成条件跳过', () => {
    const { match } = setup();
    for (const operator of ['in', 'notIn'] as const) {
      expect(() => match({ operator, values: ['9007199254740993.01', '21.02', 'abc'] })).toThrow(/numeric/);
    }
    expect(() => match({ operator: 'between', value: '1e20', value2: 'abc' })).toThrow(/numeric/);
    expect(match({ operator: 'between', value: 'abc', value2: '' }).ids).toEqual([1, 2, 3]);
    expect(match({ operator: 'eq', value: 'abc', enabled: false }).ids).toEqual([1, 2, 3]);
    expect(match({ operator: 'isNull' }).ids).toEqual([3]);
    expect(match({ operator: 'isNotNull' }).ids).toEqual([1, 2]);
  });
});
