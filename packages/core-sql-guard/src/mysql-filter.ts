import { tokenizeSql, type SqlToken } from '@dbstudio/core-sql-editor/tokens';
import { isNode, safeSelect } from './mysql-explain';

type Node = Record<string, unknown>;
type Literals = Map<string, 'bytes' | 'utf8'>;
const marker = '__dbstudio_filter_utf8_';
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** 只识别预览生成的两种文字。验证原始字节，不将解码结果拼回 SQL。 */
function literalEnd(tokens: SqlToken[], start: number): number {
  if (/^_utf8mb4$/i.test(tokens[start].raw)) {
    const x = tokens[start + 1];
    const value = tokens[start + 2];
    if (!x || !value || !/^x$/i.test(x.raw) || x.to !== value.from || value.kind !== 'string' ||
        value.raw.length % 2 || !/^'[0-9a-f]+'$/i.test(value.raw)) return -1;
    const bytes = new Uint8Array((value.raw.length - 2) / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(value.raw.slice(2 * i + 1, 2 * i + 3), 16);
    utf8.decode(bytes);
    return start + 2;
  }

  // CHAR 必须直接跟左括号。只接受十进制无符号 32 位整数，每项按大端展开最少字节。
  if (tokens[start].kind !== 'function' || tokens[start + 1]?.raw !== '(') return -1;
  const bytes: number[] = [];
  let i = start + 2;
  for (;;) {
    const arg = tokens[i++];
    if (arg?.kind !== 'number' || !/^(?:0|[1-9][0-9]{0,9})$/.test(arg.raw)) return -1;
    const n = Number(arg.raw);
    if (n > 0xffffffff) return -1;
    if (n >= 0x1000000) bytes.push(n >>> 24);
    if (n >= 0x10000) bytes.push((n >>> 16) & 255);
    if (n >= 0x100) bytes.push((n >>> 8) & 255);
    bytes.push(n & 255);
    if (tokens[i]?.raw !== ',') break;
    i++;
  }
  if (tokens[i - 1].to === tokens[i]?.from || !/^using$/i.test(tokens[i]?.raw) ||
      !/^utf8mb4$/i.test(tokens[i + 1]?.raw) || tokens[i + 2]?.raw !== ')') return -1;
  utf8.decode(Uint8Array.from(bytes));
  return i + 2;
}

/** 混合筛选的二进制常量只认 UNHEX('偶数位十六进制')，不开放一般函数调用。 */
function binaryEnd(tokens: SqlToken[], start: number): number {
  const value = tokens[start + 2];
  if (tokens[start].kind !== 'function' || tokens[start + 1]?.raw !== '(' ||
      value?.kind !== 'string' || value.raw.length % 2 || !/^'[0-9a-f]*'$/i.test(value.raw) ||
      tokens[start + 3]?.raw !== ')') return -1;
  return start + 3;
}

/** 解析副本只改动已识别常量的跨度。保留其余语法，拒绝注释和依赖 sql_mode 的引号。 */
function parseCopy(sql: string, pending: Literals): string | null {
  if (sql.includes(marker) || /[\\\0\ud800-\udfff]/u.test(sql)) return null;
  const tokens = tokenizeSql(sql).filter(t => t.kind !== 'whitespace');
  if (!/^select$/i.test(tokens[0]?.raw)) return null;
  const parts: string[] = [];
  let hasUtf8 = false;
  let last = 0;
  for (let i = 0; i < tokens.length; i++) {
    const { raw, kind, from } = tokens[i];
    if (kind === 'comment' || kind === 'unknown' || sql.startsWith('--', from)) return null;
    if (kind === 'string') {
      if (raw.length < 2 || !raw.startsWith("'") || !raw.endsWith("'")) return null;
      continue;
    }
    if (kind === 'quoted-ident') {
      if (raw.length < 2 || !raw.endsWith('`') || raw.slice(1, -1).replaceAll('``', '').includes('`')) return null;
      continue;
    }
    if ((raw === ';' && i !== tokens.length - 1) || raw.includes('@') || /\s/.test(raw) ||
        /^(into|for|lock|procedure)$/i.test(raw)) return null;
    const binary = /^unhex$/i.test(raw);
    if (!binary && !/^(?:_utf8mb4|char)$/i.test(raw)) continue;
    const before = tokens[i - 1];
    if (!before || before.raw === '.' ||
        (before.to === from && !/^(?:[=<>(,]|!=|<=|>=|<>)$/.test(before.raw))) return null;
    const end = binary ? binaryEnd(tokens, i) : literalEnd(tokens, i);
    if (end < 0) return null;
    const to = tokens[end].to;
    const after = tokens[end + 1];
    if (after?.from === to && !/^[),;]$/.test(after.raw)) return null;
    const key = marker + pending.size;
    pending.set(key, binary ? 'bytes' : 'utf8');
    if (!binary) hasUtf8 = true;
    parts.push(sql.slice(last, from), "'" + key + "'");
    last = to;
    i = end;
  }
  if (!hasUtf8) return null;
  parts.push(sql.slice(last));
  return parts.join('');
}

const comparisons = new Set(['=', '!=', '<>', '<', '>', '<=', '>=', 'LIKE', 'NOT LIKE', 'REGEXP']);
/** 每个占位都必须恰好一次出现在外层 WHERE 列比较的常量位置。 */
function filterValues(where: unknown, pending: Literals, escapes: Set<object>): boolean {
  const expressions = [where];
  while (expressions.length) {
    const expr = expressions.pop();
    if (!isNode(expr) || expr.type !== 'binary_expr' || typeof expr.operator !== 'string') return false;
    const { operator, left, right } = expr;
    if (operator === 'AND' || operator === 'OR') {
      expressions.push(left, right);
      continue;
    }
    if (!isNode(left) || left.type !== 'column_ref' || typeof left.column !== 'string' ||
        left.column === '*' || left.collate || !isNode(right)) return false;
    if ((operator === 'IS' || operator === 'IS NOT') && right.type === 'null') continue;
    const values = comparisons.has(operator) ? [right]
      : (operator === 'IN' || operator === 'NOT IN' || operator === 'BETWEEN') && right.type === 'expr_list'
        ? right.value : null;
    if (!Array.isArray(values) || !values.length || (operator === 'BETWEEN' && values.length !== 2)) return false;
    for (const value of values) {
      if (!isNode(value)) return false;
      if (value.type === 'number' || value.type === 'null') continue;
      if (value.type !== 'single_quote_string' || typeof value.value !== 'string') return false;
      if (value.value.startsWith(marker)) {
        if (pending.get(value.value) === 'bytes' && operator !== '=' && operator !== '!=') return false;
        if (!pending.delete(value.value)) return false;
      }
      if (value.escape) {
        const escape = value.escape;
        if (operator !== 'LIKE' || !isNode(escape) || escape.type !== 'ESCAPE' ||
            !isNode(escape.value) || escape.value.type !== 'single_quote_string' || escape.value.value !== '!') return false;
        escapes.add(escape);
      }
    }
  }
  return pending.size === 0;
}

function singleTable(from: unknown): boolean {
  return Array.isArray(from) && from.length === 1 && isNode(from[0]) &&
    typeof from[0].table === 'string' && !from[0].expr;
}

/** 只覆盖单表和普通 UNION ALL 派生表，不接管其它语句或语法。 */
function supportedSource(root: Node): boolean {
  if (root.with || root._next || !Array.isArray(root.from) || root.from.length !== 1) return false;
  if (singleTable(root.from)) return true;
  const source = root.from[0];
  if (!isNode(source) || !isNode(source.expr) || !isNode(source.expr.ast) || !source.expr.ast._next) return false;
  let branch: unknown = source.expr.ast;
  while (isNode(branch)) {
    if (branch.type !== 'select' || branch.with || (branch.from && !singleTable(branch.from))) return false;
    if (!branch._next) return true;
    if (branch.set_op !== 'union all') return false;
    branch = branch._next;
  }
  return false;
}

/** 仅供只读判断与结果分类。解析器必须接受整条副本，且所有节点均通过只读白名单。 */
export function mysqlFilterSelect(sql: string, parse: (body: string) => unknown): Node | null {
  try {
    const pending: Literals = new Map();
    const copy = parseCopy(sql, pending);
    if (!copy) return null;
    const parsed = parse(copy);
    const root = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : parsed;
    const escapes = new Set<object>();
    if (!isNode(root) || !supportedSource(root) || !filterValues(root.where, pending, escapes)) return null;
    return safeSelect(root, escapes) ? root : null;
  } catch {
    return null;
  }
}
