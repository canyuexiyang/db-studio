/**
 * 网格剪贴板（PRD §6.3.6「网格与 Excel 互通」D2）
 *
 * 两件事：
 *  1. **复制**：选中区域 → TSV / CSV / JSON / INSERT / UPDATE 文本
 *  2. **粘贴**：剪贴板文本（Excel 的 TSV、Numbers/Excel 的 HTML table）→ 列对齐 + 类型校验 + 脏单元格计划
 *
 * 三条硬要求（都在这里落地，UI 只需执行结果）：
 *  - 列数超出剩余列 → **丢弃并提示**，绝不自动新增列
 *  - 超出行尾 → 追加新行，受 `maxRows` 上限保护（默认 1000）
 *  - 逐格类型校验：不合法的格子标红并给出原因，**不进入脏单元格**
 *
 * 值的处理分两条路，别混：
 *  - **粘贴进网格**：文本 → 脏单元格 → core-mutation 的 `?` 占位绑定（防注入）；
 *  - **复制为 SQL（INSERT/UPDATE）**：是**文本导出**，产物不回灌执行，必须带真实值
 *    才有用（DataGrip / TablePlus 口径）。标识符仍走 `quoteIdentifier`（红线 5），
 *    值字面量由 `sqlLiteral` 统一转义；BIGINT 原文（字符串形态）带引号导出，
 *    MySQL 端隐式转换回精确整数，不经过 Float64 —— 保真红线（红线 6）不破。
 */

import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';
import { mysqlTextLiteral, pgTextLiteral } from '@dbstudio/core-export';
import { IdentifierError, quoteIdentifier, quotePgIdentifier, quoteQualified } from '@dbstudio/core-sql-ident';
import { mayStartHtmlTable, readHtmlTable } from './htmlTable.js';

// ---------- 值 → 文本（复制侧） ----------

export type CellValue = null | undefined | string | number | boolean | Date | Uint8Array;

/** 单元格展示文本：NULL 与空串必须可区分（PRD §6.3.4） */
export function cellToDisplay(v: CellValue): string {
  if (v === null || v === undefined) return 'NULL';
  if (v instanceof Date) return v.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'number') return String(v);
  if (typeof Uint8Array !== 'undefined' && v instanceof Uint8Array) return `(二进制 ${v.byteLength} B)`;
  return String(v);
}

/**
 * 值 → SQL 字面量（复制为 INSERT/UPDATE 用）。
 *
 * 规则：
 *  - NULL → `NULL`（与空串严格区分）
 *  - number → 原样（NaN/±Infinity 不是合法字面量，导出 NULL 并如实退化）
 *  - boolean → 1/0（MySQL 无独立布尔字面量）
 *  - string → 普通文本双写单引号，反斜杠或控制字符按 UTF-8 编码。**不判断内容是否像数字**：
 *    BIGINT 原文以字符串形态到达（保精度），带引号导出后在 MySQL 端隐式转回精确值；
 *    反过来把「看起来像数字」的字符串不加引号才危险（注入面 + 非数字直接语法错）。
 *  - Date → 'YYYY-MM-DD HH:MM:SS.mmm'（与 cellToDisplay 同为 toISOString 口径）
 *  - Uint8Array → `X'hex'`（空二进制用 `_binary''` —— X'' 在 MySQL 是语法错误）
 */
export function sqlLiteral(v: CellValue): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (v instanceof Date) {
    const iso = v.toISOString();
    return `'${iso.slice(0, 10)} ${iso.slice(11, 23)}'`;
  }
  if (typeof Uint8Array !== 'undefined' && v instanceof Uint8Array) {
    if (v.byteLength === 0) return `_binary''`;
    let hex = '';
    for (const b of v) hex += b.toString(16).padStart(2, '0');
    return `X'${hex}'`;
  }
  return mysqlTextLiteral(String(v));
}

export function conditionLiteral(dataType: string, value: CellValue): string {
  // 用经过校验的数值字面量保留 BIGINT / DECIMAL 精度，文本列沿用原类型和转义。
  const exactNumeric = /^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric)\b/i.test(dataType);
  return exactNumeric && typeof value === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(value) ? value : sqlLiteral(value);
}

export interface PgConditionColumn {
  oid?: number;
  dataType?: string;
}

/** 仅用于复制条件文本。JS null 表示无法无损比较，SQL 空值为字符串 NULL。 */
export function pgConditionLiteral(value: CellValue, column: PgConditionColumn = {}): string | null {
  if (value === null) return 'NULL';
  const { oid, dataType = '' } = column;
  // json、xml 及其数组缺少等值运算符。jsonb 可比较，不能把它和 json 一起拦截。
  if (oid === undefined ? /^(?:json|xml)(?:\[\])*$/i.test(dataType) : [114, 142, 143, 199].includes(oid)) return null;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)) ? String(value) : null;
  }
  if (value instanceof Uint8Array) {
    let hex = '';
    for (const byte of value) hex += byte.toString(16).padStart(2, '0');
    return "pg_catalog.decode('" + hex + "', 'hex')";
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime()) || value.getUTCFullYear() < 1 || value.getUTCFullYear() > 9999) return null;
    return "'" + value.toISOString() + "'";
  }
  if (typeof value !== 'string' || /[\0\uD800-\uDFFF]/u.test(value)) return null;
  // 驱动以原文返回 bigint、numeric 与时间。只对确认类型且格式合法的数字省去引号。
  const numeric = oid === undefined
    ? /^(?:smallint|integer|bigint|int[248]|numeric|decimal)(?:\([\d, ]+\))?$/i.test(dataType)
    : [20, 21, 23, 1700].includes(oid);
  if (numeric && /^[+-]?\d+(?:\.\d+)?$/.test(value)) return value;
  return pgTextLiteral(value);
}

