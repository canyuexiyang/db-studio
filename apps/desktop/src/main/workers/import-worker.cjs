'use strict';
/**
 * 导入 worker（D3）—— utilityProcess 里跑。
 *
 * 输入（parentPort 首条消息）：
 *   { jobId, filePath, format: 'csv'|'tsv'|'xlsx'|'json', delimiter?, encoding?, hasHeader,
 *     batchSize, mapping, columns, connection, database, tableName, retryRows?, sourceVersion? }
 *
 * encoding（P1-10）：'utf8'（默认）| 'gbk'，只对文本格式生效；xlsx 自带编码。
 *   🔴 必须是用户在向导里看到并确认过的那个值 —— 探测只是**预选**，
 *      按 UTF-8 硬读 GBK 文件不会报错，只会把乱码写进库。
 *
 * 阶段：
 *   CSV / TSV 根据解析进度分批写入；Excel / JSON 保留原有完整读取逻辑。
 *   每批一个 INSERT，MySQL 默认每句独立提交。
 *   错误行  —— 逐行校验失败的行不进 INSERT，汇总在 done 消息的 invalidRows 字段
 *
 * E5 失败行重跑（retryRows）：只处理指定的 0 基数据行号（不含表头）；缺省 = 全部行。
 *   🔴 行号口径（与渲染层约定一致，改任何一侧都要同步）：
 *      invalidDetail.fileRow = (有表头 ? 1 : 0) + 数据行 0 基下标 + 1   —— 1 基、含表头偏移
 *      retryRows[i]          = 数据行 0 基下标                          —— 不含表头
 *      换算：retryIndex = fileRow - (有表头 ? 1 : 0) - 1
 *   json 强制无表头（见 effHeader），其 fileRow = 数据行下标 + 1。
 *
 * 取消：主进程 kill 本进程即真取消。已插入的批次不回滚（D3 语义：仅追加，
 * 用户重跑前自己清掉；向导 UI 会提示）。这里不做"撤销"—— 5 万行回滚反而更危险。
 */

const { connectWorker } = require('./worker-connection.cjs');
const { readFileSync } = require('node:fs');
const { JSON_MAX_BYTES, importFileExtension, readJsonRows, readXlsxWorkbookRows } = require('./import-file.cjs');
const { decodeBytes, buildInsertBatches, createImportBatchBuilder, filterRetryRows } = require('@dbstudio/core-import');
const { openDelimitedReader } = require('./import-delimited.cjs');
const { assertUnchanged, openSource, readFailure, snapshotSource, sourceChanged, sourceStream } = require('./import-source.cjs');
const parentPort = process.parentPort;
const MAX_BATCH_CHARS = 4 * 1024 * 1024;
const MAX_INVALID_DETAILS = 1000;

function send(msg) {
  try {
    parentPort.postMessage(msg);
  } catch {}
}

