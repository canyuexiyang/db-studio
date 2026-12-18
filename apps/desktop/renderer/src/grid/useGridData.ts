/**
 * 网格数据源：列式载荷 + 脏单元格叠加层。
 *
 * 关键设计：**只解可视区**。滚动时按可见单元格解码，
 * 而不是把整个结果集物化 —— 这是列式 IPC 的立身之本（S5 实测：
 * 3千→10万行，首屏解码 0.092→0.149ms 恒定；全量物化 46.7ms）。
 *
 * 本文件后半段的纯函数（V14/V15/V19/V22）刻意不依赖 React —— 它们要能被单测
 * 直接覆盖，渲染层只负责把结果拼进 className / 文案。
 */

import { useMemo, useRef } from 'react';
import {
  ColumnarReader,
  TypeCode,
  typeCodeName,
  type ColumnarPayload,
  type ColumnDescriptor,
  type CellValue,
} from '@dbstudio/core-ipc-codec';
import { loadState, shouldWarnLargeTable, LARGE_TABLE_THRESHOLD, type SelectionModel } from '@dbstudio/core-grid-view';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import type { CellState } from './editHistory';

/** 表编辑按位置读写，列名和顺序都必须与本次载荷一致。 */
export function gridColumnsMatchTable(table: Pick<TableMeta, 'columns'>, payload: Pick<ColumnarPayload, 'columns'>): boolean {
  return table.columns.length === payload.columns.length &&
    table.columns.every(({ name }, col) => name === payload.columns[col].name);
}

export interface DirtyCell {
  value: string | null;
  invalid?: string;
  /**
   * V10：`sql-expr` 表示 value 是一段 SQL 表达式（NOW() / amount * 2），
   * 保存时原样嵌进 SET/VALUES 而不走 ? 参数绑定。缺省 = 字面量。
   *
   * 🔴 这个标记必须随脏单元格一路带到 core-mutation —— 它是「值该不该转义」
   *    的唯一依据，丢了就会把 `NOW()` 写成字符串 `'NOW()'`（功能静默失效）。
   */
  valueKind?: 'literal' | 'sql-expr';
}

/** 脏单元格键：`row:col` */
export function cellKey(row: number, col: number): string {
  return `${row}:${col}`;
}

export class GridDataSource {
  readonly reader: ColumnarReader;
  private readonly dirty = new Map<string, DirtyCell>();
  /**
   * T19：**显式新增的空白行**（行号 ≥ 已加载行数）。
   *
   * 为什么不能靠「有脏单元格」隐式表达：空白行可能一个可填的列都没有
   * （自增 + 有默认值），此时它必须仍然出现在 INSERT 里 —— 但脏单元格集合是空的，
   * 保存预演就会把这一行当成「不存在」（用户点了新增、界面上也看到了，保存后却没了）。
   * 所以「这一行要被插入」必须是**独立事实**，不能从值里反推。
   */
  /** 每个显式新增行的已编辑格数。零格时仍有一次 DEFAULT 插入待提交。 */
  private readonly blankRows = new Map<number, number>();
  private rowOffset = 0;
  private valueRevision = 0;

  constructor(payload: ColumnarPayload | ColumnarReader) {
    this.reader = payload instanceof ColumnarReader ? payload : new ColumnarReader(payload);
  }

  get rowCount(): number {
    return this.reader.rowCount;
  }

  get columnCount(): number {
    return this.reader.columnCount;
  }

  columnName(c: number): string {
    return this.reader.columnName(c);
  }

  /** 追加新行时的偏移（粘贴追加行后 rowCount 需要包含它们） */
  get extraRows(): number {
    return this.rowOffset;
  }

  setExtraRows(n: number): void {
    this.rowOffset = Math.max(0, Math.floor(n));
  }

  get totalRows(): number {
    return this.reader.rowCount + this.rowOffset;
  }

  get revision(): number {
    return this.valueRevision;
  }

  /** 原始值（不含脏标记覆盖） */
  raw(row: number, col: number): CellValue {
    if (row >= this.reader.rowCount) return null;
    return this.reader.decodeCell(row, col);
  }

  /** 展示值：脏单元格优先 */
  value(row: number, col: number): CellValue {
    const d = this.dirtyCellAt(row, col);
    if (d) return d.value;
    return this.raw(row, col);
  }

