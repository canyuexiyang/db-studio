const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const hexByte = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, '0'));

export type RedisByteEncoding = 'text' | 'hex';

export function redisHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => hexByte[byte]).join('');
}

export function showRedisBytes(bytes: Uint8Array): { encoding: RedisByteEncoding; text: string } {
  try {
    const text = decoder.decode(bytes);
    // 文本输入框会归一化 CR，控制字节统一使用十六进制，确保草稿能原样写回。
    if (!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) return { encoding: 'text', text };
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  return { encoding: 'hex', text: redisHex(bytes) };
}

export function readRedisBytes(text: string, encoding: RedisByteEncoding): Uint8Array<ArrayBuffer> {
  if (encoding === 'text') return encoder.encode(text);
  const hex = text.replace(/\s/gu, '');
  if (hex.length % 2 !== 0 || /[^0-9a-f]/iu.test(hex)) throw new Error('请输入完整的十六进制字节，每字节两位');
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

export function redisByteLabel(bytes: Uint8Array): string {
  const { encoding, text } = showRedisBytes(bytes);
  if (encoding === 'hex') return `0x${text}`;
  return text.length ? text : '（空字节）';
}

export function mergeRedisKeys<T extends { key: Uint8Array }>(previous: T[], next: T[]): T[] {
  const keys = new Map(previous.map((item) => [redisHex(item.key), item]));
  for (const item of next) keys.set(redisHex(item.key), item);
  return [...keys.values()];
}

export function compareRedisBytes(left: Uint8Array, right: Uint8Array): number {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return left.length - right.length;
}

/** 一行一条。空格参数可用 JSON 双引号，原始字节用不带引号的 hex:。 */
export function parseRedisCommand(input: string): { command: string; args: (string | Uint8Array<ArrayBuffer>)[] } {
  if (/[\r\n]/u.test(input)) throw new Error('一次只允许执行一条命令');
  const line = input.trim();
  const head = /^[a-z]+(?=\s|$)/iu.exec(line);
  if (!head) throw new Error('请输入 Redis 命令');
  const args: (string | Uint8Array<ArrayBuffer>)[] = [];
  let rest = line.slice(head[0].length).trimStart();
  while (rest) {
    const token = /^(?:"(?:[^"\\]|\\.)*"|[^\s"]+)(?=\s|$)/u.exec(rest)?.[0];
    if (!token) throw new Error('请用双引号包住含空格的参数');
    args.push(token.startsWith('"') ? JSON.parse(token) as string
      : token.startsWith('hex:') ? readRedisBytes(token.slice(4), 'hex') : token);
    rest = rest.slice(token.length).trimStart();
  }
  return { command: head[0].toUpperCase(), args };
}

export function redisContainsBytes(bytes: Uint8Array, needle: Uint8Array): boolean {
  for (let start = 0; start <= bytes.length - needle.length; start++) {
    let count = 0;
    while (count < needle.length && bytes[start + count] === needle[count]) count++;
    if (count === needle.length) return true;
  }
  return false;
}
