import { scanMysqlStatements, statementAt, wrapExplain, type ExecutionTarget, type SqlStatementSpan } from '@dbstudio/core-sql-editor';
import { isClosedLiteral } from '@dbstudio/core-sql-editor/lint';
import { tokenizeSql } from '@dbstudio/core-sql-editor/tokens';

/**
 * 计划按钮只查看一条估算计划。使用切分器给出的原文和偏移，不把整个选区当作一条 SQL。
 * 此处只约束按钮的执行意图，连接权限仍由主进程判定。
 */
export function resolveExplainTarget(
  doc: string, selection: { from: number; to: number },
): (ExecutionTarget & { offset: number }) | { error: string } {
  const fromSelection = selection.to > selection.from;
  const candidates: SqlStatementSpan[] = [];
  if (fromSelection) {
    scanMysqlStatements(doc.slice(selection.from, selection.to), span => {
      if (span) candidates.push(span);
      return candidates.length > 1;
    });
    if (candidates.length > 1) return { error: '执行计划一次只能查看一条语句，请缩小选区' };
  }
  const span = fromSelection ? candidates[0] : statementAt(doc, selection.from);
  if (!span) return { error: '请将光标放在 SQL 语句中，或选中一条语句查看执行计划' };

  // 最长前缀为 EXPLAIN FORMAT = JSON 加一个语句动词。注释和字面量不能充当关键字。
  const head: string[] = [];
  for (const { kind, raw } of tokenizeSql(span.text)) {
    if (kind === 'whitespace') continue;
    if (kind === 'comment') {
      if (/^\/\*M?!/i.test(raw)) return { error: '含可执行版本注释，无法确认仅查看估算计划' };
      if (raw.startsWith('/*') && (raw.length < 4 || !raw.endsWith('*/'))) {
        return { error: '请先闭合注释再查看执行计划' };
      }
      continue;
    }
    if ((kind === 'string' || kind === 'quoted-ident') &&
        (!isClosedLiteral(raw, raw[0]) || (kind === 'string' && raw.slice(1, -1).includes(raw[0])))) {
      return { error: '引号未闭合或转义有歧义，无法确定执行计划的语句范围' };
    }
    if (head.length < 5) head.push(/^[a-z]+$/i.test(raw) ? raw.toUpperCase() : raw);
  }

  const wrapped = head[0] === 'EXPLAIN';
  const formatted = wrapped && head[1] === 'FORMAT' && head[2] === '=' && ['JSON', 'TREE', 'TRADITIONAL'].includes(head[3]);
  const verb = head[formatted ? 4 : wrapped ? 1 : 0];
  if (verb === 'ANALYZE') return { error: 'EXPLAIN ANALYZE 会实际执行语句，执行计划按钮仅支持估算' };
  if (!['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE'].includes(verb)) {
    return { error: '无法确认这条语句可用于估算计划，请检查语句类型和 EXPLAIN 选项' };
  }
  return {
    sql: wrapped ? span.text : wrapExplain(span, { json: true }),
    offset: span.from + (fromSelection ? selection.from : 0),
    fromSelection,
  };
}
