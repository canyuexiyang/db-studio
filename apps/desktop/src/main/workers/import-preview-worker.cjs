'use strict';

const { readFile, stat } = require('node:fs/promises');
const { extname } = require('node:path');
const {
  stripBom, normalizeJsonRows, jsonCellText, sniffDelimiter,
  parseDelimited, sniffEncoding, decodeBytes, utf8BomLength,
} = require('@dbstudio/core-import');

const port = process.parentPort;
const JSON_MAX_BYTES = 100 * 1024 * 1024;

function xlsxCellText(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().replace('T', ' ').slice(0, 19);
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value.richText)) return value.richText.map((part) => String(part.text ?? '')).join('');
  if (typeof value.text === 'string') return value.text;
  if ('result' in value) return value.result == null ? '' : String(value.result);
  if (value.error) return '';
  return String(value);
}

async function preview({ filePath, maxRows, encoding: requestedEncoding, delimiter: requestedDelimiter }) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.xlsx' || ext === '.xls') {
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.stream.xlsx.WorkbookReader(filePath, { sharedStrings: 'cache', styles: 'cache' });
    const rows = [];
    for await (const sheet of workbook) {
      for await (const row of sheet) {
        const values = [];
        row.eachCell({ includeEmpty: true }, (cell) => values.push(xlsxCellText(cell.value)));
        if (values.length) rows.push(values);
        if (rows.length >= maxRows) break;
      }
      break;
    }
    return { rows, delimiter: ',', format: 'xlsx', encoding: 'utf8', bom: false };
  }

  if (ext === '.json' && (await stat(filePath)).size > JSON_MAX_BYTES) {
    throw new Error('JSON 文件超过 100MB，暂不支持导入（请先拆分文件）');
  }
  const bytes = await readFile(filePath);
  const encoding = requestedEncoding ?? sniffEncoding(bytes);
  const text = decodeBytes(bytes, encoding);
  const bom = utf8BomLength(bytes) > 0;
  if (ext === '.json') {
    const { rows, keys } = normalizeJsonRows(JSON.parse(stripBom(text)));
    const values = rows.slice(0, maxRows).map((row) => keys.map((key) => jsonCellText(row[key])));
    return { rows: [keys, ...values], delimiter: ',', format: 'json', encoding, bom };
  }
  const delimiter = requestedDelimiter || sniffDelimiter(text);
  return { rows: parseDelimited(text, delimiter, maxRows), delimiter, format: ext === '.tsv' ? 'tsv' : 'csv', encoding, bom };
}

port.once('message', ({ data }) => {
  void preview(data).then(
    (result) => port.postMessage({ preview: result }),
    (error) => port.postMessage({ error: error instanceof Error ? error.message : String(error) }),
  );
});
