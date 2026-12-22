import { tokenizeSql } from '@dbstudio/core-sql-editor/tokens';

type Node = Record<string, unknown>;
export function isNode(value: unknown): value is Node {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 只允许已知的表达式和内置函数。计划分析期间也不应调用存储函数、获取命名锁或给变量赋值。
const readTypes = new Set([
  'select', 'column_ref', 'star', 'binary_expr', 'unary_expr', 'expr_list', 'default', 'origin',
  'single_quote_string', 'double_quote_string', 'number', 'bigint', 'null', 'bool', 'cast',
  'case', 'when', 'else', 'function', 'aggr_func', 'window', 'ASC', 'DESC',
]);
const readFunctions = new Set([
  'DATABASE', 'SCHEMA', 'VERSION', 'USER', 'CURRENT_USER', 'CONNECTION_ID',
  'ABS', 'CEIL', 'CEILING', 'FLOOR', 'ROUND', 'LENGTH', 'CHAR_LENGTH', 'LOWER', 'UPPER',
  'TRIM', 'CONCAT', 'CONCAT_WS', 'SUBSTR', 'SUBSTRING', 'REPLACE', 'COALESCE', 'IFNULL', 'NULLIF',
  'IF', 'EXISTS', 'NOW', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'DATE', 'DATE_FORMAT', 'YEAR', 'MONTH',
  'DAY', 'COUNT', 'MIN', 'MAX', 'AVG', 'SUM', 'GROUP_CONCAT', 'ROW_NUMBER', 'RANK', 'DENSE_RANK',
]);
function readFunction(name: unknown): boolean {
  return typeof name === 'string' && /^[a-z_]+$/i.test(name) && readFunctions.has(name.toUpperCase());
}

/** 遍历整个树，包括 WITH、标量/派生子查询和 UNION 的 _next 分支。 */
export function safeSelect(root: unknown, filterEscapes?: ReadonlySet<object>): root is Node {
  if (!isNode(root) || root.type !== 'select') return false;
  const pending: unknown[] = [root];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
      continue;
    }
    if (!isNode(node)) continue;
    if (node.type != null && !readTypes.has(String(node.type)) &&
        !(node.type === 'ESCAPE' && filterEscapes?.has(node))) return false;
    if (node.type === 'select') {
      // 普通 SELECT 也有 into，解析器用 {position: null} 表示未指定目标。
      if (!isNode(node.into) || node.into.position !== null || Object.keys(node.into).length !== 1 ||
          node.locking_read || node.for_update || node.lock_mode) return false;
    }
    if (node.type === 'function') {
      const name = node.name;
      if (!isNode(name) || name.schema || !Array.isArray(name.name) || name.name.length !== 1 ||
          !readFunction(name.name[0]?.value)) return false;
    }
    if (node.type === 'aggr_func' && !readFunction(node.name)) return false;
    for (const child of Object.values(node)) {
      if (child !== null && typeof child === 'object') pending.push(child);
    }
  }
  return true;
}

/**
 * node-sql-parser 不接受 FORMAT=JSON，普通 EXPLAIN 的语法也不覆盖 UNION。
 * 只识别固定外壳，保留内部查询原文做完整 MySQL AST 校验，实际执行的 SQL 不变。
 */
export function jsonExplainSelect(sql: string, parse: (body: string) => unknown): Node | null {
  if (sql.includes('\0')) return null;
  const prefix = ['EXPLAIN', 'FORMAT', '=', 'JSON'];
  let start = -1;
  let ended = false;
  for (const { kind, raw, from } of tokenizeSql(sql)) {
    if (kind === 'whitespace') continue;
    if (kind === 'comment') {
      // 不把可执行注释、优化器指令或不完整注释当成空白。
      if (raw === '--' || /^\/\*(?:[!+]|M!)/i.test(raw) ||
          (raw.startsWith('/*') && (raw.length < 4 || !raw.endsWith('*/') || raw.includes('/*', 2)))) return null;
      continue;
    }
    if (ended) return null;
    // SQL 关键字仅按 ASCII 折叠大小写，不能把相似的 Unicode 标识符当成关键字。
    const word = /^[a-z]+$/i.test(raw) ? raw.toUpperCase() : raw;
    if (prefix.length) {
      if (word !== prefix.shift()) return null;
    } else if (start < 0) {
      if (word !== 'SELECT' && word !== 'WITH') return null;
      start = from;
    } else if (raw === ';') {
      ended = true;
    } else if (kind === 'string' || kind === 'quoted-ident') {
      // 未知 sql_mode 时，反斜杠转义的引号可能会改变语句边界。
      if (raw.length < 2 || !raw.endsWith(raw[0]) || (kind === 'string' && raw.includes('\\' + raw[0]))) return null;
    } else if (sql.startsWith('--', from) || raw.includes('@') || raw === ':' ||
               word === 'INTO' || word === 'FOR' || word === 'LOCK' || word === 'PROCEDURE') {
      // 解析器对不跟空白的双减号也按行注释处理，遇到歧义保守拒绝。
      return null;
    }
  }
  if (start < 0) return null;
  try {
    const parsed = parse(sql.slice(start));
    const root = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
    return safeSelect(root) ? root : null;
  } catch {
    return null;
  }
}
