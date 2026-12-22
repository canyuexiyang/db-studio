import pkg from 'node-sql-parser';
import { scanPgSql, splitStatements } from '@dbstudio/core-sql-editor';
import type { GuardResult, RejectReason, StatementKind } from './index';

type Node = Record<string, unknown>;
type IdentifierMap = ReadonlyMap<string, string>;

interface ParsedStatement {
  original: string;
  text: string;
  ast: Node;
  identifiers: IdentifierMap;
}

export interface PgReadOnlyOptions {
  requireQualifiedFunctions?: boolean;
  requireQualifiedRelations?: boolean;
}

interface ReadScope extends PgReadOnlyOptions {
  ctes?: ReadonlySet<string>;
}

const parser = new pkg.Parser();
const identifierLimit = 63;
const utf8 = new TextEncoder();
const literalTypes = new Set(['null', 'bool', 'number', 'bigint', 'single_quote_string']);
const comparisons = new Set(['=', '<>', '!=', '<', '<=', '>', '>=']);
const predicates = new Set([...comparisons, 'AND', 'OR', 'IS', 'IS NOT', 'IN', 'NOT IN', 'BETWEEN', 'NOT BETWEEN', 'LIKE', 'NOT LIKE', 'ILIKE', 'NOT ILIKE']);
const expressionOperators = new Set([...predicates, '+', '-', '*', '/', '%', '||']);
const builtInFunctions = new Set([
  'abs', 'avg', 'btrim', 'ceil', 'char_length', 'concat', 'count', 'floor', 'generate_series',
  'length', 'lower', 'ltrim', 'max', 'min', 'octet_length', 'pg_typeof', 'replace', 'round', 'rtrim',
  'sum', 'substr', 'substring', 'upper',
]);
const aggregates = new Set(['avg', 'count', 'max', 'min', 'sum']);
const showVariables = new Set([
  'client_encoding', 'date_style', 'datestyle', 'search_path', 'server_encoding', 'server_version',
  'server_version_num', 'statement_timeout', 'timezone', 'transaction_isolation', 'transaction_read_only',
]);
const castTypes = new Set([
  'BIGINT', 'BOOL', 'BOOLEAN', 'BYTEA', 'DATE', 'DECIMAL', 'DOUBLE PRECISION', 'FLOAT4', 'FLOAT8',
  'INT', 'INT2', 'INT4', 'INT8', 'INTEGER', 'JSON', 'JSONB', 'NUMERIC', 'REAL', 'SMALLINT', 'TEXT',
  'TIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'UUID', 'VARCHAR',
]);

function record(value: unknown): Node {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Node : {};
}

function listOf(value: unknown, test: (item: unknown) => boolean): boolean {
  return Array.isArray(value) && value.every(test);
}

function keysOnly(value: Node, keys: string): boolean {
  return Object.keys(value).every((key) => keys.includes(`|${key}|`));
}

function denied(reason: RejectReason, message: string, original?: string): GuardResult {
  return { allowed: false, reason, message, offendingStatement: original };
}

function allowed(statementTypes: string[]): GuardResult {
  return {
    allowed: true,
    statementType: statementTypes[0],
    statementTypes,
    message: '允许执行',
  };
}

function pgName(value: unknown, identifiers: IdentifierMap): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const name = identifiers.get(value) ?? value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  return validPgName(name) ? name : null;
}

function validPgName(name: string): boolean {
  return name.length > 0 && !name.includes('\0') && utf8.encode(name).length <= identifierLimit;
}

function nameNode(value: unknown, identifiers: IdentifierMap): string | null {
  const node = record(value);
  if (node.type !== 'default' && node.type !== 'double_quote_string') return null;
  return pgName(node.value, identifiers);
}

/**
 * 解析器不能识别 PG 的嵌套注释、部分字符串和双引号内的 ""。
 * 在解析副本中用同类型词法单元替换，按映射还原标识符。实际执行始终用原句。
 */
