/**
 * 筛选构建器（PRD §6.3.3）
 *
 * 把图形化条件变成 SQL —— 三条硬约束：
 *
 *  1. **值一律 `?` 占位绑定，绝不拼进字符串**。用户在值框里输入的任何东西
 *     都只是参数，注入面在这里被彻底掐断。
 *  2. **标识符走 `quoteIdentifier`**。
 *  3. **可预览**：产出的 `preview` 是给用户看的条件原文，UI 展示它而不是自己拼一遍
 *     （Navicat 的"长条件显示不下也加不了条件"正是预览不可编辑的后果）。
 *
 * 不变量：不完整的条件（字段名空 / 需要值却没值）**静默跳过**，不生成半截 SQL。
 * 这比抛异常更符合筛选器的交互 —— 用户是边填边看的。
 */

import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';
import { mysqlTextLiteral, pgTextLiteral } from '@dbstudio/core-export';
import cellValidation from '@dbstudio/core-import/src/cell-validation.cjs';
import { quoteIdentifier, quotePgIdentifier } from '@dbstudio/core-sql-ident';

// ---------- 操作符 ----------

export type FilterOperator =
  | 'eq'
  | 'ne'
  | 'contains'
  | 'notContains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'between'
  | 'isNull'
  | 'isNotNull'
  | 'startsWith'
  | 'endsWith'
  | 'regexp'
  | 'in'
  | 'notIn';

export const OPERATOR_LABELS: Record<FilterOperator, string> = {
  eq: '等于',
  ne: '不等于',
  contains: '包含',
  notContains: '不包含',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  between: '介于',
  isNull: '为空',
  isNotNull: '不为空',
  startsWith: '以…开头',
  endsWith: '以…结尾',
  regexp: '正则',
  in: '属于',
  notIn: '不属于',
};

/** 不需要值的操作符 */
export const VALUELESS_OPERATORS: readonly FilterOperator[] = ['isNull', 'isNotNull'];

/** 需要两个值的操作符 */
export const RANGE_OPERATORS: readonly FilterOperator[] = ['between'];

/** 需要值列表的操作符（UI 用逗号/换行分隔，ENUM 字段给下拉多选） */
export const LIST_OPERATORS: readonly FilterOperator[] = ['in', 'notIn'];

export function needsValue(op: FilterOperator): boolean {
  return !VALUELESS_OPERATORS.includes(op);
}

/**
 * 单值操作符的值是否为"已填"。
 *
 * 空串对"等于"是有意义的输入（查空串 '），所以**不能用空串判不完整** ——
 * 只有 `undefined / null`（用户根本没碰过输入框）才算没填。
 * 这条很容易写反：写成 `(v ?? '') !== ''` 会让"查空串"永远无法提交。
 */
export function hasSingleValue(c: FilterCondition): boolean {
  return c.value !== undefined && c.value !== null;
}

export function isRangeOperator(op: FilterOperator): boolean {
  return RANGE_OPERATORS.includes(op);
}

export function isListOperator(op: FilterOperator): boolean {
  return LIST_OPERATORS.includes(op);
}

// ---------- 操作符按字段类型动态变化 ----------

function baseType(dataType: string): string {
  return (dataType ?? '').trim().replace(/\([\s\S]*\)$/, '').trimEnd().toLowerCase();
}

function isNumericType(dataType: string): boolean {
  return /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit|year)$/.test(baseType(dataType));
}

function isTemporalType(dataType: string): boolean {
  return /^(date|datetime|timestamp|time)$/.test(baseType(dataType));
}

function isTextType(dataType: string): boolean {
  const t = baseType(dataType);
  if (/^(char|varchar|text|tinytext|mediumtext|longtext)$/.test(t)) return true;
  // ENUM/SET 与 JSON 都表现为字符串，允许包含类匹配
  return /^(enum|set|json)$/.test(t);
}

function isBinaryType(dataType: string): boolean {
  return /^(blob|tinyblob|mediumblob|longblob|binary|varbinary|geometry|point)$/.test(baseType(dataType));
}

