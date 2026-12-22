/** MySQL 的双减号必须紧跟空白、控制字符或文本结束。2--1 仍是减法。 */
export function startsDashComment(sql: string, at: number): boolean {
  if (sql[at] !== '-' || sql[at + 1] !== '-') return false;
  const code = sql.charCodeAt(at + 2);
  return at + 2 === sql.length || code <= 32 || code === 127;
}
