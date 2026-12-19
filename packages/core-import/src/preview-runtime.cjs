'use strict';
// 预演与写入共用规则。渲染层只引入本模块，避免加载文件解析与 SQL 脚本分句器。

// ---------- 标识符转义（与 core-sql-ident 同规则；独立实现避免 worker 依赖链） ----------

function quoteIdentifier(name) {
  const s = String(name);
  if (/`/.test(s)) throw new Error('非法标识符：' + s);
  return '`' + s + '`';
}

function quoteQualified(parts) {
  return parts.filter((p) => p !== '' && p != null).map(quoteIdentifier).join('.');
}

// ---------- 类型判定（与 core-clipboard validateCellText 同规则的子集） ----------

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

function isNullLiteral(text) {
  return text.toUpperCase() === 'NULL' || text === '\\N';
}

function validateCellText(raw, col, opts) {
  const text = raw == null ? '' : raw;
  if (text === '' && !opts?.emptyAsString) {
    return col.nullable ? null : `列 ${col.name} 不允许为 NULL（NOT NULL），但值为空`;
  }
  return validateImportValue(isNullLiteral(text.trim()) ? null : text, col)?.reason ?? null;
}

function validateImportValue(text, col) {
  if (text === null) return col.nullable ? null : { reasonCode: 'not-null', reason: `列 ${col.name} 不允许为 NULL（NOT NULL）` };
  const type = baseType(col.dataType);
  if (text === '') {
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
    if (max != null && Array.from(text).length > max) {
      return { reasonCode: 'length', reason: `列 ${col.name} 超长：${Array.from(text).length} > ${max} 字符` };
    }
  }

  return null;
}

// ---------- 值转录 ----------

function cellTextToValue(raw) {
  const t = (raw == null ? '' : raw).trim();
  if (t === '') return null; // 空单元格 → NULL（Excel 无法表达 NULL 的现实约定）
  if (isNullLiteral(t)) return null;
  return raw;
}

/**
 * 0.10.0 P0-03：按「解析为」归一化一个单元格。
 *
 * 这是**导入侧**唯一的值变换点：validatePreview / buildInsertBatches 都走这里，
 * 保证「预览校验通过」与「真正写进去的值」同一口径。默认 auto 不做任何变换，
 * 只处理空字段与 NULL 文本，保持 0.7.x 行为。
 */
function normalizeImportCell(raw, parseAs, emptyAsNull, json) {
  if (json && raw == null) return null;
  const text = raw == null ? '' : String(raw);
  const trimmed = text.trim();
  if (json ? text === '' : trimmed === '') return emptyAsNull === false ? '' : null;
  if (!json && isNullLiteral(trimmed)) return null;

  switch (parseAs) {
    case 'text':
      return text;
    case 'number': {
      // 千分位与前后空白是表格软件最常见的导出噪声；其他非法字符保留，让校验报错
      return trimmed.replace(/[,\s]/g, '');
    }
    case 'date': {
      // 只把无歧义的年-月-日分隔符统一成 '-'；DD/MM 与 MM/DD 不猜。
      const m = /^(\d{4})[\/.](\d{1,2})[\/.](\d{1,2})(.*)$/.exec(trimmed);
      if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}${m[4] || ''}`;
      return trimmed;
    }
    case 'boolean': {
      const t = trimmed.toLowerCase();
      if (t === 'true' || t === 'yes' || t === 'y' || t === '1') return '1';
      if (t === 'false' || t === 'no' || t === 'n' || t === '0') return '0';
      return trimmed;
    }
    default:
      return text;
  }
}

// ---------- 列映射 ----------

