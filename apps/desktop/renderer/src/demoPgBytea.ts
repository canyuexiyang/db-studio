import { filterValueError } from '@dbstudio/core-filter';

const utf8 = new TextEncoder();

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const common = Math.min(a.length, b.length);
  for (let i = 0; i < common; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

function invalid(): never {
  throw new Error('PostgreSQL 演示 bytea 输入无效');
}

function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return invalid();
}

/** 解析 PostgreSQL 参数文本。只有小写 \x 前缀选择十六进制，普通数字仍是 UTF-8 文本。 */
export function parseDemoBytea(text: string): Uint8Array {
  if (filterValueError(text, true)) invalid();
  let used = 0;
  if (text.startsWith('\\x')) {
    const bytes = new Uint8Array(Math.floor((text.length - 2) / 2));
    for (let i = 2; i < text.length; i++) {
      // 仅完整的两位数字之间允许这些空白。缺少低位时 charCodeAt 返回 NaN，同样拒绝。
      const char = text[i];
      if (char === ' ' || char === '\t' || char === '\r' || char === '\n') continue;
      bytes[used++] = hexDigit(text.charCodeAt(i)) * 16 + hexDigit(text.charCodeAt(++i));
    }
    return bytes.subarray(0, used);
  }

  // 传统格式中，双反斜杠表示一个反斜杠，\000 到 \377 表示一个字节。
  // 只在新编码的缓冲区内原地收缩，保留其余 UTF-8 字节。
  const bytes = utf8.encode(text);
  if (!text.includes('\\')) return bytes;
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i++];
    if (byte !== 92) {
      bytes[used++] = byte;
    } else if (bytes[i] === 92) {
      bytes[used++] = bytes[i++];
    } else {
      const a = bytes[i++] - 48, b = bytes[i++] - 48, c = bytes[i++] - 48;
      if (!(a >= 0 && a <= 3 && b >= 0 && b <= 7 && c >= 0 && c <= 7)) invalid();
      bytes[used++] = a * 64 + b * 8 + c;
    }
  }
  return bytes.subarray(0, used);
}
