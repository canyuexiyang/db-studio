export interface PgSqlPiece {
  kind: 'statement-end' | 'comment' | 'string' | 'identifier';
  from: number;
  to: number;
  closed: boolean;
}

const IDENTIFIER_CONTINUATION = /[\w$\u0080-\uffff]/;
const DOLLAR_QUOTE = /^\$(?:[a-zA-Z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/;

/** 识别 PG SQL 中可包含分号的词法单元。普通字符串按 standard_conforming_strings=on。 */
export function scanPgSql(sql: string): PgSqlPiece[] {
  return Array.from(pgSqlPieces(sql));
}

/** 光标定位可在命中语句后停止，不必为后续文本分配词法单元。 */
export function* pgSqlPieces(sql: string): IterableIterator<PgSqlPiece> {
  for (let i = 0; i < sql.length;) {
    const char = sql[i];
    const next = sql[i + 1];
    const boundary = i === 0 || !IDENTIFIER_CONTINUATION.test(sql[i - 1]);
    const escapeString = (char === 'E' || char === 'e') && next === "'" && boundary;
    if (char === "'" || char === '"' || escapeString) {
      const quote = escapeString ? "'" : char;
      let end = i + (escapeString ? 2 : 1);
      let closed = false;
      while (end < sql.length) {
        if (escapeString && sql[end] === '\\' && end + 1 < sql.length) {
          end += 2;
        } else if (sql[end] === quote) {
          if (sql[end + 1] === quote) {
            end += 2;
          } else {
            end++;
            closed = true;
            break;
          }
        } else {
          end++;
        }
      }
      yield { kind: quote === '"' ? 'identifier' : 'string', from: i, to: end, closed };
      i = end;
    } else if (char === '$' && boundary) {
      const tag = DOLLAR_QUOTE.exec(sql.slice(i))?.[0];
      if (!tag) {
        i++;
        continue;
      }
      const end = sql.indexOf(tag, i + tag.length);
      const to = end < 0 ? sql.length : end + tag.length;
      yield { kind: 'string', from: i, to, closed: end >= 0 };
      i = to;
    } else if (char === '-' && next === '-') {
      let end = i + 2;
      while (end < sql.length && sql[end] !== '\n' && sql[end] !== '\r') end++;
      yield { kind: 'comment', from: i, to: end, closed: true };
      i = end;
    } else if (char === '/' && next === '*') {
      let end = i + 2;
      let depth = 1;
      while (end < sql.length && depth > 0) {
        if (sql.startsWith('/*', end)) {
          depth++;
          end += 2;
        } else if (sql.startsWith('*/', end)) {
          depth--;
          end += 2;
        } else {
          end++;
        }
      }
      yield { kind: 'comment', from: i, to: end, closed: depth === 0 };
      i = end;
    } else {
      if (char === ';') yield { kind: 'statement-end', from: i, to: i + 1, closed: true };
      i++;
    }
  }
}
