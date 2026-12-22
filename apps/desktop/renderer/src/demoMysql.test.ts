import { describe, expect, it } from 'vitest';
import { buildWhere, enumOptions, filterByCellValue } from '@dbstudio/core-filter';
import { ColumnarReader } from '@dbstudio/core-ipc-codec';
import type { OpenTableRequest } from '@dbstudio/shared-ipc';
import { pickBackend } from './backend';
import { DEMO_TABLE_META, DEMO_WIDE_TABLE_META, demoIdRange, demoStatusRows } from './demoData';

const backend = pickBackend();
const desc = { column: 'id', direction: 'DESC' } as const;
const asc = { column: 'id', direction: 'ASC' } as const;

async function open(request: Partial<OpenTableRequest> = {}) {
  const result = await backend.queryOpenTable({
    connId: 'c1', database: 'order_db', table: 'order', limit: 4, ...request,
  });
  const reader = new ColumnarReader(result.payload);
  expect(result.rowCount).toBe(reader.rowCount);
  expect(result.affectedRows).toBe(reader.rowCount);
  expect(result.truncated).toBe(false);
  const ids = Array.from({ length: reader.rowCount }, (_, i) => reader.decodeCell(i, 0));
  return { reader, ids, hasMore: result.hasMore };
}

describe('MySQL 演示表按第一排序列 id 的全局顺序分页', () => {
  it('从默认到升序、降序再取消排序，扩大加载量仍从同一行开始', async () => {
    expect((await open()).ids).toEqual([1, 2, 3, 4]);
    expect((await open({ orderBy: [asc] })).ids).toEqual([1, 2, 3, 4]);
    const first = await open({ orderBy: [desc], limit: undefined });
    const more = await open({ orderBy: [desc], limit: 6000 });
    expect(first.ids).toHaveLength(3000);
    expect(first.ids.slice(0, 4)).toEqual([12450000, 12449999, 12449998, 12449997]);
    expect(more.ids).toEqual(Array.from({ length: 6000 }, (_, i) => 12450000 - i));
    expect(more.ids.slice(0, 3000)).toEqual(first.ids);
    expect(more.reader.decodeRowRange(0, 3000)).toEqual(first.reader.decodeRowRange(0, 3000));
    expect(first.hasMore && more.hasMore).toBe(true);
    expect((await open({ orderBy: [] })).ids).toEqual([1, 2, 3, 4]);
  });

  it.each([
    ['order_db', 'order', 12_450_000],
    ['order_db', 'user', 320_000],
    ['order_db', 'order_item', 88_000_000],
    ['order_db', 'wide_metrics', 2000],
    ['log_db', 'access_log', 5_400_000],
  ] as const)('%s.%s 的中间页、末页与空页按全表行数计算，所有列按原行取值', async (database, table, total) => {
    const request = { database, table, orderBy: [desc] };
    const offset = Math.floor(total / 2) + 19;
    const middle = await open({ ...request, offset });
    expect(middle.ids).toEqual([total - offset, total - offset - 1, total - offset - 2, total - offset - 3]);
    expect(middle.hasMore).toBe(true);
    const forward = await open({ database, table, offset: total - offset - 4 });
    for (let i = 0; i < 4; i++) expect(middle.reader.decodeRow(i)).toEqual(forward.reader.decodeRow(3 - i));
    const last = await open({ ...request, offset: total - 2 });
    expect(last.ids).toEqual([2, 1]);
    expect(last.hasMore).toBe(false);
    expect((await open({ ...request, offset: total - 4 })).hasMore).toBe(false);
    const meta = table === 'wide_metrics' ? DEMO_WIDE_TABLE_META : DEMO_TABLE_META;
    for (const skip of [total, total + 73]) {
      const empty = await open({ ...request, offset: skip });
      expect(empty.ids).toEqual([]);
      expect(empty.hasMore).toBe(false);
      expect(empty.reader.payload.columns.map(c => c.name)).toEqual(meta.columns.map(c => c.name));
    }
    const zero = await open({ ...request, limit: 0 });
    expect(zero.ids).toEqual([]);
    expect(zero.hasMore).toBe(true);
    expect(zero.reader.columnCount).toBe(meta.columns.length);
  });

  it('按原始行号生成每个字段，NULL、空串和微秒均保留', async () => {
    const offset = 12_450_000 - 18;
    const page = await open({ orderBy: [desc], offset, limit: 18 });
    expect(page.reader.decodeRow(17)).toEqual([1, 'NO100000', 1000, null, 'paid', '2026-09-01 15:04:05.000000', null]);
    // 页内含末位为零的定点数，列式编码会为整列保留字符串。
    expect(page.reader.decodeRow(12)).toEqual([6, 'NO100005', 1005, '1.85', 'refunded', '2026-09-06 15:04:05.000005', '']);
    expect(page.reader.decodeCell(0, 6)).toBeNull();
    const forward = await open({ limit: 18 });
    expect(page.reader.decodeRowRange(0, 18)).toEqual(forward.reader.decodeRowRange(0, 18).reverse());
    const next = await open({ orderBy: [desc], offset: offset + 7, limit: 20 });
    expect(next.ids).toEqual(page.ids.slice(7));
    expect(next.hasMore).toBe(false);
  });

  it('首键 id 已唯一时忽略后续方向，首键为其他列时不误套用 id 降序', async () => {
    const status = { column: 'status', direction: 'ASC' } as const;
    expect((await open({ orderBy: [desc, status, asc] })).ids).toEqual([12450000, 12449999, 12449998, 12449997]);
    expect((await open({ orderBy: [asc, desc] })).ids).toEqual([1, 2, 3, 4]);
    // status 的枚举声明以 paid 开始，不能误选全表 id 最大的 refunded 记录。
    const byStatus = await open({ orderBy: [status, desc] });
    expect(byStatus.reader.decodeCell(0, 4)).toBe('paid');
    expect(byStatus.ids[0]).not.toBe(12450000);
  });

  it('按订单号查明细只对命中记录分页，不偏移到整张表的末行', async () => {
    const request = { table: 'order_item', where: '`order_no` = ?', whereParams: ['NO100123'], orderBy: [desc] };
    const one = await open(request);
    expect(one.ids).toEqual([124]);
    expect(one.reader.decodeCell(0, 1)).toBe('NO100123');
    expect(one.hasMore).toBe(false);
    expect((await open({ ...request, offset: 1 })).ids).toEqual([]);
    expect((await open({ ...request, whereParams: ['missing'] })).ids).toEqual([]);
  });
});

