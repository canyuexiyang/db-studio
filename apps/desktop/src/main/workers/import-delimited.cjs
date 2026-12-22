'use strict';

const { createReadStream } = require('node:fs');
const { stat } = require('node:fs/promises');
const { createDelimitedParser, normalizeEncoding, sniffDelimiter, sniffEncoding, utf8BomLength } = require('@dbstudio/core-import');
const { assertUnchanged, sourceStream } = require('./import-source.cjs');

const READ_CHUNK_BYTES = 64 * 1024;
const PREVIEW_BYTES = 4 * 1024 * 1024;

// 文件在两块之间被改写时，断开的字符或引号可能先触发解析错误。
// 只对普通导入核对版本。预览未打开版本源，重试读的是与原路径无关的快照。
function readFailure(error, source) {
  if (source?.version) {
    try {
      assertUnchanged(source);
    } catch (checkError) {
      if (checkError.code === 'SOURCE_CHANGED') return checkError;
    }
  }
  return error;
}

/** 同一条字节流先看前缀再继续消费，既不重新读取前缀，也不等待全文件。 */
async function openDelimitedReader(filePath, {
  encoding: requestedEncoding, delimiter: requestedDelimiter, preview = false, chunkBytes = READ_CHUNK_BYTES, source,
}) {
  const { size: totalBytes } = source ?? await stat(filePath);
  const limited = preview && totalBytes > PREVIEW_BYTES;
  const options = { highWaterMark: chunkBytes, ...(limited ? { end: PREVIEW_BYTES - 1 } : {}) };
  let stream;
  try {
    stream = source ? sourceStream(source, options) : createReadStream(filePath, options);
    const blocks = stream[Symbol.asyncIterator]();
    let part = await blocks.next();
    let first = part.done ? Buffer.alloc(0) : part.value;
    while (!part.done && first.length < 3) {
      part = await blocks.next();
      if (!part.done) first = Buffer.concat([first, part.value]);
    }
    const bom = utf8BomLength(first) > 0;
    const encoding = requestedEncoding == null
      ? sniffEncoding(first, first.length < totalBytes)
      : normalizeEncoding(requestedEncoding);
    const decoder = new TextDecoder(encoding === 'gbk' ? 'gbk' : 'utf-8', { fatal: true, ignoreBOM: true });
    const decode = (bytes, more) => {
      try {
        return decoder.decode(bytes, { stream: more });
      } catch {
        throw new Error(`文件含无效的 ${encoding === 'gbk' ? 'GBK / GB18030' : 'UTF-8'} 字节，请核对导入编码`);
      }
    };
    const firstText = decode(first, true);
    const delimiter = requestedDelimiter || sniffDelimiter(firstText);
    let bytesRead = first.length;

    async function* readRows() {
      try {
        const parser = createDelimitedParser(delimiter);
        yield* parser.push(firstText);
        for await (const bytes of blocks) {
          bytesRead += bytes.length;
          yield* parser.push(decode(bytes, true));
        }
        // 达到预览字节上限时只给完整记录，不把被截断的记录发给映射或 SQL 预演。
        if (!limited) {
          yield* parser.push(decode(undefined, false));
          const final = parser.finish();
          if (final) yield final;
        }
      } catch (error) {
        throw readFailure(error, source);
      } finally {
        stream.destroy();
      }
    }

    return { rows: readRows(), encoding, delimiter, bom, totalBytes, get bytesRead() { return bytesRead; } };
  } catch (error) {
    stream?.destroy();
    throw readFailure(error, source);
  }
}

module.exports = { openDelimitedReader, PREVIEW_BYTES };
