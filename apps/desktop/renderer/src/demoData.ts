/**
 * Demo 数据集 —— 让 UI 可以独立于主进程开发。
 *
 * 接真数据时替换 `buildDemoPayload()` 的返回值即可，组件不用改。
 * 刻意造了 5 万行：网格必须在这个量级下验证"只解可视区"真的生效。
 */

import { encodeColumnar } from '@dbstudio/core-ipc-codec';import { buildTree, type TreeNode } from '@dbstudio/core-tree-view';
import type { TableMeta, ColumnMeta, DatabaseMeta } from '@dbstudio/core-schema-cache';
import type { PaletteItem } from '@dbstudio/core-command-palette';
import { defaultConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';

function col(name: string, over: Partial<ColumnMeta> = {}): ColumnMeta {
  return {
    name,
    dataType: 'varchar(64)',
    nullable: true,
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

export const DEMO_TABLE_META: TableMeta = {
  name: 'order',
  kind: 'table',
  comment: '订单表（demo）',
  estimatedRows: 12_450_000,
  engine: 'InnoDB',
  collation: 'utf8mb4_general_ci',
  /**
   * 🔴 每列都带 comment（缺陷 5 的验证靶子）：详情面板的字段区现在把注释
   * 常驻显示在第二行。demo 数据不带注释的话，e2e:ui 与浏览器 dev 模式下
   * 这块永远是空的 —— 改了样式却看不出效果，等于没验证。
   */
  columns: [
    col('id', { dataType: 'bigint', isPrimaryKey: true, autoIncrement: true, nullable: false, comment: '订单主键，自增' }),
    col('order_no', { dataType: 'varchar(32)', nullable: false, comment: '业务订单号，全局唯一' }),
    col('user_id', { dataType: 'bigint', nullable: false, comment: '下单用户 ID（关联 user.id）' }),
    col('amount', { dataType: 'decimal(12,2)', nullable: false, comment: '订单金额（元，含税）' }),
    col('status', { dataType: "enum('paid','unpaid','refunded')", nullable: false, comment: '支付状态：已付/未付/已退款' }),
    // T37：刻意用 datetime(6) 且**带微秒** —— 日期控件的保真断言需要一个会丢微秒的靶子
    col('created_at', { dataType: 'datetime(6)', nullable: false, comment: '下单时间（含微秒）' }),
    col('remark', { dataType: 'varchar(255)', comment: '买家备注，可为空' }),
  ],
};

const STATUSES = ['paid', 'unpaid', 'refunded'];
const ORDER_NO_BASE = 100_000;
/** 下单用户循环分配。订单生成、外键候选和反向查询共用同一值域。 */
export const DEMO_ORDER_USERS = { first: 1000, count: 900 } as const;

/** 只识别支付状态的单项模板。返回一个生成周期内的命中位置，null 表示不处理。 */
function statusOffsets(where: string, values: unknown[] = []): number[] | null {
  let negate = false;
  let arity = 1;
  switch (where) {
    case '`status` IS NULL': return [];
    case '`status` IS NOT NULL': arity = 0; negate = true; break;
    case '`status` = ?': break;
    case '`status` <> ?':
    case '`status` != ?': negate = true; break;
    default: {
      const list = /^`status` (NOT )?IN \((\?(?:, \?)*)\)$/.exec(where);
      if (!list) return null;
      negate = !!list[1];
      // 第一个问号之后，每个「, ?」都对应一个绑定值。
      arity = 1 + (list[2].length - 1) / 3;
    }
  }
  if (!Array.isArray(values) || values.length !== arity) return [];
  const matched = new Set<number>();
  for (const value of values) {
    // 列非空。IN 中的 NULL 不贡献命中，而 NOT IN 遇到 NULL 不可能为真。
    if (value === null && !negate) continue;
    if (typeof value !== 'string') return [];
    // 演示列 utf8mb4_general_ci 的英文标签忽略大小写及尾部普通空格，不吃制表或换行。
    let end = value.length;
    while (end > 0 && value[end - 1] === ' ') end--;
    const index = STATUSES.indexOf(value.slice(0, end).toLowerCase());
    if (index >= 0) matched.add(index);
  }
  return STATUSES.flatMap((_, i) => matched.has(i) !== negate ? [i] : []);
}

/** 直接从筛选结果中的零基位置还原原始行号，表尾可能不足一个周期。 */
export function demoStatusRows(where: string, params: unknown[] | undefined, rows: number) {
  const offsets = statusOffsets(where, params);
  if (!offsets) return null;
  if (!offsets.length) return { total: 0, offsets, sourceIndex: undefined };
  const cycle = STATUSES.length;
  const total = Math.floor(rows / cycle) * offsets.length + offsets.filter(i => i < rows % cycle).length;
  const sourceIndex = (position: number) =>
    Math.floor(position / offsets.length) * cycle + offsets[position % offsets.length];
  return { total, offsets, sourceIndex };
}

/** 支付状态主排序。每个状态只保存首行与组长，分页时从结果位置跳到原行。 */
export function demoStatusOrder(
  range: { start: number; stride: number; total: number; offsets?: readonly number[] },
  statusDescending: boolean, idDescending: boolean,
) {
  const { start, stride, total, offsets } = range;
  const cycle = STATUSES.length;
  // 连续主键每三行重复，用户订单的步长 900 则始终属于同一个状态。
  const period = stride % cycle === 0 ? 1 : cycle;
  const step = period * stride;
  // 若已筛选状态，首轮仅有命中的成员。主键范围则可能从任意状态起步。
  const starts = offsets ?? Array.from({ length: period }, (_, i) => start + i * stride);
  const groups = starts.slice(0, total).map((first, i) => ({
    first, size: Math.ceil((total - i) / starts.length),
  }));
  groups.sort((a, b) => (a.first % cycle - b.first % cycle) * (statusDescending ? -1 : 1));
  return (position: number) => {
    for (const group of groups) {
      if (position < group.size) {
        return group.first + (idDescending ? group.size - 1 - position : position) * step;
      }
      position -= group.size;
    }
    throw new RangeError('演示支付状态排序位置越界');
  };
}

/** 在连续编号中定位。先验证小数位全为零，避免转成 Number 时非整数被舍入。 */
export function demoIdOffset(value: unknown, count: number, first = 1): number | null {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\+?\d+(?:\.0+)?$/.test(text)) return null;
    value = Number(text);
  }
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= first && value - first < count
    ? value - first : null;
}

/** 连续主键 1..rows 中，小于（或小于等于）给定值的行数。 */
function idRank(value: unknown, rows: number, inclusive: boolean): number | null {
  let whole: number;
  let fractional: boolean;
  if (typeof value === 'number' && Number.isFinite(value)) {
    whole = Math.floor(value);
    fractional = whole !== value;
  } else if (typeof value === 'string') {
    const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(value.trim());
    if (!match) return null;
    if (match[1] === '-') return 0;
    // 只有可能落在表内的整数部分需要转换。小数只看是否非零，不能先转浮点。
    const digits = match[2].replace(/^0+/, '');
    if (digits.length > String(rows).length) return rows;
    whole = Number(digits);
    fractional = /[1-9]/.test(match[3] ?? '');
  } else return null;
  return Math.min(rows, Math.max(0, whole - (inclusive || fractional ? 0 : 1)));
}

/** 只认 core-filter 的单项模板。返回原表起始偏移和命中行数，null 表示不处理。 */
export function demoIdRange(where: string, params: unknown[] | undefined, rows: number) {
  const values = params === undefined ? [] : params;
  let start: number | null = 0;
  let end: number | null = rows;
  let arity = 1;
  switch (where) {
    case '`id` > ?': start = idRank(values?.[0], rows, true); break;
    case '`id` >= ?': start = idRank(values?.[0], rows, false); break;
    case '`id` < ?': end = idRank(values?.[0], rows, false); break;
    case '`id` <= ?': end = idRank(values?.[0], rows, true); break;
    case '`id` BETWEEN ? AND ?':
      arity = 2;
      start = idRank(values?.[0], rows, false);
      end = idRank(values?.[1], rows, true);
      break;
    case '`id` IS NULL': return { start: 0, total: 0 };
    case '`id` IS NOT NULL': arity = 0; break;
    default: return null;
  }
  if (!Array.isArray(values) || values.length !== arity || start === null || end === null) {
    return { start: 0, total: 0 };
  }
  return { start, total: Math.max(0, end - start) };
}

/** 订单与明细使用同一编号规则，但两表行数不同。只接受生成器能产生的完整编号。 */
export function demoOrderOffset(value: unknown, rows: number): number | null {
  if (typeof value !== 'string' || !/^NO[1-9]\d{5,7}$/.test(value)) return null;
  const offset = Number(value.slice(2)) - ORDER_NO_BASE;
  return offset >= 0 && offset < rows ? offset : null;
}

/** 订单号按文本排序。先访问短号，再按 0..9 追加一位，只收集需要的候选。 */
export function demoOrderCandidates(rows: number, keyword: string, count: number) {
  const items: { value: string; label: string }[] = [];
  const last = ORDER_NO_BASE + rows - 1;
  if (keyword.length > String(last).length + 2) return items;
  const term = keyword.toUpperCase();

  // 后面只能再接数字。枚举关键词可拆成的「已匹配头部 + 待补数字」，
  // 包括空头部（关键词整个落在后续位）。保留位数，不能把 005 当成一位。
  const endings: { head: string; scale: number; tail: number }[] = [];
  for (let i = term.length - 1; i >= 0 && /[0-9]/.test(term[i]); i--) {
    endings.push({ head: term.slice(0, i), scale: 10 ** (term.length - i), tail: Number(term.slice(i)) });
  }
  function visit(n: number) {
    const value = 'NO' + n;
    const found = value.includes(term);
    if (found && n >= ORDER_NO_BASE) items.push({ value, label: value });
    if (n * 10 > last || items.length >= count) return;
    // 若紧接着补齐关键词就越界，插入更多数字只会更大，整支无需展开。
    if (!found && !endings.some(e => value.endsWith(e.head) && n * e.scale + e.tail <= last)) return;
    for (let d = 0; d < 10 && n * 10 + d <= last && items.length < count; d++) visit(n * 10 + d);
  }
  for (let d = 1; d <= 9 && items.length < count; d++) visit(d);
  return items;
}

/** 造 rows。刻意让部分行为 NULL，用来验证 NULL 与空串的视觉区分 */
export function buildDemoPayload(n: number, offset = 0, step = 1, sourceIndex?: (position: number) => number) {
  const rows: unknown[][] = new Array(n);
  for (let i = 0; i < n; i++) {
    const position = offset + i * step;
    const r = sourceIndex ? sourceIndex(position) : position;
    rows[i] = [
      String(r + 1), // R10 副作用：BIGINT 也是字符串
      `NO${ORDER_NO_BASE + r}`,
      String(DEMO_ORDER_USERS.first + (r % DEMO_ORDER_USERS.count)),
      (r % 5000) === 0 ? null : ((r * 37) % 100000 / 100).toFixed(2),
      STATUSES[r % STATUSES.length],
      // 微秒随行号递增，任何「过一遍 Date」的实现都会把它抹成 .000 或四舍五入到毫秒
      `2026-09-${String(1 + (r % 28)).padStart(2, '0')} 15:04:05.${String(r % 1_000_000).padStart(6, '0')}`,
      r % 17 === 0 ? null : r % 5 === 0 ? '' : `备注 ${r}`,
    ];
  }
  // 第三参传列定义 dataType：把数值列还原成真正的数值（R10 字符串化的逆操作）
  return encodeColumnar(
    rows,
    DEMO_TABLE_META.columns.map((c) => c.name),
    DEMO_TABLE_META.columns.map((c) => c.dataType),
  );
}

/**
 * 0.7.1：非结果集语句（UPDATE / INSERT / DELETE / DDL）的载荷。
 *
 * 真主进程对这类语句返回的是「0 列 0 行」的合法空载荷（MySQL 只回 OkPacket）。
 * demo 必须同形，否则「非结果集不画空网格」这条在 demo 上永远测不到。
 */
export function buildDemoEmptyPayload() {
  return encodeColumnar([], [], []);
}

/** demo 后端内存态：连接列表可被"新增/删除"改写，便于 UI 联动验证 */
export const DEMO_CONNECTIONS: ConnectionConfig[] = [
  { ...defaultConnectionConfig(), id: 'c1', name: 'prod_order', group: '生产环境', colorTag: 'red' as const, host: '127.0.0.1', port: 3306, user: 'root' },
  { ...defaultConnectionConfig(), id: 'c2', name: 'local_dev', group: '开发环境', colorTag: 'blue' as const, host: '127.0.0.1', port: 3306, user: 'root' },
];

/**
 * V8 宽表（40 列）—— 冻结列与横向滚动的真机验证靶子。
 *
 * 🔴 为什么必须单独造一张：`order` 只有 7 列（总宽 ~1000px），在 1440 视口里
 *    几乎滚不动，`scrollLeft = 600` 会被钳到 ~200px —— 「冻结列钉住了」
 *    和「根本没滚动」在断言里长得一样，等于没测。
 *    PRD 的验收口径是「宽表横向滚动可用性」，那就得真有一张宽表。
 *
 * 列名刻意带业务语义（metric_01…）而不是 col1…：转置视图（V12）的字段名列
 * 也要靠它验证「列名可读、类型可辨」。
 */
const WIDE_COLUMNS: ColumnMeta[] = [
  col('id', { dataType: 'bigint', isPrimaryKey: true, autoIncrement: true, nullable: false }),
  col('name', { dataType: 'varchar(64)', nullable: false }),
];
for (let i = 1; i <= 38; i++) {
  const n = String(i).padStart(2, '0');
  WIDE_COLUMNS.push(
    col(`metric_${n}`, {
      dataType: i % 3 === 0 ? 'varchar(32)' : i % 3 === 1 ? 'decimal(12,2)' : 'int',
      nullable: i % 5 === 0,
      comment: `宽表指标列 ${i}`,
    }),
  );
}

export const DEMO_WIDE_TABLE_META: TableMeta = {
  name: 'wide_metrics',
  kind: 'table',
  comment: '宽表（40 列，V8 冻结列 / V12 转置的验证靶子）',
  estimatedRows: 2000,
  engine: 'InnoDB',
  collation: 'utf8mb4_general_ci',
  columns: WIDE_COLUMNS,
};

/** 宽表名（demoBackend 靠它路由到匹配的 payload） */
export const DEMO_WIDE_TABLE_NAME = DEMO_WIDE_TABLE_META.name;

/**
 * 造宽表 payload。
 *
 * 🔴 列数必须与 DEMO_WIDE_TABLE_META 一致 —— payload 与 TableMeta 不匹配时，
 *    网格会用 columns[39] 去读一个只有 7 列的 reader，值全是 null，
 *    而**不报错**（这是最难查的一类假绿）。
 * 行数刻意给 2000（不是 50000）：宽表的验证重点是横向，
 * 少一点行数让 e2e 打开更快，纵向虚拟滚动的压力测试已由 order 表覆盖。
 */
export function buildDemoWidePayload(n = 2000, offset = 0, step: 1 | -1 = 1) {
  const rows: unknown[][] = new Array(n);
  for (let index = 0; index < n; index++) {
    const r = offset + index * step;
    const vals: unknown[] = [String(r + 1), `实体 ${r + 1}`];
    for (let i = 1; i <= 38; i++) {
      if (i % 3 === 0) vals.push(i % 7 === 0 ? null : `v${i}-${r % 100}`);
      else if (i % 3 === 1) vals.push(((r * 13 + i * 7) % 99999 / 100).toFixed(2));
      else vals.push((r + i) % 1000);
    }
    rows[index] = vals;
  }
  return encodeColumnar(
    rows,
    WIDE_COLUMNS.map((c) => c.name),
    WIDE_COLUMNS.map((c) => c.dataType),
  );
}

/**
 * C1：触发器/事件的 demo 形态 —— 也走 TableMeta，kind 用 ObjectKind 的
 * trigger/event 扩展（模式/驱动层已落地，core-tree-view 会为它们出
 * 「触发器/事件」类别容器）。触发器/事件没有列与行数：
 * columns 置空、estimatedRows/engine/collation 置 null。
 */
const DEMO_TRIGGER_META: TableMeta = {
  name: 'tr_order_after_update',
  kind: 'trigger',
  comment: '订单更新后同步汇总（demo）',
  estimatedRows: null,
  engine: null,
  collation: null,
  columns: [],
};

const DEMO_EVENT_META: TableMeta = {
  name: 'ev_daily_rollup',
  kind: 'event',
  comment: '每日凌晨汇总订单统计（demo）',
  estimatedRows: null,
  engine: null,
  collation: null,
  columns: [],
};

/** demo 的库元数据。真 IPC 下由 schemaGet 返回同结构的数据 */
export const DEMO_DATABASES: DatabaseMeta[] = [
  {
    name: 'order_db',
    charset: 'utf8mb4',
    collation: 'utf8mb4_general_ci',
    tables: [
      { ...DEMO_TABLE_META },
      { ...DEMO_TABLE_META, name: 'order_item', estimatedRows: 88_000_000 },
      { ...DEMO_TABLE_META, name: 'user', estimatedRows: 320_000 },
      // V8：宽表（40 列）—— 冻结列/横向滚动的真机验证靶子
      { ...DEMO_WIDE_TABLE_META },
      { ...DEMO_TABLE_META, name: 'v_order_summary', kind: 'view', estimatedRows: null },
      { ...DEMO_TRIGGER_META },
      { ...DEMO_EVENT_META },
    ],
  },
  {
    name: 'log_db',
    charset: 'utf8mb4',
    collation: 'utf8mb4_general_ci',
    tables: [{ ...DEMO_TABLE_META, name: 'access_log', estimatedRows: 5_400_000 }],
  },
];

const DEMO_DEV_DATABASES: DatabaseMeta[] = [
  {
    name: 'dev',
    charset: 'utf8mb4',
    collation: 'utf8mb4_general_ci',
    tables: [{ ...DEMO_TABLE_META, name: 'order', estimatedRows: 1200 }],
  },
];

export function buildDemoTree(): TreeNode[] {
  return buildTree({
    connections: DEMO_CONNECTIONS,
    schemas: {
      c1: DEMO_DATABASES,
      c2: DEMO_DEV_DATABASES,
    },
  });
}

export const DEMO_TREE_ROOTS = buildDemoTree();

export function buildPaletteItems(): PaletteItem[] {
  return [
    { id: 't1', title: 'order', subtitle: 'prod_order / order_db', badge: '表', lastUsedAt: Date.now() - 60_000, useCount: 12 },
    { id: 't2', title: 'order_item', subtitle: 'prod_order / order_db', badge: '表', lastUsedAt: Date.now() - 3600_000, useCount: 4 },
    { id: 't3', title: 'user', subtitle: 'prod_order / order_db', badge: '表' },
    { id: 't4', title: 'access_log', subtitle: 'prod_order / log_db', badge: '表' },
    { id: 'v1', title: 'v_order_summary', subtitle: 'prod_order / order_db', badge: '视图' },
  ];
}