export type CopyFormat = 'tsv' | 'csv' | 'json' | 'markdown' | 'insert' | 'update';

/**
 * T23：单列 IN 清单的上限。
 *
 * MySQL 本身对 IN 列表长度没有硬上限，但语句体积与解析成本是实打实的：
 * 超过这个量级，用户真正该做的是把它写成一个临时表 / 子查询，而不是粘一条巨型 IN。
 * 所以到顶就**截断并如实报告**，不悄悄少给几个值（少给 = 查询结果静默变窄，最危险的那种错）。
 */
export const IN_LIST_LIMIT = 1_000;

export interface InListInput {
  /** 列名（已转义前的原始名；空串 = 无法确定单列 → 直接判不可用） */
  column: string;
  /** 该列的原始值，按行序。网格提供迭代器，只解码当前列。 */
  values: Iterable<CellValue>;
  /** 上限，默认 IN_LIST_LIMIT */
  limit?: number;
  /** PostgreSQL 提供协议 OID 或表结构类型，缺省沿用 MySQL。 */
  postgres?: PgConditionColumn;
  /** MySQL 是否引用列名，默认 true。PostgreSQL 始终引用原名。 */
  quoteColumn?: boolean;
}

export interface InListResult {
  /** 是否产出了可直接粘进 SQL 的条件 */
  ok: boolean;
  /** 完整条件，如 `` `id` IN (1, 2) `` / `` (`id` IN (1) OR `id` IS NULL) `` */
  condition: string;
  /** 实际进入 IN 列表的值个数（去重后、截断后） */
  used: number;
  /** 去重丢掉的值个数 */
  deduped: number;
  /** NULL 的个数（它们**不在** IN 列表里，见下方规则） */
  nullCount: number;
  /** 是否因上限被截断 */
  truncated: boolean;
  /** ok=false 时的中文原因 */
  reason?: string;
}

/**
 * 由**单列**的值生成可直接使用的 IN 条件（T23 / 报告 §5 D20、§10 I12）。
 *
 * 规则是显式的，因为它们全都会静默改变查询结果：
 *  - **NULL 绝不进 IN 列表**：SQL 里 `x IN (NULL)` 的结果是 UNKNOWN，永远匹配不上，
 *    写了等于没写，而且用户会以为「NULL 也被选中了」。所以 NULL 单独计数，
 *    有 NULL 时把条件改成 `(col IN (…) OR col IS NULL)` —— 这才是「我选中的值全都要」。
 *  - **全部是 NULL** → `col IS NULL`（不产出 `IN ()` 这种语法错误）。
 *  - **去重**：IN 里重复值只影响可读性，但用户复制 100 行 ID 时重复很常见；
 *    去重按 SameValueZero（BIGINT 以字符串形态到达，按字符串比较，不会退化成数字）。
 *  - **上限**：到顶截断，`truncated=true` + 文案提示，绝不静默少给。
 *  - **延迟转义**：菜单只统计，点击复制时再生成文本，避免普通右键展开大段二进制。
 */
export function planInList(input: InListInput) {
  const { column, postgres, limit = IN_LIST_LIMIT } = input;
  const fail = (reason: string) => ({
    ok: false as const, condition: '', used: 0, deduped: 0, nullCount: 0, truncated: false, reason,
  });

  if (!column || (!postgres && !column.trim())) return fail('只支持单列：请在某一个数据列上右键（行号列上没有「哪一列」可言）');
  if (!Number.isSafeInteger(limit) || limit <= 0) return fail('上限设置无效');

  let colRef: string;
  try {
    colRef = postgres ? quotePgIdentifier(column) : input.quoteColumn === false ? column : quoteIdentifier(column);
  } catch (error) {
    if (error instanceof IdentifierError) return fail('列名无法无损引用');
    throw error;
  }
  const seen = new Set<CellValue>();
  let nullCount = 0;
  let deduped = 0;
  let truncated = false;
  for (const value of input.values) {
    if (value === undefined && postgres) return fail('缺少可复制的值');
    if (value == null) {
      nullCount = 1;
    } else if (seen.has(value)) {
      deduped++;
    } else if (seen.size === limit) {
      // 上限只限制非 NULL 列表，仍须检查剩余行是否有 NULL。
      truncated = true;
    } else {
      seen.add(value);
    }
    // 已确定截断且已包含 NULL，余下行不再影响清单。数组调用仍保留完整的去重统计。
    if (truncated && nullCount && !Array.isArray(input.values)) break;
  }
  if (!seen.size && !nullCount) return fail('没有可用来生成 IN 清单的值');

  const stats = { ok: true as const, used: seen.size, deduped, nullCount, truncated };
  return {
    ...stats,
    build(): InListResult {
      if (!seen.size) return { ...stats, condition: colRef + ' IS NULL' };
      const literals: string[] = [];
      for (const value of seen) {
        const literal = postgres ? pgConditionLiteral(value, postgres) : sqlLiteral(value);
        if (literal === null) return fail('选中值无法完整比较，未复制 IN 清单');
        literals.push(literal);
      }
      const inPart = colRef + ' IN (' + literals.join(', ') + ')';
      const condition = nullCount ? '(' + inPart + ' OR ' + colRef + ' IS NULL)' : inPart;
      return { ...stats, condition };
    },
  };
}

export function buildInList(input: InListInput): InListResult {
  const plan = planInList(input);
  return plan.ok ? plan.build() : plan;
}

export const COPY_FORMATS: readonly CopyFormat[] = ['tsv', 'csv', 'json', 'markdown', 'insert', 'update'];

