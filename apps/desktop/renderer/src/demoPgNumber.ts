// 演示目录的两种数字类型。numeric 不能经由 JS Number 比较。
export type DemoNumberOid = 23 | 1700;

interface PgNumber {
  // PostgreSQL 将 NaN 视为彼此相等，并排在正无穷之后。
  rank: number; // -2 负无穷，-1 负数，0 零，1 正数，2 正无穷，3 NaN
  point: number; // 相对于首个非零数字的小数点位置
  digits: string;
}

const maxWholeDigits = 131072;
const maxScale = 16383;

function invalid(oid: DemoNumberOid): never {
  throw new Error(`PostgreSQL 演示筛选值不符合 ${oid === 23 ? 'integer' : 'numeric'} 格式或超出范围`);
}

// PostgreSQL 16 的十六、八、二进制整数均允许在前缀后和数字之间插入单个下划线。
function radixInteger(token: string, oid: DemoNumberOid): string {
  const prefix = token.slice(0, 2).toLowerCase();
  const body = token.slice(2);
  const [base, invalidDigit] = prefix === '0x' ? [16, /[^\da-f_]/i] as const
    : prefix === '0o' ? [8, /[^0-7_]/] as const : [2, /[^01_]/] as const;
  if (!body || body.endsWith('_') || body.includes('__') || invalidDigit.test(body)) invalid(oid);
  const significant = body.replaceAll('_', '').replace(/^0+/, '');
  // 先限位数再做进制转换，避免为越界的大整数构造 BigInt。
  if (significant.length > Math.ceil((oid === 23 ? 10 : maxWholeDigits) / Math.log10(base))) invalid(oid);
  return significant ? BigInt(prefix + significant).toString() : '0';
}

export function parseDemoNumber(raw: string, oid: DemoNumberOid): PgNumber {
  // trim 会额外接受不换行空格等 Unicode 空白，PG 的数值输入只接收 ASCII。
  if (/[^\x00-\x7f]/.test(raw)) invalid(oid);
  const text = raw.trim();
  if (oid === 1700 && /^nan$/i.test(text)) return { rank: 3, point: 0, digits: '' };
  const sign = text.startsWith('-') ? -1 : 1;
  let token = /^[+-]/.test(text) ? text.slice(1) : text;
  if (oid === 1700 && /^inf(?:inity)?$/i.test(token)) return { rank: sign * 2, point: 0, digits: '' };
  if (/^0[xob]/i.test(token)) token = radixInteger(token, oid);
  if (/(?:^|\D)_|_(?!\d)/.test(token)) invalid(oid);
  token = token.replaceAll('_', '');
  if (oid === 23 && (!/^\d+$/.test(token) || Number(token) > (sign > 0 ? 2147483647 : 2147483648))) invalid(oid);

  const parts = /^(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(token);
  if (!parts || (!parts[1] && !parts[2])) invalid(oid);
  const [, whole, fraction = '', power = '0'] = parts;
  const exponent = Number(power);
  // 只移动小数点，不根据指数展开字符串。PG 对零也校验指数和原始小数位数。
  if (Math.abs(exponent) > 1073741823 || fraction.length - exponent > maxScale) invalid(oid);
  const all = whole + fraction;
  const start = all.search(/[1-9]/);
  if (start === -1) return { rank: 0, point: 0, digits: '' };
  const point = whole.length - start + exponent;
  if (point > maxWholeDigits) invalid(oid);
  let end = all.length;
  while (all[end - 1] === '0') end--;
  return { rank: sign, point, digits: all.slice(start, end) };
}

export function compareDemoNumbers(a: PgNumber, b: PgNumber): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.point !== b.point) return (a.point - b.point) * a.rank;
  // 小数点位置相同，去掉末尾零的数字串可直接逐位比较。
  if (a.digits === b.digits) return 0;
  return a.digits < b.digits ? -a.rank : a.rank;
}
