import { filterValueError } from '@dbstudio/core-filter';
import { compareBytes } from './demoPgBytea';
import { compareDemoNumbers, parseDemoNumber } from './demoPgNumber';

// PostgreSQL 的根标量比根空数组大，嵌套空数组仍按普通数组排序。JSON null 与 SQL NULL 分开。
const rank = { emptyRoot: 0, null: 1, text: 2, number: 3, false: 4, true: 5, array: 6, object: 7 };
type Jsonb =
  | { kind: 'emptyRoot' | 'null' | 'false' | 'true' }
  | { kind: 'text'; bytes: Uint8Array }
  | { kind: 'number'; number: ReturnType<typeof parseDemoNumber> }
  | { kind: 'array' | 'object'; items: Jsonb[] };
const utf8 = new TextEncoder();

function invalid(): never {
  throw new Error('PostgreSQL 演示 jsonb 输入无效，请检查格式、字符和数值范围');
}

function tooLarge(): never {
  throw new Error('PostgreSQL 演示 jsonb 输入过大或嵌套过深，请精简后重试');
}

/** 逐项读原文，避免 JSON.parse 整个对象时丢失数字精度及重复键中被覆盖的非法值。 */
export function parseDemoJsonb(text: string): Jsonb {
  // 限制演示端同步解析、排序和递归的开销，不影响数据库查询。
  if (text.length > 2 * 1024 * 1024) tooLarge();
  if (filterValueError(text, true)) invalid();
  let pos = 0, nodes = 0;
  const number = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

  function skipSpace() {
    while (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\r' || text[pos] === '\n') pos++;
  }

  function take(char: string): boolean {
    skipSpace();
    if (text[pos] !== char) return false;
    pos++;
    return true;
  }

  function readString(): string {
    if (!take('"')) return invalid();
    const start = pos - 1;
    while (pos < text.length) {
      const ch = text[pos++];
      if (ch === '\\') pos++;
      else if (ch === '"') {
        let value: string;
        try { value = JSON.parse(text.slice(start, pos)); } catch { return invalid(); }
        // \u 转义解码后再次检查 NUL 及未配对代理项，键也遵守相同规则。
        if (filterValueError(value, true)) invalid();
        return value;
      }
    }
    return invalid();
  }

  function read(depth: number): Jsonb {
    if (depth > 256 || ++nodes > 65_536) tooLarge();
    if (take('[')) {
      const items: Jsonb[] = [];
      if (take(']')) return depth === 0 ? { kind: 'emptyRoot' } : { kind: 'array', items };
      do { items.push(read(depth + 1)); } while (take(','));
      if (!take(']')) invalid();
      return { kind: 'array', items };
    }
    if (take('{')) {
      const items: Jsonb[] = [];
      if (take('}')) return { kind: 'object', items };
      // Map 保证 __proto__ 等键也是普通数据。先检查值，再替换同名键。
      const members = new Map<string, Jsonb>();
      do {
        const key = readString();
        if (!take(':')) invalid();
        members.set(key, read(depth + 1));
      } while (take(','));
      if (!take('}')) invalid();
      // 对象内部按键的字节长度、字节序归位，跨对象比较时逐项比较键和值。
      const entries = Array.from(members, ([key, value]) => ({ bytes: utf8.encode(key), value }));
      entries.sort((a, b) => a.bytes.length - b.bytes.length || compareBytes(a.bytes, b.bytes));
      for (const { bytes, value } of entries) items.push({ kind: 'text', bytes }, value);
      return { kind: 'object', items };
    }
    if (text[pos] === '"') return { kind: 'text', bytes: utf8.encode(readString()) };
    for (const kind of ['null', 'true', 'false'] as const) {
      if (text.startsWith(kind, pos)) {
        pos += kind.length;
        return { kind };
      }
    }
    number.lastIndex = pos;
    const match = number.exec(text);
    if (!match) return invalid();
    pos = number.lastIndex;
    try { return { kind: 'number', number: parseDemoNumber(match[0], 1700) }; } catch { return invalid(); }
  }

  const result = read(0);
  skipSpace();
  if (pos !== text.length) invalid();
  return result;
}

export function compareDemoJsonb(a: Jsonb, b: Jsonb): number {
  if (a.kind !== b.kind) return rank[a.kind] - rank[b.kind];
  if (a.kind === 'text' && b.kind === 'text') return compareBytes(a.bytes, b.bytes);
  if (a.kind === 'number' && b.kind === 'number') return compareDemoNumbers(a.number, b.number);
  if ('items' in a && 'items' in b) {
    if (a.items.length !== b.items.length) return a.items.length - b.items.length;
    for (let i = 0; i < a.items.length; i++) {
      const order = compareDemoJsonb(a.items[i], b.items[i]);
      if (order) return order;
    }
  }
  return 0;
}