export const COPY_FORMAT_LABELS: Record<CopyFormat, string> = {
  tsv: 'TSV（可直接粘进 Excel）',
  csv: 'CSV',
  json: 'JSON 数组',
  markdown: 'Markdown 表格',
  insert: 'INSERT 语句',
  update: 'UPDATE 语句',
};

/** NULL 不区分大小写，\N 只认大写 N，避免将文字 \n 识别为空值。 */
function isNullMarker(text: string): boolean {
  const key = text.trim();
  return key === '\\N' || (key.length === 4 && key.toUpperCase() === 'NULL');
}

function needsLiteralQuotes(value: CellValue): boolean {
  return typeof value === 'string' && (value === '' || isNullMarker(value));
}

/** 右键「复制该值」保留原文，仅保护与空值混淆的字符串。 */
export function copyCellText(value: CellValue): string {
  return needsLiteralQuotes(value) ? `"${value}"` : cellToDisplay(value);
}

/** 单列 TSV 没有制表符可供识别，需保护逗号。单列空串也要与空剪贴板和行尾换行区分。 */
function escapeDelimited(value: CellValue, delimiter: string, singleColumn: boolean, preserveNullLiterals: boolean): string {
  const s = cellToDisplay(value);
  // 字面表格也要显式引用，避免粘贴时把单元格内部的行当成网格记录。
  const quoteComma = (singleColumn || delimiter === ',') && s.includes(',');
  if (/[\t"\r\n]/.test(s) || quoteComma || (singleColumn && !s) || mayStartHtmlTable(s)
      || (preserveNullLiterals && needsLiteralQuotes(value))) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export interface CopyOptions {
  format: CopyFormat;
  /** 列名（顺序与每行数据一致） */
  columns: string[];
  /** 每行数据。行长度不足时按 NULL 补齐 */
  rows: CellValue[][];
  /** INSERT/UPDATE 需要 */
  database?: string;
  table?: string;
  /** UPDATE 的定位列（主键/唯一键）。对应的 rows 单元格必须为原始值。 */
  locateColumns?: string[];
  /** 与 columns 同序，供 UPDATE 定位条件精确输出数值型列。 */
  columnTypes?: readonly string[];
  /**
   * TSV/CSV 是否在首行输出列名表头。**默认 false**（2026-09-29 用户反馈）。
   *
   * 为什么默认关：复制的用途绝大多数是「把这几格的值带走」（粘进聊天窗、
   * 粘进另一张表、喂给脚本），带上列名会让粘贴结果整体错位一行 ——
   * 用户得手工删掉首行，比不给更麻烦。对齐 DataGrip 的 ⌘C 语义
   * （Copy → 值；Copy with Headers → 才是带表头的独立动作）。
   *
   * ⚠️ 只对 tsv/csv 生效。markdown **永远带表头**（少了表头与分隔行就不是
   * 合法 Markdown 表格，粘出去是散的文本）；json/insert/update 的列名是
   * 结构的一部分，无法省略。
   *
   * 与粘贴（⌘V）的往返关系：planPasteFromText 按纯值解析，本来就不认表头行，
   * 所以「复制 → 粘贴回网格」在默认口径下反而**更**正确（旧行为会把列名当成
   * 第一行数据粘进去，是一处真实的往返不一致）。
   */
  includeHeader?: boolean;
  /** 网格回贴时用双引号区分空串、文字 NULL、文字 \N 和 SQL NULL。仅对 TSV/CSV 生效。 */
  preserveNullLiterals?: boolean;
}

/**
 * Markdown 单元格转义：竖线转义 `\|`、换行转 `<br>`。
 *
 * 与 core-export 的 toMarkdownTable（E1）行为一致但【各自独立实现、互不 import】——
 * core-clipboard 不依赖 core-export（避免把导出链路拖进渲染层依赖图）。
 * 改转义规则必须两处同步（见 core-export 注释）。
 */
function markdownEscapeCell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\r\n|\r|\n/g, '<br>');
}

/** 供 UI 直接判断某格式能否构造语句（INSERT/UPDATE 需要表名限定） */
export function formatNeedsTableContext(f: CopyFormat): boolean {
  return f === 'insert' || f === 'update';
}

