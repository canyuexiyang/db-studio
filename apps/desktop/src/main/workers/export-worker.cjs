'use strict';
/**
 * 导出 worker —— 在 utilityProcess 里跑（评审 §4.4：重活不进主进程）。
 *
 * 之所以用 .cjs：utilityProcess.fork 加载 ESM 文件要求 Electron 特定版本路径，
 * CJS 是最稳的形态；且 worker 不经 vite 构建（见 vite.main.config.ts 的注释），
 * 独立放 src/main/workers/ 目录，构建脚本原样拷贝（见 scripts/copy-workers.mjs）。
 *
 * 消息协议与 core-export 的 ExportMessage 一致：
 *   progress / done / error / cancelled（jobId 区分多任务）
 * 协议扩展（只加字段不改既有字段，主进程原样转发）：
 *   - progress 新增可选 table / tableIndex / tableCount（E4 整库：按表推送进度）
 *
 * 🔴 Electron 44：端口是 process.parentPort（不是 require('electron').parentPort）
 * 🔴 取消语义：utilityProcess.kill() 是真取消；被 kill 的 worker 发不出
 *    cancelled 消息 —— 「cancelled」状态由主进程侧判定并推送（本文件只管干完）
 *
 * 自定义 SQL 由主进程校验。outputPath 是本次任务的临时文件，由主进程在
 * 收到 done 后原子替换用户选定的目标文件。
 */

const { quoteIdentifier, quoteQualified, joinIdentifiers } = require('./sql-ident-core.cjs');
const { connectWorker } = require('./worker-connection.cjs');
const {
  csvDelimiterError, makeCsvCellWriter, makePgCsvCellWriter, makeMarkdownCellWriter, mysqlTextLiteral,
  excelWriterOptions, XLSX_DATA_ROWS_PER_SHEET, sanitizeCell, columnName,
} = require('./export-core.cjs');
const parentPort = process.parentPort;

function send(msg) {
  try {
    parentPort.postMessage(msg);
  } catch {
    /* 主进程已不在（被 kill 的窗口期）：尽力发，失败就算了 */
  }
}

const BOM = '\uFEFF';

/** 仅文本复用筛选预览和复制 SQL 的转义规则，其他类型保留原有表示。 */
function sqlEsc(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (v instanceof Uint8Array) return `X'${Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('hex')}'`;
  if (v instanceof Date) return `'${v.toISOString()}'`;
  return mysqlTextLiteral(String(v));
}

