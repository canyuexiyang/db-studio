/**
 * 筛选构建器 UI（§6.3.3，2026-09-29 缺陷 4 界面改版）
 *
 * 逻辑全在 `core-filter`，这里只做界面。三条红线（改之前先看）：
 *
 *  1. **数值列没有「包含」操作符** —— 由 `operatorsForColumn()` 决定，
 *     UI 不许自己塞选项。真机验证过：给数值列 LIKE 会静默返回空结果。
 *  2. **WHERE 必须参数化** —— 值永远不进 SQL 文本。`buildWhere()` 已经保证，
 *     这里只负责把值收进条件模型，一句 SQL 都不自己拼。
 *  3. **参数顺序是 `[...whereParams, ...limitParams]`** —— 这条在调用方
 *     （App 的 loadTable），顺序反了报的错完全指向别处。
 *
 * ---- 缺陷 4 改版：界面重排（用户反馈「点击的地方过多、布局很乱、按钮很丑」）----
 *
 * 对标 Navicat 筛选面板与 DataGrip 条件行，三处结构性改动：
 *
 *  ① **严格网格对齐**（治「布局很乱」）：条件行改用 CSS Grid 固定列轨
 *     `[逻辑 58][字段 1fr][条件 106][值 1.5fr][删除 24]`，所有行的控件纵向对齐成一条线。
 *     旧版是 `flex + flex-wrap` —— 值框宽度随内容浮动，第二条起就错位，
 *     条件一多视觉上散成一片（用户截图里正是这个形态）。
 *
 *  ② **AND/OR 改成点击即切的 chip**（治「点击过多」）：旧版是 `<select>`，
 *     切一次逻辑要「点开下拉 → 找选项 → 点它」三步；chip 一步，且当前态一眼可见。
 *     组内逻辑同理，从「全部满足/任一满足」下拉改成两段开关。
 *
 *  ③ **按钮统一到 Apple 原生精修语言**（治「按钮很丑」）：去掉浏览器默认按钮外观，
 *     改用项目既有的 12px + 灰底 hover 浮起 + focus ring（与 .toolbar button /
 *     .gd-tool-btn 同族）。删除按钮平时是淡灰 ✕、hover 行时加深 —— 降噪但可发现。
 *
 * 顺带的可用性改进：
 *  · 每个条件组底部都有「添加条件」，不用滚回顶部找入口；
 *  · 新增条件后自动聚焦它的字段下拉（省一次点击）；
 *  · 空组给一句引导 + 按钮，而不是一个孤零零的「+ 条件」；
 *  · 字段下拉把 comment 一起列出（选字段时能看懂它是干什么的）；
 *  · WHERE 预览独立成块并标明「N 条有效 / M 条未填完已跳过」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConfirm } from '../ui/ConfirmDialog';
import {
  OPERATOR_LABELS,
  operatorsForColumn,
  needsValue,
  isRangeOperator,
  isListOperator,
  isConditionActive,
  isConditionComplete,
  suggestMultiSelect,
  enumOptions,
  formatListInput,
  parseListInput,
  nextId,
  emptyFilter,
  conditionCount,
  effectiveConditionCount,
  type FilterModel,
  type FilterGroup,
  type FilterCondition,
  type FilterOperator,
  type LogicOp,
} from '@dbstudio/core-filter';
import type { ColumnMeta } from '@dbstudio/core-schema-cache';
import {
  createSavedFilterStore,
  deleteFilter,
  listSavedFilters,
  renameFilter,
  saveFilter,
  savedFilterKey,
  searchSavedFilters,
  type SavedFilter,
} from './savedFilters';
import { openTableSqlPreview, type OpenTablePreview } from './preview';
import { pgWorkspaceTableKey } from '../workspace/postgresWorkspace';
import { IconPlus, IconX, IconTrash } from '../ui/icons';
// P1-15：命名对话框的组合期守卫（中文输入法 Enter 是「确认候选词」不是「提交」）
import { isImeComposing } from '../ui/imeGuard';
import { isModalEscape } from '../ui/modalFocus';

export interface FilterBuilderProps {
  model: FilterModel;
  /** 仅从已生效条件文字进入时，首次挂载定位到该条的值。 */
  initialConditionId?: string;
  /** 宿主有应用按钮时，传入同一份草稿的编译结果。 */
  preview?: OpenTablePreview;
  mysqlView?: boolean;
  onChange: (next: FilterModel) => void;
  columns: ColumnMeta[];
  /**
   * V18：方案按 **表** 持久化（`connId::database::table`）。
   * 三个都给了才显示「已保存的方案」块 —— 缺省时静默不显示，而不是存到一张
   * 不知道属于谁的表下（那样下次打开就是一堆来历不明的方案）。
   */
  connId?: string;
  database?: string;
  table?: string;
  schema?: string;
  /**
   * V18：保存/重命名失败要把中文原因吐出来（重名、超上限、空条件）。
   * 缺省 = 只在组件内部静默 —— 弹窗场景不会用到，单测/复用场景才这么跑。
   */
  onToast?: (msg: string) => void;
}