export function serializeCopy(o: CopyOptions): string {
  const cols = o.columns ?? [];
  const rows = o.rows ?? [];
  const norm = rows.map((r) => {
    const out: CellValue[] = new Array(cols.length);
    for (let i = 0; i < cols.length; i++) out[i] = i < r.length ? r[i] : null;
    return out;
  });

  switch (o.format) {
    case 'tsv':
    case 'csv': {
      const d = o.format === 'tsv' ? '\t' : ',';
      const encode = (v: CellValue) => escapeDelimited(v, d, cols.length === 1, o.preserveNullLiterals === true);
      /**
       * 默认不带表头（见 CopyOptions.includeHeader 的取舍说明）。
       * 首行直接是数据 —— 复制出去粘进 Excel/聊天窗就是纯值。
       */
      const lines: string[] = [];
      if (o.includeHeader === true) lines.push(cols.map(encode).join(d));
      for (const r of norm) lines.push(r.map(encode).join(d));
      return lines.join('\n');
    }
    case 'json': {
      if (new Set(cols).size !== cols.length) return '';
      const objs = norm.map((r) => {
        const obj: Record<string, unknown> = Object.create(null);
        cols.forEach((c, i) => {
          const v = r[i];
          obj[c] = v instanceof Date ? v.toISOString() : (v ?? null);
        });
        return obj;
      });
      return JSON.stringify(objs, null, 2);
    }
    case 'markdown': {
      // 与 core-export 的 toMarkdownTable（E1）同一套规则：表头 + `| --- |` 分隔行 + 值行，
      // 竖线转义 \|、换行转 <br>。差异：二进制显示为长度摘要（toMarkdownTable 的
      // String(Uint8Array) 会产出逗号数字垃圾，这里沿用 cellToDisplay 的摘要语义）。
      const lines = [`| ${cols.map((c) => markdownEscapeCell(c)).join(' | ')} |`];
      lines.push(`| ${cols.map(() => '---').join(' | ')} |`);
      for (const r of norm) {
        const parts = r.map((v) => {
          if (v === null || v === undefined) return '\\N';
          if (v instanceof Date) return markdownEscapeCell(v.toISOString());
          return markdownEscapeCell(cellToDisplay(v));
        });
        lines.push(`| ${parts.join(' | ')} |`);
      }
      return lines.join('\n');
    }
    case 'insert': {
      // INSERT/UPDATE 是带限定名的语句：缺表名时返回空串而不是抛
      // IdentifierError —— 网格复制在拿不到表上下文时静默降级为不可复制
      if (!o.table) return '';
      const qualified = quoteQualified(o.database ? [o.database, o.table] : [o.table]);
      const colList = cols.map(quoteIdentifier).join(', ');
      const stmts = norm.map((r) => `INSERT INTO ${qualified} (${colList}) VALUES (${r.map(sqlLiteral).join(', ')});`);
      return stmts.join('\n');
    }
    case 'update': {
      if (!o.table) return ''; // 同 insert：缺表名不抛错，返回空串
      const qualified = quoteQualified(o.database ? [o.database, o.table] : [o.table]);
      const locate = o.locateColumns ?? [];
      const locateSet = new Set(locate);
      const setCols = cols.filter((c) => !locateSet.has(c));
      if (locate.length === 0 || setCols.length === 0 || locateSet.size !== locate.length ||
          new Set(cols).size !== cols.length || rows.some(row => row.length !== cols.length)) return '';
      // 定位列必须出现在本次复制范围内，否则该行构造不出 WHERE —— 整批拒绝
      //（宁可不产出，也不产出「WHERE 少一半」的半截 UPDATE 误导用户）
      const locateIdx = locate.map((c) => cols.indexOf(c));
      if (locateIdx.some((i) => i < 0)) return '';
      // 可空唯一键的 NULL 可能命中多行。空串、空二进制和 0 仍是可比较的原值。
      if (rows.some(row => locateIdx.some(i => {
        const value = row[i];
        return value == null ||
          (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))) ||
          (value instanceof Date && !Number.isFinite(value.getTime()));
      }))) return '';
      const stmts = norm.map((r) => {
        const set = setCols
          .map((c) => `${quoteIdentifier(c)} = ${sqlLiteral(r[cols.indexOf(c)])}`)
          .join(', ');
        const where = locateIdx
          .map((i, k) => `${quoteIdentifier(locate[k])} = ${conditionLiteral(o.columnTypes?.[i] ?? '', r[i])}`)
          .join(' AND ');
        return `UPDATE ${qualified} SET ${set} WHERE ${where};`;
      });
      return stmts.join('\n');
    }
  }
}

// ---------- 选中区 → 行（⌘C 复制的数据源，A17） ----------

/**
 * ⌘C 单次复制的单元格上限。防失控：超大选区（⌘A 十万行）全量解码会
 * 卡住渲染进程 —— 超出部分截断并在结果里如实标记。
 */
export const COPY_CELL_LIMIT = 20_000;

/**
 * 整列复制的格数上限。
 *
 * 🔴 刻意远大于 `COPY_CELL_LIMIT`：列选择是「整列」语义，用户预期拿到**整列**，
 * 而 SQL 结果集可达 20 万行 —— 2 万格只给 10%，等于静默丢 90% 的数据。
 * 截断仍然如实标记（`truncated`），调用方**必须**把它变成用户可见的回执：
 * 复制是同步写剪贴板，用户看不到截断标记。
 */
export const COPY_COLUMN_CELL_LIMIT = 2_000_000;

/** core-grid-view SelectionModel.ranges 的形状（刻意不用 import，保持本包无交叉依赖） */
export interface SelectionRangeLike {
  r0: number;
  c0: number;
  r1: number;
  c1: number;
}

export interface SelectionRowsInput {
  /** 选区快照（通常直接传 SelectionModel.ranges） */
  ranges: readonly SelectionRangeLike[];
  /** 无选区时退化为复制这一行 */
  focusRow: number;
  /**
   * 行号列勾选的行（升序）。非空时**优先于 ranges/focusRow** ——
   * 用户点了行号就是明确要「复制这几整行」，不该被残留的单元格选区劫持。
   */
  selectedRows?: readonly number[];
  /**
   * 表头手柄 / ⌘⌥↑ 选中的整列（原始下标，升序）。非空时**优先级最高** ——
   * 语义是「这些列 × 全部行」，产出仍是规整矩形（连续列自然合并、非连续列
   * 按列序拼接），TSV 回贴 Excel 依然成立。
   *
   * 🔴 刻意不放进 `ranges`：本函数只取最后一块（Excel「复制最后一块」直觉，
   * 有意设计），非连续多列塞进 ranges 会被静默丢掉。
   */
  selectedColumns?: readonly number[];
  /** 网格边界：钳制快照里的越界值（快照可能早于 resize） */
  rowCount: number;
  colCount: number;
  /**
   * 参与复制的列（原始下标、升序，通常 = 可见列）。隐藏列不该进剪贴板 ——
   * 用户看不见的数据复制出去会误导。
   */
  columnIndexes: readonly number[];
  /** 逐格取值（渲染层传 source.value，用户触发允许逐格解码） */
  valueAt: (row: number, col: number) => unknown;
}