describe('MySQL 演示表按单个 id 等值定位', () => {
  const where = '`id` = ?';

  it('用户外键生成的条件与单元格快筛一致，直接跳到对应用户', async () => {
    const order = await open({ offset: 6, limit: 1 });
    const id = order.reader.decodeCell(0, 2);
    expect(id).toBe(1006);
    const built = buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [filterByCellValue('id', id)] }] });
    expect(built.sql).toBe(where);
    const result = await open({ table: 'user', where: built.sql, whereParams: built.params });
    expect(result.ids).toEqual([1006]);
    expect(result.hasMore).toBe(false);
  });

  it.each([
    ['order_db', 'order', 12_450_000],
    ['order_db', 'order_item', 88_000_000],
    ['order_db', 'user', 320_000],
    ['order_db', 'wide_metrics', 2_000],
    ['order_db', 'v_order_summary', 50_000],
    ['log_db', 'access_log', 5_400_000],
  ] as const)('%s.%s 仅按匹配行分页，保留原列式值与空页列名', async (database, table, total) => {
    for (const id of [1, 2, 18, total]) {
      const source = await open({ database, table, offset: id - 1, limit: 1 });
      for (const [value, orderBy] of [[id, []], [String(id), [asc]], [`\t00${id}.000 `, [desc]]] as const) {
        const page = await open({ database, table, where, whereParams: [value], orderBy: [...orderBy] });
        expect(page.ids).toEqual([id]);
        expect(page.hasMore).toBe(false);
        expect(page.reader.payload.columns).toEqual(source.reader.payload.columns);
        expect(page.reader.decodeRow(0)).toEqual(source.reader.decodeRow(0));
      }
    }
    for (const [value, offset, limit, more] of [[total, 0, 0, true], [total, 1, 2, false],
      [total + 1, 0, 2, false], [total + 1, 0, 0, false]] as const) {
      const empty = await open({ database, table, where, whereParams: [value], offset, limit, orderBy: [desc] });
      expect(empty.ids).toEqual([]);
      expect(empty.hasMore).toBe(more);
      const meta = table === 'wide_metrics' ? DEMO_WIDE_TABLE_META : DEMO_TABLE_META;
      expect(empty.reader.payload.columns.map(c => c.name)).toEqual(meta.columns.map(c => c.name));
    }
  });

  it('先检查小数部分再转数值，拒绝有损取整、非十进制或非单一参数', async () => {
    const zeros = '0'.repeat(4096);
    expect((await open({ where, whereParams: [zeros + '7.' + zeros] })).ids).toEqual([7]);
    const invalid = [null, undefined, false, true, [1], {}, 0, -2, 1.5, NaN, Infinity, '', ' ', 'NULL',
      '1.00000000000000000001', '1.' + zeros + '1', '1e1', '0x01', '0b1', '1\0', '1 2', '9'.repeat(4096)];
    for (const whereParams of [undefined, [], [1, 2], ...invalid.map(v => [v])]) {
      const result = await open({ where, whereParams });
      expect(result.ids).toEqual([]);
      expect(result.hasMore).toBe(false);
    }
  });
});