async function importDelimited(job, startedAt, source, snapshot) {
  const { jobId, filePath, format, delimiter, encoding, database, tableName, mapping, columns, connection } = job;
  // 只需事先筛掉无效整数。超过 EOF 的下标自然不会被读到，无须为此预扫描文件。
  const retry = job.retryRows == null ? null : new Set(filterRetryRows(Infinity, job.retryRows));
  const hasHeader = job.hasHeader !== false;
  let input;
  let connected;
  let rowsRead = 0;
  let fileRow = 0;
  let rowsDone = 0;
  let batches = 0;
  let invalidRows = 0;
  let issueCount = 0;
  let batch = [];
  let batchChars = 0;
  const invalidDetail = [];
  const collectIssue = ({ fileRow, column, reason, reasonCode }) => {
    issueCount++;
    if (invalidDetail.length < MAX_INVALID_DETAILS) invalidDetail.push({ fileRow, column, reason, reasonCode });
  };
  const progress = () => send({ type: 'progress', jobId, rowsRead, rowsDone, bytesRead: input.bytesRead,
    totalBytes: input.totalBytes, elapsedMs: Date.now() - startedAt });
  const flush = async (buildStatement) => {
    if (!batch.length) return;
    if (!connected) {
      if (!snapshot) assertUnchanged(source);
      try {
        connected = await connectWorker(connection);
      } catch (error) {
        const failure = new Error(`导入建连失败：${error instanceof Error ? error.message : String(error)}`);
        failure.code = error?.code;
        throw failure;
      }
    }
    const statement = buildStatement(batch);
    if (!snapshot) assertUnchanged(source);
    try {
      await connected.connection.execute(statement.sql, statement.params);
    } catch (error) {
      const failure = new Error(`已确认写入 ${rowsDone} 行，下一批插入失败：${error instanceof Error ? error.message : String(error)}`);
      failure.code = error?.code;
      throw failure;
    }
    rowsDone += batch.length;
    batches++;
    batch = [];
    batchChars = 0;
    progress();
  };

  try {
    const { prepareRow, buildStatement, batchSize } = createImportBatchBuilder(database, tableName, mapping, columns,
      { ...job, exactMySqlNumbers: true });
    input = await openDelimitedReader(filePath, { source: snapshot ?? source, encoding: encoding ?? 'utf8',
      delimiter: delimiter || (format === 'tsv' ? '\t' : ',') });
    for await (const row of input.rows) {
      fileRow++;
      if (hasHeader && fileRow === 1) continue;
      const index = rowsRead++;
      if (rowsRead % 1000 === 0) progress();
      if (retry && !retry.has(index)) continue;
      const values = prepareRow(row, fileRow, collectIssue);
      if (!values) {
        invalidRows++;
        continue;
      }
      const chars = values.reduce((sum, value) => sum + (value?.length ?? 0), 0);
      if (batchChars + chars > MAX_BATCH_CHARS) await flush(buildStatement);
      batch.push(values);
      batchChars += chars;
      if (batch.length >= batchSize || batchChars >= MAX_BATCH_CHARS) await flush(buildStatement);
    }
    if (!snapshot) assertUnchanged(source);
    if (fileRow === 0) throw new Error('文件为空或没有可导入的行');
    await flush(buildStatement);
    send({ type: 'done', jobId, rowsDone, batches, totalRows: rowsRead, invalidRows, invalidDetail,
      invalidDetailsTruncated: issueCount > invalidDetail.length, sourceVersion: source.version, elapsedMs: Date.now() - startedAt });
  } catch (error) {
    send({ type: 'error', jobId, rowsDone, rowsRead, code: error.code, message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (connected) await connected.close();
  }
}

async function importWorkbookOrJson(job, startedAt, source, snapshot) {
  const {
    jobId,
    format,
    encoding,
    hasHeader,
    batchSize,
    mapping,
    columns,
    connection,
    database,
    tableName,
    retryRows,
    emptyAsNull,
    parsers,
  } = job;

  // ---- 1. 读文件 ----
  let rows;
  const input = snapshot ?? source;
  try {
    if (format === 'xlsx') {
      rows = await readXlsxWorkbookRows(sourceStream(input));
    } else if (format === 'json') {
      if (input.size > JSON_MAX_BYTES) {
        throw new Error('JSON 文件超过 100MB，暂不支持导入（请先拆分文件）');
      }
      rows = readJsonRows(decodeBytes(readFileSync(input.fd), encoding)).values;
    }
    if (!snapshot) assertUnchanged(source);
  } catch (error) {
    const e = readFailure(error, input);
    send({ type: 'error', jobId, rowsDone: 0, code: e.code, message: '读取文件失败：' + String((e && e.message) || e) });
    return;
  }

  if (!rows || rows.length === 0) {
    send({ type: 'error', jobId, message: '文件为空或没有可导入的行' });
    return;
  }

  // ---- 2. 生成 INSERT 批次 ----
  // json 没有表头概念：渲染层传来的 hasHeader 只服务于它的「键序伪表头」预览，
  // 这里强制按无表头算，保证 fileRow / retryRows 口径与真实文件一致
  const effHeader = format === 'json' ? false : hasHeader;

  const plan = buildInsertBatches(database, tableName, rows, mapping, columns, {
    hasHeader: effHeader,
    exactMySqlNumbers: true,
    batchSize,
    retryRows,
    emptyAsNull,
    parsers,
    json: format === 'json',
  });

  // 明细按单元格报告，失败计数按原始行号去重。截断必须让完成页明确展示。
  const invalidDetail = plan.invalidRows.slice(0, MAX_INVALID_DETAILS).map(({ fileRow, column, reason, reasonCode }) =>
    ({ fileRow, column, reason, reasonCode }));
  const done = (rowsDone) => send({
    type: 'done', jobId, rowsDone, elapsedMs: Date.now() - startedAt,
    batches: plan.statements.length, totalRows: plan.totalRows, invalidRows: plan.invalidRowCount, invalidDetail,
    invalidDetailsTruncated: invalidDetail.length < plan.invalidRows.length, sourceVersion: source.version,
  });
  if (plan.insertableRows === 0) {
    done(0);
    return;
  }

  // ---- 3. 执行 ----
  let connected;
  if (!snapshot) assertUnchanged(source);
  try {
    connected = await connectWorker(connection);
  } catch (e) {
    send({ type: 'error', jobId, message: '导入建连失败：' + String((e && e.message) || e) });
    return;
  }

  const conn = connected.connection;
  let rowsDone = 0;
  try {
    for (const st of plan.statements) {
      if (!snapshot) assertUnchanged(source);
      await conn.execute(st.sql, st.params);
      rowsDone += st.rowCount;
      send({
        type: 'progress',
        jobId,
        rowsRead: plan.totalRows,
        rowsDone,
        elapsedMs: Date.now() - startedAt,
      });
    }
    done(rowsDone);
  } catch (e) {
    send({
      type: 'error',
      jobId,
      code: e?.code,
      message: `第 ${rowsDone} 行后插入失败：` + String((e && e.message) || e),
      rowsDone,
    });
  } finally {
    await connected.close();
  }
}

parentPort.once('message', async ({ data: job }) => {
  const { jobId, filePath, format, retryRows } = job;
  const startedAt = Date.now();
  let source;
  let snapshot;
  try {
    importFileExtension(filePath);
    if (retryRows != null && !job.sourceVersion) throw sourceChanged();
    source = openSource(filePath, job.sourceVersion);
    if (retryRows != null) snapshot = snapshotSource(source);
    if (format === 'csv' || format === 'tsv') await importDelimited(job, startedAt, source, snapshot);
    else await importWorkbookOrJson(job, startedAt, source, snapshot);
  } catch (error) {
    send({ type: 'error', jobId, rowsDone: 0, code: error.code, message: String(error.message ?? error) });
  } finally {
    snapshot?.close();
    source?.close();
  }
});