export interface SelectionRowsResult {
  rows: CellValue[][];
  /** 实际复制的列（columnIndexes ∩ 选区列区间，升序），与 rows 每行对齐 */
  columnIndexes: number[];
  cells: number;
  /** 超上限被截断 */
  truncated: boolean;
  /**
   * 本次复制是否走了「整列」语义（调用方据此决定上限与截断回执口径）。
   * 整列复制的默认上限是 `COPY_COLUMN_CELL_LIMIT`（远大于矩形选区的 2 万格）。
   */
  columnMode: boolean;
  /** 整列语义下应有但被截断未复制的行数（columnMode=false 时恒为 0） */
  omittedRows: number;
}

/**
 * 把选中区解码为行列数据，供 serializeCopy 消费。
 *
 * 语义优先级：**列选区 > 行号列勾选 > 矩形选区（取最近一块）> 聚焦行**。
 *
 * - 列选区（`selectedColumns`）：这些列 × 全部行，产出规整矩形。
 * - 矩形选区多重时取**最近一次框选** —— TSV/JSON/Markdown 都是矩形语义，
 *   跨块拼接会产出无法回贴的表格；这与 Excel「复制最后一块」的直觉一致。
 * - 无选区时退化为复制聚焦行的全部参与列。
 *
 * `limit` 默认按矩形选区的 2 万格；调用方传了 `selectedColumns` 时应显式传
 * `COPY_COLUMN_CELL_LIMIT`（见该常量注释）。
 */
export function rowsFromSelection(input: SelectionRowsInput, limit = COPY_CELL_LIMIT): SelectionRowsResult {
  const empty: SelectionRowsResult = {
    rows: [],
    columnIndexes: [],
    cells: 0,
    truncated: false,
    columnMode: false,
    omittedRows: 0,
  };
  if (input.columnIndexes.length === 0) return empty;

  const cap = limit > 0 ? limit : Infinity;
  const allCols = input.columnIndexes;

  // 无选区 → 聚焦行 × 全部参与列
  let row0: number;
  let row1: number;
  let cols: number[];
  let rowSet: number[] | null = null;
  let columnMode = false;

  const pickedCols = (input.selectedColumns ?? []).filter(
    (c) => Number.isInteger(c) && c >= 0 && c < input.colCount && allCols.includes(c),
  );
  if (pickedCols.length > 0) {
    // 列选区优先（见字段注释）：选中列 × 全部行。隐藏列已被 allCols 交集挡掉。
    columnMode = true;
    cols = [...new Set(pickedCols)].sort((a, b) => a - b);
    if (input.rowCount <= 0) return { ...empty, columnMode };
    row0 = 0;
    row1 = input.rowCount - 1;
  } else if (input.selectedRows && input.selectedRows.length > 0) {
    // 行勾选优先（见字段注释）：整行 × 全部参与列
    const seen = new Set<number>();
    const picked: number[] = [];
    for (const r of input.selectedRows) {
      const row = Math.floor(r);
      if (row >= 0 && row < input.rowCount && !seen.has(row)) {
        seen.add(row);
        picked.push(row);
      }
    }
    picked.sort((a, b) => a - b);
    if (picked.length === 0) return empty;
    rowSet = picked;
    cols = allCols.slice();
    row0 = picked[0];
    row1 = picked[picked.length - 1];
  } else if (input.ranges.length > 0) {
    const last = input.ranges[input.ranges.length - 1];
    const c0 = Math.min(last.c0, last.c1);
    const c1 = Math.min(Math.max(last.c0, last.c1), input.colCount - 1);
    cols = allCols.filter((c) => c >= c0 && c <= c1);
    if (cols.length === 0) return empty;
    row0 = Math.max(0, Math.min(last.r0, last.r1));
    row1 = Math.min(Math.max(last.r0, last.r1), input.rowCount - 1);
    if (row0 > row1) return empty;
  } else {
    if (input.rowCount <= 0) return empty; // 空网格没有聚焦行可复制
    cols = allCols.slice();
    row0 = Math.min(Math.max(input.focusRow, 0), Math.max(0, input.rowCount - 1));
    row1 = row0;
  }

  const rows: CellValue[][] = [];
  let cells = 0;
  let truncated = false;
  const emit = (r: number): boolean => {
    const row: CellValue[] = [];
    for (const c of cols) {
      if (cells >= cap) {
        truncated = true;
        return false;
      }
      row.push(input.valueAt(r, c) as CellValue);
      cells++;
    }
    rows.push(row);
    return true;
  };

  if (rowSet) {
    for (const r of rowSet) {
      if (!emit(r)) break;
    }
  } else {
    for (let r = row0; r <= row1; r++) {
      if (!emit(r)) break;
    }
  }
  const totalRows = rowSet ? rowSet.length : row1 - row0 + 1;
  const omittedRows = truncated ? Math.max(0, totalRows - rows.length) : 0;
  return { rows, columnIndexes: cols, cells, truncated, columnMode, omittedRows };
}

// ---------- 文本 → 表格（粘贴侧） ----------

/** 剪贴板可能来自 Excel / Numbers / 网页表格 / 纯文本编辑器 */
export type ClipboardSource = 'tsv' | 'csv' | 'html' | 'unknown';

export interface ParsedTable {
  /** 识别出的源格式 */
  source: ClipboardSource;
  /** 二维文本。每行长度以最宽行为准，不足处补空串 */
  rows: string[][];
  rowCount: number;
  colCount: number;
  /** 按源行记录明确引用的空串和空值标记所在列。其他字段无需额外存储。 */
  quotedLiterals?: ReadonlyMap<number, ReadonlySet<number>>;
  /** 引用字段损坏时拒绝整批粘贴，不返回部分解析结果。 */
  error?: string;
}

/**
 * 解析剪贴板文本。
 *
 * 仅完整的 HTML 表格和行片段按表格解析，文本字段中的 HTML 保留原文。
 */
