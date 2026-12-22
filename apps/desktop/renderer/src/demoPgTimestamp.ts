function invalid(): never {
  throw new Error('PostgreSQL 演示时间戳无效，请检查日期、时间和时区');
}

// 前推公历。日序从公元 1 年元旦起算，内部用 0 表示公元前 1 年。
const monthStarts = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
function dayNumber(year: number, month: number, day: number): number {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const length = month === 2 && leap ? 29 : (monthStarts[month] ?? 365) - monthStarts[month - 1];
  if (month < 1 || month > 12 || day < 1 || day > length) invalid();
  const y = year - 1;
  return y * 365 + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400)
    + monthStarts[month - 1] + (leap && month > 2 ? 1 : 0) + day - 1;
}

const epoch = dayNumber(1970, 1, 1);
const microsPerDay = 86_400_000_000n;
const earliest = BigInt(dayNumber(-4713, 11, 24) - epoch) * microsPerDay;
const end = BigInt(dayNumber(294277, 1, 1) - epoch) * microsPerDay;

function offsetSeconds(zone: string): number {
  if (!zone || /^(?:z|utc|gmt)$/i.test(zone)) return 0;
  const parts = /^([+-])(\d+)(?::(\d{1,2})(?::(\d{1,2}))?)?$/.exec(zone);
  if (!parts) return invalid();
  let hours = Number(parts[2]), minutes = Number(parts[3] ?? 0);
  const seconds = Number(parts[4] ?? 0);
  // 无冒号且超过两位时，最后两位是分钟。
  if (!parts[3] && parts[2].length > 2) {
    minutes = hours % 100;
    hours = Math.floor(hours / 100);
  }
  if (hours > 15 || minutes > 59 || seconds > 59) invalid();
  return (parts[1] === '-' ? -1 : 1) * (hours * 3600 + minutes * 60 + seconds);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function regionOffset(zone: string, year: number, localSeconds: number): number {
  // 仅接收带斜线的地区名。拒绝 POSIX 规则、歧义简称和系统时区文件路径。
  if (!/^[a-z]+(?:\/[a-z0-9_+-]+)+$/i.test(zone) || /^(?:systemv|posix|right)\//i.test(zone)) invalid();
  if (year < 1970 || year > 9999) {
    throw new Error('PostgreSQL 演示地区时区仅支持 1970 至 9999 年，请改用数字时区偏移');
  }
  const key = zone.toLowerCase();
  let formatter = formatters.get(key);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', { timeZone: key, timeZoneName: 'longOffset' });
    } catch {
      return invalid();
    }
    if (formatters.size >= 64) formatters.delete(formatters.keys().next().value!);
    formatters.set(key, formatter);
  }
  const offsetAt = (utcSeconds: number) => {
    const part = formatter.formatToParts(utcSeconds * 1000).find(p => p.type === 'timeZoneName');
    if (!part?.value.startsWith('GMT')) return invalid();
    return offsetSeconds(part.value.slice(3));
  };
  // 跳变的分界点为「跳变瞬间 + 跳后偏移」。先取次日偏移反推 UTC，再查该瞬间的实际偏移，
  // 缺口会落到跳前，重叠会落到跳后。不假设拨钟一小时，也适用于整日跳过。
  return offsetAt(localSeconds - offsetAt(localSeconds + 86_400));
}

function fractionMicros(fraction: string): number {
  // PostgreSQL 16 将小数秒转成双精度后乘一百万，恰好半微秒时舍入到偶数。
  const scaled = Number('0' + fraction) * 1_000_000;
  const floor = Math.floor(scaled);
  return scaled - floor === 0.5 ? floor + floor % 2 : Math.round(scaled);
}

/** 演示支持 ISO 年月日、时分秒、固定偏移、地区时区与特殊常量。无时区按 UTC。 */
export function parseDemoTimestamp(text: string): bigint {
  // 先限定演示支持的 ASCII 输入，避免 trim 和 \s 将不换行空格、全角空格或 BOM 误当成分隔符。
  if (/[^\x09-\x0d\x20-\x7e]/.test(text)) invalid();
  const value = text.trim();
  if (/^epoch$/i.test(value)) return 0n;
  if (/^[+-]?infinity$/i.test(value)) return value[0] === '-' ? earliest - 1n : end;
  const date = /^(\d{3,6})-(\d{1,2})-(\d{1,2})/.exec(value) ?? /^(\d{4})(\d{2})(\d{2})/.exec(value);
  if (!date || Number(date[1]) === 0) return invalid();
  const bc = / BC$/i.test(value);
  const year = bc ? 1 - Number(date[1]) : Number(date[1]);
  const days = dayNumber(year, Number(date[2]), Number(date[3])) - epoch;
  const tail = value.slice(date[0].length, bc ? -3 : undefined);
  if (tail.startsWith('-')) invalid();
  const time = /^(?:t|\s+)(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?(\.\d*)?/i.exec(tail)
    ?? /^(?:t|\s+)(\d{2})(\d{2})(\d{2})(\.\d*)?/i.exec(tail);
  const zone = tail.slice(time?.[0].length ?? 0).trim();
  // PostgreSQL 16 的日期解析缓冲区共 153 字节。各字段包含结束符，T 单独占一个字段，空白不占用。
  const dateSize = date[0].length + 1;
  const timeSize = time ? time[0].trimStart().length + 1 + (/^t/i.test(tail) ? 1 : 0) : 0;
  if (dateSize + timeSize + (zone ? zone.length + 1 : 0) + (bc ? 3 : 0) > 153) invalid();
  let wholeSeconds = 0, micros = 0;
  if (time) {
    let hours = Number(time[1]), minutes = Number(time[2]), seconds = Number(time[3] ?? 0);
    // 两段时间后跟小数时，PostgreSQL 将其解释为分、秒。
    if (!time[3] && time[4]) [hours, minutes, seconds] = [0, hours, minutes];
    if (hours > 24 || minutes > 59 || seconds > 60) invalid();
    // 与 PostgreSQL 一样，用输入的整秒判断时区。秒 60 会进位，小数舍入进位不参与选择偏移。
    wholeSeconds = hours * 3600 + minutes * 60 + seconds;
    micros = wholeSeconds * 1_000_000 + fractionMicros(time[4] ?? '');
    // 允许 24:00、秒 60 与舍入进位，但本地时刻不能晚于次日零点。
    if (micros > 86_400_000_000) invalid();
  }
  const offset = zone.includes('/') ? regionOffset(zone, year, days * 86_400 + wholeSeconds) : offsetSeconds(zone);
  // 日内微秒可安全使用整数，合并日期时必须用 bigint，范围则在折算 UTC 后检查。
  const instant = BigInt(days) * microsPerDay + BigInt(micros - offset * 1_000_000);
  if (instant < earliest || instant >= end) invalid();
  return instant;
}

export function compareDemoTimestamps(a: bigint, b: bigint): number {
  return a === b ? 0 : a < b ? -1 : 1;
}