  /** 只固定稀疏的草稿覆盖；读取仍按需解原始列式数据。 */
  snapshotValueAt(): (row: number, col: number) => CellValue {
    const dirty = new Map(this.dirty);
    return (row, col) => {
      const cell = dirty.size ? dirty.get(cellKey(row, col)) : undefined;
      return cell ? cell.value : this.raw(row, col);
    };
  }

  dirtyCellAt(row: number, col: number): Readonly<DirtyCell> | undefined {
    return this.dirty.size ? this.dirty.get(cellKey(row, col)) : undefined;
  }

  isDirty(row: number, col: number): boolean {
    return this.dirtyCellAt(row, col) !== undefined;
  }

  invalidReason(row: number, col: number): string | undefined {
    return this.dirtyCellAt(row, col)?.invalid;
  }

  setDirty(row: number, col: number, value: string | null, invalid?: string, valueKind?: 'literal' | 'sql-expr'): void {
    const cell: DirtyCell = invalid ? { value, invalid } : { value };
    // V10：只在确实是表达式时写 valueKind，字面量保持字段缺省（既有调用方零改动）
    if (valueKind === 'sql-expr') cell.valueKind = 'sql-expr';
    const key = cellKey(row, col);
    const count = this.blankRows.get(row);
    if (count !== undefined && !this.dirty.has(key)) this.blankRows.set(row, count + 1);
    this.dirty.set(key, cell);
    this.valueRevision++;
  }

  /** V10：读取某格的值形态（缺省 literal） */
  valueKindOf(row: number, col: number): 'literal' | 'sql-expr' {
    return this.dirty.get(cellKey(row, col))?.valueKind ?? 'literal';
  }

  clearCell(row: number, col: number): void {
    if (!this.dirty.delete(cellKey(row, col))) return;
    this.valueRevision++;
    const count = this.blankRows.get(row);
    if (count !== undefined) this.blankRows.set(row, count - 1);
  }

  /**
   * T38：快照某格**当前**的待提交状态；返回 null = 该格干净（不是「值是 NULL」）。
   *
   * 撤销栈靠它拿到 before —— 这是「撤销后回到干净」与「撤销后留下一个 NULL 草稿」
   * 的唯一区别，两者在预览里是两条不同的 SQL。
   */
  snapshotCell(row: number, col: number): Omit<CellState, 'row' | 'col'> | null {
    const d = this.dirty.get(cellKey(row, col));
    if (!d) return null;
    return { ...d, valueKind: d.valueKind ?? 'literal' };
  }

  clearAll(): void {
    if (this.dirty.size) this.valueRevision++;
    this.dirty.clear();
    this.blankRows.clear();
  }

  /** T19：把某一行标记为「显式新增的空白行」——保存时必须插入 */
  markBlankRow(row: number): void {
    if (!this.blankRows.has(row)) this.blankRows.set(row, 0);
  }

  /** T38：撤销「新增空白行」时把标记一并撤掉（只清脏格会留下空壳行） */
  unmarkBlankRow(row: number): void {
    this.blankRows.delete(row);
  }

  isBlankRow(row: number): boolean {
    return this.blankRows.has(row);
  }

  /** 升序的空白行行号（保存预演据此补出「一个值都没有」的 INSERT） */
  blankRowList(): number[] {
    return [...this.blankRows.keys()].sort((a, b) => a - b);
  }

  get dirtyCount(): number {
    let count = this.dirty.size;
    for (const edited of this.blankRows.values()) if (!edited) count++;
    return count;
  }

  /** 脏单元格列表，供保存预演与构造 mutation */
  dirtyCells(): { row: number; col: number; column: string; value: string | null; invalid?: string; valueKind?: 'literal' | 'sql-expr' }[] {
    const out: { row: number; col: number; column: string; value: string | null; invalid?: string; valueKind?: 'literal' | 'sql-expr' }[] = [];
    for (const [k, v] of this.dirty) {
      const [r, c] = k.split(':').map(Number);
      const cell: { row: number; col: number; column: string; value: string | null; invalid?: string; valueKind?: 'literal' | 'sql-expr' } =
        { row: r, col: c, column: this.columnName(c), value: v.value, invalid: v.invalid };
      if (v.valueKind === 'sql-expr') cell.valueKind = 'sql-expr';
      out.push(cell);
    }
    return out.sort((a, b) => a.row - b.row || a.col - b.col);
  }

  /** 解可视区 —— 滚动时唯一该调用的方法 */
  decodeRange(start: number, end: number): CellValue[][] {
    const to = Math.min(end, this.reader.rowCount);
    if (to <= start) return [];
    return this.reader.decodeRowRange(start, to);
  }
}