/**
 * 按字段类型给出可用操作符。
 *
 * 例：数值字段不给"包含"（PRD §6.3.3 明确要求），二进制字段几乎不给操作符
 * —— 没人会对 BLOB 做 LIKE。
 */
export function operatorsForColumn(col: ColumnMeta, dialect?: 'mysql' | 'postgresql'): FilterOperator[] {
  if (dialect === 'postgresql' || col.postgres) return pgOperators(col);
  const common: FilterOperator[] = ['eq', 'ne', 'isNull', 'isNotNull'];

  if (isBinaryType(col.dataType)) {
    return ['isNull', 'isNotNull'];
  }

  if (isNumericType(col.dataType) || isTemporalType(col.dataType)) {
    return [...common, 'gt', 'gte', 'lt', 'lte', 'between', 'in', 'notIn'];
  }

  if (isTextType(col.dataType)) {
    return [
      ...common,
      'contains',
      'notContains',
      'startsWith',
      'endsWith',
      'regexp',
      'gt',
      'gte',
      'lt',
      'lte',
      'between',
      'in',
      'notIn',
    ];
  }

  // 未知类型：给最保守的集合，宁可少给也不给会出错的
  return common;
}

const pgComparableOids = new Set([16, 17, 18, 19, 20, 21, 23, 25, 26, 700, 701, 1042, 1043, 1082, 1083, 1114, 1184, 1186, 1266, 1700, 2950, 3802]);
const pgTextOids = new Set([19, 25, 1042, 1043]);
const pgEqualityOids = new Set([16, 17, 3802]);

function pgOperators(col: ColumnMeta): FilterOperator[] {
  const ops: FilterOperator[] = ['isNull', 'isNotNull'];
  const pg = col.postgres;
  if (!pg || !(pg.typeKind === 'e' || (pg.typeKind === 'b' && pgComparableOids.has(pg.oid)))) return ops;
  ops.push('eq', 'ne', 'in', 'notIn');
  if (!pgEqualityOids.has(pg.oid)) ops.push('gt', 'gte', 'lt', 'lte', 'between');
  if (pgTextOids.has(pg.oid)) ops.push('contains', 'notContains', 'startsWith', 'endsWith');
  return ops;
}

/** 字段是否为"下拉多选"候选（ENUM/SET 给多选，PRD §6.3.3） */
export function suggestMultiSelect(col: ColumnMeta): boolean {
  if (col.postgres) return !!col.postgres.enumValues?.length;
  return /^(enum|set)$/.test(baseType(col.dataType));
}

export function enumOptions(col: ColumnMeta): string[] {
  if (col.postgres) return col.postgres.enumValues?.slice() ?? [];
  return cellValidation.enumValues(col.dataType, true);
}

// ---------- 条件模型 ----------

export type LogicOp = 'AND' | 'OR';

export interface FilterCondition {
  id: string;
  column: string;
  operator: FilterOperator;
  /** 单值 / between 的第一个值 */
  value?: string;
  /** 来自已加载单元格或枚举多选的精确值。二进制以十六进制保存。 */
  exactValue?: 'literal' | 'hex';
  /** between 的第二个值 */
  value2?: string;
  /** in / notIn 的候选值 */
  values?: string[];
  /** 分组内连接符（与前一个条件之间）。首个条件的此字段被忽略 */
  logic?: LogicOp;
  /**
   * 临时停用（P1-15）。`false` = 不参与 WHERE，但条件行**留在原地**（灰显）。
   *
   * 为什么需要它：想对比"加这个条件 / 不加这个条件"的结果时，删掉再加回来
   * 要重填一遍值和操作符。停用比删除便宜得多。
   * 缺省（undefined）= 启用 —— 老数据与所有既有构造点不用改。
   */
  enabled?: boolean;
}

/** 一层括号分组（PRD §6.3.3：支持一层括号分组，P1） */
export interface FilterGroup {
  id: string;
  logic: LogicOp;
  conditions: FilterCondition[];
  /** 与前一个分组之间的连接符。首个分组的此字段被忽略 */
  join?: LogicOp;
  /** 快筛与前面全部生效组的整体结果连接。未标记的手工组仍遵守 SQL 运算优先级。 */
  joinAllPrevious?: boolean;
}