/**
 * AND/OR 分段 chip（缺陷 4 的核心交互简化）。
 *
 * 为什么不用 `<select>`：切换逻辑是筛选里最高频的微操作之一，select 要点开再选
 * （3 次交互），chip 一次点击即可，且「当前是 AND 还是 OR」始终可见 —— 旧版的
 * select 收起后只剩一个小框，条件一多根本分不清哪条是 OR。
 *
 * 无障碍：role="group" + aria-pressed，Tab 可达、Enter/Space 可触发（button 原生行为）。
 */
function LogicChips({
  value,
  onChange,
  titlePrefix,
}: {
  value: LogicOp | null;
  onChange: (v: LogicOp) => void;
  titlePrefix: string;
}) {
  return (
    <span className="fb-logic" role="group" aria-label={titlePrefix}>
      <button
        type="button"
        className={value === 'AND' ? 'on' : ''}
        aria-pressed={value === 'AND'}
        title={`${titlePrefix}：AND（两个条件都要满足）`}
        onClick={() => onChange('AND')}
      >
        AND
      </button>
      <button
        type="button"
        className={value === 'OR' ? 'on' : ''}
        aria-pressed={value === 'OR'}
        title={`${titlePrefix}：OR（满足任一条件即可）`}
        onClick={() => onChange('OR')}
      >
        OR
      </button>
    </span>
  );
}

export function setGroupLogic(model: FilterModel, id: string, logic: LogicOp): FilterModel {
  // 点击组内按钮时同步所有行，包含暂时停用或未填完的条件。
  return {
    groups: model.groups.map((g) => g.id !== id ? g : {
      ...g,
      logic,
      conditions: g.conditions.map((c) => c.logic === undefined ? c : { ...c, logic: undefined }),
    }),
  };
}

export function editFilterCondition(c: FilterCondition, patch: Partial<FilterCondition>, columns: ColumnMeta[]): FilterCondition {
  const next = { ...c, ...patch };
  if (next.column !== c.column || (next.operator !== c.operator &&
      !(isListOperator(c.operator) && isListOperator(next.operator)))) delete next.exactValue;
  if (patch.column !== undefined || patch.values !== undefined) {
    const col = columns.find(x => x.name === next.column);
    // 换列时操作符可能不再合法（如文本列换成数值列）。
    if (col && patch.column !== undefined) {
      const ops = operatorsForColumn(col);
      if (!ops.includes(next.operator)) next.operator = ops[0] ?? 'eq';
    }
    // 只有实际从 MySQL 多选框选出的列表按字面值绑定，旧清单和自由输入仍识别空值标记。
    if (patch.values !== undefined && isListOperator(next.operator)) {
      if (col && !col.postgres && enumOptions(col).length) next.exactValue = 'literal';
      else delete next.exactValue;
    }
  }
  return next;
}

function GroupLogic({ group, onChange }: { group: FilterGroup; onChange: (v: LogicOp) => void }) {
  // 首行没有连接符。组头反馈其余各行的实际选择，混合时不高亮任何一侧。
  const inherited = group.logic ?? 'AND';
  const links = group.conditions.slice(1).map((c) => c.logic ?? inherited);
  const mixed = links.some((logic) => logic !== links[0]);
  return (
    <div className="fb-group-head">
      <span className="fb-group-label">组内条件的连接方式{mixed ? '（混合）' : ''}</span>
      <LogicChips value={mixed ? null : links[0]} titlePrefix="组内条件" onChange={onChange} />
    </div>
  );
}

export function filterFocusTarget(model: FilterModel, id?: string): { id: string; selector: string } | null {
  if (id === undefined) return null;
  const matches = model.groups.flatMap(g => g.conditions).filter(c => c.id === id);
  if (matches.length !== 1 || !isConditionActive(matches[0])) return null;
  return { id, selector: needsValue(matches[0].operator) ? '.fb-value input, .fb-value select' : 'select.fb-op' };
}

/** 只有普通 MySQL 表可切换显示方式，宿主的应用、保存与绑定仍使用原草稿。 */
export function previewForBuilder(
  { model, columns, schema, mysqlView, preview }: Pick<FilterBuilderProps, 'model' | 'columns' | 'schema' | 'mysqlView' | 'preview'>,
  forUnion: boolean,
): OpenTablePreview {
  if (forUnion && schema === undefined && !mysqlView) return openTableSqlPreview(model, undefined, true);
  return preview ?? openTableSqlPreview(model, schema !== undefined ? columns : undefined, mysqlView);
}

