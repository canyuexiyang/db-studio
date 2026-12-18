/**
 * SQL 编辑器面板（PRD §6.4）
 *
 * 这个文件本身是**轻的** —— 它只做编排，CodeMirror 在 `SqlEditorCore` 里
 * 由 `lazyCodemirror()` 动态载入。首屏只多一个 chunk 地址表（E2：≤5KB）。
 *
 * 三条硬约束（改之前先看）：
 *  1. **绝不能静态 import SqlEditorCore** —— 那会让 CodeMirror（782KB 未压缩）
 *     进首屏，直接破 S2 的首屏 ≤1.5MB
 *  2. **执行期间界面不得假死**（§6.4.2）：查询是 await 的，但 UI 状态全部
 *     走 React state，编辑器和网格都还能操作
 *  3. **取消靠 queryId**（R6）：发起瞬间就握句柄，不轮询、不猜
 */

import type { ResultMemory } from '../workspace/resultMemory';
import { Fragment, useLayoutEffect, useCallback, useEffect, useId, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react';
import type { DatabaseMeta } from '@dbstudio/core-schema-cache';
import {
  isValidSnippetName,
  snippetNameTooLongMessage,
  SNIPPET_NAME_MAX,
} from '@dbstudio/core-history/snippet-name';
import { typeCodeName, type ColumnarPayload } from '@dbstudio/core-ipc-codec';
import {
  resolveExecution,
  splitStatements,
  statementAt,
  toggleLineComment,
  wrapExplain,
  formatCount,
  type ExecutionTarget,
  type SqlStatementSpan,
} from '@dbstudio/core-sql-editor';
import { DataGrid, type GridColumn, type DataGridHandle } from '../grid/DataGrid';
import type { GridSnapshotSource } from '../grid/exportSnapshot';
import { GridDataSource } from '../grid/useGridData';
import { FilteredResultRows, scanResultRows } from './resultGridFilter';
import { runQueryBatch, type StatementExecution } from './queryBatch';
import { IconX, IconCheck, IconSave, IconExport, IconBraces, IconStarFilled, IconFolder, IconFileCode, IconRun, IconStop, IconInfo, IconAlert, IconPin, IconChevronLeft, IconChevronRight, IconClock } from '../ui/icons';
// T33：值查看器**只调用不改**（detail/ 归别的并行任务）
import { CellValueModal } from '../detail/CellValueModal';
// T33：结果网格取值的纯逻辑（值与原字节一致 + 回调装配）
import {
  buildResultInspectHandler,
  readResultRow,
  resultDisplayDatabase,
  resultDisplayTable,
  resultSourceValues,
  type ResultCellRef,
  type ResultRowValue,
} from './resultCell';
// T41：SQL 文件文档状态机（脏判定 / 未保存保护 / 文案）
import {
  NO_SQL_FILE,
  fileBadgeText,
  fileDisplayName,
  isFileDirty,
  resolveUnsaved,
  saveButtonLabel,
  unsavedDecision,
  OPEN_BUTTON_TITLE,
  SAVE_AS_BUTTON_TITLE,
  SAVE_BUTTON_TITLE,
  type SqlFileState,
  type SqlFileStamp,
  type UnsavedChoice,
  type UnsavedPrompt,
} from './sqlFileDoc';
// T42：结果标签的集合操作语义（固定 / 关闭其他 / 合并）
import {
  closeOthers,
  displayOrder,
  mergeResults,
  renameTab,
  togglePin,
  describeResultOrigin,
  resultTabTitle,
  type ResultTabMeta,
} from './resultTabs';
// 0.7.1：执行结果文案的唯一真值（SELECT/INSERT/UPDATE/DELETE/DDL 各一套口径）
import { describeRunResult, type RunResultText, type StatementKind } from './resultMessage';
// 0.7.1：非结果集语句的执行摘要卡（替代空网格）
import { RunSummaryCard } from './RunSummaryCard';
import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { PgDatabase } from '@dbstudio/core-schema-cache';
// T28/T29：右键菜单与工具栏执行对象的纯逻辑（不依赖 React/DOM，可单测）
import {
  buildSqlContextMenu,
  describeConnectionTarget,
  executionScopeLegend,
  runTargetLabel,
  type SqlMenuActionId,
} from './sqlEditorMenuModel';
import { historyEntryDetails, historyOutcome, type QueryHistoryItem } from './queryHistoryModel';
// T11/T50：工具栏上的键位提示从动作目录取 —— 手写一份必然与裁定漂移
// （本行原先写着 ⇧⌘R / ⇧⌘E，两个都已被 T11 让位/改键）。
import { displayOf } from '../../../src/shared/action-catalog.js';
// S3：收藏表名（与树、⌘K 命令面板同构的 `${connId}:${db}:${table}` 键）
import { loadFavorites } from '../tree/favorites';
// 契约 §一.1：组件自取后端（demo 降级天然可用），不依赖 App 传 props
import { pickBackend } from '../backend';
// T41：SQL 文件的三个 DTO 还没进 renderer-types 的导出清单（那份清单本轮不让改），
// 与 backend.ts 同口径走**相对路径的 type-only import**（编译后被擦除，零运行时成本）
import type {
  SqlFileReadResult,
  SqlFileSaveRequest,
  SqlFileSaveResult,
  QueryOutcomeDto,
  PgConfirmMutationResult,
} from '../../../src/shared/ipc-channels.js';


// 🔴 只在这里 import【类型】，值一律走 lazyCodemirror()
import type { CompletionForeignKey, SqlEditorHandle } from './SqlEditorCore';
import { isImeComposing } from '../ui/imeGuard';
import { QueryDialog } from './QueryDialog';
import { useMenuBehavior } from '../ui/useMenuBehavior';
import { focusWorkspaceTarget, type QueryFocus } from '../workspace/workspaceFocus';

type CoreModule = typeof import('./sqlWorkspaceRuntime');

let corePromise: Promise<CoreModule> | null = null;
/** 惰性载入 CodeMirror。缓存 promise —— 第二次打开标签页要秒开（E3） */
function lazyCodemirror(): Promise<CoreModule> {
  if (!corePromise) corePromise = import('./sqlWorkspaceRuntime');
  return corePromise;
}

export type SqlFileAction = 'open' | 'save' | 'save-as';

export interface SqlFileActionsHandle {
  fileCommand(action: SqlFileAction): boolean;
  exportResult(): boolean;
}

export interface SqlEditorPanelProps {
  memory?: ResultMemory;
  panelActive?: boolean;
  connId: string | null;
  connName?: string;
  database: string | null;
  postgres?: {
    catalog: PgDatabase | null;
    databases: string[];
    schema: string | null;
    onSchemaChange(schema: string | null): void;
    prepare(sql: string, queryId: string, isDocumentCurrent: () => boolean): Promise<PgConfirmMutationResult | null | false>;
    record?(entry: QueryHistoryItem & { schema: string | null }): void;
  };
  /** E4：补全数据源，只吃内存里的 schema 缓存 */
  databases: DatabaseMeta[];
  /** 0.10.0 P1-07：JOIN 后按外键补 ON；缺省 = 不补（不猜列名） */
  foreignKeys?: CompletionForeignKey[];
  initialSql?: string;
  initialDraftDirty?: boolean;
  /** 工作区会话快照读取的最新正文；编辑时不需要重渲染工作区。 */
  onDraftChange?: (sql: string, dirty: boolean) => void;
  onRun: (req: { connId: string; sql: string; database?: string | null; schema?: string | null; queryId?: string; progressId?: string }) => Promise<{
    payload: ColumnarPayload;
    elapsedMs: number;
    rowCount: number;
    cancelled: boolean;
    truncated: boolean;
    queryId: string | null;
    currentDatabase?: string | null;
    /**
     * 0.7.1：影响行数与语句分类（结果文案的判据）。
     *
     * 全部**可选**：旧宿主（或测试里手写的 onRun）不传时按「结果是 SELECT」
     * 退回旧文案，不让类型升级变成破坏性变更。
     */
    affectedRows?: number;
    insertId?: number | string | null;
    statementKind?: StatementKind;
    info?: string | null;
    warnings?: number;
    /** A12：单表 SELECT 检测结果（主进程 extractSingleTable），null/缺省 = 只读 */
    source?: QueryOutcomeDto['source'];
    postgres?: QueryOutcomeDto['postgres'];
    snapshotQueryId?: string | null;
  }>;
  onCancel: (queryId: string) => Promise<boolean>;
  /**
   * 切换查询目标库（Navicat 式库下拉）。缺省不渲染下拉。
   * 切换只改 tab 的库上下文，不动编辑器文档；执行时由主进程按需补 USE。
   */
  onDatabaseChange?: (database: string | null) => void;
  onToast?: (msg: string) => void;
  readOnlyConn?: boolean;
  /**
   * P1-3 历史回填：把"往这个编辑器写 SQL"的句柄登记给 App 层。
   *
   * CodeMirror 实例由本组件私有持有，React state 够不着 —— 想从命令面板
   * 把历史 SQL 回填进当前标签，只能走这种登记式命令通道。
   * 卸载时以 null 注销；`injectorKey` 是所属查询标签的 id。
   */
  registerInjector?: (key: string, fn: ((sql: string, insert?: boolean | 'history') => void) | null) => void;
  injectorKey?: string;
  /**
   * 0.11.0 UX-03：「最近 SQL」下拉的数据源。
   *
   * 🔴 刻意是**按需拉取**的回调而不是把列表当 prop 传进来：历史随每次执行变化，
   * 常驻 prop 会让 App 每次执行都重渲染所有查询标签（`ws.tabs.map` 里每个都是
   * 独立实例）。用户点开下拉那一刻才拉，拉完只影响本面板。
   *
   * 缺省 = 不渲染该按钮（纯浏览器 demo / 测试里的手写面板都没有历史可拉）。
   */
  onLoadRecentSql?: () => Promise<QueryHistoryItem[]>;
  onOpenHistory?: () => void;
  focusMode?: QueryFocus;
  onFocusMode?: (mode: QueryFocus) => void;
  fileRef?: Ref<SqlFileActionsHandle>;
  gridRef?: Ref<DataGridHandle>;
  /**
   * B7 结果集导出入口：宿主接线后，每个有结果集的页签出现「导出」按钮。
   * req.sql = 产生该结果的那条语句原文；columns = 结果列元数据
   * （typeCode 已映射为可读类型名）。宿主未接时按钮整体隐藏，不许崩。
   */
  onExportResult?: (req: {
    connId: string;
    sql: string;
    database: string | null;
    columns: { name: string; dataType: string }[];
    /**
     * P0-1：结果网格快照（选区/已加载行/可见列）。
     * null = 网格还没挂上（无结果集 / 面板未接线）→ 导出弹窗据此禁用
     * 「选区」「当前已加载」，而不是偷偷改成重查。
     */
    snapshot: GridSnapshotSource | null;
    locallyFiltered: boolean;
    truncated?: boolean;
    queryId?: string | null;
  }) => void;
  /**
   * A12 / T39：结果集来自单表 SELECT 时提供「打开源表」入口。
   *
   * 宿主侧复用既有开表链路（schemaGetTable 拿 PK 定位元数据 → 表格 tab），
   * 写回仍走逐条 SQL 预演红线。
   *
   * `locate` = 用户**在结果里点过的那一行**的原始值（列名 → 原文字符串）。
   * 宿主用 `locateColumns()` 检查该行是否具备完整主键或唯一键。
   */
  onOpenEditableResult?: (req: {
    connId: string;
    database: string;
    table: string;
    schema?: string;
    locate?: ResultRowValue[];
  }) => void;
  /**
   * V17：内联耗时的数据源。**可选** —— 不传时面板用自己最近一次执行的结果
   * （`onRun` 的返回值里本来就有 elapsedMs / rowCount / cancelled），
   * 传了就以宿主为准（多面板共享同一次执行的场景）。
   */
  lastRun?: {
    elapsedMs: number;
    rowCount: number;
    cancelled: boolean;
    /** 0.7.1：本次执行的语句条数（>1 时内联只说「共 N 条语句」，合计行数对混合语句无意义） */
    count?: number;
    /** 0.7.1：单条语句的结果文案（由 describeRunResult 产出，宿主不自己拼文案） */
    single?: RunResultText | null;
  } | null;
  /**
   * SQL 文档未保存状态上报。未绑定文件时 path 为 null。
   *
   * 🔴 为什么要有这条通道：关闭标签 / 退出应用由 App 统一拦截，而这个面板
   *    够不到那两个入口。宿主接上它才能把「文件有未保存改动」纳入
   *    `beforeCloseTab` 的同一口径（本轮 App.tsx 不在改动范围内，故此处只留接口）。
   */
  onFileDirtyChange?: (dirty: boolean, path: string | null) => void;
}

/** 一个结果集 */
type ResultScope = 'all' | 'statement' | 'selection';

interface ResultTab extends ResultTabMeta {
  id: string;
  sql: string;
  /** T42 来源追溯：产生该结果的连接与库 */
  connId: string | null;
  connectionName: string;
  database: string | null;
  scope: ResultScope;
  statementIndex: number;
  statementCount: number;
  batchId?: string;
  /**
   * 产生该结果的语句在编辑器文档中的起始偏移（B6「定位到语句」用）。
   * EXPLAIN 页签存的是被 EXPLAIN 的原语句偏移；拿不到就 null（不显示链接）。
   */
  offset: number | null;
  payload: ColumnarPayload | null;
  released?: boolean;
  elapsedMs: number;
  rowCount: number;
  /**
   * 0.7.1：语句分类。决定渲染「结果网格」还是「执行摘要卡」——
   * 非 SELECT 语句的载荷是 0 列 0 行，画成网格只会给人「查了个空表」的错觉。
   */
  statementKind: StatementKind;
  /** 0.7.1：文案快照（describeRunResult 的输出，三处展示共用同一份） */
  text: RunResultText;
  /** 0.7.1：OkPacket.info 原文（摘要卡里可复制，用于追溯 matched/changed） */
  info: string | null;
  /** 0.7.1：服务端告警数 */
  warnings: number;
  truncated: boolean;
  error: string | null;
  cancelled: boolean;
  /** EXPLAIN 结果走特殊渲染 */
  explain: boolean;
  /** 消息面板文案 */
  message: string;
  /** A12：该结果是否可定位到单表（主进程检测），决定「打开可编辑表格」按钮 */
  source?: QueryOutcomeDto['source'];
  schema?: string | null;
  queryId?: string | null;
}

let tabSeq = 0;
function nextTabId(): string {
  tabSeq += 1;
  return `q${tabSeq}`;
}

/** 统一把异常收敛成可展示的中文串（toast 里绝不出 [object Object]） */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ---------- B6 语句偏移定位 ----------

/**
 * 计算「执行当前语句 / 执行选中」在【编辑器文档】中的偏移区间。
 *
 * ⚠️ 「执行全部」（⌘R）**不**走这里 —— 它按整篇 `splitStatements(docText)` 跑，
 *    见 `execute` 里的说明。这个函数只服务"单条"语义。
 *
 * splitStatements 返回的偏移是相对入参文本的，两种情况要换算：
 *  - 选中执行：入参是选区切片（resolveExecution 还 trim 过），把基准挪到切片起点；
 *    一段选区可以含多条语句 → 返回多条 span
 *  - 光标执行：目标是单条语句，直接复用 statementAt 的定位口径，
 *    找不到精确匹配时按语句原文兜底找第一条相同文本
 */
function statementOffsets(
  docText: string,
  selection: { from: number; to: number } | null,
  target: ExecutionTarget,
  dialect: 'mysql' | 'postgresql' = 'mysql',
): SqlStatementSpan[] {
  if (target.fromSelection && selection) {
    const sliced = docText.slice(selection.from, selection.to);
    const base = selection.from + (sliced.length - sliced.trimStart().length);
    return splitStatements(target.sql, dialect).map((sp) => ({
      ...sp,
      from: base + sp.from,
      to: base + sp.to,
    }));
  }
  const cursor = selection ? selection.from : 0;
  const hit = statementAt(docText, cursor, dialect);
  if (hit && hit.text === target.sql) return [hit];
  const fallback = splitStatements(docText, dialect).find((sp) => sp.text === target.sql);
  return fallback ? [fallback] : [];
}

export function SqlEditorPanel(props: SqlEditorPanelProps) {
  const { connId, database, databases, onToast, onDatabaseChange } = props;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const handleRef = useRef<SqlEditorHandle | null>(null);

  /**
   * 0.11.0 UX-03：「最近 SQL」下拉。
   *
   * 拉取只发生在**点开下拉那一刻**（见 onLoadRecentSql 的 prop 注释）——
   * 列表不常驻 state，避免每次执行都让本面板重渲染。
   */
  const recentPopoverId = useId();
  const recentPopoverRef = useRef<HTMLDivElement>(null);
  const [recentList, setRecentList] = useState<QueryHistoryItem[] | null>(null);
  const [recentLoading, setRecentLoading] = useState(false);
  const [recentError, setRecentError] = useState(false);
  const recentRequest = useRef(0);

  const loadRecent = useCallback(async () => {
    const request = ++recentRequest.current;
    setRecentLoading(true);
    setRecentError(false);
    try {
      const list = (await propsRef.current.onLoadRecentSql?.()) ?? [];
      if (request === recentRequest.current) setRecentList(list);
    } catch {
      if (request === recentRequest.current) setRecentError(true);
    } finally {
      if (request === recentRequest.current) setRecentLoading(false);
    }
  }, []);
  useEffect(() => {
    recentRequest.current++;
    recentPopoverRef.current?.hidePopover();
  }, [connId]);

  const pickRecent = useCallback((item: QueryHistoryItem) => {
    recentPopoverRef.current?.hidePopover();
    handleRef.current?.appendHistory(item.sql);
  }, []);
  const queryIdRef = useRef<string | null>(null);
  const [partial, setPartial] = useState<{ payload: ColumnarPayload; loadedRows: number; index: number } | null>(null);
  const stopProgress = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => {
    stopProgress.current?.();
    stopProgress.current = undefined;
  }, []);
  /** 查询工具栏横向滚动容器（0.9.0：单行 + 左右滑动） */
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const fileMenuId = useId();
  const fileMenuRef = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<'sql' | 'grid'>('sql');

  const [editorTools, setEditorTools] = useState<CoreModule | null>(null);
  const coreLoading = !editorTools;
  const [toolbarScroll, setToolbarScroll] = useState({ left: false, right: false });
  const [running, setRunning] = useState(false);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [elapsedTick, setElapsedTick] = useState(0);
  const [tabs, setTabs] = useState<ResultTab[]>([]);
  const [activeTab, setActiveTab] = useState<string | null>(null);
  const [batch, setBatch] = useState<{
    spans: readonly SqlStatementSpan[];
    statements: StatementExecution[];
  } | null>(null);
  const [batchLogOpen, setBatchLogOpen] = useState(false);
  const [timeoutPrompt, setTimeoutPrompt] = useState(false);
  const [snippetOpen, setSnippetOpen] = useState(false);
  const fileBusyRef = useRef(false);
  /**
   * 已绑定的 SQL 文件按最近读盘/存盘的正文判脏，草稿则按新建时的初始正文判脏。
   */
  const [fileState, setFileState] = useState<SqlFileState>(NO_SQL_FILE);
  const [fileDirty, setFileDirty] = useState(props.initialDraftDirty ?? false);
  /** null 表示恢复的是未保存草稿，没有可撤销回去的原始基线。 */
  const untitledBaselineRef = useRef<string | null>(null);
  /** T41：未保存保护弹窗（prompt + 用户确认后要继续的那个动作） */
  const [unsavedAsk, setUnsavedAsk] = useState<{ prompt: UnsavedPrompt; go: () => void } | null>(null);
  /** T41：保存时发现文件被外部改过 —— 先摆出来让用户选，绝不直接覆盖 */
  const [saveConflict, setSaveConflict] = useState<{ path: string; current: SqlFileStamp | null } | null>(null);
  const closeFilePrompt = useCallback(() => {
    if (saveConflict) setSaveConflict(null);
    else setUnsavedAsk(null);
  }, [saveConflict]);
  /** T42：正在重命名的结果标签 id */
  const [renaming, setRenaming] = useState<string | null>(null);
  /** T42：结果标签右键菜单 */
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  /** T33：结果网格「查看完整值」弹窗（与表网格共用同一个值查看器） */
  const [cellModal, setCellModal] = useState<ResultCellRef | null>(null);
  /**
   * T39：每个结果标签**最后一次点过的行**（tabId → 该行原始值）。
   *
   * 用 ref 而不是 state：它只在点「打开源表」的那一刻被读一次，
   * 进 state 会让每次点单元格都重渲染整个结果区。
   */
  const lastRowRef = useRef<Record<string, ResultRowValue[]>>({});
  /** V17：最近一次执行的结果（耗时/行数/是否取消），渲染在编辑器区域内联 */
  const [lastRun, setLastRun] = useState<{
    elapsedMs: number;
    rowCount: number;
    cancelled: boolean;
    count: number;
    single: RunResultText | null;
  } | null>(null);
  /**
   * P2-18h：多语句执行**中途失败后待续跑的那一批**。
   *
   * 旧行为：第 k 条失败 → 循环 break → 只把失败语句丢进结果区，剩下的静默丢弃。
   * 而前 k-1 条**已经写进库里了**（DML 无隐式事务），用户要么自己删掉重写整段
   * 再跑一遍（前 k-1 条会被重复执行），要么手工删掉前 k-1 条语句再跑剩下的。
   * 两条路都很容易造成重复写入 —— 所以必须给「从失败处继续 / 全部停止」。
   *
   * 存的是**这一批的完整上下文**（spans + 起点 + 连接/库 + 时间戳），
   * 因为继续执行时编辑器里的文本可能已经被用户改过 —— 只能按原来的语句列表跑。
   */
  const [interrupted, setInterrupted] = useState<{
    spans: SqlStatementSpan[];
    /** 失败语句的下标 = 续跑起点（失败那条要重跑，它没生效） */
    from: number;
    connId: string;
    connectionName: string;
    database: string | null;
    schema?: string | null;
    scope: ResultScope;
    /** T42 来源时间：同一批语句共用一个 */
    producedAt: number;
    batchId: string;
  } | null>(null);
  /**
   * S1：编辑器内右键菜单状态；null = 不显示。
   *
   * T28：菜单项是否可用必须与**打开菜单那一刻**的编辑器状态一致 ——
   * 选区/非空快照在开门时用句柄取一次（右键是低频动作，读全文开销可忽略），
   * 不在 React state 里持续镜像文档（那会拖慢输入热路径）。
   */
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    hasSelection: boolean;
    hasText: boolean;
  } | null>(null);
  /** T29：选区字符数（0 = 无选区/已塌陷）。只存数字，值不变时 React 会 bail out */
  const [selChars, setSelChars] = useState(0);
  /**
   * T29：目标连接清单（`connList()`），用于在工具栏显示「连接名 · 环境」。
   *
   * 为什么面板自取而不是等 App 传 props：本组件是 lazy 面板，宿主已有
   * `connections` state，但把连接列表塞进 props 会牵动 App 的接线（本任务
   * 明确不许改 App.tsx）。connList 是既有后端能力，自取不新增依赖。
   */
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;

  /**
   * S3：收藏表名 → `rankTables` 的加权输入。
   *
   * 收藏键是 `${connId}:${database}:${table}`，这里剥出最后一段表名并**按当前
   * 连接/库过滤** —— 否则 A 库收藏的表会跑到 B 库的补全加权里。
   * 按 [connId, database] 记忆：树里改收藏后面板重渲染即生效。
   */
  const favorites = useMemo<string[]>(() => {
    const prefix = connId ? `${connId}:` : null;
    if (prefix === null) return [];
    const dbPrefix = database ? `${prefix}${database}:` : null;
    const out: string[] = [];
    for (const key of loadFavorites()) {
      if (!key.startsWith(prefix)) continue;
      if (dbPrefix !== null && !key.startsWith(dbPrefix)) continue;
      const table = key.slice(key.lastIndexOf(':') + 1);
      if (table !== '') out.push(table);
    }
    return out;
  }, [connId, database]);
  const favoritesRef = useRef(favorites);
  favoritesRef.current = favorites;
  const foreignKeysRef = useRef(props.foreignKeys ?? []);
  foreignKeysRef.current = props.foreignKeys ?? [];

  // 编辑器实例：dependencies 里【刻意不放 databases】——
  // 补全源通过闭包读最新值，重建编辑器会丢光标与撤销栈
  const databasesRef = useRef(databases);
  databasesRef.current = databases;
  const propsRef = useRef(props);
  propsRef.current = props;
  /** 编辑更新回调要读当前的文件绑定与落盘基线。 */
  const fileStateRef = useRef(fileState);
  fileStateRef.current = fileState;
  /**
   * P0-1：当前激活结果网格的「读快照」函数。
   *
   * 结果网格只渲染激活页签，所以一个 ref 就够（切换页签时旧网格卸载会把
   * 它置回 null，新网格挂载再填上）。`exportResult` 是 deps 为空的稳定回调，
   * 通过 ref 读它才拿得到最新值。
   */
  const resultSnapshotRef = useRef<{ id: string; get: () => GridSnapshotSource } | null>(null);
  const resultGridRef = useRef<DataGridHandle>(null);
  const [resultView, setResultView] = useState<{ id: string; scanning: boolean; filtered: FilteredResultRows | null } | null>(null);

  // T29：目标连接清单（连接名 / 环境分组 / 生产标记的唯一来源）
  useEffect(() => {
    let alive = true;
    void pickBackend()
      .connList()
      .then((r) => {
        if (alive) setConnections(r.connections);
      })
      .catch(() => {
        // 取不到连接列表就退化显示 connId（describeConnectionTarget 已兜底），不崩
      });
    return () => {
      alive = false;
    };
  }, []);

  /** T29：执行区文案（执行全部 / 当前语句 或 执行选中 / 指示器）—— 单一真值来源 */
  const scope = useMemo(() => executionScopeLegend(selChars), [selChars]);
  /** T29：目标连接与环境徽标 */
  const connTarget = useMemo(() => describeConnectionTarget(connections, connId), [connections, connId]);

  // ---------- 0.9.0：查询工具栏单行横向滚动 ----------
  /**
   * 控件多且都要在，单行不换行；用左右箭头 + 触控板横向滑动查看。
   * 所有控件 `flex: 0 0 auto`，徽标不再被压成灰块；工具栏高度保持 44。
   */
  const refreshToolbarScroll = useCallback(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    const next = {
      left: max > 1 && el.scrollLeft > 1,
      right: max > 1 && el.scrollLeft < max - 1,
    };
    setToolbarScroll((prev) =>
      prev.left === next.left && prev.right === next.right ? prev : next,
    );
  }, []);

  const scrollToolbar = useCallback((direction: -1 | 1) => {
    const el = toolbarRef.current;
    if (!el) return;
    const step = Math.max(200, Math.round(el.clientWidth * 0.6));
    el.scrollBy({ left: direction * step, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    refreshToolbarScroll();
    const ro = new ResizeObserver(refreshToolbarScroll);
    ro.observe(el);
    return () => ro.disconnect();
  }, [refreshToolbarScroll]);

  // 徽标/按钮文案变化（保存文件→保存文件 *、连接目标、只读标记）会改变 scrollWidth
  useEffect(() => {
    const id = requestAnimationFrame(refreshToolbarScroll);
    return () => cancelAnimationFrame(id);
  }, [
    refreshToolbarScroll,
    fileState,
    fileDirty,
    running,
    props.readOnlyConn,
    databases.length,
    scope.hint,
    connTarget.name,
    connTarget.environment,
  ]);

  const toolbarHasOverflow = toolbarScroll.left || toolbarScroll.right;

  const recordDraft = useCallback((doc: string) => {
    const state = fileStateRef.current;
    const dirty = state.path !== null ? isFileDirty(state, doc) : doc !== untitledBaselineRef.current;
    setFileDirty(dirty);
    propsRef.current.onDraftChange?.(doc, dirty);
  }, []);

  useEffect(() => {
    let disposed = false;
    let handle: SqlEditorHandle | null = null;

    void (async () => {
      const core = await lazyCodemirror();
      if (disposed || !hostRef.current) return;
      const created = core.createSqlEditor({
        parent: hostRef.current,
        doc: propsRef.current.initialSql ?? 'SELECT * FROM ',
        postgres: !!propsRef.current.postgres,
        pgCatalog: () => ({
          database: propsRef.current.postgres?.catalog ?? null,
          schema: propsRef.current.postgres?.schema ?? null,
        }),
        // 闭包读 ref：schema 刷新后补全源自动跟上，不重建编辑器
        get databases() {
          return databasesRef.current;
        },
        // S3：收藏表名（按当前连接/库过滤后的裸表名）
        get favorites() {
          return favoritesRef.current;
        },
        get foreignKeys() {
          return foreignKeysRef.current;
        },
        // V16/S4：当前查询目标库。没有库上下文时诊断自动只跑词法级规则
        get database() {
          return propsRef.current.database ?? null;
        },
        // S1：格式化被拒绝（如 DELIMITER）时的中文原因 → 宿主 toast
        onNotice: (msg) => propsRef.current.onToast?.(msg),
        // S1：编辑器内右键 → 宿主渲染菜单（复用 .ctx-menu/.ctx-item 既有样式）
        // T28：开门瞬间取一次「有无选区 / 是否为空」，作为菜单项可用性的唯一依据
        onContextMenu: (at) => {
          const sel = created.selection();
          setCtxMenu({
            x: at.x,
            y: at.y,
            hasSelection: sel.to > sel.from,
            hasText: created.getText().trim() !== '',
          });
        },
        // T29：选区区间变化（含打字导致的塌陷）→ 工具栏「执行对象」随之更新
        onSelectionChange: (sel) => setSelChars(sel.to - sel.from),
        // 编辑器自己就是 doc 的唯一权威；这里不回写 React state ——
        // 每次按键触发一次全量 setState 会把输入延迟从 <1ms 抬到肉眼可见。
        onChange: recordDraft,
        onExecute: (mode) => void execute(mode),
        onCancel: () => void cancel(),
        onExplain: () => void runExplain(),
        onToggleComment: () => toggleComment(),
      });
      handle = created;
      handleRef.current = created;
      untitledBaselineRef.current = propsRef.current.initialDraftDirty ? null : created.getDoc();

      // 登记注入句柄（历史回填/片段插入），卸载时注销。
      propsRef.current.registerInjector?.(
        propsRef.current.injectorKey ?? '',
        (sql, insert) => {
          if (insert === 'history') created.appendHistory(sql);
          else if (insert) created.insertAtCursor(sql);
          else created.setDoc(sql);
          created.focus();
        },
      );
      setEditorTools(core);
      handle.focus();
    })();

    return () => {
      disposed = true;
      handle?.destroy();
      handleRef.current = null;
      propsRef.current.registerInjector?.(propsRef.current.injectorKey ?? '', null);
    };
    // 只在挂载时建一次；SQL 内容由编辑器和 React 各自持有，不同步
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 执行耗时 tick（§6.4.2：状态栏显示已耗时）
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setElapsedTick((v) => v + 1), 200);
    return () => clearInterval(t);
  }, [running]);

  const elapsedNow = runStartedAt ? Date.now() - runStartedAt : 0;
  void elapsedTick; // 触发重渲染用

  // ---------- 执行 ----------

  const runSpans = useCallback(async (arg: {
    spans: SqlStatementSpan[];
    startIndex: number;
    connId: string;
    connectionName: string;
    database: string | null;
    scope: ResultScope;
    producedAt: number;
    batchId: string;
    queryId: string;
    schema?: string | null;
    prepared?: PgConfirmMutationResult;
  }) => {
    const { onRun } = propsRef.current;
    const summary = { elapsedMs: 0, rowCount: 0, cancelled: false, count: 0, single: null as RunResultText | null };
    const record = (state: StatementExecution) => setBatch((current) => {
      if (!current) return current;
      const statements = current.statements.slice();
      statements[state.index] = state;
      return { ...current, statements };
    });
    const publish = (state: StatementExecution, detail: Pick<ResultTab, 'payload' | 'rowCount' | 'statementKind' | 'text' | 'info' | 'warnings' | 'truncated' | 'error' | 'source' | 'queryId'>) => {
      const span = arg.spans[state.index];
      const tab: ResultTab = {
        ...detail,
        id: nextTabId(), sql: span.text, connId: arg.connId, connectionName: arg.connectionName,
        database: state.database, schema: arg.schema, scope: arg.scope, statementIndex: state.index + 1,
        statementCount: arg.spans.length, batchId: arg.batchId, createdAt: arg.producedAt,
        pinned: false, name: null, offset: span.from, elapsedMs: state.elapsedMs ?? 0,
        cancelled: state.status === 'cancelled', explain: false, message: detail.text.headline,
      };
      record(state);
      propsRef.current.postgres?.record?.({
        sql: span.text, connectionId: arg.connId, database: state.database, schema: arg.schema ?? null,
        success: state.status === 'success', error: state.status === 'cancelled' ? '已取消' : detail.error,
        durationMs: state.elapsedMs ?? 0,
      });
      // 交给结果缓存后立刻释放本批对载荷的引用，避免执行完整批才纳入内存预算。
      setTabs((current) => {
        // 续跑生成新回执，保留上一次失败供对照。结果数量仍由 mergeResults 限制。
        const sameBatch = current.filter((item) => item.batchId === arg.batchId);
        return mergeResults(current.filter((item) => item.batchId !== arg.batchId), [...sameBatch, tab]);
      });
      if (summary.count === 0 || tab.error) setActiveTab(tab.id);
      summary.count++;
      summary.elapsedMs += tab.elapsedMs;
      summary.rowCount += tab.rowCount;
      summary.cancelled ||= tab.cancelled;
      summary.single = summary.count === 1 ? tab.text : null;
      setLastRun({ ...summary });
    };
    return runQueryBatch({
      spans: arg.spans, from: arg.startIndex, database: arg.database, before: record,
      async execute(span, index, database) {
        if (arg.prepared) {
          const result = arg.prepared.results[index];
          if (!result) throw new Error(arg.prepared.outcome === 'unknown' ? '结果未知，请先回读数据' :
            arg.prepared.error?.message ?? 'PostgreSQL 未返回该语句的执行回执');
          return result;
        }
        // 批内复用取消句柄，每条语句独立订阅预览。
        const progressId = arg.queryId + '/' + index;
        try {
          stopProgress.current = pickBackend().onQueryProgress?.((event) => {
            if (event.progressId !== progressId || event.queryId !== arg.queryId || queryIdRef.current !== arg.queryId) return;
            setPartial({ payload: event.payload, loadedRows: event.loadedRows, index: index + 1 });
          });
          return await onRun({ connId: arg.connId, sql: span.text, database, schema: arg.schema, queryId: arg.queryId, progressId });
        } finally {
          stopProgress.current?.();
          stopProgress.current = undefined;
          setPartial(null);
        }
      },
      after(state, result) {
        const kind: StatementKind = result.statementKind ?? 'select';
        const text = describeRunResult({
          statementKind: kind, rowCount: result.rowCount, affectedRows: result.affectedRows ?? result.rowCount,
          insertId: result.insertId ?? null, info: result.info ?? null, warnings: result.warnings ?? 0,
          cancelled: result.cancelled, elapsedMs: result.elapsedMs,
          postgres: result.postgres,
        });
        publish(state, {
          payload: result.payload, rowCount: result.rowCount, statementKind: kind, text,
          info: result.info ?? null, warnings: result.warnings ?? 0, truncated: result.truncated,
          error: null, source: result.source ?? null, queryId: result.snapshotQueryId ?? result.queryId,
        });
      },
      failed(state, error) {
        publish(state, {
          payload: null, rowCount: 0, statementKind: 'other', info: null, warnings: 0, truncated: false,
          error: errText(error), text: { title: '执行失败', detail: null, headline: '执行失败', inline: '执行失败' },
        });
      },
    });
  }, []);

  const execute = useCallback(
    async (mode: 'all' | 'selection'): Promise<void> => {
      const { connId, connName, database, onToast, postgres } = propsRef.current;
      if (!connId) {
        onToast?.('未选中连接');
        return;
      }
      if (queryIdRef.current !== null) {
        onToast?.('已有查询在执行');
        return;
      }
      const h = handleRef.current;
      if (!h) return;

      const docText = h.getDoc();
      const sel = h.selection();
      const dialect = postgres ? 'postgresql' : 'mysql';
      const target = resolveExecution(docText, mode === 'selection' ? { from: sel.from, to: sel.to } : null, dialect);
      if (!target) {
        onToast?.('没有可执行的语句');
        return;
      }

      // 拆分时保留下每条语句在文档中的偏移（B6「定位到语句」要用）
      /**
       * 🔴 「执行全部」（⌘R）要跑**编辑器里的每一条语句**，不是"光标所在那一条"。
       *
       * 这里原来是 `statementOffsets(..., target)` 一把梭：而那个函数的
       * 非选中分支只返回 `[statementAt(cursor)]` —— 于是 ⌘R 在多语句文档上
       * **只执行了第一条**，按钮 title 写的"运行编辑器中的所有语句"是假的。
       * 这个缺陷一直被"多语句执行"的其它入口（运行 SQL 脚本）盖着，
       * 直到 P2-18h 的"中途失败续跑"在门禁里造出 3 条语句才暴露：
       * 横幅不出现，因为根本没有第 2 条。
       *
       * 语义分工定死：
       *  - `all`      → 整篇按语句拆开，每条都跑；
       *  - `selection`→ resolveExecution 的三条规则（选中/光标语句），用原偏移口径。
       */
      const spans =
        mode === 'all'
          ? splitStatements(docText, dialect)
          : statementOffsets(docText, { from: sel.from, to: sel.to }, target, dialect);
      if (spans.length === 0) return;
      const scope = mode === 'all' ? 'all' : target.fromSelection ? 'selection' : 'statement';
      const connectionName = connName ?? describeConnectionTarget(connectionsRef.current, connId).name;

      // 🔴 R6：发起瞬间生成 queryId 并握在手里 —— 取消不依赖返回、不轮询
      const queryId = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      queryIdRef.current = queryId;

      setRunning(true);
      setRunStartedAt(Date.now());
      setTimeoutPrompt(false);

      // 30s 超时提示（§6.4.2：**不自动 kill**）
      const timer = setTimeout(() => setTimeoutPrompt(true), 30_000);

      // T42：来源追溯用的时间快照（同一批语句共用一个「这次执行」的时刻）
      const producedAt = Date.now();
      setInterrupted(null);
      setBatch({ spans, statements: [] });
      try {
        const prepared = postgres ? await postgres.prepare(mode === 'all' ? docText : target.sql, queryId,
          () => handleRef.current === h && h.getDoc() === docText) : null;
        if (prepared === false || handleRef.current !== h) return;
        const { failedIndex, database: stoppedDatabase } = await runSpans({
          spans, startIndex: 0, connId, connectionName, database, scope, producedAt, batchId: queryId, queryId,
          schema: postgres?.schema, prepared: prepared ?? undefined,
        });
        if (failedIndex !== null) {
          if (!prepared) setInterrupted({ spans, from: failedIndex, connId, connectionName, database: stoppedDatabase, scope, producedAt, batchId: queryId, schema: postgres?.schema });
        }
      } catch (error) {
        const message = errText(error);
        if (postgres) {
          const offset = /位置 (\d+) 校验失败/.exec(message);
          const base = mode === 'all' ? 0 : target.fromSelection
            ? sel.from + docText.slice(sel.from, sel.to).length - docText.slice(sel.from, sel.to).trimStart().length
            : spans[0].from;
          const at = offset ? base + Number(offset[1]) - 1 : spans[0].from;
          const index = Math.max(0, spans.findIndex((item) => item.from <= at && item.to >= at));
          const span = spans[index];
          const elapsedMs = Date.now() - producedAt;
          postgres.record?.({ sql: span.text, connectionId: connId, database, schema: postgres.schema, success: false, error: message, durationMs: elapsedMs });
          const id = nextTabId();
          const failed: ResultTab = {
            id, sql: span.text, connId, connectionName, database, schema: postgres.schema, scope,
            statementIndex: index + 1, statementCount: spans.length, batchId: queryId,
            createdAt: producedAt, pinned: false, name: null, offset: span.from,
            payload: null, elapsedMs, rowCount: 0, statementKind: 'other',
            text: { title: '执行失败', detail: null, headline: '执行失败', inline: '执行失败' },
            info: null, warnings: 0, truncated: false, error: message, cancelled: false, explain: false, message: '执行未完成',
          };
          setTabs((current) => mergeResults(current, [failed]));
          setActiveTab(id);
          const statements: StatementExecution[] = [];
          statements[index] = { index, database, elapsedMs, status: 'failed' };
          setBatch({ spans, statements });
        }
        onToast?.(`执行失败：${message}`);
      } finally {
        clearTimeout(timer);
        setRunning(false);
        setRunStartedAt(null);
        queryIdRef.current = null;
      }
    },
    [runSpans],
  );

  /**
   * P2-18h：「从失败处继续」—— 用**原来那一批的语句**从失败下标重跑。
   *
   * 为什么读 `interrupted.spans` 而不是重新拆分编辑器文本：用户看到失败横幅后
   * 很可能顺手改了编辑器（删掉/注释掉失败的语句再来一次）。若续跑按当前文本
   * 重新拆分，就会把"已经执行成功的前 k-1 条"再跑一遍 —— 正是这个缺陷要防的事。
   */
  const resumeBatch = useCallback(async () => {
    const p = interrupted;
    if (!p || queryIdRef.current !== null) return;
    const queryId = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    queryIdRef.current = queryId;
    setRunning(true);
    setRunStartedAt(Date.now());
    setTimeoutPrompt(false);
    const timer = setTimeout(() => setTimeoutPrompt(true), 30_000);
    setInterrupted(null);
    try {
      const { failedIndex, database: stoppedDatabase } = await runSpans({
        spans: p.spans, startIndex: p.from, connId: p.connId, connectionName: p.connectionName,
        database: p.database, schema: p.schema, scope: p.scope, producedAt: p.producedAt, batchId: p.batchId, queryId,
      });
      if (failedIndex !== null) setInterrupted({ ...p, from: failedIndex, database: stoppedDatabase });
    } finally {
      clearTimeout(timer);
      setRunning(false);
      setRunStartedAt(null);
      queryIdRef.current = null;
    }
  }, [interrupted, runSpans]);

  /** P2-18h：「全部停止」—— 明确放弃剩余语句，并说清还剩几条 */
  const stopRemaining = useCallback(() => {
    const p = interrupted;
    if (!p) return;
    // 失败那条也算"没执行"：它本身没生效，用户需要知道它仍待处理
    const left = p.spans.length - p.from;
    setInterrupted(null);
    onToast?.(`已停止：剩余 ${left} 条语句未执行（含失败的那条）`);
  }, [interrupted, onToast]);

  const cancel = useCallback(async () => {
    const { onCancel, onToast } = propsRef.current;
    const id = queryIdRef.current;
    if (!id) {
      onToast?.('当前没有正在执行的查询');
      return;
    }
    // 🔴 取消是「有返回值」的操作，不能丢掉结果后无条件报成功。
    //    主进程 cancelQuery 找不到句柄会返回 false（查询已跑完，或前端
    //    ensureConnection / 懒加载守卫 / 危险确认还没走完、queryId 尚未注册）。
    //    旧写法 `await onCancel(id).catch(() => false); onToast('已发送取消')`
    //    会把这两种情况都说成「已发送」，用户以为查询停了，其实还在跑。
    let ok: boolean;
    try {
      ok = await onCancel(id);
    } catch (e) {
      onToast?.(`取消失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (ok === false) {
      onToast?.('取消未生效：查询可能已结束，或尚未真正开始（句柄未注册）');
      return;
    }
    onToast?.(propsRef.current.postgres ? '已发送 PostgreSQL 取消请求' : '已发送取消（KILL QUERY）');
  }, []);

  /** 关闭单个结果页签（Navicat 式）：关掉激活页签时激活邻位（优先右） */
  const closeResultTab = useCallback((id: string) => {
    setTabs((prev) => {
      const idx = prev.findIndex((t) => t.id === id);
      if (idx < 0) return prev;
      const next = prev.filter((t) => t.id !== id);
      setActiveTab((cur) => {
        if (cur !== id) return cur;
        return next[Math.min(idx, next.length - 1)]?.id ?? null;
      });
      return next;
    });
  }, []);

  // =========================================================================
  // T41：SQL 文件闭环（打开不执行 / 保存不执行 / 未保存保护 / 外部覆盖冲突）
  // =========================================================================

  /** 文件状态先更新基线，再按编辑器的当前正文重新计算是否有未保存改动。 */
  const applyFileState = useCallback((next: SqlFileState, doc: string) => {
    fileStateRef.current = next;
    setFileState(next);
    recordDraft(doc);
  }, [recordDraft]);

  /**
   * T41：宿主通道。
   *
   * 关闭标签 / 退出应用的拦截点在 App，本面板够不到 —— 这里只负责如实上报，
   * 宿主接了就能把「SQL 文件未保存」纳入与表格脏改动同一套拦截口径。
   */
  useEffect(() => {
    propsRef.current.onFileDirtyChange?.(fileDirty, fileState.path);
  }, [fileDirty, fileState.path]);

  /** 真正去打开一个文件（调用前已确认没有未保存改动要问） */
  const doOpenSqlFile = useCallback(async () => {
    const h = handleRef.current;
    if (!h || fileBusyRef.current) return;
    const openingDoc = h.getDoc();
    const backend = pickBackend();
    fileBusyRef.current = true;
    let path: string | null = null;
    try {
      path = await backend.sqlFilePick();
      if (path === null) return;
      const read: SqlFileReadResult = await backend.sqlFileRead(path);
      if (handleRef.current !== h) return;
      if (h.getDoc() !== openingDoc) {
        propsRef.current.onToast?.('选择文件期间编辑器内容已修改，请重新打开文件');
        return;
      }
      h.setDoc(read.text);
      const doc = h.getText();
      applyFileState({ path: read.path, savedText: doc, encoding: read.encoding, stamp: read.stamp }, doc);
      h.focus();
      propsRef.current.onToast?.(read.note ?? `已打开 ${fileDisplayName(read.path)}（内容已载入，未执行）`);
    } catch (e) {
      propsRef.current.onToast?.(`${path === null ? '打开文件失败' : '读取失败'}：${errText(e)}`);
    } finally {
      fileBusyRef.current = false;
    }
  }, [applyFileState]);

  /**
   * T41：打开入口（带未保存保护）。
   *
   * 有未保存改动时先问「保存 / 不保存 / 取消」，取消就**停在原地** ——
   * 绝不一边问一边把编辑器内容换掉。
   */
  const openSqlFile = useCallback(() => {
    const h = handleRef.current;
    if (!h) return;
    const state = fileStateRef.current;
    const doc = h.getText();
    const decision = unsavedDecision(state, doc, 'open-another', state.path === null && doc !== untitledBaselineRef.current);
    if (decision.kind === 'ask') {
      setUnsavedAsk({ prompt: decision.prompt, go: () => void doOpenSqlFile() });
      return;
    }
    void doOpenSqlFile();
  }, [doOpenSqlFile]);

  /**
   * T41：保存 / 另存为。
   *
   * 返回是否真的写盘成功（供未保存保护里「先保存再继续」判断能不能继续）。
   * 🔴 只写文件，不执行 —— 与「执行」按钮是两条互不相干的链路。
   */
  const saveSqlFile = useCallback(
    async (opts: { saveAs: boolean; force?: boolean }): Promise<boolean> => {
      const h = handleRef.current;
      if (!h || fileBusyRef.current) return false;
      const st = fileStateRef.current;
      const content = h.getText();
      const req: SqlFileSaveRequest = {
        // 另存为 → 不给 path，主进程弹保存框
        path: opts.saveAs ? null : st.path,
        content,
        suggestedName: opts.saveAs ? fileDisplayName(st.path) === '未命名' ? 'untitled.sql' : fileDisplayName(st.path) : null,
        // 另存为写的是新目标，谈不上「被外部改过」；force = 用户在冲突弹窗里明确要覆盖
        baseline: opts.saveAs || opts.force === true ? null : st.stamp,
        force: opts.force === true,
      };
      fileBusyRef.current = true;
      let res: SqlFileSaveResult;
      try {
        res = await pickBackend().sqlFileSave(req);
      } catch (e) {
        propsRef.current.onToast?.(`保存失败：${errText(e)}`);
        return false;
      } finally {
        fileBusyRef.current = false;
      }
      if (res.conflict) {
        // 🔴 一个字节都没写 —— 先把冲突摆出来（覆盖 / 另存为 / 取消）
        setSaveConflict({ path: res.path, current: res.current });
        return false;
      }
      if (handleRef.current === h) {
        applyFileState({ path: res.path, savedText: content, encoding: 'utf-8', stamp: res.stamp }, h.getText());
      }
      propsRef.current.onToast?.(`已保存到 ${fileDisplayName(res.path)}（只写文件，未执行）`);
      return true;
    },
    [applyFileState],
  );

  /** 文件菜单和宿主快捷键共用命令入口。 */
  const fileCommand = useCallback((action: SqlFileAction): boolean => {
    if (!handleRef.current) return false;
    if (fileBusyRef.current || unsavedAsk || saveConflict) return true;
    fileMenuRef.current?.hidePopover();
    if (action === 'open') openSqlFile();
    else void saveSqlFile({ saveAs: action === 'save-as' || fileStateRef.current.path === null });
    return true;
  }, [openSqlFile, saveConflict, saveSqlFile, unsavedAsk]);

  /** T41：未保存保护里选了「保存」→ 存盘成功才继续，失败就停在原地 */
  const runAfterSave = useCallback(
    (go: () => void) => {
      const h = handleRef.current;
      const doc = h?.getDoc();
      void saveSqlFile({ saveAs: fileStateRef.current.path === null }).then((ok) => {
        if (!ok) return;
        setUnsavedAsk(null);
        if (handleRef.current === h && doc === h?.getDoc()) go();
      });
    },
    [saveSqlFile],
  );

  /** T41：未保存保护弹窗的三选一 */
  const answerUnsaved = useCallback(
    (choice: UnsavedChoice) => {
      const ask = unsavedAsk;
      if (ask === null) return;
      const r = resolveUnsaved(choice);
      if (r.abort) {
        setUnsavedAsk(null);
        return;
      }
      if (!r.saveFirst) {
        setUnsavedAsk(null);
        ask.go();
        return;
      }
      runAfterSave(ask.go);
    },
    [unsavedAsk, runAfterSave],
  );

  // =========================================================================
  // T42：结果标签的固定 / 重命名 / 关闭其他 / 复制 SQL
  // =========================================================================

  const pinResultTab = useCallback((id: string) => {
    setTabs((prev) => togglePin(prev, id));
  }, []);

  const closeOtherResultTabs = useCallback((id: string) => {
    setTabs((prev) => closeOthers(prev, id));
    setActiveTab(id);
    setTabMenu(null);
  }, []);

  /** 复制产生该结果的语句原文（拿不到剪贴板就明确告知，绝不静默） */
  const copyResultSql = useCallback((tab: ResultTab | null) => {
    setTabMenu(null);
    if (!tab) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
      propsRef.current.onToast?.('当前环境不支持写入剪贴板');
      return;
    }
    void navigator.clipboard.writeText(tab.sql).then(
      () => propsRef.current.onToast?.('已复制该结果的 SQL'),
      () => propsRef.current.onToast?.('复制失败：剪贴板不可用'),
    );
  }, []);

  const submitRename = useCallback((id: string, name: string) => {
    setTabs((prev) => renameTab(prev, id, name));
    setRenaming(null);
  }, []);

  const runExplain = useCallback(async () => {
    const { connId, connName, database, onRun, onToast } = propsRef.current;
    if (propsRef.current.postgres) {
      onToast?.('PostgreSQL 暂未支持执行计划界面');
      return;
    }
    if (!connId) {
      onToast?.('未选中连接');
      return;
    }
    /**
     * 0.8.0（P1-4 / #48）：EXPLAIN 也是一次查询，执行中再点会并发发出第二条，
     * 与主执行 `run`（`if (running)`）、续跑 `resumeBatch`（`if (!p || running)`）
     * 统一口径补守卫 —— 三个执行入口都不允许并发。旧实现只有 run/resumeBatch 有，
     * runExplain 漏了：执行中连点 EXPLAIN 会同时改 queryIdRef（后点覆盖先点，
     * 取消时只能取消到后者）。
     */
    if (queryIdRef.current !== null) {
      onToast?.('已有查询在执行');
      return;
    }
    const h = handleRef.current;
    if (!h) return;
    const docText = h.getDoc();
    const sel = h.selection();
    const expanded = sel.to > sel.from;
    const target = resolveExecution(docText, expanded ? { from: sel.from, to: sel.to } : null);
    if (!target) return;
    const connectionName = connName ?? describeConnectionTarget(connectionsRef.current, connId).name;

    // B4 方案取舍：统一直发 EXPLAIN FORMAT=JSON —— 一次查询同时喂「树」「表格」
    // 两个视图（表格视图由 explainJsonToRows 把 JSON 还原回传统 11 列），
    // 不多发第二条 EXPLAIN，也不在工具栏多出一个「EXPLAIN JSON」按钮。
    // 拿不到 JSON（demo 后端/极端老版本）时 ExplainView 自动降级回原始表格。
    const sql = wrapExplain(target.sql.replace(/;\s*$/, ''), { json: true });

    // 定位偏移存【原语句】的偏移（EXPLAIN 前缀不在文档里），B6 定位用
    const spans = statementOffsets(docText, expanded ? { from: sel.from, to: sel.to } : null, target);

    const queryId = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    queryIdRef.current = queryId;
    setRunning(true);
    setRunStartedAt(Date.now());
    try {
      const r = await onRun({ connId, sql, database, queryId });
      const tab: ResultTab = {
        id: nextTabId(),
        sql,
        // T42：EXPLAIN 结果同样可固定 / 命名 —— 元数据与普通结果同一形状
        connId,
        connectionName,
        database: r.currentDatabase === undefined ? database : r.currentDatabase,
        scope: target.fromSelection ? 'selection' : 'statement',
        statementIndex: 1,
        statementCount: 1,
        createdAt: Date.now(),
        pinned: false,
        name: null,
        offset: spans[0]?.from ?? null,
        payload: r.payload,
        elapsedMs: r.elapsedMs,
        rowCount: r.rowCount,
        // EXPLAIN 恒为结果集；文案走 explain 分支（「执行计划」）
        statementKind: 'select',
        text: describeRunResult({
          statementKind: 'select',
          rowCount: r.rowCount,
          affectedRows: r.rowCount,
          insertId: null,
          info: null,
          warnings: 0,
          cancelled: r.cancelled,
          elapsedMs: r.elapsedMs,
        }),
        info: null,
        warnings: 0,
        truncated: r.truncated,
        error: null,
        cancelled: r.cancelled,
        explain: true,
        message: r.cancelled ? '执行计划已取消' : '执行计划',
      };
      // T42：EXPLAIN 也走 mergeResults —— 固定项永不被挤掉（与 ⌘R 同一口径）
      setTabs((prev) => mergeResults(prev, [tab]));
      setActiveTab(tab.id);
    } catch (e) {
      onToast?.(`EXPLAIN 失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setRunning(false);
      setRunStartedAt(null);
      queryIdRef.current = null;
    }
  }, []);

  /**
   * V17 文案：取消与正常返回要说不同的话（"耗时 xx ms · N 行" 对取消没有意义）。
   *
   * 0.7.1：正常返回的措辞不再由这里拼 —— 直接用 `describeRunResult` 产出的
   * 主文案（UPDATE 是「已修改 2 行」而不是「2 行」）。多语句只说条数，
   * 因为「3 行」这种合计对 UPDATE+SELECT 混合执行毫无意义。
   */
  const elapsedText = useMemo<string | null>(() => {
    const r = props.lastRun !== undefined ? props.lastRun : lastRun;
    if (r === null || r === undefined) return null;
    if (r.cancelled) return `已取消 · ${r.elapsedMs} ms`;
    if ((r.count ?? 1) > 1) return `耗时 ${r.elapsedMs} ms · 共 ${r.count} 条语句`;
    const title = r.single?.title ?? `${formatCount(r.rowCount)} 行`;
    return `耗时 ${r.elapsedMs} ms · ${title}`;
  }, [props.lastRun, lastRun]);

  const toggleComment = useCallback(() => {
    const h = handleRef.current;
    if (!h) return;
    const sel = h.selection();
    const r = toggleLineComment(h.getDoc(), sel.from, sel.to);
    h.setDoc(r.text);
  }, []);

  /**
   * T28：右键菜单动作分派。
   *
   * 每一项都有真实回调（红线 1）—— 没有回调的项在上游 `buildSqlContextMenu`
   * 里就是 `enabled=false` + 中文原因，**根本不会走到这里**，不存在「点了没反应」。
   */
  const runMenuAction = useCallback(
    (id: SqlMenuActionId) => {
      setCtxMenu(null);
      const h = handleRef.current;
      switch (id) {
        case 'sql-run-all':
          void execute('all');
          return;
        case 'sql-run-selection':
          void execute('selection');
          return;
        case 'sql-explain':
          void runExplain();
          return;
        case 'sql-format':
          h?.format();
          return;
        case 'sql-comment':
          toggleComment();
          return;
        case 'sql-cut':
          void h?.cut();
          return;
        case 'sql-copy':
          void h?.copy();
          return;
        case 'sql-paste':
          void h?.paste();
          return;
      }
    },
    [execute, runExplain, toggleComment],
  );

  /** B1：保存片段入口。空编辑器没有可保存的内容 —— 直接提示，不弹空对话框 */
  const openSnippetSave = useCallback(() => {
    const h = handleRef.current;
    if (!h) return;
    if (!h.getText().trim()) {
      onToast?.('编辑器为空，没有可保存的内容');
      return;
    }
    setSnippetOpen(true);
  }, [onToast]);

  const active = tabs.find((t) => t.id === activeTab) ?? tabs[0] ?? null;
  const resultFiltering = resultView?.id === active?.id && resultView?.scanning === true;
  const setResultGrid = useCallback((handle: DataGridHandle | null) => {
    resultGridRef.current = handle;
    const ref = props.gridRef;
    if (typeof ref === 'function') {
      const cleanup = ref(handle);
      if (cleanup) return () => { resultGridRef.current = null; cleanup(); };
    } else if (ref) ref.current = handle;
  }, [props.gridRef]);

  const exportResult = useCallback(() => {
    const { onExportResult, onToast } = propsRef.current;
    if (resultFiltering) {
      onToast?.('正在筛选结果，请等待筛选完成后导出');
      return true;
    }
    if (!active?.payload?.columns.length || active.error || partial || !onExportResult) {
      onToast?.('当前没有可导出的查询结果');
      return false;
    }
    if (!active.connId) {
      onToast?.('找不到导出所需的原连接');
      return false;
    }
    const locallyFiltered = resultView?.id === active.id && resultView.filtered !== null;
    const snapshot = resultSnapshotRef.current?.id === active.id ? resultSnapshotRef.current.get() : null;
    onExportResult({
      connId: active.connId, sql: active.sql, database: active.database,
      columns: active.payload.columns.map((column) => ({ name: column.name, dataType: typeCodeName(column.typeCode) })),
      snapshot, locallyFiltered, truncated: active.truncated, queryId: active.queryId,
    });
    return true;
  }, [active, partial, resultFiltering, resultView]);
  useImperativeHandle(props.fileRef, () => ({ fileCommand, exportResult }), [fileCommand, exportResult]);

  const locateDiff = (row: number, col: number) => {
    if (resultFiltering) {
      onToast?.('正在筛选结果，请等待筛选完成后定位');
      return false;
    }
    const filtered = resultView?.id === active?.id ? resultView?.filtered : null;
    const target = filtered ? filtered.viewRowOf(row) : row;
    if (target === undefined) {
      onToast?.('该行不在当前筛选结果中，清除筛选后可定位');
      return false;
    }
    return resultGridRef.current?.focusCellByIndex(target, col) ?? false;
  };

  const locateStatement = (offset: number) => {
    if (props.focusMode === 'grid') {
      props.onFocusMode?.('split');
      requestAnimationFrame(() => handleRef.current?.revealOffset(offset));
    } else handleRef.current?.revealOffset(offset);
  };

  const memoryOwner = props.injectorKey;
  const memory = props.memory;
  useLayoutEffect(() => {
    if (!memory || !memoryOwner) return;
    const owner = 'results/' + memoryOwner;
    const retained = new Set(tabs.filter(tab => !!tab.payload).map(tab => tab.id));
    for (const id of Object.keys(lastRowRef.current)) if (!retained.has(id)) delete lastRowRef.current[id];
    memory.report(owner, tabs.flatMap(tab => tab.payload ? [{
      payload: tab.payload,
      protected: tab.pinned || (props.panelActive && tab.id === active?.id) || false,
      release: () => setTabs(previous => previous.map(item =>
        item.id === tab.id && !item.pinned && item.payload === tab.payload
          ? { ...item, payload: null, released: true, source: null }
          : item)),
    }] : []));
    return () => memory.report(owner, []);
  }, [tabs, memoryOwner, memory, props.panelActive, active?.id]);

  const sourceDatabase = resultDisplayDatabase(active?.source, active?.database);
  const databaseChoices = props.postgres?.databases ?? databases.map((item) => item.name);
  const schemaChoices = props.postgres?.catalog?.schemas.map(({ name }) => name) ?? [];
  if (props.postgres?.schema && !schemaChoices.includes(props.postgres.schema)) schemaChoices.unshift(props.postgres.schema);
  const staleResult = active !== null && (active.connId !== connId || active.database !== database ||
    (props.postgres && active.schema !== props.postgres.schema));

  return (
    <div className="sql-editor" data-focus-mode={props.focusMode ?? 'split'} onFocusCapture={(event) => {
      const scope = (event.target as HTMLElement).closest<HTMLElement>('[data-workspace-focus]')?.dataset.workspaceFocus;
      if ((props.focusMode ?? 'split') === 'split' && (scope === 'sql' || scope === 'grid')) lastFocus.current = scope;
    }}>
      <div className="sql-toolbar-shell">
        {toolbarHasOverflow ? (
          <button
            type="button"
            className="sql-scroll-btn"
            onClick={() => scrollToolbar(-1)}
            disabled={!toolbarScroll.left}
            aria-label="向左滚动查询工具栏"
            title="向左滚动"
          >
            <IconChevronLeft size={12} />
          </button>
        ) : null}
        <div className="sql-toolbar">
          {/*
           * 执行、布局与文件固定，窄窗滚动的只有其余控件。
           */}
          <div className="sql-run-group">
            <button
              className="primary"
              onClick={() => void execute('selection')}
              disabled={running || !connId}
              aria-label={`${scope.runSelection}（${displayOf('sql-run-selection') ?? '⌘⏎'}）`}
              title={`${scope.runSelection}（${displayOf('sql-run-selection') ?? '⌘⏎'}）：有选区时执行选中内容，无选区时执行光标所在的那条语句`}
              data-testid="sql-run-selection"
            >
              <span className="sql-btn-icon"><IconRun size={11} /></span>
              <span className="sql-btn-label">{scope.runSelection}</span>
              <span className="sql-btn-kbd">{displayOf('sql-run-selection') ?? '⌘⏎'}</span>
            </button>
            <button
              onClick={() => void execute('all')}
              disabled={running || !connId}
              aria-label={`${scope.runAll}（${displayOf('sql-run-all') ?? '⌘R'}）`}
              data-testid="sql-run-all"
              title={`${scope.runAll}（${displayOf('sql-run-all') ?? '⌘R'}）：运行编辑器中的所有语句`}
            >
              <span className="sql-btn-icon"><IconRun size={11} /></span>
              <span className="sql-btn-label">{scope.runAll}</span>
              <span className="sql-btn-kbd">{displayOf('sql-run-all') ?? '⌘R'}</span>
            </button>
            <button
              onClick={() => void runExplain()}
              disabled={running || !connId || !!props.postgres}
              aria-label={`${scope.explain}（${displayOf('sql-explain') ?? '⇧⌘X'}）`}
              title={props.postgres ? 'PostgreSQL 暂未支持执行计划界面' : `${scope.explain}（${displayOf('sql-explain') ?? '⇧⌘X'}）：不真正执行，只看优化器打算怎么跑`}
              data-testid="sql-run-explain"
            >
              <span className="sql-btn-icon"><IconInfo size={11} /></span>
              <span className="sql-btn-label">{scope.explain}</span>
              <span className="sql-btn-kbd">{displayOf('sql-explain') ?? '⇧⌘X'}</span>
            </button>
            <button
              onClick={() => void cancel()}
              disabled={!running}
              aria-label={`取消查询（${displayOf('sql-cancel') ?? '⌘.'}）`}
              title={`取消查询（${displayOf('sql-cancel') ?? '⌘.'}）：向服务端发 KILL QUERY`}
            >
              <span className="sql-btn-icon"><IconStop size={11} /></span>
              <span className="sql-btn-label">取消</span>
              <span className="sql-btn-kbd">{displayOf('sql-cancel') ?? '⌘.'}</span>
            </button>
          </div>
          {props.onFocusMode ? (
            <select className="sql-focus-select" aria-label="查询布局" value={props.focusMode ?? 'split'} onChange={(event) => {
              const mode = event.target.value as QueryFocus;
              props.onFocusMode?.(mode);
              requestAnimationFrame(() => focusWorkspaceTarget(mode === 'split' ? lastFocus.current : mode));
            }}>
              <option value="split">分栏</option>
              <option value="sql">最大化编辑器</option>
              <option value="grid" disabled={!active && !partial}>最大化结果</option>
            </select>
          ) : null}
          <button
            aria-label="更多文件操作"
            title={fileBadgeText(fileState, fileDirty)}
            popoverTarget={fileMenuId}
            data-testid="sql-file-more"
            disabled={coreLoading}
          >
            <IconFolder size={11} />
            <span className="sql-btn-label">文件</span>
          </button>
          <div ref={fileMenuRef} id={fileMenuId} popover="auto" className="sql-recent-pop sql-file-menu">
            <button onClick={() => fileCommand('open')} title={OPEN_BUTTON_TITLE} aria-label="打开 SQL 文件" data-testid="sql-open-file">
              <IconFolder size={11} />
              <span className="sql-btn-label">打开文件</span>
              <span className="sql-btn-kbd">{displayOf('open-sql-file')}</span>
            </button>
            <button
              onClick={() => fileCommand('save')}
              title={SAVE_BUTTON_TITLE}
              aria-label={saveButtonLabel(fileState, fileDirty)}
              data-testid="sql-save-file"
            >
              <IconSave size={11} />
              <span className="sql-btn-label">{saveButtonLabel(fileState, fileDirty)}</span>
              <span className="sql-btn-kbd">{displayOf('save')}</span>
            </button>
            <button
              onClick={() => fileCommand('save-as')}
              title={SAVE_AS_BUTTON_TITLE}
              aria-label="另存为 SQL 文件"
              data-testid="sql-save-as-file"
            >
              <IconFileCode size={11} />
              <span className="sql-btn-label">另存为</span>
              <span className="sql-btn-kbd">{displayOf('save-sql-as')}</span>
            </button>
          </div>
          <div
            className="sql-toolbar-scroll"
            ref={toolbarRef}
            onScroll={() => refreshToolbarScroll()}
            onFocusCapture={(e) => {
              const el = toolbarRef.current;
              const target = e.target as HTMLElement;
              if (!el || !el.contains(target)) return;
              const box = el.getBoundingClientRect();
              const r = target.getBoundingClientRect();
              const pad = 8;
              if (r.left < box.left + pad) el.scrollLeft -= box.left + pad - r.left;
              else if (r.right > box.right - pad) el.scrollLeft += r.right - (box.right - pad);
            }}
            onWheel={(e) => {
              if (!e.shiftKey) return;
              const el = toolbarRef.current;
              if (!el || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
              e.preventDefault();
              el.scrollLeft += e.deltaY;
            }}
          >
            <span className="sql-toolbar-sep" aria-hidden="true" />
            {onDatabaseChange && databaseChoices.length > 0 ? (
              <select
                className="sql-db-select"
                value={database ?? ''}
                onChange={(e) => onDatabaseChange(e.target.value || null)}
                title={props.postgres ? '查询目标库，执行前切换连接' : '查询目标库（左树选中库 / 表标签所在库；未指定库时请用库名限定表名）'}
                disabled={!!props.postgres && running}
                data-testid="sql-db-select"
              >
                {props.postgres ? null : <option value="">（未指定库）</option>}
                {databaseChoices.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            ) : null}
            {props.postgres ? <select className="sql-db-select" aria-label="补全 schema" title="查询须使用 schema 限定表名" value={props.postgres.schema ?? ''}
              disabled={running} onChange={(e) => props.postgres?.onSchemaChange(e.target.value || null)}>
              <option value="">（未指定补全 schema）</option>
              {schemaChoices.map((name) => <option key={name} value={name}>{name}</option>)}
            </select> : null}
            {props.postgres ? <span className="sql-exec-target">表名须带 schema</span> : null}
            <span
              className="sql-exec-target"
              data-testid="sql-exec-target"
              title={`⌘⏎（${displayOf('sql-run-selection') ?? '⌘⏎'}）的执行对象；⌘R 执行全部语句`}
            >
              {`执行对象：${scope.hint}`}
            </span>
            <span
              className="sql-conn-target"
              data-testid="sql-conn-target"
              data-production={connTarget.production ? '1' : '0'}
              title={
                connTarget.known
                  ? `执行目标连接：${connTarget.name}${connTarget.environment ? ` · ${connTarget.environment}` : ''}`
                  : '未能从连接列表匹配到该连接，仅显示连接 id'
              }
            >
              {connTarget.production ? <IconAlert /> : null}
              {`${connTarget.name}${connTarget.environment ? ` · ${connTarget.environment}` : ''}`}
            </span>
            <span className="sql-toolbar-sep" aria-hidden="true" />
            <button
              onClick={() => handleRef.current?.format()}
              title={props.postgres ? 'PostgreSQL 暂不支持 SQL 格式化' : '格式化当前语句或选区（⌘I）'}
              disabled={!!props.postgres}
              aria-label="格式化（⌘I）"
              data-testid="sql-format"
            >
              <IconBraces size={11} />
              <span className="sql-btn-label">格式化</span>
              <span className="sql-btn-kbd">⌘I</span>
            </button>
            <span className="sql-toolbar-sep" aria-hidden="true" />
            {props.onLoadRecentSql ? (
              <>
                <button
                  title="从历史选择一条 SQL，追加到编辑器末尾"
                  aria-label="最近 SQL"
                  popoverTarget={recentPopoverId}
                  data-testid="sql-recent"
                >
                  <IconClock size={11} />
                  <span className="sql-btn-label">最近 SQL</span>
                </button>
                <div
                  id={recentPopoverId}
                  ref={recentPopoverRef}
                  popover="auto"
                  className="sql-recent-pop"
                  data-testid="sql-recent-pop"
                  onBeforeToggle={(event) => {
                    if (event.newState === 'open') void loadRecent();
                    else recentRequest.current++;
                  }}
                >
                  {recentLoading ? (
                    <div className="sql-recent-empty">正在读取历史…</div>
                  ) : recentError ? (
                    <button className="sql-recent-item" onClick={() => void loadRecent()}>历史读取失败，重试</button>
                  ) : !recentList || recentList.length === 0 ? (
                    <div className="sql-recent-empty">还没有执行记录</div>
                  ) : (
                    recentList.map((it, index) => {
                      const status = historyOutcome(it);
                      const details = historyEntryDetails(it, connections);
                      const Icon = status === '成功' ? IconCheck : status === '已取消' ? IconClock : IconX;
                      return (
                        <button
                          key={it.id ?? `history-${index}`}
                          className="sql-recent-item"
                          onClick={() => pickRecent(it)}
                          title={`${it.sql}\n${details}`}
                          data-testid="sql-recent-item"
                        >
                          <span className="sql-recent-outcome" data-outcome={status} aria-hidden="true"><Icon size={12} /></span>
                          <span className="sql-recent-text">
                            <span className="sql-recent-sql">{it.sql.replace(/\s+/g, ' ').trim()}</span>
                            <small>{details}</small>
                          </span>
                        </button>
                      );
                    })
                  )}
                  {props.onOpenHistory ? (
                    <button className="sql-recent-item" onClick={() => { recentPopoverRef.current?.hidePopover(); props.onOpenHistory?.(); }}>
                      查看查询历史
                    </button>
                  ) : null}
                </div>
              </>
            ) : null}
            <span
              className="sql-file-badge"
              data-testid="sql-file-badge"
              data-dirty={fileDirty ? '1' : '0'}
              data-has-file={fileState.path !== null ? '1' : '0'}
              title={fileBadgeText(fileState, fileDirty)}
            >
              {fileBadgeText(fileState, fileDirty)}
            </span>
            <button
              onClick={openSnippetSave}
              disabled={running}
              title="把当前编辑器内容存为可复用的 SQL 片段"
              aria-label="保存片段"
              data-testid="sql-save-snippet"
            >
              <IconSave size={11} />
              <span className="sql-btn-label">保存片段</span>
            </button>
            <span className="spacer" />
            {running ? (
              <span className="sql-running">
                <span className="spinner" />
                执行中 {(elapsedNow / 1000).toFixed(1)}s
              </span>
            ) : null}
            {props.readOnlyConn ? <span className="tag-readonly">只读连接</span> : null}
          </div>
        </div>
        {toolbarHasOverflow ? (
          <button
            type="button"
            className="sql-scroll-btn"
            onClick={() => scrollToolbar(1)}
            disabled={!toolbarScroll.right}
            aria-label="向右滚动查询工具栏"
            title="向右滚动"
          >
            <IconChevronRight size={12} />
          </button>
        ) : null}
      </div>

      {timeoutPrompt ? (
        <div className="banner warn sql-timeout">
          <span>查询已运行超过 30 秒，仍在继续。</span>
          <button onClick={() => setTimeoutPrompt(false)}>继续等待</button>
          <button className="primary" onClick={() => { setTimeoutPrompt(false); void cancel(); }}>
            取消执行
          </button>
        </div>
      ) : null}

      <div className="sql-host" data-workspace-focus="sql" ref={hostRef}>
        {coreLoading ? <div className="sql-loading">编辑器载入中…</div> : null}
        {/* V17：内联耗时。绝对定位浮在编辑器右下角 —— 不占流内空间，
            也就不会把编辑器高度挤掉（.sql-host 是 flex 0 0 38%） */}
        {!running && elapsedText !== null ? (
          <span className="sql-elapsed" data-testid="sql-elapsed" title="最近一次执行的耗时与返回行数">
            {elapsedText}
          </span>
        ) : null}
      </div>

      {/* S1：编辑器右键菜单。刻意放在 .sql-host 外面 —— 它是 position: fixed，
          而 .sql-host 有 overflow:hidden，万一某层祖先出现 transform 形成
          包含块，菜单就会被裁掉。挂到 .sql-editor 这一层最稳。 */}
      {ctxMenu !== null ? (
        <EditorContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          hasSelection={ctxMenu.hasSelection}
          hasText={ctxMenu.hasText}
          connected={connId !== null}
          running={running}
          postgres={!!props.postgres}
          onAction={runMenuAction}
          onClose={() => setCtxMenu(null)}
        />
      ) : null}

      {partial && (
        <div className="sql-results" data-testid="query-progress" aria-busy="true">
          <div className="sql-message" role="status">
            <strong>正在读取第 {partial.index} 条语句</strong>
            <span>预览前 {partial.loadedRows.toLocaleString()} 行，完成后可导出或对比</span>
          </div>
          <ResultGrid key="preview" postgres={!!props.postgres} payload={partial.payload} sortable={false} onToast={onToast} />
        </div>
      )}
      <div className="sql-results" hidden={!!partial} data-workspace-focus={active ? 'grid' : undefined} tabIndex={-1}>
        {/*
          P2-18h：多语句中途失败的续跑横幅。
          必须摆在结果区**顶部**（不是某个结果标签里面）：断点属于"这一批执行"，
          不是"这一条结果"，切到别的结果标签也不该让它消失。
        */}
        {interrupted ? (
          <div className="banner warn sql-resume-banner" data-testid="sql-resume-banner">
            <span className="sql-resume-text">
              第 {interrupted.from + 1} 条语句执行失败，后面还有 {interrupted.spans.length - interrupted.from - 1} 条没有执行
              {interrupted.from > 0 ? `（前面 ${interrupted.from} 条已生效，不会自动回滚）` : ''}
            </span>
            <button
              className="sql-mini-btn"
              title="从失败的那条语句开始，按原顺序继续执行剩余语句（不会重跑已成功的）"
              data-testid="sql-resume-continue"
              disabled={running}
              onClick={() => void resumeBatch()}
            >
              从失败处继续
            </button>
            <button
              className="sql-mini-btn"
              title="放弃剩余语句（已生效的改动保留在库里）"
              data-testid="sql-resume-stop"
              onClick={stopRemaining}
            >
              全部停止
            </button>
          </div>
        ) : null}
        {batch && batch.spans.length > 1 ? (
          <details className="sql-batch-log" data-testid="sql-batch-log" onToggle={(event) => setBatchLogOpen(event.currentTarget.open)}>
            <summary>语句执行记录 · {batch.statements.filter((statement) => statement.status !== 'running').length}/{batch.spans.length}</summary>
            {batchLogOpen ? <ol>
              {batch.spans.map((span, index) => {
                const statement = batch.statements[index];
                const labels = { running: '执行中', success: '成功', cancelled: '已取消', failed: '失败' };
                return (
                  <li key={span.from} data-status={statement?.status ?? 'pending'}>
                    <span>第 {index + 1} 条</span>
                    <span>{statement ? labels[statement.status] : '未执行'}</span>
                    <span>{statement ? statement.database ?? '未指定库' : '—'}</span>
                    <span>{statement?.elapsedMs != null ? `${statement.elapsedMs} ms` : '—'}</span>
                    <button type="button" className="sql-locate-link" title={span.text} onClick={() => locateStatement(span.from)}>
                      定位语句 <code>{span.text}</code>
                    </button>
                  </li>
                );
              })}
            </ol> : null}
          </details>
        ) : null}
        {tabs.length > 0 ? (
          <div className="sql-tabs" data-testid="sql-result-tabs">
            {/*
              T42：固定项排前面（displayOrder）—— 固定不只是不被淘汰，
              还要不被横向滚动挤到看不见。渲染顺序即 displayOrder 的输出。
            */}
            {displayOrder(tabs).map((t) => (
              <div
                key={t.id}
                className={`sql-tab${t.id === active?.id ? ' active' : ''}${t.error ? ' errored' : ''}${t.pinned ? ' pinned' : ''}`}
                onClick={() => setActiveTab(t.id)}
                onContextMenu={(e) => {
                  // T42：标签右键 = 固定 / 重命名 / 关闭其他 / 复制 SQL（低频，不抢焦点语义）
                  e.preventDefault();
                  setActiveTab(t.id);
                  setTabMenu({ x: e.clientX, y: e.clientY, id: t.id });
                }}
                title={describeResultOrigin({
                  sql: t.sql,
                  connectionName: t.connectionName,
                  database: t.database,
                  createdAt: t.createdAt,
                  elapsedMs: t.elapsedMs,
                  rowCount: t.rowCount,
                })}
                data-testid={`sql-result-tab-${t.id}`}
                data-pinned={t.pinned ? '1' : '0'}
              >
                {t.pinned ? <IconStarFilled size={9} /> : null}
                {renaming === t.id ? (
                  <input
                    className="sql-tab-rename"
                    autoFocus
                    defaultValue={t.name ?? ''}
                    placeholder="重命名（留空 = 回到自动标题）"
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === 'Enter') submitRename(t.id, (e.target as HTMLInputElement).value);
                      if (e.key === 'Escape') setRenaming(null);
                    }}
                    onBlur={(e) => submitRename(t.id, e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                  />
                ) : (
                  <span className="sql-tab-title">
                    {/* T42：标题优先级 = 自定义名 > 执行计划/失败 > 结果文案（0.7.1 起含影响行数） */}
                    {resultTabTitle(t, {
                      rowCount: t.rowCount,
                      explain: t.explain,
                      error: t.error,
                      text: t.text.title,
                    })}
                  </span>
                )}
                <button
                  className="sql-tab-close"
                  title={running ? '执行中暂不可关闭' : '关闭此结果'}
                  disabled={running}
                  data-testid={`sql-result-close-${t.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeResultTab(t.id);
                  }}
                >
                  <IconX size={9} />
                </button>
              </div>
            ))}
          </div>
        ) : null}

        {/* T42：结果标签右键菜单（固定 / 重命名 / 关闭其他 / 复制 SQL） */}
        {tabMenu !== null ? (
          <ResultTabMenu
            x={tabMenu.x}
            y={tabMenu.y}
            tab={tabs.find((t) => t.id === tabMenu.id) ?? null}
            running={running}
            onPin={pinResultTab}
            onRename={(id) => {
              setTabMenu(null);
              setRenaming(id);
            }}
            onCloseOthers={closeOtherResultTabs}
            onCopySql={copyResultSql}
            onClose={() => setTabMenu(null)}
          />
        ) : null}

        {active ? (
          <>
            <div className="sql-message">
              <strong className="sql-result-message">{active.message}</strong>
              <span className="sql-result-context" title={`执行于 ${active.connectionName} / ${active.database ?? '未指定库'}`}>
                执行于 {active.connectionName} / {active.database ?? '未指定库'}{active.schema ? ` / ${active.schema}` : ''}
              </span>
              <span className="sql-result-scope">
                {active.explain ? (active.scope === 'selection' ? '选中内容' : '当前语句') : runTargetLabel(active.scope).label}
                {active.statementCount > 1 ? ` · 第 ${active.statementIndex}/${active.statementCount} 条` : null}
              </span>
              {active.elapsedMs > 0 ? (
                <span className={active.elapsedMs > 5000 ? 'dur bad' : active.elapsedMs > 1000 ? 'dur warn' : 'dur'}>
                  {active.elapsedMs} ms
                </span>
              ) : null}
              {staleResult ? <span className="sql-result-warning">与当前查询目标不同</span> : null}
              {active.truncated ? <span className="sql-result-warning">结果已截断</span> : null}
              {editorTools && <editorTools.ResultSnapshots
                memory={memory}
                owner={memoryOwner}
                payload={!active.error && !active.explain && active.statementKind === 'select' ? active.payload : null}
                truncated={active.truncated}
                onToast={onToast}
                onLocate={locateDiff}
              />}
              {props.onExportResult && !!active.payload?.columns.length && !active.error ? (
                <button
                  className="sql-mini-btn"
                  title={resultFiltering ? '正在筛选结果…' : `导出结果（${displayOf('export') ?? '⇧⌘E'}）`}
                  disabled={resultFiltering}
                  data-testid={`sql-export-result-${active.id}`}
                  onClick={exportResult}
                >
                  <IconExport size={11} /> 导出
                </button>
              ) : null}
              {props.onOpenEditableResult && active.source ? (
                <button
                  className="sql-mini-btn"
                  title={
                    `只打开源表 ${active.source.table} 本身 —— 不继承这条查询的 WHERE / ORDER BY / LIMIT。` +
                    '先在结果里点一行，再点这里可定位到那一行（按主键/唯一键等值筛选）。'
                  }
                  data-testid="sql-open-editable"
                  onClick={() => {
                    if (!active.connId || !sourceDatabase || !active.source) {
                      onToast?.('找不到打开源表所需的原连接或数据库');
                      return;
                    }
                    const row = lastRowRef.current[active.id];
                    const table = { database: sourceDatabase, table: active.source.table, schema: active.source.schema };
                    props.onOpenEditableResult?.({
                      connId: active.connId,
                      ...table,
                      locate: row && resultSourceValues(row, active.payload?.columns ?? [], table),
                    });
                  }}
                >
                  打开源表
                </button>
              ) : null}
            </div>
            {active.error ? (
              <div className="banner warn sql-error-banner">
                <span className="sql-error-text">{active.error}</span>
                {active.offset !== null ? (
                  <button
                    className="sql-locate-link"
                    title="滚动编辑器到这条语句（不重新执行）"
                    data-testid="sql-locate-statement"
                    onClick={() => locateStatement(active.offset as number)}
                  >
                    定位到语句
                  </button>
                ) : null}
              </div>
            ) : null}
            {/* 0.7.1：非结果集语句（UPDATE/INSERT/DELETE/DDL）不再画空网格 */}
            {active.released && (
              <div className="empty-hint" data-testid="query-released">
                已释放后台查询数据。请核对原 SQL 后重新执行，或使用结果标签右键菜单复制 SQL。
              </div>
            )}
            {active.payload && !active.explain && !active.error && active.statementKind !== 'select' ? (
              <RunSummaryCard tab={active} onToast={onToast} />
            ) : null}
            {active.payload && (active.explain || active.statementKind === 'select') ? (
              active.explain ? (
                editorTools && <editorTools.ExplainView payload={active.payload} injectorKey={props.injectorKey} onToast={onToast} />
              ) : (
                /* A20：单表查询（主进程 extractSingleTable 检测出 source）时把库表
                   上下文传给网格 —— INSERT 复制可用；UPDATE 因结果集没有定位列
                   元数据保持禁用。检测不出（JOIN/聚合/非 SELECT）→ 静默降级 */
                <ResultGrid
                  key={active.id}
                  gridRef={setResultGrid}
                  showCopyFormats
                  payload={active.payload}
                  postgres={!!props.postgres}
                  database={props.postgres ? undefined : sourceDatabase ?? undefined}
                  tableName={props.postgres ? undefined : active.source?.table}
                  sortable={false}
                  onToast={onToast}
                  // T33：值查看 —— ResultGrid 内部用 source.raw 读原值（与原字节一致），
                  // 面板只收已经解好的 ResultCellRef（见 ResultGrid 的 onInspectCell 装配）
                  onInspectCell={(cell) => setCellModal(cell)}
                  // T39：记住用户点过的那一行（点「打开源表」时用它做行定位）。
                  // 取值在 ResultGrid 内部完成 —— 它手里才有 GridDataSource（raw 读原值）。
                  onRowActivated={(values) => {
                    if (values) lastRowRef.current[active.id] = values;
                    else delete lastRowRef.current[active.id];
                  }}
                  // P0-1：快照取数口（导出弹窗的「选区 / 当前已加载」靠它）
                  onSnapshotReady={(get) => {
                    resultSnapshotRef.current = get ? { id: active.id, get } : null;
                  }}
                  onFilterState={(scanning, filtered) => setResultView((previous) =>
                    previous?.id === active.id && previous.scanning === scanning && previous.filtered === filtered
                      ? previous : { id: active.id, scanning, filtered })}
                />
              )
            ) : null}
          </>
        ) : (
          <div className="empty-hint">
            {`${displayOf('sql-run-all') ?? '⌘R'} 执行，${displayOf('sql-explain') ?? '⇧⌘X'} 查看执行计划`}
          </div>
        )}
      </div>

{snippetOpen ? (
        <SnippetSaveDialog
          sql={handleRef.current?.getText() ?? ''}
          // v0.6.0：片段按（连接, 库）归属 —— 归属从编辑器上下文取，不让用户手填
          connectionId={connId}
    database={database ?? null}
   onClose={() => setSnippetOpen(false)}
          onSaved={(name) => {
    setSnippetOpen(false);
    onToast?.(`已保存片段 ${name}`);
          }}
     />
      ) : null}

      {/* T41：未保存保护弹窗（保存 / 不保存 / 取消 —— 取消停在原地，绝不换内容） */}
      {unsavedAsk !== null ? (
        <QueryDialog label="SQL 未保存的改动" testId="sql-unsaved-ask" onClose={closeFilePrompt}>
            <header>{unsavedAsk.prompt.title}</header>
            <div className="body"><p className="modal-note">{unsavedAsk.prompt.detail}</p></div>
            <footer>
              {unsavedAsk.prompt.choices.map((c) => (
                <button
                  key={c.id}
                  className={c.primary ? 'primary' : ''}
                  data-dialog-initial-focus={c.id === 'cancel' ? '' : undefined}
                  data-testid={`sql-unsaved-${c.id}`}
                  onClick={() => answerUnsaved(c.id)}
                >
                  {c.label}
                </button>
              ))}
            </footer>
        </QueryDialog>
      ) : null}

      {/* T41：保存冲突（文件被外部改过）—— 覆盖 / 另存为 / 取消，绝不静默覆盖 */}
      {saveConflict !== null ? (
        <QueryDialog label="SQL 文件保存冲突" testId="sql-save-conflict" onClose={closeFilePrompt}>
            <header>文件在磁盘上已被修改</header>
            <div className="body"><p className="modal-note">
              {saveConflict.path}
              {saveConflict.current
                ? `（磁盘版本：${new Date(saveConflict.current.mtimeMs).toLocaleString('zh-CN')} · ${saveConflict.current.size} 字节）`
                : ''}
              ，覆盖后会替换磁盘上的外部改动。
            </p></div>
            <footer>
              <button
                className="primary"
                data-testid="sql-conflict-overwrite"
                onClick={() => {
                  const p = saveConflict.path;
                  setSaveConflict(null);
                  void saveSqlFile({ saveAs: false, force: true }).then((okDone) => {
                    if (okDone) onToast?.(`已覆盖 ${fileDisplayName(p)}`);
                  });
                }}
              >
                覆盖磁盘版本
              </button>
              <button
                data-testid="sql-conflict-saveas"
                onClick={() => {
                  setSaveConflict(null);
                  void saveSqlFile({ saveAs: true });
                }}
              >
                另存为新文件
              </button>
              <button data-dialog-initial-focus data-testid="sql-conflict-cancel" onClick={closeFilePrompt}>
                取消
              </button>
            </footer>
        </QueryDialog>
      ) : null}

      {/* T33：结果网格「查看完整值」—— 与表网格共用同一个值查看器 */}
      {cellModal !== null ? (
        <CellValueModal
          cell={{ row: cellModal.row, col: cellModal.col, column: cellModal.column, value: cellModal.value }}
          // 🔴 结果网格没有表结构：columns 传空（见 resultCell.resultDisplayTable 的红线注释）
          table={resultDisplayTable(active?.source ?? null)}
          database={sourceDatabase}
          onClose={() => setCellModal(null)}
          onToast={onToast}
          // T31/T32：结果网格只读 —— pending 不传（弹窗如实说「未提供待提交值」），
          // editable 不传（没有写脏格链路，不给假按钮）
        />
      ) : null}
    </div>
  );
}

/**
 * T42：结果标签右键菜单。
 *
 * 四项都有真实回调（红线 1）；「关闭其他」在执行中禁用（关闭按钮同口径）。
 * 键盘可达性走 useMenuBehavior（T18 同一套：Esc 关闭、↑↓ 巡航、视口钳制）。
 */
function ResultTabMenu({
  x,
  y,
  tab,
  running,
  onPin,
  onRename,
  onCloseOthers,
  onCopySql,
  onClose,
}: {
  x: number;
  y: number;
  tab: ResultTab | null;
  running: boolean;
  onPin: (id: string) => void;
  onRename: (id: string) => void;
  onCloseOthers: (id: string) => void;
  onCopySql: (tab: ResultTab | null) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  useMenuBehavior({ rootRef, x, y, onClose });
  if (tab === null) return null;
  return (
    <div className="ctx-menu" ref={rootRef} role="menu" style={{ left: x, top: y }} data-testid="sql-tab-menu">
      <button
        className="ctx-item"
        role="menuitem"
        data-testid="sql-tab-pin"
        onClick={() => {
          onPin(tab.id);
          onClose();
        }}
      >
        <span className="ctx-label">{tab.pinned ? '取消固定' : '固定此结果'}</span>
        <span className="ctx-shortcut"><IconPin /></span>
      </button>
      <button
        className="ctx-item"
        role="menuitem"
        data-testid="sql-tab-rename"
        onClick={() => onRename(tab.id)}
      >
        <span className="ctx-label">重命名…</span>
      </button>
      <button
        className="ctx-item"
        role="menuitem"
        data-testid="sql-tab-close-others"
        disabled={running}
        title={running ? '执行中暂不可关闭' : '保留此结果与所有已固定结果'}
        onClick={() => onCloseOthers(tab.id)}
      >
        <span className="ctx-label">关闭其他</span>
      </button>
      <button
        className="ctx-item"
        role="menuitem"
        data-testid="sql-tab-copy-sql"
        onClick={() => onCopySql(tab)}
      >
        <span className="ctx-label">复制这条 SQL</span>
      </button>
    </div>
  );
}

// ---------- 结果网格（复用 §6.3 网格能力） ----------

function ResultGrid({
  postgres,
  gridRef,
  payload,
  database,
  tableName,
  sortable,
  onToast,
  onInspectCell,
  onRowActivated,
  onSnapshotReady,
  onFilterState,
  showCopyFormats,
}: {
  postgres: boolean;
  gridRef?: Ref<DataGridHandle>;
  payload: ColumnarPayload;
  database?: string;
  /** A20：单表查询的源表名（QueryOutcomeDto.source），无则 INSERT 复制静默降级 */
  tableName?: string;
  sortable?: boolean;
  onToast?: (msg: string) => void;
  /** T33：值查看回调（面板传入；读值走 buildResultInspectHandler → source.raw） */
  onInspectCell?: (cell: ResultCellRef) => void;
  /** T39：用户点了一行 → 回传该行原始值（面板存起来做「打开源表」的行定位） */
  onRowActivated?: (values: ResultRowValue[] | null) => void;
  /** P0-1：导出快照取数口（查询结果的「选区 / 当前已加载」范围靠它） */
  onSnapshotReady?: (get: (() => GridSnapshotSource) | null) => void;
  onFilterState?: (scanning: boolean, filtered: FilteredResultRows | null) => void;
  showCopyFormats?: boolean;
}) {
  const source = useMemo(() => new GridDataSource(payload), [payload]);
  const [filterText, setFilterText] = useState('');
  const [filtered, setFiltered] = useState<{ source: GridDataSource; query: string; rows: FilteredResultRows } | null>(null);
  const query = filterText.trim();
  const filteredView = query && filtered?.source === source && filtered.query === query ? filtered.rows : null;
  const view = filteredView ?? source;
  const scanning = query !== '' && (filtered?.source !== source || filtered.query !== query);
  const lastView = useRef(view);
  useLayoutEffect(() => onFilterState?.(scanning, filteredView), [onFilterState, scanning, filteredView]);
  useEffect(() => {
    if (!query) {
      setFiltered(null);
      return;
    }
    return scanResultRows(source, query, (indexes) => setFiltered({ source, query, rows: new FilteredResultRows(source, indexes) }));
  }, [source, query]);
  useEffect(() => {
    if (lastView.current === view) return;
    lastView.current = view;
    onRowActivated?.(null);
  }, [view, onRowActivated]);
  const columns = useMemo<GridColumn[]>(
    () =>
      payload.columns.map((c) => ({
        name: c.name,
        // 列定义只带 typeCode（载荷设计如此），展示成可读名即可 ——
        // 网格的 dataType 只用于 tooltip，不影响渲染
        dataType: typeCodeName(c.typeCode),
        width: c.postgres?.oid === 1700 ? 230 : c.postgres?.oid === 20 ? 200 : 160,
      })),
    [payload],
  );
  /**
   * T33：检视回调只在 source 与宿主回调都就绪时装配 ——
   * buildResultInspectHandler 返回的 onInspectCell 是**必填**类型，
   * 谁漏了接线编译期就红（这正是 resultCell.ts 的设计意图）。
   */
  const inspect = useMemo(
    () => (onInspectCell ? buildResultInspectHandler(source, onInspectCell) : null),
    [source, onInspectCell],
  );
  // V1：查询结果网格是只读的（写入口只走「在表格中打开」→ 表 tab）。
  // ⌘V / ⌘⌫ 此前被静默吃掉 —— 用户按键毫无反应。这里给明确出口提示，
  // 把"下一个动作该去哪"告诉用户，而不是假装按键不存在。
  const readonlyHint = () =>
    onToast?.('查询结果网格只读，「在表格中打开」后即可编辑/粘贴/删除');
  return (
    <div className="result-local-grid">
      <div className="result-local-filter">
        <input type="search" aria-label="本地筛选查询结果" placeholder="筛选已加载结果"
          value={filterText} onChange={(event) => setFilterText(event.target.value)} />
        {filterText ? <button type="button" className="gd-tool-btn" aria-label="清除结果筛选" onClick={() => setFilterText('')}><IconX size={12} /></button> : null}
        <span role="status">
          {scanning ? '正在筛选已加载结果…' : query ? `匹配 ${view.rowCount} / ${source.rowCount} 行（已加载）` : `已加载 ${source.rowCount} 行`}
        </span>
      </div>
      <DataGrid
      ref={gridRef}
      showCopyFormats={showCopyFormats}
      source={view}
      selectionResetKey={view}
      columns={columns}
      editable={false}
      postgres={postgres}
      onNotice={postgres ? onToast : undefined}
      queryInsert={postgres ? undefined : { onError: onToast }}
      database={database}
      tableName={tableName}
      sortable={sortable}
      sorts={[]}
      onSortChange={() => undefined}
      onSave={() => undefined}
      onCopy={() => undefined}
      onPaste={readonlyHint}
      onDeleteRows={readonlyHint}
      onCellEdited={() => undefined}
      onInspectCell={inspect ? (row, col) => {
        const original = filteredView ? filteredView.originalRow(row) : row;
        if (original !== undefined) inspect.onInspectCell(original, col);
      } : undefined}
      // T39：点击即记住这一行（只在面板接了 onRowActivated 时才取值）
      onCellActivated={
        onRowActivated
          ? (row) => {
              const original = filteredView ? filteredView.originalRow(row) : row;
              const values = original === undefined ? null : readResultRow(source, original);
              if (values) onRowActivated(values);
            }
          : undefined
      }
      // P0-1：把快照取数口交给面板（面板在用户点「导出结果」时调用）
      onExportSnapshot={onSnapshotReady}
      />
    </div>
  );
}

/**
 * S1 / T28 编辑器右键菜单。
 *
 * 为什么由 React 渲染而不是在 CodeMirror 里拼 DOM：菜单要复用既有
 * `.ctx-menu / .ctx-item` 样式（与树、网格右键同一族），内核那边只负责拦下
 * 原生菜单并上报坐标 —— 样式归 styles.css，行为归这里，职责不混。
 *
 * 关闭三件套：点外面、按 Esc、点菜单项。缺一个都会留下一个关不掉的浮层。
 *
 * T28：菜单项**由纯函数 `buildSqlContextMenu` 产出**（可单测），这里只负责：
 *  - 按 `group` 插分隔线；
 *  - 把动作 id 映射成快捷键文案（目录优先，主机键本地兜底）；
 *  - 渲染 `disabled` + `title`（红线 1：禁用必须给原因）；
 *  - 点击后 `onAction(id)` 并关闭。
 */
function EditorContextMenu({
  x,
  y,
  hasSelection,
  hasText,
  connected,
  running,
  postgres,
  onAction,
  onClose,
}: {
  x: number;
  y: number;
  hasSelection: boolean;
  hasText: boolean;
  connected: boolean;
  running: boolean;
  postgres: boolean;
  onAction: (id: SqlMenuActionId) => void;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  /**
   * 🔴 T18（报告 §4.5）：**改用与树/网格/单元格菜单同一套行为**。
   *
   * 这里原是四份各写一遍的关闭逻辑里最弱的一份：没有视口内收敛（贴右缘/底缘弹出会
   * 被裁切）、没有 resize/失焦关闭、没有键盘巡航。菜单项少的时候看不出来，
   * 一旦补到 5~6 项（见 T28）就会立刻暴露。
   */
  // 剪贴板可用性在开门这一刻探测即可 —— 能力是环境属性，不会在菜单开着时变化
  const clipboardAvailable = typeof navigator !== 'undefined' && !!navigator.clipboard;
  const items = buildSqlContextMenu({ hasSelection, hasText, connected, running, clipboardAvailable }).map((item) =>
    postgres && (item.id === 'sql-explain' || item.id === 'sql-format')
      ? { ...item, enabled: false, reason: 'PostgreSQL 暂不支持此操作' }
      : item);
  const pos = useMenuBehavior({ rootRef, x, y, onClose, reclampKey: items.length });

  return (
    <div
      className="ctx-menu"
      ref={rootRef}
      role="menu"
      style={{ left: pos.x, top: pos.y }}
      data-testid="sql-editor-ctx-menu"
    >
      {items.map((item, i) => {
        // 分组之间插分隔线（复用 .ctx-sep，不新增 CSS）
        const sepBefore = i > 0 && items[i - 1].group !== item.group;
        return (
          <Fragment key={item.id}>
            {sepBefore ? <div className="ctx-sep" /> : null}
            <button
              className="ctx-item"
              role="menuitem"
              data-testid={`sql-editor-ctx-${item.id}`}
              disabled={!item.enabled}
              title={item.enabled ? undefined : item.disabledReason ?? undefined}
              onClick={() => {
                onAction(item.id);
                onClose();
              }}
            >
              <span className="ctx-label">{item.label}</span>
              {item.enabled ? (
                <span className="ctx-shortcut">{shortcutOfMenuAction(item.id)}</span>
              ) : null}
            </button>
          </Fragment>
        );
      })}
    </div>
  );
}

/**
 * 菜单项右侧键位提示。
 *
 * 前五个动作（执行/计划/格式化/注释）的键位**必须**从动作目录取 —— 手写一份
 * 迟早与裁定漂移（action-catalog 头注释点名过这类事故）。剪切/复制/粘贴是主机键，
 * 不在目录里，用本地常量兜底。
 */
const CLIPBOARD_SHORTCUT: Partial<Record<SqlMenuActionId, string>> = {
  'sql-cut': '⌘X',
  'sql-copy': '⌘C',
  'sql-paste': '⌘V',
};

function shortcutOfMenuAction(id: SqlMenuActionId): string | null {
  return displayOf(id) ?? CLIPBOARD_SHORTCUT[id] ?? null;
}

/**
 * B1 保存片段对话框（轻量内联，浮在本面板上）。
 *
 * Enter 提交、Esc 取消；重名 = 覆盖（**同一连接 + 同一库**内同名即覆盖，
 * 主进程 HistoryStore 的语义，已在输入框说明文案里注明）。
 * 保存失败把错误显示在对话框内 —— 关掉就丢了错误不友好。
 *
 * v0.6.0：归属维度（连接/库）由编辑器上下文带入，用户不填；
 * 名称上限 25 个**汉字**（按码点计，见 core-history 的 isValidSnippetName）。
 */
function SnippetSaveDialog({
  sql,
  connectionId,
  database,
  onClose,
  onSaved,
}: {
  sql: string;
  connectionId?: string | null;
  database?: string | null;
  onClose: () => void;
  onSaved: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 实时字数（超限时禁提交并给出提示，不必等用户点保存才报错）
  const nameLen = [...name.trim()].length;
  const tooLong = nameLen > SNIPPET_NAME_MAX;

  const submit = useCallback(async () => {
    const n = name.trim();
  if (!n) {
      setError('请填写片段名称');
      return;
    }
  if (!isValidSnippetName(n)) {
    setError(snippetNameTooLongMessage(n));
      return;
    }
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await pickBackend().snippetSave({
     name: n,
        sql,
    description: description.trim() || null,
        connectionId: connectionId ?? '',
     database: database ?? '',
    });
   onSaved(n);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setSaving(false);
    }
  }, [name, description, saving, sql, onSaved, connectionId, database]);

  const requestClose = () => { if (!saving) onClose(); };
  return (
    <QueryDialog label="保存片段" testId="sql-snippet-dialog" onClose={requestClose}>
      <header>保存片段</header>
      <div className="body" onKeyDown={(event) => {
        if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return;
        event.preventDefault();
        void submit();
      }}>
        <p className="modal-note">归属 {database || '未指定库'}</p>
        <label className="sql-dialog-field">
          <span>名称（同一库内重名将覆盖已有片段）</span>
          <input data-dialog-initial-focus value={name} onChange={(event) => setName(event.target.value)}
            placeholder="如：按状态统计订单" data-testid="sql-snippet-name" />
          <em className={tooLong ? 'sql-dialog-count over' : 'sql-dialog-count'}>{nameLen} / {SNIPPET_NAME_MAX}</em>
        </label>
        <label className="sql-dialog-field">
          <span>描述（可选）</span>
          <input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="这段 SQL 做什么用" />
        </label>
        {error ? <div className="sql-dialog-error" role="alert">{error}</div> : null}
      </div>
      <footer>
        <button onClick={requestClose} disabled={saving}>取消</button>
        <button className="primary" onClick={() => void submit()} disabled={saving || !name.trim() || tooLong}>
          {saving ? '保存中…' : '保存'}
        </button>
      </footer>
    </QueryDialog>
  );
}