export interface FilterModel {
  groups: FilterGroup[];
}

/**
 * 编辑器种子的空模型：**带一条占位行**，供筛选器打开时直接开始填。
 *
 * 🔴 占位行是「草稿」，不是已生效条件 —— 只有筛选器应该用它。
 *    任何「往已生效模型里追加条件」的代码都必须用 `blankFilter()`：
 *    否则占位行会被当成真条件写进 `tab.filter`，条件条上永久挂着一条
 *    「未填完」（它不会进 WHERE，用户会以为筛选没生效）。
 */
export function emptyFilter(): FilterModel {
  return { groups: [{ id: 'g1', logic: 'AND', conditions: [{ id: 'c1', column: '', operator: 'eq', value: '' }] }] };
}

/** 空模型：一个空 AND 组，**不带占位条件**（用于程序化追加条件） */
export function blankFilter(): FilterModel {
  return { groups: [{ id: 'g1', logic: 'AND', conditions: [] }] };
}

/**
 * 去掉「连列都没选」的占位条件 —— 它是编辑器里的空行，不是条件。
 *
 * 与 `isConditionComplete` 的「未填完」刻意不同：
 *  · `column` 有值但值没填 → 是**用户写了一半的条件**，条件条要如实显示「未填完」；
 *  · `column` 为空 → 连筛哪一列都没定，它对 WHERE 无意义、对用户无信息，
 *    留着只会让条件条上永久挂一条「未填完」（`emptyFilter()` 的占位行就是这么漏进去的）。
 *
 * 返回 null = 清洗后没有任何条件（等价于「没有筛选」），调用方据此删键、
 * 而不是存一条空模型。
 */
export function stripPlaceholderConditions(model: FilterModel | null): FilterModel | null {
  if (!model) return null;
  const groups = (model.groups ?? [])
    .map((g) => ({
      ...g,
      conditions: (g.conditions ?? []).filter((c) => (c.column ?? '').trim() !== ''),
    }))
    .filter((g) => g.conditions.length > 0);
  return groups.length === 0 ? null : { groups };
}

export function isFilterEmpty(model: FilterModel): boolean {
  return (model?.groups ?? []).every((g) => (g.conditions ?? []).length === 0);
}

export function conditionCount(model: FilterModel): number {
  return (model?.groups ?? []).reduce((n, g) => n + (g.conditions?.length ?? 0), 0);
}

/**
 * 🔴 **会真正进 WHERE 的条件数** —— 与 `conditionCount` 刻意分开。
 *
 * 为什么必须分开：`conditionCount` 数的是**所有**条件（含未选字段、未填值的半截行），
 * 而 `buildWhere()` 的生效判据是 `isConditionComplete(c)`（内部已含 `!c.column → false`）。
 * 用前者去显示「筛选 (N) 条」会**虚报** —— 用户加了一行还没填完，工具栏就宣称
 * 已有筛选，而查询结果一行没变。这类"UI 说的和数据不一致"最难自查。
 *
 * ⚠️ 改 `buildWhere` 的跳过判据时，**必须同步改这里** —— 两处口径漂移的表现是
 *    徽标数与 WHERE 预览里的条件数对不上（单测 `生效条件数与 buildWhere 一致` 会红）。
 */
export function effectiveConditionCount(model: FilterModel): number {
  return (model?.groups ?? []).reduce(
    (n, g) => n + (g.conditions ?? []).filter((c) => isConditionActive(c)).length,
    0,
  );
}

/** 给新条件/新分组发 id（避免 UI 自己造 key 造重复） */
export function nextId(prefix: string, existing: string[]): string {
  const set = new Set(existing);
  let i = 1;
  while (set.has(`${prefix}${i}`)) i++;
  return `${prefix}${i}`;
}

// ---------- 值处理 ----------

/** 仅在整项为 @"..." 时解码 JSON 字符串。遇到未转义的双引号就停止，
 * 因而一次试读不会跨过下一个 @" 前缀反复扫描后面的清单。 */