export async function copyWherePreview(
  preview: OpenTablePreview,
  getClipboard: () => Pick<Clipboard, 'writeText'> | undefined = () => navigator.clipboard,
): Promise<string | undefined> {
  if (preview.error || !preview.where || !preview.label) return;
  try {
    const clipboard = getClipboard();
    if (!clipboard?.writeText) return '复制失败：剪贴板不可用，请手动复制预览';
    await clipboard.writeText(preview.label);
    return '已复制 WHERE';
  } catch {
    return '复制失败：无法写入剪贴板，请检查权限或手动复制预览';
  }
}

export function FilterBuilder({ model, initialConditionId, preview: supplied, mysqlView, onChange, columns, connId, database, table, schema, onToast }: FilterBuilderProps) {
  const [forUnion, setForUnion] = useState(false);
  const [copying, setCopying] = useState(false);
  const preview = useMemo(() => previewForBuilder({ model, columns, schema, mysqlView, preview: supplied }, forUnion),
    [supplied, model, columns, schema, mysqlView, forUnion]);
  /**
   * 🔴 两个计数刻意不同源：
   *  - `effective` = **会真进 WHERE** 的条件数（`effectiveConditionCount`，与 buildWhere 同判据）
   *  - `total`     = 界面上的条件行总数（含还没填完的）
   * 上一版这里两个都数全部行，于是 `total > effective` 恒 false，
   * 「N 条未填完已跳过」这句提示**从来没显示过** —— 而我把它写进了需求文档当作已交付能力。
   * 计数口径必须与 buildWhere 一致，否则预览说的和实际筛的不是一回事。
   */
  const effective = effectiveConditionCount(model);
  const total = conditionCount(model);
  /**
   * P1-15：「停用」与「未填完」是两种不同原因，提示语必须分开说 ——
   * 把停用说成"未填完已跳过"会让用户以为自己漏填了东西。
   */
  const disabledCount = model.groups.reduce(
    (n, g) => n + g.conditions.filter((c) => c.enabled === false).length,
    0,
  );
  const skippedCount = Math.max(0, total - effective - disabledCount);

  // 初次编辑定位到值，新加条件定位到列。消费一次后不随草稿或最近方案变化而抢焦点。
  const [focusTarget, setFocusTarget] = useState(() => filterFocusTarget(model, initialConditionId));
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!focusTarget || !rootRef.current) return;
    // 条件 id 可来自已保存的方案，只比对属性，不插入选择器。
    const row = Array.from(rootRef.current.querySelectorAll<HTMLElement>('.filter-cond'))
      .find(el => el.dataset.condId === focusTarget.id);
    row?.querySelector<HTMLElement>(focusTarget.selector)?.focus();
    setFocusTarget(null);
  }, [focusTarget]);

  const patchCondition = useCallback(
    (groupId: string, condId: string, patch: Partial<FilterCondition>) => {
      onChange({
        groups: model.groups.map((g) =>
          g.id !== groupId
            ? g
            : {
                ...g,
                conditions: g.conditions.map(c => c.id === condId ? editFilterCondition(c, patch, columns) : c),
              },
        ),
      });
    },
    [model, onChange, columns],
  );

  /** 全部已存在的条件 id（跨组）—— nextId 必须全局唯一，否则 React key 会撞 */
  const allCondIds = useMemo(() => model.groups.flatMap((g) => g.conditions.map((c) => c.id)), [model]);

  const addCondition = useCallback(
    (groupId: string) => {
      const id = nextId('c', allCondIds);
      onChange({
        groups: model.groups.map((g) =>
          g.id !== groupId
            ? g
            : {
                ...g,
                conditions: [
                  ...g.conditions,
                  {
                    id,
                    // 默认取第一列（与旧版一致）；焦点落到字段下拉让用户直接改
                    column: columns[0]?.name ?? '',
                    operator: 'eq' as FilterOperator,
                    value: '',
                  },
                ],
              },
        ),
      });
      setFocusTarget({ id, selector: 'select.fb-col' });
    },
    [model, onChange, columns, allCondIds],
  );

  const removeCondition = useCallback(
    (groupId: string, condId: string) => {
      onChange({
        groups: model.groups.map((g) =>
          g.id !== groupId ? g : { ...g, conditions: g.conditions.filter((c) => c.id !== condId) },
        ),
      });
    },
    [model, onChange],
  );

  const addGroup = useCallback(() => {
    const id = nextId('c', allCondIds);
    onChange({
      groups: [
        ...model.groups,
        {
          id: nextId('g', model.groups.map((g) => g.id)),
          logic: 'AND' as LogicOp,
          join: 'AND' as LogicOp,
          conditions: [
            {
              id,
              column: columns[0]?.name ?? '',
              operator: 'eq' as FilterOperator,
              value: '',
            },
          ],
        },
      ],
    });
    setFocusTarget({ id, selector: 'select.fb-col' });
  }, [model, onChange, columns, allCondIds]);

  const reset = useCallback(() => onChange(emptyFilter()), [onChange]);
  const copyBlocked = copying ? '正在复制 WHERE' : preview.error ? '条件无效，请先修正'
    : !effective || !preview.where || !preview.label ? '无有效条件可复制' : '';
  const copyPreview = async () => {
    if (copyBlocked) return;
    setCopying(true);
    const message = await copyWherePreview(preview);
    if (!rootRef.current) return;
    setCopying(false);
    if (message) onToast?.(message);
  };

  return (
    <div className="filter-builder" ref={rootRef}>
      {model.groups.map((g, gi) => (
        <div className="filter-group" key={g.id}>
          {gi > 0 ? (
            <div className="fb-group-join">
              <LogicChips
                value={g.join ?? 'AND'}
                titlePrefix={g.joinAllPrevious === true ? '与前面整体的连接方式' : '与上一组的连接方式'}
                onChange={(v) =>
                  onChange({
                    groups: model.groups.map((x) => (x.id === g.id ? { ...x, join: v } : x)),
                  })
                }
              />
              <span className="fb-group-index">条件组 {gi + 1}{g.joinAllPrevious === true ? ' · 连接前面整体' : ''}</span>
            </div>
          ) : model.groups.length > 1 ? (
            <div className="fb-group-join">
              <span className="fb-group-index">条件组 1</span>
            </div>
          ) : null}

          {/* 组内逻辑：只在有多于一条条件时才需要（单条时 AND/OR 无意义，藏起来降噪） */}
          {g.conditions.length > 1 ? (
            <GroupLogic group={g} onChange={(v) => onChange(setGroupLogic(model, g.id, v))} />
          ) : null}

          {g.conditions.length > 0 ? (
            <>
              {/* 列头：让用户知道每一格填什么（aria-hidden：屏幕阅读器读 select 的
                  label/option 就够，重复朗读表头反而是噪音） */}
              <div className="fb-head" aria-hidden="true">
                {/* P1-15：启用/停用开关列 */}
                <span className="fb-head-cell fb-head-enable" />
                <span className="fb-head-cell fb-head-logic" />
                <span className="fb-head-cell">字段</span>
                <span className="fb-head-cell">条件</span>
                <span className="fb-head-cell">值</span>
                <span className="fb-head-cell" />
                <span className="fb-head-cell fb-head-del" />
              </div>

              {g.conditions.map((c, ci) => (
                <ConditionRow
                  key={c.id}
                  cond={c}
                  postgres={schema !== undefined}
                  groupLogic={g.logic}
                  index={ci}
                  columns={columns}
                  onChange={(patch) => patchCondition(g.id, c.id, patch)}
                  onRemove={() => removeCondition(g.id, c.id)}
                />
              ))}

              <button type="button" className="fb-add" onClick={() => addCondition(g.id)}>
                <IconPlus size={10} />
                添加条件
              </button>
            </>
          ) : (
            <div className="fb-empty">
              <span>这个条件组还没有条件</span>
              <button type="button" className="fb-btn" onClick={() => addCondition(g.id)}>
                <IconPlus size={10} />
                添加条件
              </button>
            </div>
          )}
        </div>
      ))}

      <div className="fb-actions">
        <button
          type="button"
          className="fb-btn"
          onClick={addGroup}
          title="新增一组括号条件（组与组之间可用 AND/OR 连接）"
        >
          <IconPlus size={10} />
          条件组
        </button>
        <span className="spacer" />
        <button
          type="button"
          className="fb-btn"
          onClick={reset}
          disabled={total === 0}
          title={total === 0 ? '当前没有条件可清除' : '清空全部条件'}
        >
          清空全部
        </button>
      </div>

      {/* 展示和复制共用预览全文，应用时仍按模型参数化执行。 */}
      <div className="fb-preview">
        <div className="fb-preview-head">
          <span>WHERE 预览</span>
          <span className="fb-preview-count" data-testid="fb-preview-count">
            {preview.error ? '条件无效，无法应用' : effective > 0 ? `${effective} 条有效条件` : '无有效条件'}
            {disabledCount > 0 ? ` · ${disabledCount} 条已停用` : ''}
            {skippedCount > 0 ? ` · ${skippedCount} 条未填完已跳过` : ''}
          </span>
          {schema === undefined && !mysqlView && (
            <label className="fb-preview-union" title="使用适合 UNION 派生查询的文本写法，不改变筛选的执行方式">
              <input type="checkbox" data-testid="fb-preview-union" checked={forUnion}
                onChange={e => setForUnion(e.target.checked)} />
              用于 UNION（仅预览和复制）
            </label>
          )}
          <button type="button" className="fb-btn sm" data-testid="fb-copy-where"
            disabled={!!copyBlocked} title={copyBlocked || '复制下方完整 WHERE 预览'} onClick={copyPreview}>
            {copying ? <><span className="spinner" aria-hidden="true" />复制中</> : '复制 WHERE'}
          </button>
        </div>
        <pre className="filter-preview" data-testid="fb-preview">
          {preview.error || preview.label || '（无有效条件 → 不加 WHERE，返回全部行）'}
        </pre>
      </div>

      {connId && database && table ? (
        <SavedFilterBlock
          connId={connId}
          database={database}
          table={table}
          schema={schema}
          model={model}
          onApply={onChange}
          onToast={onToast}
        />
      ) : null}
    </div>
  );
}

