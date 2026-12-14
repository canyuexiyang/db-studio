const trivia = String.raw`(?:\s|\/\*(?!\!)[\s\S]*?\*\/|--(?=\s)[^\n]*(?:\n|$)|#[^\n]*(?:\n|$))*`;
const useSql = new RegExp('^' + trivia + 'USE\\s+(?:`((?:[^`]|``)+)`|([^`;\\s]+))' + trivia + ';?' + trivia + '$', 'i');

/** 从独立且已执行成功的 USE 读取数据库标识符。 */
export function databaseSelectedByUse(sql: string): string | null {
  const match = useSql.exec(sql);
  return match ? match[1]?.replaceAll('``', '`') ?? match[2] : null;
}
