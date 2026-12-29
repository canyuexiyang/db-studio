'use strict';
// 导入预演、独立 worker 和网格共享。不得依赖文件读取、UI 或构建产物。

// 只解析完整声明，不从 enum 候选项等文字中截取类型名。
const INTEGER_DECL = /^(tinyint|smallint|mediumint|int|integer|bigint)\b(?:\s*\(\s*\d+\s*\))?(?:\s*(?:unsigned|signed)\b)?(?:\s*zerofill)?$/;
const SCALED_DECL = /^(decimal|numeric|float|double|real)\b(?:\s*\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\))?(?:\s*(?:unsigned|signed)\b)?(?:\s*zerofill)?$/i;
const UNSIGNED = /\b(?:unsigned|zerofill)\b/i;

function baseType(dataType) {
  const declaration = (dataType || '').trim().toLowerCase();
  return INTEGER_DECL.exec(declaration)?.[1] ?? SCALED_DECL.exec(declaration)?.[1] ?? declaration.replace(/\([\s\S]*\)$/, '').trim();
}

function isNumericType(dataType) {
  return /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit)$/.test(baseType(dataType));
}

function isIntegerType(dataType) {
  return /^(tinyint|smallint|mediumint|int|integer|bigint)$/.test(baseType(dataType));
}

function exactMySqlNumberKind(col) {
  if (col.postgres) return null;
  const type = baseType(col.dataType);
  if (isIntegerType(type)) return 'integer';
  return type === 'decimal' || type === 'numeric' ? 'decimal' : null;
}

/** 仅供各入口按各自语法核对后的十进制数使用。保留全部有效位，不经浮点数。 */
function compactDecimal(text) {
  const [digits, fraction = ''] = text.trim().split('.');
  const whole = digits.replace(/^[+-]?0*/, '') || '0';
  // 从末位倒走，避免长串零后接非零数位时正则反复回扫。
  let end = fraction.length;
  while (end && fraction[end - 1] === '0') end--;
  const sign = digits.startsWith('-') && (whole !== '0' || end > 0) ? '-' : '';
  return sign + whole + (end ? '.' + fraction.slice(0, end) : '');
}

// 负下界的绝对值、有符号上界、无符号上界。INTEGER 是 INT 的别名。
const INTEGER_LIMITS = {
  tinyint: ['128', '127', '255'],
  smallint: ['32768', '32767', '65535'],
  mediumint: ['8388608', '8388607', '16777215'],
  int: ['2147483648', '2147483647', '4294967295'],
  bigint: ['9223372036854775808', '9223372036854775807', '18446744073709551615'],
};

function integerRangeIssue(text, col, type) {
  // 已确认是十进制整数。跳过符号和前导零后，至多比较 20 个数字，无需转换为 Number 或 BigInt。
  const negative = text.startsWith('-');
  let start = negative ? 1 : 0;
  while (text[start] === '0') start++;
  if (start === text.length) return null; // -0 对无符号列也是零
  const unsigned = UNSIGNED.test(col.dataType);
  const [lower, upper, unsignedMax] = INTEGER_LIMITS[type === 'integer' ? 'int' : type];
  const max = unsigned ? unsignedMax : upper;
  const limit = negative ? (unsigned ? '0' : lower) : max;
  const size = text.length - start;
  if (size < limit.length || (size === limit.length && text.slice(start) <= limit)) return null;
  const min = unsigned ? '0' : '-' + lower;
  return {
    reasonCode: 'range',
    reason: `列 ${col.name} 超出 ${type}${unsigned ? ' unsigned' : ''} 范围，请输入 ${min} 至 ${max} 的整数`,
  };
}

/** 只计数，不转换原值。整数前导零和小数尾零均不占用有效位。 */
function decimalIssue(text, col) {
  const declaration = SCALED_DECL.exec(col.dataType.trim());
  if (!declaration) return null;
  const negative = text.startsWith('-');
  const dot = text.indexOf('.');
  const integerEnd = dot < 0 ? text.length : dot;
  let start = negative ? 1 : 0;
  while (text[start] === '0') start++;
  let end = text.length;
  if (dot >= 0) while (text[end - 1] === '0') end--;
  const whole = integerEnd - start;
  const fraction = dot < 0 ? 0 : end - dot - 1;
  if (negative && (whole || fraction) && UNSIGNED.test(col.dataType)) {
    return { reasonCode: 'decimal', reason: `列 ${col.name} 是无符号定点数，请输入非负数` };
  }
  // 未声明精度时没有可靠的位数限制。DECIMAL(p) 的小数位数为零。
  if (!declaration[2]) return null;
  const precision = Number(declaration[2]);
  const scale = Number(declaration[3] ?? 0);
  if (whole > precision - scale || fraction > scale) {
    return {
      reasonCode: 'decimal',
      reason: `列 ${col.name} 超出定点数精度，整数部分最多 ${precision - scale} 位，小数部分最多 ${scale} 位`,
    };
  }
  return null;
}