export function parseClipboard(text: string): ParsedTable {
  const parsed = readClipboard(text);
  for (const row of parsed.rows) {
    while (row.length < parsed.colCount) row.push('');
  }
  return parsed;
}

/** 生成粘贴计划时仅按目标列读取，缺列按需补齐，避免超限检查前把稀疏数据扩成巨大矩形。 */
function readClipboard(text: string): ParsedTable {
  const html = readHtmlTable(text);
  if (html) {
    const colCount = html.reduce((m, r) => Math.max(m, r.length), 0);
    return { source: 'html', rows: html, rowCount: html.length, colCount };
  }

  // 外部表格常带末尾换行。字段内的 CR、LF、CRLF 要逐字保留。
  let end = text?.length ?? 0;
  while (end > 0 && (text[end - 1] === '\n' || text[end - 1] === '\r')) end--;
  if (!end) return { source: 'unknown', rows: [], rowCount: 0, colCount: 0 };

  const body = text.slice(0, end);
  const source = delimitedSource(body);
  const quotedLiterals = new Map<number, Set<number>>();
  const rows = splitRows(body, source === 'tsv' ? '\t' : ',', quotedLiterals);
  if (!rows) {
    return { source, rows: [], rowCount: 0, colCount: 0, error: '剪贴板字段引号未闭合或结束位置有误，请检查后重新粘贴' };
  }
  const colCount = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const parsed: ParsedTable = { source, rows, rowCount: rows.length, colCount };
  if (quotedLiterals.size) parsed.quotedLiterals = quotedLiterals;
  return parsed;
}

/** 从字段首引号向后找闭引号，跳过内部双写的引号。 */
function quotedEnd(body: string, start: number): number {
  let end = body.indexOf('"', start + 1);
  while (end !== -1 && body[end + 1] === '"') end = body.indexOf('"', end + 2);
  return end;
}

/** 引号外只要有制表符就优先按 TSV 解析。行首引号是无逗号单列 CSV 的识别特征。 */
function delimitedSource(body: string): 'tsv' | 'csv' {
  let source: 'tsv' | 'csv' = 'tsv';
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\t') return 'tsv';
    if (body[i] === ',') source = 'csv';
    if (body[i] === '"' && (i === 0 || body[i - 1] === ',' || body[i - 1] === '\r' || body[i - 1] === '\n')) {
      source = 'csv';
      i = quotedEnd(body, i);
      if (i === -1) break;
    }
  }
  return source;
}

function splitRows(body: string, delimiter: string, quotedLiterals: Map<number, Set<number>>): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  while (i <= body.length) {
    const start = i;
    if (body[start] === '"') {
      const end = quotedEnd(body, start);
      if (end === -1) return null;
      const value = body.slice(start + 1, end).replace(/""/g, '"');
      if (needsLiteralQuotes(value)) {
        let columns = quotedLiterals.get(rows.length);
        if (!columns) {
          columns = new Set();
          quotedLiterals.set(rows.length, columns);
        }
        columns.add(row.length);
      }
      row.push(value);
      i = end + 1;
    } else {
      while (i < body.length && body[i] !== delimiter && body[i] !== '\r' && body[i] !== '\n') i++;
      row.push(body.slice(start, i));
    }
    if (body[i] !== delimiter) {
      if (i < body.length && body[i] !== '\r' && body[i] !== '\n') return null;
      rows.push(row);
      row = [];
      if (body[i] === '\r' && body[i + 1] === '\n') i++;
    }
    i++;
  }
  return rows;
}

// ---------- 类型校验 ----------

export interface CellIssue {
  row: number;
  col: number;
  column: string;
  raw: string;
  reason: string;
}

/** 提取基础类型名：varchar(64) → varchar */
export function baseType(dataType: string): string {
  return (dataType ?? '').replace(/\(.*\)$/, '').trim().toLowerCase();
}

export function isNumericType(dataType: string): boolean {
  return /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit)$/.test(baseType(dataType));
}

export function isIntegerType(dataType: string): boolean {
  return /^(tinyint|smallint|mediumint|int|integer|bigint)$/.test(baseType(dataType));
}

export function isTemporalType(dataType: string): boolean {
  return /^(date|datetime|timestamp|time|year)$/.test(baseType(dataType));
}

/** ENUM/SET 的候选值：enum('a','b') → ['a','b'] */
export function enumValues(dataType: string): string[] {
  const m = /^enum\((.*)\)$/i.exec((dataType ?? '').trim());
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => s.trim().replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1'))
    .filter((s) => s.length > 0);
}