describe('MySQL 演示主键单项范围定位', () => {
  const between = '`id` BETWEEN ? AND ?';

  it.each([
    ['gt', '12449998', [12_449_999, 12_450_000]],
    ['gte', '12450000', [12_450_000]],
    ['lt', '4', [1, 2, 3]],
    ['lte', '1', [1]],
    ['isNull', undefined, []],
    ['isNotNull', undefined, [1, 2, 3, 4]],
    ['between', '5', [5, 6, 7]],
  ] as const)('以筛选器生成的 %s 条件定位，保留原始数据行', async (operator, value, ids) => {
    const built = buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [
      { id: 'n', column: 'id', operator, value, value2: '7' },
    ] }] });
    const result = await open({ where: built.sql, whereParams: built.params });
    expect(result.ids).toEqual(ids);
    expect(result.hasMore).toBe(operator === 'isNotNull');
    expect(result.reader.columnCount).toBe(7);
  });

  it('先截取闭区间再按 id 降序分页，扩大加载量时保留已有结果', async () => {
    const request = { where: between, whereParams: ['103', '6102'], orderBy: [desc, asc] };
    const first = await open({ ...request, limit: undefined });
    const all = await open({ ...request, limit: 6000 });
    expect(all.ids).toEqual(Array.from({ length: 6000 }, (_, i) => 6102 - i));
    expect(first.reader.decodeRowRange(0, 3000)).toEqual(all.reader.decodeRowRange(0, 3000));
    expect(first.hasMore).toBe(true);
    expect(all.hasMore).toBe(false);
    expect((await open({ ...request, offset: 2999, limit: 2 })).ids).toEqual([3103, 3102]);
    expect((await open({ ...request, offset: 6000 })).ids).toEqual([]);
  });

  it.each([
    ['order_db', 'order', 12_450_000],
    ['order_db', 'order_item', 88_000_000],
    ['order_db', 'user', 320_000],
    ['order_db', 'wide_metrics', 2000],
    ['order_db', 'v_order_summary', 50_000],
    ['log_db', 'access_log', 5_400_000],
  ] as const)('%s.%s 极值与末页按原行号定位，宽表或空页列定义不变', async (database, table, rows) => {
    const request = { database, table, where: between, whereParams: [String(rows - 6) + '.000000000001', rows + 3] };
    for (const orderBy of [[asc], [desc]]) {
      const result = await open({ ...request, orderBy, offset: 4 });
      const reference = await open({ database, table, orderBy, limit: 2, offset: orderBy[0] === asc ? rows - 2 : 4 });
      expect(result.ids).toEqual(orderBy[0] === asc ? [rows - 1, rows] : [rows - 4, rows - 5]);
      expect(result.hasMore).toBe(false);
      expect(result.reader.payload.columns).toEqual(reference.reader.payload.columns);
      expect(result.reader.decodeRowRange(0, 2)).toEqual(reference.reader.decodeRowRange(0, 2));
      for (const [offset, limit, more] of [[0, 0, true], [6, 0, false], [7, 3, false]] as const) {
        const page = await open({ ...request, orderBy, offset, limit });
        expect(page.hasMore).toBe(more);
        expect(page.ids).toEqual([]);
        expect(page.reader.payload.columns.map(c => c.name)).toEqual(reference.reader.payload.columns.map(c => c.name));
      }
    }
  });

  it('小数按精确整数分界，合法负数、大数和反向范围均不舍入到相邻 id', async () => {
    const zeros = '0'.repeat(100_000);
    const huge = '9'.repeat(100_000);
    for (const [op, whereParams, ids] of [
      ['> ?', ['-0.3'], [1, 2, 3, 4]], ['< ?', ['-1.5'], []],
      ['<= ?', ['-0'], []], ['>= ?', [1.5], [2, 3, 4, 5]],
      ['>= ?', ['2.' + zeros + '1'], [3, 4, 5, 6]],
      ['< ?', ['2.' + zeros + '1'], [1, 2]],
      ['<= ?', ['1.999999999999999999'], [1]],
      ['> ?', ['  +' + zeros + '2.000 '], [3, 4, 5, 6]],
      ['> ?', [huge], []], ['< ?', ['-' + huge], []],
      ['< ?', [Number.MIN_VALUE], []], ['>= ?', [Number.MAX_VALUE], []],
      ['BETWEEN ? AND ?', ['3', '2'], []],
      ['BETWEEN ? AND ?', ['-100', '0.001'], []],
      ['BETWEEN ? AND ?', [' +0002.00 ', '3.99999999999999999'], [2, 3]],
      ['BETWEEN ? AND ?', [12_449_998, huge], [12_449_998, 12_449_999, 12_450_000]],
    ] as const) {
      const page = await open({ where: '`id` ' + op, whereParams: [...whereParams] });
      expect(page.ids).toEqual(ids);
      expect(page.hasMore).toBe(ids.length === 4);
    }
  });

  it('参数数量错误、格式不合法和类型不符均返回带列的空页', async () => {
    const invalid = [undefined, null, false, [2], {}, NaN, Infinity, -Infinity, '', ' ', '2e2', '0x15', '2.1.3', '2\0'];
    for (const where of ['`id` > ?', '`id` <= ?', between]) {
      const bad = where === between ? [[1], [2, 3, 4], ...invalid.flatMap(v => [[v, 8], [1, v]])]
        : [[1, 2], ...invalid.map(v => [v])];
      for (const whereParams of [undefined, [], ...bad]) {
        const page = await open({ table: 'wide_metrics', where, whereParams, orderBy: [desc] });
        expect(page.ids).toEqual([]);
        expect(page.reader.columnCount).toBe(40);
        expect(page.hasMore).toBe(false);
      }
    }
    expect((await open({ where: '`id` IS NOT NULL', whereParams: [1] })).ids).toEqual([]);
  });

  it('不从复合条件、其他列或 SQL 原文猜测范围', () => {
    for (const sql of ['`id` = ?', '`user_id` < ?', '`id` > 1', '`id` > ? OR `id` < ?', '`id` > ?;']) {
      expect(demoIdRange(sql, [2], 2000)).toBeNull();
    }
  });
});

