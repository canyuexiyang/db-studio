'use strict';

const { readFile, stat } = require('node:fs/promises');
const { extname } = require('node:path');
const {
  sniffEncoding, decodeBytes, utf8BomLength,
} = require('@dbstudio/core-import');
const { JSON_MAX_BYTES, readJsonRows, xlsxCellText, readXlsxWorkbookRows } = require('./import-file.cjs');
const { openDelimitedReader } = require('./import-delimited.cjs');

const port = process.parentPort;

async function preview({ filePath, maxRows, encoding: requestedEncoding, delimiter: requestedDelimiter }) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.xlsx' || ext === '.xls') {
    const ExcelJS = require('exceljs');
    const workbook = new ExcelJS.stream.xlsx.WorkbookReader(filePath, { sharedStrings: 'cache', styles: 'cache' });
    let rows = [];
    try {
      for await (const sheet of workbook) {
        for await (const row of sheet) {
          if (!row.hasValues) continue;
          const values = [];
          row.eachCell({ includeEmpty: true }, (cell) => values.push(xlsxCellText(cell.value)));
          if (values.length) rows.push(values);
          if (rows.length >= maxRows) break;
        }
        break;
      }
    } catch (error) {
      // ExcelJS 4.4 的流式读取器会在部分有效文件中先读到工作表，再读到 workbook.xml。
      if (workbook.model || !(error instanceof TypeError) || error.message !== "Cannot read properties of undefined (reading 'sheets')") throw error;
      rows = await readXlsxWorkbookRows(filePath, maxRows);
    }
    return { rows, delimiter: ',', format: 'xlsx', encoding: 'utf8', bom: false };
  }

  if (ext === '.json') {
    if ((await stat(filePath)).size > JSON_MAX_BYTES) throw new Error('JSON 文件超过 100MB，暂不支持导入（请先拆分文件）');
    const bytes = await readFile(filePath);
    const encoding = requestedEncoding ?? sniffEncoding(bytes);
    const text = decodeBytes(bytes, encoding);
    const { keys, values } = readJsonRows(text, maxRows);
    return { rows: [keys, ...values], delimiter: ',', format: 'json', encoding, bom: utf8BomLength(bytes) > 0 };
  }
  const input = await openDelimitedReader(filePath, { encoding: requestedEncoding, delimiter: requestedDelimiter, preview: true });
  const rows = [];
  for await (const row of input.rows) {
    rows.push(row);
    if (rows.length >= maxRows) break;
  }
  if (!rows.length && input.totalBytes > input.bytesRead) throw new Error('预览范围内没有完整的 CSV 或 TSV 记录');
  return { rows, delimiter: input.delimiter, format: ext === '.tsv' ? 'tsv' : 'csv', encoding: input.encoding, bom: input.bom };
}

port.once('message', ({ data }) => {
  void preview(data).then(
    (result) => port.postMessage({ preview: result }),
    (error) => port.postMessage({ error: error instanceof Error ? error.message : String(error) }),
  );
});
