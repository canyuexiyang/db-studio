'use strict';
// 预演与写入共用规则。渲染层只引入本模块，避免加载文件解析与 SQL 脚本分句器。

// 工作区与安装包都将这两个包放在同级，独立 CJS 也能使用同一份标识符规则。
const { identifierIssue, quoteIdentifier } = require('../../core-sql-ident/src/mysql.cjs');
const { validateValue, exactMySqlNumberKind, compactDecimal } = require('./cell-validation.cjs');

function isNullLiteral(text) {
  return text.toUpperCase() === 'NULL' || text === '\\N';
}

// ---------- 值转录 ----------

/**
 * 0.10.0 P0-03：按「解析为」归一化一个单元格。
 *
 * 这是导入时的字段解析入口：validatePreview / buildInsertBatches 都走这里，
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
  return String(s ?? '').trim().toLowerCase().replace(/^["']|["']$/g, '');
}

function guessMapping(fileHeaders, tableColumns) {
  const notes = [];
  const conflicts = [];
  // 前导空格、引号可以是列名的一部分。先对全表判定规范化是否唯一，
  // 再按源文件次序保留所有原名。缺失的目标名称仍交给标识符校验。
  const available = new Set(tableColumns.map(c => c.name ?? ''));
  const byName = new Map();
  for (const name of available) {
    const key = normName(name);
    byName.set(key, byName.has(key) ? null : name);
  }
  const mapping = fileHeaders.map(h => available.delete(h) ? h : undefined);
  fileHeaders.forEach((h, i) => {
    if (mapping[i] !== undefined) return;
    const name = byName.get(normName(h));
    if (name === undefined) return;
    if (available.delete(name)) {
      mapping[i] = name;
      notes.push(`「${h}」按名称匹配「${name}」`);
    } else {
      mapping[i] = null;
      conflicts.push(`「${h}」${name === null ? '匹配多列' : '目标已占用'}，将被跳过`);
    }
  });

  // 只有完全无候选的文件列才按位置补齐。向导只展示前几项，优先报告冲突。
  const remaining = [...available];
  let next = 0;
  fileHeaders.forEach((h, i) => {
    if (mapping[i] !== undefined) return;
    const name = remaining[next++] ?? null;
    mapping[i] = name;
    notes.push(name === null ? `「${h}」无对应列，将被跳过` : `「${h}」按位置对齐「${name}」`);
  });
  return { mapping, unmatchedTableColumns: remaining.slice(next), notes: conflicts.concat(notes) };
}

// ---------- INSERT 生成 ----------

function usableColumns(mapping, columns) {
  const out = [];
  for (let fi = 0; fi < mapping.length; fi++) {
    const name = mapping[fi];
    if (name === null) continue;
    if (identifierIssue(name)) throw new Error('导入列标识符无效');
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
  // 库名可省略，表名必须单独校验，避免把库名误用作表名。
  const db = database == null || database === '' ? '' : quoteIdentifier(database) + '.';
  const prefix = `INSERT INTO ${db}${quoteIdentifier(tableName)} (${colList}) VALUES `;
  const rowTemplate = '(' + cols.map(() => '?').join(', ') + ')';
  function buildStatement(rows) {
    const placeholders = rows.map(() => rowTemplate).join(', ');
    const params = [];
    for (const v of rows) params.push(...v);
    const statement = {
      sql: prefix + placeholders,
      params,
      rowCount: rows.length,
    };
    if (opts.withPreview === true) {
      // 只给预览用：把参数转成可读字面量。执行路径永远用 `?` 参数绑定。
      const groups = rows.map(row => '(' + row.map(sqlLiteral).join(', ') + ')');
      statement.previewSql = prefix + groups.join(', ') + ';';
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
      const issue = validateValue(value, c.col, 'import', raw);
      if (issue) {
        valid = false;
        onIssue({ fileRow, column: c.col.name, raw: issue.reasonCode === 'unicode' ? '' : raw ?? '', ...issue });
      } else {
        // 冗余字符可能令 MySQL 预处理参数转为浮点数。先校验原值，再化简超长精确数。
        normalized.push(opts.exactMySqlNumbers === true && value?.length > 65 && exactMySqlNumberKind(c.col)
          ? compactDecimal(value) : value);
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
  isNullLiteral,
  normalizeImportCell,
  buildInsertBatches,
  createImportBatchBuilder,
  validatePreview,
  issuesToCsv,
  filterRetryRows,
};