describe('MySQL 演示支付状态的单项筛选', () => {
  const where = '`status` IN (?, ?)';
  const whereParams = ['refunded', 'paid'];

  it('枚举定义、每轮原始数据和单元格快筛使用相同的状态顺序', async () => {
    const labels = enumOptions(DEMO_TABLE_META.columns[4]);
    expect(labels).toEqual(['paid', 'unpaid', 'refunded']);
    const original = await open({ limit: 30 });
    for (const [index, label] of labels.entries()) {
      const cond = filterByCellValue('status', original.reader.decodeCell(index, 4));
      const built = buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [cond] }] });
      expect(built.params).toEqual([label]);
      const page = await open({ where: built.sql, whereParams: built.params });
      expect(page.ids).toEqual([index + 1, index + 4, index + 7, index + 10]);
    }
    const both = await open({ where, whereParams, limit: 20 });
    expect(both.reader.decodeRowRange(0, 20)).toEqual(original.reader.decodeRowRange(0, 30).filter((_, i) => i % 3 !== 1));
  });

  it.each([
    ['eq', 'ReFUNDED  ', [], [3, 6, 9, 12]],
    ['ne', 'PAID', [], [2, 3, 5, 6]],
    ['in', '', ['unknown', 'unpaid', 'UNPAID  ', 'paid'], [1, 2, 4, 5]],
    ['notIn', '', ['REFUNDED ', 'paid'], [2, 5, 8, 11]],
    ['notIn', '', ['refunded', 'paid', 'unpaid'], []],
    ['isNull', '', [], []],
    ['isNotNull', '', [], [1, 2, 3, 4]],
  ] as const)('筛选器生成的 %s 条件按命中记录返回，列表去重且不重排', async (operator, value, values, ids) => {
    const built = buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [
      { id: 'c', column: 'status', operator, value, values: [...values], exactValue: 'literal' },
    ] }] });
    const page = await open({ where: built.sql, whereParams: built.params });
    expect(page.ids).toEqual(ids);
    expect(page.hasMore).toBe(ids.length > 0);
    expect(page.reader.columnCount).toBe(7);
  });

  it.each([
    ['order_db', 'order', 12_450_000],
    ['order_db', 'order_item', 88_000_000],
    ['order_db', 'user', 320_000],
    ['order_db', 'v_order_summary', 50_000],
    ['log_db', 'access_log', 5_400_000],
  ] as const)('%s.%s 首尾不满一轮，正反页、零条和越界仍按命中总量计算', async (database, table, rows) => {
    const request = { database, table, where, whereParams };
    const total = rows - Math.floor((rows + 1) / 3);
    const tail = Array.from({ length: 10 }, (_, i) => rows - i).filter(id => id % 3 !== 2).slice(0, 5);
    for (const order of [asc, desc]) {
      const orderBy = [order, { column: 'order_no', direction: 'ASC' as const }];
      const first = await open({ ...request, orderBy, limit: 5 });
      expect(first.ids).toEqual(order === asc ? [1, 3, 4, 6, 7] : tail);
      expect(first.hasMore).toBe(true);
      const last = await open({ ...request, orderBy, offset: total - 5, limit: 9 });
      expect(last.ids).toEqual(order === asc ? [...tail].reverse() : [7, 6, 4, 3, 1]);
      expect(last.hasMore).toBe(false);
      for (const [offset, limit, more] of [[total - 1, 0, true], [total, 0, false], [total + 1, 9, false]] as const) {
        const page = await open({ ...request, orderBy, offset, limit });
        expect(page.ids).toEqual([]);
        expect(page.hasMore).toBe(more);
        expect(page.reader.payload.columns.map(c => c.name)).toEqual(DEMO_TABLE_META.columns.map(c => c.name));
      }
    }
  });

  it('未知字符串不命中，不把前导空格、制表、空串或数字当成员编号', async () => {
    for (const raw of [' paid', 'paid\t', 'paid\n', '1', 'NULL', '', 'other']) {
      expect((await open({ where: '`status` = ?', whereParams: [raw] })).ids).toEqual([]);
      expect((await open({ where: '`status` <> ?', whereParams: [raw] })).ids).toEqual([1, 2, 3, 4]);
    }
    expect((await open({ where: '`status` <> ?', whereParams: ['paid'] })).ids).toEqual([2, 3, 5, 6]);
  });

  it('SQL NULL 不等于文字 NULL，参数异常也不会误返回全表或只筛选合法项', async () => {
    expect((await open({ where, whereParams: [null, 'paid'] })).ids).toEqual([1, 4, 7, 10]);
    expect((await open({ where: '`status` NOT IN (?, ?)', whereParams: ['NULL', 'paid'] })).ids).toEqual([2, 3, 5, 6]);
    for (const op of ['= ?', '!= ?', '<> ?']) {
      expect((await open({ where: '`status` ' + op, whereParams: [null] })).ids).toEqual([]);
    }
    for (const params of [undefined, [], ['paid'], [...whereParams, 'unpaid'], ...[false, undefined, 1, ['paid'], {}].map(v => ['paid', v])]) {
      const page = await open({ where, whereParams: params });
      expect(page.ids).toEqual([]);
      expect(page.hasMore).toBe(false);
    }
    expect((await open({ where: '`status` NOT IN (?, ?)', whereParams: [null, 'paid'] })).ids).toEqual([]);
    expect((await open({ where: '`status` IS NOT NULL', whereParams: ['paid'] })).ids).toEqual([]);
  });

  it('长清单重复值仍只命中一次，超长尾部普通空格不影响匹配', async () => {
    const params = Array<string>(3500).fill('paid');
    params[3499] = 'REFUNDED' + ' '.repeat(100_000);
    const list = '`status` IN (' + params.map(() => '?').join(', ') + ')';
    expect((await open({ where: list, whereParams: params, offset: 3001 })).ids).toEqual([4503, 4504, 4506, 4507]);
  });

  it('宽表不套用订单状态，普通列和组合表达式不被截取成单条件', async () => {
    const wide = await open({ table: 'wide_metrics', where, whereParams, orderBy: [desc] });
    expect(wide.ids).toEqual([2000, 1999, 1998, 1997]);
    expect(wide.reader.columnCount).toBe(40);
    for (const other of ['`remark` = ?', '`status` = ? OR `id` = ?', '`status` IN (?, ?) AND `id` = ?', '`status` = ?;']) {
      expect(demoStatusRows(other, ['paid'], 5)).toBeNull();
    }
  });
});

