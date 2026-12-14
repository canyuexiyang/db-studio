'use strict';

const { extname } = require('node:path');
const { stripBom, normalizeJsonRows, jsonCellText } = require('@dbstudio/core-import');

// JSON.parse 无法流式，先限制文件大小，避免任意大的文件把 worker 内存顶满。
const JSON_MAX_BYTES = 100 * 1024 * 1024;

function decimalSignature(source) {
  const [, sign, whole, fraction = '', exponent = '0'] = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(source);
  const digits = (whole + fraction).replace(/^0+/, '');
  if (digits === '') return sign + '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  return `${sign}${digits.slice(0, end)}e${Number(exponent) - fraction.length + digits.length - end}`;
}

function readJsonRows(text, maxRows = Infinity) {
  const parsed = JSON.parse(stripBom(text), (_key, value, context) => {
    if (typeof value !== 'number') return value;
    const { source } = context;
    const rendered = String(value);
    if (rendered === source) return value;
    // 用十进制有效位核对等价，继续接受 1e2 和 1.0。
    const signature = decimalSignature(source);
    if (Number.isFinite(value) && decimalSignature(rendered) === signature) return value;
    if (/[eE]/.test(source)) {
      const [digits, exponent] = signature.split('e');
      const zeros = Number(exponent);
      // 精确展开可落库的指数整数。限制在 MySQL DECIMAL 的最大精度内，防止超大指数撑爆内存。
      const digitCount = digits.length - (digits.startsWith('-') ? 1 : 0);
      if (zeros >= 0 && digitCount + zeros <= 65) return JSON.rawJSON(digits + '0'.repeat(zeros));
    }
    // 其余发生舍入的数保留源数字，嵌套 JSON 序列化时也保留数字类型。
    return JSON.rawJSON(source);
  });
  const { rows, keys } = normalizeJsonRows(parsed);
  const values = [];
  const count = Math.min(rows.length, maxRows);
  for (let i = 0; i < count; i++) {
    const row = rows[i];
    values.push(keys.map((key) => Object.hasOwn(row, key) ? jsonCellText(row[key]) : null));
  }
  return { keys, values };
}

function xlsxCellText(value) {
  if (value == null) return '';
  // Excel 日期序列表示表内的日历时间。ExcelJS 用 UTC 承载它，不能套本机时区。
  if (value instanceof Date) return value.toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '');
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value.richText)) return value.richText.map((part) => String(part.text ?? '')).join('');
  if (typeof value.text === 'string') return value.text;
  if ('result' in value) return xlsxCellText(value.result);
  if (value.error) return '';
  return String(value);
}

function importFileExtension(filePath) {
  const extension = extname(filePath).toLowerCase();
  if (extension === '.xls') throw new Error('不支持 .xls，请另存为 .xlsx 后再导入');
  return extension;
}

async function readXlsxWorkbookRows(input, maxRows = Infinity) {
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  if (typeof input === 'string') await workbook.xlsx.readFile(input);
  else await workbook.xlsx.read(input);
  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error('Excel 文件里没有工作表');
  const rows = [];
  for (let index = 1; index <= sheet.rowCount && rows.length < maxRows; index++) {
    const row = sheet.findRow(index);
    if (!row?.hasValues) continue;
    const values = [];
    row.eachCell({ includeEmpty: true }, (cell) => values.push(xlsxCellText(cell.value)));
    rows.push(values);
  }
  return rows;
}

module.exports = { JSON_MAX_BYTES, importFileExtension, readJsonRows, xlsxCellText, readXlsxWorkbookRows };