/**
 * P1-15：筛选方案命名对话框（与 `SnippetSaveDialog` 同族观感，但只问一个名字）。
 *
 * ## 为什么必须换掉 `window.prompt`
 *
 * 两重原因，第二重是**功能缺陷**而不只是观感：
 *
 *  1. 审计 P1-15：`window.prompt` 是 Chromium 原生窄框，与本项目「Apple 原生精修」
 *     的对话框语言（12px / 5px 圆角 / accent 主按钮 / focus ring）完全不同族。
 *  2. 🔴 **Electron 根本没有实现 `window.prompt`** —— 调用返回 `undefined`（并在
 *     控制台打印 "prompt() is and will not be supported"）。于是「保存当前条件」
 *     在打包版里一直是个**哑巴按钮**：点了没反应、不落盘、连错误都没有。
 *     纯浏览器 demo 里它是好的，所以只有真机才暴露 —— 这正是审计点它的价值。
 *
 * Enter 提交 / Esc 取消；组合期（中文输入法选词）的 Enter 必须放行给输入法，
 * 否则「打拼音 → Enter 选词」会直接提交半截名字（`isImeComposing` 守卫）。
 */
function NameDialog(props: {
  title: string;
  initial: string;
  hint: string;
  placeholder?: string;
  confirmText: string;
  /** 返回一次错误文案（重名等）就地显示，不关窗 —— 关掉就丢了错误不友好 */
  onSubmit: (name: string) => string | null;
  onClose: () => void;
}) {
  const { title, initial, hint, placeholder, confirmText, onSubmit, onClose } = props;
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  const submit = useCallback(() => {
    const v = value.trim();
    if (!v) return; // 空名不给提交（按钮同时禁用）
    const err = onSubmit(v);
    // 成功（null）= 关窗；失败把原因留在原地显示，用户改个名字即可重试
    if (err === null) onClose();
    else setError(err);
  }, [value, onSubmit, onClose]);

  return (
    <div
      className="modal-mask sql-dialog-mask dlg-over-modal"
      // 点遮罩 = 取消（与 SnippetSaveDialog 一致）；点对话框内部不关
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="sql-dialog" role="dialog" aria-label={title} data-testid="filter-name-dialog"
        onKeyDown={(event) => {
          if (!isModalEscape(event.nativeEvent)) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}>
        <div className="sql-dialog-title">{title}</div>
        <label className="sql-dialog-field">
          <span>{hint}</span>
          <input
            autoFocus
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event.nativeEvent)) return;
              event.preventDefault();
              submit();
            }}
            placeholder={placeholder}
            data-testid="filter-name-input"
          />
        </label>
        {error ? (
          <div className="sql-dialog-error" data-testid="filter-name-error">
            {error}
          </div>
        ) : null}
        <div className="sql-dialog-actions">
          <button type="button" onClick={onClose} data-testid="filter-name-cancel">
            取消
          </button>
          <button
            type="button"
            className="primary"
            onClick={submit}
            disabled={!value.trim()}
            data-testid="filter-name-ok"
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * V18：已保存的筛选方案（列 / 应用 / 重命名 / 删除 / 搜索 / 保存当前条件）。
 *
 * 单独成组件的原因：**store 与列表状态要跟着组件挂载周期走**，不能放在
 * FilterBuilder 里 —— 否则每敲一个筛选值都会重建一次 store（重读 localStorage）。
 *
 * 命名走 `NameDialog`（P1-15 换掉了 `window.prompt`，后者在 Electron 里根本不工作）；
 * 取消 = 什么都不做，不落盘也不提示。
 */