describe('MySQL 演示表按支付状态主排序', () => {
  const statusAsc = { column: 'status', direction: 'ASC' } as const;
  const statusDesc = { column: 'status', direction: 'DESC' } as const;

  it.each([
    ['order_db', 'order', 12_450_000],
    ['order_db', 'order_item', 88_000_000],
    ['order_db', 'user', 320_000],
    ['order_db', 'v_order_summary', 50_000],
    ['log_db', 'access_log', 5_400_000],
  ] as const)('%s.%s 按声明顺序串接状态组，首尾及跨组分页不丢行', async (database, table, rows) => {
    const request = { database, table };
    const paid = Math.ceil(rows / 3);
    const refunded = Math.floor(rows / 3);
    expect((await open({ ...request, orderBy: [statusAsc] })).ids).toEqual([1, 4, 7, 10]);
    expect((await open({ ...request, orderBy: [statusDesc] })).ids).toEqual([3, 6, 9, 12]);
    const forward = await open({ ...request, orderBy: [statusAsc, asc], offset: paid - 1 });
    expect(forward.ids).toEqual([paid * 3 - 2, 2, 5, 8]);
    expect(forward.hasMore).toBe(true);
    const backward = await open({ ...request, orderBy: [statusDesc, desc], offset: refunded - 1 });
    const lastUnpaid = Math.floor((rows - 2) / 3) * 3 + 2;
    expect(backward.ids).toEqual([3, lastUnpaid, lastUnpaid - 3, lastUnpaid - 6]);
    const end = { ...request, orderBy: [statusDesc, desc] };
    const tail = await open({ ...end, offset: rows - 2 });
    expect(tail.ids).toEqual([4, 1]);
    expect(tail.hasMore).toBe(false);
    for (const [offset, limit, more] of [[rows - 1, 0, true], [rows, 1, false], [rows + 5, 5, false]] as const) {
      const page = await open({ ...end, offset, limit });
      expect(page.reader.columnCount).toBe(7);
      expect(page.ids).toEqual([]);
      expect(page.hasMore).toBe(more);
    }
  });

  it('先限主键范围再稳定排序，起点在任一状态，显式 id 次序只在同组生效', async () => {
    for (const start of [1, 2, 3]) {
      const request = { where: '`id` BETWEEN ? AND ?', whereParams: [start, start + 33], limit: 34 };
      const original = await open(request);
      const rows = original.reader.decodeRowRange(0, 34);
      const labels = ['paid', 'unpaid', 'refunded'];
      for (const main of [statusAsc, statusDesc]) {
        for (const secondary of [undefined, asc, desc]) {
          const orderBy = secondary ? [main, secondary] : [main];
          const sorted = [...rows].sort((a, b) => {
            const byStatus = labels.indexOf(String(a[4])) - labels.indexOf(String(b[4]));
            if (byStatus) return main === statusAsc ? byStatus : -byStatus;
            return secondary === desc ? Number(b[0]) - Number(a[0]) : 0;
          });
          const page = await open({ ...request, orderBy });
          expect(page.reader.decodeRowRange(0, 34)).toEqual(sorted);
          const cross = await open({ ...request, orderBy, offset: 10, limit: 5 });
          expect(cross.ids).toEqual(sorted.slice(10, 15).map(row => row[0]));
          expect(cross.hasMore).toBe(true);
        }
      }
    }
  });

  it('状态条件只重排命中组，保持主键第一列时的原顺序', async () => {
    const request = { table: 'v_order_summary', where: '`status` IN (?, ?, ?)', whereParams: ['refunded', 'PAID ', 'paid'] };
    const page = await open({ ...request, orderBy: [statusDesc, asc], offset: 16664 });
    expect(page.ids).toEqual([49995, 49998, 1, 4]);
    expect((await open({ ...request, orderBy: [statusAsc, desc] })).ids).toEqual([49999, 49996, 49993, 49990]);
    expect((await open({ ...request, orderBy: [desc, statusAsc] })).ids).toEqual([49999, 49998, 49996, 49995]);
    const only = { where: '`status` = ?', whereParams: ['unpaid'], orderBy: [statusDesc, desc] };
    expect((await open(only)).ids).toEqual([12449999, 12449996, 12449993, 12449990]);
    const empty = await open({ ...only, whereParams: ['unknown'] });
    expect(empty.ids).toEqual([]);
    expect(empty.hasMore).toBe(false);
  });

  it('用户关联的步长 900 保持不变，订单号定位与单行或空范围不会扩展', async () => {
    const orderBy = [statusAsc, desc];
    const request = { orderBy, where: '`user_id` = ?', whereParams: [1003] };
    const latest = 4 + 13_833 * 900;
    expect((await open(request)).ids).toEqual([latest, latest - 900, latest - 1800, latest - 2700]);
    const last = await open({ ...request, offset: 13_832 });
    expect(last.ids).toEqual([904, 4]);
    expect(last.hasMore).toBe(false);
    expect((await open({ ...request, orderBy: [statusDesc] })).ids).toEqual([4, 904, 1804, 2704]);
    expect((await open({ orderBy, where: '`order_no` = ?', whereParams: ['NO100014'] })).ids).toEqual([15]);
    expect((await open({ orderBy, where: '`id` = ?', whereParams: ['7'] })).ids).toEqual([7]);
    expect((await open({ orderBy, where: '`id` BETWEEN ? AND ?', whereParams: [3, 4] })).ids).toEqual([4, 3]);
    expect((await open({ orderBy, where: '`id` BETWEEN ? AND ?', whereParams: [9, 1] })).ids).toEqual([]);
    expect((await open({ table: 'wide_metrics', orderBy })).ids).toEqual([1, 2, 3, 4]);
  });
});

