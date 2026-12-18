/**
 * T33：结果网格「查看完整值」取值的单元测试。
 *
 * 证伪重点：
 *  - 「越界不弹」配「界内会弹」；
 *  - 「值就是 source.raw 的**同一个对象**」—— 若实现改用展示串，
 *    Uint8Array 会被变成 "[object Uint8Array]" 之类，断言立刻红。
 */

import { describe, it, expect } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { SelectionModel } from '@dbstudio/core-grid-view';
import { GridDataSource, selectedGridRow, type GridRowIntent } from '../grid/useGridData';
import { FilteredResultRows } from './resultGridFilter';
import {
  readResultCell,
  readResultRow,
  buildResultInspectHandler,
  resultDisplayTable,
  resultDisplayDatabase,
  resolveResultLocation,
  resultSourceValues,
  type ResultCellSourceLike,
  type ResultCellRef,
} from './resultCell';

/** 最小假数据源：值按 [row][col] 存原样对象 */
function fakeSource(rows: unknown[][], names: string[]): ResultCellSourceLike {
  return {
    rowCount: rows.length,
    columnCount: names.length,
    columnName: (c) => names[c] ?? '',
    raw: (r, c) => rows[r]?.[c] ?? null,
  };
}

const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);

describe('T33 读取待检视的单元格', () => {
  const src = fakeSource([['a', 1], ['b', BYTES]], ['name', 'blob']);

  it('界内：拿到列名 + 原始值', () => {
    const cell = readResultCell(src, 1, 1);
    expect(cell).not.toBeNull();
    if (cell === null) throw new Error('unreachable');
    expect(cell.column).toBe('blob');
    // 🔴 同一个对象 —— 内容与原字节一致的唯一保证
    expect(cell.value).toBe(BYTES);
  });

  it('越界一律 null（结果被替换的瞬间网格可能报旧行列号）', () => {
    expect(readResultCell(src, 2, 0)).toBeNull();
    expect(readResultCell(src, 0, 2)).toBeNull();
    expect(readResultCell(src, -1, 0)).toBeNull();
    expect(readResultCell(src, 0, -1)).toBeNull();
    // 非整数（NaN / 小数）也不该取到值
    expect(readResultCell(src, 0.5, 0)).toBeNull();
    expect(readResultCell(src, Number.NaN, 0)).toBeNull();
  });

  it('空结果集任何下标都取不到', () => {
    const empty = fakeSource([], []);
    expect(readResultCell(empty, 0, 0)).toBeNull();
  });
});

describe('源表行定位使用完整的键', () => {
  const keys = ['tenant_id', 'id'];
  const id = { column: 'id', value: '9007199254740993' };

  it('拒绝缺失或重复的定位列', () => {
    expect(resolveResultLocation(keys, [id])).toEqual({ kind: 'missing', columns: ['tenant_id'] });
    expect(resolveResultLocation(['id'], [id, { ...id, value: '42' }]))
      .toEqual({ kind: 'missing', columns: ['id'] });
  });

  it('键列完整时按键的顺序返回原始值', () => {
    const tenant = { column: 'tenant_id', value: '' };
    expect(resolveResultLocation(keys, [id, tenant, { column: 'name', value: 'Ada' }]))
      .toEqual({ kind: 'ready', values: [tenant, id] });
    expect(resolveResultLocation(keys, [id, { ...tenant, value: null }])).toEqual({ kind: 'null' });
    expect(resolveResultLocation([], [id])).toEqual({ kind: 'none' });
  });

  it('只使用与目标库表精确匹配的原列，显示别名和同名表不能冒充键列', () => {
    const source = { database: 'primary', table: 'customers' };
    const column = { name: 'id', typeCode: 0, sourceDatabase: 'primary', sourceTable: 'customers' };
    const payload = encodeColumnar([['假主键', id.value, '另一个库', '表达式']], [
      { ...column, sourceColumn: 'name' },
      { ...column, name: 'alias', sourceColumn: 'id' },
      { ...column, sourceDatabase: 'secondary', sourceColumn: 'id' },
      { name: 'id', typeCode: 0 },
    ]);
    const values = resultSourceValues([
      { column: 'id', value: '假主键' },
      { column: 'alias', value: id.value },
      { column: 'id', value: '另一个库' },
      { column: 'id', value: '表达式' },
    ], payload.columns, source);
    expect(resolveResultLocation(['id'], values)).toEqual({ kind: 'ready', values: [id] });
    expect(values).toEqual([{ column: 'name', value: '假主键' }, id]);
  });
});