function SavedFilterBlock(props: {
  connId: string;
  database: string;
  table: string;
  schema?: string;
  /** 当前编辑中的筛选模型 —— 「保存当前条件」存的就是它 */
  model: FilterModel;
  onApply: (model: FilterModel) => void;
  onToast?: (msg: string) => void;
}) {
  const { connId, database, table, schema, model, onApply, onToast } = props;

  // 🔴 只建一次：localStorage 的读写在 savedFilters 内部已 try/catch 静默降级，
  //    这里不必再兜一层；换表只换 tableKey，不重建 store。
  const store = useMemo(() => createSavedFilterStore(), []);
  const tableKey = schema === undefined ? savedFilterKey(connId, database, table) : pgWorkspaceTableKey(connId, database, schema, table);

  const [list, setList] = useState<SavedFilter[]>(() => listSavedFilters(store, tableKey));
  const [query, setQuery] = useState('');
  /**
   * 命名对话框（保存 / 重命名共用）。`null` = 关着。
   *
   * `onSubmit` 返回错误文案则由对话框就地显示（重名、超上限），返回 null 则关窗 ——
   * 这样「重名」不必关掉对话框再点一次保存，改两个字就能重试。
   */
  const [nameDialog, setNameDialog] = useState<{
    title: string;
    initial: string;
    hint: string;
    confirmText: string;
    onSubmit: (name: string) => string | null;
  } | null>(null);

  // 换表重读：useState 的初值只在挂载时算一次，弹窗没关就切标签会留在旧表的列表上
  useEffect(() => {
    setList(listSavedFilters(store, tableKey));
    setQuery('');
  }, [store, tableKey]);

  // 搜索是纯过滤，结果随 list/query 缓存即可（方案最多 50 条，不必再做防抖）
  const shown = useMemo(() => searchSavedFilters(list, query), [list, query]);

  /** 写操作后统一重读：以存储为唯一权威，避免本地快照与多入口写入打架 */
  const refresh = useCallback(() => setList(listSavedFilters(store, tableKey)), [store, tableKey]);

  function onSaveCurrent(): void {
    setNameDialog({
      title: '保存筛选方案',
      initial: '',
      hint: '方案名（同一张表内不能重名；保存的就是当前这组条件）',
      confirmText: '保存',
      onSubmit: (name) => {
        const r = saveFilter(store, tableKey, name, model);
        // 🔴 重名 / 超上限 / 空条件都必须说出来 —— 静默失败等于用户以为存上了。
        //    返回原因 → 对话框留在原地显示，用户改个名字就能重试。
        if (!r.ok) return r.reason;
        refresh();
        onToast?.(`已保存方案「${r.filter.name}」`);
        return null;
      },
    });
  }

  function onRename(f: SavedFilter): void {
    setNameDialog({
      title: '重命名方案',
      initial: f.name,
      hint: '新名称（同一张表内不能与其它方案重名）',
      confirmText: '重命名',
      onSubmit: (name) => {
        const r = renameFilter(store, tableKey, f.id, name);
        if (!r.ok) return r.reason;
        refresh();
        return null;
      },
    });
  }

  const { confirm, dialog: confirmDialog } = useConfirm();

  async function onDelete(f: SavedFilter): Promise<void> {
    // 删除不可恢复，先问一句 —— 方案是用户攒出来的，误删成本比多点一次高。
    // 0.11.0 FX-03：原生 window.confirm 换成项目对话框（样式手册 §7.14 迁移项）。
    // 调用点不会并发（用户点一下删一个），满足 useConfirm 的单槽位前提。
    const ok = await confirm({
      title: '删除筛选方案',
      message: `确定删除方案「${f.name}」吗？\n删除后无法恢复。`,
      confirmLabel: '删除',
      danger: true,
    });
    if (!ok) return;
    // deleteFilter 直接返回剩余列表（已排序），省一次重读
    setList(deleteFilter(store, tableKey, f.id));
  }

  return (
    <div className="sf-block">
      <div className="sf-title">
        <span>已保存的方案</span>
        <span className="spacer" />
        <button
          type="button"
          className="fb-btn sm"
          onClick={onSaveCurrent}
          title="把当前筛选条件存成一个命名方案"
          data-testid="sf-save-current"
        >
          <IconPlus size={10} />
          保存当前条件
        </button>
      </div>
      {list.length > 0 ? (
        <div className="sf-row">
          <input
            className="fb-input"
            value={query}
            placeholder="搜索方案名"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      ) : null}
      {shown.length === 0 ? (
        <div className="sf-empty">{list.length === 0 ? '这张表还没有保存过方案' : '没有匹配的方案'}</div>
      ) : (
        shown.map((f) => (
          <div className="sf-row" key={f.id}>
            <button type="button" className="sf-name" onClick={() => onApply(f.model)} title="点击应用到当前筛选条件">
              {f.name}
            </button>
            <button
              type="button"
              className="fb-btn sm"
              onClick={() => onRename(f)}
              title={`重命名方案「${f.name}」`}
              data-testid="sf-rename"
            >
              重命名
            </button>
            <button
              type="button"
              className="fb-btn sm danger"
              onClick={() => onDelete(f)}
              title={`删除方案「${f.name}」（不可恢复，会先确认）`}
            >
              <IconTrash size={10} />
            </button>
          </div>
        ))
      )}
      {/* 命名对话框浮在本块之上（fixed；筛选面板本身是 .modal-mask z-index:100） */}
      {nameDialog ? (
        <NameDialog
          title={nameDialog.title}
          initial={nameDialog.initial}
          hint={nameDialog.hint}
          confirmText={nameDialog.confirmText}
          placeholder="如：只看本月未付款"
          onSubmit={nameDialog.onSubmit}
          onClose={() => setNameDialog(null)}
        />
      ) : null}
      {/* 0.11.0 FX-03：删除方案的项目内确认框（替代 window.confirm） */}
      {confirmDialog}
    </div>
  );
}

