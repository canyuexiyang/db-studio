'use strict';
// 导入预演、独立 worker 和网格共享。不得依赖文件读取、UI 或构建产物。

// 仅对整型识别显示宽度与修饰符。不能从 enum 候选项等其他声明中截取类型名。
const INTEGER_DECL = /^(tinyint|smallint|mediumint|int|integer|bigint)\b(?:\s*\(\s*\d+\s*\))?(?:\s*(?:unsigned|signed)\b)?(?:\s*zerofill)?$/;

function baseType(dataType) {
  const declaration = (dataType || '').trim().toLowerCase();
  return INTEGER_DECL.exec(declaration)?.[1] ?? declaration.replace(/\(.*\)$/, '').trim();
}

function isNumericType(dataType) {
  return /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit)$/.test(baseType(dataType));
}

function isIntegerType(dataType) {
  return /^(tinyint|smallint|mediumint|int|integer|bigint)$/.test(baseType(dataType));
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
  const unsigned = /\b(?:unsigned|zerofill)\b/i.test(col.dataType);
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

function isTemporalType(dataType) {
  return /^(date|datetime|timestamp|time|year)$/.test(baseType(dataType));
}

function enumValues(dataType) {
  const m = /^enum\((.*)\)$/i.exec((dataType || '').trim());
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => s.trim().replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1'))
    .filter((s) => s.length > 0);
}

function charMaxLength(dataType) {
  const m = /\(([^)]+)\)/.exec(dataType || '');
  if (!m) return null;
  const n = Number(m[1].split(',')[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?$/;

/**
 * 只校验实际值，不解释 NULL 标记或改写输入。导入时还需核对归一化前的原文，
 * 避免去掉千分位等分隔符后，原本孤立的两个代理码元被意外拼成一个字符。
 */
function validateValue(text, col, source, raw = text) {
  if (/[\ud800-\udfff]/u.test(raw)) {
    return { reasonCode: 'unicode', reason: '含不完整的 Unicode 字符，请修正后重试' };
  }
  if (text === null) return col.nullable ? null : { reasonCode: 'not-null', reason: `列 ${col.name} 不允许为 NULL（NOT NULL）` };
  const type = baseType(col.dataType);
  if (source === 'import' && text === '') {
    // 数值、日期和布尔列拒绝空串，避免 MySQL 静默转换为 0。
    if (isNumericType(type) || isTemporalType(type) || type === 'bool' || type === 'boolean') {
      return { reasonCode: 'empty', reason: `列 ${col.name} 是 ${type}，不能填空串（请选择 NULL 或填合法值）` };
    }
    return null;
  }

  if (isNumericType(type)) {
    const trimmed = text.trim();
    const integer = isIntegerType(type);
    if (!/^-?\d+(\.\d+)?$/.test(trimmed)) {
      const sample = integer && text.length > 64 ? '' : ` "${text}" `;
      return { reasonCode: 'number', reason: `列 ${col.name} 是 ${type}，但值${sample}不是合法数值` };
    }
    if (integer && trimmed.includes('.')) {
      const sample = text.length > 64 ? '' : ` "${text}"`;
      return { reasonCode: 'integer', reason: `列 ${col.name} 是整数类型 ${type}，不接受小数${sample}` };
    }
    return integer && !col.postgres ? integerRangeIssue(trimmed, col, type) : null;
  }

  if (isTemporalType(col.dataType)) {
    if (/^(NOW\(\)|CURRENT_TIMESTAMP(?:\(\))?)$/i.test(text.trim())) return null;
    const m = DATETIME_RE.exec(text.trim());
    if (!m) return { reasonCode: 'datetime', reason: `列 ${col.name} 是 ${type}，但值 "${text}" 不是合法日期时间` };
    const [, y, mo, d, h, mi, s] = m;
    const dt = new Date(Number(y), Number(mo) - 1, Number(d), Number(h || 0), Number(mi || 0), Number(s || 0));
    if (dt.getFullYear() !== Number(y) || dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) {
      return { reasonCode: 'datetime', reason: `列 ${col.name} 的日期 "${text}" 不存在（如 2026-02-30）` };
    }
  }

  if (type === 'enum') {
    const vals = enumValues(col.dataType);
    if (vals.length > 0 && !vals.includes(text)) {
      return { reasonCode: 'enum', reason: `列 ${col.name} 是 ENUM，可选值：${vals.join(' / ')}` };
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

module.exports = { baseType, isNumericType, isIntegerType, isTemporalType, enumValues, charMaxLength, validateValue };
