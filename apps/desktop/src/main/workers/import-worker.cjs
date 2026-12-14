'use strict';
/**
 * 导入 worker（D3）—— utilityProcess 里跑。
 *
 * 输入（parentPort 首条消息）：
 *   { jobId, filePath, format: 'csv'|'tsv'|'xlsx'|'json', delimiter?, encoding?, hasHeader,
 *     batchSize, mapping, columns, connection, database, tableName, retryRows? }
 *
 * encoding（P1-10）：'utf8'（默认）| 'gbk'，只对文本格式生效；xlsx 自带编码。
 *   🔴 必须是用户在向导里看到并确认过的那个值 —— 探测只是**预选**，
 *      按 UTF-8 硬读 GBK 文件不会报错，只会把乱码写进库。
 *
 * 阶段：
 *   parse   —— 读文件 → 二维表格（完整导入加载工作簿，预览另走流式 worker）
 *   insert  —— buildInsertBatches 分批执行（每批一个事务语义：MySQL 默认每句独立提交）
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
const { JSON_MAX_BYTES, readJsonRows, readXlsxWorkbookRows } = require('./import-file.cjs');
const { parseDelimited, decodeBytes, buildInsertBatches } = require('@dbstudio/core-import');
const parentPort = process.parentPort;

function send(msg) {
  try {
    parentPort.postMessage(msg);
  } catch {}
}

async function main() {
  const job = await new Promise((resolve) => {
    parentPort.once('message', (e) => resolve(e.data));
  });
  const {
    jobId,
    filePath,
    format,
    delimiter,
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

  const startedAt = Date.now();
  const fs = require('node:fs');

  // ---- 1. 读文件 ----
  let rows;
  try {
    if (format === 'xlsx') {
      rows = await readXlsxWorkbookRows(filePath);
    } else if (format === 'json') {
      // E3 JSON 导入：数组（或单对象包成单行）→ 行。护栏必须放在 parse 之前。
      const stat = fs.statSync(filePath);
      if (stat.size > JSON_MAX_BYTES) {
        throw new Error('JSON 文件超过 100MB，暂不支持导入（请先拆分文件）');
      }
      // P1-10：编码由用户定（默认 utf8）；decodeBytes 已剥掉 UTF-8 BOM，
      // 否则 JSON.parse 会抛 "Unexpected token"（旧系统导出的 JSON 常带 BOM）
      rows = readJsonRows(decodeBytes(fs.readFileSync(filePath), encoding)).values;
    } else {
      // P1-10：以前这里是硬编码 'utf8' —— GBK 文件进来就是满屏乱码，且不报错
      const text = decodeBytes(fs.readFileSync(filePath), encoding);
      const delim = delimiter || (format === 'tsv' ? '\t' : ',');
      // 纯逻辑在 core-import，worker 不重复实现 —— 从编译后的包加载
      rows = parseDelimited(text, delim);
    }
  } catch (e) {
    send({ type: 'error', jobId, message: '读取文件失败：' + String((e && e.message) || e) });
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
    batchSize: batchSize || 1000,
    retryRows,
    emptyAsNull,
    parsers,
    json: format === 'json',
  });

  // 明细按单元格报告，失败计数按原始行号去重。截断必须让完成页明确展示。
  const invalidDetail = plan.invalidRows.slice(0, 1000);
  const done = (rowsDone) => send({
    type: 'done', jobId, rowsDone, elapsedMs: Date.now() - startedAt,
    batches: plan.statements.length, totalRows: plan.totalRows, invalidRows: plan.invalidRowCount, invalidDetail,
    invalidDetailsTruncated: invalidDetail.length < plan.invalidRows.length,
  });
  if (plan.insertableRows === 0) {
    done(0);
    return;
  }

  // ---- 3. 执行 ----
  let connected;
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
      await conn.query(st.sql, st.params);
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
      message: `第 ${rowsDone} 行后插入失败：` + String((e && e.message) || e),
      rowsDone,
    });
  } finally {
    await connected.close();
  }
}

main().catch((e) => {
  send({ type: 'error', jobId: 'unknown', message: String((e && e.stack) || e) });
});