function quotedListItem(text: string, start: number) {
  for (let i = start + 2; i < text.length; i++) {
    if (text[i] === '\n') return;
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] !== '"') continue;
    let end = i + 1;
    while (end < text.length && text[end] !== '\n' && /\s/.test(text[end])) end++;
    if (end < text.length && text[end] !== ',' && text[end] !== '\n') return;
    try {
      return { value: JSON.parse(text.slice(start + 1, i + 1)) as string, end };
    } catch {
      return; // 无效转义或尚未写完时，保留原有普通片段语义。
    }
  }
}

/** 完整筛选器自由清单。裸空片段跳过，两个单引号明确表示空串。 */
export function parseListInput(text: string): string[] {
  const values: string[] = [];
  if (!text) return values;
  let start = 0;
  while (start < text.length) {
    if (text[start] === ',' || /\s/.test(text[start])) {
      start++;
      continue;
    }
    const quoted = text.startsWith('@"', start) && quotedListItem(text, start);
    if (quoted) {
      values.push(quoted.value);
      start = quoted.end + 1;
      continue;
    }
    let end = start + 1;
    while (end < text.length && text[end] !== ',' && text[end] !== '\n') end++;
    const value = text.slice(start, end).trimEnd();
    values.push(value === "''" ? '' : value);
    start = end + 1;
  }
  return values;
}

/** 仅对有歧义的原值加标记。单行输入框会去掉回车和换行，必须先转义。 */
export function formatListInput(values: readonly string[]): string {
  return values.map(value => {
    if (value === '') return "''";
    if (value === "''" || value.startsWith('@"') || value.trim() !== value || /[,\x00-\x1f\uD800-\uDFFF]/u.test(value)) {
      return '@' + JSON.stringify(value);
    }
    return value;
  }).join(',');
}

/**
 * 值是否"可提交"。
 *
 * 空串对"等于"是合法输入（查空串），但对"为空"之外的大多数操作符没意义 ——
 * 这里不做过度拦截，交给 UI 提示；SQL 侧只保证"结构完整"。
 */
/**
 * 条件是否**会进 WHERE**：启用 + 填完整。
 *
 * 🔴 `buildWhere` 与 `effectiveConditionCount` 必须共用这一个判据 ——
 *    两处各写一遍的话，"停用的条件"迟早会在某一边被算进去，
 *    表现是工具栏说「筛选 (2) 条」而 SQL 预览里只有 1 条。
 */
export function isConditionActive(c: FilterCondition): boolean {
  return c.enabled !== false && isConditionComplete(c);
}

export function isConditionComplete(c: FilterCondition): boolean {
  if (!c.column) return false;
  if (!needsValue(c.operator)) return true;
  if (isListOperator(c.operator)) return (c.values ?? []).length > 0;
  if (isRangeOperator(c.operator)) {
    // BETWEEN 的两个端点都要求非空：空端点几乎一定是"还没填完"，
    // 而单值操作符的空串是有意义的（查空串），两者规则不同，别统一处理。
    return (c.value ?? '') !== '' && (c.value2 ?? '') !== '';
  }
  return hasSingleValue(c);
}

/** 空串是否代表 NULL —— 与剪贴板保持一致：字面量 NULL 表示 NULL */
export function textToParam(raw: string): string | null {
  const t = (raw ?? '').trim();
  if (t.toUpperCase() === 'NULL' || t === '\\N') return null;
  return raw;
}

// ---------- SQL 生成 ----------

export interface BuiltWhere {
  /** WHERE 子句原文（不含 WHERE 关键字），空条件时为 '' */
  sql: string;
  /** 与 sql 中 ? 一一对应的参数 */
  params: unknown[];
  /** 给用户看的可读条件（UI 直接展示，不要再拼一遍） */
  preview: string;
}

export interface PgFilterOptions {
  dialect: 'postgresql';
  columns: readonly ColumnMeta[];
  startAt?: number;
  maxIdentifierLength?: number;
}

export interface MysqlFilterOptions {
  dialect: 'mysql';
  /** 仅用于有明确视图元数据时生成可复制的预览，不改变执行参数。 */
  view?: boolean;
  /** 表格查询、计数和重查导出共用的正则参数形式，默认仍用普通占位符。 */
  regexpBinding?: 'concat';
}