describe('T33 回调装配', () => {
  it('界内回调 → open 拿到原始值（对照：下面越界不触发）', () => {
    const src = fakeSource([['a', BYTES]], ['name', 'blob']);
    const seen: ResultCellRef[] = [];
    const h = buildResultInspectHandler(src, (c) => seen.push(c));
    // 🔴 类型层面就已经是必填：写成 undefined 编译不过
    expect(typeof h.onInspectCell).toBe('function');
    h.onInspectCell(0, 1);
    expect(seen).toHaveLength(1);
    expect(seen[0].value).toBe(BYTES);
    expect(seen[0].column).toBe('blob');
  });

  it('越界回调 → 静默不弹（不弹一个内容错的弹窗）', () => {
    const src = fakeSource([['a']], ['name']);
    const seen: ResultCellRef[] = [];
    const h = buildResultInspectHandler(src, (c) => seen.push(c));
    h.onInspectCell(9, 0);
    expect(seen).toHaveLength(0);
  });

  it('大整数与 NULL 各归各位（不丢精度、不混成空串）', () => {
    const big = 9007199254740993n;
    const src = fakeSource([[big, null, '']], ['id', 'n', 's']);
    expect(readResultCell(src, 0, 0)?.value).toBe(big);
    expect(readResultCell(src, 0, 1)?.value).toBeNull();
    // 空串必须保留为空串（红线 6：NULL 与空串严格区分）
    expect(readResultCell(src, 0, 2)?.value).toBe('');
  });
});

describe('T39 读一行结果做行定位', () => {
  const src = fakeSource(
    [
      ['1001', 'alpha', null],
      ['1002', 'beta', BYTES],
    ],
    ['id', 'name', 'blob'],
  );

  it('按列名摊平，数字也转成原文字符串（不经过 Number，大整数不丢精度）', () => {
    const row = readResultRow(src, 0);
    expect(row).toEqual([
      { column: 'id', value: '1001' },
      { column: 'name', value: 'alpha' },
      { column: 'blob', value: null },
    ]);
  });

  it('BIGINT 越 2^53 的原文保持逐字（定位列被 Number 化就会匹到错行）', () => {
    const big = fakeSource([['9007199254740993']], ['id']);
    expect(readResultRow(big, 0)?.[0].value).toBe('9007199254740993');
  });

  it('二进制列不猜值 → null（宿主据此拒绝等值定位）', () => {
    const row = readResultRow(src, 1);
    expect(row?.find((c) => c.column === 'blob')?.value).toBeNull();
    // 对照组：同一行的文本列正常取值
    expect(row?.find((c) => c.column === 'id')?.value).toBe('1002');
  });

  it('越界 → null（结果刚被替换时报旧行号，宁可不定也不定错）', () => {
    expect(readResultRow(src, 2)).toBeNull();
    expect(readResultRow(src, -1)).toBeNull();
    expect(readResultRow(src, 0.5)).toBeNull();
  });
});

describe('T33 值查看器的来源上下文', () => {
  it('单表结果 → 给来源表（弹窗标题可追溯到这张表）', () => {
    const t = resultDisplayTable({ database: 'order_db', table: 'order' });
    expect(t?.name).toBe('order');
  });

  it('JOIN / 聚合 / 未检出 → null，绝不猜一个表名', () => {
    expect(resultDisplayTable(null)).toBeNull();
    expect(resultDisplayTable(undefined)).toBeNull();
    expect(resultDisplayTable({ database: null, table: '' })).toBeNull();
  });

  it('库：优先来源库，没有才退回当前查询库，都没有就是 null', () => {
    expect(resultDisplayDatabase({ database: 'order_db', table: 'order' }, 'other')).toBe('order_db');
    expect(resultDisplayDatabase(null, 'other')).toBe('other');
    expect(resultDisplayDatabase(null, null)).toBeNull();
    expect(resultDisplayDatabase({ database: '', table: 'order' }, '')).toBeNull();
  });
});