/** varchar(64) 的长度上限；无长度声明返回 null */
export function charMaxLength(dataType: string): number | null {
  const m = /\(([^)]+)\)/.exec(dataType ?? '');
  if (!m) return null;
  const n = Number(m[1].split(',')[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?$/;

/**
 * 逐格类型校验。
 *
 * 设计取舍：**这里只判定"能不能写"，不负责把字符串转成强类型值** ——
 * 转录交给 core-mutation 的 normalizeValue，避免两处各转一次产生不一致。
 */
export function validateCellText(raw: string, col: ColumnMeta): string | null {
  const text = raw ?? '';
  if (text === '') {
    return col.nullable ? null : `列 ${col.name} 不允许为 NULL（NOT NULL），但值为空`;
  }
  // 剪贴板用 NULL 和 \N 表达空值。手动编辑入口已经按各自约定解析，不能再转换一次。
  return validateCellValue(isNullMarker(text) ? null : text, col);
}

/** 按编辑器传来的实际值校验。空字符串是文本，只有 null 才是 SQL NULL。 */
export function validateCellValue(text: string | null, col: ColumnMeta): string | null {
  if (text === null) return col.nullable ? null : `列 ${col.name} 不允许为 NULL（NOT NULL）`;
  const type = baseType(col.dataType);
  if (isNumericType(col.dataType)) {
    if (!/^-?\d+(\.\d+)?$/.test(text.trim())) {
      return `列 ${col.name} 是 ${type}，但值 "${text}" 不是合法数值`;
    }
    if (isIntegerType(col.dataType) && /\./.test(text.trim())) {
      return `列 ${col.name} 是整数类型 ${type}，不接受小数 "${text}"`;
    }
    return null;
  }

  if (isTemporalType(col.dataType)) {
    // 允许 NOW()/CURRENT_TIMESTAMP 这类服务端函数
    if (/^(NOW\(\)|CURRENT_TIMESTAMP(?:\(\))?)$/i.test(text.trim())) return null;
    const m = DATETIME_RE.exec(text.trim());
    if (!m) return `列 ${col.name} 是 ${type}，但值 "${text}" 不是合法日期时间`;
    const [, y, mo, d, h, mi, s] = m;
    const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0));
    if (dt.getFullYear() !== Number(y) || dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) {
      return `列 ${col.name} 的日期 "${text}" 不存在（如 2026-02-30）`;
    }
    return null;
  }

  if (type === 'enum') {
    const vals = enumValues(col.dataType);
    if (vals.length > 0 && !vals.includes(text)) {
      return `列 ${col.name} 是 ENUM，可选值：${vals.join(' / ')}`;
    }
    return null;
  }

  if (/^(char|varchar|text|tinytext|mediumtext|longtext)$/.test(type)) {
    const max = charMaxLength(col.dataType);
    // 字符数而非字节数：UI 提示按用户直觉走，服务端才是字节边界
    if (max != null && [...text].length > max) {
      return `列 ${col.name} 超长：${[...text].length} > ${max} 字符`;
    }
  }

  return null;
}

// ---------- 粘贴计划 ----------

/** 单次粘贴的行数上限（PRD §6.3.6） */
export const DEFAULT_MAX_PASTE_ROWS = 1000;

export interface PasteTarget {
  /** 起始单元格：粘贴从这一格开始按列对齐 */
  startRow: number;
  startCol: number;
  /** 已从数据库加载的行数，决定 UPDATE 与 INSERT 的分界。 */
  loadedRows: number;
  /** 网格已有的待新增行数，未提供时按 0 处理。 */
  draftRows?: number;
  /** 列元数据按原始 schema 下标排列。 */
  columns: ColumnMeta[];
  /** 网格可见列的原始下标，按显示顺序排列。缺省时参与全部列。 */
  columnIndexes?: readonly number[];
  /** 表是否可编辑（无主键/唯一键 → false）。只读时整个粘贴被拒 */
  editable: boolean;
}

export interface PasteCell {
  /** 目标行（>= loadedRows 的行是追加的新行） */
  row: number;
  col: number;
  column: string;
  /** 未引用的空值标记为 null，其余为原文字符串（由 mutation 归一化） */
  value: string | null;
  /** 是否为追加的新行 */
  isNewRow: boolean;
  /** 校验不通过的原因；存在则该格不写入 */
  invalid?: string;
}

export interface PastePlan {
  /** 目标单元格（已过滤掉被丢弃的列） */
  cells: PasteCell[];
  /** 被丢弃的列数与提示（粘贴列数超出剩余列） */
  droppedColumns: number;
  dropNotice: string | null;
  /** 本次粘贴实际延伸的行数，不重复计入已有的待新增行。 */
  appendedRows: number;
  /** 校验不通过的格子 */
  issues: CellIssue[];
  /** 是否整体被拒（只读表 / 空剪贴板 / 超过上限） */
  rejected: string | null;
  /** 汇总文案，供粘贴预览浮层直接展示 */
  summary: string;
  /** 实际写入的行数与列数（不含被丢弃的列） */
  rows: number;
  cols: number;
}

/**
 * 计算粘贴计划。
 *
 * 只读（无唯一键）时**整体拒绝** —— 这是 B5 红线，不是"跳过某一格"。
 * 渲染层拿到 plan 后：展示 summary → 标红 issues → 把有效 cells 标为脏单元格，
 * 由 core-mutation 统一走 SQL 预演，粘贴本身不自动提交。
 */
