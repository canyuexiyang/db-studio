/**
 * T47：网格**六种状态**各自的判定与文案（纯逻辑）。
 *
 * ## 为什么要收在一处
 *
 * 报告 §8.2 第 3 条：加载中、加载失败、零行、尚未查询、已截断、已断开，
 * 过去都可能落到同一块空白区域 —— 用户看到「一片白」时无从判断是
 * 「还没查」「查了没有」「查挂了」还是「连接掉了」。四种情况的下一步动作
 * 完全不同（等 / 加筛选 / 看重试 / 重连），共用一块空白等于逼用户猜。
 *
 * 现在：
 *  - 前五种（断开/加载中/失败/未查询/零行）由 `GridStateBlock` 各自渲染，
 *    各有 `data-testid="grid-state-<kind>"`，文案与提示互不重叠；
 *  - **已截断**不是空白态：它发生在「有行」的时候，表现形式是网格下方的
 *    提示条 + 行数口径（`rowCountBasis()` 返回 `truncated`）。
 *
 * ## 优先级（改之前先看）
 *
 * `loading > error`：重试时应当立刻显示加载中，而不是继续挂着上一次的错误。
 * `error > disconnected`：有失败原因时先给原因（原因里通常已经包含连接错误），
 * 只说「已断开」会把可用信息丢掉。
 * `disconnected > 其余`：连接没了，零行/未查询都是次生现象。
 */

import type { TableLoadError } from '../workspace/tableReload';

export const FILTER_CHANGE_FAILED = '筛选变更未应用';
export type GridStateKind = 'disconnected' | 'loading' | 'error' | 'idle' | 'empty' | 'truncated' | 'schema-changed' | 'ready';

export interface GridStateInput {
  /** 连接当前不可用（未连接 / 已断开 / 握手失败） */
  disconnected: boolean;
  loading: boolean;
  /** 最近一次加载的真实错误文案；null = 没出错 */
  error: TableLoadError | null;
  /** 是否已经有载荷（null payload 且没在加载 = 尚未查询） */
  hasPayload: boolean;
  rowCount: number;
  truncated?: boolean;
  schemaMismatch?: boolean;
  /**
   * 草稿新增行数（source.extraRows）。
   * 🔴 空表下用户点了「新增空白行」时 payload.rowCount 仍是 0，若继续判 empty
   *    就整块不渲染 DataGrid —— 刚加的行看不见，界面像「点了没反应」。
   *    有草稿行时按 ready 处理，把网格交回去显示草稿。
   */
  extraRows?: number;
  /**
   * 当前是否应用了有效筛选条件（由宿主用 effectiveConditionCount 之类的既存纯函数
   * 从 tab.filter 派生）。零行时用来区分「筛选把数据筛没了」与「表里本来就没数据」：
   * 两者的下一步动作完全不同（放宽/清空条件 vs 新增行），不能共用一句文案。
   */
  hasFilter?: boolean;
}

export interface GridState {
  kind: GridStateKind;
  /** 主文案（一句话说清现在是什么状态） */
  title: string;
  /** 次文案（下一步能做什么）；空串 = 不显示 */
  hint: string;
  retryLabel?: string;
  /** 语义色调，渲染层映射到 CSS 类，避免各处自己拼颜色 */
  tone: 'muted' | 'error' | 'warn' | 'normal';
}

const DISCONNECTED: GridState = {
  kind: 'disconnected',
  title: '连接已断开',
  hint: '重新连接后可直接刷新数据；已提交的改动不受影响。',
  tone: 'warn',
};
const LOADING: GridState = { kind: 'loading', title: '正在加载数据…', hint: '', tone: 'muted' };
const IDLE: GridState = {
  kind: 'idle',
  title: '尚未查询',
  hint: '点「刷新数据」加载这张表的内容。',
  tone: 'muted',
};
/** 有筛选但零行：数据被条件筛掉了，提示放宽/清空，别让用户以为表是空的 */
const EMPTY_WITH_FILTER: GridState = {
  kind: 'empty',
  title: '当前筛选条件下没有数据',
  hint: '放宽或清空筛选条件后再看；表里可能有数据，只是都被筛掉了。',
  tone: 'muted',
};
/** 无筛选且零行：表里确实没有数据，提示新增行 */
const EMPTY_NO_FILTER: GridState = {
  kind: 'empty',
  title: '这张表还没有数据',
  hint: '点「新增空白行」加一行草稿，保存后写入这张表。',
  tone: 'muted',
};