describe('打开源表仅定位当前明确选择的一行', () => {
  const target = { database: 'demo', schema: 'public', table: 'orders' };
  function grid() {
    const field = { typeCode: 3, sourceDatabase: 'demo', sourceSchema: 'public', sourceTable: 'orders' };
    const payload = encodeColumnar([[1, 'A'], [2, 'B'], [3, 'C']], [
      { ...field, name: 'alias', sourceColumn: 'id' },
      { ...field, name: 'id', sourceColumn: 'id', sourceSchema: 'other', sourceTable: 'other' },
    ]);
    const view = new GridDataSource(payload);
    const selection = new SelectionModel(view.rowCount, view.columnCount);
    const locate = (intent: GridRowIntent, source = view, expected = payload) => {
      const selected = selectedGridRow(source, expected, selection, intent);
      if (!selected) return null;
      const row = readResultRow(selected.source, selected.row)!;
      return resultSourceValues(row, expected.columns, target);
    };
    return { payload, view, selection, locate };
  }

  it('初始首格不代表选中，点击首格后可定位，键盘下移时读取当前行', () => {
    const { view, selection, locate } = grid();
    expect(locate('clear')).toBeNull();
    selection.selectCell({ row: 0, col: 0 });
    expect(locate('cell')).toEqual([{ column: 'id', value: '1' }]);
    const decoded = view.reader.stats.cellsDecoded;
    selection.navigate('down');
    expect(view.reader.stats.cellsDecoded).toBe(decoded);
    expect(locate('cell')).toEqual([{ column: 'id', value: '2' }]);
    selection.setFocus({ row: 2, col: 0 });
    expect(locate('focus')).toEqual([{ column: 'id', value: '3' }]);
  });

  it('从首格改选第二行行号后使用第二行，多选和取消选择后不退回首格', () => {
    const { selection, locate } = grid();
    selection.selectCell({ row: 0, col: 0 });
    selection.clearRanges();
    selection.selectRowOnly(1);
    selection.setFocus({ row: 1, col: 0 });
    expect(locate('row')).toEqual([{ column: 'id', value: '2' }]);
    selection.selectRowRange(1, 2);
    expect(locate('row')).toBeNull();
    selection.clearRows();
    expect(locate('row')).toBeNull();
  });

  it('多行矩形、整列、多块与行列混选不能猜测目标行', () => {
    const { selection, locate } = grid();
    selection.selectCell({ row: 1, col: 0 });
    selection.navigate('down', { shift: true });
    expect(locate('cell')).toBeNull();
    selection.selectCell({ row: 0, col: 0 }, { additive: true });
    expect(locate('cell')).toBeNull();
    selection.selectCell({ row: 0, col: 0 });
    selection.selectColumn(1);
    expect(locate('cell')).toBeNull();
    selection.clearColumns();
    selection.toggleRow(2);
    expect(locate('cell')).toBeNull();
    expect(locate('row')).toBeNull();
  });

  it('过滤后从可见行读取原始值，重置或载荷替换后旧选择失效', () => {
    const { selection, locate, view } = grid();
    const filtered = new FilteredResultRows(view, [2]);
    selection.resize(1, 2);
    selection.clearRanges();
    expect(locate('clear', filtered)).toBeNull();
    selection.selectCell({ row: 0, col: 1 });
    expect(locate('cell', filtered)).toEqual([{ column: 'id', value: '3' }]);
    expect(locate('cell', filtered, grid().payload)).toBeNull();
    expect(locate('clear', view)).toBeNull();
    selection.resize(3, 2);
    selection.selectCell({ row: 2, col: 0 });
    expect(locate('cell', filtered)).toBeNull();
  });

  it('MySQL 仍按来源库表映射别名，不把同名的其他表列当主键', () => {
    const { selection, view, payload } = grid();
    selection.selectCell({ row: 1, col: 1 });
    const selected = selectedGridRow(view, payload, selection, 'cell')!;
    const values = resultSourceValues(readResultRow(selected.source, selected.row)!, payload.columns,
      { database: 'demo', table: 'orders' });
    expect(resolveResultLocation(['id'], values)).toEqual({ kind: 'ready', values: [{ column: 'id', value: '2' }] });
  });
});