/** 按 Unicode 码点匹配，只拦截未配对的代理项，避免 UTF-8 编码时被替换为 U+FFFD。 */
export function filterValueError(value: string | null, postgres: boolean): string {
  if (value === null) return '';
  if (/[\uD800-\uDFFF]/u.test(value)) return '筛选值含不完整的 Unicode 字符，请修正后重试。';
  if (postgres && value.includes('\0')) return 'PostgreSQL 筛选值不能包含 NUL 字符（U+0000），请删除后重试。';
  return '';
}

/** 仅在实际绑定时校验，不读取停用条件、未完成的范围或切换操作符后残留的值。 */
function pushFilterParam(params: unknown[], value: string | null, postgres: boolean): number {
  const error = filterValueError(value, postgres);
  if (error) throw new Error(error);
  return params.push(value);
}

/**
 * MySQL 将视图条件下推到 UNION 分支时可能重新解析字面量，在 NO_BACKSLASH_ESCAPES
 * 下改变引号、反斜杠和控制字符。CHAR 的参数只含十进制数字，仍由列决定比较排序规则。
 */
function mysqlViewText(value: string): string {
  if (!/['\\\p{Cc}\u2028\u2029]/u.test(value)) return mysqlTextLiteral(value);
  const bytes = new TextEncoder().encode(value);
  const chunks: string[] = [];
  const args: number[] = [];
  for (let i = 0; i < bytes.length;) {
    // CHAR 按大端展开每个整数的最少字节数，前导零需单独传。乘法避免 32 位有符号截断。
    let n = bytes[i++];
    if (n !== 0) {
      const end = Math.min(i + 3, bytes.length);
      while (i < end) n = n * 256 + bytes[i++];
    }
    args.push(n);
    // 分块转换，长字段不必同时保留所有参数及其十进制字符串。
    if (args.length === 1024) {
      chunks.push(args.join(','));
      args.length = 0;
    }
  }
  if (args.length) chunks.push(args.join(','));
  return 'CHAR(' + chunks.join(',') + ' USING utf8mb4)';
}

function mysqlCondition(c: FilterCondition, params: unknown[], options?: MysqlFilterOptions) {
  const literal = options?.view ? mysqlViewText : mysqlTextLiteral;
  const name = quoteIdentifier(c.column);
  const value = c.value ?? '';
  // SQL 与预览共用同一个条件结构。直接替换 SQL 里的问号会误改带问号的列名。
  const build = (bind: (v: string | null) => string): string | null => {
    switch (c.operator) {
      case 'isNull': return `${name} IS NULL`;
      case 'isNotNull': return `${name} IS NOT NULL`;
      case 'eq':
      case 'ne': {
        const exact = c.exactValue === 'literal' || c.exactValue === 'hex';
        const operand = bind(exact ? value : textToParam(value));
        return `${name} ${c.operator === 'eq' ? '=' : '!='} ${c.exactValue === 'hex' ? `UNHEX(${operand})` : operand}`;
      }
      case 'gt': return `${name} > ${bind(textToParam(value))}`;
      case 'gte': return `${name} >= ${bind(textToParam(value))}`;
      case 'lt': return `${name} < ${bind(textToParam(value))}`;
      case 'lte': return `${name} <= ${bind(textToParam(value))}`;
      case 'between': return `${name} BETWEEN ${bind(textToParam(value))} AND ${bind(textToParam(c.value2 ?? ''))}`;
      case 'in':
      case 'notIn': {
        const values = c.values ?? [];
        if (values.length === 0) return null;
        const operands = values.map((v) => bind(c.exactValue === 'literal' ? v : textToParam(v))).join(', ');
        return `${name} ${c.operator === 'in' ? 'IN' : 'NOT IN'} (${operands})`;
      }
      case 'contains': {
        if (c.exactValue !== 'literal') return `${name} LIKE ${bind(`%${value}%`)}`;
        // 单元格里的通配符按原文查找。显式指定转义符，反斜杠不再受会话模式影响。
        const escaped = value.replace(/[!%_]/g, '!$&');
        return `${name} LIKE ${bind(`%${escaped}%`)} ESCAPE '!'`;
      }
      case 'notContains': return `${name} NOT LIKE ${bind(`%${value}%`)}`;
      case 'startsWith': return `${name} LIKE ${bind(`${value}%`)}`;
      case 'endsWith': return `${name} LIKE ${bind(`%${value}`)}`;
      case 'regexp': return `${name} REGEXP ${bind(value)}`;
      default: return null;
    }
  };
  return {
    sql: build((entry) => {
      pushFilterParam(params, entry, false);
      // 只读 AST 无法解析 REGEXP ?。单参数 CONCAT 保持原始绑定，不改预览或其他操作符。
      return c.operator === 'regexp' && options?.regexpBinding === 'concat' ? 'CONCAT(?)' : '?';
    }),
    preview: build(entry => entry === null ? 'NULL' : literal(entry)),
  };
}

function pgCondition(c: FilterCondition, options: PgFilterOptions, params: unknown[]): { sql: string; preview: string } {
  const column = options.columns.find((entry) => entry.name === c.column);
  if (!column || !pgOperators(column).includes(c.operator)) {
    throw new Error(`PostgreSQL 列 ${c.column} 不支持该筛选条件`);
  }
  if (c.exactValue === 'hex' && (column.postgres?.oid !== 17 || !/^(?:[0-9a-f]{2})*$/i.test(c.value ?? ''))) {
    throw new Error(`PostgreSQL 列 ${c.column} 的二进制筛选值无效`);
  }
  const name = quotePgIdentifier(column.name, options.maxIdentifierLength);
  const value = c.exactValue === 'hex' ? `\\x${c.value ?? ''}` : c.value ?? '';
  const build = (bind: (value: string) => string): string => {
    switch (c.operator) {
      case 'isNull': return `${name} IS NULL`;
      case 'isNotNull': return `${name} IS NOT NULL`;
      case 'eq': return `${name} = ${bind(value)}`;
      case 'ne': return `${name} <> ${bind(value)}`;
      case 'gt': return `${name} > ${bind(value)}`;
      case 'gte': return `${name} >= ${bind(value)}`;
      case 'lt': return `${name} < ${bind(value)}`;
      case 'lte': return `${name} <= ${bind(value)}`;
      case 'between': return `${name} BETWEEN ${bind(value)} AND ${bind(c.value2 ?? '')}`;
      case 'in':
      case 'notIn':
        return `${name} ${c.operator === 'in' ? 'IN' : 'NOT IN'} (${(c.values ?? []).map(bind).join(', ')})`;
      case 'contains':
      case 'notContains':
      case 'startsWith':
      case 'endsWith': {
        const escaped = value.replace(/[\\%_]/g, '\\$&');
        const pattern = `${c.operator === 'startsWith' ? '' : '%'}${escaped}${c.operator === 'endsWith' ? '' : '%'}`;
        return `${name} ${c.operator === 'notContains' ? 'NOT LIKE' : 'LIKE'} ${bind(pattern)}`;
      }
      default: throw new Error('PostgreSQL 筛选操作符不受支持');
    }
  };
  return {
    sql: build((entry) => `$${(options.startAt ?? 1) + pushFilterParam(params, entry, true) - 1}`),
    preview: build(pgTextLiteral),
  };
}

/**
 * 把筛选模型编译成 WHERE。
 *
 * 不完整的条件被静默跳过（不是抛异常）—— 用户是边填边看的，
 * 半截条件不该让整个查询失败。
 */
export function buildWhere(model: FilterModel, options?: PgFilterOptions | MysqlFilterOptions): BuiltWhere {
  const pg = options?.dialect === 'postgresql' ? options : undefined;
  const mysql = options?.dialect === 'mysql' ? options : undefined;
  if (pg?.startAt !== undefined && (!Number.isSafeInteger(pg.startAt) || pg.startAt < 1)) {
    throw new Error('PostgreSQL 筛选的起始参数序号无效');
  }
  const params: unknown[] = [];
  const previewParts: string[] = [];
  const sqlParts: string[] = [];
  let topLevelOr = false;
  let openingParens = 0;

  const groups = model?.groups ?? [];
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const innerSql: string[] = [];
    const innerPreview: string[] = [];

    for (let ci = 0; ci < (g.conditions ?? []).length; ci++) {
      const c = g.conditions[ci];
      if (!c.column || !isConditionActive(c)) continue;

      const { sql, preview } = pg ? pgCondition(c, pg, params) : mysqlCondition(c, params, mysql);
      if (!sql || !preview) continue;

      if (innerSql.length > 0) {
        const logic = (ci > 0 ? c.logic : undefined) ?? g.logic ?? 'AND';
        if (pg && logic !== 'AND' && logic !== 'OR') throw new Error('PostgreSQL 筛选条件的连接符无效');
        innerSql.push(logic);
        innerPreview.push(logic);
      }
      innerSql.push(sql);
      innerPreview.push(preview);
    }

    if (innerSql.length === 0) continue;

    const joinedSql = innerSql.join(' ');
    const joinedPreview = innerPreview.join(' ');
    // 多个条件才需要括号；单条件不加括号，避免出现 (a = 1) 这种噪音。
    // 计数必须按"真正生成了 SQL 的条件"算，否则被跳过的半截条件会导致多余括号。
    const effectiveCount = (g.conditions ?? []).filter(
      (c) => c.column && isConditionActive(c),
    ).length;
    const needsParens = effectiveCount > 1;

    if (sqlParts.length > 0) {
      const join = g.join ?? 'AND';
      if (pg && join !== 'AND' && join !== 'OR') throw new Error('PostgreSQL 筛选分组的连接符无效');
      if (join === 'OR') topLevelOr = true;
      else if (g.joinAllPrevious === true && topLevelOr) {
        // 只有 AND 会抢先于前面的 OR。左括号都位于表达式开头，最后统一补齐，
        // 避免重复拼接整段 SQL，也让后续连续快筛共用已有括号。
        openingParens++;
        sqlParts[sqlParts.length - 1] += ')';
        previewParts[previewParts.length - 1] += ')';
        topLevelOr = false;
      }
      sqlParts.push(join);
      previewParts.push(join);
    }
    sqlParts.push(needsParens ? `(${joinedSql})` : joinedSql);
    previewParts.push(needsParens ? `(${joinedPreview})` : joinedPreview);
  }

  const prefix = '('.repeat(openingParens);
  const preview = prefix + previewParts.join(' ');
  return {
    sql: prefix + sqlParts.join(' '),
    params,
    preview: preview ? `WHERE ${preview}` : '',
  };
}

// ---------- 快捷筛选（§6.3.3） ----------

/** 单元格右键「按此值筛选」 */
export function filterByCellValue(column: string, value: unknown): FilterCondition {
  const isNull = value === null || value === undefined;
  return {
    id: `c-${Date.now().toString(36)}`,
    column,
    operator: isNull ? 'isNull' : 'eq',
    value: isNull ? undefined : String(value),
    exactValue: isNull ? undefined : 'literal',
  };
}

/** 列头漏斗：常用条件（等于 / 包含 / 为空） */
export function quickFiltersForColumn(col: ColumnMeta): FilterOperator[] {
  const ops = operatorsForColumn(col);
  // 按固定顺序返回，UI 的下拉顺序才稳定（不随 operatorsForColumn 内部顺序漂移）
  const order: FilterOperator[] = ['eq', 'contains', 'isNull', 'isNotNull'];
  return order.filter((o) => ops.includes(o));
}

/**
 * 把筛选条件并入打开表的 SQL 参数。
 * 返回 null 表示无有效条件（调用方直接不加 WHERE）。
 */
export function toOpenTableFilter(model: FilterModel, options?: PgFilterOptions): { where: string; params: unknown[] } | null {
  const built = buildWhere(model, options ?? { dialect: 'mysql', regexpBinding: 'concat' });
  if (!built.sql) return null;
  return { where: built.sql, params: built.params };
}

/** 打开表用的列顺序（用于筛选器字段下拉，直接复用表元数据） */
export function filterableColumns(table: TableMeta): ColumnMeta[] {
  return (table?.columns ?? []).filter((c) => !isBinaryType(c.dataType));
}