/** 默认焦点和构造时的 1×1 选区不代表用户选中了第一行。 */
export type GridRowIntent = 'clear' | 'row' | 'cell' | 'focus';

/** 点击打开源表时才读取选区，保留当前视图以便局部筛选映射到原始行。 */
export function selectedGridRow(
  source: GridDataSource,
  expected: ColumnarPayload,
  selection: SelectionModel,
  intent: GridRowIntent,
) {
  if (intent === 'clear' || source.reader.payload !== expected || selection.hasColumnSelection) return null;
  const rows = selection.selectedRows;
  const ranges = selection.ranges;
  if (rows.length > 1 || ranges.length > 1) return null;
  const range = ranges[0];
  if (range && range.r0 !== range.r1) return null;
  // 翻页和 Home/End 只移动焦点，矩形选区可能还留在上一行。
  const row = intent === 'row' ? rows[0] : selection.focus.row;
  if (!Number.isInteger(row) || row < 0 || row >= source.rowCount) return null;
  if (rows.length && rows[0] !== row) return null;
  if (intent === 'cell' && !range) return null;
  if (intent !== 'focus' && range && range.r0 !== row) return null;
  return { source, row };
}

/** 创建一次，payload 变化时重建 */
export function useGridDataSource(payload: ColumnarPayload | null): GridDataSource | null {
  const ref = useRef<GridDataSource | null>(null);
  return useMemo(() => {
    if (!payload) return null;
    ref.current = new GridDataSource(payload);
    return ref.current;
  }, [payload]);
}

// ---------- V14：列头「显示数据类型」开关（localStorage） ----------

/**
 * 存储键（版本号进键名，将来改语义可直接换键而不是迁移旧值）。
 *
 * 🔴 读写与 `prefs/preferences.ts` 同口径：**全部 try/catch 静默降级**。
 *    隐私模式 / 配额满 / 无 window（单测 node 环境）都只影响"下次启动的默认值"，
 *    不值得为它打断用户。
 */
export const SHOW_COLUMN_TYPES_KEY = 'dbstudio.grid.showColumnTypes.v1';

/** 读开关。**默认关** —— 类型文本会挤占列名空间，用户要才开 */
export function loadShowColumnTypes(): boolean {
  try {
    return window.localStorage.getItem(SHOW_COLUMN_TYPES_KEY) === '1';
  } catch {
    return false;
  }
}

/** 写开关；写失败静默（只影响下次启动） */
export function saveShowColumnTypes(on: boolean): void {
  try {
    window.localStorage.setItem(SHOW_COLUMN_TYPES_KEY, on ? '1' : '0');
  } catch {
    // 静默降级
  }
}

/**
 * V14：列头要显示的类型文本。
 *
 * 取值优先级：
 *  ① 宿主给的 `dataType`（表标签来自 TableMeta.columns，形如 `varchar(255)`）；
 *  ② 没有则退回列式载荷的 `typeCode`（查询结果列只有类型码，没有 MySQL 精确类型）。
 * 两处都拿不到 → **null**（渲染层据此整个不渲染类型节点 —— 红线：不许显示 undefined）。
 */
export function columnTypeText(
  dataType: string | undefined | null,
  typeCode: number | null | undefined,
): string | null {
  if (typeof dataType === 'string' && dataType.trim() !== '') return dataType;
  return typeCodeLabel(typeCode);
}

/**
 * typeCode → 类型名。
 *
 * 名字直接取 core-ipc-codec 已有的 `typeCodeName`（0=NULL 1=F64 2=BOOL 3=STR
 * 4=BIN 5=DATE），**不另写一份映射** —— 两处并存必然漂移。
 *
 * 两种「拿不到」都返回 null（渲染层因此不显示，而不是显示 `UNKNOWN(7)` / `NULL`）：
 *  - 码不在表内：typeCodeName 会回 `UNKNOWN(<code>)`，那是诊断串不是给用户看的类型名；
 *  - typeCode = NULL(0)：载荷里它既表示「整列 NULL」也表示「没有类型信息」
 *    （主进程构造查询结果描述符时统一传 0），无脑显示会把每一列都贴上 NULL 标签。
 */
export function typeCodeLabel(code: number | null | undefined): string | null {
  if (typeof code !== 'number' || !Number.isFinite(code)) return null;
  if (code === TypeCode.NULL) return null;
  const name = typeCodeName(code);
  return name.startsWith('UNKNOWN(') ? null : name;
}