interface ListEdit {
  text: string;
  values: string[];
  column: string;
  operator: FilterOperator;
}

export function listInputValue(cond: FilterCondition, draft?: ListEdit): string {
  // 仅回显本次编辑产生的数组。最近记录和保存方案可能复用同一个条件 ID。
  if (draft && draft.values === cond.values && draft.column === cond.column && draft.operator === cond.operator) {
    return draft.text;
  }
  return formatListInput(cond.values ?? []);
}

interface LineEdit {
  text: string;
  value: string;
}

/** 单行 input 会丢弃 CR 和 LF。只有原值含换行时才转义，路径等普通文字直接回显。 */
export function lineInputValue(value = '', draft?: LineEdit) {
  if (draft && draft.value === value) return { text: draft.text, escaped: true };
  if (!/[\r\n]/.test(value)) return { text: value, escaped: false };
  const text = value.replace(/[\\\r\n]/g, c => c === '\\' ? '\\\\' : c === '\r' ? '\\r' : '\\n');
  return { text, escaped: true };
}

export function editLineInput(text: string): LineEdit {
  // 一次解码，避免把字面量 \\n 再解成换行。未写完的反斜杠和其他组合保留原文。
  const value = text.replace(/\\([\\rn])/g, (_, c: string) => c === '\\' ? '\\' : c === 'r' ? '\r' : '\n');
  return { text, value };
}