function parseStatement(original: string): ParsedStatement | null {
  if (original.includes('\0') || /[\uD800-\uDFFF]/u.test(original)) return null;
  const identifiers = new Map<string, string>();
  let identifierPrefix = '__dbstudio_quoted_';
  while (original.toLowerCase().includes(identifierPrefix)) identifierPrefix += '_';

  let text = '';
  let from = 0;
  for (const piece of scanPgSql(original)) {
    if (!piece.closed) return null;
    const token = original.slice(piece.from, piece.to);
    text += original.slice(from, piece.from);
    if (piece.kind === 'comment') {
      if (token.startsWith('/*!')) return null;
      text += token.replace(/[^\r\n]/g, ' ');
    } else if (piece.kind === 'identifier') {
      const name = token.slice(1, -1).replaceAll('""', '"');
      if (!validPgName(name)) return null;
      const surrogate = identifierPrefix + identifiers.size;
      identifiers.set(surrogate, name);
      text += `"${surrogate}"`;
    } else if (piece.kind === 'string') {
      text += "'dbstudio'";
    } else {
      return null;
    }
    from = piece.to;
  }
  text += original.slice(from);
  try {
    const result = parser.astify(text, { database: 'PostgreSQL' });
    if (Array.isArray(result)) return null;
    const ast = record(result);
    return typeof ast.type === 'string' ? { original, text, ast, identifiers } : null;
  } catch {
    return null;
  }
}

/**
 * 解析器会把 int04 归成 INT4，还可能将 ::int8x 拆成 INT8 和别名 x。
 * 只在 scanPgSql 已替换注释和引号内容的副本上核对目标词。CAST 内只看本层 AS，
 * 不干扰子查询的列别名。此处只能拒绝，语句与表达式仍须完整通过 AST 检查。
 */