function normName(s) {
  return (s || '').trim().toLowerCase().replace(/^["']|["']$/g, '');
}

function guessMapping(fileHeaders, tableColumns) {
  const notes = [];
  const used = new Set();
  const mapping = new Array(fileHeaders.length).fill(null);

  const byName = new Map();
  tableColumns.forEach((c, i) => byName.set(normName(c.name), i));

  fileHeaders.forEach((h, fi) => {
    const ti = byName.get(normName(h));
    if (ti !== undefined && !used.has(ti)) {
      mapping[fi] = tableColumns[ti].name;
      used.add(ti);
      if (h !== tableColumns[ti].name) notes.push(`「${h}」按名称匹配到列「${tableColumns[ti].name}」`);
    }
  });

  fileHeaders.forEach((h, fi) => {
    if (mapping[fi] !== null) return;
    for (let ti = 0; ti < tableColumns.length; ti++) {
      if (used.has(ti)) continue;
      mapping[fi] = tableColumns[ti].name;
      used.add(ti);
      notes.push(`「${h}」无同名列，按位置对齐到「${tableColumns[ti].name}」`);
      break;
    }
    if (mapping[fi] === null) notes.push(`文件列「${h}」无表列可对齐，将被跳过`);
  });

  const unmatchedTableColumns = tableColumns
    .map((c, i) => (used.has(i) ? null : c.name))
    .filter((n) => n !== null);

  return { mapping, unmatchedTableColumns, notes };
}

// ---------- INSERT 生成 ----------

function usableColumns(mapping, columns) {
  const out = [];
  for (let fi = 0; fi < mapping.length; fi++) {
    const name = mapping[fi];
    if (!name) continue;
    const col = columns.find((c) => c.name === name);
    if (!col) continue;
    out.push({ fileIdx: fi, col });
  }
  return out;
}

/** 预览用 SQL 字面量（不是执行路径；执行永远走 ? 参数绑定） */
function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  // 本模块须在浏览器和独立 CJS 中加载，不能依赖构建后的 worker 路径。
  // 与 core-export.mysqlTextLiteral 逐项对照，避免预览依赖反斜杠模式。
  const text = String(v);
  if (!/[\\\p{Cc}\u2028\u2029]/u.test(text)) return "'" + text.replaceAll("'", "''") + "'";
  const bytes = new TextEncoder().encode(text);
  const hex = new Uint8Array(bytes.length * 2);
  const digits = '0123456789abcdef';
  for (let i = 0; i < bytes.length; i++) {
    hex[i * 2] = digits.charCodeAt(bytes[i] >> 4);
    hex[i * 2 + 1] = digits.charCodeAt(bytes[i] & 15);
  }
  return "_utf8mb4 X'" + new TextDecoder().decode(hex) + "'";
}

function createImportBatchBuilder(database, tableName, mapping, columns, opts = {}) {
  const cols = usableColumns(mapping, columns);
  // MySQL 每条预处理语句最多绑定 65535 个参数。只按实际写入的列计算，不能拆开一行。
  if (!cols.length || cols.length > 65535) throw new Error('导入列数超出范围');
  const batchSize = Math.min(Math.max(1, Math.floor(Number(opts.batchSize) || 1000)), Math.floor(65535 / cols.length));
  const colList = cols.map((c) => quoteIdentifier(c.col.name)).join(', ');
  const qualified = quoteQualified([database, tableName]);
  const rowTemplate = '(' + cols.map(() => '?').join(', ') + ')';
  function buildStatement(rows) {
    const placeholders = rows.map(() => rowTemplate).join(', ');
    const params = [];
    for (const v of rows) params.push(...v);
    const statement = {
      sql: `INSERT INTO ${qualified} (${colList}) VALUES ${placeholders}`,
      params,
      rowCount: rows.length,
    };
    if (opts.withPreview === true) {
      // 只给预览用：把参数转成可读字面量。执行路径永远用 `?` 参数绑定。
      const groups = [];
      for (let i = 0; i < params.length; i += cols.length) {
        groups.push(`(${params.slice(i, i + cols.length).map(sqlLiteral).join(', ')})`);
      }
      statement.previewSql = `INSERT INTO ${qualified} (${colList}) VALUES ${groups.join(', ')};`;
    }
    return statement;
  }
  return { prepareRow: createRowPreparer(cols, opts), buildStatement, batchSize };
}

function buildInsertBatches(database, tableName, rows, mapping, columns, opts = {}) {
  const { prepareRow, buildStatement, batchSize } = createImportBatchBuilder(database, tableName, mapping, columns, opts);
  const { validValues, invalidRows, invalidRowCount, totalRows } = prepareRows(rows, prepareRow, opts);
  const statements = [];
  for (let start = 0; start < validValues.length; start += batchSize) {
    statements.push(buildStatement(validValues.slice(start, start + batchSize)));
  }

  return {
    statements,
    invalidRows,
    invalidRowCount,
    totalRows,
    insertableRows: validValues.length,
  };
}

// ---------- 预览校验 ----------

function validatePreview(rows, mapping, columns, hasHeader, opts) {
  const options = { ...opts, hasHeader };
  const prepareRow = createRowPreparer(usableColumns(mapping, columns), options);
  const { invalidRows, invalidRowCount } = prepareRows(rows, prepareRow, options);
  return { issues: invalidRows, invalidRowCount };
}

function createRowPreparer(cols, opts) {
  const emptyAsNull = opts.emptyAsNull ?? !opts.json;
  const parsers = Array.isArray(opts.parsers) ? opts.parsers : [];
  return (row, fileRow, onIssue) => {
    let valid = true;
    const normalized = [];
    for (const c of cols) {
      const raw = row[c.fileIdx];
      const value = normalizeImportCell(raw, parsers[c.fileIdx], emptyAsNull, opts.json);
      normalized.push(value);
      const issue = validateImportValue(value, c.col);
      if (issue) {
        valid = false;
        onIssue({ fileRow, column: c.col.name, raw: raw ?? '', ...issue });
      }
    }
    return valid ? normalized : null;
  };
}

function prepareRows(rows, prepareRow, opts) {
  const offset = opts.hasHeader === false ? 0 : 1;
  const totalRows = Math.max(0, rows.length - offset);
  // 重试范围可以为空；只有缺省表示全部行。错误仍报告原始文件行号。
  const retry = opts.retryRows == null ? null : new Set(filterRetryRows(totalRows, opts.retryRows));
  const invalidRows = [];
  let invalidRowCount = 0;
  const validValues = [];
  const collectIssue = (issue) => invalidRows.push(issue);

  for (let index = offset; index < rows.length; index++) {
    if (retry && !retry.has(index - offset)) continue;
    const normalized = prepareRow(rows[index], index + 1, collectIssue);
    if (normalized) validValues.push(normalized);
    else invalidRowCount++;
  }

  return { validValues, invalidRows, invalidRowCount, totalRows };
}

// ---------- 错误行 CSV ----------

function issuesToCsv(issues) {
  const lines = ['file_row,column,reason'];
  for (const i of issues) {
    const esc = (s) => (/[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s);
    lines.push([String(i.fileRow), i.column, i.reason].map(esc).join(','));
  }
  return lines.join('\n');
}

// ---------- E5 失败行重跑 ----------

/**
 * 规整 retryRows：去重 + 升序，越界/非整数丢弃。
 * totalRows 是数据行总数（不含表头）；返回空数组表示没有有效行
 * （worker 侧约定：入参缺省才等于"全部行"，规整后为空按空处理）。
 */
function filterRetryRows(totalRows, retryRows) {
  if (!Array.isArray(retryRows)) return [];
  const set = new Set();
  for (const n of retryRows) {
    // 严格只收整数 number（IPC 类型就是 number[]；字符串数字等脏值一律丢弃，不做隐式转换）
    if (typeof n !== 'number' || !Number.isInteger(n)) continue;
    if (n < 0 || n >= totalRows) continue; // 越界忽略
    set.add(n);
  }
  return Array.from(set).sort((a, b) => a - b);
}

module.exports = {
  guessMapping,
  cellTextToValue,
  normalizeImportCell,
  buildInsertBatches,
  createImportBatchBuilder,
  validatePreview,
  issuesToCsv,
  validateCellText,
  filterRetryRows,
};
