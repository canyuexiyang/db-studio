import { describe, expect, it } from 'vitest';
import { ColumnarReader } from '@dbstudio/core-ipc-codec';
import type { OpenTableRequest } from '@dbstudio/shared-ipc';
import { pickBackend } from './backend';
import { DEMO_TABLE_META, DEMO_WIDE_TABLE_META } from './demoData';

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