function knownCastNames(text: string): boolean {
  if (!/::|cast\s*\(/i.test(text)) return true;
  const tokens = /::|[\w$\u0080-\uffff]+|[^ \t\n\r\f]/g;
  const next = () => tokens.exec(text)?.[0];
  const nesting: boolean[] = [];
  let previous = '';
  for (let word = next(); word; word = next()) {
    if (word === '(') nesting.push(/^cast$/i.test(previous));
    else if (word === ')') nesting.pop();
    else if (word === '::' || (nesting.at(-1) && /^as$/i.test(word))) {
      const target = next();
      if (!target || !/^[a-z0-9]+$/i.test(target)) return false;
      let name = target.toUpperCase();
      if (name === 'DOUBLE' && /^precision$/i.test(next() ?? '')) name = 'DOUBLE PRECISION';
      if (!castTypes.has(name)) return false;
    }
    previous = word;
  }
  return true;
}

function safeCastType(value: unknown): boolean {
  const target = record(value);
  const { dataType, suffix, length, scale } = target;
  if (!keysOnly(target, '|dataType|suffix|length|scale|parentheses|') || typeof dataType !== 'string'
    || ('suffix' in target && (!Array.isArray(suffix) || suffix.length !== 0))) return false;

  if (!('parentheses' in target)) {
    if ('scale' in target) return false;
    if (!('length' in target)) return castTypes.has(dataType);
    // INT2/4/8、FLOAT4/8 的数字被单独保存为 length，不是括号中的类型修饰。
    return (dataType === 'INT' || dataType === 'FLOAT') && Number.isSafeInteger(length)
      && castTypes.has(dataType + length);
  }
  if (target.parentheses !== true || typeof length !== 'number' || !Number.isSafeInteger(length)) return false;
  if (dataType === 'NUMERIC' || dataType === 'DECIMAL') {
    // PostgreSQL 允许小数位多于总精度。当前解析器仅支持非负的小数位。
    return length >= 1 && length <= 1000
      && (scale === null || (typeof scale === 'number' && Number.isSafeInteger(scale) && scale >= 0 && scale <= 1000));
  }
  if ('scale' in target) return false;
  if (dataType === 'VARCHAR') return length >= 1 && length <= 10_485_760;
  return (dataType === 'TIME' || dataType === 'TIMESTAMP' || dataType === 'TIMESTAMPTZ') && length >= 0 && length <= 6;
}

function safeCastTargets(node: Node): boolean {
  return Array.isArray(node.target) && node.target.length > 0
    && (node.symbol === '::' || (node.symbol === 'as' && node.target.length === 1))
    && node.target.every(safeCastType);
}

function pureFunction(node: Node, statement: ParsedStatement, options: ReadScope): boolean {
  const fn = record(node.name);
  if (!keysOnly(fn, '|name|schema|') || !Array.isArray(fn.name) || fn.name.length !== 1) return false;
  const schema = nameNode(fn.schema, statement.identifiers);
  const name = nameNode(fn.name[0], statement.identifiers);
  const keyword = record(fn.name[0]).type === 'default' && fn.schema == null;
  const args = record(node.args);
  if (args.type !== 'expr_list') return false;
  const syntax = keyword && name != null && ['exists', 'not', 'coalesce', 'nullif', 'greatest', 'least'].includes(name);
  if (!syntax && !(name && builtInFunctions.has(name)
    && (fn.schema == null ? !options.requireQualifiedFunctions : schema === 'pg_catalog'))) return false;
  return listOf(args.value, (item) => safeExpr(item, statement, options));
}

function safeExpr(value: unknown, statement: ParsedStatement, options: ReadScope): boolean {
  const node = record(value);
  const expr = (item: unknown) => safeExpr(item, statement, options);
  if (node.ast !== undefined) {
    return keysOnly(node, '|ast|tableList|columnList|parentheses|') && safeSelect(record(node.ast), statement, options);
  }
  if (typeof node.type !== 'string') return false;
  if (literalTypes.has(node.type)) return keysOnly(node, '|type|value|parentheses|');
  switch (node.type) {
    case 'column_ref': {
      const column = record(node.column);
      return keysOnly(node, '|type|schema|table|column|collate|parentheses|') && node.collate == null
        && (node.schema == null || pgName(node.schema, statement.identifiers) != null)
        && (node.table == null || pgName(node.table, statement.identifiers) != null)
        && (node.column === '*' || (keysOnly(column, '|expr|') && nameNode(column.expr, statement.identifiers) != null));
    }
    case 'star':
      return node.value === '*' && keysOnly(node, '|type|value|');
    case 'function':
      return keysOnly(node, '|type|name|args|parentheses|') && pureFunction(node, statement, options);
    case 'aggr_func': {
      const args = record(node.args);
      const filter = record(node.filter);
      return keysOnly(node, '|type|name|args|over|filter|parentheses|') && node.over == null
        && typeof node.name === 'string' && aggregates.has(node.name.toLowerCase()) && !options.requireQualifiedFunctions
        && keysOnly(args, '|expr|distinct|') && (args.distinct == null || args.distinct === 'DISTINCT') && expr(args.expr)
        && (node.filter == null || (keysOnly(filter, '|keyword|parentheses|where|') && expr(filter.where)));
    }
    case 'binary_expr':
      return keysOnly(node, '|type|operator|left|right|parentheses|') && typeof node.operator === 'string'
        && expressionOperators.has(node.operator.toUpperCase()) && expr(node.left) && expr(node.right);
    case 'unary_expr':
      return keysOnly(node, '|type|operator|expr|parentheses|')
        && (node.operator === '+' || node.operator === '-' || node.operator === 'NOT') && expr(node.expr);
    case 'expr_list':
      return keysOnly(node, '|type|value|parentheses|') && listOf(node.value, expr);
    case 'var':
      return keysOnly(node, '|type|name|members|quoted|prefix|') && isParameter(node);
    case 'array':
      return keysOnly(node, '|type|expr_list|keyword|brackets|parentheses|') && expr(node.expr_list);
    case 'case':
      return keysOnly(node, '|type|expr|args|parentheses|') && (node.expr == null || expr(node.expr))
        && listOf(node.args, (part) => {
          const branch = record(part);
          return keysOnly(branch, '|type|cond|result|') && expr(branch.result)
            && (branch.type === 'when' ? expr(branch.cond) : branch.type === 'else');
        });
    case 'cast':
      return keysOnly(node, '|type|expr|target|keyword|symbol|parentheses|') && node.keyword === 'cast'
        && safeCastTargets(node) && expr(node.expr);
    default:
      return false;
  }
}

function safeSelect(ast: Node, statement: ParsedStatement, options: ReadScope): boolean {
  if (ast.type !== 'select' || !keysOnly(ast,
    '|type|with|options|distinct|columns|into|from|where|groupby|having|orderby|limit|window|_next|set_op|parentheses|',
  )) return false;
  const into = record(ast.into);
  if (!keysOnly(into, '|position|') || into.position != null || ast.options != null || ast.window != null) return false;
  let scope = options;
  if (ast.with != null) {
    if (!Array.isArray(ast.with)) return false;
    const ctes = new Set(options.ctes);
    scope = { ...options, ctes };
    const declarations = ast.with.map(record);
    const recursive = declarations.some((cte) => cte.recursive === true);
    if (recursive) {
      // WITH RECURSIVE 公用表表达式在整个 WITH 范围可见，实际依赖合法性由 PG 校验。
      for (const cte of declarations) {
        const name = nameNode(cte.name, statement.identifiers);
        if (name == null) return false;
        ctes.add(name);
      }
    }
    for (const cte of declarations) {
      const name = nameNode(cte.name, statement.identifiers);
      if (!keysOnly(cte, '|name|stmt|columns|recursive|') || name == null || !safeSelect(record(cte.stmt), statement, scope)) return false;
      ctes.add(name);
    }
  }
  const expr = (item: unknown) => safeExpr(item, statement, scope);
  const distinct = record(ast.distinct);
  const group = record(ast.groupby);
  const limit = record(ast.limit);
  return keysOnly(distinct, '|type|') && (distinct.type == null || distinct.type === 'DISTINCT')
    && keysOnly(group, '|columns|') && (ast.groupby == null || listOf(group.columns, expr))
    && keysOnly(limit, '|seperator|value|') && (ast.limit == null || listOf(limit.value, expr))
    && listOf(ast.columns, (column) => {
      const item = record(column);
      // 参数、引号列名、子查询或 CAST(...) 后接 :: 时，结果列本身是 cast，tail 必须为空。
      if (item.type === 'cast') {
        return keysOnly(item, '|type|expr|symbol|target|as|tail|') && item.symbol === '::' && item.tail === undefined
          && (item.as === null || typeof item.as === 'string') && safeCastTargets(item) && expr(item.expr);
      }
      return keysOnly(item, '|type|expr|as|') && expr(item.expr);
    })
    && (ast.where == null || expr(ast.where))
    && (ast.having == null || expr(ast.having))
    && (ast.orderby == null || listOf(ast.orderby, (entry) => {
      const order = record(entry);
      return keysOnly(order, '|expr|type|nulls|') && expr(order.expr);
    }))
    && (ast.from == null || listOf(ast.from, (entry) => {
      const ref = record(entry);
      if (!keysOnly(ref, '|db|table|as|type|expr|prefix|join|on|using|') || ref.prefix != null) return false;
      if (ref.on != null && !expr(ref.on)) return false;
      if (ref.using != null && !listOf(ref.using, (item) => nameNode(item, statement.identifiers) != null)) return false;
      if (ref.expr != null) return expr(ref.expr);
      const table = pgName(ref.table, statement.identifiers);
      if (table == null) return false;
      if (ref.db != null) return pgName(ref.db, statement.identifiers) != null;
      return !scope.requireQualifiedRelations || scope.ctes?.has(table) === true;
    }))
    && (ast._next == null || safeSelect(record(ast._next), statement, scope));
}

function safeShow(ast: Node, identifiers: IdentifierMap): boolean {
  const variable = record(ast.var);
  const name = pgName(variable.name, identifiers);
  return ast.keyword === 'var' && variable.type === 'var' && variable.prefix == null && variable.quoted == null
    && Array.isArray(variable.members) && variable.members.length === 0 && name != null && showVariables.has(name);
}

export function checkPgReadOnly(sql: string, options: PgReadOnlyOptions): GuardResult {
  const spans = splitStatements(sql, 'postgresql');
  if (spans.length === 0) return denied('empty', '空语句');
  const types: string[] = [];
  for (const span of spans) {
    const statement = parseStatement(span.text);
    if (!statement) return denied('parse-failed', '无法解析 PostgreSQL 语句，已阻止执行', span.text);
    const { ast, identifiers } = statement;
    const type = String(ast.type);
    try {
      if (!(type === 'select' && safeSelect(ast, statement, options) && knownCastNames(statement.text))
        && !(type === 'show' && safeShow(ast, identifiers))) {
        return {
          ...denied(spans.length > 1 ? 'multi-statement-rejected' : 'not-in-whitelist',
            options.requireQualifiedRelations
              ? 'PostgreSQL 语句含不受支持或有副作用的语法。请给库内关系指定 schema'
              : 'PostgreSQL 语句含不受支持或有副作用的语法，已阻止执行', span.text),
          statementType: type,
        };
      }
    } catch {
      return denied('parse-failed', 'PostgreSQL 语句结构超出解析范围，已阻止执行', span.text);
    }
    types.push(type);
  }
  return allowed(types);
}

function isParameter(node: Node): boolean {
  return node.type === 'var' && node.prefix === '$' && Number.isSafeInteger(node.name) && (node.name as number) > 0
    && node.quoted == null && Array.isArray(node.members) && node.members.length === 0;
}

function isGridParameter(value: unknown, parameters: number[]): boolean {
  const node = record(value);
  if (!isParameter(node)) return false;
  parameters.push(node.name as number);
  return true;
}

function columnName(value: unknown, identifiers: IdentifierMap): string | null {
  const node = record(value);
  return node.type === 'column_ref' && node.schema == null && node.table == null && node.collate == null
    && keysOnly(node, '|type|table|column|collate|value|parentheses|') ? nameNode(record(node.column).expr, identifiers) : null;
}

function mutationCondition(
  value: unknown, identifiers: IdentifierMap, grid: boolean, writeValue: (value: unknown) => boolean,
): boolean {
  const node = record(value);
  if (node.type !== 'binary_expr' || !keysOnly(node, '|type|operator|left|right|parentheses|')) return false;
  const operator = String(node.operator).toUpperCase();
  if (operator === 'AND' || (!grid && operator === 'OR')) {
    return mutationCondition(node.left, identifiers, grid, writeValue) && mutationCondition(node.right, identifiers, grid, writeValue);
  }
  if (!columnName(node.left, identifiers)) return false;
  if (operator === 'IS' || (!grid && operator === 'IS NOT')) return record(node.right).type === 'null';
  if (grid) return operator === '=' && writeValue(node.right);
  if (comparisons.has(operator) || operator === 'LIKE' || operator === 'ILIKE') return writeValue(node.right);
  const right = record(node.right);
  return (operator === 'IN' || operator === 'NOT IN' || operator === 'BETWEEN') && right.type === 'expr_list'
    && listOf(right.value, writeValue);
}

export interface PgSqlTarget {
  schema: string;
  table: string;
}

function targetOf(value: unknown, identifiers: IdentifierMap): PgSqlTarget | null {
  if (!Array.isArray(value) || value.length !== 1) return null;
  const target = record(value[0]);
  if (!keysOnly(target, '|db|table|as|addition|') || target.as != null) return null;
  const schema = pgName(target.db, identifiers);
  const table = pgName(target.table, identifiers);
  return schema != null && table != null ? { schema, table } : null;
}

function mutationShape(statement: ParsedStatement, grid: boolean): PgSqlTarget | null {
  const { ast, identifiers } = statement;
  const target = targetOf(ast.table, identifiers);
  if (!target || ast.with != null) return null;

  const parameters: number[] = [];
  const writeValue = (value: unknown) => grid
    ? isGridParameter(value, parameters)
    : literalTypes.has(String(record(value).type));
  const isColumn = (value: unknown) => columnName(value, identifiers) != null;

  switch (ast.type) {
    case 'insert': {
      const values = record(ast.values);
      if (!keysOnly(ast, '|type|table|columns|values|partition|conflict|returning|')
        || ast.partition != null || ast.conflict != null || !Array.isArray(ast.columns) || ast.columns.length === 0
        || !ast.columns.every((column) => nameNode(column, identifiers) != null)
        || values.type !== 'values' || !Array.isArray(values.values) || values.values.length !== 1) return null;
      const row = record(values.values[0]);
      if (row.type !== 'expr_list' || !Array.isArray(row.value) || row.value.length !== ast.columns.length
        || !row.value.every(writeValue)) return null;
      break;
    }
    case 'update':
      if (!keysOnly(ast, '|type|table|with|set|where|from|returning|') || ast.from != null
        || !Array.isArray(ast.set) || ast.set.length === 0
        || !ast.set.every((column) => isColumn(column) && writeValue(record(column).value))
        || !mutationCondition(ast.where, identifiers, grid, writeValue)) return null;
      break;
    case 'delete': {
      const relation = targetOf(ast.from, identifiers);
      if (!keysOnly(ast, '|type|table|with|from|where|returning|') || relation?.schema !== target.schema
        || relation.table !== target.table || !mutationCondition(ast.where, identifiers, grid, writeValue)) return null;
      break;
    }
    default:
      return null;
  }

  if (ast.returning != null) {
    const returning = record(ast.returning);
    if (!grid || returning.type !== 'returning' || !listOf(returning.columns, (column) => {
      const item = record(column);
      return item.as == null && isColumn(item.expr);
    })) return null;
  }
  if (grid && !parameters.every((value, index) => value === index + 1)) return null;
  return target;
}

export function checkPgMutation(sql: string, grid: boolean): GuardResult & { target?: PgSqlTarget } {
  const spans = splitStatements(sql, 'postgresql');
  if (spans.length === 0) return denied('empty', '空语句');
  if (spans.length !== 1) return denied('multi-statement-rejected', 'PostgreSQL 修改入口一次只接受一条语句');
  const statement = parseStatement(spans[0].text);
  if (!statement) return denied('parse-failed', '无法解析 PostgreSQL 修改语句，已阻止执行', spans[0].text);
  try {
    const target = mutationShape(statement, grid);
    if (target) return { ...allowed([String(statement.ast.type)]), target };
  } catch {
    return denied('parse-failed', 'PostgreSQL 语句结构超出解析范围，已阻止执行', statement.original);
  }
  return denied('not-in-whitelist', '该 PostgreSQL 修改语句超出允许的单目标范围，已阻止执行', statement.original);
}

export function pgStatementKind(sql: string): StatementKind {
  const span = splitStatements(sql, 'postgresql')[0];
  const type = span && parseStatement(span.text)?.ast.type;
  if (type === 'show' || type === 'select') return 'select';
  if (type === 'insert' || type === 'update' || type === 'delete') return type;
  if (typeof type === 'string' && ['alter', 'create', 'drop', 'truncate'].includes(type)) return 'ddl';
  return 'other';
}

export function extractPgSingleTable(sql: string): { database: null; schema: string | null; table: string } | null {
  const spans = splitStatements(sql, 'postgresql');
  if (spans.length !== 1) return null;
  const statement = parseStatement(spans[0].text);
  if (!statement) return null;
  const { ast, identifiers } = statement;
  if (ast.type !== 'select' || ast.with != null || ast._next != null || ast.groupby != null
    || ast.having != null || record(ast.distinct).type != null || record(ast.into).position != null
    || !Array.isArray(ast.from) || ast.from.length !== 1 || !listOf(ast.columns, (column) => {
      return record(record(column).expr).type === 'column_ref';
    })) return null;
  const relation = record(ast.from[0]);
  const schema = pgName(relation.db, identifiers);
  const table = pgName(relation.table, identifiers);
  return (relation.db == null || schema != null) && table != null && relation.schema == null && relation.expr == null && relation.join == null
    ? { database: null, schema, table } : null;
}