export function resolveGridState(input: GridStateInput): GridState {
  if (input.loading) return LOADING;
  if (input.error) {
    if (typeof input.error !== 'string' && input.error.kind === 'hidden-column') return {
      kind: 'error', title: '无法加载原视图', hint: input.error.message,
      retryLabel: '清空筛选和排序后加载', tone: 'error',
    };
    if (typeof input.error !== 'string') return {
      kind: 'error',
      title: FILTER_CHANGE_FAILED,
      hint: input.error.message,
      retryLabel: '重新加载原结果',
      tone: 'error',
    };
    return {
      kind: 'error',
      title: '加载失败',
      // 原始错误必须露出来：只说「加载失败」等于让用户去猜
      hint: input.error,
      tone: 'error',
    };
  }
  if (input.disconnected) return DISCONNECTED;
  if (!input.hasPayload) return IDLE;
  if (input.schemaMismatch) return {
    kind: 'schema-changed',
    title: '表结构已变更',
    hint: '列定义和已加载数据不一致，请刷新后再编辑。',
    tone: 'warn',
  };
  if (input.rowCount === 0) {
    if (input.truncated) return {
      kind: 'truncated',
      title: '首行超过结果大小上限',
      hint: '请在查询编辑器中选择需要的列。',
      tone: 'warn',
    };
    if ((input.extraRows ?? 0) > 0) {
      return { kind: 'ready', title: '', hint: '', tone: 'normal' };
    }
    return input.hasFilter === true ? EMPTY_WITH_FILTER : EMPTY_NO_FILTER;
  }
  return { kind: 'ready', title: '', hint: '', tone: 'normal' };
}

/** 空白态才需要占位块；ready 交回网格自己渲染 */
export function needsStateBlock(state: GridState): boolean {
  return state.kind !== 'ready';
}

export type RowCountBasis = 'none' | 'exact' | 'estimated' | 'truncated' | 'loaded';

export interface RowCountInfo {
  basis: RowCountBasis;
  /** 直接可显示的文案；basis === 'none' 时为空串 */
  label: string;
  /** 数字是否可信（估算/截断都不等于真实总数） */
  exact: boolean;
}

/**
 * 行数口径。
 *
 * 报告 §8.2 第 4 条：行数状态要区分**精确 / 估算 / 可继续加载 / 截断**。
 * 过去状态栏只有一个「约 N 行」，三类数字混在一起，用户会拿估算值去做
 * 「导出的是不是全量」这种判断。
 */
export function rowCountBasis(input: {
  rowCount: number;
  /** information_schema 估算值（不做全表 COUNT） */
  estimated: number | null | undefined;
  truncated: boolean;
  hasMore?: boolean;
  /** 是否已查询（未查询时不给任何数字） */
  hasPayload: boolean;
}): RowCountInfo {
  if (!input.hasPayload) return { basis: 'none', label: '', exact: false };
  const loaded = input.rowCount;
  if (input.truncated) {
    const est = input.estimated;
    const base = `已加载 ${loaded.toLocaleString('zh-CN')} 行`;
    return {
      basis: 'truncated',
      // 截断时必须同时说「还有更多」+ 总数是估算 —— 否则会被读成「全部就这么多」
      label: est != null && est > loaded ? `${base}（已截断，约 ${est.toLocaleString('zh-CN')} 行）` : `${base}（已截断）`,
      exact: false,
    };
  }
  if (input.hasMore) {
    const base = `已加载 ${loaded.toLocaleString('zh-CN')} 行`;
    const estimated = input.estimated;
    return {
      basis: 'loaded',
      label: estimated != null && estimated > loaded ? `${base}（约 ${estimated.toLocaleString('zh-CN')} 行）` : base,
      exact: false,
    };
  }
  if (input.hasMore === false) return { basis: 'exact', label: `${loaded.toLocaleString('zh-CN')} 行`, exact: true };
  if (input.estimated != null && input.estimated > loaded) {
    return {
      basis: 'estimated',
      label: `约 ${input.estimated.toLocaleString('zh-CN')} 行`,
      exact: false,
    };
  }
  return { basis: 'exact', label: `${loaded.toLocaleString('zh-CN')} 行`, exact: true };
}