describe('MySQL 演示用户反查订单', () => {
  const where = '`user_id` = ?';

  it('从 user.id 生成的等值条件只显示该用户的订单，整行按原始 id 回读', async () => {
    const user = await open({ table: 'user', where: '`id` = ?', whereParams: [1003] });
    const condition = filterByCellValue('user_id', user.reader.decodeCell(0, 0));
    const built = buildWhere({ groups: [{ id: 'g', logic: 'AND', conditions: [condition] }] });
    expect(built.sql).toBe(where);
    const page = await open({ where, whereParams: built.params });
    expect(page.ids).toEqual([4, 904, 1804, 2704]);
    expect(page.hasMore).toBe(true);
    for (let i = 0; i < 4; i++) {
      const direct = await open({ offset: 3 + 900 * i, limit: 1 });
      expect(page.reader.decodeRow(i)).toEqual(direct.reader.decodeRow(0));
    }
  });

  it('全部 900 个用户的末行来自最后一个周期，末页不混入其他用户', async () => {
    // 12,450,000 行包含 13,833 个完整周期，只有前 300 个用户有第 13,834 条订单。
    for (let i = 0; i < 900; i++) {
      const total = i < 300 ? 13_834 : 13_833;
      const last = await open({ where, whereParams: [1000 + i], offset: total - 1, orderBy: [asc] });
      expect(last.ids).toEqual([(total - 1) * 900 + i + 1]);
      expect(last.reader.decodeCell(0, 2)).toBe(1000 + i);
      expect(last.hasMore).toBe(false);
    }
  });

  it('按 id 降序追加及偏移分页，无重叠或遗漏，空页保留列定义', async () => {
    const request = { where, whereParams: [' 001299.000 '], orderBy: [desc, asc] };
    const first = await open({ ...request, limit: undefined });
    const more = await open({ ...request, limit: 6000 });
    expect(more.ids).toEqual(Array.from({ length: 6000 }, (_, i) => 12_450_000 - i * 900));
    expect(first.ids).toEqual(more.ids.slice(0, 3000));
    expect(first.hasMore && more.hasMore).toBe(true);
    expect((await open({ ...request, offset: 2999, limit: 2 })).ids).toEqual(more.ids.slice(2999, 3001));
    const last = await open({ ...request, offset: 13_832 });
    expect(last.ids).toEqual([1200, 300]);
    expect(last.hasMore).toBe(false);
    for (const [offset, limit, hasMore] of [[0, 0, true], [13_834, 0, false], [13_840, 1, false]] as const) {
      const empty = await open({ ...request, offset, limit });
      expect(empty.ids).toEqual([]);
      expect(empty.hasMore).toBe(hasMore);
      expect(empty.reader.payload.columns.map(c => c.name)).toEqual(DEMO_TABLE_META.columns.map(c => c.name));
    }
  });

  it('无订单的用户、非法编号和非单个参数返回空结果', async () => {
    for (const whereParams of [undefined, [], [1003, 1004], [999], [1900], [320000], ['1003.00000000000000001'],
      ['1e3'], [true], [null], [[1003]], ['1003!'], [1003.1]]) {
      const page = await open({ where, whereParams });
      expect(page.ids).toEqual([]);
      expect(page.hasMore).toBe(false);
    }
  });
});

