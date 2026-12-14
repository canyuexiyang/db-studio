import { useCallback, useEffect, useMemo, useState } from 'react';
import { ColumnarReader, type ColumnarPayload } from '@dbstudio/core-ipc-codec';
import {
  explainCell, buildExplainTree, explainJsonToRows, EXPLAIN_COLUMNS, formatCount, type ExplainNode,
} from '@dbstudio/core-sql-editor';

// ---------- B4 EXPLAIN 视图模式（per panel 记忆） ----------

type ExplainViewMode = 'table' | 'tree';

function readExplainMode(injectorKey?: string): ExplainViewMode {
  try {
    return localStorage.getItem(`dbstudio.explainView.v1:${injectorKey ?? 'default'}`) === 'tree'
      ? 'tree'
      : 'table';
  } catch {
    return 'table';
  }
}

function writeExplainMode(injectorKey: string | undefined, mode: ExplainViewMode): void {
  try {
    localStorage.setItem(`dbstudio.explainView.v1:${injectorKey ?? 'default'}`, mode);
  } catch {
    // 记不住就用默认表格视图，不致命
  }
}

/**
 * EXPLAIN 专用视图（§6.4.3：type=ALL 标红，Extra 告警标黄；B4：表格/树双模式）。
 *
 * 数据源只有一份：`EXPLAIN FORMAT=JSON` 的结果（runExplain 统一直发）。
 *  - 树模式：buildExplainTree 解析 JSON plan 成通用树
 *  - 表格模式：explainJsonToRows 把 JSON 还原回传统 11 列，沿用原有上色
 *  - 拿不到/解析不了 JSON（demo 后端、异常输出）→ 降级为原始表格，
 *    若确有 JSON 文本但解析失败则 toast 提示
 */
export function ExplainView({
  payload,
  injectorKey,
  onToast,
}: {
  payload: ColumnarPayload;
  injectorKey?: string;
  onToast?: (msg: string) => void;
}) {
  // 视图选择按面板记忆（localStorage 以注入键区分面板）
  const [mode, setMode] = useState<ExplainViewMode>(() => readExplainMode(injectorKey));
  const changeMode = useCallback(
    (m: ExplainViewMode) => {
      setMode(m);
      writeExplainMode(injectorKey, m);
    },
    [injectorKey],
  );

  const parsed = useMemo<{
    /** 解析出的树；拿不到 JSON 或解析失败为 null */
    tree: ExplainNode[] | null;
    /** 表格行：JSON 还原的 11 列，或降级的原始行 */
    rows: Record<string, unknown>[];
    cols: string[];
    degraded: boolean;
    /** 非 null 表示「确有 JSON 文本但解析失败」，要 toast */
    parseError: string | null;
  }>(() => {
    const raw = materializeSmall(payload);
    const base = { tree: null, rows: raw, cols: payload.columns.map((c) => c.name), degraded: true, parseError: null };
    // FORMAT=JSON 的结果是单行单列，列值是 JSON 文本。按「第一个长得像 JSON
    // 对象的字符串」找，不写死列名 —— 驱动对该列的命名不完全一致
    let planText: string | null = null;
    if (raw.length === 1) {
      for (const v of Object.values(raw[0])) {
        if (typeof v === 'string' && v.trimStart().startsWith('{')) {
          planText = v;
          break;
        }
      }
    }
    if (planText === null) return base;
    try {
      const tree = buildExplainTree(planText);
      return {
        tree,
        rows: explainJsonToRows(planText),
        cols: [...EXPLAIN_COLUMNS],
        degraded: false,
        parseError: null,
      };
    } catch (e) {
      return { ...base, parseError: `执行计划 JSON 解析失败，已回退表格：${e instanceof Error ? e.message : String(e)}` };
    }
  }, [payload]);

  // 解析失败 toast（同一次 payload 只报一次）
  useEffect(() => {
    if (parsed.parseError) onToast?.(parsed.parseError);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed.parseError]);

  const showTree = mode === 'tree' && parsed.tree !== null;
  const treeStats = useMemo(() => (parsed.tree ? explainStats(parsed.tree) : null), [parsed.tree]);

  return (
    <div className="explain-view">
      <div className="sql-explain-header">
        <button
          className={`sql-mini-btn${mode === 'table' ? ' active' : ''}`}
          onClick={() => changeMode('table')}
          data-testid="sql-explain-table-mode"
        >
          表格
        </button>
        <button
          className={`sql-mini-btn${showTree ? ' active' : ''}`}
          onClick={() => changeMode('tree')}
          disabled={!parsed.tree}
          title={parsed.tree ? '树形执行计划' : '当前结果没有可解析的 JSON 计划'}
          data-testid="sql-explain-tree-mode"
        >
          树
        </button>
        {showTree ? <span className="sql-explain-hint">缩进 = 执行嵌套层级</span> : null}
      </div>
      {showTree && parsed.tree && treeStats ? (
        <>
          <div className="sql-explain-summary" data-testid="sql-explain-summary">
            <span className="sql-explain-est">估算计划（不执行查询）</span>
            <span>{treeStats.nodes} 个节点</span>
            {treeStats.maxCost > 0 ? <span>最高 cost {treeStats.maxCost.toFixed(2)}</span> : null}
            {treeStats.fullScans > 0 ? <span className="sql-warn-text">{treeStats.fullScans} 处全表扫描</span> : null}
            {treeStats.warnings > 0 ? <span className="sql-warn-text">{treeStats.warnings} 处排序/临时表</span> : null}
          </div>
          <div className="sql-explain-tree">
            {parsed.tree.map((n, i) => (
              <ExplainTreeNode key={i} node={n} stats={treeStats} />
            ))}
          </div>
        </>
      ) : (
        <ExplainTable rows={parsed.rows} cols={parsed.cols} />
      )}
    </div>
  );
}