export function buildPastePlan(
  parsed: ParsedTable,
  target: PasteTarget,
  maxRows = DEFAULT_MAX_PASTE_ROWS,
): PastePlan {
  const empty: PastePlan = {
    cells: [],
    droppedColumns: 0,
    dropNotice: null,
    appendedRows: 0,
    issues: [],
    rejected: null,
    summary: '',
    rows: 0,
    cols: 0,
  };

  if (!target.editable) {
    return {
      ...empty,
      rejected: '该表无主键/唯一键，无法安全定位行，网格为只读，不支持粘贴',
      summary: '该表无主键/唯一键，无法安全定位行，网格为只读，不支持粘贴',
    };
  }

  if (parsed.error) {
    return { ...empty, rejected: parsed.error, summary: parsed.error };
  }
  if (parsed.rowCount === 0 || parsed.colCount === 0) {
    return { ...empty, rejected: '剪贴板为空', summary: '剪贴板为空' };
  }

  const colCount = target.columns.length;
  if (colCount === 0) {
    return { ...empty, rejected: '表格没有列', summary: '表格没有列' };
  }
  // 起始列越界要如实报错，不能悄悄夹到最后一列 —— 静默改位置会让用户粘错列
  if (target.startCol < 0 || target.startCol >= colCount) {
    return { ...empty, rejected: '起始列超出表格列范围', summary: '起始列超出表格列范围' };
  }
  const displayColumns = target.columnIndexes;
  const startCol = displayColumns ? displayColumns.indexOf(target.startCol) : target.startCol;
  if (startCol < 0) {
    return { ...empty, rejected: '粘贴起始列不可见', summary: '粘贴起始列不可见' };
  }
  const remaining = (displayColumns?.length ?? colCount) - startCol;

  // 列对齐：超出剩余列数的部分丢弃，绝不自动新增列
  const droppedColumns = Math.max(0, parsed.colCount - remaining);
  const usableCols = Math.min(parsed.colCount, remaining);

  if (parsed.rowCount > maxRows) {
    return {
      ...empty,
      rejected: `单次粘贴上限 ${maxRows} 行，本次 ${parsed.rowCount} 行`,
      summary: `单次粘贴上限 ${maxRows} 行，本次 ${parsed.rowCount} 行`,
    };
  }

  const { loadedRows, draftRows = 0, startRow } = target;
  const totalRows = loadedRows + draftRows;
  if (![loadedRows, draftRows, totalRows, startRow, startRow + parsed.rowCount].every(n => Number.isSafeInteger(n) && n >= 0)) {
    const reason = '起始行或网格行数无效，请重新选择粘贴位置';
    return { ...empty, rejected: reason, summary: reason };
  }
  // 可在末尾紧接着添加，不允许从中间留出没有对应草稿的空行。
  if (startRow > totalRows) {
    const reason = `起始行 ${startRow} 超出网格现有的 ${totalRows} 行，无法定位目标行`;
    return { ...empty, rejected: reason, summary: reason };
  }

  const cells: PasteCell[] = [];
  const issues: CellIssue[] = [];
  const appendedRows = Math.max(0, startRow + parsed.rowCount - totalRows);

  for (let r = 0; r < parsed.rowCount; r++) {
    const targetRow = startRow + r;
    const isNewRow = targetRow >= loadedRows;
    const quoted = parsed.quotedLiterals?.get(r);
    for (let c = 0; c < usableCols; c++) {
      const colIndex = displayColumns ? displayColumns[startCol + c] : startCol + c;
      const meta = target.columns[colIndex];
      if (!meta) continue;

      const raw = parsed.rows[r][c] ?? '';
      const literal = quoted?.has(c);
      const reason = literal ? validateCellValue(raw, meta) : validateCellText(raw, meta);
      if (reason) {
        issues.push({ row: targetRow, col: colIndex, column: meta.name, raw, reason });
        continue;
      }
      const value = !literal && isNullMarker(raw) ? null : raw;
      cells.push({ row: targetRow, col: colIndex, column: meta.name, value, isNewRow });
    }
  }

  const targetCols = usableCols;
  const dropNotice =
    droppedColumns > 0
      ? `粘贴内容有 ${parsed.colCount} 列，超出当前位置起可用的 ${remaining} 列，多余的 ${droppedColumns} 列已丢弃（不会自动新增列）`
      : null;

  const okCount = cells.length;
  const parts = [`将写入 ${parsed.rowCount} 行 × ${targetCols} 列`];
  if (appendedRows > 0) parts.push(`其中 ${appendedRows} 行为新追加`);
  if (issues.length > 0) parts.push(`${issues.length} 处类型不匹配已标出`);
  if (droppedColumns > 0) parts.push(`${droppedColumns} 列被丢弃`);

  return {
    cells,
    droppedColumns,
    dropNotice,
    appendedRows,
    issues,
    rejected: null,
    summary: `${parts.join('，')}（共 ${okCount} 个单元格）`,
    rows: parsed.rowCount,
    cols: targetCols,
  };
}

/** 汇总一行：解析 + 计划，UI 里最常见的调用方式 */
export function planPasteFromText(text: string, target: PasteTarget, maxRows = DEFAULT_MAX_PASTE_ROWS): PastePlan {
  return buildPastePlan(readClipboard(text), target, maxRows);
}

// ---------- 与 core-mutation 的桥接 ----------

/**
 * 把粘贴计划转成 mutation 的输入。
 *
 * 新增行走 INSERT（主键留空由服务端生成）；已有行走 UPDATE。
 * 只传校验通过的单元格 —— issues 里的格子根本不会进入写语句。
 */
export interface PasteMutationInput {
  /** 已有行的改动：按行分组 */
  updates: { rowId: string; edits: { column: string; oldValue: unknown; newValue: unknown; invalid?: { reason: string } }[] }[];
  /** 追加的新行：按行分组（列 → 值） */
  inserts: { tempId: string; values: Record<string, unknown> }[];
}

export function toMutationInput(plan: PastePlan): PasteMutationInput {
  const updates: PasteMutationInput['updates'] = [];
  const inserts: PasteMutationInput['inserts'] = [];
  const newRows = new Map<number, Record<string, unknown>>();

  for (const cell of plan.cells) {
    if (cell.isNewRow) {
      const bucket = newRows.get(cell.row) ?? {};
      bucket[cell.column] = cell.value;
      newRows.set(cell.row, bucket);
    } else {
      const bucket = updates.find((u) => u.rowId === String(cell.row));
      const edit = { column: cell.column, oldValue: undefined as unknown, newValue: cell.value as unknown };
      if (bucket) bucket.edits.push(edit);
      else updates.push({ rowId: String(cell.row), edits: [edit] });
    }
  }

  for (const [row, values] of [...newRows.entries()].sort((a, b) => a[0] - b[0])) {
    inserts.push({ tempId: `paste-${row}`, values });
  }

  return { updates, inserts };
}

/** 供 UI 展示"这个表能不能粘贴" —— 必须走编辑性判定，不要自己判有无主键 */
export function canPaste(table: TableMeta, hasPrimaryKey: (t: TableMeta) => boolean): boolean {
  return hasPrimaryKey(table);
}
