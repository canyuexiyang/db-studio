/**
 * 表设计器（PRD §6.5）
 *
 * 三分区 tab：字段 / 索引 / 外键；底部常驻 DDL 预览（差异视图 / 完整 DDL 切换）。
 *
 * 两种模式：
 *  - 新建表：树库节点「新建表」入口 → newTableDesign() → 保存执行 CREATE TABLE
 *  - 编辑表：从 TableMeta 反构造 → buildDesignPreview 算 diff → 逐条执行 ALTER
 *
 * 保存前必须确认（红色表/危险操作走 DangerConfirm 二次弹窗 —— 与 P0-3 联动，
 * DROP COLUMN 的语句在确认文案里逐条列出）。
 *
 * DDL 执行走 backend.queryRun（只读连接会被主进程 AST 白名单拦截 —— 正确行为）。
 */

import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useEscapeClose } from '../ui/useEscapeClose';
import type { Backend } from '../backend';
import type { DangerConfirmRequest } from '../danger/DangerConfirmModal';
import { IconX } from '../ui/icons';
import type { TableMeta, DatabaseMeta } from '@dbstudio/core-schema-cache';
import {
  newTableDesign,
  designFromTableMeta,
  retryDesign,
  emptyColumn,
  emptyIndex,
  emptyForeignKey,
  typeDefaultLength,
  typeSupportsLength,
  typeSupportsScale,
  INTEGER_TYPES,
  supportsUnsigned,
  buildDesignPreview,
  runAlterStatements,
  describeAlterFailure,
  remainingAlterCount,
  TYPE_CHOICES,
  FK_ACTIONS,
  type TableDesign,
  type DesignColumn,
  type IndexKind,
  type FkAction,
  type AlterRunFailure,
} from '@dbstudio/core-table-designer';

export interface TableDesignerProps {
  backend: Backend;
  connId: string;
  readOnly: boolean;
  database: string;
  /** null = 新建表模式 */
  existingTable: TableMeta | null;
  /** 引用的其他表（外键引用表下拉数据源） */
  databases: DatabaseMeta[];
  onClose: () => void;
  onToast: (msg: string) => void;
  /** 保存成功后（刷新 schema / 树） */
  onSaved: () => void;
  /** 必须提供本次 DDL 的真实目标，交由宿主按连接提升确认级别。 */
  confirmDanger: (opts: DangerConfirmRequest & { targetTable: string }) => Promise<boolean>;
}

const TAB_LABELS = [['columns', '字段'], ['indexes', '索引'], ['foreignKeys', '外键']] as const;

function option(name: string) {
  return <option key={name} value={name}>{name}</option>;
}

function namedOption(item: { name: string }) {
  return option(item.name);
}