/** EXPLAIN 传统表格（降级时渲染原始列，正常时渲染还原的 11 列） */
function ExplainTable({ rows, cols }: { rows: Record<string, unknown>[]; cols: string[] }) {
  return (
    <>
      <table>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c}>{c}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {cols.map((c) => {
                const v = r[c];
                const cell = explainCell(c, v);
                return (
                  <td key={c} className={cell.level === 'ok' ? '' : cell.level} title={cell.reasons.join(' / ')}>
                    {v === null || v === undefined ? 'NULL' : String(v)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="explain-legend">列顺序：{EXPLAIN_COLUMNS.join(' / ')}</div>
    </>
  );
}

/** 树节点渲染：缩进表嵌套，accessType 上色（ALL 红 / index 黄 / 其余蓝） */
const ACCESS_BADGE_CLASS: Record<string, string> = {
  ALL: 'sql-access-all',
  INDEX: 'sql-access-index',
};

function flattenExplain(nodes: readonly ExplainNode[]): ExplainNode[] {
  const out: ExplainNode[] = [];
  const walk = (list: readonly ExplainNode[]) => {
    for (const n of list) {
      out.push(n);
      walk(n.children);
    }
  };
  walk(nodes);
  return out;
}

interface ExplainStats {
  maxCost: number;
  maxRows: number;
  nodes: number;
  fullScans: number;
  warnings: number;
}

function explainStats(nodes: readonly ExplainNode[]): ExplainStats {
  const flat = flattenExplain(nodes);
  let maxCost = 0;
  let maxRows = 0;
  let fullScans = 0;
  let warnings = 0;
  for (const n of flat) {
    if (n.costValue !== undefined) maxCost = Math.max(maxCost, n.costValue);
    if (n.estimatedRows !== undefined) maxRows = Math.max(maxRows, n.estimatedRows);
    if (n.accessType?.toUpperCase() === 'ALL') fullScans += 1;
    if (n.detail.some((d) => d.startsWith('Using filesort') || d.startsWith('Using temporary'))) warnings += 1;
  }
  return { maxCost, maxRows, nodes: flat.length, fullScans, warnings };
}

function ExplainTreeNode({ node, stats }: { node: ExplainNode; stats: ExplainStats }) {
  const badge = node.accessType?.toUpperCase() ?? null;
  const badgeClass = badge ? (ACCESS_BADGE_CLASS[badge] ?? 'sql-access-other') : null;
  // 估算版没有 self time：条形用「cost 占最高节点」的相对值；没有 cost 时退回估算行数。
  const share =
    stats.maxCost > 0 && node.costValue !== undefined
      ? node.costValue / stats.maxCost
      : stats.maxRows > 0 && node.estimatedRows !== undefined
        ? node.estimatedRows / stats.maxRows
        : null;
  const pct = share === null ? null : Math.max(2, Math.min(100, share * 100));
  return (
    <div className="sql-explain-node">
      <div className="sql-node-row">
        {pct !== null ? (
          <span className="sql-node-track" title="相对估算成本/行数（最高节点 = 满格）" aria-hidden="true">
            <i style={{ width: `${pct}%` }} className={badge === 'ALL' ? 'is-warn' : undefined} />
          </span>
        ) : null}
        {badge && badgeClass ? <span className={`sql-access-badge ${badgeClass}`}>{badge}</span> : null}
        <span className="sql-node-title">{node.title}</span>
        {node.cost ? <span className="sql-node-cost">cost {node.cost}</span> : null}
        <span className="sql-node-metrics">
          {node.estimatedRows !== undefined ? <span>估行 {formatCount(node.estimatedRows)}</span> : null}
          {node.filteredPct !== undefined ? (
            <span className={node.filteredPct < 10 ? 'sql-warn-text' : undefined}>过滤 {node.filteredPct}%</span>
          ) : null}
        </span>
        {node.detail.length > 0 ? (
          <div className="sql-node-detail">
            {node.detail.map((d, i) => (
              <span key={i}>
                {i > 0 ? ' · ' : null}
                {/* filesort/temporary/join buffer 是要动手优化的信号，黄显 */}
                <span
                  className={
                    d.startsWith('Using filesort') || d.startsWith('Using temporary') || d.startsWith('Using join buffer')
                      ? 'sql-warn-text'
                      : undefined
                  }
                >
                  {d}
                </span>
              </span>
            ))}
          </div>
        ) : null}
      </div>
      {node.children.length > 0 ? (
        <div className="sql-node-kids">
          {node.children.map((c, i) => (
            <ExplainTreeNode key={i} node={c} stats={stats} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * EXPLAIN 结果全量物化。
 *
 * 只有这里敢全量解 —— EXPLAIN 最多几行，不是网格那条 5 万行的热路径。
 * 顺带加个上限：万一用户拿 EXPLAIN 跑了张巨大的派生表，也不该把 UI 撑爆。
 */
function materializeSmall(payload: ColumnarPayload, cap = 200): Record<string, unknown>[] {
  const reader = new ColumnarReader(payload);
  const n = Math.min(reader.rowCount, cap);
  const out: Record<string, unknown>[] = [];
  for (let r = 0; r < n; r++) {
    const row: Record<string, unknown> = {};
    for (let c = 0; c < reader.columnCount; c++) {
      row[reader.columnName(c)] = reader.decodeCell(r, c);
    }
    out.push(row);
  }
  return out;
}
