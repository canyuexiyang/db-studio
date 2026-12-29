import { loadRedisVisits, redisCatalogCount, redisCatalogNotice, redisDbsForConnections, saveRedisVisits } from './redis/redisVisits';
import { connectionTargetIdentity } from '../../src/shared/connection-target';
import { displayOf, labelOf } from '../../src/shared/action-catalog';
import { RedisPane, type RedisPaneHandle } from './redis/RedisPane';
import { MongoPane, type MongoPaneHandle } from './mongo/MongoPane';
import { useMongoCatalog } from './mongo/useMongoCatalog';
import type { MongoRole } from '@dbstudio/core-driver-mongodb/protocol';
/**
 * 应用外壳：三栏布局 + 多标签工作区 + 网格 + 保存预演 + 命令面板。
 *
 * 数据来源由 `backend.ts` 提供：
 *  - Electron 环境 → 真 IPC（window.dbStudio）
 *  - 纯浏览器 dev → demo 数据
 * 组件侧不感知差异，这是这一层能并行推进的前提。
 *
 * 四条硬约束（改这个文件时别违反）：
 *  1. 能否编辑必须问 `isEditable()` —— 无主键/唯一键的表网格只读（B5 红线）
 *  2. 保存必须先预演，没有"直接保存"路径
 *  3. 排序只改状态，真正的排序由服务端执行
 *  4. 每个 tab 有独立的数据源（GridDataSource），切 tab 不销毁 —— P0-4 的核心
 */

import { useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState, lazy, Suspense, memo } from 'react';
import { ReferencingRowsModal } from './workspace/ReferencingRowsModal';
import { referencingRowOptions, type ReferencingRowOption } from './workspace/referencingRowsModel';
import { ResultMemory } from './workspace/resultMemory';
import { ResultMemoryUsage } from './workspace/ResultMemoryUsage';
import { DataNavigation, visitTargetLabel } from './workspace/dataNavigation';
import { usePgCatalogs } from './workspace/usePgCatalogs';
import { matchesWorkspaceTarget, pgWorkspaceRelation, pgWorkspaceTableKey, pgWorkspaceTarget, type PgWorkspaceTarget } from './workspace/postgresWorkspace';
import type { RestoredTab } from './workspace/sessionSnapshot';
import type { QueryHistoryItem } from './editor/queryHistoryModel';
import type { PgConfirmMutationResult, PgPrepareMutationRequest } from '../../src/shared/ipc-channels';
import { useDataNavigation } from './workspace/useDataNavigation';
import { IconClock, IconChevronLeft, IconChevronRight } from './ui/icons';
import { GridDataSource, gridColumnsMatchTable } from './grid/useGridData';
import { SavePreviewModal } from './grid/SavePreviewModal';
import { ColumnarReader, columnarByteLength, type CellValue } from '@dbstudio/core-ipc-codec';
import { buildRowProbeSql } from './grid/conflictProbe';
import type { ConflictView, ProbeOutcome } from './grid/SaveConflictModal';
import { TreeView } from './tree/TreeView';
import { CommandPalette } from './palette/CommandPalette';
import { DetailPanel } from './detail/DetailPanel';
import { CellValueModal, type CellSelection } from './detail/CellValueModal';
import { FilterBuilder } from './filter/FilterBuilder';
import { openTableSqlPreview } from './filter/preview';
import { pickBackend, hasIpc, type Backend } from './backend';
// P1-8：创建副本的命名（重名递增）—— 纯函数，单测钉住
import { duplicateConnectionName } from './connection/duplicate';
import { createDatabaseCommandTarget, readOnlyCommandTarget, supportsDatabaseCreation, treeCommandConnectionId } from './connection/commandTargets';
import {
  buildConnectionBundle,
  serializeConnectionBundle,
  parseConnectionBundle,
  planConnectionImport,
} from './connection/connectionBundle';
import { isDocumentTab, projectTabTable, useWorkspaceTabs, type TableTabState, type WorkspaceTab } from './workspace/useWorkspaceTabs';
import { dirtyEntriesOf } from './workspace/tabContextMenuModel';
import {
  notifyAppliedFilter, reloadViewOptions, tableLoadErrorToast, tableLoadFailure, tableReloadStarted,
  canReloadView, hiddenGridColumn, hiddenViewBlocked, hiddenViewError,
  toastAfterSuccessfulLoad, type FilterNotice, type ReloadOptions, type WorkspaceToast,
} from './workspace/tableReload';
// 0.8.0（#68）：SQL 执行前置流程期间的可中止闸门
import { QueryCancelGate } from './editor/queryCancelGate';
// 0.8.0（#79）：单槽位模态（脏改动守卫）的并发收口
import { SingleModalGate } from './workspace/singleModalGate';
import { useCredentialPrompt, type Credentials } from './credentialPrompt';
import { withCredentialRetry } from './credentialRetry';
import { ConnectionAttempts } from './workspace/connectionAttempts';
import { connectionTargetChanged } from '../../src/shared/connection-target';
import { useWorkspaceClose } from './workspace/useWorkspaceClose';
import { cycleWorkspaceFocus, workspaceActionForKey, workspaceCommands, type WorkspaceAction, focusWorkspaceTarget, workspaceFocusCommands, workspaceFocusHotkey, redisActionForKey, mongoActionForKey, WORKSPACE_TARGETS, type WorkspaceTarget } from './workspace/workspaceFocus';
import { WorkspaceTabsBar } from './workspace/WorkspaceTabsBar';
import { TablePane, type TablePaneHandlers } from './workspace/TablePane';
import { nextSelectionSummary, resultMetaLabel, type TableSelectionSummary } from './workspace/resultMeta';
import type { DataGridHandle, GridForeignKey } from './grid/DataGrid';
// P0-1：导出快照的类型（快照本体由网格产出，App 只做搬运）
import type { GridSnapshotSource } from './grid/exportSnapshot';
import type { SqlFileActionsHandle } from './editor/SqlEditorPanel';
import { resolveResultLocation } from './editor/resultCell';
import { PendingChangesModal } from './workspace/PendingChangesModal';
import {
  applyBlankRowDraft, applyDraftBatch, adjacentPendingChange, collectPendingChanges, revertPendingChange, type PendingChangeTarget,
  applyCellDraft, applyPasteDraft, pasteSaveError, blankRowFocusColumn, type BlankRowFocus,
} from './workspace/pendingChangesModel';
// V7 目标库选择：组件很小，静态引入（避免弹窗加载间隙布局塌陷，不进 lazy）
import { useTransferTasks, TransferTaskButton, TransferTaskCenter } from './transfer/TransferTaskCenter';
import { ScriptDbPicker } from './transfer/ScriptDbPicker';
// 模态统一 Esc 退路（AGENTS §八）
import { useEscapeClose } from './ui/useEscapeClose';
// 0.8.0（P1-6）：三栏布局宽度约束（纯函数，单测钉住）
import {
  SIDEBAR_W,
  SIDEBAR_RESERVE_W,
  DETAIL_W,
  clampW,
  clampLayoutJoint,
  detailExpandWidth,
  type LayoutState,
} from './workspace/layoutClamp';
// T27：expandAncestors 用于「标签右键 → 在树中定位」（组节点 key 含成员 id 集合，拼不出来，必须走真实树）
import { buildTree, buildColumnIndex, expandAncestors, emptyMemory, saveExpansion, restoreExpansion, parsePgTreeKey, pgTreeKey, redisTreeKey, mongoTreeKey, PG_OBJECT_LABELS, type TreeNode } from '@dbstudio/core-tree-view';
import {
  emptyFilter,
  stripPlaceholderConditions,
  filterableColumns,
  filterValueError,
  toOpenTableFilter,
  effectiveConditionCount,
  filterByCellValue,
  type FilterCondition,
  type FilterModel,
} from '@dbstudio/core-filter';
import { cellFilterNotice, planCellFilterValue, planQuickFilterAppend, type CellFilterInput } from './grid/filterBarModel';
import {
  buildMutationPlan,
  buildDuplicateRowPlan,
  isEditable,
  locateColumns,
  locateStrategy,
  projectGridTable,
  validateSqlExpression,
  type EditWithLocate,
  type ChangeSummary,
} from '@dbstudio/core-mutation';
import { applySort, applySortDirection, type RowHeightMode, type SortDirection, type SortSpec } from '@dbstudio/core-grid-view';
import { planPasteFromText } from '@dbstudio/core-clipboard';
import { joinIdentifiers, quoteQualified, quotePgQualified } from '@dbstudio/core-sql-ident';
// ⚠️ core-sql-guard（node-sql-parser ~500KB gzip）不能同步进首屏：
//    classifyDanger 走动态 import，第一次执行危险语句时才加载（异步路径无感）
import type { ConnectionConfig, RedisCatalog } from '@dbstudio/core-connection';
import type { ConnectionEditorProps } from './connection/ConnectionEditor';
import type { TableMeta, DatabaseMeta } from '@dbstudio/core-schema-cache';
import { toPgTableMeta } from '@dbstudio/core-schema-cache/postgresql';
import type { PaletteItem, CommandDef } from '@dbstudio/core-command-palette';
import { BUILTIN_COMMANDS } from '@dbstudio/core-command-palette';
import type { HistoryEntry, Snippet } from '@dbstudio/core-history';
import {
  IconPlus, IconSearch, IconTerminal, IconSave, IconFilter,
  IconExport, IconImport, IconDesign, IconCopy, IconPaste, IconRefresh, IconColumns,
  IconPlug, IconPower, IconGear, IconX as IconXSmall, IconDatabase, IconTable, IconFileCode,
} from './ui/icons';
import { TreeContextMenu, type TreeContextMenuState, type ContextMenuItem } from './tree/TreeContextMenu';
import { canWritePgCell, PasteReadGate, planBlankRowDraft, resolveEditability } from './workspace/editability';
// T46：身份条与工具栏密度 / T47：行数口径（两者都是纯函数，单测钉住）
import { isCollapsed, resolveIdentity, sameInspectorTable, saveButton, toolbarDensity } from './workspace/identity';
import { rowCountBasis } from './grid/gridStates';
// P0-5：生产库删行/无 WHERE UPDATE 的第三层（输表名）判定 —— 纯函数，单测钉住
import { previewRequiresText } from './grid/previewGuard';
// P1-11：Toast 分级（ok/warn/error）+ 成功自动消失
import { inferToastTone, toastAutoDismissMs, toastClass, type ToastTone } from './ui/toastTone';
// P1-14：⌘K「最近使用」排序的数据来源（与表视图记忆同 key 体系）
import { loadRecentTables, recordTableUsed, saveRecentTables, tableMemoryKey } from './workspace/recentTables';
// T38：未保存改动的撤销栈（纯逻辑，单测在 grid/editHistory.test.ts）
import { EditHistory, applyEditEntry, type CellChange, type EditEntry } from './grid/editHistory';
// T43：表视图记忆（排序 + 筛选，按 连接:库:表）
import { loadTableView, saveTableView } from './workspace/tableViewMemory';
// R1 集成：应用壳（F1 菜单/F2 缩放/F4 会话恢复/F7 空态/D1 断线横幅）
import { EmptyState } from './workspace/EmptyState';
import { ObjectBrowser } from './workspace/ObjectBrowser';
// 0.7.3：库生命周期（建库/删库）与对象 DDL 的唯一构造处 + 复用首屏 .modal 壳的对话框
import { CreateDatabaseModal } from './database/DdlDialogs';
import { NamePromptModal } from './database/DdlDialogs';
import {
  MAINTENANCE_LABELS,
  OBJECT_KIND_TEXT,
  buildCopyTableSql,
  buildCreateDatabaseSql,
  buildDropDatabaseSql,
  buildMaintenanceSql,
  buildObjectTemplate,
  buildRenameTableSql,
  defaultCollationOf,
  toCreateOrReplaceView,
  validateNewName,
  type MaintenanceAction,
  type ObjectCreateKind,
} from './database/ddlTemplates';
import { CopyTableModal } from './database/DdlDialogs';
import {
  addEmptyGroup,
  childGroupPath,
  collectConnectionGroupPaths,
  groupDisplayName,
  isInGroup,
  loadEmptyGroups,
  normalizeGroupPath,
  removeEmptyGroupSubtree,
  renameEmptyGroups,
  renameGroupPatch,
  saveEmptyGroups,
} from './workspace/connectionGroups';
import { ConnStateBanner } from './workspace/ConnStateBanner';
import { nextZoom, loadFontZoom, saveFontZoom, applyFontZoom } from './workspace/fontZoom';
import { snippetActionOf, snippetCommandId, snippetOriginLabel, findSnippetByAction } from './workspace/snippetCommand';
import { serializeSession, loadSessionSnapshot, saveSessionSnapshot, clearSessionSnapshot } from './workspace/sessionSnapshot';
// R1 集成：树 UX（C5 收藏加权 ⌘K / C2 查看定义）
import { loadFavorites } from './tree/favorites';
import type { ShowDefinitionRequest } from './tree/TreeView';
import { isImeComposing } from './ui/imeGuard';
import { useConfirm } from './ui/ConfirmDialog';
/**
 * 从树节点 key 解析查询上下文（连接 + 库）。
 * `db:<connId>:<db>` / `kind:<connId>:<db>:<kind>` / `obj:<connId>:<db>:<table>`
 * 三种前缀的第 2 段都是 connId、第 3 段都是库名 —— 与 onOpenObject 的反查口径一致。
 */
function parseTreeKeyContext(key: string): { connId: string; database: string | null; schema?: string } | null {
  const pg = parsePgTreeKey(key);
  if (pg) return pg;
  const parts = key.split(':');
  if ((parts[0] === 'db' || parts[0] === 'kind' || parts[0] === 'obj') && parts.length >= 3) {
    return { connId: parts[1], database: parts[2] };
  }
  if (parts[0] === 'conn' && parts.length >= 2) return { connId: parts[1], database: null };
  return null;
}

/**
 * 按 key 在树里反查节点（深度优先）。
 *
 * v0.6.0：中间面板的对象清单点一项时要拿到完整 TreeNode 才能打开表。
 * 树可能上千节点，但这只在**用户点击**时跑一次（冷路径），不参与渲染。
 */
function findTreeNode(roots: TreeNode[], key: string): TreeNode | null {
  for (const n of roots) {
    if (n.key === key) return n;
    const hit = findTreeNode(n.children ?? [], key);
    if (hit) return hit;
  }
  return null;
}

/**
 * 🔴 SQL 编辑器必须走 `lazy()` —— 这是 E1/E2 的落地点。
 *
 * 直接 `import SqlEditorPanel from './editor/SqlEditorPanel'` 会让 CodeMirror
 * （782KB 未压缩）进首屏 bundle，直接破 S2 的「首屏 ≤1.5MB」硬约束。
 * 走 lazy 之后首屏只多一个 chunk 地址表（≤5KB，E2 预算）。
 */
const SqlEditorPanel = lazy(() => import('./editor/SqlEditorPanel').then((m) => ({ default: m.SqlEditorPanel })));
const QueryHistoryDialog = lazy(() => import('./editor/QueryHistoryDialog').then((m) => ({ default: m.QueryHistoryDialog })));
// 预热器单独成文件且不引 CodeMirror：它要在【首屏】被调用，
// 如果它自己引了编辑器，预热就等于把 377KB 拖进首屏（违反 E2）
import { warmupEditorChunk } from './editor/warmup';

/**
 * 连接编辑器同样走 `lazy()`。
 *
 * 不是因为它有多大，而是因为**绝大多数会话用户根本不会打开它** ——
 * 每天打开的是"连库 → 看表 → 改数据"，改连接配置是低频动作。
 * 让它常驻首屏 bundle 等于让所有人替少数场景付费。
 */
const ConnectionEditor = lazy(() =>
  import('./connection/ConnectionEditor').then((m) => ({ default: m.ConnectionEditor })),
);

/**
 * 导入/导出 UI 走 lazy()：不是热路径，且向导里有较大的表格渲染逻辑，
 * 没必要让所有会话的首屏为它买单。
 */
const ExportModal = lazy(() =>
  import('./transfer/ExportModal').then((m) => ({ default: m.ExportModal })),
);
const ImportWizard = lazy(() =>
  import('./transfer/ImportWizard').then((m) => ({ default: m.ImportWizard })),
);
const SqlScriptModal = lazy(() =>
  import('./transfer/SqlScriptModal').then((m) => ({ default: m.SqlScriptModal })),
);

/**
 * 表设计器同样 lazy：低频（每次建表/改结构才打开），且表格编辑逻辑不轻。
 */
const TableDesigner = lazy(() =>
  import('./designer/TableDesigner').then((m) => ({ default: m.TableDesigner })),
);

// 危险确认与未保存守卫必须在触发的同一帧接管焦点，避免加载间隙的重复按键。
import { DangerConfirmModal, resolveDangerRequest, type DangerConfirmRequest } from './danger/DangerConfirmModal';
import { DirtyReloadModal, type DirtyGuardDecision } from './grid/DirtyReloadModal';

/**
 * T09 / R15：提交冲突处理弹窗。同样 lazy —— 只在真的撞上并发冲突时才出现。
 */
const SaveConflictModal = lazy(() =>
  import('./grid/SaveConflictModal').then((m) => ({ default: m.SaveConflictModal })),
);

// 偏好设置与快捷键一览共用说明和面板外壳，首次打开任一面板时一次加载。
const loadSettingsPanels = () => import('./prefs/settingsPanels');
const PreferencesPanel = lazy(() => loadSettingsPanels().then((m) => ({ default: m.PreferencesPanel })));
const ShortcutPanel = lazy(() => loadSettingsPanels().then((m) => ({ default: m.ShortcutPanel })));
import {
  loadPreferences,
  patchPreferences,
  type Preferences,
} from './prefs/preferences';

const backend: Backend = pickBackend();

const CONN_STATE_LABELS: Record<string, string> = {
  idle: '未连接',
  connecting: '连接中…',
  connected: '已连接',
  busy: '执行中…',
  disconnected: '断线重连中',
  failed: '连接失败',
  closed: '已断开',
};

function connStateLabel(s: { state: string; lastError: string | null } | undefined): string {
  if (!s) return '未知';
  const label = CONN_STATE_LABELS[s.state] ?? s.state;
  // 失败态必须把原因露出来 —— 否则用户只能对着"连接失败"干瞪眼
  return s.state === 'failed' && s.lastError ? `${label}（${s.lastError}）` : label;
}

// ---------- D1 树展开记忆（持久化到 localStorage） ----------
const TREE_MEMORY_KEY = 'dbstudio.treeExpansion.v1';

// ---------- P1-2 深色模式三态（跟随系统/浅/深） ----------
const THEME_KEY = 'dbstudio.theme';
type ThemeMode = 'system' | 'light' | 'dark';

function readThemeMode(): ThemeMode {
  try {
    const v = localStorage.getItem(THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

function loadTreeMemory() {
  try {
    const raw = localStorage.getItem(TREE_MEMORY_KEY);
    return raw ? (JSON.parse(raw) as ReturnType<typeof emptyMemory>) : null;
  } catch {
    return null; // 隐私模式/损坏数据 → 静默降级为首帧默认展开
  }
}

function persistTreeMemory(memory: ReturnType<typeof saveExpansion>) {
  try {
    localStorage.setItem(TREE_MEMORY_KEY, JSON.stringify(memory));
  } catch {
    // 写不进去就算了：记忆只是体验增强，不值得为它打扰用户
  }
}

/** 历史条目 → 面板候选。标题取 SQL 首行，sql 原文挂在自定义字段供回填 */
export interface HistoryPaletteItem extends PaletteItem {
  sql: string;
  /** V6：数值 id（删单条/星标用；demo 下也自增） */
  connectionId: string;
  database: string | null;
  histId: number | null;
  /** V6：是否星标 */
  starred: boolean;
}

function historyEntryToItem(e: HistoryEntry): HistoryPaletteItem {
  const firstLine = (e.sql.trim().split('\n')[0] ?? '').trim();
  const when = new Date(e.executedAt);
  const hhmm = `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
  return {
    id: `hist:${e.id ?? `${e.executedAt}:${firstLine}`}`,
    title: firstLine.length > 80 ? `${firstLine.slice(0, 80)}…` : firstLine || '(空语句)',
    subtitle: `${e.database ?? '—'} · ${e.rowCount} 行 · ${e.durationMs}ms · ${hhmm}`,
    badge: e.starred ? '历史·星标' : e.success ? '历史' : '历史·失败',
    sql: e.sql,
    histId: e.id ?? null,
    connectionId: e.connectionId,
    database: e.database,
    starred: e.starred,
  };
}

function snippetToCommand(s: Snippet, connName?: string): CommandDef {
  return {
    // T04/R06：id/action 带 (connectionId, database, name) 完整身份 —— 只带 name
    // 会让两个库里的同名片段在命令面板里互相顶替（应用时命中列表第一个）。
    id: snippetCommandId(s),
    action: snippetActionOf(s),
    title: s.name,
    subtitle: snippetOriginLabel(s, connName),
    badge: '片段',
    keywords: ['snippet', '片段', s.name, s.database].filter(Boolean),
  };
}

/**
 * 0.7.5：焦点是否落在可编辑控件内（input / textarea / contenteditable）。
 *
 * 🔴 **不得出现 `.cm-editor` 等 CodeMirror 特征串**：本函数在首屏 App.tsx 里，
 *    任何 `cm-*` 字面量都会被打进首屏 bundle，触发 check:bundle 的 E2 红线
 *    （「CodeMirror 0 字节进首屏」）。CodeMirror 的 `.cm-content` 本身就是
 *    contenteditable，用 `isContentEditable` 即可覆盖它，无需按类名匹配。
 *
 * 用途分两档（见全局 keydown）：
 *  - F12 列定位浮层：用本函数的**宽**判定（含 contenteditable → SQL 编辑器里
 *    打字也不弹浮层）。
 *  - ⌘W/⌘T 门禁：用**窄**判定（仅 input/textarea，不含 contenteditable）——
 *    这样 SQL 编辑器主体（contenteditable 的 DIV）落在门禁之外，⌘W 仍能关标签
 *    （e2e:ui 的「Meta+w 关查询 tab」依赖它）。
 */
function isTextEditingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.isContentEditable
  );
}

// ---------- 三栏布局：侧栏 / 详情面板宽度可拖拽（持久化到 localStorage） ----------
// 宽度约束纯函数（SIDEBAR_W/DETAIL_W/clampW/clampLayoutJoint/LayoutState）已抽到
// `workspace/layoutClamp.ts`（0.8.0 P1-6，可单测）。这里只留持久化相关的部分。
const LAYOUT_KEY = 'dbstudio.layout.v1';

function readLayout(): LayoutState {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY);
    if (!raw) return { sidebarW: SIDEBAR_W.def, detailW: DETAIL_W.def };
    const p = JSON.parse(raw) as Partial<LayoutState>;
    return {
      sidebarW: clampW(Number(p.sidebarW) || SIDEBAR_W.def, SIDEBAR_W.min, SIDEBAR_W.max),
      detailW: clampW(Number(p.detailW) || DETAIL_W.def, DETAIL_W.min, DETAIL_W.max),
    };
  } catch {
    return { sidebarW: SIDEBAR_W.def, detailW: DETAIL_W.def };
  }
}

/**
 * 面板分隔条：按住左右拖调整相邻面板宽度。
 *
 * 实现口径：pointer capture 拖拽（不监听 window，指针出窗也拿得到 move）；
 * 增量式回报 dx，由 App 决定加到哪一侧 —— 组件不感知布局语义。
 * 拖拽期间给 body 挂 .resizing：全局禁选中 + col-resize 光标，防止文本被刮蓝。
 */
const PanelResizer = memo(function PanelResizer({
  title,
  onDrag,
  onDragEnd,
}: {
  title: string;
  onDrag: (dx: number) => void;
  onDragEnd: () => void;
}) {
  const dragging = useRef(false);
  const lastX = useRef(0);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragging.current = true;
    lastX.current = e.clientX;
    e.currentTarget.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
  }, []);

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragging.current) return;
      const dx = e.clientX - lastX.current;
      lastX.current = e.clientX;
      if (dx !== 0) onDrag(dx);
    },
    [onDrag],
  );

  const finish = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragging.current) return;
      dragging.current = false;
      // lostpointercapture 事件里 capture 可能已经不在了：有才释放，避免 NOOP 之外的异常
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      document.body.classList.remove('resizing');
      onDragEnd();
    },
    [onDragEnd],
  );

  return (
    <div
      className="panel-resizer"
      role="separator"
      aria-orientation="vertical"
      title={title}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onLostPointerCapture={finish}
    />
  );
});

const MONGO_ROLE_LABEL: Record<MongoRole, string> = { standalone: '单机', primary: '主节点', secondary: '从节点', unknown: '角色未知' };
const supportsSql = (connection: ConnectionConfig) => connection.type === 'mysql' || connection.type === 'postgresql';

export function App() {
  // ---- 连接与树 ----
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [schemas, setSchemas] = useState<Record<string, DatabaseMeta[]>>({});
  const { catalogs: pgCatalogs, latest: pgCatalogRef, refresh: refreshPgCatalog, invalidate: invalidatePgCatalog, switchDatabase: switchPgDatabase } = usePgCatalogs(backend);
  const { catalogs: mongoCatalogs, refresh: refreshMongoCatalog, loadCollections: loadMongoCollections, invalidate: invalidateMongoCatalog } = useMongoCatalog(backend);
  const pgHistory = useRef<QueryHistoryItem[]>([]);
  const recordPgHistory = useCallback((entry: QueryHistoryItem) => {
    pgHistory.current = [entry, ...pgHistory.current.slice(0, 499)];
  }, []);
  const [captureTimes, setCaptureTimes] = useState<Record<string, number>>({});
  const [connStates, setConnStates] = useState<Record<string, {
    state: string; lastError: string | null; mongoRole?: MongoRole | null; redisCatalog?: RedisCatalog;
  }>>({});
  /** onConnectNode 的守卫要同步读最新状态，不经 state 闭包（setState 异步） */
  const [attempts] = useState(() => new ConnectionAttempts());
  const connStatesRef = useRef(connStates);
  connStatesRef.current = connStates;
  useEffect(() => {
    for (const [id, { state }] of Object.entries(connStates)) attempts.update(id, state);
  }, [attempts, connStates]);
  const [bootError, setBootError] = useState<string | null>(null);
  const [booting, setBooting] = useState(true);
  /**
   * 0.8.0（P1-8）：连接配置文件损坏/版本不兼容的告警（启动读一次，主进程读后清除）。
   * 非 null 时必须在空态里如实告知用户「连接没丢、原文件已备份到 X」，
   * 不能只显示「还没有连接」让人以为数据被清空。
   */
  const [loadProblem, setLoadProblem] = useState<{
    kind: string;
    backupPath: string | null;
    message: string;
  } | null>(null);

  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [initialTreeMemory] = useState(loadTreeMemory);
  /**
   * 0.7.3（P2-29）：空分组路径清单。
   *
   * 分组是**派生**的（连接的 `group` 字段），所以"没有连接的分组"本不存在 ——
   * 用户点「新建分组」后它会立刻消失。这份清单被 buildTree 并进树里，
   * 只存路径、不碰连接与凭据。声明在这里（而不是靠近用途）是因为 treeRoots 要用它。
   */
  const [emptyGroups, setEmptyGroups] = useState<string[]>(() => loadEmptyGroups());
  const [activeKey, setActiveKey] = useState<string | null>(null);
  // 树高亮和详情来源彼此独立。同一树节点、同一格再次点击也算明确选择。
  const [preferGridDetail, setPreferGridDetail] = useState(false);
  const previewTreeObject = useCallback((key: string) => {
    setActiveKey(key);
    setPreferGridDetail(false);
  }, []);
  /**
   * 0.7.1（真机反馈 3）：中间对象清单的**作用域锚点**。
   *
   * 为什么不直接用 `activeKey`：单击清单里的表会把选中项指到那张表
   * （`obj:...`），而 `scopeFromActiveKey('obj:...')` 返回 null —— 清单会从
   * "本库的表"瞬间跳成"全部连接的对象"。用户点一下行，列表内容全变，很难受。
   *
   * 所以拆成两份状态：
   *   `activeKey`    = 当前选中项（树与清单共用，树预览和高亮都看它）
   *   `obScopeKey`   = 清单作用域（**只有树上选库/类别/连接时才更新**，obj 选择不动）
   * 初始都是 null（= 全部连接概览），行为与拆分前一致。
   */
  const [obScopeKey, setObScopeKey] = useState<string | null>(null);
  /**
   * v0.6.0：树上被多选的对象节点 key（由 TreeView 经 onSelectionChange 回传）。
   *
   * 状态放在宿主而不是树内部：批量删除要在这里弹危险确认、走 mutationApply，
   * 树组件不该、也不需要知道删除这件事。
   */
  const [treeSelection, setTreeSelection] = useState<Set<string>>(() => new Set());

  // ---- 多标签工作区（P0-4）：表/查询混排，切换保留状态 ----
  const gridRef = useRef<DataGridHandle>(null);
  const [visits] = useState(() => new DataNavigation());
  const capturePosition = useCallback((id: string) => {
    const visit = visits.current;
    if (visit?.id !== id) return;
    const viewport = gridRef.current?.captureViewport();
    if (viewport) visit.viewport = viewport;
  }, [visits]);
  const ws = useWorkspaceTabs(capturePosition);
  const updateSchema = useCallback((id: string, value: { databases: DatabaseMeta[]; capturedAt: number }) => {
    // 同步失效，避免下一次渲染前到达的保存或加载回执继续使用旧定位键。
    ws.syncSchema(id, value.databases);
    setSchemas(prev => ({ ...prev, [id]: value.databases }));
    setCaptureTimes(prev => ({ ...prev, [id]: value.capturedAt }));
  }, [ws.syncSchema]);
  const tabsRef = useRef(ws.tabs);
  tabsRef.current = ws.tabs;
  const transferTasks = useTransferTasks(backend);
  const [transferTasksOpen, setTransferTasksOpen] = useState(false);
  const [focusedWorkspace, setFocusedWorkspace] = useState<WorkspaceTarget | null>(null);
  /** 当前激活的 table tab（激活的是 query tab 时为 null） */
  const openTab: TableTabState | null = ws.active?.kind === 'table' ? ws.active : null;
  const activeTableIdRef = useRef(openTab?.id);
  activeTableIdRef.current = openTab?.id;
  const activeTab = ws.active;
  const redisTab = activeTab?.kind === 'redis' ? activeTab : null;
  const mongoTab = activeTab?.kind === 'mongo' ? activeTab : null;
  const documentTab = isDocumentTab(activeTab) ? activeTab : null;
  const mongoPaneRef = useRef<MongoPaneHandle>(null);
  const redisPaneRef = useRef<RedisPaneHandle>(null);
  const [redisVisits, setRedisVisits] = useState(loadRedisVisits);
  // 树只依赖本次发现的数量。切换 busy 或其他引擎执行查询时，避免重建整棵树。
  const redisCounts = useMemo(() => connections.filter(c => c.type === 'redis')
    .map(c => redisCatalogCount(connStates[c.id])).join(','), [connections, connStates]);
  const redisDatabases = useMemo(() => redisDbsForConnections(connections, redisVisits, connStates),
    [connections, redisVisits, redisCounts]);
  const recordRedisDb = useCallback((id: string, db: number) => {
    const config = connectionsRef.current.find((connection) => connection.id === id);
    if (config?.type !== 'redis') return;
    const target = connectionTargetIdentity(config);
    setRedisVisits((visits) => {
      const previous = visits[id]?.target === target ? visits[id].dbs : [];
      return previous.includes(db) ? visits : { ...visits, [id]: { target, dbs: [...previous, db] } };
    });
  }, []);
  useEffect(() => { saveRedisVisits(redisVisits); }, [redisVisits]);

  /**
   * 🔴 每个 table tab 一个 GridDataSource，且**只在 payload 变化时重建**。
   *
   * 这是「切回标签保留脏标记」的载体：GridDataSource 持有脏单元格 Map，
   * 只要 tab 不被关闭，Map 就不重建 —— DataGrid 的 scrollTop 与选择模型
   * 同理（它们活在未被卸载的 DOM 里）。
   */
  const editHistoryRef = useRef(new Map<string, EditHistory>());
  const sourcesRef = useRef(new Map<string, { payload: unknown; source: GridDataSource }>());
  const sources = useMemo(() => {
    const next = new Map<string, GridDataSource>();
    for (const t of ws.tabs) {
      if (t.kind !== 'table' || !t.payload) continue;
      const cached = sourcesRef.current.get(t.id);
      if (cached && cached.payload === t.payload) {
        next.set(t.id, cached.source);
      } else {
        editHistoryRef.current.delete(t.id);
        const ds = new GridDataSource(t.payload);
        sourcesRef.current.set(t.id, { payload: t.payload, source: ds });
        next.set(t.id, ds);
      }
    }
    // 清理已关闭 tab 的引用（payload 随之可回收 —— R8 内存有界）
    const live = new Set(next.keys());
    for (const id of [...sourcesRef.current.keys()]) {
      if (!live.has(id)) {
        sourcesRef.current.delete(id);
        editHistoryRef.current.delete(id);
      }
    }
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.tabs]);

  const [memory] = useState(() => new ResultMemory());
  useLayoutEffect(() => {
    memory.report('tables', ws.tabs.flatMap(tab => tab.kind === 'table' && tab.payload ? [{
      payload: tab.payload,
      protected: tab.id === ws.activeId || !!tab.pinned || tab.loading || tab.dirtyCount > 0 || !!sources.get(tab.id)?.dirtyCount,
      release: () => {
        const current = ws.getTable(tab.id);
        if (!current || current.payload !== tab.payload || sourcesRef.current.get(tab.id)?.source.dirtyCount) return;
        editHistoryRef.current.delete(tab.id);
        ws.patchTable(tab.id, { payload: null, released: true });
      },
    }] : []));
    return () => memory.report('tables', []);
  }, [memory, ws.tabs, ws.activeId, sources, ws.getTable, ws.patchTable]);

  const [rowHeightMode, setRowHeightMode] = useState<RowHeightMode>(() => loadPreferences().rowHeight);
  type SaveContinuation = { options: ReloadOptions; resolve: (rows: number | null) => void };
  const [preview, setPreview] = useState<{
    afterSave?: ReloadOptions;
    tabId: string;
    source: GridDataSource;
    gridTable?: TableMeta;
    pgPlanId?: string;
    pgRevision?: number;
    pgContext?: string;
    pgIsProduction?: boolean;
    statements: {
      sql: string;
      params: unknown[];
      paramTypes?: string[];
      pgProbe?: Extract<NonNullable<ConflictView['probe']>, { target: unknown }>;
      description?: string;
      hasSqlExpr?: boolean;
      /** T08：逐行 DML 必须恰好影响 1 行；DDL/批量用 'any' */
      expect?: 'one' | 'any';
      kind?: 'insert' | 'update' | 'delete';
      /** T09：行身份 + 定位键（冲突后按它回查库中现值做对比） */
      rowId?: string | null;
      locateColumns?: string[];
      locateValues?: unknown[];
      /** T09：该语句涉及的列「原值 / 待提交值」 */
      pending?: { column: string; original: unknown; next: unknown }[];
      /** T21：该语句的「旧值→新值」摘要（对象/行定位/字段/改前改后） */
      summary?: ChangeSummary;
    }[];
    rejected: { row: number; column: string; reason: string }[];
  } | null>(null);
  const previewGateRef = useRef(new SingleModalGate<number | null>());
  const openSavePreview = useCallback((next: NonNullable<typeof preview>, resolve = (_rows: number | null) => {}) => {
    if (!previewGateRef.current.tryAcquire(resolve)) return false;
    setPreview(next);
    return true;
  }, []);
  const finishSavePreview = useCallback((rows: number | null = null) => {
    setPreview(null);
    previewGateRef.current.release()?.(rows);
  }, []);
  const pgPreviewPending = useRef(false);
  /**
   * T09/R15：提交冲突状态。
   *
   * 与 preview 分开：preview 关了之后冲突弹窗才出现（提交已发出、结果已回）。
   * 草稿在此状态下**不清**，由用户决定核对还是放弃。
   */
  const [saveConflict, setSaveConflict] = useState<{
    tabId: string;
    connId: string;
    database: string;
    source: GridDataSource;
    conflicts: ConflictView[];
    demo?: boolean;
    totalStatements: number;
    pendingCount: number;
  } | null>(null);
  /**
   * T01 / R01：重载守卫的弹窗状态 + promise 桥。
   *
   * 为什么用 ref 存 resolve：守卫发生在 `loadTable` 内部（唯一数据拉取通道），
   * 而弹窗是 React 渲染 —— 只有把 resolve 挂到 ref，异步的 loadTable 才能
   * 「await 用户点哪个按钮」。同一时刻最多一个守卫（重载是串行的）。
   */
  const [dirtyGuard, setDirtyGuard] = useState<{ tabId: string; title: string; count: number } | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickObjects, setQuickObjects] = useState(false);
  useEffect(() => { if (!paletteOpen) setQuickObjects(false); }, [paletteOpen]);
  /**
   * P1-11：Toast 三态。
   *
   * 原来只有一个 string，成功/失败共用同一块常驻橙色底 —— 用户看不出
   * 「刚才那下成了还是炸了」。现在带 tone：ok 自动消失、error 常驻但可关，
   * tone 由文案推断（`inferToastTone`），调用点保持 `setToast(text)` 写法不变；
   * 需要精确语义时传第二个参数覆盖。
   */
  const [toast, setToastState] = useState<WorkspaceToast | null>(null);
  const setToast = useCallback((text: string, tone?: ToastTone) => {
    setToastState({ text, tone: tone ?? inferToastTone(text) });
  }, []);
  const dismissToast = useCallback(() => setToastState(null), []);
  /** ok 类到点自动消失；warn/error 常驻（错误信息是排查现场的唯一线索） */
  useEffect(() => {
    if (!toast) return;
    const ms = toastAutoDismissMs(toast.tone);
    if (ms === null) return;
    const timer = window.setTimeout(() => {
      // 只清自己这条：期间可能有新 toast 顶上来，不能误清
      setToastState((cur) => (cur === toast ? null : cur));
    }, ms);
    return () => window.clearTimeout(timer);
  }, [toast]);
  /** F5：激活 tab 网格的选中统计（状态栏显示「选中 N 行 / M 格」） */
  const [selectionSummary, setSelectionSummary] = useState<TableSelectionSummary | null>(null);
  /**
   * 0.10.0 P0-01：每个 tab 的焦点格（行检查器跟随）。
   * 按 tab 存而不是全局一个：多标签常挂 DOM，切回来时要回到该 tab 原来的行，
   * 不能让 A 表的行号落到 B 表上。
   */
  const [activeCellByTab, setActiveCellByTab] = useState<Record<string, { row: number; col: number }>>({});

  // ---- 深色模式三态（P1-2）----
  // 启动首帧的主题由 public/theme-boot.js 在 CSS 之前同步设置（无闪烁），
  // 这里接管运行时切换：system 模式监听系统变化，浅/深显式覆盖 data-theme。
  const [themeMode, setThemeModeState] = useState<ThemeMode>(readThemeMode);
  const setThemeMode = useCallback((m: ThemeMode) => {
    setThemeModeState(m);
    try {
      localStorage.setItem(THEME_KEY, m);
    } catch {
      // 同树记忆：写不进去只影响下次启动的默认值
    }
  }, []);
  const cycleTheme = useCallback(() => {
    const order: ThemeMode[] = ['system', 'light', 'dark'];
    const next = order[(order.indexOf(themeMode) + 1) % order.length];
    setThemeMode(next);
    setToast(`主题：${{ system: '跟随系统', light: '浅色', dark: '深色' }[next]}`);
  }, [themeMode, setThemeMode]);

  // ---- F2 字体缩放（原生菜单 ⌘=/⌘-/⌘0 与命令面板共用）----
  // zoom 直接作用于 document.body，不需要 React 重渲染；但偏好面板要显示当前档位，
  // 所以额外用一份 state 镜像（只在面板可见时才有意义，不进热路径）。
  const [fontZoom, setFontZoom] = useState<number>(() => loadFontZoom() ?? 1);
  const zoomStep = useCallback((dir: 'in' | 'out' | 'reset') => {
    const next = nextZoom(loadFontZoom() ?? 1, dir);
    applyFontZoom(next);
    saveFontZoom(next);
    setFontZoom(next);
  }, []);
  // 启动时恢复上次的缩放档位
  useEffect(() => {
    const z = loadFontZoom();
    if (z && z !== 1) applyFontZoom(z);
    setFontZoom(z ?? 1);
  }, []);

  // ---- V5 偏好设置（⌘,）----
  const [prefsOpen, setPrefsOpen] = useState(false);
  /** 0.11.0 UX-01：快捷键一览（⇧⌘/ = ⌘?） */
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [prefs, setPrefs] = useState<Preferences>(() => loadPreferences());
  const patchPrefs = useCallback((patch: Partial<Preferences>) => {
    setPrefs((cur) => patchPreferences(cur, patch));
  }, []);

  // 0.10.0 P2-11：行高的唯一来源改为偏好设置；工具栏不再放第二个下拉
  useEffect(() => {
    setRowHeightMode(prefs.rowHeight);
  }, [prefs.rowHeight]);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark = themeMode === 'dark' || (themeMode === 'system' && mq.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    };
    apply();
    if (themeMode !== 'system') return;
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [themeMode]);

  // ---- 查询历史与片段（P1-3，IPC 已就绪）----
  // 历史不在这里预取：@ 模式的 historySource 按关键词拉（historySearch 真搜库）。
  // 片段要拼进命令集，所以面板打开时拉一次。
  const [snippets, setSnippets] = useState<Snippet[]>([]);

  /**
   * 编辑器注入句柄登记表：查询标签 id → setDoc 函数。
   * SqlEditorPanel 挂载后登记、卸载时注销（CodeMirror 实例归它私有，App 层够不着）。
   */
  const injectorsRef = useRef(new Map<string, (sql: string, insert?: boolean | 'history') => void>());
  const registerInjector = useCallback((key: string, fn: ((sql: string, insert?: boolean | 'history') => void) | null) => {
    if (fn) injectorsRef.current.set(key, fn);
    else injectorsRef.current.delete(key);
  }, []);

  const fileRef = useRef<SqlFileActionsHandle>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  /**
   * 重渲染触发器。
   *
   * 🔴 为什么需要它：`GridDataSource` 的脏单元格 Map 是【可变对象】，
   *    React 无从感知 —— 编辑完不 bump 一次，网格上的脏标记不会出现。
   *    这是 intentionally-unread state：只写不读，唯一作用就是触发重渲染。
   */
  const [, touch] = useState(0);
  const rerender = useCallback(() => touch((v) => v + 1), []);

  // ---- 连接编辑器（§6.1）----
  /**
   * 编辑器打开态：`'closed'` 关闭 / `'new'` 新建 / 对象 = 预填已有连接。
   *
   * 🔴 用判别联合而不是「config + duplicateOf 两个 state」：副本标记必须与预填的
   *    配置**同生同灭**。分成两个 state 时，任何一条早退路径忘了清标记，下一次
   *    「编辑连接」就会静默变成「保存副本」—— 用户看到的是"原连接丢了"。
   *    `duplicateOf` 非空 = P1-8 创建副本（保存走新建 + 密文由主进程从源连接复制）。
   */
  type EditorState =
    | 'closed'
    | 'new'
    | { seedUrl: string; duplicateOf: null }
    | { config: ConnectionConfig; duplicateOf: string | null };
  const [editorState, setEditorState] = useState<EditorState>('closed');

  const { prompt: promptCredentials, dialog: credentialDialog } = useCredentialPrompt(connections);
  /** 剪贴板不可用时给用户一个可全选复制的退路 */
  const [manualCopy, setManualCopy] = useState<string | null>(null);

  // ---- 树右键菜单（Navicat 式各级别操作） ----
  const [ctxMenu, setCtxMenu] = useState<TreeContextMenuState | null>(null);

  // ---- 三栏布局宽度（可拖拽，持久化） ----
  const [layout, setLayout] = useState<LayoutState>(readLayout);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  /**
   * 0.8.0（P1-6）：窗口宽，用于面板宽度的联合约束。初始值在挂载后的 effect 里
   * 用真实 innerWidth 校准（此处给个保守默认，避免首帧用 0 把两栏压没）。
   */
  const [winW, setWinW] = useState<number>(() =>
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1280,
  );
  useEffect(() => {
    const apply = () => {
      const w = window.innerWidth;
      if (w > 0) setWinW(w);
    };
    apply();
    window.addEventListener('resize', apply);
    return () => window.removeEventListener('resize', apply);
  }, []);
  const persistLayout = useCallback(() => {
    try {
      localStorage.setItem(LAYOUT_KEY, JSON.stringify(layoutRef.current));
    } catch {
      // 写不进去只影响下次启动的默认宽度，不值得打扰用户
    }
  }, []);
  // 缩窗只改变渲染宽度，恢复窗口时保留拖拽得到的偏好宽度。
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const effectiveLayout = clampLayoutJoint(layout, winW);
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(false);
  const detailExpandAt = detailExpandWidth(effectiveLayout);
  const narrow = winW < detailExpandAt;
  useEffect(() => { if (!narrow) setNarrowDetailOpen(false); }, [narrow]);

  // ---- 导出/导入弹窗（§6.6 / D3） ----
  // 泛化为显式目标：工具栏按钮用当前表 tab，树右键可直接对任意表导出/导入。
  // B7：sql 非空时导出「查询结果（自定义 SQL）」，table 可为 null（无表元数据上下文）。
  const [exportTarget, setExportTarget] = useState<{
    connId: string;
    database: string;
    table: TableMeta | null;
    sql?: string | null;
    columns?: { name: string; dataType: string }[] | null;
    /**
     * P0-1：导出时点已经落定的网格快照（目前只有「查询结果导出」从编辑器面板
     * 直接带过来）。表导出不在这里存 —— 那些入口拿不到网格，快照在渲染弹窗时
     * 从注册表按标签现取（见 exportSnapshotFor），避免在 5 个入口各写一遍。
     */
    snapshot?: GridSnapshotSource | null;
    locallyFiltered?: boolean;
    snapshotQueryId?: string | null;
    limited?: boolean;
  } | null>(null);
  /**
   * P0-1：网格快照注册表（tabId → 读快照）。
   *
   * 网格只在**用户点导出那一刻**才被要求物化快照 —— 逐次上报会在拖选时
   * 每帧解码整张表。注册表用 ref：它不参与渲染，只被导出入口读一次。
   */
  const exportSnapshotGetters = useRef(new Map<string, () => GridSnapshotSource>());
  const registerExportSnapshot = useCallback((tabId: string, get: (() => GridSnapshotSource) | null) => {
    if (get) exportSnapshotGetters.current.set(tabId, get);
    else exportSnapshotGetters.current.delete(tabId);
  }, []);
  /**
   * P0-1：这次导出对应的网格快照。
   *
   * 三种来源，优先级从高到低：
   *  ① exportTarget.snapshot —— 查询结果导出，面板在点击那一刻就取了；
   *  ② 与导出目标同身份的**表标签**（连接 + 库 + 表名三者都对）→ 现取；
   *  ③ 都没有 → null（树右键导出一张没打开的表），弹窗据此禁用快照选项。
   * 🔴 这里绝不用「当前激活标签」兜底：导出的可能是树里右键的另一张表，
   *    拿激活标签的行会导错数据 —— 那是最坏的失败形态（看起来成功）。
   */
  const exportTableTab = useMemo(() => {
    if (!exportTarget?.table) return null;
    return ws.tabs.find(
      (t): t is TableTabState =>
        t.kind === 'table' &&
        t.connId === exportTarget.connId &&
        t.database === exportTarget.database &&
        !!exportTarget.table &&
        t.tableName === exportTarget.table.name &&
        t.table.postgres?.schema === exportTarget.table.postgres?.schema,
    ) ?? null;
  }, [exportTarget, ws.tabs]);
  const exportSnapshot = useMemo<GridSnapshotSource | null>(() => {
    if (exportTarget?.snapshot) return exportTarget.snapshot;
    if (!exportTableTab || (exportTableTab.table.postgres && exportTableTab.loading)) return null;
    return exportSnapshotGetters.current.get(exportTableTab.id)?.() ?? null;
  }, [exportTarget, exportTableTab]);
  const [importTarget, setImportTarget] = useState<{
    connId: string;
    database: string;
    table: TableMeta;
    /** 0.10.0 P2-09：拖入文件时预选；普通入口为空 */
    filePath?: string;
  } | null>(null);
  /** 拖拽文件进入窗口时的覆盖层 */
  const [dragActive, setDragActive] = useState(false);
  /** 运行 SQL 脚本（库/表级别）：connId + 目标库上下文 */
  const [scriptTarget, setScriptTarget] = useState<{ connId: string; database: string } | null>(null);
  /**
   * V7：连接级入口的「目标库选择」前置。
   * 连接可能挂多个库（库/表级入口天然带库上下文，连接级没有）——
   * 先让用户挑库，再进入既有脚本流程，避免脚本跑到错误的库上。
   */
  const [scriptDbPick, setScriptDbPick] = useState<{
    connId: string;
    connName: string;
    databases: string[];
  } | null>(null);

  // ---- 表设计器（§6.5） ----
  const [designer, setDesignerState] = useState<{
    mode: 'new' | 'edit';
    database: string;
    table: TableMeta | null;
    connId: string;
  } | null>(null);

  // ---- 危险操作确认（P0-3，§8.5） ----
  const [dangerRequest, setDangerRequest] = useState<DangerConfirmRequest | null>(null);
  const dangerResolveRef = useRef<((v: boolean) => void) | null>(null);

  // ---- 右侧详情面板（§6.7） ----
  const [detailCollapsed, setDetailCollapsed] = useState(false);
  const [detailFloating, setDetailFloating] = useState(false);
  const toggleDetail = useCallback(() => {
    setMaximized(false);
    if (narrow) setNarrowDetailOpen((v) => !v);
    else setDetailCollapsed((v) => !v);
  }, [narrow]);
  const hideDetail = narrow ? !narrowDetailOpen : detailCollapsed;
  const floatDetail = narrow || detailFloating;
  const [cell, setCell] = useState<CellSelection | null>(null);
  /**
   * 缺陷 5：单元格完整值弹窗（原详情面板第三块搬过来的能力）。
   * null = 关闭。table/database 一并存下来 —— 弹窗要按列类型判定二进制、
   * 拼保存文件名，而这些在关闭前都不该随「用户又点了别的表」而变化。
   *
   * T31/T32 新增两个字段：
   *  - pending：脏格的待提交值（openInspectCell 时刻的快照；无脏格 = undefined）
   *  - editable：表可写时才给「编辑」入口（SQL 结果网格不传）
   */
  const [cellModal, setCellModal] = useState<
    (CellSelection & {
      /** 弹窗来自哪个 tab（onCommitDraft 要按它写脏格） */
      tabId: string;
      source: GridDataSource | null;
      table: TableMeta | null;
      database: string | null;
      pending?: { value: string | null; provided: boolean };
      editable?: boolean;
    }) | null
  >(null);

  // ---- 筛选器（§6.3.3） ----
  /**
   * 🔴 弹窗编辑的是 **草稿**（`filterDraft`），不是已应用的筛选。
   *
   * 旧写法把 FilterBuilder 的 onChange 直接接 `setFilterModel`，而「已应用」的
   * 真值是 `tab.filter`（loadTable 会写回）。后果有两处，都不是理论问题：
   *   ① 加了条件再点「取消」→ 草稿留在了全局态里 → 工具栏「筛选 (2)」、
   *      状态栏「筛选：2 条」照显示，而数据根本没筛；下次点「应用」还会把
   *      用户以为已丢弃的条件用上。**「取消」变成了空按钮。**
   *   ② 全局镜像**切表不同步** → 从 A 表切到 B 表，徽标仍显示 A 表的条件数。
   * 现在：徽标/导出/状态栏一律从 `openTab.filter` 派生（唯一真值），
   *       草稿只在弹窗生命周期内存在，取消即丢弃。
   */
  const [filterDraft, setFilterDraft] = useState<FilterModel | null>(null);
  const [filterOrigin, setFilterOrigin] = useState<{ tabId: string; conditionId?: string } | null>(null);
  const filterTabId = filterOrigin?.tabId ?? null;
  const beginFilterDraft = useCallback((tabId: string, draft: FilterModel, conditionId?: string) => {
    setFilterOrigin({ tabId, conditionId });
    setFilterDraft(draft);
  }, []);

  /** 取消、遮罩、Esc 或切换表标签都丢弃当前草稿。 */
  const closeFilter = useCallback(() => {
    setFilterOrigin(null);
    setFilterDraft(null);
  }, []);
  useEffect(() => {
    if (filterTabId && filterTabId !== openTab?.id) closeFilter();
  }, [filterTabId, openTab?.id, closeFilter]);

  /** 编辑器用的连接上下文：当前打开的 tab 所属连接，否则第一个连接 */
  const sqlConnId = (documentTab ? null : activeTab?.connId) ?? connections.find(supportsSql)?.id ?? null;
  const unboundSqlConnId = connections.find((connection) => connection.type === 'mysql')?.id ?? null;
  const sqlDatabases = useMemo(() => (sqlConnId ? (schemas[sqlConnId] ?? []) : []), [schemas, sqlConnId]);
  const readOnlyConn = useMemo(
    () => connections.find((c) => c.id === sqlConnId)?.readOnly ?? false,
    [connections, sqlConnId],
  );

  const readOnlyConns = useMemo(
    () => Object.fromEntries(connections.map((c) => [c.id, c.readOnly === true])),
    [connections],
  );

  /**
   * P1-14：最近打开过的表（`connId:db:table` → epoch ms）。
   *
   * 命令面板的排序早就支持 lastUsedAt 半衰期加权，但条目从不带这个字段 ——
   * 能力建了却空转。这里持有镜像；真正的写入在 openTableTabInner 成功路径。
   */
  const [recentTables, setRecentTables] = useState<Record<string, number>>(() => loadRecentTables());

  /** 打开面板时拉一次片段（demo 后端返回空数组，UI 照常工作） */
  useEffect(() => {
    if (!paletteOpen) return;
    let alive = true;
    void (async () => {
      try {
        const snips = await backend.snippetList();
        if (alive) setSnippets(snips);
      } catch {
        // 片段库读不到不该挡住面板 —— 留空即可
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paletteOpen]);

  /**
   * 全局危险确认入口。
   *
   * 🔴 P0-4（审计）：**目标连接必须显式传入**，不再从 `activeTab` 猜。
   *
   * 原来的判定是 `activeTab?.connId ?? connections[0]?.id` —— 用的是「当前激活标签」，
   * 与「这次要操作哪个连接」毫无关系。现状没爆只因为 6 个调用点都显式传了
   * `requireText`；任何一个新调用点漏传，就会「对生产库不要求输表名」。
   * 改成必填形参后，漏传是**编译错误**而不是运行时事故。
   *
   * 两条升第三层（手动输入表名/库名）的路径：
   *  1. req.requireText 已有值（DROP DATABASE / 设计器删列 / 无 WHERE 的 DELETE）
   *  2. 明确提供了目标表名且**本次目标连接**是生产环境（红色标签，colorTag === 'red'）
   */
  const confirmDanger = useCallback(
    (targetConnId: string | null, req: DangerConfirmRequest): Promise<boolean> => {
      const finalReq = resolveDangerRequest(targetConnId, connections, req);
      return new Promise((resolve) => {
        dangerResolveRef.current = resolve;
        setDangerRequest(finalReq);
      });
    },
    [connections],
  );

  const onDangerResolve = useCallback((confirmed: boolean) => {
    dangerResolveRef.current?.(confirmed);
    dangerResolveRef.current = null;
    setDangerRequest(null);
  }, []);

  // ---------- 首屏之后的空闲时间：预热编辑器 chunk（E3） ----------
  useEffect(() => {
    warmupEditorChunk();
  }, []);

  // ---------- 启动：拉连接列表 ----------
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await backend.connList();
        if (!alive) return;
        setConnections(r.connections);
        setConnStates(r.states);
        setSchemas(r.schemas);
        setCaptureTimes(r.capturedAt ?? {});
        await Promise.allSettled(r.connections.filter((c) => c.type === 'postgresql').map((c) => refreshPgCatalog(c.id)));
        // 0.8.0（P1-8）：配置文件损坏/版本不符 → 如实告知（含备份路径），不静默清空
        if (r.loadProblem) setLoadProblem(r.loadProblem);
      } catch (e) {
        if (alive) setBootError(String(e instanceof Error ? e.message : e));
      } finally {
        if (alive) setBooting(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  /**
   * 🔴 订阅主进程的连接状态推送（2026-09-29 缺陷 1 的接线补全）。
   *
   * 此前 App 只在启动时 `connList()` 读一次 connStates，之后**再也不更新** ——
   * 只有 ConnStateBanner 自己订阅了推送。后果是：连接空闲 10 分钟被主进程
   * 自动断开（idle → closed）后，App 的 connStates 仍停在 `connected`：
   *   · 状态栏显示「已连接」（假象）；
   *   · `ensureConnection` 读到 `connected` 直接返回 'ready' → 跳过重连 →
   *     loadTable 照样撞上「连接当前状态 closed」→ 表格空白且无法编辑。
   *
   * 这条订阅是缺陷 1 修复能生效的前提：状态必须先在渲染层同步，
   * ensureConnection 才能识别出「该重连了」。
   *
   * 幂等：推送只带 {id, state, lastError}，按 id 覆盖即可；重复推送同一状态
   * 也只是写回同值（React 会跳过无变化渲染）。demo 后端的 onConnState 是空订阅，
   * 浏览器 dev 下这段天然不触发，不需要额外分支。
   */
  useEffect(() => {
    const unsub = backend.onConnState((ev) => {
      if (!ev || typeof ev.id !== 'string') return;
      const state = typeof ev.state === 'string' ? ev.state : '';
      if (!state) return;
      const lastError = typeof ev.lastError === 'string' ? ev.lastError : null;
      setConnStates((prev) => ({ ...prev, [ev.id]: { state, lastError, mongoRole: ev.mongoRole, redisCatalog: ev.redisCatalog } }));
    });
    return unsub;
  }, []);

  /**
   * v0.6.0：订阅 schema 后台刷新结果。
   *
   * 有了它，「刷新失效」的第三处根因（磁盘快照喂完就return、再不回源）才真正闭环：
   * 快照先让树秒出，后台回源拿到新结构后从这条推送回来，schemas 随之更新。
   *
   * ⚠️ 与 connStates 同一条纪律：推送是**唯一**让 schemas 跟上真库的路，
   * 不能只在启动读一次 —— 否则后台刷新的结果没人接，等于没做。
   */
  useEffect(() => {
    const unsub = backend.onSchema((ev) => {
      if (!ev || typeof ev.id !== 'string' || !Number.isFinite(ev.capturedAt)) return;
      if (ev.databases) updateSchema(ev.id, { databases: ev.databases, capturedAt: ev.capturedAt });
      else setCaptureTimes(prev => ({ ...prev, [ev.id]: ev.capturedAt }));
    });
    return unsub;
  }, [updateSchema]);

  // ---------- 树 ----------
  const treeRoots: TreeNode[] = useMemo(() => {
    if (connections.length === 0) return [];
    // 0.7.3：extraGroups 让"空分组"也能出现在树里（分组是派生的，没连接就不存在）
    return buildTree({ connections, schemas, pgCatalogs, redisDatabases, mongoCatalogs, extraGroups: emptyGroups });
  }, [connections, schemas, pgCatalogs, redisDatabases, mongoCatalogs, emptyGroups]);

  // Q2：字段名 → 含该字段的表。搜索框输入字段名时反查表（内存 Map，schema 变化才重建）
  const columnIndex = useMemo(() => buildColumnIndex(schemas), [schemas]);

  /**
   * 树预览按节点定位，用户回到网格操作时不改树的高亮和展开状态。
   *
   * 此前 DetailPanel 只吃 `openTab?.table`（激活的表标签），意味着「在树里单击一张表」
   * 不会更新右侧详情，必须双击把表打开成标签才行。用户反馈的正是这一点。
   *
   * 单击选中（onSelectNode → setActiveKey）本就携带了 object 节点的 TableMeta，
   * 这里按 activeKey 在 treeRoots 里定位到节点，把 {table, database, connId} 交给详情面板。
   * 找对象节点用递归（树最深 4 层，且只在 activeKey/schemas 变化时重算，不在热路径）。
   */
  const detailContext = useMemo<{ table: TableMeta; database: string; connId: string | null } | null>(() => {
    if (!activeKey || treeRoots.length === 0) return null;
    let found: { table: TableMeta; database: string; connId: string | null } | null = null;
    const walk = (nodes: TreeNode[]): boolean => {
      for (const n of nodes) {
        if (n.key === activeKey && n.kind === 'object' && n.table && n.database) {
          // obj:<connId>:<db>:<table> → 连接 id 取第 2 段（与 onOpenObject 同口径）
          found = { table: n.table, database: n.database, connId: parseTreeKeyContext(n.key)?.connId ?? null };
          return true;
        }
        if (n.children && walk(n.children)) return true;
      }
      return false;
    };
    walk(treeRoots);
    return found;
  }, [activeKey, treeRoots]);

  // D1：首帧不再用 defaultExpanded，改为【恢复持久化的展开记忆】
  //（记忆缺失/版本不符时 restoreExpansion 自己会退回 defaultExpanded）。
  // 没有这条持久化，用户每次启动都要重新展开到上次的库 —— 树上千节点时是灾难。
  const [expandedInitialized, setExpandedInitialized] = useState(false);
  useEffect(() => {
    if (expandedInitialized || treeRoots.length === 0) return;
    setExpanded(restoreExpansion(loadTreeMemory(), treeRoots, connections.map((c) => c.id)));
    setExpandedInitialized(true);
  }, [treeRoots, expandedInitialized, connections]);

  // 展开变化 → 落盘。只存 db:/kind: 层的 key（分组/连接层由 restoreExpansion
  // 永远展开），所以这个写入很小且不随连接数膨胀。
  useEffect(() => {
    if (!expandedInitialized) return;
    const connIds = connections.map((c) => c.id);
    persistTreeMemory(saveExpansion(loadTreeMemory() ?? emptyMemory(), expanded, connIds));
  }, [expanded, expandedInitialized, connections]);

  // ---------- 打开表（多 tab 版） ----------

  /**
   * V22：单表一次拉取的行上限。
   *
   * 原来是 loadTable 里的字面量 3000，这里提成常量 —— 「加载更多」要把它按页
   * 递增，网格的 rowLimit 也必须是同一个数（两处不一致会让底部提示条把
   * 「是否还有更多」算错，出现"点了加载更多却拉回原来那点行"）。
   */
  const TABLE_PAGE_LIMIT = 3000;

  /**
   * V22：每个 tab 当前的行上限（首屏 = TABLE_PAGE_LIMIT，加载更多后按页递增）。
   *
   * 🔴 为什么用 state 而不是 ref：rowLimit 要作为 prop 进网格参与渲染。
   *    但 loadTable 内部读的是它的 ref 镜像 —— 见下方「本次 limit 显式传」的说明。
   */
  const [rowLimits, setRowLimits] = useState<Record<string, number>>({});
  const rowLimitsRef = useRef(rowLimits);
  rowLimitsRef.current = rowLimits;

  /**
   * @param opts.keepSort 是否保留当前排序状态。
   *
   * 🔴 这条参数修掉了一个真实 bug：换表时清排序，但排序触发的重拉必须保留，
   *    否则表头箭头消失、三态循环走不完（详见 git 历史）。
   *
   * 多 tab 语义：loadTable 作用于【目标 tab】（tabId 必传）——
   * 即使该 tab 非激活也能后台刷新（数据写到它自己的 pane 上）。
   *
   * 🔴 ctx（connId/database/tableName/table）必须由调用方显式传入，不能在
   *    函数里 `ws.getTable(tabId)` 取：`setTabs` 是异步调度，【首次打开】时
   *    tabsRef 里还没有这个 tab，getTable 返回 null → 本函数静默 return →
   *    首开表 pane 永远空白、第二次双击才好（真机抓到的时序 bug）。
   *    调用方手上都有这些上下文，传进来零成本。
   *    keepSort 时的 sorts 同理：排序重拉拿不到新 tab，必须把 next sorts 传下来。
   */
  /**
   * T01 / R01：重载前未提交改动守卫 —— 弹三选一并 await 用户决定。
   *
   * 放在 loadTable 之前：守卫要长在 loadTable 内部（唯一数据拉取通道），
   * 这样排序/筛选/刷新/加载更多/外键跳转以及**将来新增**的入口都自动被覆盖，
   * 不必逐个改调用点（逐个守卫是漏一处的经典来源）。
   *
   * 🔴 0.8.0（P1-4 / #79）：**并发收口**。原注释假定「同一时刻最多一个守卫」，
   *    但「清空表成功后遍历所有同表标签页重载」会并发进入这里（见 onTableDestructive）。
   *    旧实现第二个请求直接覆盖 `dirtyGuardResolveRef` → 第一个 promise 永不落定，
   *    那个标签页的重载**静默消失**（不重载、不报错、连 loading 都不亮）。
   *    现在用 SingleModalGate：已被占用时**不排队**，后来者立即以 'cancel' 落定
   *    —— 不重载、不丢用户已输入的脏值、且不会有 promise 泄漏。
   */
  const dirtyGuardGateRef = useRef(new SingleModalGate<DirtyGuardDecision>());

  const requestDirtyDecision = useCallback(
    (tabId: string, count: number) =>
      new Promise<DirtyGuardDecision>((resolve) => {
        const acquired = dirtyGuardGateRef.current.tryAcquire(resolve);
        if (!acquired) {
          /**
           * 已有守卫占着弹窗（另一个标签页正在问）。这里**必须立即落定**，
           * 否则本次 loadTable 会永久挂起。用 'cancel' = 本次不重载：
           * 用户的改动原样保留，等前一个守卫处理完再操作即可（安全侧）。
           */
          resolve('cancel');
          return;
        }
        setDirtyGuard({ tabId, title: ws.getTable(tabId)?.title ?? tabId, count });
      }),
    [ws],
  );

  const onDirtyGuardResolve = useCallback((d: DirtyGuardDecision) => {
    // 0.8.0（#79）：从 gate 交还并清空占用（幂等；无占用时为 null）
    const resolve = dirtyGuardGateRef.current.release();
    setDirtyGuard(null);
    resolve?.(d);
  }, []);

  /** onRequestSave 的 ref 桥：它定义在 loadTable 之后，直接引用会踩 TDZ */
  const onRequestSaveRef = useRef<((tabId: string, source: GridDataSource, afterSave?: SaveContinuation) => boolean) | null>(null);

  /**
   * 0.8.0（#68）：SQL 执行前置流程的取消闸门。
   *
   * 点「执行」到查询真正落到主进程之间有一段前置流程（ensureConnection 可能建
   * SSH 隧道 ~1.5s → 动态 import 危险分级器 → 危险确认）。这期间取消按钮可点，
   * 但主进程还没有这个 queryId 的句柄，`cancelQuery` 只会返回 false —— 旧行为是
   * 如实提示「取消未生效」（#39），可查询照跑。现在在渲染层拦：前置流程中被取消
   * 就在发给主进程**之前**返回 cancelled。零新 IPC、不动主进程与通道契约。
   * 详见 `editor/queryCancelGate.ts`。
   */
  const queryCancelGateRef = useRef(new QueryCancelGate());
  const ensurePgDatabaseRef = useRef<(connId: string, database: string) => Promise<boolean>>(async () => false);

  const loadTable = useCallback(
    async (
      tabId: string,
      ctx: { connId: string; database: string; tableName: string; table: TableMeta },
      opts: ReloadOptions = {},
    ) => {
      /**
       * 🔴 查询前必须确保会话可用（2026-09-29 真机缺陷：表格空白、"无法编辑"）。
       *
       * 完整现象链条：连接空闲 10 分钟被 core-connection 的 idle 定时器自动断开
       * → runtime 进入 `closed` → 此时**表结构照常显示**（schemaGetTable 走内存/
       * 磁盘快照，不需要活会话），但 queryOpenTable 在 runQuery 的 beginQueryTracked
       * 处被拒（`连接当前状态 closed，无法执行查询`）→ 网格只剩列头、一行数据都没有
       * → 用户报的「表格查询结果无法直接编辑、编辑按钮点不动」，实质是「压根没有
       * 格子可以编辑」。编辑链路本身没坏（isEditable / beginEdit 均正常）。
       *
       * 为什么修在 loadTable 而不是各个入口：它是**唯一**的数据拉取通道 ——
       * 首开表 / 会话恢复 / 排序 / 筛选 / 右键快速筛选 / 刷新 / 加载更多 /
       * 外键跳转全部经它。此前只有 openTableTab 做了 ensureConnection，
       * 漏掉的恰好是「用户已经在看表、连接却悄悄断了」的高频路径。
       *
       * 经 ref 桥接而不是直接写进依赖：ensureConnection 定义在本函数之后
       * （useCallback 的依赖数组在声明处即求值 → 直接引用会 TDZ 抛错），
       * 而它内部只读 ref 与 setState，是稳定引用，桥接不会造成语义漂移。
       */
      /**
       * 🔴 T01 / R01：重载前未提交改动守卫。
       *
       * 重载会重建 GridDataSource（`useGridDataSource` 按 payload 缓存），
       * 而脏单元格 Map 以「行下标:列下标」为键 —— 换 payload 就等于把用户的
       * 未提交输入连根抹掉，且此前**没有任何提示**（真机复现：输入后点列头排序，
       * 脏格 1→0、输入消失）。
       *
       * 放在 ensureConnection 之前：没必要为了一个会被用户取消的重载先去连库。
       * 三条出口 —— 先保存（走既有预演链路，确认成功后由 onConfirmSave 重拉）/
       * 明确放弃（清脏标记后照常重载）/ 取消（本次不重载，调用方回滚乐观写入）。
       */
      if (!canReloadView(ws.getTable(tabId)?.loadError ?? null, opts)) return null;
      if (ws.activeId === tabId) capturePosition(tabId);
      const guardSource = sourcesRef.current.get(tabId)?.source;
      if (guardSource && guardSource.dirtyCount > 0) {
        const decision = await requestDirtyDecision(tabId, guardSource.dirtyCount);
        if (decision === 'cancel' || !ws.getTable(tabId) || sourcesRef.current.get(tabId)?.source !== guardSource) return null;
        if (decision === 'save') {
          // 历史导航和外键跳转都要等待用户确认、保存与应用原条件后的重查结果。
          return new Promise<number | null>((resolve) => {
            try {
              if (!onRequestSaveRef.current?.(tabId, guardSource, { options: opts, resolve })) resolve(null);
            } catch (error) {
              setToast(`无法预演改动：${error instanceof Error ? error.message : String(error)}`);
              resolve(null);
            }
          });
        }
        // discard：清掉脏标记（含状态栏/标签角标），再按调用方意图继续重载
        guardSource.clearAll();
        // T38：草稿已被用户明确放弃 → 撤销栈跟着失效（否则 ⌘Z 会「复活」被丢弃的改动）
        editHistoryRef.current.get(tabId)?.clear();
        ws.patchTable(tabId, { dirtyCount: 0 });
        rerender();
      }

      const gate = ws.loadGate;
      const seq = gate.begin(tabId);
      const isCurrent = () => gate.isCurrent(tabId, seq) && ws.getTable(tabId) !== null;
      let queriedTable: TableMeta | undefined;
      try {
        const pg = ctx.table.postgres?.schema ?? ws.getTable(tabId)?.pg?.schema ?? null;
        const ensure = pg ? await ensurePgDatabaseRef.current(ctx.connId, ctx.database) ? 'ready' : 'failed'
          : await ensureConnectionRef.current?.(ctx.connId);
        if (!isCurrent()) return null;
        if (ensure === 'failed') {
          ws.patchTable(tabId, tableLoadFailure(opts, '连接不可用，无法加载数据（原因见连接提示）'));
          return null;
        }
        ws.patchTable(tabId, tableReloadStarted(ws.getTable(tabId)?.loadError ?? null));
        /**
         * 🔴 参数顺序是 `[...whereParams, ...limitParams]` —— 反了报的错
         *    完全指向别处（`syntax error near ''30''`，把值喂给了 LIMIT）。
         *    这个顺序由 core-driver-mysql 的 buildOpenTableSql 保证，
         *    这里只负责把筛选参数交给它，不自己拼 SQL。
         */
        const current = ws.getTable(tabId);
        const basis = pg ? ctx.table : current?.table ?? ctx.table;
        const input = !pg && (current?.staleSchema || !basis.columns.length)
          ? (await backend.schemaGetTable(ctx.connId, ctx.database, ctx.tableName, { scope: 'table' })).table
          : basis;
        if (!isCurrent()) return null;
        // 尚无列的会话恢复标签也要让随后抵达的目录能辨别本次查询所用的结构。
        if (!pg && !basis.columns.length) ws.patchTable(tabId, { pendingSchema: input });
        const metadata = projectTabTable(input, current);
        const sortsForQuery = opts.keepSort ? (opts.sorts ?? []) : [];
        const f = opts.filter === undefined ? null : opts.filter;
        const blocked = hiddenViewError(metadata.catalogTable, f, sortsForQuery);
        if (blocked) {
          // 不改变原载荷和已生效条件。恢复会话时若尚无载荷，仍可查看完整结构。
          ws.patchTable(tabId, { ...(!current?.payload && metadata), loading: false, loadError: blocked });
          return null;
        }
        const built = !pg && f ? toOpenTableFilter(f) : null;
        const limit = opts.limit ?? rowLimitsRef.current[tabId] ?? TABLE_PAGE_LIMIT;
        const orderBy = sortsForQuery;
        queriedTable = metadata.table;
        const pgOut = pg ? await backend.pgOpenTable({
          connId: ctx.connId, target: { database: ctx.database, schema: pg, table: ctx.tableName },
          limit, orderBy, filter: f,
        }) : null;
        const out = pgOut ?? await backend.queryOpenTable({
          connId: ctx.connId,
          database: ctx.database,
          table: ctx.tableName,
          /**
           * V22：显式 limit 优先（「加载更多」传新页），否则用该 tab 已翻到的
           * 上限 —— 这样刷新/重排序也保持在用户翻过的量级上，不会莫名其妙缩回一页。
           */
          limit,
          orderBy,
          where: built?.where ?? null,
          whereParams: built?.params ?? [],
        });
        queriedTable = undefined;
        // 🔴 #46：过期响应直接丢弃 —— 不 patchTable（否则旧条件结果会覆盖新条件、
        //    还会替最新那次把 loading 关掉），不写视图记忆，静默返回。
        //    收尾（loading:false / loadError）由最新序号的那次拉取负责。
        if (!isCurrent()) return null;
        if (out.cancelled) {
          ws.patchTable(tabId, { loading: false });
          return null;
        }
        const table = pgOut?.table ?? metadata.table;
        const relation = pg ? pgWorkspaceRelation(pgCatalogRef.current[ctx.connId]?.database, pg, ctx.tableName) : null;
        // 等待网络期间用户可能再次编辑。尚未确认的改动优先于这次响应。
        if (sourcesRef.current.get(tabId)?.source.dirtyCount) {
          ws.patchTable(tabId, { loading: false });
          setToast('加载期间有新改动，已保留当前数据');
          return null;
        }
        if (!gridColumnsMatchTable(table, out.payload)) {
          ws.patchTable(tabId, { ...tableLoadFailure(opts, '字段已变化，请刷新表结构后重试'), staleSchema: true });
          return null;
        }
        if (opts.limit) setRowLimits(prev => ({ ...prev, [tabId]: opts.limit! }));
        ws.patchTable(tabId, {
          staleSchema: false,
          pendingSchema: undefined,
          hasMore: out.hasMore,
          stableOrder: pgOut?.stableOrder,
          snapshotQueryId: pgOut?.snapshotQueryId,
          pgNodeKey: relation ? pgTreeKey(ctx.connId, 'object', ctx.database, relation.schema, relation.kind, relation.name, '', '') : undefined,
          table,
          catalogTable: metadata.catalogTable,
          payload: out.payload,
          released: false,
          queryMs: out.elapsedMs,
          truncated: out.truncated,
          sorts: sortsForQuery,
          filter: f,
          loading: false,
          // T47：成功即清错 —— 否则「重试成功」后仍挂着上一次的红块
          loadError: null,
        });
        /**
         * T43：把这次真正生效的排序/筛选记成这张表的视图记忆。
         * 只记「怎么看」，不记数据；空视图（无排序无筛选）会顺手清掉旧记忆。
         * 落盘前剔掉「连列都没选」的占位条件 —— 那是编辑器空行，
         * 存进去下次打开就变成条件条上一条永远「未填完」的假条件。
         */
        saveTableView(ctx.connId, ctx.database, ctx.tableName, {
          sorts: sortsForQuery,
          filter: stripPlaceholderConditions(f),
        }, pg ?? undefined);
        setToastState(current => toastAfterSuccessfulLoad(current, tabId, seq));
        // 外键跳转使用这次响应自己的行数，无需等新网格挂载。
        return out.rowCount;
      } catch (e) {
        if (!isCurrent()) return null;
        const msg = e instanceof Error ? e.message : String(e);
        if (!opts.filterChange || activeTableIdRef.current === tabId) {
          setToastState(tableLoadErrorToast(tabId, seq, msg, opts.filterChange));
        }
        const current = ws.getTable(tabId);
        ws.patchTable(tabId, tableLoadFailure(opts, msg,
          current && !current.staleSchema && current.table === queriedTable ? queriedTable : undefined));
        return null;
      } finally {
        if (!ws.getTable(tabId)) gate.clear(tabId);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws],
  );

  /**
   * loadTable / ensureConnection / connections 的 ref 桥（缺陷 1 修复所需）。
   *
   * 三者的定义顺序是 loadTable → ensureConnection → onConnectNode，而 loadTable
   * 需要调 ensureConnection —— 直接引用会在 useCallback 依赖求值时踩 TDZ。
   * ref 桥让 loadTable 在**调用时**才取最新实现，声明顺序无关紧要。
   */
  const loadTableRef = useRef<typeof loadTable | null>(null);
  loadTableRef.current = loadTable;
  const navigation = useDataNavigation(visits, ws, gridRef,
    (table, visit) => loadTable(table.id, table, { keepSort: true, sorts: visit.sorts, filter: visit.filter }),
    () => setBrowseMode(false),
  );
  const connectionsRef = useRef(connections);
  connectionsRef.current = connections;
  /** ensureConnection 的 ref 桥（赋值在 ensureConnection 定义之后，见下方） */
  const ensureConnectionRef = useRef<((connId: string) => Promise<'ready' | 'failed'>) | null>(null);

  /**
   * V22：底部提示条的「加载更多」—— 把该 tab 的行上限加一页后重拉。
   *
   * 返回 Promise：DataGrid 在 Promise 落定前把按钮置 disabled 并显示「加载中…」，
   * 这道闸门是防重复点击的关键（重拉期间连点会并发好几次 LIMIT 6000 的查询）。
   *
   * 🔴 本次的 limit 必须显式传：setRowLimits 是异步调度，紧接着的 loadTable
   *    从 rowLimitsRef 读到的还是上一页的值。
   */
  const loadMoreRows = useCallback(
    async (tabId: string) => {
      const t = ws.getTable(tabId);
      if (!t) return;
      const next = (rowLimits[tabId] ?? TABLE_PAGE_LIMIT) + TABLE_PAGE_LIMIT;
      // keepSort + 沿用当前筛选：加载更多是同一批数据的延伸，换条件就不再是"更多"
      await loadTable(
        tabId,
        { connId: t.connId, database: t.database, tableName: t.tableName, table: t.table },
        { keepSort: true, sorts: t.sorts, filter: t.filter, limit: next },
      );
    },
    [ws, rowLimits, loadTable],
  );

  /**
   * T46/T47：「刷新数据」的宿主实现 —— 重跑当前条件（排序 + 筛选）重新拉这一页。
   *
   * 🔴 与「刷新结构」（`onRefreshSchemas`）**是两件事**，命名必须分开：
   *    前者只重查数据、保留 tab 与草稿判定（脏格照旧走 T01 守卫），
   *    后者重建整棵树的表结构快照。报告 §8.2 明确要求拆开叫法。
   */
  const reloadTableData = useCallback(
    async (tabId: string, clearView = false) => {
      const t = ws.getTable(tabId);
      if (!t) return;
      await loadTable(
        tabId,
        { connId: t.connId, database: t.database, tableName: t.tableName, table: t.table },
        clearView ? { clearHiddenView: true } : reloadViewOptions(t),
      );
    },
    [ws, loadTable],
  );

  // ---- V19 分组着色：状态归宿主（网格不自持，避免两处真相） ----  /** tabId → 分组着色列名；缺省 = 关闭（默认关闭） */
  const [groupStripeByTab, setGroupStripeByTab] = useState<Record<string, string>>({});

  const toggleGroupStripe = useCallback((tabId: string, col: string | null) => {
    setGroupStripeByTab((prev) => {
      if (col === null) {
        if (!(tabId in prev)) return prev; // 已经是关闭态，避免无意义的重渲染
        const rest = { ...prev };
        delete rest[tabId];
        return rest;
      }
      return { ...prev, [tabId]: col };
    });
  }, []);

  const openColumnFinder = useCallback(() => {
    if (!gridRef.current?.openColumnFinder()) setToast('请先打开数据表或查询结果');
  }, [setToast]);

  /**
   * 建立真实握手（含 SSH 隧道）。可带本次明文密码（promptEveryTime 场景）。
   *
   * 🔴 失败提示必须**带上原始错误**。隧道失败与数据库认证失败长得很像
   *    （都是"连不上"），但排查方向完全不同 —— 把原文吞掉等于让用户瞎猜。
   *
   * 成功后自动展开该连接节点（conn:<id>）—— 用户单击连接的本意就是看库，
   * 连上了还要再手动展开一次是纯摩擦（2026-09-26 真机反馈）。
   */
  const connectNode = useCallback(async (cfg: ConnectionConfig, input?: Credentials): Promise<boolean> => {
    const credentials = await promptCredentials(cfg, 'connect', input);
    if (!credentials) return false;
    try {
      const r = await withCredentialRetry(cfg, credentials, promptCredentials, (answer) => {
        const current = connectionsRef.current.find(c => c.id === cfg.id);
        if (!current || connectionTargetChanged(cfg, current)) throw new Error('连接目标已更改，请重新连接');
        setConnStates((s) => ({ ...s, [cfg.id]: { state: 'connecting', lastError: null } }));
        return backend.connConnect(cfg.id, answer.password, answer.sshPassword, answer.passphrase);
      });
      if (!r) {
        setConnStates((s) => ({ ...s, [cfg.id]: { state: 'failed', lastError: '已取消补录凭据' } }));
        return false;
      }
      setConnStates((s) => ({ ...s, [cfg.id]: { state: r.state, lastError: null, mongoRole: r.mongoRole, redisCatalog: r.redisCatalog } }));
      const notice = redisCatalogNotice(r.redisCatalog, cfg.redisDbCount);
      setToast(`已连接 ${cfg.name}：${r.serverVersion ?? ''}（${Math.round(r.elapsedMs)} ms）${notice}`);
      /**
       * 🔴 握手与读结构是两件事，不能共用一个 catch。
       *    schemaGet 失败（权限不足 / 默认库不存在 / 快照损坏）时 TCP 认证
       *    其实已经成功了，旧实现却把整条连接标成 failed 并触发重连，
       *    用户连一条能跑 SQL 的连接都用不了。这里只提示 + 保留 connected，
       *    树结构可在节点右键「刷新」重试。
       */
      try {
        if (cfg.type === 'postgresql') await refreshPgCatalog(cfg.id);
        else if (cfg.type === 'redis') recordRedisDb(cfg.id, r.redisDb ?? cfg.redisDb ?? 0);
        else if (cfg.type === 'mongodb') {
          if (r.mongoRole !== 'secondary' && r.mongoRole !== 'unknown') {
            const remembered = [...(initialTreeMemory?.byConnection[cfg.id] ?? [])];
            if (cfg.defaultDatabase) remembered.push(mongoTreeKey(cfg.id, cfg.defaultDatabase));
            await refreshMongoCatalog(cfg.id, remembered);
          }
        } else updateSchema(cfg.id, await backend.schemaGet(cfg.id));
        setExpanded((prev) => {
          const key = `conn:${cfg.id}`;
          const next = new Set(prev);
          next.add(key);
          if (cfg.type === 'postgresql' || cfg.type === 'mongodb') {
            const remembered = cfg.type === 'mongodb' ? initialTreeMemory : loadTreeMemory();
            for (const expandedKey of remembered?.byConnection[cfg.id] ?? []) next.add(expandedKey);
            if (cfg.type === 'mongodb' && cfg.defaultDatabase) next.add(mongoTreeKey(cfg.id, cfg.defaultDatabase));
          }
          return next;
        });
      } catch (schemaErr) {
        const msg = schemaErr instanceof Error ? schemaErr.message : String(schemaErr);
        setToast(`已连接 ${cfg.name}，但读取表结构失败：${msg}（可在连接节点右键「刷新」重试）`);
      }
      return true;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setConnStates((s) => ({ ...s, [cfg.id]: { state: 'failed', lastError: msg } }));
      setToast(`连接失败：${msg}`);
      return false;
    }
  }, [refreshPgCatalog, refreshMongoCatalog, promptCredentials, recordRedisDb, initialTreeMemory]);

  const onConnectNode = useCallback((cfg: ConnectionConfig, input?: Credentials) => {
    if (connStatesRef.current[cfg.id]?.state === 'connecting') return attempts.wait(cfg.id);
    return attempts.join(cfg.id, () => connectNode(cfg, input));
  }, [attempts, connectNode]);

  /**
   * 确保会话可用（Navicat 语义：看到了库表就应该能直接用）。
   *
   * 🔴 树与查询可能基于【磁盘快照】工作 —— connList 会带回快照 schema，
   * 用户能展开库、看到表、右键新建查询，但会话并未真正建立；此时执行/开表
   * 会撞上「连接未建立」。这里按需自动握手，而不是把错误甩给用户。
   * 每次询问的连接等待当前弹窗结果，取消后原地终止。
   */
  const ensureConnection = useCallback(
    async (connId: string): Promise<'ready' | 'failed'> => {
      const st = connStatesRef.current[connId]?.state;
      if (st === 'connected' || st === 'busy') return 'ready';
      const cfg = connections.find((c) => c.id === connId);
      if (!cfg) {
        setToast('连接不存在或已被删除');
        return 'failed';
      }
      return (await onConnectNode(cfg)) ? 'ready' : 'failed';
    },
    [connections, onConnectNode],
  );

  // 把 ensureConnection 灌进 ref 桥（loadTable 通过它在调用时取最新实现）
  ensureConnectionRef.current = ensureConnection;
  const ensurePgDatabase = useCallback(async (connId: string, database: string) => {
    const config = connectionsRef.current.find((item) => item.id === connId);
    if (!config || config.type !== 'postgresql') throw new Error('PostgreSQL 连接已删除或改为其他引擎');
    return switchPgDatabase(config, database,
      async () => await ensureConnection(connId) === 'ready',
      () => tabsRef.current.some((tab) => tab.kind === 'table' && tab.connId === connId &&
        Boolean(sourcesRef.current.get(tab.id)?.source.dirtyCount)),
      promptCredentials);
  }, [switchPgDatabase, ensureConnection, promptCredentials]);
  ensurePgDatabaseRef.current = ensurePgDatabase;

  const onSwitchPgDatabase = useCallback(async (connId: string, database: string) => {
    try {
      if (!await ensurePgDatabase(connId, database)) return;
      const key = pgTreeKey(connId, 'database', database);
      setExpanded((previous) => new Set(previous).add(`conn:${connId}`).add(key));
      setActiveKey(key);
      setObScopeKey(key);
      setToast(`当前数据库：${database}`);
    } catch (error) {
      setToast(`切换数据库失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }, [ensurePgDatabase, setToast]);

  const designerRequest = useRef(0);
  const canDesign = useCallback((target: NonNullable<typeof designer>) => {
    if (connectionsRef.current.find((c) => c.id === target.connId)?.type === 'postgresql') {
      setToast('PostgreSQL 结构只读');
      return false;
    }
    const tab = tabsRef.current.find(t => t.kind === 'table' && t.connId === target.connId &&
      t.database === target.database && t.tableName === target.table?.name);
    if (!tab || !sourcesRef.current.get(tab.id)?.source.dirtyCount) return true;
    setToast('请先处理该表的未提交改动，再修改表结构');
    return false;
  }, []);
  const setDesigner = useCallback((target: typeof designer) => {
    const seq = ++designerRequest.current;
    if (!target) return setDesignerState(null);
    const { connId, database, table } = target;
    if (!canDesign(target)) return;
    void (async () => {
      if (await ensureConnectionRef.current?.(connId) !== 'ready') return;
      const fresh = table ? await backend.schemaGetTable(connId, database, table.name, { scope: 'table' }) : null;
      if (seq === designerRequest.current && canDesign(target)) {
        setDesignerState({ ...target, table: fresh?.table ?? null });
      }
    })().catch(e => setToast(`无法读取当前表结构：${e instanceof Error ? e.message : String(e)}`));
  }, [canDesign]);

  /** 树/命令面板打开表：复用既有 tab 或新开（假定会话已可用） */
  const openIntent = useRef(0);
  const openTableTabInner = useCallback(
    async (
      connId: string,
      database: string,
      tableName: string,
      /**
       * T39：从查询结果「打开源表」时的**行定位**输入。
       *
       * `values` = 结果行里各列的原始字符串（列名 → 值）。这里**只认**该表的
       * 主键/唯一键列（`locateColumns()` 是唯一判定处）；交集为空时**不做定位**
       * —— 报告 §10 I18 明确要求「无可靠行定位键时不猜行身份」。
       */
      locate?: { column: string; value: string | null }[],
      previewSeq?: number,
      pg?: PgWorkspaceTarget,
    ) => {
      try {
        const relation = pg?.schema ? pgWorkspaceRelation(pgCatalogRef.current[connId]?.database, pg.schema, tableName) : null;
        if (pg && !relation) throw new Error('目录中找不到该 PostgreSQL 对象，请刷新后重试');
        const table = relation ? toPgTableMeta(relation) : (await backend.schemaGetTable(connId, database, tableName)).table;
        if (previewSeq !== undefined && previewSeq !== openIntent.current) return;
        const pgNodeKey = relation ? pgTreeKey(connId, 'object', database, relation.schema, relation.kind, relation.name, '', '') : undefined;
        const { id, needsLoad } = ws.openTable(connId, database, table, { temporary: previewSeq !== undefined, pg, pgNodeKey });

        /**
         * P1-14：记录「这张表刚被打开」。
         *
         * 🔴 先读盘再写回（不用 setState 的 updater 里写 localStorage）：
         *    React 严格模式下 updater 会被调用两次，副作用写两遍虽然幂等，
         *    但把副作用留在 updater 里是坏习惯，且以后改非幂等操作会立刻出事。
         *    这是冷路径（一次用户点击），多读一次盘无成本。
         */
        {
          const rk = pg?.schema ? pgWorkspaceTableKey(connId, database, pg.schema, tableName) : tableMemoryKey(connId, database, tableName);
          const nextRecent = recordTableUsed(loadRecentTables(), rk, Date.now());
          saveRecentTables(nextRecent);
          setRecentTables(nextRecent);
        }

        let filter: FilterModel | null = null;
        let locateNote = '';
        if (locate) {
          const keyCols = locateColumns(projectGridTable(table)).map((c) => c.name);
          const location = resolveResultLocation(keyCols, locate);
          if (location.kind === 'none') {
            locateNote = '该表没有主键/唯一键，无法定位到具体行';
          } else if (location.kind === 'missing') {
            locateNote = `结果里缺少完整定位键 ${keyCols.join(' / ')} 这些定位列，未做行定位（不猜行身份）`;
          } else if (location.kind === 'null') {
            // NULL 不能进 `=` 比较（SQL 里 NULL = NULL 恒为假）—— 如实说明，不静默丢条件
            locateNote = '定位列在结果里是 NULL，无法用等值定位该行';
          } else {
            filter = {
              groups: [
                {
                  id: 'g-locate',
                  logic: 'AND',
                  conditions: location.values.map((h, i) => ({
                    id: `c-locate-${i}`,
                    column: h.column,
                    operator: 'eq' as const,
                    exactValue: 'literal' as const,
                    value: h.value as string,
                  })),
                },
              ],
            };
            locateNote = `已按 ${location.values.map((h) => h.column).join(' + ')} 定位到该行`;
          }
        }

        // 复用已有 tab 且已加载，但这次带定位条件 → 仍要按条件重查一次
        if (needsLoad || filter) {
          /**
           * T43：首次打开时恢复这张表的**视图记忆**（排序 + 筛选）。
           * 键是 conn:db:table —— 两连接同名库表不会互相污染。
           * 恢复的筛选会在条件条（T26）里列出来，用户能看见「为什么只有几行」。
           * 本次带定位条件（filter != null）时**以定位为准**，不叠加旧筛选
           * （叠加会让「打开源表定位那一行」定位不到）。
           */
          const memory = needsLoad ? loadTableView(connId, database, tableName, pg?.schema ?? undefined) : null;
          // 旧存档可能带着占位条件（历史版本存进去的），恢复前先剔掉：
          // 否则条件条一打开就挂一条「未填完」，用户以为表被筛了。
          const useFilter = filter ?? stripPlaceholderConditions(memory?.filter ?? null);
          const useSorts = memory && memory.sorts.length > 0 ? memory.sorts : null;
          void loadTable(
            id,
            { connId, database, tableName, table },
            {
              ...(useFilter ? { filter: useFilter } : {}),
              ...(useSorts ? { keepSort: true, sorts: useSorts } : {}),
            },
          );
        }
        if (locateNote) setToast(locateNote);
        return { ok: true as const, note: locateNote };
      } catch (e) {
        setToast(`打开表失败：${e instanceof Error ? e.message : String(e)}`);
        return { ok: false as const, note: '' };
      }
    },
    [ws, loadTable, pgCatalogRef],
  );

  /** 开表入口：表列表可能来自磁盘快照 —— 先确保会话可用（自动握手）再开 */
  const openTableTab = useCallback(
    (
      connId: string,
      database: string,
      tableName: string,
      /** T39：从查询结果打开源表时带上的行定位值（列名 → 原值） */
      locate?: { column: string; value: string | null }[],
      temporary = false,
      schema?: string,
    ) => {
      const seq = ++openIntent.current;
      void (async () => {
        try {
          const connection = connectionsRef.current.find((c) => c.id === connId);
          if (connection?.type === 'postgresql') {
            if (!schema) throw new Error('PostgreSQL 对象需要明确的 schema');
            if (await ensurePgDatabase(connId, database)) {
              await openTableTabInner(connId, database, tableName, locate, temporary ? seq : undefined, pgWorkspaceTarget(connection, schema));
            }
          } else if (await ensureConnection(connId) === 'ready') {
            await openTableTabInner(connId, database, tableName, locate, temporary ? seq : undefined);
          }
        } catch (error) {
          setToast(`打开表失败：${error instanceof Error ? error.message : String(error)}`);
        }
        // failed：握手失败的真实原因已由连接路径 toast
      })();
    },
    [ensureConnection, ensurePgDatabase, openTableTabInner, setToast],
  );

  // 同步建轻量标签，保留原顺序。首次激活才握手、获取元数据、读数据。
  const queueRestoredTable = (connId: string, database: string, tableName: string, pg?: PgWorkspaceTarget) => {
    const memory = loadTableView(connId, database, tableName, pg?.schema ?? undefined);
    const { id } = ws.openTable(connId, database, {
      name: tableName, kind: 'table', comment: null, engine: null, collation: null, estimatedRows: null, columns: [],
    }, { activate: false, pg });
    ws.patchTable(id, {
      deferred: true, staleSchema: true, sorts: memory?.sorts ?? [],
      filter: stripPlaceholderConditions(memory?.filter ?? null),
    });
    return id;
  };

  useEffect(() => {
    if (!openTab?.deferred) return;
    ws.patchTable(openTab.id, { deferred: false });
    void reloadTableData(openTab.id);
  }, [openTab?.id, openTab?.deferred]);
  const restoredRef = useRef(false);
  // 阻止定时落盘和 pagehide 用尚未恢复完整的标签覆盖上一份快照。
  const [sessionReady, setSessionReady] = useState(false);
  useEffect(() => {
    if (restoredRef.current || booting) return;
    restoredRef.current = true;

    /**
     * V23 多窗口：本窗口是「带初始标签打开」的（菜单/命令面板「在新窗口打开」）。
     *
     * 🔴 有初始标签时**跳过会话恢复** —— 否则每开一个对照窗口，
     *    都会把上次工作区的所有标签再复制一遍，"对照两张表"立刻变成十几个标签。
     *    会话恢复是「重启应用」的语义，任务窗口是「现在就给我看这张表」的语义，
     *    两者不该叠在一起。也不覆盖快照：关掉活动窗口后下次启动仍恢复原工作区。
     */
    const initial = window.dbStudioInitialTab ?? null;
    if (initial) {
      ws.activate(queueRestoredTable(initial.connId, initial.database, initial.table));
      return;
    }

    /**
     * 🔴 恢复前先核一遍连接还在不在 —— 快照是**上次退出时**的，连接可能已经被删了
     *    （或换过机器 / 换过 userData）。恢复出一个指向不存在连接的标签，
     *    状态栏会显示「连接：未知」（`connStates` 里没有它），而执行按钮只判
     *    `!connId` 所以照样可点 —— 一点就 NOT_CONNECTED。**比不恢复更糟**：
     *    用户看到的是"能点但必然失败"，还看不出原因。宁可少恢复一个标签。
     *
     *    实测现场：真机 e2e 互相污染时，localStorage 里留下 `dbstudio.session.v1`，
     *    下一次冷启动恢复出 connId 已失效的 query 标签 → 状态栏「连接：未知」。
     *    过滤放在纯逻辑层 `restorePlan`（可单测），不藏在这个 effect 里。
     */
    const alive = (connId: string, tab: RestoredTab) => connections.some((c) => c.id === connId && (
      tab.kind === 'redis' || tab.kind === 'mongo'
        ? c.type === (tab.kind === 'mongo' ? 'mongodb' : 'redis') && connectionTargetIdentity(c) === tab.target
        : matchesWorkspaceTarget(c, tab.pg)));
    const snapshot = loadSessionSnapshot(alive);
    if (!snapshot) {
      setSessionReady(true);
      return;
    }
    const restoredIds = snapshot.tabs.map(t => {
      if (t.kind === 'redis') {
        recordRedisDb(t.connId, t.db);
        return ws.openRedis(t.connId, t.db, t.target, true);
      }
      if (t.kind === 'mongo') return ws.openMongo(t.connId, t.collection, t.target, true);
      if (t.kind === 'table') return queueRestoredTable(t.connId, t.database, t.tableName, t.pg);
      if (t.sqlOmitted) setToast('有查询文本超出会话恢复容量，未能恢复');
      return ws.newQuery(t.connId ?? connections.find((c) => c.type === 'mysql')?.id ?? null, t.database, t.initialSql, t.draftDirty, t.pg);
    });
    const target = restoredIds[snapshot.activeIndex] ?? restoredIds[0];
    if (target) ws.activate(target);
    setSessionReady(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booting]);

  // tabs 变化 debounce 落盘；全部关干净时清快照（避免下次恢复出陈旧标签）
  //
  // 🔴 V23：任务窗口（带初始标签打开）**不写快照** —— 它只有一两张对照表，
  //    写下去会把用户真正的工作区快照覆盖成"这一张表"。多窗口共用同一份
  //    userData，快照只有一份，所以写入权必须留给主窗口。
  useEffect(() => {
    if (!sessionReady) return;
    const persist = () => {
      if (ws.tabs.length === 0) {
        clearSessionSnapshot();
        return;
      }
      saveSessionSnapshot(serializeSession(ws.tabs, ws.activeId, ws.getQueryDraft));
    };
    const timer = setTimeout(persist, 800);
    window.addEventListener('pagehide', persist);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pagehide', persist);
    };
  }, [sessionReady, ws.tabs, ws.activeId, ws.getQueryDraft, ws.draftRevision]);

  /**
   * P1-16：浏览对象视图开关。
   *
   * 关 → 中间面板显示激活标签的内容（默认）；开 → 中间面板显示对象清单，
   * 标签页整体让位（DOM 不卸载，编辑器实例/滚动位置都留着）。
   * 默认关：绝大多数操作都在标签里，清单是"找人/找表"时才需要的另一种视角。
   */
  const [browseMode, setBrowseMode] = useState(false);
  const openRedis = useCallback((connId: string, db?: number) => {
    const config = connectionsRef.current.find((item) => item.id === connId && item.type === 'redis');
    if (!config) return;
    const database = db ?? config.redisDb ?? 0;
    setBrowseMode(false);
    setActiveKey(db === undefined ? `conn:${connId}` : redisTreeKey(connId, database));
    ws.openRedis(connId, database, connectionTargetIdentity(config));
  }, [ws.openRedis]);
  const loadMongoDatabase = useCallback(async (connId: string, database: string) => {
    try {
      if (await ensureConnection(connId) !== 'ready') return;
      await loadMongoCollections(connId, database);
    } catch (error) { setToast(`无法读取集合：${error instanceof Error ? error.message : String(error)}`); }
  }, [ensureConnection, loadMongoCollections]);
  const onTreeExpansion = useCallback((next: Set<string>) => {
    setExpanded(next);
    for (const key of next) {
      if (!key.startsWith('mongo:') || expanded.has(key)) continue;
      const node = findTreeNode(treeRoots, key);
      if (node?.mongo && !node.mongo.target && !node.loaded) void loadMongoDatabase(node.mongo.connId, node.mongo.database);
    }
  }, [expanded, treeRoots, loadMongoDatabase]);
  const [visitMenu, setVisitMenu] = useState(false);
  const [pgObject, setPgObject] = useState<{ title: string; details: string; definition?: string | null } | null>(null);
  const pgObjectRequest = useRef(0);
  const closePgObject = useCallback(() => {
    pgObjectRequest.current++;
    setPgObject(null);
  }, []);
  useEscapeClose(closePgObject, !!pgObject, '[data-testid="pg-object-properties"]');
  const showPgObject = useCallback(async (node: TreeNode) => {
    if (!node.postgres || !node.database) return;
    const { connId, object, schema, objectKind, version } = node.postgres;
    const request = ++pgObjectRequest.current;
    const details = [objectKind ? PG_OBJECT_LABELS[objectKind] : null, node.database, schema, version, object?.comment].filter(Boolean).join(' / ');
    try {
      const result = object && schema && await ensurePgDatabase(connId, node.database)
        ? await backend.pgObjectInfo({ connId, database: node.database, schema, oid: object.oid, kind: object.kind })
        : null;
      if (pgObjectRequest.current === request) setPgObject({ title: node.label, details, definition: result?.definition });
    } catch (error) {
      if (pgObjectRequest.current === request) setPgObject({ title: node.label, details: `${details} · ${error instanceof Error ? error.message : String(error)}` });
    }
  }, [ensurePgDatabase]);

  const onOpenObject = useCallback(
    (node: TreeNode, temporary = false) => {
      previewTreeObject(node.key);
      if (node.redis || node.connection?.type === 'redis') {
        openRedis(node.redis?.connId ?? node.connection!.id, node.redis?.db);
        return;
      }
      if (node.connection?.type === 'mongodb') {
        const config = node.connection;
        const state = connStatesRef.current[config.id];
        const ready = state?.state === 'connected' || state?.state === 'busy';
        if (ready && mongoCatalogs[config.id]) setExpanded((current) => new Set(current).add(node.key));
        else void (ready ? refreshMongoCatalog(config.id, expanded) : onConnectNode(config)).then(() => {
          setExpanded((current) => new Set(current).add(node.key));
        }).catch((error) => setToast(`无法读取 MongoDB 目录：${error.message}`));
        return;
      }
      if (node.mongo?.target) {
        const { connId, target } = node.mongo;
        const config = connectionsRef.current.find((item) => item.id === connId && item.type === 'mongodb');
        if (config) {
          setBrowseMode(false);
          ws.openMongo(connId, target, connectionTargetIdentity(config));
        }
        return;
      }
      if (node.kind === 'object' && node.postgres && !node.table) {
        void showPgObject(node);
        return;
      }
      if (node.kind !== 'object' || !node.table || !node.database) return;
      // 从 key 反查连接 id：obj:<connId>:<db>:<table>
      const connId = parseTreeKeyContext(node.key)?.connId;
      if (!connId) return;
      // P1-16：从浏览视图打开表 → 自动切回标签视图，否则"双击没反应"（开着看不见）
      setBrowseMode(false);
      openTableTab(connId, node.database, node.table.name, undefined, temporary, node.postgres?.schema);
    },
    [previewTreeObject, openTableTab, showPgObject, openRedis, ws.openMongo, mongoCatalogs, refreshMongoCatalog, onConnectNode, expanded],
  );

  const onOpenTableRef = useCallback((connId: string, database: string, tableName: string, schema?: string) => {
    setBrowseMode(false);
    openTableTab(connId, database, tableName, undefined, false, schema);
  }, [openTableTab]);

  const newBoundQuery = useCallback((connId: string | null, database: string | null, sql?: string, schema?: string | null) => {
    const config = connectionsRef.current.find((c) => c.id === connId);
    if (config && !supportsSql(config)) {
      setToast(config.type === 'redis' ? 'Redis 连接使用键浏览器中的只读命令' : 'MongoDB 连接使用文档浏览器查询');
      return;
    }
    if (config?.type !== 'postgresql') return ws.newQuery(connId, database, sql);
    const pg = pgWorkspaceTarget(config, schema === undefined ? config.postgres?.schema ?? null : schema);
    return ws.newQuery(connId, database ?? pgCatalogRef.current[config.id]?.activeDatabase ?? (config.defaultDatabase || config.user), sql, undefined, pg);
  }, [ws, pgCatalogRef]);

  /** 新建查询 tab：连接上下文跟随当前激活 tab，其次左树选中的库（Navicat 习惯），否则第一个连接 */
  const newQueryTab = useCallback(() => {
    if (isDocumentTab(activeTab)) return;
    const selected = activeKey ? parseTreeKeyContext(activeKey) : null;
    const sel = selected && connections.some((c) => c.id === selected.connId && supportsSql(c)) ? selected : null;
    const pgSelection = sel && connections.some((c) => c.id === sel.connId && c.type === 'postgresql') ? sel : null;
    const connId = pgSelection?.connId ?? activeTab?.connId ?? sel?.connId ?? connections.find(supportsSql)?.id ?? null;
    const database = pgSelection?.database ??
      (activeTab ? activeTab.database : sel?.connId === connId ? sel?.database ?? null : null);
    setBrowseMode(false);
    newBoundQuery(connId, database, undefined, sel?.connId === connId ? sel.schema ?? activeTab?.pg?.schema : activeTab?.pg?.schema);
  }, [newBoundQuery, activeTab, activeKey, connections, redisTab]);

  /**
   * 把 SQL 写进查询编辑器（P1-3 历史回填 / 片段插入的唯一入口）。
   *
   * 落点优先级：激活的查询标签 → 已有的查询标签（激活并写入）→ 新建查询标签。
   * 🔴 竞态：新建的 tab 里 CodeMirror 还在懒加载，注入句柄尚未登记 ——
   *    挂 pendingRef，等 registerInjector 发生时立即补写。
   */
  const pendingInjectRef = useRef<{ tabId: string; sql: string } | null>(null);
  const fillSqlToEditor = useCallback(
    (sql: string) => {
      const queryTabs = ws.tabs.filter((t) => t.kind === 'query');
      const target =
        queryTabs.find((t) => t.id === ws.activeId) ?? queryTabs[queryTabs.length - 1] ?? null;
      if (!target) {
        pendingInjectRef.current = null;
        newBoundQuery(sqlConnId, openTab?.database ?? null, sql, openTab?.pg?.schema);
        return;
      }
      ws.activate(target.id);
      const fn = injectorsRef.current.get(target.id);
      if (fn) fn(sql, true);
      else pendingInjectRef.current = { tabId: target.id, sql };
    },
    [ws, sqlConnId, openTab, newBoundQuery],
  );

  // 登记一旦发生，先补写 pending 的注入，再正常登记
  const registerInjectorWithPending = useCallback(
    (key: string, fn: ((sql: string, insert?: boolean | 'history') => void) | null) => {
      registerInjector(key, fn);
      const pending = pendingInjectRef.current;
      if (fn && pending && pending.tabId === key) {
        pendingInjectRef.current = null;
        fn(pending.sql, true);
      }
    },
    [registerInjector],
  );

  // ---- C2 查看对象定义：SHOW CREATE 原文填进查询标签（只读参考用） ----
  const onShowDefinition = useCallback(
    async (req: ShowDefinitionRequest) => {
      try {
        const r = await backend.schemaGetObjectDdl(req);
        fillSqlToEditor(r.ddl);
        setToast(`已载入 ${req.database}.${req.name} 的定义`);
      } catch (e) {
        setToast(`查看定义失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [fillSqlToEditor],
  );

  /** @ 历史模式的异步数据源：有关键词走 historySearch（真搜库），否则列最近 */
  const historySource = useCallback(
    async (keyword: string): Promise<PaletteItem[]> => {
      const entries = keyword.trim()
        ? await backend.historySearch(keyword.trim(), 50)
        : await backend.historyList(sqlConnId, 50);
      const names = new Map(connections.map((c) => [c.id, c.name]));
      return entries.map((entry) => {
        const item = historyEntryToItem(entry);
        return { ...item, subtitle: [names.get(entry.connectionId) ?? '原连接已移除', item.subtitle].join(' · ') };
      });
    },
    [sqlConnId, connections],
  );

  /** V6：历史刷新信号 —— 删/星标后自增，迫使 ⌘K @ 模式重拉列表 */
  const [historyReload, setHistoryReload] = useState(0);
  const [queryHistoryOpen, setQueryHistoryOpen] = useState(false);

  /**
   * V6：⌘K @ 模式删单条历史。
   * 面板不关（用户可能连续删多条）；删完刷新列表并回报条数。
   */
  const onDeleteHistory = useCallback(
    async (item: PaletteItem) => {
      const id = (item as HistoryPaletteItem).histId;
      if (id == null) {
        setToast('这条历史没有可删除的 id');
        return;
      }
      try {
        const ok = await backend.historyDelete(id);
        setHistoryReload((v) => v + 1);
        setToast(ok ? '已删除这条历史' : '未找到该历史（可能已被清理）');
      } catch (e) {
        setToast(`删除历史失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [],
  );

  /** 查询历史与命令面板共用星标回执与刷新信号。 */
  const toggleHistoryStar = useCallback(
    async (id: number | null, starred: boolean) => {
      if (id == null) {
        setToast('这条历史没有可星标的 id');
        return;
      }
      try {
        const ok = await backend.historyStar(id, starred);
        setHistoryReload((v) => v + 1);
        setToast(ok ? (starred ? '已星标（不会被自动裁剪）' : '已取消星标') : '未找到该历史');
      } catch (e) {
        setToast(`星标失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [],
  );

  const { requestCloseTab, requestCloseTabs, workspaceCloseDialog } = useWorkspaceClose(ws, transferTasks);

  // 删除或改名成功后原对象已不存在，此时再问是否丢弃改动就太晚了。
  const blockDirtyDdl = useCallback((targets: WorkspaceTab[]) => {
    const dirty = dirtyEntriesOf(targets, targets.map((t) => t.id));
    if (!dirty.length) return false;
    ws.activate(dirty[0].id);
    setToast(`「${dirty[0].objectLabel}」有未保存改动，请先保存或撤销后重试`);
    return true;
  }, [ws, setToast]);

  // ---- 排序（服务端执行）：改目标 tab 的 sorts 后重拉该 tab ----
  // direction 由列头右键菜单给（A21）：'ASC'/'DESC' = 显式单列，null = 清空全部；
  // 不传 = 列头左键的三态循环（既有语义）。
  const onSortChange = useCallback(
    (tabId: string, cur: SortSpec[], column: string, additive: boolean, direction?: SortDirection | null) => {
      const next =
        direction === null
          ? []
          : direction
            ? applySortDirection(cur, column, direction)
            : applySort(cur, column, additive);
      const tab = ws.getTable(tabId);
      if (tab) void loadTable(tabId, tab, { keepSort: true, sorts: next, filter: tab.filter });
    },
    [ws, loadTable],
  );

  const visibleTableIdRef = useRef<string | undefined>(undefined);
  visibleTableIdRef.current = browseMode ? undefined : openTab?.id;
  const reloadWithFilterNotice = useCallback((tab: TableTabState, next: FilterModel, notice?: FilterNotice) => {
    const { id, connId, database, tableName, table } = tab;
    const request = loadTable(id, { connId, database, tableName, table }, reloadViewOptions(tab, next));
    void notifyAppliedFilter(request, next, notice,
      () => visibleTableIdRef.current === id ? ws.getTable(id) : null, setToast);
  }, [ws.getTable, loadTable, setToast]);

  // ---- A22：单元格右键快速筛选 —— 并进该 tab 的 FilterModel 后走既有重拉 ----
  const onQuickFilter = useCallback(
    (tabId: string, column: string, input: CellFilterInput, op: 'eq' | 'ne' | 'contains') => {
      const tab = ws.getTable(tabId);
      if (!tab) return;
      const quick = planQuickFilterAppend(tab.filter);
      if (!quick.ok) {
        setToast(quick.reason);
        return;
      }
      const valueError = typeof input === 'string' && filterValueError(input, !!tab.table.postgres);
      if (valueError) {
        setToast(valueError);
        return;
      }
      const bytea = !!tab.table.postgres && tab.table.columns.some(c => c.name === column && c.postgres?.oid === 17);
      const plan = planCellFilterValue(input, bytea);
      if (!plan.ok) {
        setToast(plan.reason);
        return;
      }
      const { value, label } = plan;
      const condition: Omit<FilterCondition, 'id'> = value === null
        ? { column, operator: op === 'ne' ? 'isNotNull' : 'isNull' }
        : { column, operator: op, value, exactValue: op === 'contains' && tab.table.postgres ? undefined : 'literal' };
      const next = quick.append([{ conditions: [condition] }]);
      // 🔴 这里**不需要**再同步任何全局编辑态：`loadTable` 会把 filter 写回
      //    `tab.filter`，而筛选弹窗打开时是从 `openTab.filter` 取种子的 ——
      //    真值只有一处，弹开面板自然看到刚加的这条。
      reloadWithFilterNotice(tab, next, cellFilterNotice(column, op, label));
    },
    [ws, reloadWithFilterNotice, setToast],
  );

  // ---- 保存：先预演（硬要求，没有"直接保存"路径） ----
  const preparePgGrid = useCallback((
    tab: TableTabState,
    source: GridDataSource,
    changes: Pick<Extract<PgPrepareMutationRequest, { mode: 'grid' }>, 'edits' | 'inserts' | 'deletes'>,
    afterSave?: SaveContinuation,
  ) => {
    const schema = tab.table.postgres?.schema;
    if (!schema) return false;
    if (pgPreviewPending.current || previewGateRef.current.busy) {
      setToast('请先处理已有的改动预演');
      return false;
    }
    pgPreviewPending.current = true;
    const revision = source.revision;
    void (async () => {
      let planId: string | null = null;
      let accepted = false;
      try {
        if (!await ensurePgDatabase(tab.connId, tab.database)) return;
        const result = await backend.pgPrepareMutation({
          mode: 'grid', connId: tab.connId, target: { database: tab.database, schema, table: tab.tableName }, ...changes,
        });
        planId = result.planId;
        if (source.revision !== revision || ws.getTable(tab.id)?.payload !== source.reader.payload) {
          setToast('预演期间有新改动，请重新预演');
          return;
        }
        const pendingByRow = new Map<string, { column: string; original: unknown; next: unknown }[]>();
        for (const edit of changes.edits) {
          if (edit.rowId === null) continue;
          const pending = pendingByRow.get(edit.rowId) ?? [];
          pending.push({ column: edit.column, original: edit.oldValue, next: edit.newValue });
          pendingByRow.set(edit.rowId, pending);
        }
        accepted = openSavePreview({
          tabId: tab.id, source, afterSave: afterSave?.options,
          pgPlanId: planId ?? undefined, pgRevision: revision,
          pgContext: `${backend.kind === 'demo' ? '浏览器演示 / ' : ''}${result.environment.group ?? '未分组'} / ${tab.database} / ${schema} / ${tab.tableName}。本轮使用单事务提交，冲突时整批回滚。`,
          pgIsProduction: result.environment.colorTag === 'red',
          statements: result.statements.flatMap(({ kind, sql, params, paramTypes, refId, summary, target, probe }) => {
            if (kind === 'select') return [];
            return [{
              kind, sql, params, paramTypes, rowId: refId, summary,
              pgProbe: target && probe ? { target, probe } : undefined,
              pending: refId ? pendingByRow.get(refId) : undefined,
            }];
          }),
          rejected: result.rejected.map((item) => ({ row: Number(item.rowId ?? 0), column: item.column, reason: item.reason })),
        }, afterSave?.resolve);
      } catch (error) {
        setToast(`无法预演改动：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        pgPreviewPending.current = false;
        if (!accepted) {
          afterSave?.resolve(null);
          if (planId) void backend.pgDiscardMutation(planId).catch((error) => setToast(`取消预演失败：${String(error)}`));
        }
      }
    })();
    return true;
  }, [ensurePgDatabase, ws, openSavePreview, setToast]);

  const currentEditTable = useCallback((tabId: string, source: GridDataSource) => {
    const tab = ws.getTable(tabId);
    if (!tab) return null;
    if (tab.staleSchema || !tab.payload || source.reader.payload !== tab.payload ||
        !gridColumnsMatchTable(tab.table, tab.payload) || sourcesRef.current.get(tabId)?.source !== source) {
      setToast('表结构或数据已变化，请刷新后再编辑');
      return null;
    }
    return tab;
  }, [ws.getTable, setToast]);

  const onRequestSave = useCallback((tabId: string, source: GridDataSource, afterSave?: SaveContinuation): boolean => {
    const tab = currentEditTable(tabId, source);
    if (!tab) return false;
    const table = tab.table;
    const dirty = source.dirtyCells();
    if (source.dirtyCount === 0) {
      setToast('没有待保存的改动');
      return false;
    }
    const pasteError = pasteSaveError(dirty);
    if (pasteError) {
      setToast(pasteError);
      return false;
    }

    const strategy = locateStrategy(table);
    const locateCols = locateColumns(table);
    const columns = table.columns.map((c) => c.name);

    const byRow = new Map<number, EditWithLocate[]>();
    /**
     * A4/D2 追加行（row >= 已加载行数）必须走 INSERT，不能构造 UPDATE ——
     * 它们没有已存在的定位键（source.raw 全 null，会生成 `WHERE pk IS NULL`
     * 这种既匹配不到又可能误伤的 WHERE）。粘贴路径此前同样踩这个坑。
     *
     * V10：追加行的表达式值走 `valueKinds` 稀疏映射（core-mutation 的 INSERT 分支）——
     * 只有标记为表达式的列才原样嵌入，其余照旧 ? 绑定。
     */
    const appended = new Map<number, Record<string, unknown>>();
    const appendedKinds = new Map<number, Record<string, 'literal' | 'sql-expr'>>();
    for (const d of dirty) {
      if (d.row >= source.rowCount) {
        const bucket = appended.get(d.row) ?? (table.postgres ? Object.create(null) : {});
        bucket[d.column] = d.value;
        appended.set(d.row, bucket);
        if (d.valueKind === 'sql-expr') {
          const kinds = appendedKinds.get(d.row) ?? {};
          kinds[d.column] = 'sql-expr';
          appendedKinds.set(d.row, kinds);
        }
        continue;
      }
      const locateValues = locateCols.map((c) => {
        const ci = columns.indexOf(c.name);
        return source.raw(d.row, ci);
      });
      const bucket = byRow.get(d.row) ?? [];
      bucket.push({
        column: d.column,
        oldValue: source.raw(d.row, d.col),
        newValue: d.value,
        locateValues,
        rowId: String(d.row),
        locate: strategy,
        // V10：表达式标记必须带下去，丢了就会把 NOW() 写成字符串 'NOW()'
        valueKind: d.valueKind ?? 'literal',
      });
      byRow.set(d.row, bucket);
    }

    /**
     * T19：显式新增的空白行即使**一个脏格都没有**也要进 INSERT。
     *
     * 空白行可能全是「自增 / 有默认值」的列（用户什么都不用填），此时脏集合为空；
     * 若只按脏单元格推导，这一行会被当成不存在 —— 用户点了新增、界面也显示了，
     * 保存后却凭空消失。所以「这一行要被插入」由数据源单独记账。
     */
    for (const row of source.blankRowList()) {
      if (row < source.rowCount) continue; // 只有追加行才是 INSERT
      if (!appended.has(row)) appended.set(row, {});
    }

    const inserts = [...appended.entries()].map(([row, values]) => ({
      tempId: String(row), values, valueKinds: appendedKinds.get(row), blank: source.isBlankRow(row),
    }));
    if (table.postgres) return preparePgGrid(tab, source, { edits: [...byRow.values()].flat(), inserts, deletes: [] }, afterSave);

    const plan = buildMutationPlan(tab.database, table, {
      updates: [...byRow.values()],
      // tempId 用 String(row)：SavePreviewModal 靠 Number(rowId) 显示「第 N 行」
      inserts,
    });

    // T09：把行身份 → 定位键/原值/待提交值 编成表，冲突时按语句 refId 反查，
    // 用来「重载该行并对比」（不依赖语句序号对齐，避免 offset 错位）。
    const metaByRowId = new Map<string, { locateColumns: string[]; locateValues: unknown[]; pending: { column: string; original: unknown; next: unknown }[] }>();
    for (const [row, edits] of byRow) {
      metaByRowId.set(String(row), {
        locateColumns: locateCols.map((c) => c.name),
        locateValues: locateCols.map((c) => source.raw(row, columns.indexOf(c.name))),
        pending: edits.map((e) => ({ column: e.column, original: e.oldValue, next: e.newValue })),
      });
    }

    return openSavePreview({
      afterSave: afterSave?.options,
      tabId,
      source,
      gridTable: tab.catalogTable ?? tab.table,
      statements: plan.statements.map((s) => {
        const meta = s.refId ? metaByRowId.get(s.refId) : undefined;
        return {
          sql: s.sql,
          params: s.params,
          description: s.description,
          // V10：含表达式的语句在预演里显式标注（用户必须知道这段原文即将执行）
          hasSqlExpr: s.hasSqlExpr,
          // T08/R15：逐行 DML 声明「恰好 1 行」契约 —— 主进程逐条核对，不符整批回滚
          kind: s.kind,
          expect: 'one' as const,
          rowId: s.refId ?? null,
          locateColumns: meta?.locateColumns,
          locateValues: meta?.locateValues,
          pending: meta?.pending,
          // T21：把 core-mutation 算好的「旧值→新值」摘要透传给预览弹窗
          summary: s.summary,
        };
      }),
      rejected: plan.rejected.map((r) => ({ row: Number(r.rowId ?? 0), column: r.column, reason: r.reason })),
    }, afterSave?.resolve);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentEditTable, openSavePreview, preparePgGrid]);

  // T01：把 onRequestSave 灌进 ref 桥，供 loadTable 的守卫在待保存时调用
  onRequestSaveRef.current = onRequestSave;

  /**
   * 0.8.0（P1-5）：保存提交在飞标记。onConfirmSave 期间草稿尚未清，⌘S/点保存会
   * 重开预演并二次提交，撞主进程 BUSY，用户看到误导性的「连接忙」。用 ref 同步守卫
   * （不用 state：ref 立即生效，不等重渲染，防连点两次在同一 tick 内穿过）。
   * 声明在 requestSaveActive 之前，两条入口共用。
   */
  const savingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    if (dirtyGuard && !ws.getTable(dirtyGuard.tabId)) onDirtyGuardResolve('cancel');
    if (preview && !savingRef.current && !ws.getTable(preview.tabId)) finishSavePreview();
  }, [dirtyGuard, preview, ws.tabs, ws.getTable, onDirtyGuardResolve, finishSavePreview]);
  useEffect(() => () => {
    dirtyGuardGateRef.current.release()?.('cancel');
    previewGateRef.current.release()?.(null);
  }, []);

  /**
   * T12 / I04：「保存」这一刻的分流（原生菜单 ⌘S 与页面 keydown 共用同一口径）。
   *
   * 为什么要抽出来：菜单命令与 window keydown 是两条独立入口，各自写一遍必然漂移
   * （这正是 R05 的成因）。这里只写一次 —— 表标签存改动、查询标签存文件、
   * 其余明确提示，**任何情况下都不静默**。
   */
  const requestSaveActive = useCallback(() => {
    // 0.8.0（P1-5）：上一次提交在飞时不再重开预演 —— 否则 ⌘S 会在提交窗口内
    // 弹出新的预演框，用户二次确认触发第二次 mutationApply 撞主进程 BUSY。
    if (savingRef.current) {
      setToast('上一次保存正在进行，请稍候…');
      return;
    }
    if (mongoTab) { mongoPaneRef.current?.save(); return; }
    if (redisTab) {
      redisPaneRef.current?.save();
      return;
    }
    if (openTab) {
      const s = sources.get(openTab.id);
      if (s) onRequestSave(openTab.id, s);
      else setToast('当前表没有待保存的改动');
      return;
    }
    if (ws.active?.kind === 'query') {
      if (!fileRef.current?.fileCommand('save')) setToast('请等待编辑器载入完成');
      return;
    }
    setToast('当前标签没有可保存的内容');
  }, [openTab, sources, onRequestSave, ws, setToast, redisTab, mongoTab]);

  /** 预演确认 → 真写库 */
  const onConfirmSave = useCallback(async () => {
    if (!preview || preview.rejected.length || !preview.statements.length) return;
    if (preview.pgRevision !== undefined && !preview.pgPlanId) {
      setToast('PostgreSQL 预演已失效，请重新预演');
      return;
    }
    if (savingRef.current) {
      setToast('上一次保存正在进行，请稍候…');
      return;
    }
    const { tabId, source, statements } = preview;
    const tab = ws.getTable(tabId);
    if (!tab?.payload || tab.staleSchema || source.reader.payload !== tab.payload ||
      (!preview.pgPlanId && preview.gridTable !== (tab.catalogTable ?? tab.table)) ||
      (preview.pgRevision !== undefined && source.revision !== preview.pgRevision)) {
      if (preview.pgPlanId) void backend.pgDiscardMutation(preview.pgPlanId).catch((error) => setToast(`取消预演失败：${String(error)}`));
      finishSavePreview();
      setToast('表结构或数据已变化，请刷新后重新预演');
      return;
    }
    let rows: number | null = null;
    // 提交和回读期间保持遮罩，避免新输入被上一轮保存的 clearAll 清掉。
    setSubmitting(true);
    savingRef.current = true;
    try {
      const pg = preview.pgPlanId ? await backend.pgConfirmMutation(preview.pgPlanId) : null;
      if (pg && !pg.committed && (
        !pg.conflicts.length || (pg.outcome !== 'conflict' && pg.outcome !== 'ambiguous')
      )) {
        setToast(pg.outcome === 'unknown' ? '提交结果未知，请先回读目标表（你的改动仍在）' :
          `提交未完成：${pg.error?.message ?? 'PostgreSQL 未提交改动'}`);
        return;
      }
      const r = pg ? {
        ...pg, affected: pg.results.reduce((sum, item) => sum + (item.postgres?.rowCount ?? 0), 0),
        elapsedMs: pg.results.reduce((sum, item) => sum + item.elapsedMs, 0),
      } : await backend.mutationApply({
        connId: tab.connId,
        database: tab.database,
        gridTable: preview.gridTable,
        statements,
      });

      // T08/T09/R15：冲突/定位异常 → 整批已回滚。**绝不清草稿**，改为弹冲突处理弹窗。
      // 旧实现在这里无条件 clearAll()，用户被告知「影响 N 行」而其中一条根本没落库。
      if (r.outcome !== 'ok' || !r.committed) {
        setSaveConflict({
          tabId,
          connId: tab.connId,
          database: tab.database,
          source,
          demo: !!pg && backend.kind === 'demo',
          totalStatements: statements.length,
          pendingCount: source.dirtyCount,
          conflicts: r.conflicts.map((c) => {
            const st = statements[c.index];
            return {
              index: c.index,
              kind: c.kind,
              actual: c.actual,
              outcome: c.outcome,
              reason: c.reason,
              sql: c.sql,
              row: st?.rowId != null ? Number(st.rowId) : null,
              pending: st?.pending ?? [],
              probe: pg ? st?.pgProbe ?? null
                : st?.locateColumns && st.locateColumns.length > 0
                  ? buildRowProbeSql(tab.database, tab.tableName, st.locateColumns, st.locateValues ?? [])
                  : null,
            };
          }),
        });
        setToast(`提交未完成：${r.conflicts.length} 处冲突，整批已回滚（你的改动仍在）`);
        return;
      }

      if (ws.getTable(tabId)?.payload === source.reader.payload) {
        source.clearAll();
        // T38：保存成功后清撤销栈 —— 这些值已经进库，撤销它没有语义
        editHistoryRef.current.get(tabId)?.clear();
        ws.patchTable(tabId, { dirtyCount: 0 });
        rerender();
      }
      setToast(pg && backend.kind === 'demo' ? `已更新演示数据：影响 ${r.affected} 行`
        : `已提交：影响 ${r.affected} 行，${r.elapsedMs}ms`);
      // 写完后重新拉，拿到服务端最新值（自增列 / 触发器改动等）
      rows = await loadTable(
        tabId,
        { connId: tab.connId, database: tab.database, tableName: tab.tableName, table: tab.table },
        preview.afterSave ?? { keepSort: true, sorts: tab.sorts, filter: tab.filter },
      );
      if (pg && rows === null) setToast('已提交，刷新失败');
    } catch (e) {
      if (!preview.pgPlanId && e instanceof Error && 'code' in e && e.code === 'SCHEMA_CHANGED') {
        ws.rejectGridSchema(tabId, source.reader.payload);
      }
      setToast(preview.pgPlanId ? `提交未获回执，请回读后核实：${e instanceof Error ? e.message : String(e)}`
        : `提交失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      // 三条出口（冲突 return / 成功 / catch）都要复位，否则冲突返回后永久卡「保存中」
      savingRef.current = false;
      setSubmitting(false);
      finishSavePreview(rows);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, ws, loadTable, finishSavePreview]);

  /**
   * T09：冲突行重载探测 —— 按原定位键回查库中现值（只读）。
   * 用列式读取器取值，不解全量行。
   */
  const probeConflictRow = useCallback(
    async (c: ConflictView): Promise<ProbeOutcome | null> => {
      const ctx = saveConflict;
      const { probe } = c;
      if (!ctx || !probe) return null;
      const isPgProbe = 'target' in probe;
      const out = isPgProbe ? await backend.pgOpenTable({ connId: ctx.connId, ...probe }) : await backend.queryRun({
        connId: ctx.connId,
        sql: probe.sql,
        database: ctx.database,
      });
      const reader = new ColumnarReader(out.payload);
      const row: Record<string, CellValue> = Object.create(null);
      const hasRow = isPgProbe ? reader.rowCount === 1 : reader.rowCount > 0;
      if (hasRow) {
        for (let ci = 0; ci < reader.columnCount; ci++) {
          row[reader.columnName(ci)] = reader.decodeCell(0, ci);
        }
      }
      return { hits: out.rowCount, row: hasRow ? row : null };
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [backend, saveConflict],
  );

  // ---- A4：复制行 ⌘D —— buildDuplicateRowPlan 构造追加脏行（落库仍走保存预演红线） ----
  const onDuplicateRow = useCallback(
    (tabId: string, source: GridDataSource, row: number) => {
      const tab = currentEditTable(tabId, source);
      if (!tab) return;
      if (tab.table.postgres ? !tab.table.postgres.canInsert || readOnlyConns[tab.connId] : !isEditable(tab.table)) {
        setToast('该表无主键/唯一键，网格只读，不支持复制行');
        return;
      }
      const plan = buildDuplicateRowPlan(
        tab.table,
        // 原始行值（不含脏覆盖）——复制的是库里的现状
        tab.table.columns.map((_, c) => source.raw(row, c)),
      );
      if (plan.rejected) {
        setToast(plan.rejected);
        return;
      }
      /**
       * 🔴 追加位置必须用 `totalRows`（已加载 + 已追加），**不能用 `rowCount`**。
       *
       * `rowCount` 只有**已加载**的行数，不含追加行：连续两次追加会算出同一个行号，
       * 第二次把第一次的脏单元格整个覆盖掉 —— 用户看到「按了两次 ⌘D 只多一行」。
       * 粘贴路径此前用 `plan.appendedRows` 绕过了这个坑，复制行/新增行没有。
       */
      const newRow = source.totalRows;
      for (const e of plan.edits) {
        // needs-input 列（非自增主键）带 reason → 格子标红提示；值保持原始类型
        source.setDirty(newRow, e.col, e.value as string | null, e.reason);
      }
      source.setExtraRows(source.extraRows + 1);
      // T38：行级动作同样进撤销栈（撤销会连行数一起退回）
      historyFor(tabId).push({
        label: '复制行',
        changes: plan.edits.map(({ col, value, reason }) => ({
          row: newRow, col, before: null,
          after: { row: newRow, col, value: value as string | null, valueKind: 'literal', invalid: reason },
        })),
        rowDelta: { before: source.extraRows - 1, after: source.extraRows },
      });
      ws.patchTable(tabId, { dirtyCount: source.dirtyCount });
      rerender();
      setToast(plan.summary);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws, currentEditTable, readOnlyConns],
  );

  // ---- T19：新增空白行 —— buildBlankRowPlan 构造一列值都没有的追加行 ----
  const pendingBlankFocus = useRef<BlankRowFocus | null>(null);
  // 等子网格提交新行数（空表还需首次挂载），同一次渲染只消费最后一次新增。
  useLayoutEffect(() => {
    const target = pendingBlankFocus.current;
    if (!target) return;
    pendingBlankFocus.current = null;
    const grid = gridRef.current;
    if (!grid || !openTab || openTab.staleSchema || openTab.loading || browseMode) return;
    const col = blankRowFocusColumn(target, openTab.id, sources.get(openTab.id), grid.visibleColumnIndexes());
    if (col !== undefined) grid.focusCellByIndex(target.row, col);
  });

  /**
   * 与「复制行」的关键差别：空白行**没有任何源值可抄**，每一列都得按
   * 「自增 / 有默认值 / 可空 / 必须填」决定怎么处理，并把 DEFAULT 与 NULL 分开
   * （DEFAULT 的列**不写进 INSERT**，NULL 的列写显式 NULL）—— 判定全在 core-mutation，
   * 这里只负责把结论落到脏单元格上。
   */
  const onAddBlankRow = useCallback(
    (tabId: string, source: GridDataSource) => {
      const tab = ws.getTable(tabId);
      if (!tab) {
        setToast('表标签已关闭，请重新打开后再新增行');
        return;
      }
      const result = planBlankRowDraft(tab, source, {
        activeTableId: activeTableIdRef.current,
        currentSource: sourcesRef.current.get(tabId)?.source,
        connection: connectionsRef.current.find(c => c.id === tab.connId),
        activePgDatabase: pgCatalogRef.current[tab.connId]?.activeDatabase,
      });
      if (!result.ok) {
        setToast(result.reason);
        return;
      }
      const { plan } = result;
      historyFor(tabId).push(applyBlankRowDraft(source, plan.edits));
      pendingBlankFocus.current = { tabId, source, row: source.totalRows - 1, edits: plan.edits };
      ws.patchTable(tabId, { dirtyCount: source.dirtyCount });
      rerender();
      setToast(plan.summary, result.successTone);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws, pgCatalogRef, rerender, setToast],
  );

  // ---- D2/V1：从剪贴板粘贴多行 ----
  const [pasteGate] = useState(() => new PasteReadGate());
  useLayoutEffect(() => () => pasteGate.cancel(), [pasteGate, ws.activeId, browseMode]);

  /**
   * V1：⌘V 与工具栏「粘贴」共用这一条实现。
   *
   * - 不传 tabId/anchor（工具栏按钮）→ 回退到当前激活 tab、钉在第 0 行第 0 列；
   * - ⌘V 路径传网格焦点格 anchor → 从那一格按列对齐（Excel/DataGrip 习惯）。
   *
   * 🔴 只读防线（表无唯一键 / 连接只读）**必须在渲染层先给明确提示**，
   * 否则用户按 ⌘V 毫无反应 —— 这正是 V1 断层要修的缺陷（静默失败）。
   * 真正的安全层仍是主进程 core-sql-guard 的 AST 白名单（红线 4）。
   */
  const onPasteRows = useCallback(
    async (
      targetTabId?: string,
      anchor?: { row: number; col: number },
      targetSource?: GridDataSource,
    ) => {
      const tabId = targetTabId ?? openTab?.id;
      if (!tabId) return;
      const tab = ws.getTable(tabId);
      if (!tab) return;
      const s = targetSource ?? sources.get(tabId);
      if (!s) return;
      const check = pasteGate.begin(tab, s);
      const target = () => {
        const result = check({
          tab: ws.getTable(tabId),
          activeTableId: browseMode ? undefined : activeTableIdRef.current,
          currentSource: sourcesRef.current.get(tabId)?.source,
          connection: connectionsRef.current.find(c => c.id === tab.connId),
          activePgDatabase: pgCatalogRef.current[tab.connId]?.activeDatabase,
          saving: savingRef.current || pgPreviewPending.current || previewGateRef.current.busy,
        });
        if (result.ok) return result.table;
        if (result.reason) setToast(result.reason);
        return null;
      };
      if (!target()) return;
      // 在读取剪贴板前固定可见列，避免隐藏列被连续下标误写。
      const columnIndexes = s.totalRows ? gridRef.current?.visibleColumnIndexes() : undefined;
      if (s.totalRows && !columnIndexes?.length) {
        setToast('请先打开数据网格并显示目标列');
        return;
      }
      let text = '';
      try {
        text = await navigator.clipboard.readText();
      } catch {
        if (target()) setToast('读不到剪贴板（Electron 下需经 preload 授权）');
        return;
      }
      const table = target();
      if (!table) return;
      // 脏单元格按原始列索引寻址，anchor.col 已是原始索引（DataGrid 契约）
      const anchorCol = anchor?.col ?? columnIndexes?.[0] ?? 0;
      const plan = planPasteFromText(text, {
        startRow: anchor?.row ?? 0,
        startCol: anchorCol,
        columnIndexes,
        loadedRows: s.rowCount,
        draftRows: s.extraRows,
        columns: table.columns,
        editable: true,
      });
      const result = applyPasteDraft(s, table, plan);
      if (!result.ok) {
        setToast(result.reason);
        return;
      }
      historyFor(tabId).push(result.entry);
      ws.patchTable(tabId, { dirtyCount: s.dirtyCount });
      rerender();
      // 落点粘贴时顺带提示被丢弃的列，避免用户以为粘全了
      const summary = plan.issues.length
        ? `已粘贴 ${plan.rows} 行 × ${plan.cols} 列，${plan.issues.length} 处类型不匹配，请修正标红的单元格`
        : plan.summary;
      setToast(plan.dropNotice ? `${summary}；${plan.dropNotice}` : summary, plan.issues.length ? 'error' : undefined);
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [openTab, sources, ws, pasteGate, pgCatalogRef, browseMode, setToast, rerender],
  );

  /**
   * V2：⌘⌫ 删除选中行。与保存共用 core-mutation + SavePreviewModal 这条
   * **唯一写路径**（头号红线）—— 这里只产出 DELETE 语句进预演，绝不直接执行。
   *
   * 与保存不同点：删除的 targets 是**行**（不是脏单元格），所以单独走 deletes，
   * 不与当前脏改动混在同一次预演里（用户按 ⌘⌫ 的意图就是删这几行）。
   */
  const onDeleteRows = useCallback(
    (tabId: string, source: GridDataSource, rows: number[]) => {
      const tab = currentEditTable(tabId, source);
      if (!tab) return;
      const table = tab.table;
      if (!isEditable(table)) {
        setToast('该表无主键/唯一键，无法安全定位行，网格只读，不支持删除');
        return;
      }
      if (table.postgres && !table.postgres.canDelete) {
        setToast('当前 PostgreSQL 角色没有此表的删除权限');
        return;
      }
      if (readOnlyConns[tab.connId]) {
        setToast('该连接为只读模式，不允许删除（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      // 只删已加载行：追加脏行（row >= rowCount）尚未落库，没有定位键，直接跳过
      // DELETE 是独立预演，提交后要重载，不能带着尚未预演的 UPDATE / INSERT 重载。
      if (source.dirtyCount > 0) {
        setToast('请先保存或撤销当前表的改动，再删除行');
        return;
      }
      const targets = rows.filter((r) => r >= 0 && r < source.rowCount);
      if (targets.length === 0) {
        setToast('没有可删除的已加载行（追加行尚未保存）');
        return;
      }
      const columns = table.columns.map((c) => c.name);
      const locateCols = locateColumns(table);
      const strategy = locateStrategy(table);
      const deletes = targets.map((row) => ({
        rowId: String(row),
        locate: strategy,
        locateValues: locateCols.map((c) => source.raw(row, columns.indexOf(c.name))),
      }));
      if (table.postgres) {
        preparePgGrid(tab, source, { edits: [], inserts: [], deletes });
        return;
      }
      const plan = buildMutationPlan(tab.database, table, { deletes });
      openSavePreview({
        tabId,
        source,
        gridTable: tab.catalogTable ?? tab.table,
        // 删除后清脏标记：被删的行连同其未保存的编辑一起消失（用户意图明确）
        statements: plan.statements.map((st) => ({
          sql: st.sql,
          params: st.params,
          description: st.description,
          // T08/R15：删除也必须恰好命中 1 行（否则是定位缺陷或行已被删）
          kind: st.kind,
          expect: 'one' as const,
          // T21：删除的摘要（对象 + 行定位）同样透传给预览
          summary: st.summary,
        })),
        rejected: plan.rejected.map((r) => ({ row: Number(r.rowId ?? 0), column: r.column, reason: r.reason })),
      });
      if (plan.statements.length === 0) {
        setToast(plan.rejected[0]?.reason ?? '没有可删除的行');
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [currentEditTable, readOnlyConns, openSavePreview, preparePgGrid],
  );

  // ---- V13：批量编辑条（Apply / Discard） ----
  /**
   * Apply：把「一列 × 多行」一次性标脏。
   *
   * 🔴 **不引入新写路径** —— 这里只调 source.setDirty，落库仍走既有
   * onRequestSave → buildMutationPlan → SavePreviewModal 逐条预演（头号红线）。
   *
   * 前置拦截与 ⌘V 粘贴同一套（不允许静默失效）：
   *  - 表无主键/唯一键 → 明确提示（isEditable，网格自己也会禁用批量条）；
   *  - 连接只读 → 明确提示（UI 置灰不算防线，但也不能让用户点了没反应）；
   *  - 表达式值再过一次 validateSqlExpression（与单元格编辑同源，双保险）。
   */
  const onBatchEdit = useCallback(
    (tabId: string, source: GridDataSource, cells: { row: number; col: number; value: string | null; valueKind: 'literal' | 'sql-expr' }[]) => {
      const tab = currentEditTable(tabId, source);
      if (!tab || cells.length === 0) return;
      if (!isEditable(tab.table)) {
        setToast('该表无主键/唯一键，网格只读，不支持批量编辑');
        return;
      }
      if (readOnlyConns[tab.connId]) {
        setToast('该连接为只读模式，不允许批量编辑（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      // 表达式模式：逐格校验（同一批值相同，实际只校验一次即可，但循环更直白）
      for (const c of cells) {
        if (tab.table.postgres && (!canWritePgCell(tab.table, c.col, c.row >= source.rowCount) || c.valueKind === 'sql-expr')) {
          setToast('PostgreSQL 批量编辑仅支持可写字段的字面值');
          return;
        }
        if (c.valueKind !== 'sql-expr') continue;
        const reason = validateSqlExpression(c.value ?? '').reason;
        if (reason) {
          setToast(`SQL 表达式不合法：${reason}`);
          return;
        }
      }
      // T38：一次批量动作 = 一条历史（撤销一次退回全部，而不是退 100 次）
      const batchChanges: CellChange[] = [];
      for (const c of cells) {
        // 追加行（row >= rowCount）不参与批量编辑：它们还没落库，
        // 批量语义是「改已有多行的同一列」，混进来会产生无定位键的 UPDATE
        if (c.row < 0 || c.row >= source.rowCount) continue;
        batchChanges.push(applyCellDraft(source, tab.table.columns[c.col], c.row, c.col, c.value, c.valueKind));
      }
      historyFor(tabId).push({
        label: `批量编辑「${tab.table.columns[cells[0].col]?.name ?? '列'}」${batchChanges.length} 行`,
        changes: batchChanges,
      });
      const colName = tab.table.columns[cells[0].col]?.name ?? '';
      const exprTag = cells[0].valueKind === 'sql-expr' ? '（SQL 表达式）' : '';
      ws.patchTable(tabId, { dirtyCount: source.dirtyCount });
      rerender();
      setToast(`已标记 ${cells.length} 行的「${colName}」${exprTag}，按 ⌘S 预演后提交`);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws, readOnlyConns, currentEditTable],
  );

  /** Discard：清掉这批格子的脏标记（回到原始值） */
  const onBatchDiscard = useCallback(
    (tabId: string, source: GridDataSource, cells: { row: number; col: number }[]) => {
      historyFor(tabId).push(applyDraftBatch(source, cells));
      ws.patchTable(tabId, { dirtyCount: source.dirtyCount });
      rerender();
      setToast(`已放弃 ${cells.length} 格的批量改动`);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws],
  );

  // ---- V9：外键值导航与候选值 ----
  /**
   * 外键元数据缓存：`connId:db:table` → GridForeignKey[]。
   *
   * 🔴 为什么缓存在 App 而不是各 TablePane：pane 常挂 DOM，
   *    各自 useEffect 拉取会在恢复会话时并发打十几次 information_schema。
   *    缓存按「表」而不是按「tab」，同一张表开两个 tab 只查一次。
   */
  const [fkCache, setFkCache] = useState<Record<string, GridForeignKey[]>>({});

  /**
   * 0.10.0 P1-07：把已加载的外键摊平成补全可用的形状。
   * 只覆盖「本会话点开过的表」—— 没有数据就不建议 ON，绝不按列名猜连接。
   */
  const completionForeignKeys = useMemo(
    () =>
      Object.entries(fkCache).flatMap(([key, fks]) => {
        const [connId, , ...tableParts] = key.split(':');
        const table = tableParts.join(':');
        return fks.map((fk) => ({
          connId,
          table,
          column: fk.column,
          refTable: fk.referencedTable,
          refColumn: fk.referencedColumn,
        }));
      }),
    [fkCache],
  );

  /** 激活的表 tab 变化时按需拉外键（只拉一次；失败降级为空 = 不画链接） */
  useEffect(() => {
    const tab = openTab;
    if (!tab?.payload || tab.staleSchema || tab.pg) return;
    const key = `${tab.connId}:${tab.database}:${tab.tableName}`;
    if (key in fkCache) return;
    let alive = true;
    void (async () => {
      try {
        const fks = await backend.schemaGetForeignKeys({
          connId: tab.connId,
          database: tab.database,
          table: tab.tableName,
        });
        if (!alive) return;
        const mapped: GridForeignKey[] = fks
          // 网格是「单格 → 单行」的导航，只取单列外键；
          // 复合外键要同时匹配多列，跳过去会定位到错误的行（宁可不给入口）
          .filter((fk) => fk.columns.length === 1 && fk.referencedColumns.length === 1)
          .map((fk) => ({
            column: fk.columns[0],
            referencedDatabase: fk.referencedDatabase,
            referencedTable: fk.referencedTable,
            referencedColumn: fk.referencedColumns[0],
            displayColumn: null,
          }));
        setFkCache((prev) => ({ ...prev, [key]: mapped }));
      } catch {
        // 网络或会话忙不等于没有外键。切回标签或重载时重试。
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTab?.id, openTab?.tableName, openTab?.database, openTab?.connId, openTab?.payload]);

  /**
   * 点击外键值 → 跳到引用表的那一行。
   *
   * 🔴 定位方式：走既有的「打开表 + 按列值筛选」链路（loadTable 的 where
   *    仍由 core-filter 构造、值走 ? 占位参数）—— 不在这里手拼 SQL。
   *    引用表是否可定位由它自己的 isEditable/locateStrategy 决定，
   *    本函数**不自行判断能否跳转**（契约 2）。
   *
   * 引用行不存在 → 明确提示（PRD 要求「而非静默失败」）。
   */
  const [references, setReferences] = useState<{
    tabId: string; source: GridDataSource; row: number;
    target: { connId: string; database: string; table: string };
    options: ReferencingRowOption[] | null; error: string | null;
  } | null>(null);
  const referenceRequest = useRef(0);
  const closeReferences = useCallback(() => {
    ++referenceRequest.current;
    setReferences(null);
  }, []);

  const onFindReferencingRows = useCallback(async (tabId: string, source: GridDataSource, row: number) => {
    const tab = ws.getTable(tabId);
    if (!tab || sourcesRef.current.get(tabId)?.source !== source || row < 0 || row >= source.rowCount) {
      setToast('请选择数据库中已存在的行');
      return;
    }
    const request = ++referenceRequest.current;
    const target = { connId: tab.connId, database: tab.database, table: tab.tableName };
    const base = { tabId, row, source, target, options: null, error: null };
    setReferences(base);
    try {
      const ready = await ensureConnection(tab.connId);
      if (request !== referenceRequest.current) return;
      if (ready !== 'ready') throw new Error('连接不可用，无法查找引用关系');
      const relations = await backend.schemaGetReferencingForeignKeys(target);
      if (request !== referenceRequest.current) return;
      setReferences({ ...base, options: referencingRowOptions(relations, source, row) });
    } catch (err) {
      if (request === referenceRequest.current) {
        setReferences({ ...base, error: err instanceof Error ? err.message : String(err) });
      }
    }
  }, [ws, ensureConnection, closeReferences, backend, setToast]);

  const openReferencingRows = async (option: ReferencingRowOption) => {
    if (!references || !option.filter) return;
    const { connId } = references.target;
    const { database, table } = option.relation;
    const request = ++referenceRequest.current;
    setReferences({ ...references, options: null });
    try {
      const bundle = await backend.schemaGetTable(connId, database, table, { scope: 'table' });
      if (request !== referenceRequest.current) return;
      if (hiddenViewError(bundle.table, option.filter, [])) throw new Error('引用字段是隐藏列，无法在网格中筛选');
      closeReferences();
      // 已打开的子表可能仍显示上一次的条件。新结果就绪后才激活，避免多出一次历史跳转。
      const { id } = ws.openTable(connId, database, bundle.table, { activate: false });
      const rows = await loadTable(id, { connId, database, tableName: table, table: bundle.table },
        { keepSort: true, sorts: [], filter: option.filter });
      if (rows === null || !ws.getTable(id)) return;
      ws.activate(id);
      setToast(rows === 0 ? '未找到引用此行的记录' : '已打开引用表 ' + database + '.' + table);
    } catch (err) {
      if (request === referenceRequest.current) {
        setReferences({ ...references, error: err instanceof Error ? err.message : String(err) });
      }
    }
  };

  const onFollowForeignKey = useCallback(
    (tabId: string, fk: GridForeignKey, _row: number, value: string | null) => {
      const tab = ws.getTable(tabId);
      if (!tab) return;
      if (value === null) {
        setToast('本格是 NULL，没有可跳转的引用行');
        return;
      }
      void (async () => {
        try {
          // 引用表可能跨库；确保会话可用（与开表入口同一套握手回环）
          const ensure = await ensureConnection(tab.connId);
          if (ensure !== 'ready') return;
          const bundle = await backend.schemaGetTable(tab.connId, fk.referencedDatabase, fk.referencedTable);
          if (hiddenGridColumn(bundle.table, fk.referencedColumn)) return setToast('引用字段是隐藏列，无法在网格中筛选');
          // 复用既有 tab 也要重拉：跳转的意义就是「带上引用列 = 本格值这个筛选」，
          // 沿用 tab 里的旧筛选会跳到错误的行集（所以不看 needsLoad，一律 loadTable）
          const { id } = ws.openTable(tab.connId, fk.referencedDatabase, bundle.table, { activate: false });
          // 按引用列 = 本格值筛选，直接定位到那一行（值走 ? 参数，防注入不破）
          const filter: FilterModel = {
            groups: [{ id: 'g1', logic: 'AND', conditions: [{ ...filterByCellValue(fk.referencedColumn, value), exactValue: 'literal' }] }],
          };
          // 🔴 用 loadTable 的返回值判断命中，不读 sources/ws ——
          //    那两处要等 React 重渲染才更新，await 之后立刻读会拿到旧值
          //    （会把「刚打开的表」误判成 0 行 → 误报"引用行不存在"）。
          const hit = await loadTable(
            id,
            { connId: tab.connId, database: fk.referencedDatabase, tableName: fk.referencedTable, table: bundle.table },
            { keepSort: true, sorts: [], filter },
          );
          // 命中 0 行要给明确提示 —— 静默打开一张空表是最坏的体验
          if (hit === null || !ws.getTable(id)) return;
          ws.activate(id);
          setToast(
            hit === 0
              ? `引用行不存在：${fk.referencedTable}.${fk.referencedColumn} = ${value}（可能已被删除）`
              : `已跳转到 ${fk.referencedTable}.${fk.referencedColumn} = ${value}`,
          );
        } catch (e) {
          setToast(`跳转失败：${e instanceof Error ? e.message : String(e)}`);
        }
      })();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ws, ensureConnection, loadTable],
  );

  /**
   * V9：外键候选值下拉。
   * 🔴 LIMIT 在主进程/驱动层钳制（≤500），渲染层不传大数、绝不全表扫描。
   */
  const onLookupForeignKeyValues = useCallback(
    async (tabId: string, fk: GridForeignKey, keyword: string | null) => {
      const tab = ws.getTable(tabId);
      if (!tab) return null;
      // 复用已知目录或已开表的结构，不为每次输入额外发起查询。
      const catalog = schemas[tab.connId]?.find(db => db.name === fk.referencedDatabase)?.tables
        .find(t => t.name === fk.referencedTable && (t.kind === 'table' || t.kind === 'view'));
      const opened = tabsRef.current.find((t): t is TableTabState => t.kind === 'table' && t.connId === tab.connId &&
        t.database === fk.referencedDatabase && t.tableName === fk.referencedTable);
      if ([catalog, opened?.catalogTable].some(t => hiddenGridColumn(t, fk.referencedColumn) ||
          (fk.displayColumn && hiddenGridColumn(t, fk.displayColumn)))) {
        throw new Error('引用字段是隐藏列，无可用候选值，请手动输入');
      }
      try {
        return await backend.schemaGetReferencedValues({
          connId: tab.connId,
          database: fk.referencedDatabase,
          table: fk.referencedTable,
          valueColumn: fk.referencedColumn,
          displayColumn: fk.displayColumn,
          keyword,
          limit: 200,
        });
      } catch {
        // 下拉拿不到候选值时返回 null：组件会显示原因并保留手输能力
        return null;
      }
    },
    [ws, schemas],
  );

  // ---- T38：未保存改动的 undo/redo（每张表一个栈，宿主持有） ----
  /**
   * 为什么栈放宿主而不是网格：改动的入口有五处（单元格、批量条、复制行、
   * 空白行、清除本格），全部落在 `GridDataSource.dirty` 上。栈跟着 source 走，
   * 任何入口只要 push 一条就能被撤销 —— 入口各自维护必然漏。
   *
   * 边界：**保存成功后清栈**（那些值已经进库，撤销它没有语义）；
   *      重载 discard 时也清（草稿已丢，历史跟着无效）。
   */
  const historyFor = useCallback((tabId: string): EditHistory => {
    let h = editHistoryRef.current.get(tabId);
    if (!h) {
      h = new EditHistory();
      editHistoryRef.current.set(tabId, h);
    }
    return h;
  }, []);
  /** 回放一组状态到 source（撤销与重做共用，方向由调用方给） */
  const applyEntry = useCallback(
    (source: GridDataSource, entry: EditEntry, direction: 'undo' | 'redo') => {
      applyEditEntry(entry, direction, source);
    },
    [],
  );
  const undoEdit = useCallback(
    (tabId: string) => {
      const source = sourcesRef.current.get(tabId)?.source;
      const h = editHistoryRef.current.get(tabId);
      if (!source || !h) return;
      const entry = h.undo();
      if (!entry) return;
      applyEntry(source, entry, 'undo');
      ws.patchTable(tabId, { dirtyCount: source.dirtyCount });
      rerender();
      setToast(`已撤销：${entry.label}`);
    },
    [applyEntry, rerender, setToast, ws],
  );
  const redoEdit = useCallback(
    (tabId: string) => {
      const source = sourcesRef.current.get(tabId)?.source;
      const h = editHistoryRef.current.get(tabId);
      if (!source || !h) return;
      const entry = h.redo();
      if (!entry) return;
      applyEntry(source, entry, 'redo');
      ws.patchTable(tabId, { dirtyCount: source.dirtyCount });
      rerender();
      setToast(`已重做：${entry.label}`);
    },
    [applyEntry, rerender, setToast, ws],
  );

  const tablePaneHandlers = useMemo<TablePaneHandlers>(
    () => ({
      onSortChange,
      onCellEdited: (tabId, source, row, col, value, valueKind) => {
        const current = currentEditTable(tabId, source);
        if (!current) return;
        if (current.table.postgres) {
          if (readOnlyConns[current.connId] || pgCatalogRef.current[current.connId]?.activeDatabase !== current.database ||
            !isEditable(current.table) || valueKind === 'sql-expr' || !canWritePgCell(current.table, col, row >= source.rowCount)) {
            setToast('该字段当前不可写，PostgreSQL 网格仅支持绑定字面值');
            return;
          }
        }
        historyFor(tabId).push({
          label: '编辑单元格',
          changes: [applyCellDraft(source, current.table.columns[col], row, col, value, valueKind)],
        });
        ws.patchTable(tabId, { dirtyCount: source.dirtyCount });
        rerender();
      },
      onSave: onRequestSave,
      onCellActivated: (tabId, row, col) => {
        if (tabId !== visibleTableIdRef.current || tabId !== openTab?.id) return;
        const s = openTab ? sources.get(openTab.id) : null;
        if (!s || !openTab) return;
        setCell({
          row,
          col,
          column: openTab.table.columns[col]?.name ?? '',
          value: s.raw(row, col),
        });
      },
      /**
       * 缺陷 5：查看完整值 → 弹窗。
       *
       * 🔴 按 tabId 取该 pane 自己的 source 与 table，**不能用 openTab**：
       *    onCellActivated 用 openTab 是既有实现的历史包袱（激活 pane 才有意义），
       *    但右键菜单可能落在非激活 pane 上（多标签常挂 DOM）。用错 tab 的表现是
       *    「弹窗里显示的是另一张表的值」—— 比不弹更糟。
       *
       * T31：value 仍传 source.raw 的库中原值；脏格的待提交值另走 pending。
       *    两者必须分开传 —— dirty 格的合法值是 string|null（null = 写 SQL NULL），
       *    合在 value 里就没法区分「待写 NULL」与「没有修改」。
       *    🔴 必须读弹窗打开那一刻的现场（source.isDirty / source.value），
       *    不能读 state 快照：弹窗存的是快照，网格脏格此后可能被清除/再改。
       *    这里把 dirty 读法封在 pending 里，CellValueModal 只消费不判定。
       */
      onInspectCell: (tabId, row, col, value) => {
        const t = ws.getTable(tabId);
        if (!t) return;
        const s = sources.get(tabId) ?? null;
        // T31：只读表 / 结果网格没有脏格概念 → pending 传 undefined（弹窗如实说「未提供」）
        const dirty = s ? s.isDirty(row, col) : false;
        setCellModal({
          tabId,
          source: s,
          row,
          col,
          column: t.table.columns[col]?.name ?? '',
          value,
          table: t.table,
          database: t.database,
          // T31：脏格才有待提交值；provided: false 走「宿主未提供」分支（诚实降级）
          pending: s && dirty ? { value: s.value(row, col) as string | null, provided: true } : undefined,
          // T32：可写表才给编辑入口（只读连接 / 无定位键的表都不给 —— 不做假 UI）
          editable: !t.staleSchema && isEditable(t.table) && !readOnlyConns[t.connId] &&
            (!t.table.postgres || (pgCatalogRef.current[t.connId]?.activeDatabase === t.database &&
              canWritePgCell(t.table, col, !!s && row >= s.rowCount))),
        });
      },
      // F5：选中统计 → 状态栏（仅激活 pane 回报，见 TablePane 侧实现）
      onSelectionSummary: (tabId, summary) => {
        const visibleId = visibleTableIdRef.current;
        setSelectionSummary(previous => nextSelectionSummary(previous, visibleId, tabId, summary));
      },
      onGridNavigate: tabId => {
        if (tabId === visibleTableIdRef.current) setPreferGridDetail(true);
      },
      // 焦点格也会因加载或尺寸变化自动回报，只更新位置，不能替代用户选择详情来源。
      onActiveCellChange: (tabId, cell) => {
        setActiveCellByTab((prev) => {
          if (cell === null) {
            if (!(tabId in prev)) return prev;
            const next = { ...prev };
            delete next[tabId];
            return next;
          }
          const cur = prev[tabId];
          if (cur && cur.row === cell.row && cur.col === cell.col) return prev;
          return { ...prev, [tabId]: cell };
        });
      },
      onCellCleared: (tabId, s, row, col) => {
        const entry = revertPendingChange(s, { tabId, row, col });
        if (entry) historyFor(tabId).push(entry);
        ws.patchTable(tabId, { dirtyCount: s.dirtyCount });
        rerender();
      },
      // A4：⌘D 复制行 → 追加脏行（落库走保存预演）
      onDuplicateRow,
      // T19：新增空白行（工具栏 / 数据菜单 / 行号右键共用）
      onAddBlankRow,
      // A22：右键快速筛选
      onQuickFilter,
      /**
       * T24/T26：条件条 / 列头快筛对**已生效模型**的修改入口。
       *
       * 与弹窗的草稿（filterDraft）不同：这里拿到的是「追加/删除后的完整模型」，
       * 直接进 loadTable 生效 —— 条件条承诺「不持有状态」，宿主这里就是唯一真值。
       * note 是给用户的一句话说明（删了哪条 / 忽略了什么），由 toast 说出 ——
       * 「绝不静默少给」不能只写在返回值里。
       */
      onFilterChange: (tabId, next, note) => {
        const t = ws.getTable(tabId);
        if (!t) return;
        reloadWithFilterNotice(t, next, note);
      },
      onOpenFilterBuilder: (tab, draft, conditionId) => {
        if (filterTabId) return false;
        const current = ws.getTable(tab.id);
        if (!current || visibleTableIdRef.current !== tab.id || current.loading || current.staleSchema ||
            current.loadError !== tab.loadError ||
            current.filter !== tab.filter || current.table !== tab.table || current.payload !== tab.payload ||
            (current.pg && pgCatalogRef.current[current.connId]?.activeDatabase !== current.database)) {
          setToast('当前表或筛选条件已变化，请重新打开筛选器');
          return false;
        }
        beginFilterDraft(tab.id, draft, conditionId);
        return true;
      },
      // V1：⌘V 粘贴（从网格焦点格落点对齐）
      onPaste: (tabId, s, anchor) => void onPasteRows(tabId, anchor, s),
      // V2：⌘⌫ 删除选中行（走 buildMutationPlan 的 deletes + 保存预演）
      onDeleteRows,
      // V13：批量编辑条 Apply/Discard
      onBatchEdit,
      onBatchDiscard,
      // V9：外键跳转与候选值
      onFindReferencingRows,
      onFollowForeignKey,
      onLookupForeignKeyValues,
      // P1-9 / P2-18a/b：网格的一句话反馈（只读拒绝、跳转超界、复制失败…）
      onNotice: (_tabId, msg) => setToast(msg),
      // P0-1：导出快照注册（网格挂载时交来「读当前快照」的函数）
      onExportSnapshot: registerExportSnapshot,
      // 0.10.0 P1-04：结构页「设计」→ 既有表设计器
      onOpenDesigner: (tabId) => {
        const t = ws.getTable(tabId);
        if (!t) return;
        setDesigner({ mode: 'edit', database: t.database, table: t.table, connId: t.connId });
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [beginFilterDraft, filterTabId, pgCatalogRef, setToast, onSortChange, onRequestSave, currentEditTable, openTab, sources, ws, onDuplicateRow, onAddBlankRow, onQuickFilter, reloadWithFilterNotice, onPasteRows, onDeleteRows, onBatchEdit, onBatchDiscard, onFindReferencingRows, onFollowForeignKey, onLookupForeignKeyValues, readOnlyConns, registerExportSnapshot],
  );

  const onCellModalCommitDraft = useCallback((text: string | null) => {
    if (!cellModal) return;
    const { tabId, source, row, col } = cellModal;
    const tab = ws.getTable(tabId);
    if (!source || !tab?.payload || tab.staleSchema || source.reader.payload !== tab.payload) {
      setToast('表数据已变化，请关闭弹窗并重新打开该单元格');
      return;
    }
    if (readOnlyConns[tab.connId] || !isEditable(tab.table)) {
      setToast('当前表无法编辑');
      return;
    }
    tablePaneHandlers.onCellEdited(tabId, source, row, col, text, 'literal');
  }, [cellModal, ws, readOnlyConns, tablePaneHandlers, setToast]);

  /**
   * 0.10.0 P2-09：窗口级拖拽。
   *
   * 只处理 Files（标签页拖拽是 text/plain，不受影响）：
   *  - .sql → 新查询标签，**不自动执行**（与「打开文件」按钮同语义）
   *  - .csv/.tsv/.xlsx/.json → 当前表导入向导，路径预选
   */
  const handleDroppedFile = useCallback(
    async (file: File) => {
      const name = file.name.toLowerCase();
      const path =
        window.dbStudio?.pathForFile?.(file) ||
        (file as File & { path?: string }).path ||
        '';
      if (name.endsWith('.sql')) {
        try {
          const text = path ? (await backend.sqlFileRead(path)).text : await file.text();
          newBoundQuery(sqlConnId, activeTab?.kind === 'query' ? activeTab.database : openTab?.database ?? null, text, activeTab?.kind === 'query' ? activeTab.pg?.schema : undefined);
          setToast(`已打开 ${file.name}（未执行）`);
        } catch (e) {
          setToast(`打开 SQL 文件失败：${e instanceof Error ? e.message : String(e)}`);
        }
        return;
      }
      if (/\.(csv|tsv|xlsx|json)$/.test(name)) {
        if (!openTab) {
          setToast('先打开要导入的表，再拖入 CSV/Excel/JSON 文件');
          return;
        }
        if (openTab.table.postgres) {
          setToast('PostgreSQL 暂不支持导入数据文件');
          return;
        }
        if (!path) {
          setToast('读不到文件路径：请用「导入」按钮选择文件');
          return;
        }
        setImportTarget({ connId: openTab.connId, database: openTab.database, table: openTab.table, filePath: path });
        return;
      }
      setToast('只支持 .sql 查询文件，或 .csv/.tsv/.xlsx/.json 数据文件');
    },
    [backend, openTab, setToast, sqlConnId, activeTab, newBoundQuery],
  );

  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean => Array.from(e.dataTransfer?.types ?? []).includes('Files');
    const onDragOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
      setDragActive(true);
    };
    const onDragLeave = (e: DragEvent) => {
      if (e.relatedTarget === null) setDragActive(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragActive(false);
      const file = e.dataTransfer?.files?.[0];
      if (file && !documentTab) void handleDroppedFile(file);
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [handleDroppedFile, documentTab]);

  // ---- 连接编辑器（§6.1）----
  const closeEditor = useCallback(() => setEditorState('closed'), []);

  const editorTarget = useMemo(
    () => (typeof editorState === 'object' && 'config' in editorState ? editorState.config : null),
    [editorState],
  );
  const editorSeedUrl = typeof editorState === 'object' && 'seedUrl' in editorState ? editorState.seedUrl : null;

  /** P1-8：非空 = 创建副本模式（保存为一条新连接，密文沿用源连接） */
  const editorDuplicateOf = useMemo(
    () => (typeof editorState === 'object' && 'config' in editorState ? editorState.duplicateOf : null),
    [editorState],
  );

  /** 保存后重新拉列表 —— 否则用户看不到刚建的连接 */
  const reloadConnections = useCallback(async () => {
    const r = await backend.connList();
    setConnections(r.connections);
    setConnStates(r.states);
    setSchemas(r.schemas);
    setCaptureTimes(r.capturedAt ?? {});
  }, []);

  const onSaveConnection: ConnectionEditorProps['onSave'] = useCallback(
    async (input) => {
      const previous = connectionsRef.current.find(c => c.id === input.config.id);
      const changingTarget = previous && !input.copySecretsFrom && connectionTargetChanged(previous, input.config);
      // 目标切换会让编辑依据失效。显式关闭标签后才能迁移，同名库表也不自动复用。
      if (changingTarget && tabsRef.current.some(tab => tab.connId === previous.id)) {
        throw new Error('连接目标已改变，请先处理未保存改动，并关闭此连接的所有标签后重试');
      }
      const saved = await backend.connSave(input);
      if (changingTarget) {
        invalidatePgCatalog(saved.id);
        invalidateMongoCatalog(saved.id);
        setFkCache(cache => Object.fromEntries(Object.entries(cache).filter(([k]) => !k.startsWith(saved.id + ':'))));
        setActiveKey(null);
      }
      const r = await backend.connList();
      connectionsRef.current = r.connections;
      setConnections(r.connections);
      setConnStates(r.states);
      setSchemas(r.schemas);
      setCaptureTimes(r.capturedAt ?? {});

      // 保存可能创建多级分组，展开每一级才能显示连接。
      const roots = buildTree({ connections: r.connections });
      setExpanded((prev) => expandAncestors(prev, roots, `conn:${saved.id}`));

      const downgraded = (input.password && !input.promptEveryTime && saved.promptEveryTime) ||
        ((input.sshPassword || input.passphrase) && saved.ssh.enabled && saved.ssh.promptEveryTime);
      setToast(downgraded ? '系统加密不可用，未保存的凭据改为每次手输' : input.config.id ? '连接已保存' : '连接已创建');
      // 返回保存后的配置（含主进程生成的 id）：连接编辑器「保存并连接」要用它发起握手
      return saved;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [invalidatePgCatalog, invalidateMongoCatalog],
  );

  const onTestConnection: ConnectionEditorProps['onTest'] = useCallback(
    async (input) => backend.connTest(input),
    [],
  );

  const onPickPrivateKey = useCallback(async () => {
    try {
      return await backend.pickPrivateKey();
    } catch (e) {
      setToast(`选择私钥失败：${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }, []);

  /** 断开：本地立即置为 closed（主进程推送通道未订阅，不能等它） */
  const onDisconnectNode = useCallback(async (cfg: ConnectionConfig) => {
    try {
      await backend.connDisconnect(cfg.id);
    } catch (e) {
      setToast(`断开失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    setConnStates((s) => ({ ...s, [cfg.id]: { state: 'closed', lastError: null } }));
    setToast(`已断开 ${cfg.name}`);
  }, []);

  /**
   * 树上的连接意图入口。语义反转是 2026-09-26 真机抓到的头号缺陷：
   * 之前 live=true（已连接）反而去 connect、未连接反而去 disconnect，
   * 结果"双击连接永远连不上"，新用户第一次用就卡死在第一步。
   */
  const onToggleConnectionNode = useCallback(
    (cfg: ConnectionConfig, live: boolean) => {
      if (live) void onDisconnectNode(cfg);
      else void onConnectNode(cfg);
    },
    [onConnectNode, onDisconnectNode],
  );

  /** 0.11.0 FX-03：通用确认框（替代 window.confirm；见 ui/ConfirmDialog.tsx 头注红线） */
  const { confirm, dialog: confirmDialog } = useConfirm();

  /** 删除连接：不可逆动作，先确认（生产红标连接依旧要求先摘标签） */
  const onDeleteConnection = useCallback(
    async (cfg: ConnectionConfig) => {
      const documentTabs = tabsRef.current.filter((tab) => isDocumentTab(tab) && tab.connId === cfg.id);
      if (blockDirtyDdl(documentTabs)) return;
      if (cfg.colorTag === 'red') {
        setToast('生产连接删除需再次确认：请先把颜色标签改为非红色');
        return;
      }
      // 0.11.0 FX-03：原生 window.confirm → 项目对话框。
      // 调用点不会并发（用户点一下删一个连接），满足 useConfirm 的单槽位前提。
      const ok = await confirm({
        title: '删除连接',
        message: `确定删除连接「${cfg.name}」吗？\n该操作不可恢复（不影响数据库本身）。`,
        confirmLabel: '删除',
        danger: true,
      });
      if (!ok) return;
      await backend.connDelete(cfg.id);
      for (const tab of documentTabs) ws.closeTab(tab.id);
      if (cfg.type === 'mongodb') invalidateMongoCatalog(cfg.id);
      if (cfg.type === 'redis') setRedisVisits((visits) => Object.fromEntries(Object.entries(visits).filter(([id]) => id !== cfg.id)));
      await reloadConnections();
      setToast(`已删除连接 ${cfg.name}`);
    },
    [reloadConnections, confirm, blockDirtyDdl, ws.closeTab, invalidateMongoCatalog],
  );

  /**
   * 刷新表结构：对所有活连接 schemaRefresh（设计器外改库后让树跟上）。
   */
  const onRefreshSchemas = useCallback(async () => {
    const live = connections
      .filter((c) => {
        if (!supportsSql(c)) return false;
        const st = connStates[c.id]?.state;
        return st === 'connected' || st === 'busy';
      });
    if (live.length === 0) {
      setToast('没有已连接的连接，先双击或单击连接节点');
      return;
    }
    try {
      await Promise.all(live.map(async (connection) => {
        if (connection.type === 'postgresql') await refreshPgCatalog(connection.id, true);
        else updateSchema(connection.id, await backend.schemaRefresh(connection.id));
      }));
      setToast(`已刷新 ${live.length} 个连接的表结构`);
    } catch (e) {
      setToast(`刷新失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [connections, connStates, refreshPgCatalog]);

  /** 单连接 schema 刷新（树右键「刷新」）。返回是否真的刷新成功 —— DDL 调用方据此分文案 */
  const pendingRevealRef = useRef<string | null>(null);
  const onRefreshConnSchema = useCallback(async (connId: string): Promise<boolean> => {
    try {
      if (connectionsRef.current.find((c) => c.id === connId)?.type === 'postgresql') await refreshPgCatalog(connId, true);
      else updateSchema(connId, await backend.schemaRefresh(connId));
      setToast('已刷新表结构');
      return true;
    } catch (e) {
      /**
       * 🔴 不能再「吞」这个异常：DDL 调用方必须能区分
       *    「DDL 失败」与「DDL 已执行、只是刷新失败」。
       *    旧实现在 catch 里仅 toast 且正常 resolve，于是建库/改名/维护在
       *    刷新失败时照样报「已创建」，树还是旧的；pendingRevealRef 也永远
       *    留着，等下一次树变化时把用户莫名其妙定位到别处。
       */
      pendingRevealRef.current = null;
      setToast(`刷新失败：${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }, [refreshPgCatalog]);

  /** DDL 回执统一口径：DDL 已执行但刷新失败时如实说明，不冒充全成功 */
  const withRefreshNote = (text: string, refreshed: boolean) =>
    refreshed ? text : `${text}（表结构刷新失败，请在连接节点右键「刷新」重试）`;

  /**
   * 0.7.3（P0-19）：DDL 完成后「展开并定位」到目标节点。
   *
   * 🔴 为什么不能就地 setExpanded：`onRefreshConnSchema` 只是把新结构写进 schemas，
   *    `treeRoots` 要到下一次渲染才包含新库。此刻拿旧树去 `expandAncestors` 找不到节点，
   *    等于什么都没展开（用户看到「创建成功」但树上没反应）。
   *    所以这里只登记意图，由下面的 effect 在树跟上之后执行一次。
   *    ref 声明已上移到 onRefreshConnSchema 之前 —— 刷新失败时要就地清掉它。
   */
  useEffect(() => {
    const key = pendingRevealRef.current;
    if (!key) return;
    if (!findTreeNode(treeRoots, key)) return; // 树还没跟上（schema 推送未到）→ 等下一次
    pendingRevealRef.current = null;
    setActiveKey(key);
    setObScopeKey(key);
    setExpanded((prev) => expandAncestors(prev, treeRoots, key));
  }, [treeRoots]);

  // ---- 0.7.3 P0-19：新建数据库 ----
  /**
   * 对话框上下文。`existing` 取自**已加载的 schema**：它是重名判定的唯一依据
   * （服务端仍会再判一次，这里只是让用户在点确认前就知道重名）。
   */
  const [dbCreate, setDbCreate] = useState<{
    connId: string;
    connName: string;
    existing: string[];
    defaultCharset: string;
    defaultCollation: string;
  } | null>(null);
  const [dbCreateBusy, setDbCreateBusy] = useState(false);
  const [dbCreateError, setDbCreateError] = useState<string | null>(null);

  /**
   * 打开「新建数据库」对话框。
   *
   * 三道前置：只读连接直接拒（写了也是被主进程拦）、连接先握手（DDL 要有活会话）、
   */
  const openCreateDb = useCallback(
    async (connId: string) => {
      const cfg = connections.find((c) => c.id === connId);
      if (!cfg) {
        setToast('该连接已不存在（可能刚被删除）');
        return;
      }
      if (!supportsDatabaseCreation(cfg)) {
        setToast('当前连接不支持新建数据库');
        return;
      }
      if (cfg.readOnly) {
        setToast('该连接已标记为只读，不允许建库（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      const ensure = await ensureConnection(connId);
      if (ensure === 'failed') {
        setToast('连接未建立，无法建库（左树单击连接节点重试）');
        return;
      }
      // 字符集/排序规则默认跟随**该实例已有库的第一个** —— 新库与既有库保持一致，
      // 比写死 utf8mb4 更贴近真实环境（有的实例整体是 latin1）
      const dbs = schemas[connId] ?? [];
      const first = dbs.find((d) => d.charset);
      const charset = first?.charset ?? 'utf8mb4';
      setDbCreateError(null);
      setDbCreate({
        connId,
        connName: cfg.name,
        existing: dbs.map((d) => d.name),
        defaultCharset: charset,
        defaultCollation: first?.collation ?? defaultCollationOf(charset),
      });
    },
    [connections, ensureConnection, schemas],
  );

  /** 执行 CREATE DATABASE（对话框点「创建」） */
  const submitCreateDb = useCallback(
    async (v: { name: string; charset: string; collation: string }) => {
      if (!dbCreate) return;
      const { connId } = dbCreate;
      let sql: string;
      try {
        sql = buildCreateDatabaseSql(v);
      } catch (e) {
        setDbCreateError(e instanceof Error ? e.message : String(e));
        return;
      }
      setDbCreateBusy(true);
      setDbCreateError(null);
      try {
        /**
         * 🔴 `database: ''`：CREATE DATABASE 没有库上下文，传空串让主进程跳过 `USE`。
         *    传一个不相干的库名虽然也能执行，但会把会话的默认库改掉（副作用）。
         */
        await backend.mutationApply({
          connId,
          database: '',
          statements: [{ sql, params: [] }],
          mode: 'ddl',
        });
        setDbCreate(null);
        /**
         * 🔴 两件事的顺序都不能动：
         *  1. 登记定位意图必须**在刷新之前** —— `onRefreshConnSchema` 内部 setSchemas
         *     会触发一次重渲染，那个 effect（依赖 treeRoots）就在那一刻跑；先 await
         *     再登记的话 effect 已经带着空 key 跑完了，之后不再跑 → 树永远不展开。
         *  2. 成功回执必须**在刷新之后** —— `onRefreshConnSchema` 自己会 toast
         *     「已刷新表结构」，先报结果会被它盖掉（用户只看到"刷新了"，不知道库建成了）。
         */
        pendingRevealRef.current = `db:${connId}:${v.name}`;
        const refreshed = await onRefreshConnSchema(connId);
        setToast(withRefreshNote(`已创建数据库 ${v.name}`, refreshed));
      } catch (e) {
        // 失败不关弹窗：用户填的字符集/名字要留着，服务端原文贴在框里
        setDbCreateError(e instanceof Error ? e.message : String(e));
      } finally {
        setDbCreateBusy(false);
      }
    },
    [dbCreate, onRefreshConnSchema],
  );

  /**
   * 0.7.3（P0-20）：删除数据库。
   *
   * 🔴 **必须走危险第三层**（输库名），而且**无条件**——不像删表只在生产环境才输名。
   *    删库是不可逆的范围最大操作，Navicat 也是无条件输名；生产红标则由 confirmDanger
   *    自动升级标题与红标。
   * 🔴 `database: ''` 同样是为了不 `USE` 这个即将被删的库。
   */
  const onDropDatabase = useCallback(
    async (connId: string, database: string) => {
      if (connections.some((c) => c.id === connId && c.readOnly === true)) {
        setToast('该连接已标记为只读，不允许删除数据库（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      let sql: string;
      try {
        sql = buildDropDatabaseSql(database);
      } catch (e) {
        setToast(`无法构造删除语句：${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      const isProduction = connections.find((c) => c.id === connId)?.colorTag === 'red';
      const affected = ws.tabs.filter((t) => !isDocumentTab(t) && t.connId === connId && t.database === database);
      if (blockDirtyDdl(affected)) return;
      const tabsInDb = affected.length;
      const confirmed = await confirmDanger(connId, {
        title: isProduction ? '生产环境危险操作' : '删除数据库',
        statements: [sql],
        reason:
          `将删除数据库 ${database} 及其下全部表、视图、例程与数据，无法自动恢复。` +
          (tabsInDb > 0 ? `将同时关闭该库上的 ${tabsInDb} 个标签。` : ''),
        // 无条件输库名（比删表更严格：删表只在生产环境要求输名）
        requireText: database,
      });
      if (!confirmed) {
        setToast('已取消执行');
        return;
      }
      try {
        await backend.mutationApply({ connId, database: '', statements: [{ sql, params: [] }], mode: 'ddl' });
        /**
         * 🔴 回执必须放在刷新**之后**：`onRefreshConnSchema` 自己会 `setToast('已刷新
         * 表结构')`，先报「已删除数据库 X」会被它当场盖掉（真机 e2e 抓到，用户看到
         * 的是一条与操作无关的刷新提示）。
         */
        const refreshed = await onRefreshConnSchema(connId);
        setToast(withRefreshNote(`已删除数据库 ${database}`, refreshed));
        // 该库上的标签全部关闭 —— 它们指向的对象已经不存在，留着只会每点必报错
        requestCloseTabs(affected.map((t) => t.id));
        // 选中项指向已消失的库时清掉，避免详情面板/工具条拿着死 key
        setActiveKey((prev) => (prev?.startsWith(`db:${connId}:${database}`) || prev?.startsWith(`kind:${connId}:${database}:`) || prev?.startsWith(`obj:${connId}:${database}:`) ? null : prev));
        setObScopeKey((prev) => (prev === `db:${connId}:${database}` || prev?.startsWith(`kind:${connId}:${database}:`) ? null : prev));
      } catch (e) {
        setToast(`删除数据库失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [connections, confirmDanger, ws, onRefreshConnSchema, blockDirtyDdl, requestCloseTabs],
  );

  // ---- 0.7.3 P1-22：重命名表（RENAME TABLE） ----
  const [renameTable, setRenameTable] = useState<{ connId: string; database: string; table: TableMeta } | null>(null);

  /**
   * 提交重命名。
   *
   * 三条纪律：
   *  1. 走**同一条** DDL 通道（`mode: 'ddl'`）—— RENAME 是 DDL，不属于网格写语句；
   *  2. 旧表标签**关掉**：它记着旧表名，留着每点必 `doesn't exist`。不做"自动改名复用"
   *     是因为标签上还有筛选/排序/草稿，静默把它们挂到另一张表上更容易出事；
   *  3. 完成后展开定位到**新表**（用户下一步多半就是打开它）。
   */
  const submitRenameTable = useCallback(
    async (rawNewName: string) => {
      if (!renameTable) return;
      const { connId, database, table } = renameTable;
      if (connections.some((c) => c.id === connId && c.readOnly === true)) {
        setToast('该连接已标记为只读，不允许重命名表（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      const newName = rawNewName.trim();
      if (newName === table.name) {
        setRenameTable(null);
        setToast('表名未变化');
        return;
      }
      const affected = ws.tabs.filter((t) =>
        t.kind === 'table' && t.connId === connId && t.database === database && t.tableName === table.name);
      if (blockDirtyDdl(affected)) {
        setRenameTable(null);
        return;
      }
      let sql: string;
      try {
        sql = buildRenameTableSql(database, table.name, newName);
      } catch (e) {
        setToast(`无法构造重命名语句：${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      try {
        await backend.mutationApply({
          connId, database, statements: [{ sql, params: [] }], mode: 'ddl',
          tableDdl: { action: 'rename', table, newName },
        });
        setRenameTable(null);
        // 登记在刷新之前（同 submitCreateDb 的说明）；回执在刷新之后再说，否则被"已刷新"盖掉
        pendingRevealRef.current = `obj:${connId}:${database}:${newName}`;
        const refreshed = await onRefreshConnSchema(connId);
        setToast(withRefreshNote(`已把 ${database}.${table.name} 重命名为 ${newName}`, refreshed));
        requestCloseTabs(affected.map((t) => t.id));
      } catch (e) {
        // 失败保留对话框：用户改的名字不该丢，服务端原文（如「已存在」）由 toast 报出
        setToast(`重命名失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [renameTable, connections, ws, onRefreshConnSchema, blockDirtyDdl, requestCloseTabs],
  );

  /**
   * 0.7.3（P2-27）：表维护（优化 / 分析 / 检查）。
   *
   * 审计口径：这三条是**安全操作**（不改行数据），所以不做危险确认 ——
   * 但必须把服务端回执如实报出来：ANALYZE 之后 `estimatedRows` 会变，
   * OPTIMIZE 在大表上可能跑几十秒。回一句「已优化」而不带结果等于让用户猜。
   */
  const onMaintainTable = useCallback(
    async (action: MaintenanceAction, connId: string, database: string, tableName: string) => {
      if (connections.some((c) => c.id === connId && c.readOnly === true)) {
        setToast('该连接已标记为只读，不执行维护命令（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      const label = MAINTENANCE_LABELS[action];
      let sql: string;
      try {
        sql = buildMaintenanceSql(database, tableName, action);
      } catch (e) {
        setToast(`无法构造${label}语句：${e instanceof Error ? e.message : String(e)}`);
        return;
      }
      setToast(`正在${label} ${database}.${tableName}…`);
      try {
        const r = await backend.mutationApply({
          connId,
          database,
          statements: [{ sql, params: [] }],
          mode: 'ddl',
        });
        /**
         * ANALYZE 会改统计信息（树的估算行数），刷新一次让数字跟上。
         * 🔴 必须 `await` 且放在回执**之前**：`onRefreshConnSchema` 自带
         *    `setToast('已刷新表结构')`，后发就把「优化表完成：…（回执 N 条 / X ms）」
         *    盖掉，用户看不到维护结果（真机 e2e 抓到）。
         */
        const refreshed = await onRefreshConnSchema(connId);
        setToast(withRefreshNote(`${label}完成：${database}.${tableName}（服务端回执 ${r.affected} 条结果，${r.elapsedMs} ms）`, refreshed));
      } catch (e) {
        setToast(`${label}失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [connections, onRefreshConnSchema],
  );

  // ---- 0.7.3 P2-28：复制表（结构 / 结构 + 数据） ----
  const [copyTable, setCopyTable] = useState<{ connId: string; database: string; table: TableMeta } | null>(null);
  const [copyBusy, setCopyBusy] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  /**
   * 执行复制。
   *
   * 🔴 两条语句**分开发**：`CREATE TABLE … LIKE` 属 DDL 白名单，`INSERT … SELECT`
   *    属写语句白名单 —— 混在一条里必被其中一套拒绝（既有缺陷的形态）。
   * 🔴 第一步成功、第二步失败时**不假装整体失败**：表已经建好了，用户需要知道
   *    「结构在、数据没进来」，否则他会以为什么都没发生再点一次（撞重名）。
   */
  const submitCopyTable = useCallback(
    async (v: { name: string; targetDatabase: string; withData: boolean }) => {
      if (!copyTable) return;
      const { connId, database, table } = copyTable;
      if (connections.some((c) => c.id === connId && c.readOnly === true)) {
        setToast('该连接已标记为只读，不允许复制表（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      const { name: newName, targetDatabase, withData } = v;
      const source = { table: structuredClone(table), sourceDatabase: database, newName, withData };
      let statements: string[];
      try {
        statements = buildCopyTableSql({
          database,
          table: table.name,
          columns: source.table.columns,
          newTable: newName,
          targetDatabase,
          withData,
        });
      } catch (e) {
        setCopyError(e instanceof Error ? e.message : String(e));
        return;
      }
      const [createSql, insertSql] = statements;
      setCopyBusy(true);
      setCopyError(null);
      try {
        await backend.mutationApply({
          connId,
          database: targetDatabase,
          statements: [{ sql: createSql, params: [] }],
          mode: 'ddl',
          tableDdl: { action: 'copy-create', ...source },
        });
      } catch (e) {
        setCopyError(e instanceof Error ? e.message : String(e));
        setCopyBusy(false);
        return;
      }
      if (insertSql) {
        try {
          await backend.mutationApply({
            connId,
            database: targetDatabase,
            statements: [{ sql: insertSql, params: [] }],
            mode: 'grid-write',
            tableDdl: { action: 'copy-data', ...source },
          });
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          setCopyError(`表结构已复制成功，但数据没进来：${msg}`);
          setCopyBusy(false);
          pendingRevealRef.current = `obj:${connId}:${targetDatabase}:${newName}`;
          await onRefreshConnSchema(connId);
          return;
        }
      }
      setCopyBusy(false);
      setCopyTable(null);
      // 登记在刷新之前、回执在刷新之后（同 submitCreateDb 的说明）
      pendingRevealRef.current = `obj:${connId}:${targetDatabase}:${newName}`;
      const refreshed = await onRefreshConnSchema(connId);
      setToast(
        withRefreshNote(
          `已复制 ${database}.${table.name} → ${targetDatabase}.${newName}${withData ? '（含数据）' : '（仅结构）'}`,
          refreshed,
        ),
      );
    },
    [copyTable, connections, onRefreshConnSchema],
  );

  // ---- 0.7.3 P2-29：分组管理（空分组 + 重命名） ----
  const [groupPrompt, setGroupPrompt] = useState<{ mode: 'create' | 'rename'; path: string } | null>(null);

  /** 空分组清单的唯一写入口（内存与 localStorage 一起改，避免两处不一致） */
  const commitEmptyGroups = useCallback((next: string[]) => {
    setEmptyGroups(next);
    saveEmptyGroups(next);
  }, []);

  /** 新建（子）分组：只落一条路径，不碰任何连接 */
  const submitCreateGroup = useCallback(
    (name: string) => {
      if (!groupPrompt) return;
      const full = childGroupPath(groupPrompt.path, name);
      const normalized = normalizeGroupPath(full);
      if (!normalized) {
        setToast('分组名不合法');
        return;
      }
      commitEmptyGroups(addEmptyGroup(emptyGroups, normalized));
      setGroupPrompt(null);
      // 建完就展开父分组，让新节点立刻可见（否则用户以为没建成）
      setExpanded((prev) => new Set(prev).add(`group:${groupPrompt.path}`));
      setToast(`已新建分组 ${normalized}`);
    },
    [groupPrompt, emptyGroups, commitEmptyGroups],
  );

  /**
   * 重命名分组 = 批量改该组连接的 `group` 字段（分组是派生结构，没有独立存储）。
   * 空分组清单也跟着改，否则旧路径会作为一个空壳留在树里。
   */
  const submitRenameGroup = useCallback(
    async (name: string) => {
      if (!groupPrompt) return;
      const from = groupPrompt.path;
      const parent = from.split('/').slice(0, -1).join('/');
      const to = normalizeGroupPath(childGroupPath(parent, name));
      if (!to || to === from) {
        setGroupPrompt(null);
        return;
      }
      const patch = renameGroupPatch(connections, from, to);
      let ok = 0;
      const failures: string[] = [];
      for (const p of patch) {
        const cfg = connections.find((c) => c.id === p.id);
        if (!cfg) continue;
        try {
          await backend.connSave({ config: { ...cfg, group: p.group } });
          ok += 1;
        } catch (e) {
          failures.push(`${cfg.name}：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      commitEmptyGroups(renameEmptyGroups(emptyGroups, from, to));
      setGroupPrompt(null);
      await reloadConnections();
      setExpanded((prev) => {
        const next = new Set(prev);
        next.delete(`group:${from}`);
        next.add(`group:${to}`);
        return next;
      });
      if (failures.length > 0) {
        setToast(`已重命名 ${ok} 个连接，${failures.length} 个失败（${failures.join('；')}）`);
      } else {
        setToast(`分组 ${from} 已重命名为 ${to}（${ok} 个连接）`);
      }
    },
    [groupPrompt, connections, emptyGroups, commitEmptyGroups, reloadConnections],
  );

  /**
   * 清空/删除表（树右键，Navicat 对应能力）。
   * 走与网格写操作完全相同的安全链路：confirmDanger（生产环境自动第三层输表名）
   * → mutationApply（主进程只读守卫再兜一次）。标识符转义走 core-sql-ident（红线 5）。
   */
  const onTableDestructive = useCallback(
    async (action: 'truncate' | 'drop', connId: string, database: string, table: TableMeta) => {
      // T14：只读连接不做 DDL。菜单项此时已禁用，这里是**其它路径**（工具栏/命令面板）的兜底。
      if (connections.some((c) => c.id === connId && c.readOnly === true)) {
        setToast('该连接已标记为只读，不允许执行 DDL（写语句会被主进程 AST 守卫拦截）');
        return;
      }
      const affected = ws.tabs.filter((t): t is TableTabState =>
        t.kind === 'table' && t.connId === connId && t.database === database && t.tableName === table.name);
      if (blockDirtyDdl(affected)) return;
      const qualified = quoteQualified([database, table.name]);
      const sql = action === 'truncate' ? `TRUNCATE TABLE ${qualified}` : `DROP TABLE ${qualified}`;
      const isProduction = connections.find((c) => c.id === connId)?.colorTag === 'red';
      const confirmed = await confirmDanger(connId, {
        title: isProduction ? '生产环境危险操作' : action === 'drop' ? '删除表' : '清空表',
        statements: [sql],
        reason:
          action === 'drop'
            ? '删除表将连同表结构与全部数据一起移除，无法自动恢复'
            : '清空表将删除全部数据行（表结构保留），无法自动恢复',
        requireText: isProduction ? table.name : null,
      });
      if (!confirmed) {
        setToast('已取消执行');
        return;
      }
      try {
        // T08：DDL 入口 —— 走 DDL 白名单，不走网格写语句的表达式白名单
        // （否则 DROP TABLE 会被「只允许 insert/update/delete」误拒）
        await backend.mutationApply({
          connId, database, statements: [{ sql, params: [] }], mode: 'ddl', tableDdl: { action, table },
        });
        // 🔴 回执必须在 await 刷新「之后」：onRefreshConnSchema 自带「已刷新表结构」，
        //    旧的 setToast → void 刷新顺序会让删除结果被刷新提示盖掉（P0-3）。
        const refreshed = await onRefreshConnSchema(connId);
        setToast(
          withRefreshNote(
            action === 'drop' ? `已删除表 ${database}.${table.name}` : `已清空表 ${database}.${table.name}`,
            refreshed,
          ),
        );
        if (action === 'drop') requestCloseTabs(affected.map((t) => t.id));
        else for (const t of affected) {
          void loadTable(t.id, { connId, database, tableName: table.name, table: t.table });
        }
      } catch (e) {
        setToast(`${action === 'drop' ? '删除表' : '清空表'}失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [connections, confirmDanger, ws, loadTable, onRefreshConnSchema, blockDirtyDdl, requestCloseTabs],
  );

  /** 复制文本到剪贴板 + toast（树右键「复制库名/表名」） */
  const copyText = useCallback(async (text: string) => {
    // 🔴 旧实现 `.catch(() => undefined)` 之后无条件报「已复制」：权限被拒、
    //    内容过大、无头环境没有 clipboard 时，用户粘贴到的是旧内容却毫不知情。
    //    失败必须如实说，并给一个能全选复制的退路。
    if (!navigator.clipboard?.writeText) {
      setManualCopy(text);
      setToast('复制失败：当前环境不支持剪贴板，请在弹窗中手动复制');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setToast(`已复制 ${text}`);
    } catch (e) {
      setManualCopy(text);
      setToast(`复制失败：${e instanceof Error ? e.message : String(e)}；请在弹窗中手动复制`);
    }
  }, []);
  useEscapeClose(() => setVisitMenu(false), visitMenu, '.modal-mask:has(> .visit-menu)');
  useEscapeClose(() => setManualCopy(null), manualCopy !== null, '[data-testid="manual-copy-modal"]');

  /**
   * 0.7.3（P1-21）：新建视图/过程/函数/触发器/事件 —— **模板方案**。
   *
   * 为什么不建专用设计器：这五类对象的语法各有方言差异（定义者、分隔符、
   * 触发器时机…），一个半吊子设计器只会生成跑不通的 DDL。给一段**单语句、
   * 改了就能执行**的模板，用户在自己的编辑器里改完按 ⌘R，比任何表单都准。
   *
   * 🔴 模板里不含 `BEGIN … END`：编辑器的 splitStatements 按 `;` 切分，块体会被
   *    切成几条废语句（"填了模板 → 执行 → 语法错误"是最伤人的假实现）。
   */
  const openObjectTemplate = useCallback(
    (kind: ObjectCreateKind, connId: string, database: string) => {
      try {
        ws.newQuery(connId, database, buildObjectTemplate(kind, database));
        setToast(`已在查询标签里放好${OBJECT_KIND_TEXT[kind]}模板 —— 改掉名字后执行（⌘R），左侧结构会自动刷新`);
      } catch (e) {
        setToast(`无法生成${OBJECT_KIND_TEXT[kind]}模板：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [ws],
  );

  /**
   * 0.7.3（P2-30）：视图「改定义」一步到位。
   *
   * `SHOW CREATE VIEW` 的原文是 `CREATE … VIEW`，直接拿来改会撞「已存在」；
   * 这里换成 `CREATE OR REPLACE VIEW` 放进新查询标签 —— 用户改完 SELECT 执行就生效，
   * 不用先 DROP（DROP 会丢权限/依赖，这是视图改定义最容易出事的做法）。
   */
  const onOpenViewDefinition = useCallback(
    async (connId: string, database: string, name: string) => {
      try {
        const r = await backend.schemaGetObjectDdl({ connId, database, name, kind: 'view' });
        const asReplace = toCreateOrReplaceView(r.ddl);
        if (!asReplace) {
          setToast(`没能从服务端返回的定义里认出 CREATE VIEW（${name}）—— 已改用「查看定义」展示原文`);
          fillSqlToEditor(r.ddl);
          return;
        }
        ws.newQuery(connId, database, asReplace);
        setToast(`已把 ${name} 的定义放进新查询标签（CREATE OR REPLACE：改完执行即生效）`);
      } catch (e) {
        setToast(`读取视图定义失败：${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [ws, fillSqlToEditor],
  );

  /**
   * 0.7.3（P1-25）：连接右键「测试连接」。
   *
   * 与连接编辑器里的「测试连接」走**同一个** `backend.connTest`：主进程会临时建连、
   * 跑完立刻关，不进注册表也不落盘；不传 `password` 字段 = 沿用已存密码
   * （否则「什么都没改，测试却说 Access denied」）。
   *
   * 🔴 结果一定回报出**服务端版本 + 耗时**：只回一句「连接成功」的话，用户无法区分
   *    「真的连到目标实例」和「连到了本机另一个 3306」—— 这在多环境机器上是真事故。
   */
  const onTestStoredConnection = useCallback(async (cfg: ConnectionConfig) => {
    const credentials = await promptCredentials(cfg, 'test');
    if (!credentials) return;
    const current = connectionsRef.current.find((item) => item.id === cfg.id);
    if (!current || connectionTargetChanged(cfg, current)) {
      setToast('连接目标已更改，请重新测试');
      return;
    }
    setToast(`正在测试 ${cfg.name}…`);
    try {
      const r = await withCredentialRetry(cfg, credentials, request => promptCredentials(request, 'test'), async answer => {
        const latest = connectionsRef.current.find(c => c.id === cfg.id);
        if (!latest || connectionTargetChanged(cfg, latest)) throw new Error('连接目标已更改，请重新测试');
        const result = await backend.connTest({ config: latest, ...answer });
        if (!result.ok && result.code) throw Object.assign(new Error(result.message ?? '连接失败'), { code: result.code });
        return result;
      });
      if (!r) { setToast('已取消测试'); return; }
      if (r.ok) {
        setToast(`${cfg.name}：连接成功（${r.serverVersion ?? '版本未知'}，${r.elapsedMs} ms）`);
      } else {
        setToast(`${cfg.name}：连接失败 —— ${r.message ?? '服务端未返回原因'}`);
      }
    } catch (e) {
      setToast(`${cfg.name}：测试失败 —— ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [promptCredentials]);

  /**
   * v0.6.0：批量删除选中的表。
   *
   * 🔴 三条必须守住的纪律：
   *  1. **按 (连接, 库) 分组执行** —— selection 是全局的，可能同时选中两个库甚至
   *     两个连接的表。mutationApply 只吃一个 connId/database，不能混着发。
   *  2. **确认弹窗展示全部 SQL 原文**（红线 1：写操作先展示可预览的原文）。
   *     选了 30 张表就要列 30 条 —— 只写"确定删除 30 张表吗"等于没让用户看清要删什么。
   *  3. **生产环境要输入表数量**（用户拍板）—— confirmDanger 的 requireText 传数量，
   *     不是表名：一次删几十张时逐个输表名不现实，输"30"才是有效门槛。
   *
   * @param targets 已解析好的 { connId, database, table } 列表
   */
  const onDropTablesBatch = useCallback(
    async (targets: { connId: string; database: string; table: TableMeta }[]) => {
   if (targets.length === 0) return;
   // T14：只读连接的目标先剔除并如实告知，而不是整批跑到一半被主进程拦下
   const blocked = targets.filter((t) => connections.some((c) => c.id === t.connId && c.readOnly === true));
   if (blocked.length > 0) {
     const readOnlyIds = new Set(blocked.map((t) => t.connId));
     targets = targets.filter((t) => !readOnlyIds.has(t.connId));
     setToast(`已跳过 ${blocked.length} 张只读连接上的表（写语句会被主进程 AST 守卫拦截）`);
     if (targets.length === 0) return;
   }

      // 按连接分组，逐组独立执行 —— 某组失败不该让其它组的成功结果变成未知
      const groups = new Map<string, { connId: string; database: string; tables: TableMeta[] }>();
      for (const t of targets) {
   const k = `${t.connId}\u0000${t.database}`;
        const g = groups.get(k);
        if (g) g.tables.push(t.table);
     else groups.set(k, { connId: t.connId, database: t.database, tables: [t.table] });
      }

      const affected = ws.tabs.filter((t): t is TableTabState =>
        t.kind === 'table' && targets.some((x) =>
          x.connId === t.connId && x.database === t.database && x.table.name === t.tableName));
      if (blockDirtyDdl(affected)) return;
      const statements = targets.map(
     (t) => `DROP TABLE ${quoteQualified([t.database, t.table.name])}`,
      );
      const anyProduction = targets.some(
     (t) => connections.find((c) => c.id === t.connId)?.colorTag === 'red',
      );
      /**
       * P0-4：批量删除跨连接，但判定必须落在**一个真实的目标连接**上 ——
       * 有生产连接就传它（这样 isProduction 才会为真、第三层不会被绕过），
       * 否则传第一个目标。不能传 activeTab（可能是完全无关的连接）。
       */
      const dangerConnId =
        targets.find((t) => connections.find((c) => c.id === t.connId)?.colorTag === 'red')?.connId ??
        targets[0].connId;
    const confirmed = await confirmDanger(dangerConnId, {
    title: anyProduction ? '生产环境危险操作' : '批量删除表',
        statements,
        reason: `将删除 ${targets.length} 张表（表结构与全部数据），无法自动恢复`,
        // 生产环境要求输入表数量而非表名 —— 一次删几十张时逐个输表名不现实
        requireText: anyProduction ? String(targets.length) : null,
      });
      if (!confirmed) {
  setToast('已取消执行');
   return;
      }

      /**
       * 🔴 T30/R09：逐对象执行 + 逐对象报告。
       *
       * 旧实现把整组 DROP 一次发出去，`okCount += g.tables.length` 一次性累加，
       * 失败时只报「失败 N 组」。两个后果：
       *  1. **MySQL 的 DDL 是隐式提交的**，一组里第 2 个失败时第 1 个已经删掉了，
       *     但整组被计入失败 —— 用户以为「都没删」，实际删了一半（反过来，
       *     若第一个成功第二个失败，旧代码把首个也整组计入失败，更糟）。
       *  2. 标签关闭用的是**全部 targets**，失败的表标签也被关掉，用户失去重试入口。
       *
       * 现在：一张表一条语句，成功才计成功、才登记进 deleted；每张之后刷新真实结构
       * （失败也可能是「服务端已执行、响应丢失」，不回源比不刷新更误导）。
       * 这里**不承诺事务回滚全部 DDL** —— MySQL DDL 自动提交，本来就不具备这个语义。
       */
      let okCount = 0;
      const failures: string[] = [];
      const deleted = new Set<string>();
      const refreshedIds = new Set<string>();
      for (const g of groups.values()) {
        for (const t of g.tables) {
          const sql = `DROP TABLE ${quoteQualified([g.database, t.name])}`;
          try {
            // T08：DDL 入口 —— 走 DDL 白名单（否则 DROP 被表达式白名单误拒）
            await backend.mutationApply({
              connId: g.connId,
              database: g.database,
              statements: [{ sql, params: [] }],
              mode: 'ddl',
              tableDdl: { action: 'drop', table: t },
            });
            okCount++;
            deleted.add(`${g.connId}\u0000${g.database}\u0000${t.name}`);
          } catch (e) {
            failures.push(`${g.database}.${t.name}：${e instanceof Error ? e.message : String(e)}`);
          }
        }
        // 每组结束回源刷新：核实树的真实状态（成功/失败/响应丢失都以此为准）。
        // 收集 id，统一在回执之前 await —— 避免「已刷新表结构」盖掉删除结果。
        refreshedIds.add(g.connId);
      }
      const refreshResults = await Promise.all([...refreshedIds].map((id) => onRefreshConnSchema(id)));
      const allRefreshed = refreshResults.every(Boolean);

      const receipt =
        failures.length > 0
          ? `已删除 ${okCount} 张，失败 ${failures.length} 张（${failures.join('；')}）`
          : `已删除 ${okCount} 张表`;
      setToast(withRefreshNote(receipt, allRefreshed));

      // 只关闭「确认已删除」的标签 —— 失败的标签必须留着（重试入口 / 排查现场）
      requestCloseTabs(affected
        .filter((t) => deleted.has(`${t.connId}\u0000${t.database}\u0000${t.tableName}`))
        .map((t) => t.id));
    },
    [connections, confirmDanger, ws, onRefreshConnSchema, blockDirtyDdl, requestCloseTabs],
  );

  /**
   * v0.6.0：把树上选中的 key 解析成可执行的删表目标。
   *
   * 从 treeRoots 反查而不是只信 selection 里的 key —— 表可能刚被别处删掉，
   * 拿着陈旧 key 去 DROP 会报一堆无意义的 "doesn't exist"。
   * 只收 kind === 'table'（视图不可批量删除，语义上也说不通）。
   */
  const resolveSelectedTables = useCallback((): { connId: string; database: string; table: TableMeta }[] => {
    if (treeSelection.size === 0) return [];
    const out: { connId: string; database: string; table: TableMeta }[] = [];
    const walk = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.kind === 'object' && n.table?.kind === 'table' && treeSelection.has(n.key) && n.database) {
  const parts = n.key.split(':');
   const connId = parts[0] === 'obj' && parts.length >= 3 ? parts[1] : '';
      if (connId) out.push({ connId, database: n.database, table: n.table });
     }
        walk(n.children ?? []);
      }
 };
    walk(treeRoots);
    return out;
  }, [treeSelection, treeRoots]);

  /**
   * 树右键「批量删除表…」。调用点只在多选了 ≥2 张表时才出现 ——
   * 选中 1 张时菜单里的「删除表」已经够用，重复出一个入口只会让人多点一次。
   */
  const dropSelectedTables = useCallback(() => {
    const targets = resolveSelectedTables();
    if (targets.length === 0) {
      setToast('选中的对象已不存在（可能刚被删除）');
 return;
    }
    void onDropTablesBatch(targets).then(() => setTreeSelection(new Set()));
  }, [resolveSelectedTables, onDropTablesBatch]);

  /**
   * 树右键「运行 SQL 脚本…」入口：先握手（磁盘快照节点上脚本没法跑），
   */
  const openScriptModal = useCallback(
    async (connId: string, database: string) => {
      if (connectionsRef.current.find((c) => c.id === connId)?.type === 'postgresql') {
        setToast('PostgreSQL 暂不支持运行脚本');
        return;
      }
      const ensure = await ensureConnection(connId);
      if (ensure === 'failed') {
        setToast('连接未建立，无法执行脚本（左树单击连接节点重试）');
        return;
      }
      setScriptTarget({ connId, database });
    },
    [ensureConnection, connections],
  );

  /**
   * V7：连接节点右键「运行 SQL 脚本…」—— 连接级没有库上下文，先弹目标库选择。
   *
   * 库列表来源：① 已加载的 schema（schemas[connId]）；② schema 未加载时先握手 + schemaRefresh
   * 拉一次（连接可能刚连上或来自磁盘快照）。握手走与库/表级完全相同的 ensureConnection，
   */
  const openConnScriptPick = useCallback(
    async (connId: string, connName: string) => {
      if (connectionsRef.current.find((c) => c.id === connId)?.type === 'postgresql') {
        setToast('PostgreSQL 暂不支持运行脚本');
        return;
      }
      const ensure = await ensureConnection(connId);
      if (ensure === 'failed') {
        setToast('连接未建立，无法执行脚本（左树单击连接节点重试）');
        return;
      }
      // 优先用已加载 schema；为空则拉一次（磁盘快照/首次连接场景）
      let dbs = schemas[connId] ?? [];
      if (dbs.length === 0) {
        try {
          const snapshot = await backend.schemaRefresh(connId);
          updateSchema(connId, snapshot);
          dbs = snapshot.databases;
        } catch {
          // 拉不到库列表也允许继续（用户可能在脚本里 CREATE DATABASE）
          dbs = [];
        }
      }
      const names = dbs.map((d) => d.name);
      if (names.length === 1) {
        // 只有一个库 → 跳过选择，直接进入脚本流程（少一次点击）
        void openScriptModal(connId, names[0]);
        return;
      }
      setScriptDbPick({ connId, connName, databases: names });
    },
    [ensureConnection, connections, schemas, openScriptModal],
  );

  /**
   * 脚本跑完（或中止）刷新该连接的 schema —— 树要跟上脚本建出来的新表。
   *
   * 🔴 v0.6.0：原来这里是 `.catch(() => undefined)` —— 刷新失败静默吞掉，
   *   用户看到的就是"我明明建了表，刷新了它还是不存在"，且没有任何线索。
   *   刷新失败必须**如实报错**，否则用户无从判断是脚本没建成功还是刷新没生效。
   */
  const onScriptFinished = useCallback(
    (connId: string) => {
      void backend
        .schemaRefresh(connId)
        .then(snapshot => updateSchema(connId, snapshot))
        .catch((e: unknown) => {
          const msg = e instanceof Error ? e.message : String(e);
          setToast(`脚本已执行，但刷新表结构失败：${msg}（可在左侧树右键「刷新」重试）`);
        });
    },
    [],
  );

  /**
   * P2-18j：导出全部连接配置。
   *
   * 🔴 文案里必须写明「不含密码」。用户拿到这个文件是要放进网盘/发给同事的，
   *    如果界面上只写「已导出 3 条连接」，他会合理地以为密码也在里面，
   *    于是下次换机导入后一脸茫然地连不上 —— 或者在群里说"密码在文件里"。
   */
  const onExportConnections = useCallback(async () => {
    if (connections.length === 0) {
      setToast('没有可导出的连接');
      return;
    }
    const text = serializeConnectionBundle(buildConnectionBundle(connections, Date.now()));
    const stamp = new Date().toISOString().slice(0, 10);
    try {
      const path = await backend.connBundleSave(`dbstudio-connections-${stamp}.json`, text);
      if (!path) return; // 用户取消：静默（用户自己知道点了取消）
      setToast(`已导出 ${connections.length} 条连接（不含密码，导入后需重输）：${path}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setToast(`导出连接配置失败：${msg}`);
    }
  }, [connections, setToast]);

  /**
   * P2-18j：导入连接配置。
   *
   * 三处必须如实回报的地方：
   *  ① 文件不合法 → 报**解析器给的中文原因**（哪一条缺什么），不是"导入失败"；
   *  ② 重名被改名 → 报出「原名 → 新名」，否则用户按名字找不到刚导入的连接；
   *  ③ 导入的连接一律没有密码 → 说清"首次连接需重输"。
   * 中途某条保存失败 → **不静默续跑**，直接报出已完成条数（与 ALTER 失败同口径）。
   */
  const importingConnections = useRef(false);
  const onImportConnections = useCallback(async () => {
    if (importingConnections.current) return;
    importingConnections.current = true;
    try {
      const path = await backend.connBundlePick();
      if (!path) return;
      // 复用 SQL 文件的读取实现：它在主进程做了编码探测（GBK/UTF-8/BOM），
      // 手工改过的配置常常是 GBK —— 自己用 fs.readFile('utf8') 会读成乱码再报 JSON 解析失败
      const file = await backend.sqlFileRead(path);
      const parsed = parseConnectionBundle(file.text);
      if (!parsed.ok) {
        setToast(`导入失败：${parsed.reason}`);
        return;
      }
      if (parsed.bundle.connections.length === 0) {
        setToast('该文件里没有任何连接配置');
        return;
      }
      const plan = planConnectionImport(parsed.bundle, connectionsRef.current);
      // 先选齐私钥，再保存任何条目，取消选档时不会留下半批连接。
      for (const config of plan.toCreate) {
        if (!config.ssh.enabled || config.ssh.authType !== 'privateKey') continue;
        const privateKeyPath = await backend.pickPrivateKey(config.name);
        if (!privateKeyPath) {
          setToast(`已取消导入：未为「${config.name}」选择 SSH 私钥，未保存连接`);
          return;
        }
        config.ssh.privateKeyPath = privateKeyPath;
      }
      let done = 0;
      for (const config of plan.toCreate) {
        try {
          /**
           * 🔴 `promptEveryTime` 必须放在**顶层入参**，不能只写在 config 里。
           * 主进程的 ConnectionStore.save() 只看 `input.promptEveryTime`：
           * config 里那个字段会先被 normalize 掉，然后密文来源落到
           * `prevFields`（新建 = 没有密文 + promptEveryTime:false）→ 校验器直接拒绝
           * 「未保存密码且未勾选每次手动输入」。只传 config 的话，导入**必然全条失败**。
           */
          await backend.connSave({ config, promptEveryTime: config.promptEveryTime });
          done += 1;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          await reloadConnections();
          setToast(`导入中断：已保存 ${done} / ${plan.toCreate.length} 条，第 ${done + 1} 条（${config.name}）失败：${msg}`);
          return;
        }
      }
      await reloadConnections();
      const renamed = plan.renamed.length
        ? `；${plan.renamed.length} 条重名已改名：${plan.renamed
            .slice(0, 3)
            .map((r) => `${r.from} → ${r.to}`)
            .join('、')}${plan.renamed.length > 3 ? ' 等' : ''}`
        : '';
      setToast(`已导入 ${done} 条连接${renamed}。连接时将按所选认证方式询问凭据`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setToast(`导入连接配置失败：${msg}`);
    } finally {
      importingConnections.current = false;
    }
  }, [reloadConnections, setToast]);

  /**
   * 树节点右键菜单（Navicat 式，按级别出操作）。
   * 右键同时选中该节点 —— 与 Navicat 行为一致，且保证后续动作的上下文可预期。
   */
  const insertTreeSql = useCallback((connId: string, database: string, sql: string, schema?: string) => {
    const tab = ws.active;
    if (tab?.kind === 'query' && tab.connId === connId && tab.database === database) {
      const inject = injectorsRef.current.get(tab.id);
      if (inject) {
        inject(sql, true);
        return;
      }
    }
    newBoundQuery(connId, database, sql, schema);
  }, [ws, newBoundQuery]);

  const openNodeMenu = useCallback(
    (node: TreeNode, x: number, y: number, extra?: { treeItems: ContextMenuItem[] }) => {
      const items: ContextMenuItem[] = [];
      const parsed = parseTreeKeyContext(node.key);
      const push = (
        key: string,
        label: string,
        icon: ContextMenuItem['icon'],
        onSelect: () => void,
        opts: Partial<ContextMenuItem> = {},
      ) => items.push({ key, label, icon, onSelect, ...opts });

      /**
       * 🔴 T14：只读连接下的**写类动作一律禁用并给出原因**。
       *
       * 原来的做法是「菜单可点 → 走到最后一步才被主进程 AST 守卫拦下」，用户看到的
       * 是「明明能点，却报错」。后端防线不因此减弱（core-sql-guard 仍是最后一道），
       * 这里只负责让入口**诚实地说明能不能做**。
       */
      const readOnlyReason = '该连接已标记为只读：写语句会被主进程 AST 守卫拦截';
      const roGuard = (
        cid: string,
        base: Partial<ContextMenuItem> = {},
      ): Partial<ContextMenuItem> =>
        connections.find((c) => c.id === cid)?.type === 'postgresql'
          ? { ...base, disabled: true, disabledReason: 'PostgreSQL 结构只读，仅支持 CSV 快照导出' }
          : connections.find((c) => c.id === cid)?.readOnly === true
          ? { ...base, disabled: true, disabledReason: readOnlyReason }
          : base;

      if (node.kind === 'connection' && node.connection) {
        const cfg = node.connection;
        const live = connStates[cfg.id]?.state === 'connected' || connStates[cfg.id]?.state === 'busy';
        push('toggle', live ? '断开连接' : '打开连接', live ? <IconPower size={12} /> : <IconPlug size={12} />, () =>
          onToggleConnectionNode(cfg, live),
        );
        if (cfg.type === 'redis') push('redis-browse', labelOf('redis-open-browser'), <IconDatabase size={12} />, () => openRedis(cfg.id));
        else if (supportsSql(cfg)) push('newquery', '新建查询', <IconTerminal size={12} />, () => newBoundQuery(cfg.id, null));
        /**
         * 0.7.3（P0-19）：新建数据库。
         *
         * 放在「新建查询」之后、「编辑连接」之前 —— 它是**对象生命周期**的第一环，
         * 与后面的「编辑/复制/连接维护」分开；Navicat 的连接右键也是这个次序。
         */
        if (supportsDatabaseCreation(cfg)) push('newdb', '新建数据库…', <IconPlus size={12} />, () => void openCreateDb(cfg.id), roGuard(cfg.id));
        push('edit', '编辑连接…', <IconGear size={12} />, () =>
          setEditorState({ config: cfg, duplicateOf: null }),
        );
        /**
         * P1-8：创建副本。
         *
         * 预填**除密码外的全部字段**（密码是 safeStorage 密文，渲染层根本读不出来）；
         * 名字自动加「副本」并做重名递增。保存时走「新建」并把源连接 id 告诉主进程，
         * 由它把密文按字节复制过来 —— 副本因此不需要用户重输密码。
         * 🔴 默认库/分组/颜色/只读/SSH/SSL/空闲超时全部照抄，否则"副本"就只是
         *    一个地址对得上的空壳。
         */
        push('duplicate', '创建副本…', <IconCopy size={12} />, () =>
          setEditorState({
            config: { ...cfg, name: duplicateConnectionName(cfg.name, connections.map((c) => c.name)) },
            duplicateOf: cfg.id,
          }),
        );
        // 0.7.3（P1-25）：测试连接 —— 与编辑器内那颗按钮同一个后端调用，结果带版本与耗时
        push('testconn', '测试连接', <IconPlug size={12} />, () => void onTestStoredConnection(cfg));
        // V7：连接级「运行 SQL 脚本…」入口 —— 先弹目标库选择（连接可能挂多个库）
        if (supportsSql(cfg)) push('runscript', '运行 SQL 脚本…', <IconFileCode size={12} />, () =>
          void openConnScriptPick(cfg.id, cfg.name),
          cfg.type === 'postgresql' ? { disabled: true, disabledReason: 'PostgreSQL 暂不支持运行脚本' } : {},
        );
        /**
         * T16（报告 §4.4 最小集）：复制连接信息。
         * 🔴 **必须脱敏** —— 只拼 name/user@host:port/db，绝不带 passwordEnc / 私钥路径。
         *    复制出来的字符串经常被贴到聊天窗口或工单里，带上凭据就是事故。
         */
        push('copyconn', '复制连接信息（不含密码）', <IconCopy size={12} />, () =>
          copyText(
            `${cfg.name}\t${cfg.user}@${cfg.host}:${cfg.port}${cfg.defaultDatabase ? `/${cfg.defaultDatabase}` : ''}`,
          ),
        );
        if (cfg.type === 'mongodb') push('mongo-refresh', '刷新数据库目录', <IconRefresh size={12} />, () => {
          void (live ? refreshMongoCatalog(cfg.id, expanded) : onConnectNode(cfg)).catch((error) => setToast(`刷新失败：${error.message}`));
        });
        if (supportsSql(cfg)) push('refresh', '刷新表结构', <IconRefresh size={12} />, () => void onRefreshConnSchema(cfg.id));
        // P2-18j：连接配置的搬迁入口。放在连接级（而不是全局设置里）——
        // 用户想到"备份连接"时，手就在某个连接上。
        push('exportconns', '导出全部连接…', <IconExport size={12} />, () => void onExportConnections(), {
          separatorBefore: true,
        });
        push('importconns', '导入连接…', <IconImport size={12} />, () => void onImportConnections());
        push('delete', '删除连接…', <IconXSmall size={12} />, () => void onDeleteConnection(cfg), {
          danger: true,
          separatorBefore: true,
        });
      } else if (node.redis) {
        push('redis-browse', labelOf('redis-open-browser'), <IconDatabase size={12} />, () => onOpenObject(node));
      } else if (node.mongo) {
        if (node.mongo.target) push('mongo-browse', labelOf('mongo-open-browser'), <IconTable size={12} />, () => onOpenObject(node));
        else push('refresh', '刷新集合', <IconRefresh size={12} />, () => void loadMongoDatabase(node.mongo!.connId, node.mongo!.database));
      } else if (node.postgres && node.database) {
        const { connId, schema } = node.postgres;
        const qualified = node.table && schema ? quotePgQualified([schema, node.table.name], node.table.postgres?.maxIdentifierLength) : null;
        if (node.kind === 'database' && !node.postgres.active) {
          push('switch', '切换到此库', <IconPlug size={12} />, () => void onSwitchPgDatabase(connId, node.database!));
        }
        if (node.kind !== 'object' || qualified) push('newquery', qualified ? '在新查询中插入 SELECT' : '新建查询', <IconTerminal size={12} />, () =>
          newBoundQuery(connId, node.database!, qualified ? `SELECT * FROM ${qualified} LIMIT 100;` : undefined, schema));
        if (node.kind === 'object') {
          push('open', node.table ? '打开数据' : '查看属性', <IconTable size={12} />, () => onOpenObject(node));
          if (node.table && schema && qualified) {
            push('pg-properties', '查看属性与定义', <IconFileCode size={12} />, () => void showPgObject(node));
            push('insert-object', '插入限定名到查询', <IconTerminal size={12} />, () => insertTreeSql(connId, node.database!, qualified, schema));
            push('copyqualified', '复制完整限定名', <IconCopy size={12} />, () => copyText(qualified));
            const loaded = ws.tabs.find((t) => t.kind === 'table' && t.connId === connId && t.database === node.database &&
              t.tableName === node.table!.name && t.pg?.schema === schema && !!t.snapshotQueryId);
            push('export', '导出 CSV 快照…', <IconExport size={12} />, () =>
              setExportTarget({ connId, database: node.database!, table: node.table! }),
              loaded ? {} : { disabled: true, disabledReason: '请先打开对象并加载数据' });
          }
        }
        push('refresh', '刷新', <IconRefresh size={12} />, () => void onRefreshConnSchema(connId));
      } else if (node.kind === 'database' && node.database) {
        const connId = parsed?.connId ?? '';
        push('newquery', '新建查询', <IconTerminal size={12} />, () => ws.newQuery(connId, node.database!));
        push('newtable', '新建表…', <IconPlus size={12} />, () =>
          setDesigner({ mode: 'new', database: node.database!, table: null, connId }),
          roGuard(connId),
        );
        // 0.7.3（P0-19 第三入口）：库级也放一条「新建数据库」—— 用户想建库时手常常
        // 已经在某个库上（"再建一个同规格的库"），不必回连接节点
        push('newdb', '新建数据库…', <IconPlus size={12} />, () => void openCreateDb(connId), roGuard(connId));
        // 运行 SQL 脚本：库级别入口（删库重建 / 导入建表+数据脚本）
        push(
          'runscript',
          '运行 SQL 脚本…',
          <IconFileCode size={12} />,
          () => void openScriptModal(connId, node.database!),
        );
        // T16：库级也补一条「插入 SELECT」—— 库名常常是「我要查这个库」的起点
        push('select-in-query', '在新查询中插入 SELECT', <IconTerminal size={12} />, () =>
          // 🔴 quoteQualified 遇到空串会**抛错**（限定名格式校验），所以这里只传库名，
          //    末尾的 `.` 由自己拼 —— 它是语法分隔符，不是标识符
          ws.newQuery(connId, node.database!, `SELECT * FROM ${quoteQualified([node.database!])}.`),
        );
        push('copyname', '复制库名', <IconCopy size={12} />, () => copyText(node.database!));
        /**
         * 0.7.3（P1-24）：导出整库。
         *
         * 🔴 `table: null`：整库没有"当前表"，弹窗据此把范围预选成「整库」
         *    （其余三项如实禁用）。导出弹窗本来就有整库能力（E4），缺的只是入口。
         */
        push(
          'exportdb',
          '导出整库…',
          <IconExport size={12} />,
          () => setExportTarget({ connId, database: node.database!, table: null }),
          // 导出是纯读操作 —— 只读连接照样能导（不要用 roGuard 误伤）
          { separatorBefore: true },
        );
        push('refresh', '刷新', <IconRefresh size={12} />, () => void onRefreshConnSchema(connId), {
          separatorBefore: true,
        });
        /**
         * 0.7.3（P1-21）：库级也放一条「新建视图」—— 视图是这五类里唯一高频的
         * （固化的查询口径 / 报表口径）。过程/函数/触发器/事件从对应**类别**节点
         * 发起：那里才是"我在看这一类对象"的上下文，五个都堆在库菜单里只是噪音。
         */
        push('newview', '新建视图…', <IconPlus size={12} />, () =>
          openObjectTemplate('view', connId, node.database!),
          roGuard(connId, { separatorBefore: true }),
        );
        /**
         * 0.7.3（P0-20）：删除数据库 —— 危险第三层（无条件输库名）。
         * 放在最后且单独隔开：它是该库上唯一不可逆的操作。
         */
        push('dropdb', '删除数据库…', <IconXSmall size={12} />, () => void onDropDatabase(connId, node.database!), {
          ...roGuard(connId, { danger: true, separatorBefore: true }),
        });
      } else if (node.kind === 'kind' && node.database) {
        const connId = parsed?.connId ?? '';
        if (node.objectKind === 'table') {
          push('newtable', '新建表…', <IconPlus size={12} />, () =>
            setDesigner({ mode: 'new', database: node.database!, table: null, connId }),
            roGuard(connId),
          );
        } else if (
          node.objectKind === 'view' ||
          node.objectKind === 'procedure' ||
          node.objectKind === 'function' ||
          node.objectKind === 'trigger' ||
          node.objectKind === 'event'
        ) {
          /**
           * 0.7.3（P1-21）：类别节点上的「新建 X…」—— 此前这五类**只有「刷新」**
           * （能看不能建）。模板走新建查询标签，用户改完执行即可（P1-21 的克制路线）。
           */
          const kind = node.objectKind as ObjectCreateKind;
          push('newobj', `新建${OBJECT_KIND_TEXT[kind]}…`, <IconPlus size={12} />, () =>
            openObjectTemplate(kind, connId, node.database!),
            roGuard(connId),
          );
        }
        push('refresh', '刷新', <IconRefresh size={12} />, () => void onRefreshConnSchema(connId));
        /**
         * 🔴 T17（报告 §5 R13）：类别节点**必须合并树侧自管项**。
         *
         * `TreeView` 已经构造好「全选本组」（`buildGroupMenuItems`），可宿主这里
         * 一直没接 —— 函数存在、能力却**没有真实入口**，属于「看起来做了」。
         * 树把 extras 传过来了就一定要合并，否则这一项永远点不到。
         */
        if (extra?.treeItems?.length) items.push(...extra.treeItems);
      } else if (node.kind === 'object' && node.table && node.database) {
        const connId = parsed?.connId ?? '';
        const table = node.table;
        const qualified = quoteQualified([node.database, table.name]);
        /**
         * 🔴 T16（报告 §4.4）：「打开表」这个泛用文案对视图/过程/函数都叫「表」不准确；
         *    更要紧的是**过程/函数/触发器/事件根本没有可打开的数据网格** ——
         *    给它们这一项就是「出现对象不支持的动作」。所以只在 table / view 上给。
         */
        const openable = table.kind === 'table' || table.kind === 'view';
        if (openable) {
          push('open', table.kind === 'table' ? '打开表' : '打开视图', <IconTable size={12} />, () =>
            onOpenObject(node),
          );
          // T16：直接开一个新查询并预填 SELECT —— 比「新建查询 + 手敲表名」少两步
          push('select-in-query', '在新查询中插入 SELECT', <IconTerminal size={12} />, () =>
            ws.newQuery(connId, node.database!, `SELECT * FROM ${qualified} LIMIT 100;`),
          );
          push('insert-object', '插入限定名到查询', <IconTerminal size={12} />, () =>
            insertTreeSql(connId, node.database!, qualified),
          );
          if (table.columns.length) {
            push('insert-columns', '插入列清单到查询', <IconColumns size={12} />, () =>
              insertTreeSql(connId, node.database!, joinIdentifiers(table.columns.map((column) => column.name))),
            );
          }
        }
        /**
         * 0.7.3（P2-30）：视图改定义一步到位（CREATE OR REPLACE）。
         * 与树侧的「查看定义」互补：查看是只读看原文，改定义是**可执行**的模板。
         */
        if (table.kind === 'view') {
          push('view-redefine', '在新查询中打开定义（可改）', <IconFileCode size={12} />, () =>
            void onOpenViewDefinition(connId, node.database!, table.name),
            roGuard(connId),
          );
        }
        if (table.kind === 'table') {
          push('design', '设计表…', <IconDesign size={12} />, () =>
            setDesigner({ mode: 'edit', database: node.database!, table, connId }),
            roGuard(connId),
          );
          /**
           * 0.7.3（P1-22）：重命名表（F2）。放在「设计表」之前 —— 它比设计器更常用，
           * 且 F2 的肌肉记忆就落在这里（Finder/VSCode/Excel 都是 F2 改名）。
           */
          push('rename', '重命名表…', <IconDesign size={12} />, () =>
            setRenameTable({ connId, database: node.database!, table }),
            roGuard(connId),
          );
          push('export', '导出数据…', <IconExport size={12} />, () =>
            setExportTarget({ connId, database: node.database!, table }),
          );
          push('import', '导入数据…', <IconImport size={12} />, () =>
            setImportTarget({ connId, database: node.database!, table }),
            roGuard(connId),
          );
          // 表级别脚本入口：对本表所在库执行脚本（重建该表 / 补数据等场景）
          push('runscript', '运行 SQL 脚本…', <IconFileCode size={12} />, () =>
            void openScriptModal(connId, node.database!),
          );
        }
        push('copyname', table.kind === 'table' ? '复制表名' : '复制名称', <IconCopy size={12} />, () =>
          copyText(table.name),
        );
        // T16：完整限定名（`db`.`table`）—— 贴进 SQL 里可直接用，比裸表名常用得多
        push('copyqualified', '复制完整限定名', <IconCopy size={12} />, () => copyText(qualified));
        // 合并树侧自管菜单项（查看定义 / 复制 DDL / INSERT 模板 / 收藏）——排在危险项之前
        if (extra?.treeItems?.length) items.push(...extra.treeItems);
        /**
         * 0.7.3（P2-28 / P2-27）：复制表 + 表维护。
         * 都放在清空/删除**之前**：安全操作不该排在危险操作后面（用户看到红色项
         * 就容易停手，而复制表恰恰是他最想找的那一项）。
         */
        if (table.kind === 'table') {
          push('copytable', '复制表…', <IconCopy size={12} />, () =>
            setCopyTable({ connId, database: node.database!, table }),
            roGuard(connId, { separatorBefore: true }),
          );
          // 维护三项平铺（菜单没有二级结构）：优化/分析/检查都是单表命令，文案自成一句
          for (const action of ['optimize', 'analyze', 'check'] as MaintenanceAction[]) {
            push(
              `maintain-${action}`,
              `${MAINTENANCE_LABELS[action]}…`,
              <IconRefresh size={12} />,
              () => void onMaintainTable(action, connId, node.database!, table.name),
              roGuard(connId),
            );
          }
        }
if (table.kind === 'table') {
      push('truncate', '清空表…', null, () => void onTableDestructive('truncate', connId, node.database!, table),
            roGuard(connId, { danger: true, separatorBefore: true }),
       );
          push('drop', '删除表…', null, () => void onTableDestructive('drop', connId, node.database!, table),
            roGuard(connId, { danger: true }),
          );
    /**
       * v0.6.0：多选了 ≥2 张表时，额外给一个批量删除入口。
    *
  * 刻意**不覆盖**单表「删除表」：用户右键的是某一张表，
    * 语义上「删除表」就该删它；批量是另一件事，多点一次最不容易误删。
         */
          const selectedCount = treeSelection.size;
    if (selectedCount > 1) {
          const n = resolveSelectedTables().length;
     push('drop-batch', `批量删除 ${n} 张表…`, null, dropSelectedTables,
            roGuard(connId, { danger: true, separatorBefore: true }),
   );
        }
        }
      } else if (node.kind === 'group') {
        push('newconn', '新建连接…', <IconPlus size={12} />, () => setEditorState('new'));
        /**
         * 0.7.3（P2-29）：分组管理。
         *
         * 此前整理分组只能逐个进连接编辑器手输 `生产/订单` 路径字符串 ——
         * 「分组」这个能力有了界面却没作业面。
         * 🔴 未分组（`group-root:ungrouped`）**不是**可重命名的实体，不给这两项。
         */
        const groupPath = node.key.startsWith('group:') ? node.key.slice('group:'.length) : '';
        if (groupPath) {
          push('newgroup', '新建子分组…', <IconPlus size={12} />, () =>
            setGroupPrompt({ mode: 'create', path: groupPath }),
            { separatorBefore: true },
          );
          push('renamegroup', '重命名分组…', <IconDesign size={12} />, () =>
            setGroupPrompt({ mode: 'rename', path: groupPath }),
          );
          /**
           * 删除分组：**只允许删空分组**。
           *
           * 有连接的分组"删除"到底意味着什么（连接去哪？）没有无歧义的答案，
           * 所以不做——给出原因，让用户先把连接挪走。空分组则必须能删：
           * 否则「新建分组」就只能建、不能撤销（那是本功能自己造的死路）。
           */
          const groupHasConns = connections.some((c) => isInGroup(c.group, groupPath));
          push(
            'deletegroup',
            '删除分组…',
            <IconXSmall size={12} />,
            () => {
              commitEmptyGroups(removeEmptyGroupSubtree(emptyGroups, groupPath));
              setToast(`已删除空分组 ${groupPath}`);
            },
            groupHasConns
              ? { disabled: true, disabledReason: '该分组下还有连接：请先把连接移到别的分组（或删除连接）再删分组' }
              : { danger: true },
          );
        }
      }

      if (items.length > 0) setCtxMenu({ x, y, title: node.label, items });
    },
    [connStates, connections, onToggleConnectionNode, onDeleteConnection, onRefreshConnSchema, onOpenObject, insertTreeSql, ws, copyText, onTableDestructive, openScriptModal, openConnScriptPick, treeSelection, resolveSelectedTables, dropSelectedTables, onExportConnections, onImportConnections, openCreateDb, onDropDatabase, onTestStoredConnection, openObjectTemplate, onOpenViewDefinition, onMaintainTable, commitEmptyGroups, emptyGroups, openRedis, loadMongoDatabase, refreshMongoCatalog, onConnectNode, expanded],
  );

  /** 树空白区右键：新建连接 */
  const openTreeBackgroundMenu = useCallback((x: number, y: number) => {
    setCtxMenu({
      x,
      y,
      items: [{ key: 'newconn', label: '新建连接…', icon: <IconPlus size={12} />, onSelect: () => setEditorState('new') }],
    });
  }, []);

  const preparePgEditor = useCallback(async (tabId: string, sql: string, queryId: string, isDocumentCurrent: () => boolean): Promise<PgConfirmMutationResult | null | false> => {
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (tab?.kind !== 'query' || !tab.connId || !tab.database || !tab.pg) throw new Error('请选择 PostgreSQL 数据库');
    const { connId, database, pg } = tab;
    const gate = queryCancelGateRef.current;
    gate.enterPreflight(queryId);
    let planId: string | null = null;
    try {
      if (!await ensurePgDatabase(connId, database) || gate.shouldAbort(queryId)) return false;
      const preview = await backend.pgPrepareMutation({ connId, mode: 'editor', database, schema: pg.schema, sql });
      planId = preview.planId;
      if (gate.shouldAbort(queryId)) return false;
      if (!planId) return null;
      if (dangerResolveRef.current) throw new Error('请先处理已有的 SQL 确认');
      const risky = preview.statements.find((item) => item.kind === 'delete');
      const targets = new Set(preview.statements.flatMap(({ target }) => target
        ? [quotePgQualified([target.database, target.schema, target.table], Number.MAX_SAFE_INTEGER)] : []));
      const confirmed = await confirmDanger(connId, {
        title: '确认 PostgreSQL 写入',
        reason: `${preview.environment.group ?? '未分组'} · 写入目标 ${[...targets].join('、')}。本批按语句提交，可能影响多行。`,
        statements: preview.statements.map((item) => item.sql),
        requireText: preview.environment.colorTag === 'red' && risky?.target
          ? quotePgQualified([risky.target.schema, risky.target.table], Number.MAX_SAFE_INTEGER) : null,
      });
      const current = tabsRef.current.find((item) => item.id === tab.id);
      if (!confirmed || gate.shouldAbort(queryId)) return false;
      if (!isDocumentCurrent() || current?.kind !== 'query' || current.database !== database || current.pg !== pg) throw new Error('文档或目标已变化，请重新预演');
      gate.exitPreflight(queryId);
      const id = planId;
      planId = null;
      return await backend.pgConfirmMutation(id, queryId);
    } finally {
      gate.exitPreflight(queryId);
      if (planId) await backend.pgDiscardMutation(planId);
    }
  }, [ensurePgDatabase, confirmDanger]);

  // ---- 编辑器执行 SQL：危险语句先过确认（P0-3） ----
  const onRunSql = useCallback(
    async (req: { connId: string; sql: string; database?: string | null; schema?: string | null; queryId?: string; progressId?: string }) => {
      /**
       * 0.8.0（#68）：登记进入「前置流程」。从这里到 backend.queryRun 之间
       * （ensureConnection 建隧道 / 动态 import / 危险确认）主进程还没有该
       * queryId 的句柄，KILL 无从下手 —— 用户点取消时由本地闸门中止，
       * 让查询**根本不发出去**。finally 兜底注销（exitPreflight 幂等）。
       */
      const gate = queryCancelGateRef.current;
      gate.enterPreflight(req.queryId);
      /** 前置流程期间被取消 / 用户放弃时的统一返回值（与旧 cancelled 分支同形） */
      const cancelledOutcome = () => ({
        payload: { rowCount: 0, columns: [], buffers: [], bufferCounts: [] },
        elapsedMs: 0,
        rowCount: 0,
        cancelled: true,
        truncated: false,
        queryId: null,
      });
      try {
        if (connectionsRef.current.find((item) => item.id === req.connId)?.type === 'postgresql') {
          if (req.schema === undefined) throw new Error('请新建绑定到 PostgreSQL 的查询标签');
          if (!req.database) throw new Error('请选择 PostgreSQL 数据库');
          if (!await ensurePgDatabase(req.connId, req.database) || gate.shouldAbort(req.queryId)) return cancelledOutcome();
          gate.exitPreflight(req.queryId);
          return await backend.pgRunQuery({ ...req, database: req.database });
        }
        // 🔴 执行前确保会话可用：查询标签可能建立在磁盘快照上（右键新建查询
        //    而没点过连接节点），直接执行会「连接未建立」。这里自动握手。
        const ensure = await ensureConnection(req.connId);
        // 0.8.0（#68）：每段 await 之后都检查中止 —— SSH 隧道建立（~1.5s）
        //    正是取消的主窗口，检查放在这里才能在「发给主进程之前」拦住。
        if (gate.shouldAbort(req.queryId)) return cancelledOutcome();
        if (ensure === 'failed') {
          // 握手失败的真实原因已由连接路径 toast；结果页给出明确结论
          throw new Error('自动连接失败（原因见提示；也可在左树单击连接节点重试）');
        }
        // 动态加载守卫：node-sql-parser 太大（~500KB gzip），绝不进首屏 bundle
        const { classifyDanger } = await import('@dbstudio/core-sql-guard');
        if (gate.shouldAbort(req.queryId)) return cancelledOutcome();
        const danger = classifyDanger(req.sql);
        if (danger.level !== 'none') {
          const connId = req.connId || sqlConnId;
          const isProduction = connections.find((c) => c.id === connId)?.colorTag === 'red';
          const confirmed = await confirmDanger(connId, {
            title: isProduction ? '生产环境危险操作' : '危险操作确认',
            statements: danger.statements.length > 0 ? danger.statements : [req.sql],
            reason: danger.reason,
            // 生产环境 / DROP DATABASE → 要求输入表名（第三层）
            requireText: danger.requireName,
          });
          if (!confirmed) {
            setToast('已取消执行');
            return cancelledOutcome();
          }
          if (gate.shouldAbort(req.queryId)) return cancelledOutcome();
        }
        // 🔴 0.8.0（#68）：真正发给主进程**之前**注销 —— 此后的取消必须交给
        //    主进程 KILL QUERY，不能再被本地闸门截住（否则执行期间的取消失效）。
        gate.exitPreflight(req.queryId);
        const out = await backend.queryRun(req);
        /**
         * 0.7.3（P1-21）：DDL 跑完自动刷新结构。
         *
         * 建视图/过程/函数/触发器/事件走的是「模板 → 编辑器 → 执行」，执行器此前
         * **不刷新 schema** —— 用户执行成功后左边树上还是旧结构，看起来像没建成，
         * 只能自己想起来去点「刷新」。
         *
         * 判据用关键字而不是 AST：AST 分类器在首屏之外，而且只吃单条语句；
         * 这里要做的决定只是「要不要多跑一次 schemaRefresh」——那是纯读、
         * 幂等、开销可控。**宁可多刷一次，也不要让树停在旧结构上。**
         */
        if (/\b(?:create|alter|drop|rename|truncate)\b/i.test(req.sql)) {
          void onRefreshConnSchema(req.connId);
        }
        return out;
      } finally {
        // 任何出口（含 throw）都不留残留登记 —— 否则同一 queryId 的后续取消
        // 会被误判成「仍在前置流程」。exitPreflight 幂等，重复调用无害。
        gate.exitPreflight(req.queryId);
      }
    },
    [ensureConnection, ensurePgDatabase, connections, confirmDanger, sqlConnId, onRefreshConnSchema, onConnectNode],
  );
  const onCancelSql = useCallback(async (queryId: string) => {
    /**
     * 0.8.0（#68）：先试本地闸门 —— 该 queryId 还在前置流程（主进程尚未注册）时，
     * 由闸门标记中止并返回 true，onRunSql 会在发给主进程之前停下。
     * 未命中（查询已在主进程执行 / 已结束）→ 交给 cancelQuery 走 KILL QUERY，
     * 其返回值语义不变（false = 找不到句柄，#39 已让 UI 如实提示）。
     */
    if (queryCancelGateRef.current.requestCancel(queryId)) return true;
    return backend.queryCancel(queryId);
  }, []);

  // ---- 应用筛选 ----
  /**
   * 已应用的条件数：从 `openTab.filter` 派生（**唯一真值**），不读草稿。
   * 这样徽标只会在「真的筛了数据」之后才亮，且切表自动跟随。
   * 🔴 用 `effectiveConditionCount` 而不是 `conditionCount`：后者把「未选字段/未填值」
   *    的半截行也数进去，会宣称「筛选 (2)」而 WHERE 里其实只有 1 条（甚至 0 条）。
   */
  const appliedFilter = openTab?.filter ?? null;
  const filterCount = appliedFilter ? effectiveConditionCount(appliedFilter) : 0;

  /** 打开弹窗：把草稿种子设为当前已应用的筛选（没有就空） */
  const openFilter = useCallback(() => {
    if (openTab) beginFilterDraft(openTab.id, openTab.filter ?? emptyFilter());
  }, [openTab, beginFilterDraft]);

  // 草稿预览、按钮和执行入口复用同一次编译，空筛选与编译失败不能混淆。
  const draftTable = openTab?.id === filterTabId ? openTab.table : null;
  const draftColumns = useMemo(() => draftTable ? filterableColumns(draftTable) : [], [draftTable]);
  const draftPreview = useMemo(() => openTableSqlPreview(
    filterDraft, draftTable?.postgres ? draftColumns : undefined, draftTable?.kind === 'view'),
    [filterDraft, draftTable, draftColumns]);
  const applyFilter = useCallback(() => {
    if (!openTab || !draftTable || !filterDraft || draftPreview.error) return;
    const next = filterDraft;
    closeFilter();
    void loadTable(
      openTab.id,
      { connId: openTab.connId, database: openTab.database, tableName: openTab.tableName, table: openTab.table },
      reloadViewOptions(openTab, next),
    );
  }, [openTab, draftTable, filterDraft, draftPreview.error, closeFilter, loadTable]);

  const clearFilter = useCallback(() => {
    const next = emptyFilter();
    // 「清除」是立即生效的动作（不是草稿）：同时收掉弹窗并重载数据
    closeFilter();
    if (openTab)
      void loadTable(
        openTab.id,
        { connId: openTab.connId, database: openTab.database, tableName: openTab.tableName, table: openTab.table },
        reloadViewOptions(openTab, next),
      );
  }, [openTab, closeFilter, loadTable]);

  const focusRegion = useCallback((target: WorkspaceTarget) => {
    const query = ws.active?.kind === 'query' ? ws.active : null;
    if (query?.focusMode && query.focusMode !== 'split' && query.focusMode !== target) {
      ws.patchQuery(query.id, { focusMode: 'split' });
    }
    if (target === 'tree' || target === 'detail') setMaximized(false);
    if (target === 'tree') setSidebarHidden(false);
    if (target === 'detail') {
      if (narrow) setNarrowDetailOpen(true);
      else setDetailCollapsed(false);
    }
    requestAnimationFrame(() => {
      if (!focusWorkspaceTarget(target)) setToast('当前视图没有可聚焦的目标');
    });
  }, [ws, narrow, setToast]);

  // 只在查看中心或跳转时枚举改动，滚动与选择热路径仅读标签计数。
  const pendingCount = ws.tabs.reduce((sum, tab) => sum + (tab.kind === 'query' ? 0 : tab.dirtyCount), 0);
  const pendingChanges = useCallback(() => collectPendingChanges(
    ws.tabs, sources, (id) => connections.find((c) => c.id === id)?.name ?? '未命名连接',
  ), [ws.tabs, sources, connections]);

  const revealChange = useCallback(({ tabId, row, col }: PendingChangeTarget) => {
    const tab = ws.getTable(tabId);
    if (!tab) return;
    setChangesOpen(false);
    setBrowseMode(false);
    ws.activate(tabId);
    const column = tab.table.columns[col ?? 0]?.name;
    requestAnimationFrame(() => {
      if (!column || !gridRef.current?.focusCell(row, column)) setToast('该修改已不可定位');
    });
  }, [ws, setToast]);

  const runWorkspaceAction = useCallback((action: WorkspaceAction) => {
    if (documentTab) {
      if (action === 'refresh-data') { (mongoPaneRef.current ?? redisPaneRef.current)?.refresh(); return; }
      if (['open-history', 'open-sql-file', 'save-sql-as', 'grid-column-finder', 'open-object', 'data-forward', 'data-back', 'export', 'filter'].includes(action)) return;
    }
    switch (action) {
      case 'open-history': setQueryHistoryOpen(true); break;
      case 'filter': openFilter(); break;
      case 'export':
        if (openTab) setExportTarget({ connId: openTab.connId, database: openTab.database, table: openTab.table });
        else if (!fileRef.current?.exportResult()) setToast('请选择一个可导出的结果');
        break;
      case 'transfer-tasks': setTransferTasksOpen(true); break;
      case 'data-back':
      case 'data-forward': {
        const back = action === 'data-back';
        if (back ? navigation.back : navigation.forward) void navigation.go(back ? -1 : 1);
        else setToast('当前没有可用的表浏览记录');
        break;
      }
      case 'pending-changes': setChangesOpen(true); break;
      case 'next-change':
      case 'prev-change': {
        const current = openTab ? { tabId: openTab.id, ...activeCellByTab[openTab.id] } : null;
        const target = adjacentPendingChange(pendingChanges(), current, action === 'next-change' ? 1 : -1);
        if (target) revealChange(target);
        else setToast('没有待提交修改');
        break;
      }
      case 'toggle-sidebar': setMaximized(false); setSidebarHidden((v) => !v); break;
      case 'toggle-detail': toggleDetail(); break;
      case 'maximize-workspace': setMaximized((v) => !v); break;
      case 'cycle-focus':
      case 'cycle-focus-back': cycleWorkspaceFocus(action === 'cycle-focus' ? 1 : -1); break;
      case 'open-object': setQuickObjects(true); setPaletteOpen(true); break;
      case 'refresh-data':
        if (openTab) void reloadTableData(openTab.id);
        else setToast('请先打开一张表');
        break;
      case 'refresh-schema': void onRefreshSchemas(); break;
      case 'open-shortcuts': setShortcutsOpen(true); break;
      case 'grid-column-finder': openColumnFinder(); break;
      case 'save': requestSaveActive(); break;
      case 'open-sql-file':
      case 'save-sql-as':
        if (!fileRef.current?.fileCommand(action === 'open-sql-file' ? 'open' : 'save-as')) {
          setToast('请先打开查询编辑器（⌘T）');
        }
        break;
    }
  }, [navigation, openTab, openFilter, activeCellByTab, pendingChanges, revealChange, setToast, toggleDetail,
    reloadTableData, onRefreshSchemas, openColumnFinder, requestSaveActive, documentTab]);

  // ---- 全局快捷键（§9.2 键盘优先）----
  // 必须挂在 window 上：焦点可能在树、工具栏、弹窗里，
  // 只挂网格容器会导致 ⌘S / ⌘K 时灵时不灵（真机实测抓到过）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // T13：输入法组合期的按键整段放行（F12 兜底键也在内 —— 组合期不该开浮层）
      if (isImeComposing(e)) return;
      /**
       * 0.7.5：焦点现场两档判定（都**不得含 `cm-*` 字面量**，见 isTextEditingTarget 注释）：
       *  - `inEditable`（宽）：input / textarea / contenteditable —— 含 SQL 编辑器主体
       *    （CodeMirror 的 .cm-content 本身就是 contenteditable），用来拦 F12 列定位浮层
       *    （任何可编辑控件里打字都不该弹浮层）。
       *  - `inFormField`（窄）：只认 input / textarea —— SQL 编辑器主体是 contenteditable
       *    的 DIV，天然落在窄判定之外，⌘W/⌘T/⌘S 在里面仍是**有效全局命令**
       *    （e2e:ui 的「Meta+w 关查询 tab」正依赖此点）。
       */
      const inEditable = isTextEditingTarget(e.target);
      const inFormField =
        e.target instanceof HTMLElement &&
        (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA');
      /**
       * T13：模态打开时，全局快捷键**不进背景**。
       *
       * 原实现在偏好设置面板开着时按 ⌘T，会在面板背后新建一个标签（真机 e2e
       * K5.2 抓到）—— 用户眼前的模态并没有「吃掉」键盘。这里用统一闸门收口：
       * `.modal-mask` 是全仓模态的唯一外壳类，只要它在，除 Esc 之外一律放行给
       * 模态自己的 keydown 处理（Esc 仍留给模态关闭，见各弹窗的 onKey）。
       */
      if (e.key !== 'Escape' && document.querySelector('.modal-mask')) {
        // 例外：命令面板已开时，⌘K 仍是它自己的开关（否则开了只能靠 Esc 关）
        const m = e.metaKey || e.ctrlKey;
        const paletteOnly =
          document.querySelectorAll('.modal-mask').length === 1 &&
          !!document.querySelector('.palette');
        if (!(paletteOnly && m && e.key.toLowerCase() === 'k')) return;
      }
      const workspaceTarget = workspaceFocusHotkey(e);
      if (workspaceTarget) {
        focusRegion(workspaceTarget);
        e.preventDefault();
        return;
      }
      if (documentTab && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && !document.querySelector('.modal-mask')) {
        const key = e.key.toLowerCase();
        if (mongoTab) {
          const mongoAction = mongoActionForKey(key);
          if (mongoAction === 'mongo-query') mongoPaneRef.current?.query();
          else if (mongoAction === 'mongo-stop') mongoPaneRef.current?.cancel();
          else if (mongoAction === 'mongo-filter') mongoPaneRef.current?.focusFilter();
          else if (key === 's') requestSaveActive();
          else if (key === 'w' && ws.activeId) requestCloseTab(ws.activeId);
          if (mongoAction || ['s', 'w', 't'].includes(key)) { e.preventDefault(); return; }
        }
        const redisAction = redisTab ? redisActionForKey(key) : undefined;
        if (redisAction === 'redis-stop') redisPaneRef.current?.cancel();
        else if (redisAction === 'redis-search') redisPaneRef.current?.focusSearch();
        else if (redisAction === 'redis-command' && (e.target as HTMLElement)?.closest('.redis-command')) redisPaneRef.current?.runCommand();
        else if (key === 's') requestSaveActive();
        else if (key === 'w' && ws.activeId) requestCloseTab(ws.activeId);
        if (redisAction || ['s', 'w', 't'].includes(key)) { e.preventDefault(); return; }
      }
      const action = workspaceActionForKey(e);
      if (action) {
        if ((inFormField && action !== 'export') || (inEditable && ['data-back', 'data-forward', 'grid-column-finder', 'next-change', 'prev-change'].includes(action))) return;
        runWorkspaceAction(action);
        e.preventDefault();
        return;
      }
      const meta = e.metaKey || e.ctrlKey;
      if (!meta) return;
      const k = e.key.toLowerCase();
      /**
       * 0.7.5：焦点在**表单控件**内时，放行「会打断输入现场」的最小组合集合。
       *
       *  - ⌘W / ⌘T / ⌘S：关标签 / 开查询 / 保存会直接丢掉表单里正在输入的内容，
       *    所以放行给表单自己（CodeMirror 不在此列，见 inFormField 注释）。
       *
       * ⌘K / ⌘, / ⌘⇧F / ⌘⇧[ / ⌘⇧] / ⌘1-9 一律保持全局 —— 命令面板、偏好、
       * 筛选、跳标签从任何地方都应可用，不做一刀切。K1（树焦点 ⌘T/⌘W）、
       * K2（网格 F12）、K5（模态 ⌘T 不进背景）的落点都不是表单控件，行为不变。
       *
       * 🔴 SQL 编辑器（.cm-editor）刻意**不在** inFormField 内：那里 ⌘W 关标签、
       *    ⌘T 开查询、⌘S 存片段都是有效全局命令（e2e:ui 的 Meta+w 关查询 tab
       *    正依赖它），放行会让这些键在编辑器里变哑。
       */
      if (inFormField && !e.shiftKey && (k === 'w' || k === 't' || k === 's')) {
        return;
      }
      if (k === 'k') {
        setPaletteOpen((v) => !v);
        e.preventDefault();
      } else if (k === 's') {
        // T12 / I04 裁定：⌘S 归「保存表修改」；SQL 标签下改为保存片段，
        // 任何标签下都必须有明确反馈（细节见 requestSaveActive 的注释）。
        requestSaveActive();
        e.preventDefault();
      } else if (k === 't' && !e.shiftKey) {
        newQueryTab(); // ⌘T 新建查询标签（§9.1）
        e.preventDefault();
      } else if (k === 'w' && !e.shiftKey) {
        if (ws.activeId) requestCloseTab(ws.activeId); // ⌘W 关闭当前标签
        e.preventDefault();
      } else if (k === 'f' && e.shiftKey) {
        /**
         * P1-15：⌘⇧F 打开筛选。
         *
         * 键位在 `action-catalog` 里早就给了 `filter`（⇧⌘F，原生菜单也认），
         * 但**页面这一层从来没接** —— 纯浏览器 demo（无菜单）按下去毫无反应；
         * 真机上菜单拦走了事件，所以只有 demo 路径是哑的。审计把它列成
         * 「筛选器无直接快捷键」，指的就是这条断链。
         *
         * 只在表标签下生效：没有表就没有可筛的对象，此时直接吞掉键、
         * 不弹一个空面板（openFilter 需要 openTab 才能种子化草稿）。
         */
        if (openTab) {
          openFilter();
          e.preventDefault();
        }
      } else if (k === '[' && e.shiftKey) {
        ws.cycle(-1);
        e.preventDefault();
      } else if (k === ']' && e.shiftKey) {
        ws.cycle(1);
        e.preventDefault();
      } else if (k === ',') {
        // V5：⌘, 打开偏好设置（macOS 惯例；Electron 下菜单层也转发同命令，
        // 页面分支作纯浏览器 demo 兜底 —— 两边最终都落到 setPrefsOpen(true)）
        setPrefsOpen(true);
        e.preventDefault();
      } else if ((k === '/' || k === '?') && e.shiftKey) {
        // 0.11.0 UX-01：⇧⌘/ 打开快捷键一览。
        // 🔴 键位不是 ⌘/：实测 ⌘/ 已被 sql-comment（scope=sql）占用，全局抢它
        // 会被原生菜单抢先拦截、SQL 注释从此失效（目录的跨层冲突门禁会报红）。
        // 🔴 必须同时认 `'/'` 与 `'?'`：⇧+/ 在 US 布局下 `e.key` 是 `'?'`，
        //    只判 `'/'` 会让这个键**永远按不出来**（首轮实测就是死在这里）。
        setShortcutsOpen((v) => !v);
        e.preventDefault();
      } else if (k === 'p' && e.shiftKey) {
        // 0.11.0 UX-02：⌘⇧P 命令面板别名（VS Code / JetBrains 肌肉记忆）。
        // 目录里登记为 open-palette 的 aliases，与 ⌘K 并存、落到同一个 state。
        setPaletteOpen((v) => !v);
        e.preventDefault();
      } else if (/^[1-9]$/.test(k) && !e.shiftKey) {
        // T12 / 报告 §4.2：原条件带 `ws.tabs.length <= 9`，标签超过 9 个时
        // **前九个也一起失效**（用户按 ⌘1 莫名其妙没反应）。越界由 jumpTo 自己兜。
        ws.jumpTo(Number(k) - 1);
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newQueryTab, requestCloseTab, ws, requestSaveActive, openColumnFinder, openFilter, openTab, focusRegion, runWorkspaceAction, documentTab, redisTab, mongoTab]);

  // ---- 命令面板候选项 ----
  const paletteItems: PaletteItem[] = useMemo(() => {
    const out: PaletteItem[] = [];
    if (!paletteOpen) return out;
    for (const [connId, catalog] of Object.entries(pgCatalogs)) {
      const database = catalog.database;
      if (!database) continue;
      const name = connections.find((c) => c.id === connId)?.name;
      for (const schema of database.schemas) for (const object of schema.objects) {
        if (!('columns' in object)) continue;
        out.push({
          id: pgTreeKey(connId, 'object', database.name, schema.name, object.kind, object.name, '', ''),
          title: object.name,
          subtitle: [name, database.name, schema.name].filter(Boolean).join(' · '),
          badge: PG_OBJECT_LABELS[object.kind],
          lastUsedAt: recentTables[pgWorkspaceTableKey(connId, database.name, schema.name, object.name)],
        });
      }
    }
    for (const [connId, dbs] of Object.entries(schemas)) {
      const connectionName = connections.find(c => c.id === connId)?.name;
      for (const db of dbs) {
        for (const t of db.tables) {
          out.push({
            id: `${connId}:${db.name}:${t.name}`,
            title: t.name,
            subtitle: [connectionName, db.name].filter(Boolean).join(' · '),
            badge: t.kind === 'view' ? '视图' : '表',
            // P1-14：带上「最近使用」时间，排序才会把常看的表排前面
            lastUsedAt: recentTables[`${connId}:${db.name}:${t.name}`],
          });
        }
      }
    }
    if (quickObjects) return out.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
    // C5 收藏表置顶（稳定排序：收藏组/普通组内部保持原序）。
    // 依赖 paletteOpen：每次打开面板重读 localStorage，收藏后 ⌘K 立即生效。
    const favSet = new Set(loadFavorites());
    out.sort((a, b) => (favSet.has(a.id) ? 0 : 1) - (favSet.has(b.id) ? 0 : 1));

    /**
     * V20 / V19：两条动作条目置顶。
     *
     * 🔴 id 用 `cmd:` 前缀与表条目的「连接:库:表」区分 —— onPickTable 见到这个
     *    前缀就转动作分派，否则会被当成三元组去开一张不存在的表（静默 no-op）。
     *    置顶是因为结果只显示前 10 条，藏在表里等于没有。
     */
    const stripeCol = openTab ? (groupStripeByTab[openTab.id] ?? null) : null;
    out.unshift(
      {
        id: 'cmd:openColumnFinder',
        title: '列列表快速定位',
        subtitle: 'F12 · 在当前网格按列名定位',
        badge: '命令',
      },
      {
        id: 'cmd:toggleGroupStripe',
        title: '按列分组着色',
        subtitle: stripeCol ? `当前：${stripeCol}（执行后关闭）` : '按当前列的值交替着色（执行后开启）',
        badge: '命令',
      },
      // V23：磁盘有初始标签的窗口是"任务窗口"，但它同样可以有当前表 ——
      // 只在真的开着表标签时才提示这条，空工作区里搜出来点了也只是报错。
      ...(openTab && !openTab.pg
        ? [
            {
              id: 'cmd:openInNewWindow',
              title: '在新窗口打开当前表',
              subtitle: `⌘⇧N · ${openTab.database}.${openTab.tableName}（对照查看）`,
              badge: '命令',
            } as PaletteItem,
          ]
        : []),
    );
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [schemas, pgCatalogs, paletteOpen, openTab, groupStripeByTab, recentTables, quickObjects, connections]);

  /**
   * 0.10.0 P1-05：命令面板 # 连接 scope。
   * 只从内存 connections 构建，不新增 IPC；状态徽章与颜色标签都取现有字段。
   */
  const paletteConnectionItems: PaletteItem[] = useMemo(
    () =>
      connections.map((c) => {
        const st = connStates[c.id]?.state;
        const live = st === 'connected' || st === 'busy';
        return {
          id: `conn:${c.id}`,
          title: c.name,
          subtitle: `${c.group ?? '未分组'} · ${c.host}:${c.port}${c.defaultDatabase ? `/${c.defaultDatabase}` : ''}`,
          badge: live ? '已连接' : st === 'connecting' ? '连接中' : '未连接',
        };
      }),
    [connections, connStates],
  );

  /** 选中连接：已连接 → 在树里定位；未连接 → 走既有握手（含密码提示） */
  const onPickConnection = useCallback(
    async (item: PaletteItem) => {
      setPaletteOpen(false);
      const id = item.id.startsWith('conn:') ? item.id.slice(5) : item.id;
      const cfg = connections.find((c) => c.id === id);
      if (!cfg) {
        setToast('连接已不存在，请刷新连接列表');
        return;
      }
      setActiveKey(`conn:${cfg.id}`);
      setExpanded((prev) => new Set(prev).add(`conn:${cfg.id}`));
      const st = connStatesRef.current[cfg.id]?.state;
      if (st === 'connected' || st === 'busy') {
        setToast(`当前连接：${cfg.name}`);
        return;
      }
      await onConnectNode(cfg);
    },
    [connections, onConnectNode, setToast],
  );

  /**
   * V19：命令面板里的「按列分组着色」开关 —— 作用于【当前列】。
   *
   * 当前列取详情面板的激活格（cell）。App 层能拿到的"当前列"只有这一处
   * （网格的焦点列没有上抛），没有激活格时就退化为"关掉已开启的列"，
   * 不猜一个列去着色 —— 猜错的着色比不着色更误导。
   */
  const toggleGroupStripeCurrent = useCallback(() => {
    if (!openTab) {
      setToast('没有打开的表标签，无法按列分组着色');
      return;
    }
    const cur = groupStripeByTab[openTab.id] ?? null;
    const col = cell?.column ?? '';
    const target = col !== '' && col !== cur ? col : null;
    toggleGroupStripe(openTab.id, target);
    setToast(target ? `已按「${target}」分组着色（再执行一次关闭）` : '已关闭分组着色');
  }, [openTab, groupStripeByTab, cell, toggleGroupStripe]);

  /**
   * V23：把当前表在**新窗口**打开（对照查看）。
   *
   * 主进程负责建窗口（复用 createMainWindow，玻璃/交通灯/关闭守卫都带上），
   * 这里只需把三元组发过去。失败原因（如超过窗口数上限）由主进程给中文消息，
   * 直接 toast —— 绝不静默失败（点了没反应是本项目反复治理的缺陷形态）。
   */
  const openCurrentInNewWindow = useCallback(() => {
    if (!openTab) {
      setToast('没有打开的表标签，无法在新窗口打开');
      return;
    }
    if (openTab.table.postgres) {
      setToast('PostgreSQL 暂不支持在新窗口打开同一对象');
      return;
    }
    // ⚠️ 刻意不在这里判 hasIpc()：demo 后端的 openWindowInNew 也会返回
    //    「需要桌面应用环境」的中文原因 —— 让失败原因只有一处口径，
    //    不留两套并行的环境判断（那种分叉最难保持一致）。
    void backend
      .openWindowInNew({ connId: openTab.connId, database: openTab.database, table: openTab.tableName })
      .then((r) => {
        setToast(r.ok ? `已在新窗口打开 ${openTab.database}.${openTab.tableName}` : (r.message ?? '新窗口创建失败'));
      })
      .catch((e) => setToast(`打开新窗口失败：${e instanceof Error ? e.message : String(e)}`));
  }, [openTab]);

  /**
   * V21：手动检查更新。
   *
   * 与启动期静默检查的区别：用户主动点了就**一定要有回执** ——
   * 哪怕结论是「开发模式不检查更新」，也要说出来，否则就是"点了没反应"。
   */
  const checkUpdate = useCallback(() => {
    // 同 openCurrentInNewWindow：环境判断交给后端（demo 后端也返回明确中文原因），
    // 这里不重复判 hasIpc()，避免两套口径分叉。
    setToast('正在检查更新…');
    void backend
      .appCheckUpdate()
      .then((r) => {
        // 有更新时主进程已弹原生对话框给「前往下载」，这里只补一条状态提示
        setToast(r.message);
      })
      .catch((e) => setToast(`检查更新失败：${e instanceof Error ? e.message : String(e)}`));
  }, []);

  const onPickTable = useCallback(
    (item: PaletteItem) => {
      setPaletteOpen(false);
      // V20 / V19：`cmd:` 前缀是动作条目，不能按「连接:库:表」拆
      if (item.id === 'cmd:openColumnFinder') {
        openColumnFinder();
        return;
      }
      if (item.id === 'cmd:toggleGroupStripe') {
        toggleGroupStripeCurrent();
        return;
      }
      if (item.id === 'cmd:openInNewWindow') {
        openCurrentInNewWindow();
        return;
      }
      if (item.id.startsWith('pg:') || item.id.startsWith('redis:')) {
        const node = findTreeNode(treeRoots, item.id);
        if (node) onOpenObject(node);
        return;
      }
      setBrowseMode(false);
      const [connId, database, tableName] = item.id.split(':');
      if (connId && database && tableName) openTableTab(connId, database, tableName);
    },
    [openTableTab, openColumnFinder, toggleGroupStripeCurrent, openCurrentInNewWindow, onOpenObject, treeRoots],
  );

  const treeConnectionId = useMemo(() => treeCommandConnectionId(treeRoots, activeKey), [treeRoots, activeKey]);
  const tabConnectionId = activeTab?.connId;
  const readOnlyTarget = readOnlyCommandTarget(connections, treeConnectionId, tabConnectionId);
  const readOnlyContext = useRef({ treeConnectionId, tabConnectionId });
  readOnlyContext.current = { treeConnectionId, tabConnectionId };
  const createDatabaseTarget = createDatabaseCommandTarget(connections, treeConnectionId, tabConnectionId, sqlConnId);

  // ---- 命令面板：命令集 = 内置 + 片段（P1-3 最小版：列表 + 插入） ----
  const paletteCommands: CommandDef[] = useMemo(
    () => {
      const nameOf = new Map(connections.map((c) => [c.id, c.name]));
      const preferred = new Set(openTab
        ? ['filter', 'refresh-data', 'grid-column-finder', 'export', ...(openTab.dirtyCount ? ['pending-changes', 'save'] : [])]
        : activeTab?.kind === 'query' ? ['open-history', 'save', 'save-sql-as', 'open-sql-file']
          : ['newConnection', 'newQuery', 'open-object']);
      const commands: CommandDef[] = [
        ...BUILTIN_COMMANDS.flatMap((command) => {
          if (command.action === 'toggleReadOnly') return [{
            ...command,
            disabled: !readOnlyTarget,
            subtitle: readOnlyTarget
              ? `${readOnlyTarget.name} · ${readOnlyTarget.readOnly ? '关闭' : '开启'}只读模式`
              : '请选择一个明确的连接。树选中与当前标签冲突时无法切换',
          }];
          if (command.action === 'createDatabase') {
            if (!createDatabaseTarget) return [];
            return [{
              ...command,
              disabled: createDatabaseTarget.readOnly,
              subtitle: `${createDatabaseTarget.name} · ${createDatabaseTarget.readOnly ? '只读连接不允许建库' : '新建数据库'}`,
            }];
          }
          return [command];
        }),
        ...workspaceFocusCommands(),
        ...workspaceCommands.map(cmd => cmd.action === 'open-history' ? { ...cmd, keywords: ['历史', 'history'] } : cmd),
        ...snippets.map((s) => snippetToCommand(s, nameOf.get(s.connectionId))),
        /**
         * 0.7.5：给两条「有契约、无 UI」的 IPC 各补一个最小入口。
         * 这两条通道在 main/preload 都已注册，但 backend.ts（本轮禁改）没有
         * 对应的包装方法，所以用 hasIpc() 守卫后直连 window.dbStudio。
         * 其余四条不补，原因见本轮报告。
         */
        {
          id: 'cmd.clearHistory',
          action: 'clearHistory',
          title: '清空查询历史',
          subtitle: '删除所有连接的非星标查询，保留星标记录',
          badge: '命令',
          keywords: ['history', 'clear', '历史', '清空'],
        },
        {
          id: 'cmd.showRunningQueries',
          action: 'showRunningQueries',
          title: '显示运行中的查询',
          subtitle: '查看当前仍在执行的 SQL（query:running）',
          badge: '命令',
          keywords: ['running', 'query', '进程', '运行中'],
        },
      ];
      const redisNode = activeKey ? findTreeNode(treeRoots, activeKey) : null;
      if (redisNode?.redis || redisNode?.connection?.type === 'redis') commands.push({
        id: 'cmd.redis-open-browser', action: 'redis-open-browser', title: labelOf('redis-open-browser'), subtitle: 'Redis', badge: '命令', preferred: true,
      });
      if (redisTab) commands.push({
        id: 'cmd.redis-search', action: 'redis-search', title: labelOf('redis-search'), subtitle: displayOf('redis-search') ?? '', badge: '命令', preferred: true,
      });
      if (redisNode?.mongo?.target) commands.push({
        id: 'cmd.mongo-open-browser', action: 'mongo-open-browser', title: labelOf('mongo-open-browser'), subtitle: 'MongoDB', badge: '命令', preferred: true,
      });
      if (mongoTab) commands.push({
        id: 'cmd.mongo-filter', action: 'mongo-filter', title: labelOf('mongo-filter'), subtitle: displayOf('mongo-filter') ?? '', badge: '命令', preferred: true,
      });
      const available = documentTab ? commands.filter(({ action }) => !action.startsWith('snippet:') && ![
        'newQuery', 'open-history', 'open-sql-file', 'save-sql-as', 'openInNewWindow', 'createDatabase', 'clearHistory', 'showRunningQueries', 'grid-column-finder',
        'open-object', 'data-forward', 'data-back', 'export', 'filter', 'refresh-schema', 'focus-sql', 'focus-detail', 'toggle-detail', 'next-change', 'prev-change',
      ].includes(action)) : commands;
      return available.map(c => preferred.has(c.action) ? { ...c, preferred: true } : c);
    },
    [snippets, connections, !!openTab, openTab?.dirtyCount, activeTab?.kind, documentTab, mongoTab, redisTab, activeKey, treeRoots, readOnlyTarget, createDatabaseTarget],
  );

  /**
   * V4：命令面板 `refresh` 的真实副作用。
   *
   * 「刷新当前对象」的合理语义分两层：
   *  1. 有激活的表 tab → 重拉该表数据（与状态栏刷新同链路，keepSort/keepFilter）；
   *  2. 查询 tab / 无表 tab → 退化为刷新树 schema。
   * 两条都不是空操作 —— V4 治理的核心就是「能搜到的命令必须有可观测副作用」。
   */
  const refreshCurrent = useCallback(() => {
    if (openTab) {
      if (hiddenViewBlocked(openTab.loadError)) return;
      void loadTable(
        openTab.id,
        { connId: openTab.connId, database: openTab.database, tableName: openTab.tableName, table: openTab.table },
        { keepSort: true, sorts: openTab.sorts, filter: openTab.filter },
      );
      setToast(`已刷新 ${openTab.database}.${openTab.tableName}`);
      return;
    }
    void onRefreshSchemas();
  }, [openTab, loadTable, onRefreshSchemas]);

  const toggleReadOnlyCurrent = useCallback(async () => {
    if (!readOnlyTarget) return;
    try {
      const { connections: current } = await backend.connList();
      const { treeConnectionId, tabConnectionId } = readOnlyContext.current;
      const cfg = readOnlyCommandTarget(current, treeConnectionId, tabConnectionId);
      if (!cfg || cfg.id !== readOnlyTarget.id || cfg.readOnly !== readOnlyTarget.readOnly || connectionTargetChanged(readOnlyTarget, cfg)) {
        setToast('连接目标或只读状态已改变，请重新选择命令');
        return;
      }
      const next = !cfg.readOnly;
      await backend.connSave({ config: { ...cfg, readOnly: next } });
      await reloadConnections();
      setToast(`${cfg.name} 已${next ? '开启' : '关闭'}只读模式${next ? '（所有写操作将被主进程拦截）' : ''}`);
    } catch (e) {
      setToast(`切换只读失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }, [readOnlyTarget, reloadConnections]);

  const onPaletteCommand = useCallback(
    (action: string) => {
      const command = workspaceCommands.find((item) => item.action === action);
      if (command) {
        setPaletteOpen(false);
        requestAnimationFrame(() => runWorkspaceAction(command.action));
        return;
      }
      const focusTarget = WORKSPACE_TARGETS.find((target) => action === `focus-${target}`);
      if (focusTarget) {
        focusRegion(focusTarget);
        return;
      }

      setPaletteOpen(false);
      if (action === 'newConnection') setEditorState('new');
      else if (action === 'newQuery') newQueryTab();
      else if (action === 'mongo-filter') requestAnimationFrame(() => mongoPaneRef.current?.focusFilter());
      else if (action === 'redis-search') requestAnimationFrame(() => redisPaneRef.current?.focusSearch());
      else if (action === 'redis-open-browser' || action === 'mongo-open-browser') {
        const node = activeKey ? findTreeNode(treeRoots, activeKey) : null;
        if (node) onOpenObject(node);
      }
      else if (action === 'toggleTheme') cycleTheme();
      // V4：三条假命令治理 —— 全部接线到真实副作用
      else if (action === 'refresh') { if (documentTab) (mongoPaneRef.current ?? redisPaneRef.current)?.refresh(); else refreshCurrent(); }
      else if (action === 'toggleReadOnly') void toggleReadOnlyCurrent();
      else if (action === 'openPreferences') setPrefsOpen(true);
      // V21 / V23：应用维护与多窗口（与原生菜单同一动作，口径唯一）
      else if (action === 'checkUpdate') checkUpdate();
      else if (action === 'openInNewWindow') openCurrentInNewWindow();
      // F2 字体缩放（与原生菜单共用同一入口）
      else if (action === 'fontZoomIn') zoomStep('in');
      else if (action === 'fontZoomOut') zoomStep('out');
      else if (action === 'fontZoomReset') zoomStep('reset');
      /**
       * P1-15：命令面板的「筛选当前表」。
       * 与 ⌘⇧F / 原生菜单 / 工具栏按钮同一个 `openFilter` —— 不另写一套种子逻辑；
       * 没表标签时明确说一句，而不是静默无反应（V4「假命令治理」的口径）。
       */
      else if (action === 'filter') {
        if (openTab) openFilter();
        else setToast('筛选需要先打开一张表标签');
      }
      else if (action === 'createDatabase') {
        if (createDatabaseTarget && !createDatabaseTarget.readOnly) {
          void openCreateDb(createDatabaseTarget.id);
        }
      }
      /**
       * 0.7.5：两条最小 IPC 入口。契约与 handler 都在，但 backend.ts 没有包装方法
       * （本轮禁改），因此用 hasIpc() 守卫后直连 window.dbStudio；demo 模式给明确
       * 中文回执，绝不静默无反应（V4 口径）。失败也把 error.message 带出来。
       */
      else if (action === 'clearHistory') {
        if (!hasIpc()) {
          setToast('当前是 demo 模式，没有可清空的查询历史');
          return;
        }
        void confirm({
          title: '清空非星标历史？', message: '将删除所有连接的非星标查询历史。星标记录会保留，此操作无法撤销。',
          danger: true, confirmLabel: '清空非星标历史',
        }).then(async accepted => {
          if (!accepted) return;
          const result = await window.dbStudio.historyClear(null, false);
          if (!result.ok) throw new Error(result.error.message);
          setHistoryReload(n => n + 1);
          setToast(`已清空 ${result.data} 条查询历史，已保留星标`);
        }).catch(e => setToast(`清空历史失败：${e instanceof Error ? e.message : String(e)}`));
      }
      else if (action === 'showRunningQueries') {
        if (!hasIpc()) {
          setToast('当前是 demo 模式，没有运行中的查询');
          return;
        }
        void window.dbStudio
          .queryRunning()
          .then((r) => {
            if (!r.ok) {
              setToast(`查询运行中的查询失败：${r.error.message}`);
              return;
            }
            const list = r.data;
            setToast(
              list.length === 0
                ? '当前没有运行中的查询'
                : `运行中的查询（${list.length}）：${list.map((q) => q.queryId).join('、')}`,
            );
          })
          .catch((e) => setToast(`查询运行中的查询失败：${e instanceof Error ? e.message : String(e)}`));
      }
      else if (action.startsWith('snippet:')) {
        // T04/R06：按 (connectionId, database, name) 精确回查同名片段
        const s = findSnippetByAction(snippets, action);
        if (!s) {
          setToast('找不到该片段（可能已被删除或归属连接已变更）');
          return;
        }
        fillSqlToEditor(s.sql);
        setToast(s.database ? `已插入片段：${s.name}（${s.database}）` : `已插入片段：${s.name}`);
      } else setToast(`执行命令：${action}`);
    },
    [newQueryTab, cycleTheme, snippets, fillSqlToEditor, zoomStep, refreshCurrent, toggleReadOnlyCurrent, checkUpdate, openCurrentInNewWindow, openFilter, openTab, activeKey, createDatabaseTarget, openCreateDb, focusRegion, runWorkspaceAction, treeRoots, onOpenObject, documentTab],
  );

  // ---- F1 原生菜单命令订阅 ----
  // macOS 菜单加速键在菜单层拦截、页面 keydown 收不到 → 不会双重触发；
  // 既有 window keydown 处理保留，作纯浏览器 demo（无菜单）的兜底。
  // ⚠️ 通道名只能写字面量：渲染层不许 value-import shared 实现（S2 红线）。
  useEffect(() => {
    if (!hasIpc()) return;
    const off = window.dbStudio.on('event:menuCommand', (payload) => {
      const cmd = (payload as { command?: string } | null)?.command;
      if (!cmd || document.querySelector('.modal-mask')) return;
      if (documentTab && ['new-query', 'grid-add-row', 'filter', 'export', 'import', 'design-table', 'open-in-new-window', 'refresh-schema'].includes(cmd)) {
        setToast('此操作需要 SQL 查询或数据表标签');
        return;
      }
      switch (cmd) {
        case 'new-connection': setEditorState('new'); break;
        case 'new-query': newQueryTab(); break;
        case 'close-tab': if (ws.activeId) requestCloseTab(ws.activeId); break;
        case 'open-palette': setPaletteOpen(true); break;
        case 'save': requestSaveActive(); break;
        /**
         * T19：数据菜单「新增空白行」。
         * 与工具栏/右键/⌥⌘N 共用 `onAddBlankRow` —— 菜单只负责把上下文送进来
         * （当前激活表标签的 source），不做第二套判定。
         */
        case 'grid-add-row': {
          // 菜单是 global scope（目录硬规则：局部动作不进原生菜单）⇒ 渲染层按上下文兜底
          if (!openTab) {
            setToast('新增空白行需要先打开一张表标签');
            break;
          }
          const s = sources.get(openTab.id);
          if (!s) {
            setToast('该表标签还没加载数据，暂时不能新增行');
            break;
          }
          onAddBlankRow(openTab.id, s);
          break;
        }
        case 'filter': openFilter(); break;
        case 'export': runWorkspaceAction('export'); break;
        case 'import':
          // T14：原生菜单项此刻可能还没禁用（菜单动态可用性见 T15），渲染层先兜住
          if (openTab) {
            if (openTab.table.postgres) {
              setToast('PostgreSQL 暂不支持导入');
              break;
            }
            if (readOnlyConns[openTab.connId]) {
              setToast('该连接已标记为只读，不允许导入数据（写语句会被主进程 AST 守卫拦截）');
              break;
            }
            setImportTarget({ connId: openTab.connId, database: openTab.database, table: openTab.table });
          }
          break;
        case 'design-table':
          if (openTab) {
            if (readOnlyConns[openTab.connId]) {
              setToast('该连接已标记为只读，不允许改表结构（写语句会被主进程 AST 守卫拦截）');
              break;
            }
            setDesigner({ mode: 'edit', database: openTab.database, table: openTab.table, connId: openTab.connId });
          }
          break;
        case 'refresh-schema': void onRefreshSchemas(); break;
        case 'font-zoom-in': zoomStep('in'); break;
        case 'font-zoom-out': zoomStep('out'); break;
        case 'font-zoom-reset': zoomStep('reset'); break;
        case 'toggle-theme': cycleTheme(); break;
        case 'open-preferences': setPrefsOpen(true); break;
        case 'open-shortcuts': setShortcutsOpen(true); break;
        case 'check-update': checkUpdate(); break;
        case 'open-in-new-window': openCurrentInNewWindow(); break;
        case 'next-tab': ws.cycle(1); break;
        case 'prev-tab': ws.cycle(-1); break;
      }
    });
    return off;
  }, [newQueryTab, requestCloseTab, ws, requestSaveActive, openFilter, onRefreshSchemas, cycleTheme, zoomStep, checkUpdate, openCurrentInNewWindow, onAddBlankRow, openTab, sources, readOnlyConns, documentTab]);

  // ---- 状态栏：跟随激活 tab ----
  const statusSource = openTab ? sources.get(openTab.id) ?? null : null;
  /**
   * 🔴 T14：「有定位键」（结构可定位）与「当前可写」（再叠加连接只读）**分开表达**。
   * 原来只有一个 `statusEditable`，让人以为「可编辑=能写库」，只读连接下会误导。
   * 判定与 TablePane 共用 `resolveEditability()` —— 两处各写一遍必然漂移。
   */
  const statusConnReadOnly = openTab ? readOnlyConns[openTab.connId] === true : false;
  const statusEdit = resolveEditability(openTab?.table ?? null, statusConnReadOnly);
  const statusLocatable = statusEdit.locatable;
  const inactivePgDatabase = !!openTab?.pg && pgCatalogs[openTab.connId]?.activeDatabase !== openTab.database;
  const statusWritable = statusEdit.writable && !openTab?.staleSchema && !inactivePgDatabase;
  /** 无激活表时不显示任何原因（否则 title 会挂一句与现状无关的话） */
  const statusReadOnlyReason = inactivePgDatabase ? '请重载该表，切换到它的 PostgreSQL 数据库'
    : openTab?.staleSchema ? '结构已更改，请刷新数据' : openTab ? statusEdit.message : '';
  const statusStrategy = openTab && !openTab.staleSchema ? locateStrategy(openTab.table) : 'none';

  const detail = preferGridDetail && openTab && !browseMode ? openTab : detailContext ?? openTab;
  const detailConnId = detail?.connId ?? null;

  /**
   * 0.10.0 P0-01：行检查器只服务「激活表标签 + 详情面板正看着同一张表」。
   * 用户单击左树另一张表时，详情面板仍应显示那张表的静态信息，不能把
   * 激活标签的行数据硬塞进去（否则「表名是 A、字段是 B 的行」）。
   */
  const rowInspector = (() => {
    if (!openTab) return null;
    const cell = activeCellByTab[openTab.id];
    if (!cell) return null;
    const source = sources.get(openTab.id);
    if (!source) return null;
    if (!detail || !sameInspectorTable(openTab, detail)) return null;
    return {
      source,
      table: openTab.table,
      row: cell.row,
      activeCol: cell.col,
      writable: statusWritable,
      onEdit: (row: number, col: number, value: string | null) => {
        tablePaneHandlers.onCellEdited(openTab.id, source, row, col, value);
      },
      onInspect: (row: number, col: number) => {
        tablePaneHandlers.onInspectCell?.(openTab.id, row, col, source.raw(row, col));
      },
      onToast: setToast,
    };
  })();

  // ---- T46：活动区身份条（连接 / 环境 / 库 / 对象） ----
  /**
   * 🔴 身份条必须**常驻**且不依赖左树红点：侧栏可被收窄、详情面板可能跟随
   *    另一个选中对象。同名库/同名表跨连接时，这是唯一固定的上下文来源。
   */
  const identity = (() => {
    const act = ws.active;
    if (!act || isDocumentTab(act)) return null;
    const connId = act.connId ?? sqlConnId ?? '';
    const conn = connections.find((c) => c.id === connId) ?? null;
    if (act.kind === 'table') {
      return resolveIdentity({
        connId: act.connId,
        database: act.database,
        object: act.pg?.schema ? `${act.pg.schema}.${act.tableName}` : act.tableName,
        kind: act.table.kind === 'view' ? 'view' : 'table',
        conn,
      });
    }
    return resolveIdentity({
      connId,
      database: act.database ?? '',
      object: act.pg?.schema ? `${act.pg.schema} / ${act.title}` : act.title || '查询',
      kind: 'query',
      conn,
    });
  })();
  /** T46：保存按钮的文案/可用性（脏计数直接进按钮文案） */
  const saveBtn = saveButton({
    dirtyCount: statusSource?.dirtyCount ?? 0,
    writable: statusWritable && !!openTab,
    readOnlyReason: statusReadOnlyReason || (openTab ? '' : '当前没有打开表标签'),
  });

  // ---------- 渲染 ----------
  const envTag = hasIpc() ? 'IPC' : 'DEMO';

  /**
   * T46：工具栏密度按**可用宽度**判定（侧栏/详情面板可拖动，窗口宽度不足以代表）。
   * 首次测量前按 full 处理 —— 否则进页面会先闪一下「更多」。
   */
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const [toolbarW, setToolbarW] = useState(0);
  useEffect(() => {
    const el = toolbarRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setToolbarW((prev) => (Math.abs(prev - w) < 1 ? prev : w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const density = toolbarDensity(toolbarW);
  /** T46：紧凑模式「更多」菜单开合 */
  const [moreOpen, setMoreOpen] = useState(false);
  // 密度回到 full 时把更多菜单收起，避免它挂在看不见的按钮上
  useEffect(() => {
    if (density === 'full') setMoreOpen(false);
  }, [density]);

  /**
   * T47：行数口径 —— 精确 / 估算 / 截断分三档（报告 §8.2 第 4 条）。
   * 过去只有一个「约 N 行」，用户会拿估算值判断「导出是不是全量」。
   */
  const statusRowCount = rowCountBasis({
    rowCount: openTab?.payload?.rowCount ?? 0,
    estimated: filterCount ? null : openTab?.table?.estimatedRows ?? null,
    hasMore: openTab?.hasMore,
    truncated: openTab?.truncated ?? false,
    hasPayload: !!openTab?.payload,
  });
  /**
   * 0.10.0 P1-06：结果透明度 —— 行数 / 截断 / 字节 / 耗时放在同一处。
   * 字节取列式 payload 的实际 buffer 长度（不估算、不全量解码）。
   */
  const statusResultMeta =
    openTab?.payload
      ? resultMetaLabel({
          rowsLabel: statusRowCount.label,
          bytes: columnarByteLength(openTab.payload),
          queryMs: openTab.queryMs,
          truncated: openTab.truncated,
        })
      : null;
  /** T47：连接不可用的判定（idle 未连接不算断开，只有这四态才提示） */
  const connDown = (connId: string): boolean => {
    const s = connStates[connId]?.state;
    return s === 'disconnected' || s === 'closed' || s === 'failed';
  };
  const tableTabs = ws.tabs.filter((t): t is TableTabState => t.kind === 'table');
  /** P2-18f：connId → 连接名（标签条用它给同名表加区分标识） */
  const connNameById = useMemo(
    () => Object.fromEntries(connections.map((c) => [c.id, c.name])),
    [connections],
  );
  /**
   * P0-4：设计器的目标连接（危险确认必须用它，不能用 activeTab）。
   * 三重兜底：显式带 connId → 激活表标签的连接 → 含该库的第一个连接。
   */
  const designerConnId = designer?.connId ??     '';

  /**
   * P0-5：这次保存预演是否需要「输表名」第三层。
   * 生产连接 + 删行/无 WHERE 更新 → 表名；否则 null（普通预览）。
   */
  const previewGateText = useMemo(() => {
    if (!preview) return null;
    const t = ws.getTable(preview.tabId);
    if (!t) return null;
    const isProduction = preview.pgIsProduction ?? (connections.find((c) => c.id === t.connId)?.colorTag === 'red');
    const tableName = t.pg?.schema ? quotePgQualified([t.pg.schema, t.tableName], Number.MAX_SAFE_INTEGER) : t.tableName;
    return previewRequiresText(preview.statements, { isProduction, tableName });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, ws, connections]);

  return (
    <div
      className="app"
      data-maximized={maximized}
      data-sidebar-hidden={sidebarHidden}
      data-query-focus={ws.active?.kind === 'query' ? ws.active.focusMode ?? 'split' : 'split'}
      onFocusCapture={(event) => {
        const target = (event.target as HTMLElement).closest<HTMLElement>('[data-workspace-focus]')?.dataset.workspaceFocus;
        if (WORKSPACE_TARGETS.includes(target as WorkspaceTarget)) setFocusedWorkspace(target as WorkspaceTarget);
      }}
      style={{
        '--sidebar-w': `${effectiveLayout.sidebarW}px`,
        '--sidebar-min-w': `${SIDEBAR_W.min}px`,
        '--sidebar-reserve': `${SIDEBAR_RESERVE_W}px`,
        '--detail-w': `${effectiveLayout.detailW}px`,
        '--detail-expand-at': `${detailExpandAt}px`,
      } as React.CSSProperties}
    >
      <aside className="sidebar" data-workspace-focus="tree" tabIndex={-1}>
        <div className="sidebar-head">
          {/* W4：交通灯的 no-drag 命中区（透明，仅用于把 hover/click 让给原生按钮） */}
          <div className="traffic-light-safe" aria-hidden="true" data-testid="traffic-light-safe" />
          <span className="sidebar-title">连接</span>
          <span className="spacer" />
          <button
            className="sidebar-btn"
            onClick={() => void onRefreshSchemas()}
            title="刷新结构：重建表/视图清单（不动表里的数据）"
            data-testid="btn-refresh-schema"
          >
            <IconRefresh size={11} />
          </button>
          <button
            className="sidebar-btn"
            onClick={() => setEditorState('new')}
            title="新建连接"
            data-testid="btn-new-connection"
          >
            <IconPlus size={11} />
          </button>
        </div>

        {booting ? (
          <div className="tree-empty">加载连接…</div>
        ) : connections.length === 0 ? (
          <div className="tree-empty">
            {loadProblem ? (
              <div className="conn-load-problem" data-testid="conn-load-problem">
                <p>{loadProblem.message}</p>
                {loadProblem.backupPath ? (
                  <p className="conn-load-problem-path" data-testid="conn-load-problem-path">
                    原文件仍在，未被清空；备份：{loadProblem.backupPath}
                  </p>
                ) : null}
                <p className="conn-load-problem-hint">修好或删掉该文件后重启即可恢复；也可在此新建连接。</p>
              </div>
            ) : bootError ? (
              `连接列表加载失败：${bootError}`
            ) : (
              '还没有连接。'
            )}
            <button className="sidebar-btn wide" onClick={() => setEditorState('new')}>
              新建连接
            </button>
            {/* P2-18j：换新机时第一个动作往往不是"新建"而是"把旧机器的搬过来" ——
                所以导入入口必须出现在空态里，不能只藏在右键菜单（没有连接可右键） */}
            <button
              className="sidebar-btn wide"
              data-testid="btn-import-connections"
              onClick={() => void onImportConnections()}
            >
              导入连接…
            </button>
          </div>
        ) : (
          <TreeView
            roots={treeRoots}
            expanded={expanded}
            onExpandedChange={onTreeExpansion}
            activeKey={activeKey}
            onOpenObject={onOpenObject}
            onSelectNode={(n) => {
              previewTreeObject(n.key);
              // 0.7.1：只有"库/类别/连接"这类选择才改清单作用域；
              // 选中具体表（obj:...）时清单内容保持不动，只是那一行被高亮
              if (n.kind !== 'object') setObScopeKey(n.key);
            }}
            columnIndex={columnIndex}
            onOpenTableRef={onOpenTableRef}
            onSwitchPgDatabase={(connId, database) => void onSwitchPgDatabase(connId, database)}
            connStates={connStates}
            onToggleConnection={onToggleConnectionNode}
            onEditConnection={(cfg) => setEditorState({ config: cfg, duplicateOf: null })}
            onDeleteConnection={(cfg) => void onDeleteConnection(cfg)}
            onNodeContextMenu={openNodeMenu}
            onBackgroundContextMenu={openTreeBackgroundMenu}
            // C2/C3/C5/C6：查看定义、收藏 toast、F2 重命名（0.7.3 起名副其实）、⇧F2 设计器、Del 删除
            onShowDefinition={(req) => void onShowDefinition(req)}
            onToast={setToast}
            onRenameRequest={(req) => setRenameTable({ connId: req.connId, database: req.database, table: req.table })}
            onDesignRequest={(req) => setDesigner({ mode: 'edit', database: req.database, table: req.table, connId: req.connId })}
            onDeleteRequest={(req) => void onTableDestructive('drop', req.connId, req.database, req.table)}
            // v0.6.0：多选集合回传（批量删除在宿主侧弹危险确认后执行）
            onSelectionChange={setTreeSelection}
            // T03/R03：库行「新建表」显式带 connId（树节点 key 里的），不再用
            // 「第一个含同名库的连接」反查 —— 两个连接都有 order_db 时会串环境。
            onNewTable={(database, connId) => {
              if (!connId) {
                setToast('找不到该库所属的连接，无法新建表');
                return;
              }
              setDesigner({ mode: 'new', database, table: null, connId });
            }}
            // 0.7.3（P0-19）：连接行内的「+ 库」（与库行「+ 表」对称）
            onNewDatabase={(connId) => void openCreateDb(connId)}
          />
        )}
      </aside>

      <PanelResizer title="拖动调整侧栏宽度" onDrag={(dx) => setLayout((l) => clampLayoutJoint({ ...l, sidebarW: clampW(l.sidebarW + dx, SIDEBAR_W.min, SIDEBAR_W.max) }, winW))} onDragEnd={persistLayout} />

      <main className="workspace">
        <WorkspaceTabsBar
          tabs={ws.tabs}
          activeId={ws.activeId}
          onSelect={ws.activate}
          onClose={requestCloseTab}
          onNewQuery={documentTab ? undefined : newQueryTab}
          readOnlyConns={readOnlyConns}
          onCloseBatch={requestCloseTabs}
          // 2) 在树中定位：选中该节点并展开它的祖先链（组/连接/库/类别）
          onRevealInTree={(key) => {
            previewTreeObject(key);
            // 0.7.1：与树单击同一口径 —— 定位到库/类别时才同步清单作用域；
            // 定位到具体表时清单不动（否则"在树中定位一张表"会把中间清单也换掉）
            const hit = findTreeNode(treeRoots, key);
            if (hit && hit.kind !== 'object') setObScopeKey(key);
            const mongo = ws.tabs.find((tab) => tab.kind === 'mongo' && mongoTreeKey(tab.connId, tab.database, tab.collection) === key);
            if (mongo?.kind === 'mongo') {
              const databaseKey = mongoTreeKey(mongo.connId, mongo.database);
              setExpanded((prev) => expandAncestors(prev, treeRoots, `conn:${mongo.connId}`).add(`conn:${mongo.connId}`).add(databaseKey));
              if (!Object.hasOwn(mongoCatalogs[mongo.connId]?.collections ?? {}, mongo.database)) {
                void loadMongoDatabase(mongo.connId, mongo.database);
              }
            } else setExpanded((prev) => expandAncestors(prev, treeRoots, key));
          }}
          onToast={setToast}
          // P1-7：拖拽排序 / 固定（顺序与固定标记都归 ws，App 不持有第二份）
          onMoveTab={ws.moveTab}
          onTogglePin={ws.togglePin}
          // P2-18f：同名表标签用连接名区分
          connLabels={connNameById}
          // P1-16：浏览对象视图开关（中间面板与标签页二选一显示）
          browseToggle={documentTab ? undefined : {
            active: browseMode,
            onToggle: () => setBrowseMode((v) => !v),
            // 没有连接时清单必然是空的，开关没有意义 —— 直接禁用并说明原因
            disabled: connections.length === 0,
            disabledReason: '还没有连接：连上数据库后才能浏览对象',
          }}
        />

        {!documentTab && <div className="workspace-context">
          {openTab && !browseMode ? (
            <div className="view-navigation" role="group" aria-label="浏览记录">
              <button type="button" data-testid="data-back" title="后退（⌘[）" aria-label="后退"
                disabled={!navigation.back} onClick={() => void navigation.go(-1)}><IconChevronLeft /></button>
              <button type="button" data-testid="data-forward" title="前进（⌘]）" aria-label="前进"
                disabled={!navigation.forward} onClick={() => void navigation.go(1)}><IconChevronRight /></button>
              <button type="button" aria-label="浏览历史" data-testid="visit-menu" title="浏览历史"
                aria-expanded={visitMenu} disabled={!navigation.back && !navigation.forward}
                onClick={() => setVisitMenu(true)}><IconClock size={12} /></button>
            </div>
          ) : null}
          {/* T46：身份条 —— 连接 / 环境 / 库 / 对象，四段常驻，永不折叠 */}
          {identity ? (
            <div className="tb-identity" data-testid="toolbar-identity" title={identity.ariaLabel} aria-label={identity.ariaLabel}>
              <span className="tb-id-conn" data-testid="identity-conn">
                {identity.connName}
              </span>
              <span className="tb-id-sep" aria-hidden="true">
                /
              </span>
              <span className="tb-id-env" data-testid="identity-env" data-tone={identity.envTone}>
                {identity.envLabel}
              </span>
              <span className="tb-id-sep" aria-hidden="true">
                /
              </span>
              <span className="tb-id-db" data-testid="identity-db">
                {identity.database}
              </span>
              <span className="tb-id-sep" aria-hidden="true">
                /
              </span>
              <span className="tb-id-object" data-testid="identity-object" data-kind={identity.objectKindLabel}>
                {identity.object}
              </span>
            </div>
          ) : (
            <span className="tb-id-empty" data-testid="toolbar-identity-empty">
              未打开表
            </span>
          )}
          <div className="workspace-controls">
            <TransferTaskButton tasks={transferTasks} onClick={() => setTransferTasksOpen(true)} />
            <button data-testid="quick-objects" title="快速打开对象和最近访问（⌘P）" onClick={() => runWorkspaceAction('open-object')}>最近</button>
            <button data-testid="pending-changes" title="待提交修改（F4 下一处，⇧F4 上一处）"
              onClick={() => setChangesOpen(true)}>修改 {pendingCount}</button>
            <button data-testid="maximize-workspace" aria-pressed={maximized} title="最大化或还原工作区（⌘＼）"
              onClick={() => runWorkspaceAction('maximize-workspace')}>{maximized ? '还原' : '最大化'}</button>
          </div>
        </div>}
        {!documentTab && <div className="toolbar" ref={toolbarRef} data-tight={toolbarW < 980} data-density={density} data-more={moreOpen ? '1' : '0'}>
          <button onClick={() => setPaletteOpen(true)} aria-label="命令面板" title="命令面板（⌘K）">
            <IconSearch size={11} />
            <span className="tb-action-label">命令面板</span> <kbd className="kbd">⌘K</kbd>
          </button>
          <button onClick={newQueryTab} title="新建查询标签（⌘T）" aria-label="新建查询" data-testid="btn-new-query">
            <IconTerminal size={11} />
            <span className="tb-action-label">查询</span> <kbd className="kbd">⌘T</kbd>
          </button>
          {openTab ? (
            <>
              <button
                onClick={() => {
                  const s = sources.get(openTab.id);
                  if (s) onRequestSave(openTab.id, s);
                }}
                className={saveBtn.pending ? 'primary' : undefined}
                disabled={saveBtn.disabled}
                title={saveBtn.title}
                data-testid="btn-save"
                data-pending={saveBtn.pending ? '1' : '0'}
              >
                <IconSave size={11} />
                {saveBtn.text}
              </button>
              {/* T46：刷新数据（重跑当前条件）与刷新结构（重建表清单）分开命名 */}
              <button
                onClick={() => void reloadTableData(openTab.id)}
                title="刷新数据：按当前排序与筛选重新查询（不动表结构）"
                data-testid="btn-refresh-data"
              >
                <IconRefresh size={11} />
                刷新数据
              </button>
              <button
                onClick={openFilter}
                data-testid="btn-filter"
                // P1-15：把键位写在 tooltip 上 —— 键位存在但没人知道等于不存在
                title="筛选：按列加条件，可临时停用某条（⌘⇧F）"
              >
                <IconFilter size={11} />
                筛选{filterCount > 0 ? ` (${filterCount})` : ''}
              </button>
              {isCollapsed(density, 'export') ? null : (
                <button
                  onClick={() =>
                    setExportTarget({ connId: openTab.connId, database: openTab.database, table: openTab.table })
                  }
                  title="导出当前表（含筛选）"
                  data-testid="btn-export"
                >
                  <IconExport size={11} />
                  导出
                </button>
              )}
              {isCollapsed(density, 'import') ? null : (
                <button
                  onClick={() =>
                    setImportTarget({ connId: openTab.connId, database: openTab.database, table: openTab.table })
                  }
                  // T14：只读连接不带导入入口 —— 禁用 + 说明原因，而不是让用户走完向导才报错
                  disabled={statusConnReadOnly || !!openTab.table.postgres}
                  title={
                    openTab.table.postgres ? 'PostgreSQL 暂不支持导入' : statusConnReadOnly
                      ? '该连接已标记为只读，不允许导入数据（写语句会被主进程 AST 守卫拦截）'
                      : '从 CSV/Excel 导入（追加 INSERT）'
                  }
                  data-testid="btn-import"
                >
                  <IconImport size={11} />
                  导入
                </button>
              )}
              {isCollapsed(density, 'design') ? null : (
                <button
                  onClick={() => setDesigner({ mode: 'edit', database: openTab.database, table: openTab.table, connId: openTab.connId })}
                  disabled={openTab.table.kind === 'view' || !!openTab.table.postgres}
                  title={openTab.table.postgres ? 'PostgreSQL 结构只读' : openTab.table.kind === 'view' ? '视图不可结构编辑' : '设计表结构（字段/索引/外键）'}
                  data-testid="btn-design"
                >
                  <IconDesign size={11} />
                  设计
                </button>
              )}
              {isCollapsed(density, 'paste') ? null : (
                <button onClick={() => void onPasteRows()} title="从剪贴板粘贴多行（D2）">
                  <IconPaste size={11} />
                  粘贴
                </button>
              )}
              {/* T46：窄屏时低频操作收进「更多」，核心项（身份/保存/筛选）永不折叠 */}
              {density === 'compact' ? (
                <div className="tb-more">
                  <button
                    onClick={() => setMoreOpen((v) => !v)}
                    title="更多操作"
                    data-testid="btn-more"
                    aria-haspopup="menu"
                    aria-expanded={moreOpen}
                  >
                    更多 ▾
                  </button>
                  {moreOpen ? (
                    <div className="tb-more-pop" role="menu" data-testid="tb-more-pop">
                      <button
                        role="menuitem"
                        data-testid="more-export"
                        onClick={() => {
                          setMoreOpen(false);
                          setExportTarget({ connId: openTab.connId, database: openTab.database, table: openTab.table });
                        }}
                      >
                        导出…
                      </button>
                      <button
                        role="menuitem"
                        data-testid="more-import"
                        disabled={statusConnReadOnly || !!openTab.table.postgres}
                        title={openTab.table.postgres ? 'PostgreSQL 暂不支持导入' : statusConnReadOnly ? '该连接已标记为只读，不允许导入数据' : undefined}
                        onClick={() => {
                          setMoreOpen(false);
                          setImportTarget({ connId: openTab.connId, database: openTab.database, table: openTab.table });
                        }}
                      >
                        导入…
                      </button>
                      <button
                        role="menuitem"
                        data-testid="more-design"
                        disabled={openTab.table.kind === 'view' || !!openTab.table.postgres}
                        title={openTab.table.postgres ? 'PostgreSQL 结构只读' : openTab.table.kind === 'view' ? '视图不可结构编辑' : undefined}
                        onClick={() => {
                          setMoreOpen(false);
                          setDesigner({ mode: 'edit', database: openTab.database, table: openTab.table, connId: openTab.connId });
                        }}
                      >
                        设计表…
                      </button>
                      <button
                        role="menuitem"
                        data-testid="more-paste"
                        onClick={() => {
                          setMoreOpen(false);
                          void onPasteRows();
                        }}
                      >
                        粘贴多行
                      </button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
          {/* 0.10.0 P2-11：外观/行高下沉到偏好设置（⌘,），工具栏只留对象动作 */}
          <button
            onClick={() => setPrefsOpen(true)}
            title="偏好设置：主题 / 行高 / 字体 / 快捷键（⌘,）"
            aria-label="偏好设置"
            data-testid="btn-prefs"
          >
            <IconGear size={11} />
          </button>
          {openTab ? (
            <span style={{ color: 'var(--text-dim)' }} title="行定位策略" data-testid="toolbar-locate-strategy">
              {statusStrategy === 'none' ? '只读' : statusStrategy === 'pk' ? '主键' : '唯一键'}
            </span>
          ) : null}
          <span className="spacer" />
          <span className="env-tag">{envTag}</span>
        </div>}

        {/* 🔴 所有 pane 常挂 DOM，靠 .hidden 隐藏 —— 保留编辑器实例 / 脏标记 / 滚动位置 */}
        {/* P1-16：浏览对象视图接管中间面板时，pane 整体让位（DOM 仍在，只是不显示） */}
        {tableTabs.map((t) => (
          <TablePane
            gridRef={!browseMode && ws.activeId === t.id ? gridRef : undefined}
            key={t.id}
            backend={backend}
            tab={t}
            pgActiveDatabase={pgCatalogs[t.connId]?.activeDatabase}
            pgRelation={t.pg?.schema ? pgWorkspaceRelation(pgCatalogs[t.connId]?.database, t.pg.schema, t.tableName) : null}
            onOpenPgReference={(target) => onOpenTableRef(t.connId, target.database, target.table, target.schema)}
            active={!browseMode && ws.activeId === t.id}
            source={sources.get(t.id) ?? null}
            rowHeightMode={rowHeightMode}
            handlers={tablePaneHandlers}
            // V9：外键清单（App 层按表缓存；未拉到 = undefined，网格不画链接）
            foreignKeys={t.pg ? undefined : fkCache[`${t.connId}:${t.database}:${t.tableName}`]}
            // V10/V13：连接级只读 → 表达式模式与批量条禁用并给原因
            readOnly={!!t.staleSchema || readOnlyConns[t.connId] === true || (!!t.pg && pgCatalogs[t.connId]?.activeDatabase !== t.database)}
            truncated={t.truncated}
            hasMore={t.hasMore}
            stableOrder={t.stableOrder}
            estimatedRows={t.filter && effectiveConditionCount(t.filter) ? null : t.table.estimatedRows}
            onLoadMore={loadMoreRows}
            // T47：连接不可用时空白区说「已断开」而不是「零行」
            disconnected={connDown(t.connId)}
            onReload={reloadTableData}
            // T38：撤销/重做（栈按 tab 一个，按钮可用状态随 rerender 刷新）
            canUndo={editHistoryRef.current.get(t.id)?.canUndo ?? false}
            canRedo={editHistoryRef.current.get(t.id)?.canRedo ?? false}
            onUndo={undoEdit}
            onRedo={redoEdit}
            // V19：分组条纹（状态在 App，默认关闭）
            groupStripeColumn={groupStripeByTab[t.id] ?? null}
            onToggleGroupStripe={toggleGroupStripe}
          />
        ))}

        {ws.tabs.map((t) => {
          if (!isDocumentTab(t)) return null;
          const config = connections.find((entry) => entry.id === t.connId);
          const active = !browseMode && ws.activeId === t.id;
          const state = connStates[t.connId]?.state;
          if (t.kind === 'mongo') {
            const mongoRole = connStates[t.connId]?.mongoRole;
            return <MongoPane key={t.id} id={t.id} connId={t.connId} target={t.collection} active={active}
              backend={backend} paneRef={active ? mongoPaneRef : undefined} readOnly={config?.readOnly ?? true}
              connectionName={config?.name ?? '原连接已移除'} environment={config?.group || (config?.colorTag === 'red' ? '生产环境' : '未分组')}
              targetValid={config?.type === 'mongodb' && connectionTargetIdentity(config) === t.target}
              blocked={mongoRole === 'secondary' || mongoRole === 'unknown'} roleLabel={mongoRole ? MONGO_ROLE_LABEL[mongoRole] : ''}
              available={state === 'connected' || state === 'busy'} ensureConnection={ensureConnection}
              onDirty={ws.setDocumentDirty} onToast={setToast} memory={memory} />;
          }
          return <RedisPane key={t.id} id={t.id} connId={t.connId} db={t.db} active={active} deferred={t.deferred}
            backend={backend} paneRef={active ? redisPaneRef : undefined} readOnly={config?.readOnly ?? true}
            connectionName={config?.name ?? '原连接已移除'} environment={config?.group || (config?.colorTag === 'red' ? '生产环境' : '未分组')}
            targetValid={config?.type === 'redis' && connectionTargetIdentity(config) === t.target}
            catalogNotice={redisCatalogNotice(connStates[t.connId]?.redisCatalog, config?.redisDbCount)}
            onEditCount={() => { if (config) setEditorState({ config, duplicateOf: null }); }}
            available={state === 'connected' || state === 'busy'} ensureConnection={ensureConnection}
            onVisited={recordRedisDb} onDirty={ws.setDocumentDirty} onToast={setToast} memory={memory}
            onOpenDb={(db) => openRedis(t.connId, db)} />;
        })}

        {ws.tabs.map((t) =>
          t.kind === 'query' ? (
            <div
              key={t.id}
              className={`ws-tab-pane${!browseMode && ws.activeId === t.id ? '' : ' hidden'}`}
              data-testid={`pane-${t.id}`}
              data-tab-id={t.id}
            >
              <Suspense fallback={<div className="sql-loading">编辑器载入中…</div>}>
                <SqlEditorPanel
                  memory={memory}
                  panelActive={ws.activeId === t.id}
                  gridRef={!browseMode && ws.activeId === t.id ? gridRef : undefined}
                  fileRef={!browseMode && ws.activeId === t.id ? fileRef : undefined}
                  connName={connNameById[t.connId ?? unboundSqlConnId ?? '']}
                  connId={t.connId ?? unboundSqlConnId}
                  database={t.pg ? t.database : t.database ?? openTab?.database ?? null}
                  databases={t.connId ? (schemas[t.connId] ?? []) : sqlDatabases}
                  postgres={t.pg && t.connId ? {
                    catalog: pgCatalogs[t.connId]?.database?.name === t.database ? pgCatalogs[t.connId]?.database ?? null : null,
                    databases: pgCatalogs[t.connId]?.databases ?? [],
                    schema: t.pg.schema,
                    onSchemaChange: (schema) => ws.patchQuery(t.id, { pg: { ...t.pg!, schema } }),
                    prepare: (sql, queryId, isCurrent) => preparePgEditor(t.id, sql, queryId, isCurrent),
                    record: recordPgHistory,
                  } : undefined}
                  foreignKeys={completionForeignKeys
                    .filter((fk) => fk.connId === (t.connId ?? unboundSqlConnId))
                    .map(({ connId: _connId, ...fk }) => fk)}
                  onDatabaseChange={(db) => {
                    if (t.pg && db) ws.patchQuery(t.id, { database: db, pg: { ...t.pg, schema: null } });
                    else if (!t.pg) ws.patchQuery(t.id, { database: db });
                  }}
                  initialSql={t.initialSql}
                  initialDraftDirty={t.initialDraftDirty}
                  onDraftChange={(sql, dirty) => ws.recordQueryDraft(t.id, sql, dirty)}
                  onRun={onRunSql}
                  onCancel={onCancelSql}
                  onToast={setToast}
                  readOnlyConn={readOnlyConn}
                  registerInjector={registerInjectorWithPending}
                  injectorKey={t.id}
                  onFileDirtyChange={(fileDirty) => ws.patchQuery(t.id, { fileDirty })}
                  onOpenHistory={t.pg ? undefined : () => setQueryHistoryOpen(true)}
                  focusMode={t.focusMode ?? 'split'}
                  onFocusMode={(focusMode) => ws.patchQuery(t.id, { focusMode })}
                  // 0.11.0 UX-03：「最近 SQL」下拉 —— 点开那一刻才拉，不常驻 state
                  onLoadRecentSql={async () => {
                    const cid = t.connId ?? unboundSqlConnId;
                    if (!cid) return [];
                    if (t.pg) return pgHistory.current.filter((entry) =>
                      entry.connectionId === cid && entry.database === t.database && entry.schema === t.pg?.schema).slice(0, 20);
                    return backend.historyList(cid, 20, { chronological: true });
                  }}
                  // T12：⌘S 在查询标签下直达「保存为片段」（0 = 无请求，挂载不弹窗）
                  // B7：查询结果一键导出（sql/columns 由编辑器面板回传）
                  onExportResult={(req) => {
                    if (!connections.some((c) => c.id === req.connId)) {
                      setToast('原查询连接已不存在，无法导出');
                      return;
                    }
                    setExportTarget({
                      connId: req.connId,
                      database: req.database ?? '',
                      table: null,
                      sql: req.sql,
                      columns: req.columns,
                      // P0-1：结果网格的选区/已加载行（快照范围用），点击那一刻取的
                      snapshot: req.snapshot,
                      locallyFiltered: req.locallyFiltered,
                      snapshotQueryId: req.queryId,
                      limited: req.truncated,
                    });
                  }}
                  // A12/T39：单表 SELECT 结果 → 打开**源表**（文案不再暗示继承查询条件）；
                  // 带上结果行的主键/唯一键值做安全定位，无键则如实说明不猜行身份
                  onOpenEditableResult={(req) => {
                    if (!connections.some((c) => c.id === req.connId)) {
                      setToast('原查询连接已不存在，无法打开源表');
                      return;
                    }
                    openTableTab(req.connId, req.database, req.table, req.locate, false, req.schema);
                  }}
                />
              </Suspense>
            </div>
          ) : null,
        )}

        {browseMode || ws.tabs.length === 0 ? (
          connections.length > 0 ? (
            /**
             * v0.6.0：中间面板跟随左侧树（用户拍板：空态时显示对象清单）。
             *
             * 有连接但没开标签时，旧的 EmptyState 只给三张快捷入口卡 ——
             * 中间大片留白，而用户真正想做的事（看这个库有哪些表）只能去左树里数。
             * 有连接就展示清单；一个连接都没有时才保留"新建连接"引导
             * （那种情况下清单必然是空的，显示它没有意义）。
             */
            <ObjectBrowser
              roots={treeRoots}
              /* 作用域用 obScopeKey（只由树驱动），高亮用 activeKey（树与清单共用） */
              activeKey={obScopeKey}
              selectedKey={activeKey}
              onSelectObject={(node) => previewTreeObject(node.key)}
              onOpenObject={onOpenObject}
              findByKey={findTreeNode}
              /* 0.7.3 P1-23：右键转手宿主分级菜单 —— 权限/只读/生产危险项一份实现 */
              onNodeContextMenu={(node, x, y) => openNodeMenu(node, x, y)}
            />
          ) : (
            // 0.7.5：三张快捷入口卡（死代码）已删；这里只保留「新建连接」引导。
            <EmptyState
              onNewConnection={() => setEditorState('new')}
              onPasteUrl={(url) => setEditorState({ seedUrl: url, duplicateOf: null })}
            />
          )
        ) : null}

        {/* 0.10.0 P2-09：拖入文件的落点提示（仅 Files 拖拽时出现） */}
        {dragActive && !documentTab ? (
          <div className="drop-overlay" data-testid="drop-overlay" aria-hidden="true">
            <div className="drop-card">
              <strong>松开以打开</strong>
              <span>.sql 打开查询（不执行） · .csv/.xlsx/.json 导入当前表</span>
            </div>
          </div>
        ) : null}

        {toast ? (
          /**
           * P1-11：分级 toast。
           *  - ok：绿色、3.5s 自动消失（成功不需要用户确认）
           *  - warn / error：常驻 + ✕ 手动关闭（错误是排查现场的唯一线索）
           * 点正文仍复制全文（V 系列保留的亮点）。
           */
          <div
            className={toastClass(toast.tone)}
            data-testid="toast"
            data-tone={toast.tone}
            title="点击复制错误信息"
            onClick={() => {
              void navigator.clipboard?.writeText(toast.text).catch(() => undefined);
              setToast('已复制错误信息到剪贴板', 'ok');
            }}
          >
            <span className="toast-text">{toast.text}</span>
            <button
              type="button"
              className="toast-close"
              data-testid="toast-close"
              title="关闭提示"
              onClick={(e) => {
                e.stopPropagation();
                dismissToast();
              }}
            >
              <IconXSmall size={10} />
            </button>
          </div>
        ) : null}

        {/* D1：意外断线/连接失败横幅（自动重连推送在主进程侧接线） */}
        <ConnStateBanner
          connections={connections}
          connStates={connStates}
          onReconnect={(cfg) => {
            void onConnectNode(cfg);
          }}
          onDismiss={() => undefined}
        />

        {/* e2e 可观测性：状态栏的「归属连接 / 是否只读判定为真 / 脏计数」——
            「连接只读但界面没禁用」这类缺陷靠肉眼分不清，必须能直接读到判定输入；
            脏计数同理：断言不该去正则解析「脏单元格：N」这种文案（T19） */}
        <div
          className="statusbar"
          data-conn-id={documentTab?.connId ?? openTab?.connId ?? ''}
          data-conn-readonly={(documentTab ? readOnlyConns[documentTab.connId] : statusConnReadOnly) ? '1' : '0'}
          data-dirty-count={documentTab?.dirtyCount ?? statusSource?.dirtyCount ?? 0}
          /**
           * T38：脏格的**坐标**（row:col,row:col）。
           *
           * 撤销/重做断言只读计数时，两种完全不同的缺陷会得出同一个数：
           *  · 「撤销清错了格」→ 计数不变；
           *  · 「撤销后另一格被重新标脏」→ 计数也不变。
           * 坐标能把它们分开（本次 e2e 就是靠它定性的）。
           */
          data-dirty-cells={!hasIpc() ? statusSource?.dirtyCells().map(c => `${c.row}:${c.col}`).join(',') : undefined}
        >
          <span>标签：{ws.tabs.length}</span>
          <ResultMemoryUsage memory={memory} />
          {documentTab ? <>
            <span data-testid={redisTab ? 'status-redis-connection' : 'status-mongo-connection'}>{redisTab ? 'Redis' : 'MongoDB'} · {connStateLabel(connStates[documentTab.connId])}</span>
            <span>{readOnlyConns[documentTab.connId] ? '只读连接' : '连接可写'}</span>
            <button type="button" data-testid={redisTab ? 'redis-pending-changes' : 'mongo-pending-changes'} title="待提交修改"
              onClick={() => setChangesOpen(true)}>草稿 {documentTab.dirtyCount}</button>
            <button type="button" title="命令面板（⌘K）" onClick={() => setPaletteOpen(true)}>命令面板</button>
          </> : <>
          <span>脏单元格：{statusSource?.dirtyCount ?? 0}</span>
          {/* T14：两项分开 —— 有定位键 ≠ 当前可写 */}
          <span title={statusLocatable ? '有主键/唯一键，可安全定位到行' : '该表没有主键/唯一键，无法安全定位行'}>
            定位键：{statusLocatable ? '有' : '无'}
          </span>
          <span title={statusReadOnlyReason || undefined} data-testid="status-writable">
            可写：{openTab ? (statusWritable ? '是' : '否') : '—'}
            {!openTab || statusWritable ? '' : `（${inactivePgDatabase ? '当前库未连接'
              : openTab.staleSchema ? '结构已变化' : statusEdit.reason === 'read-only-role' ? '角色只读'
                : statusConnReadOnly ? '只读连接' : '无定位键'}）`}
          </span>
          <span>排序：{openTab?.sorts.map((s) => `${s.column} ${s.direction}`).join(', ') || '无'}</span>
          {!browseMode && selectionSummary && selectionSummary.tabId === openTab?.id
            ? <span>选中 {selectionSummary.rows} 行 / {selectionSummary.cells} 格</span> : null}
          {statusResultMeta ? (
            <span
              data-testid="status-row-count"
              data-basis={statusRowCount.basis}
              data-truncated={openTab?.truncated ? '1' : '0'}
              title={
                statusRowCount.exact
                  ? '精确行数；字节为当前已加载结果的列式大小，耗时为本次查询'
                  : statusRowCount.basis === 'truncated'
                    ? '达到行数或内存上限，结果已截断'
                    : statusRowCount.basis === 'loaded'
                      ? '当前只显示已加载的行，可以继续加载。约数来自表结构统计'
                      : 'information_schema 估算值，不做全表 COUNT'
              }
            >
              {statusResultMeta}
            </span>
          ) : null}
          {filterCount > 0 ? <span>筛选：{filterCount} 条</span> : null}
          {sqlConnId ? <span>连接：{connStateLabel(connStates[sqlConnId])}</span> : null}
          {focusedWorkspace ? (
            <span title="按 ⇧⌘/ 查看当前区域的快捷键">
              {{ tree: '对象树 · ↑↓ 导航', sql: 'SQL · ⌘⏎ 执行', grid: '网格 · ⌘F 查找', detail: '详情 · ⇧⌘/ 键位' }[focusedWorkspace]}
            </span>
          ) : null}
          </>}
        </div>
      </main>

      {!documentTab && !hideDetail && !floatDetail ? (
        <PanelResizer
          title="拖动调整详情面板宽度"
          onDrag={(dx) => setLayout((l) => clampLayoutJoint({ ...l, detailW: clampW(l.detailW - dx, DETAIL_W.min, DETAIL_W.max) }, winW))}
          onDragEnd={persistLayout}
        />
      ) : null}

      {!documentTab && <DetailPanel
        table={detail === openTab ? openTab?.catalogTable ?? openTab?.table ?? null : detail?.table ?? null}
        database={detail?.database ?? null}
        connId={detailConnId}
        collapsed={hideDetail}
        floating={floatDetail && !hideDetail}
        onToggleFloating={() => setDetailFloating((value) => !value)}
        onToggle={toggleDetail}
        onToast={setToast}
        rowInspector={rowInspector}
        schemaLoadedAt={detailConnId ? captureTimes[detailConnId] : null}
      />}

      {cellModal ? (
        <CellValueModal
          cell={cellModal}
          table={cellModal.table}
          database={cellModal.database}
          onClose={() => setCellModal(null)}
          onToast={setToast}
          // T31：脏格待提交值（undefined = 无脏格，弹窗如实说明展示的是库中原值）
          pending={cellModal.pending}
          // T32：可写表才有「编辑」入口；提交走与 onCellEdited 相同的 setDirty 链路
          editable={cellModal.editable}
          onCommitDraft={onCellModalCommitDraft}
        />
      ) : null}

      {credentialDialog}

      {manualCopy !== null ? (
        <div className="modal-mask" data-testid="manual-copy-modal" onClick={() => setManualCopy(null)}>
          <div className="modal" role="dialog" aria-label="手动复制" onClick={(e) => e.stopPropagation()}>
            <header>手动复制</header>
            <div className="body">
              <p>系统剪贴板不可用，请选中下面的文本后按 ⌘C 复制。</p>
              <textarea
                className="manual-copy-text"
                data-testid="manual-copy-text"
                readOnly
                value={manualCopy}
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                style={{ width: '100%', minHeight: 120, resize: 'vertical' }}
              />
            </div>
            <footer>
              <button type="button" onClick={() => setManualCopy(null)}>
                关闭
              </button>
            </footer>
          </div>
        </div>
      ) : null}

      {ctxMenu ? <TreeContextMenu menu={ctxMenu} onClose={() => setCtxMenu(null)} /> : null}

      {prefsOpen ? (
        <Suspense fallback={null}>
          <PreferencesPanel
            themeMode={themeMode}
            onThemeMode={setThemeMode}
            fontZoom={fontZoom}
            onFontZoom={zoomStep}
            prefs={prefs}
            onPrefs={patchPrefs}
            onClose={() => setPrefsOpen(false)}
          />
        </Suspense>
      ) : null}

      {shortcutsOpen ? (
        <Suspense fallback={null}>
          <ShortcutPanel focusScope={documentTab?.kind ?? (focusedWorkspace === 'detail' ? null : focusedWorkspace)} onClose={() => setShortcutsOpen(false)} />
        </Suspense>
      ) : null}

      {dirtyGuard ? (
        <Suspense fallback={null}>
          <DirtyReloadModal
            title={dirtyGuard.title}
            count={dirtyGuard.count}
            onResolve={onDirtyGuardResolve}
          />
        </Suspense>
      ) : null}

      {saveConflict ? (
        <Suspense fallback={null}>
          <SaveConflictModal
            conflicts={saveConflict.conflicts}
            totalStatements={saveConflict.totalStatements}
            pendingCount={saveConflict.pendingCount}
            demo={saveConflict.demo}
            onProbe={probeConflictRow}
            onClose={() => setSaveConflict(null)}
          />
        </Suspense>
      ) : null}

      {preview ? (
        <SavePreviewModal
          statements={preview.statements}
          rejected={preview.rejected}
          postgres={preview.pgRevision !== undefined}
          context={preview.pgContext}
          requireText={previewGateText}
          submitting={submitting}
          onCancel={() => {
            if (savingRef.current) return;
            if (preview.pgPlanId) void backend.pgDiscardMutation(preview.pgPlanId).catch((error) => setToast(`取消预演失败：${String(error)}`));
            finishSavePreview();
            focusWorkspaceTarget('grid');
          }}
          onConfirm={() => void onConfirmSave()}
        />
      ) : null}

      {pgObject ? <div className="modal-mask" data-testid="pg-object-properties" onClick={closePgObject}>
        <div className="modal" onClick={(event) => event.stopPropagation()} role="dialog" aria-label={pgObject.title}>
          <header>{pgObject.title}</header>
          <div className="body">
            <p>{pgObject.details}</p>
            {pgObject.definition ? <><h4>重建定义</h4><pre>{pgObject.definition}</pre></> : null}
          </div>
          <footer><button onClick={closePgObject}>关闭</button></footer>
        </div>
      </div> : null}

      {visitMenu && (
        <div className="modal-mask" onClick={() => setVisitMenu(false)}>
          <div className="modal visit-menu" role="dialog" aria-modal="true" aria-label="浏览历史" onClick={e => e.stopPropagation()}>
            <header>浏览历史</header>
            <div className="body">
              {visits.entries().map(({ visit, summary, current }, i) => {
                const table = ws.getTable(visit.id);
                if (!table) return null;
                const name = connections.find(c => c.id === table.connId)?.name ?? table.connId;
                const schema = table.table.postgres?.schema ?? table.pg?.schema;
                const title = (current ? '当前 · ' : '') + visitTargetLabel(name, table.database, table.tableName, schema);
                return <button key={i} type="button" disabled={current} onClick={() => {
                  setVisitMenu(false);
                  void navigation.go(visit);
                }}>
                  <strong title={title}>{title}</strong>
                  <span title={summary}>{summary}</span>
                </button>;
              })}
            </div>
            <footer><button autoFocus onClick={() => setVisitMenu(false)}>取消</button></footer>
          </div>
        </div>
      )}

      {openTab && filterTabId === openTab.id && filterDraft ? (
        <div className="modal-mask" onClick={closeFilter}>
          <div className="modal filter-modal" role="dialog" aria-modal="true" aria-label="筛选"
            onClick={e => e.stopPropagation()} onKeyDown={e => {
              if (isImeComposing(e) || e.defaultPrevented || e.key !== 'Escape') return;
              if (e.currentTarget.querySelector('.modal-mask')) return;
              e.stopPropagation();
              closeFilter();
            }}>
            <header>
              筛选 — {[openTab.database, openTab.pg?.schema, openTab.tableName].filter(Boolean).join('.')}
            </header>
            <div className="body">
              {visits.filters(openTab.id).length > 0 && (
                <label className="filter-history">最近使用
                  <select data-testid="recent-filter" value="" onChange={(event) => {
                    const selected = visits.filters(openTab.id)[Number(event.target.value)];
                    if (selected && event.target.value !== '') setFilterDraft(selected.model);
                  }}>
                    <option value="">恢复本标签的条件到草稿…</option>
                    {visits.filters(openTab.id).map(({ label }, index) =>
                      <option key={index} value={index}>{label}</option>)}
                  </select>
                </label>
              )}
              <FilterBuilder
                model={filterDraft}
                initialConditionId={filterOrigin?.conditionId}
                onChange={setFilterDraft}
                columns={draftColumns}
                preview={draftPreview}
                mysqlView={draftTable?.kind === 'view'}
                // V18：方案按表持久化（三元组 → tableKey），保存失败的原因经 toast 出来
                connId={openTab.connId}
                database={openTab.database}
                table={openTab.tableName}
                schema={openTab.table.postgres?.schema}
                onToast={setToast}
              />
            </div>
            <footer>
              <button onClick={clearFilter}>清除</button>
              <span className="spacer" />
              {/* 🔴 「取消」必须丢弃草稿 —— 否则徽标会显示一个从未生效的筛选数 */}
              <button onClick={closeFilter} data-testid="btn-filter-cancel">
                取消
              </button>
              <button className="primary" onClick={applyFilter} data-testid="btn-filter-apply"
                disabled={!!draftPreview.error} title={draftPreview.error}>
                应用
              </button>
            </footer>
          </div>
        </div>
      ) : null}

      {queryHistoryOpen ? (
        <Suspense fallback={null}>
          <QueryHistoryDialog
            connections={connections.filter((connection) => connection.type === 'mysql')}
            initialConnection={sqlConnId}
            canInsert={ws.active?.kind === 'query' && !ws.active.pg && injectorsRef.current.has(ws.active.id)}
            reloadKey={historyReload}
            onToggleStar={toggleHistoryStar}
            onClose={() => setQueryHistoryOpen(false)}
            onSelect={(entry, destination) => {
              if (destination === 'editor' && ws.active?.kind === 'query' && !ws.active.pg) {
                injectorsRef.current.get(ws.active.id)?.(entry.sql, 'history');
              } else {
                const connId = connections.some((connection) => connection.id === entry.connectionId && connection.type === 'mysql')
                  ? entry.connectionId : null;
                ws.newQuery(connId, connId ? entry.database : null, entry.sql);
              }
              setQueryHistoryOpen(false);
            }}
          />
        </Suspense>
      ) : null}

      {paletteOpen ? (
        <CommandPalette
          quickObjects={quickObjects}
          items={paletteItems}
          connectionItems={paletteConnectionItems}
          historySource={historySource}
          commands={paletteCommands}
          onClose={() => setPaletteOpen(false)}
          onPickTable={onPickTable}
          onPickConnection={(it) => void onPickConnection(it)}
          onPickHistory={(it) => {
            setPaletteOpen(false);
            const sql = (it as PaletteItem & { sql?: string }).sql ?? '';
            if (!sql) {
              setToast('这条历史没有 SQL 原文');
              return;
            }
            const history = it as HistoryPaletteItem;
            const inject = ws.active?.kind === 'query' && ws.active.connId === history.connectionId &&
              ws.active.database === history.database ? injectorsRef.current.get(ws.active.id) : null;
            if (inject) inject(sql, 'history');
            else {
              const connection = connections.find((c) => c.id === history.connectionId && c.type === 'mysql');
              if (!connection) { setToast('原连接已移除，请从查询历史查看原文'); return; }
              setBrowseMode(false);
              ws.newQuery(connection.id, history.database, sql);
            }
          }}
          onDeleteHistory={(it) => void onDeleteHistory(it)}
          onToggleHistoryStar={(it, starred) => void toggleHistoryStar((it as HistoryPaletteItem).histId, starred)}
          historyReloadKey={historyReload}
          onCommand={onPaletteCommand}
        />
      ) : null}

      {editorState !== 'closed' ? (
        <Suspense fallback={<div className="sql-loading">连接编辑器载入中…</div>}>
          <ConnectionEditor
            editing={editorTarget}
            initialUrl={editorSeedUrl}
            groupPaths={collectConnectionGroupPaths(connections, emptyGroups)}
            /* P1-8：非空 = 创建副本（保存为新建 + 密文沿用源连接） */
            duplicateOf={editorDuplicateOf}
            onCancel={closeEditor}
            onSave={onSaveConnection}
            onTest={onTestConnection}
            onPickKeyFile={onPickPrivateKey}
            onConnect={(cfg, input) => {
              void onConnectNode(cfg, input).then((ok) => { if (ok && cfg.type === 'redis') openRedis(cfg.id); });
            }}
          />
        </Suspense>
      ) : null}

      {exportTarget ? (
        <Suspense fallback={<div className="sql-loading">导出面板载入中…</div>}>
          <ExportModal
            tasks={transferTasks}
            backend={backend}
            connId={exportTarget.connId}
            database={exportTarget.database}
            table={exportTarget.table}
            sql={exportTarget.sql ?? null}
            columns={exportTarget.columns ?? null}
            locallyFiltered={exportTarget.locallyFiltered}
            postgres={connections.find((c) => c.id === exportTarget.connId)?.type === 'postgresql'}
            limited={exportTarget.limited || !!exportTableTab?.hasMore || !!exportTableTab?.truncated}
            snapshotQueryId={exportTarget.snapshotQueryId ?? exportTableTab?.snapshotQueryId}
            /* P0-1：选区 / 当前已加载 / 仅可见列 都靠这只快照源；null = 没有网格上下文 */
            snapshot={exportSnapshot}
            /* 树右键导出的表可能未在网格打开（无筛选状态）；当前表 tab 正好是它时带筛选 */
            filter={
              openTab &&
              exportTarget.table &&
              openTab.connId === exportTarget.connId &&
              openTab.database === exportTarget.database &&
              openTab.tableName === exportTarget.table.name &&
              filterCount > 0
                ? appliedFilter
                : null
            }
            onClose={() => setExportTarget(null)}
            onToast={setToast}
          />
        </Suspense>
      ) : null}

      {importTarget ? (
        <Suspense fallback={<div className="sql-loading">导入向导载入中…</div>}>
          <ImportWizard
            tasks={transferTasks}
            backend={backend}
            connId={importTarget.connId}
            database={importTarget.database}
            table={importTarget.table}
            initialFilePath={importTarget.filePath ?? null}
            onClose={() => setImportTarget(null)}
            onToast={setToast}
            onImported={() => {
              // 后台任务完成时按最新标签和筛选重载，避免复用启动任务那一刻的视图。
              const t = tabsRef.current.find(
                (x): x is TableTabState =>
                  x.kind === 'table' &&
                  x.connId === importTarget.connId &&
                  x.database === importTarget.database &&
                  x.tableName === importTarget.table.name,
              );
              if (t) {
                void loadTableRef.current?.(
                  t.id,
                  { connId: t.connId, database: t.database, tableName: t.tableName, table: t.table },
                  { keepSort: true, sorts: t.sorts, filter: t.filter },
                );
              }
            }}
          />
        </Suspense>
      ) : null}

      {scriptDbPick ? (
        <ScriptDbPicker
          connName={scriptDbPick.connName}
          databases={scriptDbPick.databases}
          onPick={(db) => {
            const connId = scriptDbPick.connId;
            setScriptDbPick(null);
            void openScriptModal(connId, db);
          }}
          onClose={() => setScriptDbPick(null)}
        />
      ) : null}

      {scriptTarget ? (
        <Suspense fallback={<div className="sql-loading">脚本面板载入中…</div>}>
          <SqlScriptModal
            tasks={transferTasks}
            backend={backend}
            connId={scriptTarget.connId}
            database={scriptTarget.database}
            isProduction={connections.find((c) => c.id === scriptTarget.connId)?.colorTag === 'red'}
            onClose={() => setScriptTarget(null)}
            onToast={setToast}
            onFinished={() => onScriptFinished(scriptTarget.connId)}
            confirmDanger={(req) => confirmDanger(scriptTarget.connId, req)}
          />
        </Suspense>
      ) : null}

      {designer ? (
        <Suspense fallback={<div className="sql-loading">设计器载入中…</div>}>
          <TableDesigner
            backend={backend}
            connId={designerConnId}
            readOnly={readOnlyConns[designerConnId] !== false}
            database={designer.database}
            existingTable={designer.table}
            databases={schemas[designerConnId] ?? []}
            onClose={() => setDesigner(null)}
            onToast={setToast}
            confirmDanger={async opts => {
              // 连接检查和危险确认都可能跨越一次只读切换。只核对设计器的目标连接。
              const writable = () => connectionsRef.current.some(c => c.id === designerConnId && !c.readOnly);
              if (!writable() || !canDesign(designer) || await ensureConnection(designerConnId) !== 'ready') return false;
              if (!writable()) return false;
              const confirmed = await confirmDanger(designerConnId, {
                ...opts,
                reason: '表结构变更将立即生效，删除的列/主键数据无法自动恢复',
              });
              return confirmed && writable();
            }}
            onSaved={() => {
              if (designerConnId) {
                const affected = tabsRef.current.filter((t): t is TableTabState =>
                  t.kind === 'table' && t.connId === designerConnId && t.database === designer.database &&
                  t.tableName === designer.table?.name);
                for (const t of affected) ws.patchTable(t.id, { staleSchema: true });
                void backend.schemaRefresh(designerConnId).then(async snapshot => {
                  updateSchema(designerConnId, snapshot);
                  for (const t of affected) {
                    if (ws.getTable(t.id) && !sourcesRef.current.get(t.id)?.source.dirtyCount) await reloadTableData(t.id);
                  }
                }).catch(() => setToast('表结构已改变，刷新失败，请手动刷新后重试'));
              }
            }}
          />
        </Suspense>
      ) : null}

      {/* 0.7.3（P0-19）：新建数据库。静态引入 —— 它复用首屏 .modal 壳，不值得为几十行 JSX 付一次 Suspense 塌陷 */}
      {dbCreate ? (
        <CreateDatabaseModal
          connName={dbCreate.connName}
          existing={dbCreate.existing}
          defaultCharset={dbCreate.defaultCharset}
          defaultCollation={dbCreate.defaultCollation}
          busy={dbCreateBusy}
          error={dbCreateError}
          onCancel={() => {
            if (dbCreateBusy) return;
            setDbCreate(null);
            setDbCreateError(null);
          }}
          onConfirm={(v) => void submitCreateDb(v)}
        />
      ) : null}

      {/* 0.7.3（P1-22）：重命名表。SQL 原文实时预览 —— 改名是不可撤销的结构变更 */}
      {renameTable ? (
        <NamePromptModal
          title={`重命名表 — ${renameTable.database}.${renameTable.table.name}`}
          label="新表名"
          initial={renameTable.table.name}
          validate={(v) =>
            validateNewName(v, {
              label: '新表名',
              // 源表名从"已存在"里排除：否则用户还没改就被判重名
              existing: (schemas[renameTable.connId] ?? [])
                .find((d) => d.name === renameTable.database)
                ?.tables.filter((t) => t.name !== renameTable.table.name)
                .map((t) => t.name) ?? [],
              conflictSuffix: `${renameTable.database} 中`,
            }).error
          }
          preview={(v) => {
            const check = validateNewName(v, { label: '新表名' });
            if (!check.ok) return null;
            try {
              return buildRenameTableSql(renameTable.database, renameTable.table.name, check.value);
            } catch {
              return null;
            }
          }}
          hint="只改表名，数据、索引、外键不会被重建；该表的旧标签会被关闭。"
          confirmLabel="重命名"
          testId="rename-table-modal"
          onCancel={() => setRenameTable(null)}
          onConfirm={(v) => void submitRenameTable(v)}
        />
      ) : null}

      {/* 0.7.3（P2-28）：复制表。两条 SQL 都实时预览（CREATE … LIKE / INSERT … SELECT） */}
      {copyTable ? (
        <CopyTableModal
          database={copyTable.database}
          table={copyTable.table.name}
          columns={copyTable.table.columns}
          databases={(schemas[copyTable.connId] ?? []).map((d) => d.name)}
          existingByDb={Object.fromEntries(
            (schemas[copyTable.connId] ?? []).map((d) => [d.name, d.tables.map((t) => t.name)]),
          )}
          busy={copyBusy}
          error={copyError}
          onCancel={() => {
            if (copyBusy) return;
            setCopyTable(null);
            setCopyError(null);
          }}
          onConfirm={(v) => void submitCopyTable(v)}
        />
      ) : null}

      {/* 0.7.3（P2-29）：新建子分组 / 重命名分组（只改配置，不执行 SQL） */}
      {groupPrompt ? (
        <NamePromptModal
          title={groupPrompt.mode === 'create' ? `新建子分组 — ${groupPrompt.path}` : `重命名分组 — ${groupPrompt.path}`}
          label="分组名"
          initial={groupPrompt.mode === 'rename' ? groupDisplayName(groupPrompt.path) : ''}
          placeholder="例如 订单"
          validate={(v) =>
            groupPrompt.mode === 'rename' && v.trim() === groupDisplayName(groupPrompt.path)
              ? null
              : validateNewName(v, {
                  label: '分组名',
                  // 分组名只禁 `:`（树节点 key 的分段符）；斜杠在这里是子分组分隔符，允许
                  forbid: [':'],
                  // 同层重名会被派生结构合并成一个节点，等于"创建了但看起来没创建"
                  existing:
                    groupPrompt.mode === 'create'
                      ? treeRoots
                          .filter((n) => n.kind === 'group')
                          .flatMap((n) => (n.children ?? []).filter((c) => c.kind === 'group').map((c) => c.label))
                      : [],
                  conflictSuffix: '同级中',
                }).error
          }
          hint={
            groupPrompt.mode === 'create'
              ? '分组只是整理用的标签，不改变连接本身；空分组会保留在树里（可继续往里拖连接）。'
              : '会批量改写该分组及其子分组下所有连接的 group 字段（弹窗里看不到，但连接本身不受影响）。'
          }
          confirmLabel={groupPrompt.mode === 'create' ? '新建' : '重命名'}
          testId="group-name-modal"
          onCancel={() => setGroupPrompt(null)}
          onConfirm={(v) => (groupPrompt.mode === 'create' ? submitCreateGroup(v) : void submitRenameGroup(v))}
        />
      ) : null}

      {dangerRequest ? (
        <Suspense fallback={null}>
          <DangerConfirmModal request={dangerRequest} onResolve={onDangerResolve} />
        </Suspense>
      ) : null}

      {references && (
        <ReferencingRowsModal
          target={references.target}
          options={references.options}
          error={references.error}
          onClose={closeReferences}
          onRetry={() => void onFindReferencingRows(references.tabId, references.source, references.row)}
          onOpen={option => void openReferencingRows(option)}
        />
      )}
      {transferTasksOpen && (
        <TransferTaskCenter tasks={transferTasks} onClose={() => setTransferTasksOpen(false)} />
      )}
      {changesOpen && (
        <PendingChangesModal
          changes={pendingChanges()}
          documentDrafts={ws.tabs.flatMap((tab) => isDocumentTab(tab) && tab.dirtyCount ? [{ id: tab.id,
            label: `${connNameById[tab.connId] ?? '原连接已移除'} / ${tab.title}`,
          }] : [])}
          onOpenDocument={(id) => { setChangesOpen(false); setBrowseMode(false); ws.activate(id); }}
          onClose={() => setChangesOpen(false)}
          onReveal={revealChange}
          onRevert={(target) => {
            const source = sources.get(target.tabId);
            if (!source) return;
            const entry = revertPendingChange(source, target);
            if (!entry) return;
            historyFor(target.tabId).push(entry);
            ws.patchTable(target.tabId, { dirtyCount: source.dirtyCount });
            if (entry.rowDelta) setActiveCellByTab((prev) => {
              const next = { ...prev };
              delete next[target.tabId];
              return next;
            });
            rerender();
          }}
          canPreview={(id) => {
            const tab = ws.getTable(id);
            return !!tab && !readOnlyConns[tab.connId] && isEditable(tab.table);
          }}
          onPreview={(id) => {
            const source = sources.get(id);
            if (!source) return;
            setChangesOpen(false);
            setBrowseMode(false);
            ws.activate(id);
            onRequestSave(id, source);
          }}
        />
      )}
      {workspaceCloseDialog}
      {confirmDialog}
    </div>
  );
}
