// 先看开头，避免在普通文本和带分隔符的数据中搜索任意一段表格。
// 外层空白不含制表符，否则会吞掉首列或尾列的空值。
const HTML_START = /^[^\S\t]*(?:<(?:html|table|tr)\b|<!doctype\s+html\b|<!--\s*StartFragment\s*-->|Version:\s*\d)/i;

export function mayStartHtmlTable(text: string): boolean {
  return HTML_START.test(text) && /<tr\b/i.test(text);
}

const entities: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&', nbsp: ' ' };
function decodeText(text: string): string {
  // 只处理原始文本节点。解码出的 & 和 < 不再作为实体或标签的开头。
  return text.replace(/&(lt|gt|quot|apos|amp|nbsp|#(?:x[\da-f]+|\d+));/gi, (raw, key: string) => {
    if (key[0] !== '#') return entities[key.toLowerCase()];
    const code = key[1] === 'x' || key[1] === 'X' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return raw;
    return String.fromCodePoint(code);
  });
}

// CF_HTML 的位置按 UTF-8 字节计算。这里只跳过已知头字段，仍要求后面的整个文档结构完整。
const CF_HEADER = /^Version:[ \t]*\d+(?:\.\d+)?\r?\n(?:(?:Start|End)(?:HTML|Fragment|Selection):[ \t]*-?\d+\r?\n|SourceURL:[^\t\r\n]*\r?\n){4,7}/i;

// 从当前位置读一个标签。属性值中的 > 不结束标签，无法闭合时不去后续位置重新试探。
const TAG = /<(\/?)(!doctype|[a-z][\w:-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/iy;
const SKIP_CONTENT = new Map([['head', /<\/head\s*>/ig], ['style', /<\/style\s*>/ig], ['script', /<\/script\s*>/ig]]);
const CHILDREN: Record<string, string[]> = {
  '': ['html', 'table', 'tr'],
  html: ['body', 'table', 'tr'],
  body: ['table', 'tr'],
  table: ['thead', 'tbody', 'tfoot', 'tr'],
  thead: ['tr'], tbody: ['tr'], tfoot: ['tr'],
  tr: ['th', 'td'],
  th: [], td: [],
};

/** 只接受一个完整表格或连续行片段。结构栈深度受上表限制，不解析样式、执行脚本或加载资源。 */
export function readHtmlTable(text: string): string[][] | null {
  if (!text || !mayStartHtmlTable(text)) return null;
  const body = text.replace(/^[^\S\t]+/, '').replace(CF_HEADER, '');
  const rows: string[][] = [];
  const stack: string[] = [];
  let outerFragment = false;
  let finished = false;
  let row: string[] = [];
  let cell: string[] | null = null;
  let i = 0;
  while (i < body.length) {
    const parent = stack.at(-1) ?? '';
    if (body[i] !== '<') {
      const next = body.indexOf('<', i);
      const part = body.slice(i, next === -1 ? body.length : next);
      if (cell) cell.push(decodeText(part));
      else if (part.trim() || (!parent && part.includes('\t'))) return null;
      i += part.length;
      continue;
    }
    if (body.startsWith('<!--', i)) {
      const end = body.indexOf('-->', i + 4);
      if (end === -1) return null;
      if (!parent) {
        const marker = body.slice(i + 4, end).trim().toLowerCase();
        if (marker === 'startfragment' && !outerFragment && !rows.length) outerFragment = true;
        else if (marker === 'endfragment' && outerFragment && rows.length) {
          outerFragment = false;
          finished = true;
        } else return null;
      }
      i = end + 3;
      continue;
    }
    TAG.lastIndex = i;
    const tag = TAG.exec(body);
    if (!tag) return null;
    i = TAG.lastIndex;
    const closing = tag[1] === '/';
    const name = tag[2].toLowerCase();
    if (!Object.hasOwn(CHILDREN, name)) {
      if (!closing) {
        const skip = SKIP_CONTENT.get(name);
        if (skip && parent) {
          skip.lastIndex = i;
          if (!skip.test(body)) return null;
          i = skip.lastIndex;
          continue;
        }
        if (!parent && !rows.length && name === '!doctype') continue;
        if (parent === 'table' && name === 'col') continue;
        if (cell && name === 'br') cell.push('\n');
      }
      if (cell || (parent === 'table' && name === 'colgroup')) continue;
      return null;
    }
    if (closing) {
      if (parent !== name) return null;
      stack.pop();
      if (name === 'table' || name === 'body' || name === 'html') finished = true;
      if (cell) {
        row.push(cell.join(''));
        cell = null;
      } else if (name === 'tr') {
        if (!row.length) return null;
        rows.push(row);
        row = [];
      }
      continue;
    }
    if (finished || !CHILDREN[parent].includes(name)) return null;
    if ((!parent || parent === 'html' || parent === 'body') && rows.length && name !== 'tr') return null;
    if (name === 'td' || name === 'th') cell = [];
    stack.push(name);
  }
  return !stack.length && !outerFragment && rows.length ? rows : null;
}