function useLineInput(value: string | undefined, onChange: (value: string) => void) {
  // 每个端点独立保留输入中的原文，清空重填不切换模式，失焦后按实际值重新判断。
  const [draft, setDraft] = useState<LineEdit>();
  const { text, escaped } = lineInputValue(value, draft);
  const input = {
    value: text,
    onChange(e: React.ChangeEvent<HTMLInputElement>) {
      const next = e.target.value;
      const edit = escaped ? editLineInput(next) : undefined;
      setDraft(edit);
      onChange(edit?.value ?? next);
    },
    onBlur: () => setDraft(undefined),
  };
  return { input, escaped };
}

/** 与 core-filter 的绑定规则一致。范围和列表始终按各自的操作符解释。 */
function inputHint(cond: FilterCondition, postgres: boolean, textColumn: boolean) {
  const { operator, exactValue } = cond;
  const equality = operator === 'eq' || operator === 'ne';
  if (equality && exactValue === 'hex') {
    return { placeholder: '十六进制，如 00ff', note: '每两个十六进制数字表示一个字节，NULL 不是有效的十六进制值。' };
  }
  if (postgres && !textColumn) {
    return { placeholder: '按字段类型输入', note: 'NULL 也会作为输入值传入，必须符合字段类型。' };
  }
  if (postgres || (equality && exactValue === 'literal') ||
      ['contains', 'notContains', 'startsWith', 'endsWith', 'regexp'].includes(operator)) {
    const literalContains = !postgres && operator === 'contains' && exactValue === 'literal';
    return {
      placeholder: '输入值，NULL 按文本处理',
      note: literalContains ? '单元格快筛中 % 和 _ 按原文匹配。NULL 按文本传入。' : 'NULL 按文本传入。',
    };
  }
  return {
    placeholder: '查空值请选择「为空」',
    note: 'NULL 或 \\N 会转为 SQL NULL。= NULL 和 != NULL 都不会匹配任何行。' +
      (operator === 'notIn' ? 'NOT IN 列表含 NULL 时也不会匹配任何行。' : ''),
  };
}