// ---------- V15：JOIN 结果列的来源表名 ----------

/**
 * 归一化来源表名。null / undefined / 空串 / 纯空白一律归一为 null ——
 * 渲染层只判 null 一种空，不用在 JSX 里写三重判断（漏一处就会渲染出
 * 「来源表：undefined」这种比没有更糟的文案）。
 */
export function sourceTableOf(descriptor: ColumnDescriptor | null | undefined): string | null {
  const t = descriptor?.sourceTable;
  if (typeof t !== 'string') return null;
  const s = t.trim();
  return s === '' ? null : s;
}

/**
 * 把「列式载荷的列描述符」对齐到渲染层的列数组。
 *
 * 下标对齐是常态（两个宿主都是按 payload.columns 顺序建 GridColumn）；
 * 名字对不上（宿主按 schema 建列、或过滤/重排过）时按列名回找一次；
 * 仍然找不到 → null（降级：不显示类型也不显示来源表，绝不猜）。
 *
 * 只在列数级别跑（≤ 几百列）且被 useMemo 缓存，不在滚动热路径上。
 */
export function matchColumnDescriptor(
  names: readonly { name: string }[],
  payloadColumns: readonly ColumnDescriptor[],
  index: number,
): ColumnDescriptor | null {
  const want = names[index]?.name;
  if (want === undefined) return null;
  const direct = payloadColumns[index];
  if (direct && direct.name === want) return direct;
  for (let i = 0; i < payloadColumns.length; i++) {
    const d = payloadColumns[i];
    if (d && d.name === want) return d;
  }
  return null;
}

// ---------- V19：分组行条纹的取值 ----------

/**
 * 取整列的展示值（走 `source.value`，含脏单元格叠加层）。
 *
 * 🔴 只在「换分组列 / 换数据源 / 行数变化」时调用一次（调用方 useMemo），
 *    **绝不能放进滚动热路径** —— 它是 O(rowCount) 的全列解码。
 *    条纹表由 groupStripe.buildGroupStripes 预计算成 Uint8Array 后，
 *    行渲染就只剩一次下标读取（见 DataGrid 的 stripeClassAt 调用）。
 */
export function columnValues(source: GridDataSource, col: number): unknown[] {
  const n = source.totalRows;
  const out: unknown[] = new Array(n);
  for (let r = 0; r < n; r++) out[r] = source.value(r, col);
  return out;
}

// ---------- V22：加载更多 / 大表警告 ----------

export interface LoadMoreInput {
  /** 已加载行数 */
  loaded: number;
  /** 估算总行数（InnoDB 近似值）；null = 宿主没给 */
  estimated: number | null;
  /** 结果集碰到硬预算上限 */
  truncated?: boolean;
  /** 服务端探明确实还有下一批 */
  hasMore?: boolean;
}

export interface LoadMoreState {
  /** 提示条是否出现（有更多 或 命中大表警告二者之一） */
  visible: boolean;
  /** 是否还有更多（决定「加载更多」按钮是否渲染） */
  hasMore: boolean;
  /** 主文案：已加载的行数及查询状态 */
  loadedText: string;
  /** 估算文案（null = 宿主没给估算值，不显示） */
  estimateText: string | null;
  /** 大表警告文案（null = 未命中阈值） */
  warnText: string | null;
}

function fmtRows(n: number): string {
  return n.toLocaleString('en-US');
}

/** 底部提示条统一采用服务端分页信号。行数估算仅用于显示。 */
export function loadMoreState(input: LoadMoreInput): LoadMoreState {
  const ls = loadState(input.loaded, input.estimated);
  const truncated = input.truncated === true;
  const hasMore = !truncated && input.hasMore === true;
  const warn = shouldWarnLargeTable(ls.estimated);
  const suffix = truncated ? '（已达大小上限，结果已截断）' : hasMore ? '，还有更多' : '';

  return {
    visible: truncated || hasMore || warn,
    hasMore,
    loadedText: `已加载 ${fmtRows(ls.loaded)} 行${suffix}`,
    estimateText: ls.estimated == null ? null : `约 ${fmtRows(ls.estimated)} 行（InnoDB 估算）`,
    warnText:
      warn && ls.estimated != null
        ? `该表约 ${fmtRows(ls.estimated)} 行，超过 ${fmtRows(LARGE_TABLE_THRESHOLD)} 行，建议先筛选`
        : null,
  };
}