async function main() {
  const job = await new Promise((resolve) => {
    parentPort.once('message', (e) => resolve(e.data));
  });
  const { jobId, format, outputPath, columns, connection, sql, params, tableName, batchSize } = job;
  // E4：'database' = 整库基础表（仅 sql/markdown）；其余一律按单表处理
  const scope = job.scope === 'database' ? 'database' : 'table';
  /**
   * P0-1：快照行（选区 / 当前已加载）。有它就是**纯编码任务**：
   * 不建连接、不查库、不受连接状态影响。行数组由渲染层按输出列裁好。
   */
  const snapshotRows = Array.isArray(job.rows) ? job.rows : null;
  const streamedSnapshot = Number.isSafeInteger(job.snapshotRowCount) && job.snapshotRowCount > 0;
  // E2 细化选项：缺省回各格式历史默认值。xlsx/json/sql 刻意忽略 options（见各分支注释）
  const options = job.options || {};
  const delimiter = options.delimiter ?? ',';
  // 尚未创建文件时直接拒绝，避免进入半截文件清理逻辑。
  const message = format === 'csv' && csvDelimiterError(delimiter);
  if (message) return send({ type: 'error', jobId, message, fatal: true });
  const bom = options.encoding === 'utf8-bom';
  const nullText = options.nullText == null ? '\\N' : String(options.nullText);
  const includeHeader = options.includeHeader !== false;

  const startedAt = Date.now();
  let rowsWritten = 0;
  let xlsxCorrections;
  const batch = Math.max(1, batchSize || 1000);

  const fs = require('node:fs');

  /**
   * ---- 连库（**懒建**：快照导出不需要数据库） ----
   *
   * worker 自己建连接：主进程连接要跑 UI 查询，不能被导出长查询占用。
   * 抛出的错误消息与改造前逐字一致（原来在函数开头就建连并就地 send）。
   */
  let connected = null;
  async function connectDb() {
    if (connected) return connected.connection;
    try {
      connected = await connectWorker(connection);
    } catch (e) {
      throw new Error('导出建连失败：' + String(e && e.message));
    }
    return connected.connection;
  }

  // 打开的 fd 登记在册：失败/收尾路径统一关闭，不留句柄（半截文件由外层 catch 负责删）
  const openFds = [];
  function openOutFd() {
    const fd = fs.openSync(outputPath, 'w');
    openFds.push(fd);
    return fd;
  }
  function closeAllFds() {
    while (openFds.length > 0) {
      const fd = openFds.pop();
      try {
        fs.closeSync(fd);
      } catch {
        /* 已关闭（EBADF）忽略 */
      }
    }
  }

  // 🔴 mysql2 3.x 实测：Connection 上没有 queryStream（文档误导）。
  //    流式读的正确姿势是原生 conn.query() 返回的事件流：
  //    on('result') 逐行到达（rowsAsArray:true → 行是数组），on('end') 收尾。
  //    PromiseConnection 会把 query 包装成整批 Promise，丢失流式 ——
  //    所以这里必须用 conn.connection（底层原生连接）。
  //    rowsWritten 是跨表累计值（E4 整库按全局行数推进度）。
  async function streamQuery(query, cols, onRow) {
    const c = await connectDb();
    return new Promise((resolve, reject) => {
      let checked = false;
      let failed = false;
      const fail = (error) => {
        if (failed) return;
        failed = true;
        reject(error);
        try { c.destroy(); } catch { /* 外层 finally 仍会关闭连接和隧道 */ }
      };
      const mismatch = () => fail(new Error('整库导出返回列与表结构不一致，请刷新后重试'));
      c.connection.query(query)
        .on('fields', (fields) => {
          // SHOW COLUMNS 和读取数据之间可能改过列名或顺序。空表同样要核对。
          if (!Array.isArray(fields) || fields.length !== cols.length ||
              cols.some((name, i) => fields[i]?.name !== name)) return mismatch();
          checked = true;
        })
        .on('result', (row) => {
          if (failed) return;
          if (!checked || !Array.isArray(row) || row.length !== cols.length) return mismatch();
          try {
            onRow(row);
            rowsWritten++;
            if (rowsWritten % batch === 0) {
              send({ type: 'progress', jobId, rowsWritten, elapsedMs: Date.now() - startedAt });
            }
          } catch (error) { fail(error); }
        })
        .on('end', () => checked ? resolve() : mismatch())
        .on('error', fail);
    });
  }

  /** 非流式查询（SHOW FULL TABLES / SHOW COLUMNS / SHOW CREATE，结果集小） */
  async function queryRows(q) {
    const c = await connectDb();
    const [rows] = await c.query(q);
    return rows;
  }

  /** SQL 恢复需要隐藏列的原值，生成列由表定义计算。Markdown 跟随 SELECT * 的可见范围。 */
  async function tableProjection(db, t) {
    const table = quoteQualified([db, t]);
    const rows = await queryRows(`SHOW COLUMNS FROM ${table}`);
    if (!Array.isArray(rows) || !rows.length) throw new Error('无法读取整库导出的列定义');
    const cols = [];
    const seen = new Set();
    let explicit = false;
    for (const row of rows) {
      // SHOW COLUMNS 返回 [Field, Type, Null, Key, Default, Extra]。
      const name = row?.[0];
      const extra = row?.[5];
      if (!Array.isArray(row) || typeof name !== 'string' || !name || seen.has(name) || typeof extra !== 'string') {
        throw new Error('整库导出的列定义缺失或重复');
      }
      seen.add(name);
      const hidden = /(?:^|\s)INVISIBLE(?:\s|$)/i.test(extra);
      const generated = /(?:^|\s)(?:VIRTUAL|STORED)\s+GENERATED(?:\s|$)/i.test(extra);
      if (format === 'sql' && (hidden || generated)) explicit = true;
      if (format === 'sql' ? !generated : !hidden) cols.push(name);
    }
    if (!cols.length) throw new Error('整库导出缺少可用列');
    const list = format === 'sql' ? joinIdentifiers(cols) : null;
    return { cols, list, query: `SELECT ${explicit ? list : '*'} FROM ${table}` };
  }

  try {
    if (scope === 'database') {
      // ================= E4 整库导出（mysqldump 语义的轻量版） =================
      // 🔴 快照没有库范围：整库是「逐表重查」，两者语义冲突（宁可报错也不猜）
      if (snapshotRows || streamedSnapshot) throw new Error('快照导出不支持整库范围');
      if (format !== 'sql' && format !== 'markdown') {
        throw new Error('整库导出仅支持 SQL / Markdown 格式');
      }
      const tableRows = await queryRows("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
      const tables = tableRows.map((r) => String(r[0]));
      if (tables.length === 0) throw new Error(`数据库 ${connection.database} 里没有可导出的基础表`);
      const db = connection.database;

      if (format === 'sql') {
        const fd = openOutFd();
        // 文件头：来源与时间，便于追溯这份备份从哪来
        fs.writeSync(fd, `-- DB Studio 整库备份 · ${db} · ${new Date().toISOString()}\n`);
        // 保守默认：不写 DROP TABLE IF EXISTS —— 备份文件默认只追加，误在恢复库上
        // 覆盖的风险太大；是否先删表由恢复方自己决定。（要加的话在这里补一行）
        // 在回放会话中保留原有模式，仅补足自增列显式 0 的语义，并暂时关闭外键检查。
        fs.writeSync(fd,
          '-- 请用专用连接恢复。若中途中断，请断开该连接。\n' +
          'SET @dbstudio_backup_mode = @@SESSION.sql_mode;\n' +
          'SET @dbstudio_backup_fk = @@SESSION.foreign_key_checks;\n' +
          "SET SESSION sql_mode = IF(FIND_IN_SET('NO_AUTO_VALUE_ON_ZERO', @dbstudio_backup_mode), " +
          "@dbstudio_backup_mode, CONCAT_WS(',', NULLIF(@dbstudio_backup_mode, ''), 'NO_AUTO_VALUE_ON_ZERO'));\n" +
          'SET FOREIGN_KEY_CHECKS=0;\n\n');
        for (let i = 0; i < tables.length; i++) {
          const t = tables[i];
          send({
            type: 'progress',
            jobId,
            rowsWritten,
            elapsedMs: Date.now() - startedAt,
            table: t,
            tableIndex: i + 1,
            tableCount: tables.length,
          });
          const { cols, list, query } = await tableProjection(db, t);
          const createRows = await queryRows(`SHOW CREATE TABLE ${quoteQualified([db, t])}`);
          const ddl = createRows?.[0]?.[1];
          if (typeof ddl !== 'string' || !ddl.trim()) throw new Error('整库导出缺少建表语句');
          fs.writeSync(
            fd,
            `-- ----------------------------\n-- 表结构 ${db}.${t}\n-- ----------------------------\n${ddl};\n\n`,
          );
          // 数据：多值 INSERT，每 batch 行一批（复用单表 sql 路径的生成逻辑）。
          // 🔴 表名【不带库前缀】（mysqldump 同款语义）：整库备份必须能恢复进任意
          //    库名 —— 若带源库名，恢复时数据会直接写回源库（重复主键/污染在线库），
          //    而 DDL（SHOW CREATE）本来就不带库名，两者必须一致。恢复方先 USE
          //    目标库再执行本文件。
          const prefix = `INSERT INTO ${quoteIdentifier(t)} (${list}) VALUES\n`;
          const buf = [];
          await streamQuery(query, cols, (row) => {
            buf.push('(' + row.map(sqlEsc).join(', ') + ')');
            if (buf.length >= batch) {
              fs.writeSync(fd, prefix + buf.join(',\n') + ';\n');
              buf.length = 0;
            }
          });
          if (buf.length > 0) fs.writeSync(fd, prefix + buf.join(',\n') + ';\n');
          fs.writeSync(fd, '\n');
        }
        fs.writeSync(fd,
          'SET SESSION foreign_key_checks = @dbstudio_backup_fk;\n' +
          'SET SESSION sql_mode = @dbstudio_backup_mode;\n');
        closeAllFds();
      } else {
        // markdown 整库：每个表一个 `## 表名` 分节，复用单表的单元格规则
        const mdCell = makeMarkdownCellWriter(nullText);
        const fd = openOutFd();
        if (bom) fs.writeSync(fd, BOM);
        for (let i = 0; i < tables.length; i++) {
          const t = tables[i];
          send({
            type: 'progress',
            jobId,
            rowsWritten,
            elapsedMs: Date.now() - startedAt,
            table: t,
            tableIndex: i + 1,
            tableCount: tables.length,
          });
          const { cols, query } = await tableProjection(db, t);
          fs.writeSync(fd, `## ${t}\n\n`);
          if (includeHeader) {
            fs.writeSync(fd, '| ' + cols.map(mdCell).join(' | ') + ' |\n');
            fs.writeSync(fd, '| ' + cols.map(() => '---').join(' | ') + ' |\n');
          }
          await streamQuery(query, cols, (row) => {
            fs.writeSync(fd, '| ' + row.map(mdCell).join(' | ') + ' |\n');
          });
          fs.writeSync(fd, '\n');
        }
        closeAllFds();
      }
    } else {
      // ================= 单表 / 自定义 SQL 导出 =================
      const qualifiedTable = () => connection.database
        ? quoteQualified([connection.database, tableName])
        : quoteIdentifier(tableName);
      const q = snapshotRows || streamedSnapshot ? null : sql || `SELECT * FROM ${qualifiedTable()}`;
      // 自定义查询的表头以本次重查为准，快照和普通整表保留调用方提供的列定义。
      let outCols = (snapshotRows || streamedSnapshot || !sql) && columns?.length ? columns.slice() : [];

      let handle = null;

      if (format === 'xlsx') {
        // XLSX 单独计算每张表的数据行数，重复表头不影响全局进度和快照批次确认。
        const ExcelJS = require('exceljs');
        const wb = new ExcelJS.stream.xlsx.WorkbookWriter(excelWriterOptions(outputPath));
        let sheetIndex = 1;
        let sheetRows = 0;
        let ws = wb.addWorksheet('Sheet1');
        // 仅当文本修正或二进制转码时复制当前行，重复表头按实际位置计数。
        const writeRow = (values, rowNumber) => {
          let row = values;
          for (let i = 0; i < values.length; i++) {
            if (typeof values[i] !== 'string' && !(values[i] instanceof Uint8Array)) continue;
            const cell = sanitizeCell(values[i]);
            if (cell.value === values[i]) continue;
            if (row === values) row = values.slice();
            row[i] = cell.value;
            if (!cell.truncated) continue;
            xlsxCorrections ??= { count: 0, cells: [] };
            xlsxCorrections.count++;
            if (xlsxCorrections.cells.length < 3) {
              xlsxCorrections.cells.push(`Sheet${sheetIndex}!${columnName(i)}${rowNumber}`);
            }
          }
          ws.addRow(row).commit();
        };
        const header = () => writeRow(outCols.map((c) => c.name), 1);
        handle = {
          header,
          row: (vals) => {
            // 下一条数据到达才换表，恰好满页时不额外创建空表。
            if (sheetRows === XLSX_DATA_ROWS_PER_SHEET) {
              ws.commit();
              ws = wb.addWorksheet('Sheet' + ++sheetIndex);
              sheetRows = 0;
              header();
            }
            writeRow(vals, sheetRows + 2);
            sheetRows++;
          },
          finish: async () => {
            await ws.commit();
            await wb.commit();
          },
        };
      } else if (format === 'csv') {
        const fd = openOutFd();
        // E2：BOM 只在文件头写一次、位置在所有内容之前
        if (bom) fs.writeSync(fd, BOM);
        const csvEsc = makeCsvCellWriter(delimiter, nullText);
        const csvCell = job.snapshotEncoding === 'postgresql' ? makePgCsvCellWriter(delimiter) : csvEsc;
        handle = {
          header: () => {
            if (!includeHeader) return;
            fs.writeSync(fd, outCols.map((c) => csvEsc(c.name)).join(delimiter) + '\n');
          },
          row: (vals) => fs.writeSync(fd, vals.map(csvCell).join(delimiter) + '\n'),
          finish: async () => closeAllFds(),
        };
      } else if (format === 'markdown') {
        const mdCell = makeMarkdownCellWriter(nullText);
        const fd = openOutFd();
        if (bom) fs.writeSync(fd, BOM);
        handle = {
          header: () => {
            if (!includeHeader) return;
            fs.writeSync(fd, '| ' + outCols.map((c) => mdCell(c.name)).join(' | ') + ' |\n');
            fs.writeSync(fd, '| ' + outCols.map(() => '---').join(' | ') + ' |\n');
          },
          row: (vals) => fs.writeSync(fd, '| ' + vals.map(mdCell).join(' | ') + ' |\n'),
          finish: async () => closeAllFds(),
        };
      } else if (format === 'json') {
        // json：忽略 options —— 对象数组自带键名（无"表头"概念）、
        // JSON 规范即 UTF-8（BOM 反而会让部分解析器报错）
        const fd = openOutFd();
        fs.writeSync(fd, '[');
        let first = true;
        handle = {
          header: () => {
            const names = outCols.map((column) => column.name);
            if (new Set(names).size !== names.length) {
              throw new Error('JSON 导出列名重复，请为同名列指定不同别名，或选择 CSV／Excel');
            }
          },
          row: (vals) => {
            const obj = Object.create(null);
            outCols.forEach((c, i) => {
              const v = vals[i];
              // 快照字节沿用 mysql2 Buffer 的 JSON 格式，只映射当前视图，不复制底层缓冲区。
              if (v instanceof Uint8Array) obj[c.name] = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
              else obj[c.name] = v instanceof Date ? v.toISOString() : v ?? null;
            });
            fs.writeSync(fd, (first ? '' : ',') + JSON.stringify(obj));
            first = false;
          },
          finish: async () => {
            fs.writeSync(fd, ']');
            closeAllFds();
          },
        };
      } else {
        // sql：多值 INSERT，每 batch 行一批（PRD §6.6）。
        // B7：列名延迟到首行前确定 —— 自定义 SQL 的列集合渲染层可能给不出，
        // 由 fields 事件兜底（见下方），所以 INSERT 前缀不能在这里求值。
        const fd = openOutFd();
        const buf = [];
        let insertPrefix = null;
        const getPrefix = () => {
          if (insertPrefix === null) {
            insertPrefix = `INSERT INTO ${qualifiedTable()} (${joinIdentifiers(outCols.map((c) => c.name))}) VALUES\n`;
          }
          return insertPrefix;
        };
        handle = {
          header: () => {},
          row: (vals) => {
            buf.push('(' + vals.map(sqlEsc).join(', ') + ')');
            if (buf.length >= batch) {
              fs.writeSync(fd, getPrefix() + buf.join(',\n') + ';\n');
              buf.length = 0;
            }
          },
          finish: async () => {
            if (buf.length > 0) fs.writeSync(fd, getPrefix() + buf.join(',\n') + ';\n');
            closeAllFds();
          },
        };
      }

      // 表头时机：列名已知 → 立刻写；列名未知（自定义 SQL 且渲染层没传 columns）
      // → 等 fields 事件到了再写（mysql2 在首行前推送 fields）
      let headerDone = outCols.length > 0;
      if (headerDone) handle.header();

      if (snapshotRows || streamedSnapshot) {
        /**
         * P0-1：快照路径 —— 行已经在渲染层手上，这里只编码写盘。
         *
         * 🔴 快照必须**原样**写出，不做任何「补一排」「再查一次」的补救：
         *    用户选的是「导出眼前这份结果」，任何补数据都会让文件与屏幕不一致。
         * 列数不符就报错 —— 悄悄少写几列会得到一个能打开但错位的文件。
         */
        if (!outCols.length) throw new Error('快照导出缺少列定义，无法确定表头');
        function writeSnapshotRow(row) {
          if (!Array.isArray(row) || row.length !== outCols.length) {
            throw new Error(
              `快照列数不一致：第 ${rowsWritten + 1} 行有 ${Array.isArray(row) ? row.length : '?'} 列，` +
                `表头有 ${outCols.length} 列`,
            );
          }
          rowsWritten++;
          handle.row(row);
          if (rowsWritten % batch === 0) {
            send({ type: 'progress', jobId, rowsWritten, elapsedMs: Date.now() - startedAt });
          }
        }
        if (snapshotRows) {
          for (const row of snapshotRows) writeSnapshotRow(row);
        } else {
          while (rowsWritten < job.snapshotRowCount) {
            const chunk = await new Promise((resolve) => parentPort.once('message', (event) => resolve(event.data)));
            if (chunk?.type !== 'snapshot-batch' || chunk.offset !== rowsWritten ||
                !Array.isArray(chunk.rows) || chunk.rows.length === 0 || rowsWritten + chunk.rows.length > job.snapshotRowCount) {
              throw new Error('快照批次与导出计划不匹配');
            }
            for (const row of chunk.rows) writeSnapshotRow(row);
            send({ type: 'snapshot-ack', jobId, offset: rowsWritten });
            if (rowsWritten % batch !== 0) {
              send({ type: 'progress', jobId, rowsWritten, elapsedMs: Date.now() - startedAt });
            }
          }
        }
      } else {
        // 重查路径才需要连接（懒建：快照路径上面已经写完了）
        const c = await connectDb();
        await new Promise((resolve, reject) => {
          // 原生 execute 同样推送 fields/result/end，由 MySQL 识别并绑定占位符。
          const bound = !!params?.length;
          const prepareRowFix = bound ? require('./ipc-codec-core.cjs').mysqlBinaryRowFixer : undefined;
          const stream = bound ? c.connection.execute(q, params) : c.connection.query(q);
          let fixRow;
          let failed = false;
          const fail = (error) => {
            failed = true;
            reject(error);
            c.destroy();
          };
          // B7 兜底：渲染层给不出自定义 SQL 的列定义时，从 fields 事件取列名。
          // 🔴 必须归一成 {name, dataType} 对象数组（与 job.columns 同形状）——
          //    各格式表头都按 c.name 取值，直接塞字符串会全部退化成 NULL 文本。
          // 只在 outCols 为空时生效 —— 单表路径的列来自元数据，优先级更高。
          stream.on('fields', (fields) => {
            // 仅 execute 使用二进制协议。按原始列精度准备一次，五种格式共用修正后的行。
            fixRow = prepareRowFix?.(fields);
            if (!outCols.length && Array.isArray(fields)) {
              outCols = fields.map((f) => ({ name: String(f?.name ?? ''), dataType: String(f?.type ?? '') }));
              if (!headerDone && outCols.length) {
                headerDone = true;
                try { handle.header(); } catch (error) { fail(error); }
              }
            }
          });
          stream
            .on('result', (row) => {
              if (failed) return;
              try {
                fixRow?.(row);
                handle.row(row);
                rowsWritten++;
                if (rowsWritten % batch === 0) {
                  send({ type: 'progress', jobId, rowsWritten, elapsedMs: Date.now() - startedAt });
                }
              } catch (error) {
                fail(error);
              }
            })
            .on('end', resolve)
            .on('error', reject);
        });
      }

      await handle.finish();
    }

    const bytes = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
    send({ type: 'done', jobId, rowsWritten, elapsedMs: Date.now() - startedAt, bytes,
      ...(xlsxCorrections && { xlsxCorrections }) });
  } catch (e) {
    // 半截文件必须清理（PRD §八：取消/失败不留打不开的文件）；先把 fd 收干净再删
    closeAllFds();
    try {
      if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
    } catch {}
    send({ type: 'error', jobId, message: String((e && e.message) || e), fatal: true });
  } finally {
    await connected?.close();
  }
}

main().catch((e) => {
  send({ type: 'error', jobId: 'unknown', message: String((e && e.stack) || e), fatal: true });
});
