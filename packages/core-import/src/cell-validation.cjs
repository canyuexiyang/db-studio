'use strict';
// 导入预演、独立 worker 和网格共享。不得依赖文件读取、UI 或构建产物。

function baseType(dataType) {
  return (dataType || '').replace(/\(.*\)$/, '').trim().toLowerCase();
}

function isNumericType(dataType) {
  return /^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|bit)$/.test(baseType(dataType));
}

function isIntegerType(dataType) {
  return /^(tinyint|smallint|mediumint|int|integer|bigint)$/.test(baseType(dataType));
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
    if (isNumericType(col.dataType) || isTemporalType(col.dataType) || type === 'bool' || type === 'boolean') {
      return { reasonCode: 'empty', reason: `列 ${col.name} 是 ${type}，不能填空串（请选择 NULL 或填合法值）` };
    }
    return null;
  }

  if (isNumericType(col.dataType)) {
    if (!/^-?\d+(\.\d+)?$/.test(text.trim())) {
      return { reasonCode: 'number', reason: `列 ${col.name} 是 ${type}，但值 "${text}" 不是合法数值` };
    }
    if (isIntegerType(col.dataType) && /\./.test(text.trim())) {
      return { reasonCode: 'integer', reason: `列 ${col.name} 是整数类型 ${type}，不接受小数 "${text}"` };
    }
    return null;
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
