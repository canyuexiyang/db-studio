'use strict';

const { readFileSync } = require('node:fs');
const {
  sniffEncoding, decodeBytes, utf8BomLength,
} = require('@dbstudio/core-import');
const { JSON_MAX_BYTES, importFileExtension, readJsonRows, xlsxCellText, readXlsxWorkbookRows } = require('./import-file.cjs');
const { openDelimitedReader, PREVIEW_BYTES } = require('./import-delimited.cjs');
const { assertUnchanged, openSource, readFailure, sourceStream } = require('./import-source.cjs');

const port = process.parentPort;

async function preview(request) {
  const ext = importFileExtension(request.filePath);
  const source = openSource(request.filePath);
  try {
    // 内容与版本必须来自同一描述符，采样结束后再确认路径仍然指向它。
    const sample = await readPreview(request, ext, source);
    assertUnchanged(source);
    return { ...sample, sourceVersion: source.version };
  } catch (error) {
    throw readFailure(error, source);
  } finally {
    source.close();
  }
}

async function readPreview({ filePath, maxRows, encoding: requestedEncoding, delimiter: requestedDelimiter }, ext, source) {
  if (ext === '.xlsx') {
    const ExcelJS = require('exceljs');
    const stream = sourceStream(source);
    const workbook = new ExcelJS.stream.xlsx.WorkbookReader(stream, { sharedStrings: 'cache', styles: 'cache' });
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
      rows = await readXlsxWorkbookRows(sourceStream(source), maxRows);
    } finally {
      stream.destroy();
    }
    return { rows, delimiter: ',', format: 'xlsx', encoding: 'utf8', bom: false };
  }

  if (ext === '.json') {
    if (source.size > JSON_MAX_BYTES) throw new Error('JSON 文件超过 100MB，暂不支持导入（请先拆分文件）');
    const bytes = readFileSync(source.fd);
    const encoding = requestedEncoding ?? sniffEncoding(bytes);
    const text = decodeBytes(bytes, encoding);
    const { keys, values } = readJsonRows(text, maxRows);
    return { rows: [keys, ...values], delimiter: ',', format: 'json', encoding, bom: utf8BomLength(bytes) > 0 };
  }
  const input = await openDelimitedReader(filePath, { source, encoding: requestedEncoding, delimiter: requestedDelimiter, preview: true });
  const rows = [];
  for await (const row of input.rows) {
    rows.push(row);
    if (rows.length >= maxRows) break;
  }
  // 字节按块读取，最后一块里也可能先取够行数。文件恰好等于上限时仍按正常 EOF 处理。
  const capped = rows.length < maxRows && input.bytesRead === PREVIEW_BYTES && input.totalBytes > PREVIEW_BYTES;
  if (!rows.length && input.totalBytes > input.bytesRead) {
    if (capped) throw new Error(`前 ${PREVIEW_BYTES / 1024 / 1024} MiB 没有完整的 CSV 或 TSV 记录，请缩短首条记录后重新选择文件。`);
    throw new Error('预览范围内没有完整的 CSV 或 TSV 记录');
  }
  return {
    rows, delimiter: input.delimiter, format: ext === '.tsv' ? 'tsv' : 'csv', encoding: input.encoding, bom: input.bom,
    ...(capped ? { byteLimit: PREVIEW_BYTES } : {}),
  };
}

port.once('message', ({ data }) => {
  void preview(data).then(
    (result) => port.postMessage({ preview: result }),
    (error) => port.postMessage({ error: error instanceof Error ? error.message : String(error), code: error.code }),
  );
});