describe('MySQL 演示订单明细的外键候选值', () => {
  const target = { connId: 'c1', database: 'order_db', table: 'order', valueColumn: 'order_no', displayColumn: null };
  const lookup = (keyword?: string | null, limit?: number) =>
    backend.schemaGetReferencedValues({ ...target, keyword, limit });
  const item = (value: string) => ({ value, label: value });

  it('按文本顺序跨越六、七、八位，标签和回填值都是实际订单号', async () => {
    const first = ['NO100000', 'NO1000000', 'NO10000000', 'NO10000001', 'NO10000002', 'NO10000003'];
    for (const kw of [undefined, null, '', '  ', 'n', 'o', 'No', '\t nO100 \n', 'O10']) {
      expect(await lookup(kw, 6)).toEqual({ items: first.map(item), truncated: true });
    }
    for (const value of [...first, 'NO999999', 'NO9999999', 'NO12549999']) {
      expect((await lookup(value, 1)).items).toEqual([item(value)]);
      const found = await open({ where: '`order_no` = ?', whereParams: [value] });
      expect(found.reader.decodeCell(0, 1)).toBe(value);
    }
  });

  it('保留默认 200、上下限与精确截断判断，边界命中不重复', async () => {
    for (const [requested, cap] of [[undefined, 200], [-7, 1], [0, 1], [3.9, 3], [500, 500], [501, 500]] as const) {
      const page = await lookup('', requested);
      expect(page.items).toHaveLength(cap);
      expect(page.truncated).toBe(true);
      const values = page.items.map(row => row.value);
      expect(values).toEqual([...new Set(values)].sort());
    }
    const expected = ['NO1254999', ...Array.from({ length: 10 }, (_, d) => 'NO1254999' + d)];
    expect(await lookup('no1254999', 10)).toEqual({ items: expected.slice(0, 10).map(item), truncated: true });
    expect(await lookup('no1254999', 11)).toEqual({ items: expected.map(item), truncated: false });
    expect(await lookup('12549999')).toEqual({ items: [item('NO12549999')], truncated: false });
  });

  it('中间与末尾匹配按字面量搜索，通配符、越界和畸形输入均不返回候选', async () => {
    expect(await lookup('0000000')).toEqual({ items: [item('NO10000000')], truncated: false });
    expect(await lookup('005', 3)).toEqual({
      items: ['NO10000005', 'NO1000005', 'NO10000050'].map(item), truncated: true,
    });
    for (const kw of ['%', '_', '\\', 'NO12550000', 'NO000001', '100000000', 'NO 1', '1NO', '空', '9'.repeat(100_000)]) {
      expect(await lookup(kw)).toEqual({ items: [], truncated: false });
    }
    expect(await lookup('NO', Number.NaN)).toEqual({ items: [], truncated: false });
    expect(await lookup(['NO'] as unknown as string)).toEqual({ items: [], truncated: false });
  });

  it('连续检索稀少的七位片段和无匹配的八位纯数字，不遍历千万条订单', async () => {
    // 七位片段最多只需在两端之一加一位。独立列出全部合法拼法作参照。
    for (let i = 0; i < 128; i++) {
      const digits = String((i * 97_351) % 10_000_000).padStart(7, '0');
      const all = new Set([digits]);
      for (let n = 0; n < 10; n++) {
        all.add(n + digits);
        all.add(digits + n);
      }
      const expected = [...all].filter(s => s[0] !== '0' && Number(s) < 12_550_000).sort().map(s => item('NO' + s));
      expect(await lookup(digits)).toEqual({ items: expected, truncated: false });
      expect(await lookup('9' + digits)).toEqual({ items: [], truncated: false });
    }
  });

  it('原用户候选不改用订单号', async () => {
    expect(await backend.schemaGetReferencedValues({ ...target, table: 'user', valueColumn: 'id', keyword: '1799' }))
      .toEqual({ items: [{ value: '1799', label: '用户 1799' }], truncated: false });
  });
});