export function TableDesigner({
  backend,
  connId,
  readOnly,
  database,
  existingTable,
  databases,
  onClose,
  onToast,
  onSaved,
  confirmDanger,
}: TableDesignerProps) {
  const isEdit = !!existingTable;

  const [design, setDraft] = useState<TableDesign>(() =>
    isEdit
      ? designFromTableMeta(existingTable.name, existingTable)
      : newTableDesign(),
  );
  /**
   * P1-12：**diff 的基线**。初值是打开时那份 TableMeta；ALTER 中途失败后会被
   * 换成"重新 introspect 到的真实结构"。
   *
   * 为什么必须独立于 `existingTable` prop：DDL 隐式提交，失败时前几条已经生效。
   * 继续拿旧基线算 diff，剩下的语句里就会混进**已经执行过的那些** ——
   * 用户再点一次保存，ADD COLUMN 直接撞 1060（重复列）。换基线后已执行的
   * 语句在 diff 里自然消失，只剩真正还没跑的部分。
   */
  const [baseMeta, setBaseMeta] = useState<TableMeta | null>(existingTable);
  const [tab, setTab] = useState<typeof TAB_LABELS[number][0]>('columns');
  const [ddlView, setDdlView] = useState<'diff' | 'full'>('diff');
  const [phase, setPhase] = useState<string>();
  const saving = !!phase;
  // 状态刷新前的第二次点击也要拦截。卸载时同步作废未返回的确认。
  const active = useRef<DangerConfirmRequest | null>(null);
  useLayoutEffect(() => () => { active.current = null; }, []);
  const close = () => { if (!active.current) onClose(); };
  const setDesign: typeof setDraft = update => { if (!active.current) setDraft(update); };
  /** P1-12：重读失败时报告常驻，关闭设计器后才允许从新基线重试。 */
  const [failure, setFailure] = useState<AlterRunFailure | null>(null);
  const [reopenReason, setReopenReason] = useState<string>();

  // DDL 预览（diff 模式编辑表；新建表给完整 CREATE）
  const { create, alter } = useMemo(
    () => buildDesignPreview(database, design, baseMeta),
    [database, design, baseMeta],
  );
  const errors = create.issues;

  // 三个分区都用稳定的行 key 增删改，补丁类型跟随各自的模型。
  function editRows<K extends 'columns' | 'indexes' | 'foreignKeys'>(field: K, empty: () => TableDesign[K][number]) {
    return {
      add: () => setDesign(d => ({ ...d, [field]: [...d[field], empty()] })),
      remove: (key: string) => setDesign(d => ({ ...d, [field]: d[field].filter(row => row.key !== key) })),
      update: (key: string, patch: Partial<TableDesign[K][number]>) => setDesign(d => ({
        ...d, [field]: d[field].map(row => row.key === key ? { ...row, ...patch } : row),
      })),
    };
  }
  const columnRows = editRows('columns', emptyColumn);
  const indexRows = editRows('indexes', emptyIndex);
  const fkRows = editRows('foreignKeys', emptyForeignKey);

  function changeColumnType(c: DesignColumn, type: string) {
    columnRows.update(c.key, {
      type,
      memberType: undefined,
      length: typeDefaultLength(type),
      scale: '',
      unsigned: c.unsigned && supportsUnsigned(type),
      zeroFill: false,
      autoIncrement: c.autoIncrement && INTEGER_TYPES.test(type),
    });
  }

  function moveColumn(i: number, dir: -1 | 1) {
    setDesign((d) => {
      const columns = d.columns;
      const to = i + dir;
      return columns[to] ? { ...d, columns: columns.with(i, columns[to]).with(to, columns[i]) } : d;
    });
  }

  // ---------- 保存 ----------
  const statements = isEdit ? alter.statements : create.sql ? [create.sql] : [];
  const saveBlocked = reopenReason || phase || (readOnly && '只读连接') || errors[0]?.message
    || (statements.length ? undefined : '没有结构改动');

  async function save() {
    if (active.current) return;
    if (saveBlocked) return onToast(saveBlocked);
    // 与预览生成的目标一致：ALTER 用当前基线原名，CREATE 用去掉首尾空白的新表名。
    const targetTable = baseMeta?.name ?? design.tableName.trim();
    const hasDrop = statements.some(s => /DROP (COLUMN|PRIMARY KEY)/i.test(s));
    const title = isEdit
      ? `修改表 ${targetTable}：${hasDrop ? '含删除，不可回滚' : `将执行 ${statements.length} 条变更`}？`
      : `在 ${database} 中创建表 ${targetTable}？`;
    const request = { title, statements, targetTable, requireText: hasDrop ? targetTable : null };
    active.current = request;
    setPhase('等待确认…');
    try {
      if (!await confirmDanger(request) || active.current !== request) return;
      setPhase('执行中…');
      setFailure(null);
      /**
       * P1-12：逐条执行 → 失败立刻停 → **重拉结构重建 diff**。
       *
       * `runAlterStatements` 的返回值是唯一可信的"改了到第几条"：
       * 它停下时不继续跑后续语句（否则错误会指向后面那条，定位全错）。
       *
       * 重拉成功 = 基线换成真实结构，已执行的语句从 diff 里自然消失，
       * 用户再点保存只会执行剩下的 —— 这正是「防重复执行」的落点。
       * 重拉失败也不能装作没事：旧基线继续用就是重复执行风险，所以
       * 锁定保存的原因独立于报告，用户重新打开设计器后再生成差异。
       */
      const outcome = await runAlterStatements(statements, async (sql) => {
        const r = await backend.queryRun({ connId, sql, database });
        // 用户在确认框里取消 = 该条没执行，按失败处理（不能当成功继续往下跑）
        if (r.cancelled) throw new Error('已取消');
      });

      if (!outcome.ok) {
        const f = outcome.failure;
        if (isEdit) {
          try {
            const { table } = await backend.schemaGetTable(connId, database, targetTable, { scope: 'table' });
            setDraft(retryDesign(database, design, baseMeta!, table, f));
            setBaseMeta(table);
          } catch {
            setReopenReason('结构未确认，请重新打开表设计器');
          }
        }
        setFailure(f);
        onToast(describeAlterFailure(f));
        // 结构确实变了（前 N 条已落库）→ 让上层刷新 schema / 树，别显示旧列
        if (f.executed) onSaved();
        return;
      }

      onToast(`表 ${targetTable} 已${isEdit ? `更新（${statements.length} 条变更）` : '创建'}`);
      onSaved();
      onClose();
    } catch {
      // 语句的执行错误由 runAlterStatements 单独报告。
      if (active.current === request) onToast('保存失败，请重试');
    } finally {
      if (active.current === request) {
        active.current = null;
        setPhase(undefined);
      }
    }
  }

  useEscapeClose(close, !saving, ':has(> .designer-modal)');

  // ---------- 渲染 ----------
  const colNames = design.columns.map((c) => c.name).filter(Boolean);

  const ddlPreview = errors.length ? '-- 校验未通过' : isEdit && ddlView === 'diff'
    ? statements.map(s => s + ';').join('\n') || '-- 无结构改动'
    : create.sql ?? '-- 含生成列或表达式默认值，无法生成完整 DDL';

  return (
    <div className="modal-mask" onClick={close}>
      <div className="modal designer-modal" onClick={(e) => e.stopPropagation()} data-testid="table-designer">
        <header>
          {isEdit ? `设计表 — ${database}.${existingTable.name}` : `新建表 — ${database}`}
        </header>

        <div className="body designer-body">
          {/* 表属性（新建模式可编辑表名/注释；编辑模式锁定表名） */}
          <div className="designer-meta">
            <label className="ce-field">
              <span className="ce-label">表名</span>
              <input
                className="ce-input"
                value={design.tableName}
                disabled={isEdit || saving}
                onChange={(e) => setDesign((d) => ({ ...d, tableName: e.target.value }))}
                data-testid="designer-table-name"
              />
            </label>
            <label className="ce-field">
              <span className="ce-label">引擎</span>
              <select
                value={design.engine}
                disabled={saving}
                onChange={(e) => setDesign((d) => ({ ...d, engine: e.target.value }))}
              >
                {['InnoDB', 'MyISAM', 'MEMORY'].map(option)}
              </select>
            </label>
            <label className="ce-field">
              <span className="ce-label">表注释</span>
              <input
                className="ce-input"
                value={design.comment}
                disabled={saving}
                onChange={(e) => setDesign((d) => ({ ...d, comment: e.target.value }))}
              />
            </label>
          </div>

          {/* 校验错误条 */}
          {errors.length ? (
            <ul className="designer-issues" data-testid="designer-issues">
              {errors.slice(0, 4).map((e, i) => (
                <li key={i}><IconX /> {e.message}</li>
              ))}
            </ul>
          ) : null}

          {/*
            P1-12：ALTER 中途失败的结构化报告（常驻在弹窗里，不是一闪而过的 toast）。
            说得清三件事：改到第几条为止、失败那条的原文、数据库说了什么；
            并明确告诉用户 diff 已按真实结构重建（或没重建成功，需手动刷新）。
          */}
          {failure ? (
            <div className="designer-failure" data-testid="designer-failure">
              <div className="designer-failure-head">
                <strong>{describeAlterFailure(failure, false)}</strong>
                {!reopenReason && (
                  <button
                    type="button"
                    className="designer-failure-close"
                    disabled={saving}
                    onClick={() => setFailure(null)}
                    title="收起报告（不会回滚）"
                    data-testid="designer-failure-close"
                  >
                    <IconX size={11} />
                  </button>
                )}
              </div>
              <div className="designer-failure-sql">
                <span>失败语句</span>
                <pre data-testid="designer-failure-sql">{failure.sql}</pre>
              </div>
              <div className="designer-failure-msg">
                <span>{failure.message}</span>
              </div>
              <div className="designer-failure-note" data-testid="designer-failure-note">
                {reopenReason ?? (isEdit
                  ? `已重读，不可回滚，可重试 ${remainingAlterCount(failure)} 条`
                  : '请修正后重试')}
              </div>
            </div>
          ) : null}

          {/* 分区 tab */}
          <div className="ce-tabs">
            {TAB_LABELS.map(([key, label]) => (
              <button key={key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}>
                {label}
                {key === 'columns' ? ` (${design.columns.length})` : ''}
              </button>
            ))}
          </div>

          {/* ---- 字段分区 ---- */}
          {tab === 'columns' ? (
            <div className="designer-columns" data-testid="designer-columns">
              <table>
                <thead>
                  <tr>
                    <th className="w-order" />
                    <th>字段名</th>
                    <th>类型</th>
                    <th className="w-len">长度</th>
                    <th className="w-len">小数位</th>
                    <th className="w-chk">无符号</th>
                    <th className="w-chk">可空</th>
                    <th>默认值</th>
                    <th className="w-chk">自增</th>
                    <th className="w-chk">主键</th>
                    <th>注释</th>
                    <th className="w-order" />
                  </tr>
                </thead>
                <tbody>
                  {design.columns.map((c, i) => (
                    <tr key={c.key} className="designer-col-row">
                      <td className="w-order">
                        <button title="上移" disabled={saving || i === 0} onClick={() => moveColumn(i, -1)}>↑</button>
                        <button title="下移" disabled={saving || i === design.columns.length - 1} onClick={() => moveColumn(i, 1)}>↓</button>
                      </td>
                      <td>
                        <input
                          value={c.name}
                          disabled={saving}
                          placeholder="字段名"
                          onChange={(e) => columnRows.update(c.key, { name: e.target.value })}
                          data-testid={`col-name-${i}`}
                        />
                      </td>
                      <td>
                        <select value={c.type} disabled={saving} onChange={(e) => changeColumnType(c, e.target.value)}>
                          {/^(integer|numeric|real)$/.test(c.type) && option(c.type)}
                          {TYPE_CHOICES.map(([group, ...types]) => (
                            <optgroup key={group} label={group}>
                              {types.map(option)}
                            </optgroup>
                          ))}
                        </select>
                      </td>
                      <td className="w-len">
                        <input
                          value={c.length}
                          disabled={saving || !typeSupportsLength(c.type)}
                          placeholder="长度"
                          onChange={(e) => columnRows.update(c.key, { length: e.target.value })}
                        />
                      </td>
                      <td className="w-len">
                        <input
                          value={c.scale}
                          disabled={saving || !typeSupportsScale(c.type)}
                          placeholder="小数"
                          onChange={(e) => columnRows.update(c.key, { scale: e.target.value })}
                        />
                      </td>
                      <td className="w-chk">
                        <input
                          type="checkbox"
                          checked={c.unsigned}
                          disabled={saving || !!c.memberType}
                          onChange={(e) => columnRows.update(c.key, { unsigned: e.target.checked })}
                        />
                      </td>
                      <td className="w-chk">
                        <input
                          type="checkbox"
                          checked={c.nullable}
                          disabled={saving}
                          onChange={(e) => columnRows.update(c.key, { nullable: e.target.checked })}
                        />
                      </td>
                      <td>
                        <input
                          value={c.defaultValue ?? ''}
                          disabled={saving}
                          placeholder="（无）"
                          onChange={(e) => columnRows.update(c.key, { defaultValue: e.target.value === '' ? null : e.target.value })}
                        />
                      </td>
                      <td className="w-chk">
                        <input
                          type="checkbox"
                          checked={c.autoIncrement}
                          disabled={saving}
                          onChange={(e) => columnRows.update(c.key, { autoIncrement: e.target.checked })}
                        />
                      </td>
                      <td className="w-chk">
                        <input
                          type="checkbox"
                          checked={c.isPrimaryKey}
                          disabled={saving}
                          onChange={(e) => columnRows.update(c.key, { isPrimaryKey: e.target.checked, nullable: e.target.checked ? false : c.nullable })}
                        />
                      </td>
                      <td>
                        <input
                          value={c.comment}
                          disabled={saving}
                          placeholder="注释"
                          onChange={(e) => columnRows.update(c.key, { comment: e.target.value })}
                        />
                      </td>
                      <td className="w-order">
                        <button title="删除字段" disabled={saving} onClick={() => columnRows.remove(c.key)}><IconX /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button className="designer-add" onClick={columnRows.add} disabled={saving} data-testid="designer-add-column">
                ＋ 添加字段
              </button>
            </div>
          ) : null}

          {/* ---- 索引分区 ---- */}
          {tab === 'indexes' ? (
            <div className="designer-indexes" data-testid="designer-indexes">
              {design.indexes.map((idx) => (
                <div key={idx.key} className="designer-index-card">
                  <div className="designer-index-head">
                    <input
                      value={idx.name}
                      placeholder="索引名（留空自动）"
                      disabled={saving}
                      onChange={(e) => indexRows.update(idx.key, { name: e.target.value })}
                    />
                    <select
                      value={idx.kind}
                      disabled={saving}
                      onChange={(e) => indexRows.update(idx.key, { kind: e.target.value as IndexKind })}
                    >
                      <option value="normal">普通</option>
                      <option value="unique">唯一</option>
                      <option value="fulltext">全文</option>
                      <option value="spatial">空间</option>
                    </select>
                    <input
                      value={idx.comment}
                      placeholder="注释"
                      disabled={saving}
                      onChange={(e) => indexRows.update(idx.key, { comment: e.target.value })}
                    />
                    <span className="spacer" />
                    <button disabled={saving} onClick={() => indexRows.remove(idx.key)}>删除</button>
                  </div>
                  <div className="designer-index-cols">
                    {idx.columns.map((ic, ci) => (
                      <div key={ci} className="designer-index-col">
                        <select
                          value={ic.column}
                          disabled={saving}
                          onChange={e => indexRows.update(idx.key, { columns: idx.columns.with(ci, { ...ic, column: e.target.value }) })}
                        >
                          <option value="">（选字段）</option>
                          {colNames.map(option)}
                        </select>
                        <input
                          value={ic.prefixLength}
                          placeholder="前缀"
                          disabled={saving}
                          style={{ width: 64 }}
                          onChange={e => indexRows.update(idx.key, { columns: idx.columns.with(ci, { ...ic, prefixLength: e.target.value }) })}
                        />
                        <button
                          disabled={saving}
                          onClick={() => indexRows.update(idx.key, { columns: idx.columns.filter((_, j) => j !== ci) })}
                        >
                          <IconX />
                        </button>
                      </div>
                    ))}
                    <button
                      disabled={saving}
                      onClick={() =>
                        indexRows.update(idx.key, { columns: [...idx.columns, { column: '', prefixLength: '' }] })
                      }
                    >
                      ＋ 加字段
                    </button>
                  </div>
                </div>
              ))}
              <button className="designer-add" onClick={indexRows.add} disabled={saving} data-testid="designer-add-index">
                ＋ 添加索引
              </button>
              <p className="designer-hint">删除索引请用 SQL 编辑器</p>
            </div>
          ) : null}

          {/* ---- 外键分区 ---- */}
          {tab === 'foreignKeys' ? (
            <div className="designer-fks" data-testid="designer-fks">
              {design.foreignKeys.map((fk) => {
                const refDbMeta = databases.find((d) => d.name === (fk.refDatabase || database));
                const refTableMeta = refDbMeta?.tables.find((t) => t.name === fk.refTable);
                return (
                  <div key={fk.key} className="designer-fk-card">
                    <div className="designer-fk-head">
                      <input
                        value={fk.name}
                        placeholder="外键名（留空自动）"
                        disabled={saving}
                        onChange={(e) => fkRows.update(fk.key, { name: e.target.value })}
                      />
                      <span className="spacer" />
                      <button disabled={saving} onClick={() => fkRows.remove(fk.key)}>删除</button>
                    </div>
                    <div className="designer-fk-row">
                      <label>本表字段</label>
                      {fk.columns.map((c, ci) => (
                        <select
                          key={ci}
                          value={c}
                          disabled={saving}
                          onChange={e => fkRows.update(fk.key, { columns: fk.columns.with(ci, e.target.value) })}
                        >
                          <option value="">（选字段）</option>
                          {colNames.map(option)}
                        </select>
                      ))}
                      <button
                        disabled={saving}
                        onClick={() => fkRows.update(fk.key, { columns: [...fk.columns, ''] })}
                      >
                        ＋
                      </button>
                    </div>
                    <div className="designer-fk-row">
                      <label>引用库.表</label>
                      <select
                        value={fk.refDatabase || database}
                        disabled={saving}
                        onChange={(e) => fkRows.update(fk.key, { refDatabase: e.target.value, refTable: '', refColumns: [] })}
                      >
                        {databases.length ? databases.map(namedOption) : option(database)}
                      </select>
                      <select
                        value={fk.refTable}
                        disabled={saving}
                        onChange={(e) => fkRows.update(fk.key, { refTable: e.target.value, refColumns: [] })}
                      >
                        <option value="">（选表）</option>
                        {refDbMeta?.tables.map(namedOption)}
                      </select>
                    </div>
                    <div className="designer-fk-row">
                      <label>引用字段</label>
                      {fk.refColumns.map((c, ci) => (
                        <select
                          key={ci}
                          value={c}
                          disabled={saving}
                          onChange={e => fkRows.update(fk.key, { refColumns: fk.refColumns.with(ci, e.target.value) })}
                        >
                          <option value="">（选字段）</option>
                          {refTableMeta?.columns.map(namedOption)}
                        </select>
                      ))}
                      <button
                        disabled={saving}
                        onClick={() => fkRows.update(fk.key, { refColumns: [...fk.refColumns, ''] })}
                      >
                        ＋
                      </button>
                    </div>
                    <div className="designer-fk-row">
                      <label>ON DELETE / ON UPDATE</label>
                      <select
                        value={fk.onDelete}
                        disabled={saving}
                        onChange={(e) => fkRows.update(fk.key, { onDelete: e.target.value as FkAction })}
                      >
                        {FK_ACTIONS.map(option)}
                      </select>
                      <select
                        value={fk.onUpdate}
                        disabled={saving}
                        onChange={(e) => fkRows.update(fk.key, { onUpdate: e.target.value as FkAction })}
                      >
                        {FK_ACTIONS.map(option)}
                      </select>
                    </div>
                  </div>
                );
              })}
              <button className="designer-add" onClick={fkRows.add} disabled={saving} data-testid="designer-add-fk">
                ＋ 添加外键
              </button>
            </div>
          ) : null}

          {/* ---- DDL 预览（常驻底栏） ---- */}
          <div className="designer-ddl" data-testid="designer-ddl">
            <div className="designer-ddl-head">
              <span>DDL 预览</span>
              {isEdit ? (
                <span className="designer-ddl-switch">
                  <button className={ddlView === 'diff' ? 'active' : ''} onClick={() => setDdlView('diff')}>
                    差异视图{statements.length ? `（${statements.length}）` : ''}
                  </button>
                  <button className={ddlView === 'full' ? 'active' : ''} onClick={() => setDdlView('full')}>
                    完整 DDL
                  </button>
                </span>
              ) : null}
            </div>
            {isEdit && alter.summary.length && ddlView === 'diff' ? (
              <ul className="designer-ddl-summary">
                {alter.summary.map((s, i) => (
                  <li key={i}>{s}</li>
                ))}
              </ul>
            ) : null}
            <pre>{ddlPreview}</pre>
          </div>
        </div>

        <footer>
          <button onClick={close} disabled={saving} title={phase} data-testid="designer-cancel">取消</button>
          <button
            className="primary"
            onClick={save}
            disabled={!!saveBlocked}
            title={saveBlocked}
            data-testid="designer-save"
          >
            {phase ?? (isEdit ? `保存（${statements.length} 条变更）` : '创建表')}
          </button>
        </footer>
      </div>
    </div>
  );
}