function isTemporalType(dataType) {
  return /^(date|datetime|timestamp|time|year)$/.test(baseType(dataType));
}

// COLUMN_TYPE 中的逗号可能属于值。只接受完整的引号列表，语法不明时不给部分选项。
// SET 仅供多选下拉，不能按 ENUM 的单值规则限制 SET 的写入。
function enumValues(dataType, includeSet = false) {
  const declaration = (dataType || '').trim();
  const head = /^(enum|set)\s*\(/i.exec(declaration);
  if (!head || (!includeSet && head[1].toLowerCase() === 'set')) return [];
  const values = [];
  let i = head[0].length;
  while (i < declaration.length) {
    while (/\s/.test(declaration[i])) i++;
    const quote = declaration[i++];
    if (quote !== "'" && quote !== '"') return [];
    let value = '';
    while (i < declaration.length) {
      const ch = declaration[i++];
      if (ch === quote && declaration[i] !== quote) break;
      // 引号双写或反斜杠转义，均只解码一次，与网格枚举编辑器一致。
      if (ch === quote || ch === '\\') {
        if (i === declaration.length) return [];
        value += declaration[i++];
      } else {
        value += ch;
      }
    }
    values.push(value);
    while (/\s/.test(declaration[i])) i++;
    const separator = declaration[i++];
    if (separator === ')' && i === declaration.length) return values;
    if (separator !== ',') return [];
  }
  return [];
}

// 按列复用成员集合。声明变化时重新解析，不跨列共享可变数组或保留已卸载的列。
const enumCache = new WeakMap();

function enumIssue(text, col) {
  let entry = enumCache.get(col);
  if (entry?.dataType !== col.dataType) {
    entry = { dataType: col.dataType, values: new Set(enumValues(col.dataType)) };
    enumCache.set(col, entry);
  }
  if (!entry.values.size || entry.values.has(text)) return null;
  const choices = entry.values.size <= 16 ? [...entry.values].join(' / ') : '共 ' + entry.values.size + ' 项，请按枚举定义填写';
  return { reasonCode: 'enum', reason: `列 ${col.name} 是 ENUM，可选值：${choices}` };
}

function charMaxLength(dataType) {
  const m = /\(([^)]+)\)/.exec(dataType || '');
  if (!m) return null;
  const n = Number(m[1].split(',')[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?$/;
const TIME_RE = /^-?(\d{1,3}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?$/;

function validCalendarDate(year, month, day) {
  if (year < 1000 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return day <= days;
}

/** 日期按公历逐项检查，不能用本地 Date 的夏令时和自动进位推断服务器日期。 */
function mysqlTemporalReason(value, col, type) {
  if (type === 'year') {
    if (/^\d{4}$/.test(value) && (value === '0000' || (value >= '1901' && value <= '2155'))) return null;
    return `列 ${col.name} 是 YEAR，请输入 0000 或 1901 至 2155 的四位年份`;
  }

  const duration = type === 'time';
  const match = (duration ? TIME_RE : DATETIME_RE).exec(value);
  if (!match) return `列 ${col.name} 是 ${type}，输入的值不是合法日期时间`;
  if (!duration && !validCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))) {
    return `列 ${col.name} 的日期不存在，请检查年月日`;
  }
  const index = duration ? 1 : 4;
  const hour = Number(match[index] ?? 0);
  const minute = Number(match[index + 1] ?? 0);
  const second = Number(match[index + 2] ?? 0);
  const fraction = match[index + 3] ?? '';
  if (minute > 59 || second > 59) return `列 ${col.name} 的分钟和秒必须在 00 至 59 之间`;
  if (duration) {
    if (hour > 838 || (hour === 838 && minute === 59 && second === 59 && /[1-9]/.test(fraction))) {
      return `列 ${col.name} 的时长超出 -838:59:59 至 838:59:59 的范围`;
    }
  } else if (hour > 23) return `列 ${col.name} 的小时必须在 00 至 23 之间`;

  // Excel 的日期单元格也可能附上零点。非零时间不能写入 DATE 而静默丢失。
  if (type === 'date' && (hour || minute || second || /[1-9]/.test(fraction))) {
    return `列 ${col.name} 是 DATE，请只填写年月日`;
  }
  // MySQL 未声明小数秒位数时为 0。保留无损的末尾零，拒绝需要舍入的输入。
  if (fraction) {
    const precision = Number(/\(\s*(\d+)\s*\)/.exec(col.dataType)?.[1] ?? 0);
    if (/[1-9]/.test(fraction.slice(precision))) return `列 ${col.name} 的小数秒最多保留 ${precision} 位`;
  }
  return null;
}

/**
 * 只校验实际值，不解释 NULL 标记或改写输入。导入时还需核对归一化前的原文，
 * 避免去掉千分位等分隔符后，原本孤立的两个代理码元被意外拼成一个字符。
 */
function validateValue(text, col, source, raw = text) {
  if (/[\ud800-\udfff]/u.test(raw)) {
    return { reasonCode: 'unicode', reason: '含不完整的 Unicode 字符，请修正后重试' };
  }
  if (text === null) return col.nullable ? null : { reasonCode: 'not-null', reason: `列 ${col.name} 不允许为 NULL（NOT NULL）` };
  // 空串也是枚举成员之一。先按列校验，避免对很长的声明逐行转换大小写。
  if (/^\s*enum\s*\(/i.test(col.dataType)) return enumIssue(text, col);
  const type = baseType(col.dataType);
  if (source === 'import' && text === '') {
    // 数值、日期和布尔列拒绝空串，避免 MySQL 静默转换为 0。
    if (isNumericType(type) || isTemporalType(type) || type === 'bool' || type === 'boolean') {
      return { reasonCode: 'empty', reason: `列 ${col.name} 是 ${type}，不能填空串（请选择 NULL 或填合法值）` };
    }
    return null;
  }

  if (isNumericType(type)) {
    // 只放过 MySQL 能识别的首尾 ASCII 空白。显式“数字”转换已在导入时完成。
    // 至少一个数字隔开两侧空白，避免长空白串反复回扫。PostgreSQL 沿用原来的 trim。
    const trimmed = /^[\t-\r ]*(-?\d+(?:\.\d+)?)[\t-\r ]*$/.exec(col.postgres ? text.trim() : text)?.[1];
    const integer = isIntegerType(type);
    const decimal = type === 'decimal' || type === 'numeric';
    if (!trimmed) {
      const sample = text.length > 64 && (!col.postgres || integer || decimal) ? '' : ` "${text}" `;
      return { reasonCode: 'number', reason: `列 ${col.name} 是 ${type}，但值${sample}不是合法数值` };
    }
    if (integer && trimmed.includes('.')) {
      const sample = text.length > 64 ? '' : ` "${text}"`;
      return { reasonCode: 'integer', reason: `列 ${col.name} 是整数类型 ${type}，不接受小数${sample}` };
    }
    if (col.postgres) return null;
    if (integer) return integerRangeIssue(trimmed, col, type);
    return decimal ? decimalIssue(trimmed, col) : null;
  }

  if (isTemporalType(col.dataType)) {
    const value = text.trim();
    // 网格沿用表达式输入约定。导入一律绑定原文，不会执行输入的函数。
    if (source === 'grid' && /^(NOW\(\)|CURRENT_TIMESTAMP(?:\(\))?)$/i.test(value)) return null;
    if (!col.postgres) {
      const reason = mysqlTemporalReason(value, col, type);
      return reason ? { reasonCode: 'datetime', reason } : null;
    }
    // PostgreSQL 沿用原有的日期格式与范围。
    const m = DATETIME_RE.exec(value);
    if (!m) return { reasonCode: 'datetime', reason: `列 ${col.name} 是 ${type}，但值 "${text}" 不是合法日期时间` };
    const [, y, mo, d, h, mi, s] = m;
    const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(h || 0), Number(mi || 0), Number(s || 0));
    if (dt.getFullYear() !== Number(y) || dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) {
      return { reasonCode: 'datetime', reason: `列 ${col.name} 的日期 "${text}" 不存在（如 2026-02-30）` };
    }
  }

  if (/^(char|varchar|text|tinytext|mediumtext|longtext)$/.test(type)) {
    const max = charMaxLength(col.dataType);
    if (max == null) return null;
    const length = Array.from(text).length;
    if (length > max) {
      return { reasonCode: 'length', reason: `列 ${col.name} 超长：${length} > ${max} 字符` };
    }
  }

  return null;
}

module.exports = { baseType, isNumericType, isIntegerType, isTemporalType, enumValues, charMaxLength, validateValue, exactMySqlNumberKind, compactDecimal };