function ConditionRow(props: {
  cond: FilterCondition;
  postgres: boolean;
  groupLogic: LogicOp;
  index: number;
  columns: ColumnMeta[];
  onChange: (patch: Partial<FilterCondition>) => void;
  onRemove: () => void;
}) {
  const { cond, index, columns, onChange, onRemove } = props;
  const [listEdit, setListEdit] = useState<ListEdit>();
  const col = columns.find((c) => c.name === cond.column);
  // 🔴 操作符列表来自 core-filter，UI 不自己造 —— 数值列天然没有"包含"
  const ops = col ? operatorsForColumn(col) : (['eq', 'ne'] as FilterOperator[]);
  const showValue = needsValue(cond.operator);
  const isRange = isRangeOperator(cond.operator);
  const isList = isListOperator(cond.operator);
  const complete = isConditionComplete(cond);
  const enabled = cond.enabled !== false;
  const options = isList && col && suggestMultiSelect(col) ? enumOptions(col) : [];
  const hint = inputHint(cond, props.postgres, ops.includes('contains'));
  const note = options.length && !props.postgres ? '选项中的 NULL 按文本传入。' : hint.note;
  const title = note + '查询或排除空值请选择「为空」或「不为空」。' +
    (col?.comment ? '\n' + col.comment : '');
  const first = useLineInput(showValue && !isList ? cond.value : undefined, value => onChange({ value }));
  const last = useLineInput(isRange ? cond.value2 : undefined, value2 => onChange({ value2 }));
  const escapedFields = isRange
    ? [first.escaped && '起始值', last.escaped && '结束值'].filter(Boolean).join('和')
    : first.escaped && '当前值';

  const row = (
    <div
      className={`filter-cond${complete ? '' : ' incomplete'}${enabled ? '' : ' disabled'}`}
      data-cond-id={cond.id}
    >
      {/*
        P1-15：临时停用。停用的条件**留在原地**（灰显、值不丢），只是不进 WHERE ——
        对比"加这条 / 不加这条"的结果时不必删掉再重填一遍。
      */}
      <input
        type="checkbox"
        className="fb-enable"
        checked={enabled}
        title={enabled ? '停用这条条件（保留内容，不参与筛选）' : '重新启用这条条件'}
        aria-label={enabled ? '停用条件' : '启用条件'}
        onChange={(e) => onChange({ enabled: e.target.checked })}
        data-testid="fb-enable"
      />
      {/* 逻辑连接符：第一条前面没有东西可连，但要占位以保持网格对齐 */}
      {index > 0 ? (
        <LogicChips
          value={cond.logic ?? props.groupLogic ?? 'AND'}
          titlePrefix="与上一条的连接方式"
          onChange={(v) => onChange({ logic: v })}
        />
      ) : (
        <span className="fb-logic-pad" aria-hidden="true" />
      )}

      <select
        className="fb-select fb-col"
        value={cond.column}
        title={col?.comment ? `${cond.column} — ${col.comment}` : '选择要筛选的字段'}
        onChange={(e) => onChange({ column: e.target.value })}
      >
        <option value="">（选择字段）</option>
        {columns.map((c) => (
          <option key={c.name} value={c.name}>
            {/* 注释优先（选字段时"这是什么"比"什么类型"更重要），无注释时退回类型 */}
            {c.comment ? `${c.name} — ${c.comment}` : `${c.name}（${c.dataType}）`}
          </option>
        ))}
      </select>

      <select
        className="fb-select fb-op"
        value={cond.operator}
        title="比较方式（可选项由字段类型决定：数值列没有「包含」）"
        onChange={(e) => onChange({ operator: e.target.value as FilterOperator })}
      >
        {ops.map((o) => (
          <option key={o} value={o}>
            {OPERATOR_LABELS[o]}
          </option>
        ))}
      </select>

      {/* 值区：按操作符形态切换（无值 / 区间双值 / 列表 / 单值）。
          🔴 外层 span 是网格单元，内部再 flex —— 区间的双输入框要在同一格里排开 */}
      <span className="fb-value">
        {!showValue ? (
          <span className="fb-value-none">无需填值</span>
        ) : isList ? (
          options.length > 0 ? (
            <select
              className="fb-select fb-multi"
              multiple
              value={cond.values ?? []}
              title={`按住 ⌘ 逐个点选。${title}`}
              onChange={(e) => onChange({ values: Array.from(e.target.selectedOptions).map((o) => o.value) })}
            >
              {options.map((o) => (
                <option key={o} value={o}>
                  {o === '' ? '空字符串' : o}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="fb-input"
              placeholder="逗号分隔，空串写 ''"
              title={"空串写 ''，空片段忽略。含逗号、首尾空格或换行时，在 JSON 字符串前加 @，如 @\"a,b\"、@\"a\\nb\"。两个单引号原文写 @\"''\"。\n" + title}
              value={listInputValue(cond, listEdit)}
              onChange={(e) => {
                const text = e.target.value;
                const values = parseListInput(text);
                setListEdit({ text, values, column: cond.column, operator: cond.operator });
                onChange({ values });
              }}
              onBlur={() => setListEdit(undefined)}
            />
          )
        ) : isRange ? (
          <>
            <input
              className="fb-input"
              placeholder="起始值"
              title={`区间起始值。${title}`}
              {...first.input}
            />
            <span className="fb-range-sep">至</span>
            <input
              className="fb-input"
              placeholder="结束值"
              title={`区间结束值。${title}`}
              {...last.input}
            />
          </>
        ) : (
          <input
            className="fb-input"
            placeholder={hint.placeholder}
            title={title}
            {...first.input}
          />
        )}
      </span>

      {/* 未填完：温和的行内提示，不用红色（这不是错误，只是还没填完） */}
      {!complete ? <span className="fb-warn" title="这条条件还没填完，不会进入 WHERE">未填完</span> : null}

      <button type="button" className="fb-del" onClick={onRemove} title="删除这条条件" aria-label="删除条件">
        <IconX size={11} />
      </button>
    </div>
  );
  return (
    <>
      {row}
      {escapedFields && (
        <div className="fb-group-label">{escapedFields}使用转义输入。{'\\r 回车，\\n 换行，\\\\ 反斜杠。'}</div>
      )}
    </>
  );
}