describe('MySQL 演示订单与明细按订单号双向定位', () => {
  it('从明细第七行跳到订单、从降序首单反查明细，均按界面生成的单项条件定位', async () => {
    const detail = await open({ table: 'order_item', offset: 6, limit: 1 });
    const newest = await open({ orderBy: [desc], limit: 1 });
    for (const [source, table, expected] of [
      [detail, 'order', 'NO100006'],
      [newest, 'order_item', 'NO12549999'],
    ] as const) {
      const condition = filterByCellValue('order_no', source.reader.decodeCell(0, 1));
      const { sql, params } = buildWhere({ groups: [{ id: 'g1', logic: 'AND', conditions: [condition] }] });
      expect(sql).toBe('`order_no` = ?');
      expect(params).toEqual([expected]);
      const match = await open({ table, where: sql, whereParams: params });
      expect(match.ids).toEqual(source.ids);
      expect(match.reader.decodeRow(0)).toEqual(source.reader.decodeRow(0));
      expect(match.hasMore).toBe(false);
    }
  });

  it.each([
    ['order', 12_450_000],
    ['order_item', 88_000_000],
  ] as const)('%s 按本表行数校验六至八位编号，分页和排序仅作用于命中行', async (table, total) => {
    for (const id of [1, 900_000, 900_001, 9_900_000, 9_900_001, total]) {
      const orderNo = `NO${99_999 + id}`;
      const request = { table, where: '`order_no` = ?', whereParams: [orderNo] };
      for (const orderBy of [[], [asc], [desc]]) {
        const one = await open({ ...request, orderBy });
        expect(one.ids).toEqual([id]);
        expect(one.reader.decodeCell(0, 1)).toBe(orderNo);
        expect(one.hasMore).toBe(false);
        const zero = await open({ ...request, orderBy, limit: 0 });
        expect(zero.ids).toEqual([]);
        expect(zero.hasMore).toBe(true);
        const skipped = await open({ ...request, orderBy, offset: 1 });
        expect(skipped.ids).toEqual([]);
        expect(skipped.hasMore).toBe(false);
      }
    }
  });

  it.each(['order', 'order_item'])('%s 的缺失、畸形或越界参数保留空页列定义', async (table) => {
    const invalid = [null, undefined, '', 100000, ['NO100000'], 'NO99999', 'NO0100000', 'NO000100000',
      'no100000', 'NO100000 ', 'NO100000\n', 'NO1e0005', 'NO88100000', 'NO100000000'];
    for (const whereParams of [undefined, [], ['NO100000', 'NO100001'], ...invalid.map(value => [value])]) {
      const page = await open({ table, where: '`order_no` = ?', whereParams });
      expect(page.ids).toEqual([]);
      expect(page.hasMore).toBe(false);
      expect(page.reader.payload.columns.map(c => c.name)).toEqual(DEMO_TABLE_META.columns.map(c => c.name));
    }
  });

  it.each([
    ['NO12550000', 12_450_001],
    ['NO88099999', 88_000_000],
  ] as const)('明细 %s 超出订单范围，跳转到缺失订单时不退回全表', async (orderNo, id) => {
    const request = { where: '`order_no` = ?', whereParams: [orderNo], orderBy: [desc] };
    expect((await open({ ...request, table: 'order_item' })).ids).toEqual([id]);
    const missing = await open(request);
    expect(missing.ids).toEqual([]);
    expect(missing.hasMore).toBe(false);
    expect((await open({ ...request, limit: 0 })).hasMore).toBe(false);
  });
});
