/**
 * 导入导出 e2e —— 真实 MySQL fixture（端口 13306）+ 真 utilityProcess worker
 *
 * 覆盖（P0-1 验收口径）：
 *  1. 导出四格式：xlsx / csv / json / sql —— 文件落盘、行数正确、内容抽查
 *  2. xlsx 日期保真（当前断言检查 DATETIME(6) 微秒原文，不验证 Date 类型）
 *  3. CSV 大值转义（引号/逗号/换行 RFC 4180）
 *  4. SQL 导出是可重放的多值 INSERT 文本
 *  5. 导入闭环：CSV → import-worker → 行真的进库
 *  6. 导入校验：类型错误行被剔除，valid 行照常插入
 *  7. 导出失败（SQL 语法错）→ 半截文件被清理
 *  8. P0-1 快照导出（rows 通道）：连接不可达也能写出，只写选中行、不重查
 *  9. P0-1 快照列数不符 → 明确失败且不留半截文件
 *
 * 运行：node scripts/e2e-transfer.mjs（前置：docker dbstudio-mysql + npm run build）
 *
 * ⚠️ utilityProcess 需要完整 Electron 运行时 —— node 里 import electron 拿到的是
 *    CJS 占位（named export 不存在）。所以这里用 playwright 起真 Electron 进程，
 *    把 e2e 逻辑作为「无窗口 main 脚本」注入执行（该脚本只 fork worker + 验证，
 *    不建窗口，退出码承载结果）。
 *
 * ⚠️ 看门狗：真进程交互挂住时 90s 强制失败（带阶段标记）—— 沿用 e2e-ssh 的教训。
 */

import { spawn } from 'node:child_process';
import { rmSync, mkdtempSync, mkdirSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { e2eFixtureSuffix } from './e2e-fixture-suffix.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const DESKTOP = join(ROOT, 'apps/desktop');

const CRED = {
  host: '127.0.0.1',
  port: 13306,
  user: 'root',
  password: process.env.DB_STUDIO_E2E_PWD ?? 'dbstudio_local_2026',
};
const db = `e2e_tr_${e2eFixtureSuffix(() => Date.now().toString(36))}`;

const workersDir = join(DESKTOP, 'dist/main/workers');
if (!existsSync(join(workersDir, 'export-worker.cjs'))) {
  console.error('❌ worker 未构建：先 npm run build');
  process.exit(1);
}

const electronBin = join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
if (!existsSync(electronBin)) {
  console.log('⏭️  跳过：未找到 Electron 二进制');
  process.exit(0);
}

// fixture 检查
try {
  const net = await import('node:net');
  const alive = await new Promise((resolve) => {
    const s = net.createConnection({ host: CRED.host, port: CRED.port });
    s.setTimeout(2000);
    s.on('connect', () => (s.destroy(), resolve(true)));
    s.on('error', () => resolve(false));
    s.on('timeout', () => (s.destroy(), resolve(false)));
  });
  if (!alive) {
    console.log(`⏭️  跳过：fixture MySQL 未在 ${CRED.host}:${CRED.port} 监听`);
    process.exit(0);
  }
} catch {
  console.log('⏭️  跳过：fixture 探测失败');
  process.exit(0);
}

// ---------- 注入主进程的 e2e 逻辑（无窗口，只 fork worker + 验证） ----------

const WORKER_TEST = `
const { app, utilityProcess } = require('electron');
const { mkdtempSync, readFileSync, existsSync, statSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const CRED = ${JSON.stringify(CRED)};
const workersDir = ${JSON.stringify(workersDir)};
const results = [];
function check(name, cond, detail) {
  results.push([name, !!cond, detail ?? '']);
  console.log((cond ? '✅' : '❌') + ' ' + name + (detail ? ' — ' + detail : ''));
}
function runWorker(script, job, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(script, undefined, { stdio: 'pipe' });
    const timer = setTimeout(() => { child.kill(); reject(new Error('worker 超时')); }, timeoutMs || 30000);
    // 🔴 Electron 44 实测：主进程侧 message 事件参数是裸消息（无 {data} 包装）
    child.on('message', (msg) => {
      if (!msg) return;
      if (msg.type === 'done' || msg.type === 'error' || msg.preview || msg.error) { clearTimeout(timer); resolve(msg); }
    });
    child.postMessage(job);
  });
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), 'dbstudio-transfer-'));
  let mysql2;
  try { mysql2 = require('mysql2/promise'); } catch (e) { throw new Error('mysql2 加载失败 ' + e.message); }
  const admin = await mysql2.createConnection({
    ...CRED,
    // 🔴 R10：验证侧也要 bigNumberStrings —— 否则读回的 BIGINT 过 2^53 丢精度，
    //    会把「worker 插入正确」误判成「精度丢失」（e2e 自己的坑，不是 worker 的）
    supportBigNumbers: true,
    bigNumberStrings: true,
  });
  const db = ${JSON.stringify(db)};
  await admin.query('CREATE DATABASE \\\`' + db + '\\\`');
  await admin.query('USE \\\`' + db + '\\\`');
  await admin.query(\`CREATE TABLE src (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(64) NOT NULL,
    amount DECIMAL(12,2) NOT NULL,
    note TEXT,
    ts DATETIME(6) NULL,
    big_no BIGINT NOT NULL
  )\`);
  await admin.query("INSERT INTO src (name, amount, note, ts, big_no) VALUES ('alpha','10.50','plain','2026-09-20 15:04:05.123456',9007199254740993),('bravo','20.00','has,comma','2026-09-21 16:05:06.000000',9007199254740994),('charlie','30.25','has\\"quote','2026-09-22 17:06:07.654321',9007199254740995),('delta','40.00','has\\\\nline',NULL,9007199254740996)");
  check('测试表已就绪（4 行，含特殊字符与 NULL）', true, db);

  const connInfo = { ...CRED, database: db };
  const columns = [
    { name: 'id', dataType: 'bigint' }, { name: 'name', dataType: 'varchar(64)' },
    { name: 'amount', dataType: 'decimal(12,2)' }, { name: 'note', dataType: 'text' },
    { name: 'ts', dataType: 'datetime(6)' }, { name: 'big_no', dataType: 'bigint' },
  ];

  // 1. xlsx
  {
    const out = join(workDir, 'e2e.xlsx');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'j1', format: 'xlsx', outputPath: out, tableName: 'src', columns, connection: connInfo, sql: null, batchSize: 2,
    });
    check('xlsx 导出 done（4 行）', msg.type === 'done' && msg.rowsWritten === 4, JSON.stringify(msg).slice(0, 120));
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(out);
    const ws = wb.worksheets[0];
    check('xlsx 可被 exceljs 打开且行数正确', ws.rowCount >= 5, 'rowCount=' + ws.rowCount);
    // R10：dateStrings:true → 日期以原文（字符串）进 worker，exceljs 写入后读回也是字符串。
    // 「不退化」的语义 = 原文完整保留（含微秒），而不是变成 Excel 序列数字。
    const tsCell = ws.getRow(2).getCell(5).value;
    check(
      'xlsx 日期保真（R10 dateStrings：微秒原文完整，非 Excel 序列号）',
      String(tsCell) === '2026-09-20 15:04:05.123456' && !/^\\d+(\\.\\d+)?$/.test(String(tsCell)),
      'value=' + String(tsCell),
    );
    check('xlsx 文本列保真', String(ws.getRow(2).getCell(4).value) === 'plain', String(ws.getRow(2).getCell(4).value));
    check('xlsx 含逗号文本保真', String(ws.getRow(3).getCell(4).value) === 'has,comma', String(ws.getRow(3).getCell(4).value));
    const peek = await runWorker(join(workersDir, 'import-preview-worker.cjs'), { filePath: out, maxRows: 2 });
    check('XLSX 流式预览保留表头和微秒原文，只取指定行数',
      peek.preview?.rows.length === 2 && peek.preview.rows[0][0] === 'id' && peek.preview.rows[1][4] === String(tsCell), peek.error);
  }

  // 2. csv
  {
    const out = join(workDir, 'e2e.csv');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'j2', format: 'csv', outputPath: out, tableName: 'src', columns, connection: connInfo, batchSize: 2,
    });
    check('csv 导出 done（4 行）', msg.type === 'done' && msg.rowsWritten === 4, JSON.stringify(msg).slice(0, 100));
    const text = readFileSync(out, 'utf8');
    // CSV 行数必须按 RFC 4180 语义解析（引号内换行不算行分隔）
    const { parseDelimited } = require('@dbstudio/core-import');
    const rows = parseDelimited(text, ',');
    check('csv 解析后 = 表头 + 4 数据行', rows.length === 5, 'rows=' + rows.length);
    check('csv 表头正确', rows[0].join(',').startsWith('id,name,amount,note'), rows[0].join(',').slice(0, 40));
    check('csv 含逗号值被引号包裹', text.includes('"has,comma"'), '');
    check('csv 含引号值转义（""）', text.includes('"has""quote"'), '');
    check('csv 引号内换行保留原值', rows[4][3] === 'has\\nline' || rows[4][3] === 'has\\\\nline', JSON.stringify(rows[4][3]));
    check('csv bigint 不丢精度', text.includes('9007199254740993'), '');
  }

  // 3. json
  {
    const out = join(workDir, 'e2e.json');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'j3', format: 'json', outputPath: out, tableName: 'src', columns, connection: connInfo,
    });
    check('json 导出 done（4 行）', msg.type === 'done' && msg.rowsWritten === 4, JSON.stringify(msg).slice(0, 100));
    const parsed = JSON.parse(readFileSync(out, 'utf8'));
    check('json 是 4 元素数组且首行 name=alpha', Array.isArray(parsed) && parsed.length === 4 && parsed[0].name === 'alpha');
    check('json bigint 保留精度', String(parsed[0].big_no).includes('9007199254740993'), typeof parsed[0].big_no);
    check('json NULL 是 null', parsed[3].ts === null, String(parsed[3].ts));
    const duplicate = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'duplicate', format: 'json', outputPath: join(workDir, 'duplicate.json'),
      connection: connInfo, sql: 'SELECT 1 AS same_name, 2 AS same_name',
      columns: [{ name: 'stale_one' }, { name: 'stale_two' }],
    });
    check('JSON 重查遇到重复列名时失败并清理临时文件', duplicate.type === 'error'
      && /列名重复/.test(duplicate.message) && !existsSync(join(workDir, 'duplicate.json')), duplicate.message);
  }

  // 4. sql + 重放
  {
    const out = join(workDir, 'e2e.sql');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'j4', format: 'sql', outputPath: out, tableName: 'src', columns, connection: connInfo,
    });
    check('sql 导出 done（4 行）', msg.type === 'done' && msg.rowsWritten === 4, JSON.stringify(msg).slice(0, 100));
    const text = readFileSync(out, 'utf8');
    check('sql 是 INSERT INTO', text.includes('INSERT INTO'), text.split('\\n')[0].slice(0, 60));
    // 重放验证：导出 SQL 的表名写死了 \`db\`.\`src\`（这是导出的正确语义）。
    // 重放到 replay 表需要改写目标表名 —— 语句由我们生成，字符串替换安全。
    await admin.query('DROP TABLE IF EXISTS replay');
    await admin.query('CREATE TABLE replay LIKE src');
    await admin.query('USE \\\`' + db + '\\\`');
    const replayText = text.split('\\\`' + db + '\\\`.\\\`src\\\`').join('replay').split('\\\`src\\\`').join('replay');
    for (const stmt of replayText.split(';').map((s) => s.trim()).filter(Boolean)) {
      await admin.query(stmt);
    }
    const [cnt] = await admin.query('SELECT COUNT(*) AS n FROM replay');
    check('sql 导出可重放（4 行进 replay 表）', Number(cnt[0].n) === 4, 'n=' + cnt[0].n);
    const [equal] = await admin.query('SELECT COUNT(*) AS n FROM src s JOIN replay r ON s.id = r.id ' +
      'WHERE s.name = r.name AND s.amount = r.amount AND s.note <=> r.note AND s.ts <=> r.ts AND s.big_no = r.big_no');
    check('重放逐列一致，含微秒、特殊字符、NULL 与大整数', Number(equal[0].n) === 4);
  }

  // 筛选绑定要实际经过 mysql2 的二进制协议，不能只断言 job 携带了 params。
  {
    const out = join(workDir, 'bound.json');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'bound', format: 'json', outputPath: out, connection: connInfo, columns,
      sql: 'SELECT * FROM src WHERE name = ? AND ? = ? AND big_no = ?',
      params: ['alpha', "a?'b", "a?'b", '9007199254740993'],
    });
    const rows = msg.type === 'done' ? JSON.parse(readFileSync(out, 'utf8')) : [];
    check('筛选重查只导出匹配行，保留 BIGINT 和 DATETIME(6)',
      rows.length === 1 && rows[0].name === 'alpha' && rows[0].big_no === '9007199254740993' &&
      rows[0].ts === '2026-09-20 15:04:05.123456', msg.message);
  }

  {
    await admin.query('CREATE TABLE binary_data (v BLOB)');
    await admin.query("INSERT INTO binary_data VALUES (X'00FF80'), (X''), (NULL)");
    await admin.query('CREATE VIEW preview_view AS SELECT v FROM binary_data');
    const dump = join(workDir, 'base-only.sql');
    const tables = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'db', format: 'sql', outputPath: dump, connection: connInfo, scope: 'database', columns: [],
    });
    const sql = tables.type === 'done' ? readFileSync(dump, 'utf8') : '';
    check('整库 SQL 只含基础表，视图不会被当作数据表', sql.includes('binary_data') &&
      sql.includes('00ff80') && !sql.includes('preview_view'), tables.message);
    const out = join(workDir, 'binary.sql');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'blob', format: 'sql', outputPath: out, tableName: 'binary_data',
      columns: [{ name: 'v', dataType: 'blob' }], connection: connInfo,
    });
    if (msg.type === 'done') await admin.query(readFileSync(out, 'utf8'));
    const [rows] = await admin.query('SELECT HEX(v) AS hex FROM binary_data ORDER BY HEX(v)');
    check('SQL 重新写入后原始字节、零长度和 NULL 各两份',
      JSON.stringify(rows.map((r) => r.hex)) === JSON.stringify([null, null, '', '', '00FF80', '00FF80']), msg.message);
  }

  {
    await admin.query('CREATE TABLE json_in (id BIGINT, v VARCHAR(12))');
    const filePath = join(workDir, 'source.json');
    writeFileSync(filePath, '[{"id":9007199254740993,"v":null},{"id":9007199254740994,"v":""},{"id":9007199254740995,"v":"NULL"}]');
    const job = {
      jobId: 'import-json', filePath, format: 'json', hasHeader: false, batchSize: 100,
      mapping: ['id', 'v'], columns: [{ name: 'id', dataType: 'bigint' }, { name: 'v', dataType: 'varchar(12)', nullable: true }],
      connection: connInfo, database: db, tableName: 'json_in',
    };
    const msg = await runWorker(join(workersDir, 'import-worker.cjs'), job);
    const [rows] = await admin.query('SELECT id, v FROM json_in ORDER BY id');
    check('JSON 数字原文与三种空值在真库回读一致', msg.rowsDone === 3 && rows[0].id === '9007199254740993' &&
      rows[0].v === null && rows[1].v === '' && rows[2].v === 'NULL', msg.message);
    const retry = await runWorker(join(workersDir, 'import-worker.cjs'), { ...job, jobId: 'out-of-range', retryRows: [99], sourceVersion: msg.sourceVersion });
    const [count] = await admin.query('SELECT COUNT(*) AS n FROM json_in');
    check('越界重试没有重复导入', retry.type === 'done' && Number(count[0].n) === 3);
  }

  // 5. 导入闭环
  {
    const csv = ['name,amount,note,big_no',
      '"echo","55.10","ok",9007199254740997',
      '"foxtrot","66.20","ok2",9007199254740998',
      '"golf","77.30",NULL,9007199254740999',
      '"hotel","not-a-number","bad",1',
      ',"88.40","no-name",2'].join('\\n');
    const csvPath = join(workDir, 'in.csv');
    writeFileSync(csvPath, csv);
    const mapping = ['name', 'amount', 'note', 'big_no'];
    const importColumns = [
      { name: 'id', dataType: 'bigint', nullable: false, autoIncrement: true },
      { name: 'name', dataType: 'varchar(64)', nullable: false, autoIncrement: false },
      { name: 'amount', dataType: 'decimal(12,2)', nullable: false, autoIncrement: false },
      { name: 'note', dataType: 'text', nullable: true, autoIncrement: false },
      { name: 'ts', dataType: 'datetime(6)', nullable: true, autoIncrement: false },
      { name: 'big_no', dataType: 'bigint', nullable: false, autoIncrement: false },
    ];
    const msg = await runWorker(join(workersDir, 'import-worker.cjs'), {
      jobId: 'j5', filePath: csvPath, format: 'csv', delimiter: ',', hasHeader: true, batchSize: 100,
      mapping, columns: importColumns, connection: connInfo, database: db, tableName: 'src',
    });
    check('导入 done', msg.type === 'done', JSON.stringify(msg).slice(0, 150));
    check('导入插入 3 行（2 行被校验拒绝）', msg.rowsDone === 3, 'rowsDone=' + msg.rowsDone + ' invalid=' + msg.invalidRows);
    check('校验拒绝行被报告', msg.invalidRows === 2, 'invalidRows=' + msg.invalidRows);
    check('错误明细含行号与原因', (msg.invalidDetail || []).length === 2 && msg.invalidDetail[0].fileRow >= 2, JSON.stringify(msg.invalidDetail || []).slice(0, 120));
    const [rows] = await admin.query("SELECT name, amount, big_no FROM src WHERE name IN ('echo','foxtrot','golf')");
    check('导入行真的在库里（3 行）', rows.length === 3, 'n=' + rows.length);
    check('导入值保真（big_no 精度）', rows.some((r) => String(r.big_no) === '9007199254740999'), JSON.stringify(rows).slice(0, 120));
  }

  // 5.5 P1-10 GBK 导入（中文旧系统导出的 CSV 就是这个形态）
  {
    /**
     * 「张三」「李四」的 GBK 字节，硬编码 —— Node 没有现成的 GBK 编码器。
     *
     * 🔴 断言落在**库里的字面中文**上：如果 worker 忽略 encoding 而按 utf8 硬读，
     *    插进去的是一串替换字符（不报错），这条立刻红。这正是 P1-10 要防的形态。
     */
    const gbk = Buffer.concat([
      Buffer.from('name,amount,note,big_no\\n'),
      Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]),
      Buffer.from(',10.00,ok,9007199254741001\\n'),
      Buffer.from([0xc0, 0xee, 0xcb, 0xc4]),
      Buffer.from(',20.00,ok2,9007199254741002\\n'),
    ]);
    const gbkPath = join(workDir, 'gbk.csv');
    writeFileSync(gbkPath, gbk);
    const cols2 = [
      { name: 'id', dataType: 'bigint', nullable: false, autoIncrement: true },
      { name: 'name', dataType: 'varchar(64)', nullable: false, autoIncrement: false },
      { name: 'amount', dataType: 'decimal(12,2)', nullable: false, autoIncrement: false },
      { name: 'note', dataType: 'text', nullable: true, autoIncrement: false },
      { name: 'ts', dataType: 'datetime(6)', nullable: true, autoIncrement: false },
      { name: 'big_no', dataType: 'bigint', nullable: false, autoIncrement: false },
    ];
    const msg = await runWorker(join(workersDir, 'import-worker.cjs'), {
      jobId: 'j5b', filePath: gbkPath, format: 'csv', delimiter: ',', encoding: 'gbk', hasHeader: true,
      batchSize: 100, mapping: ['name', 'amount', 'note', 'big_no'],
      columns: cols2, connection: connInfo, database: db, tableName: 'src',
    });
    check('GBK 导入 done（2 行）', msg.type === 'done' && msg.rowsDone === 2, JSON.stringify(msg).slice(0, 120));
    const [zh] = await admin.query(
      'SELECT name FROM src WHERE big_no IN (9007199254741001,9007199254741002) ORDER BY big_no',
    );
    check(
      '🔴 GBK 中文按原文入库（不是替换字符）',
      zh.length === 2 && zh[0].name === '张三' && zh[1].name === '李四',
      JSON.stringify(zh),
    );
  }

  // 5.6 大 CSV：真 utilityProcess 与真库回读，验证首批提交时尚未读到 EOF。
  {
    const { openSync, writeSync, closeSync } = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const total = 50000;
    const invalid = 23701;
    const names = ['id', ...Array.from({ length: 11 }, (_, i) => 'c' + (i + 1))];
    const csvPath = join(workDir, 'streaming.csv');
    const createFixture = (repair = false) => {
      const fd = openSync(csvPath, 'w');
      try {
        writeSync(fd, '\\ufeff' + names.join(',') + '\\r\\n');
        for (let start = 1; start <= total; start += 1000) {
          const lines = [];
          for (let id = start; id < Math.min(total + 1, start + 1000); id++) {
            const note = id === 173 ? '"中文😀,""引号""\\r\\n下一行"'
              : id === invalid && !repair ? '宽字段'.repeat(100) : '宽字段'.repeat(14);
            lines.push([id, note, ...Array(10).fill('汉字'.repeat(10))].join(',') + '\\r\\n');
          }
          writeSync(fd, lines.join(''));
        }
      } finally {
        closeSync(fd);
      }
    };
    await admin.query('CREATE TABLE csv_stream (id INT PRIMARY KEY, ' + names.slice(1).map(n => n + ' TEXT').join(', ') + ')');
    await admin.query('CREATE TABLE csv_cancel LIKE csv_stream');
    const job = { jobId: 'csv-stream', filePath: csvPath, format: 'csv', delimiter: ',', encoding: 'utf8', hasHeader: true,
      batchSize: 1000, mapping: names, columns: names.map((name, i) => ({ name, dataType: i === 1 ? 'varchar(120)' : i ? 'text' : 'int', nullable: !!i })),
      connection: connInfo, database: db, tableName: 'csv_stream' };
    function observeImport(input, stopAfterFirstBatch = false) {
      return new Promise((resolve, reject) => {
        const child = utilityProcess.fork(join(workersDir, 'import-worker.cjs'), undefined, { stdio: 'pipe' });
        let first;
        let peakRssKiB = 0;
        let killing = false;
        const timer = setTimeout(() => { child.kill(); reject(new Error('CSV 流式专项超时')); }, 60000);
        child.on('message', msg => {
          if (msg.type === 'progress' && msg.rowsDone > 0 && !first) {
            first = msg;
            if (stopAfterFirstBatch) {
              killing = true;
              if (!child.kill()) { clearTimeout(timer); reject(new Error('工作进程取消失败')); }
            }
          }
          if (msg.type === 'progress' && !killing && msg.rowsDone % 5000 === 0 && child.pid) {
            try {
              peakRssKiB = Math.max(peakRssKiB, Number(execFileSync('ps', ['-o', 'rss=', '-p', String(child.pid)], { encoding: 'utf8' }).trim()));
            } catch { /* 工作进程在采样前已经终止，前面的样本仍有效。 */ }
          }
          if (msg.type === 'done' || msg.type === 'error') {
            clearTimeout(timer);
            resolve({ result: msg, first, peakRssKiB });
          }
        });
        child.on('exit', () => {
          clearTimeout(timer);
          if (killing) resolve({ first, cancelled: true });
          else reject(new Error('CSV 工作进程未返回终态'));
        });
        child.postMessage(input);
      });
    }

    createFixture();
    const preview = await runWorker(join(workersDir, 'import-preview-worker.cjs'), { filePath: csvPath, maxRows: 2 });
    check('大 CSV 预览只返回完整样本并识别 BOM', preview.preview?.bom === true && preview.preview.rows.length === 2 && preview.preview.rows[0].join(',') === names.join(','));
    const { result, first, peakRssKiB } = await observeImport(job);
    check('大 CSV 在 EOF 前确认首批提交', first?.rowsDone === 1000 && first.bytesRead < first.totalBytes && first.rowsRead < total);
    check('大 CSV 完成数、失败行原始记录号和耗时符合验收', result.type === 'done' && result.rowsDone === total - 1 &&
      result.totalRows === total && result.invalidRows === 1 && result.invalidDetail[0]?.fileRow === invalid + 1 && result.elapsedMs <= 60000,
      JSON.stringify(result).slice(0, 280));
    check('大 CSV 运行中采样 RSS 不超过 600 MiB', peakRssKiB > 0 && peakRssKiB <= 600 * 1024, Math.round(peakRssKiB / 1024) + ' MiB');
    const [[sentinel]] = await admin.query('SELECT c1 FROM csv_stream WHERE id=173');
    check('大 CSV 库内原样保留引号、CRLF 与多字节', sentinel?.c1 === '中文😀,"引号"\\r\\n下一行');
    const retryJob = { ...job, jobId: 'csv-retry', sourceVersion: result.sourceVersion, retryRows: [invalid - 1, invalid - 1, total + 10],
      columns: job.columns.map((column) => column.name === 'c1' ? { ...column, dataType: 'text' } : column) };
    const retry = await runWorker(join(workersDir, 'import-worker.cjs'), retryJob);
    const [[count]] = await admin.query('SELECT COUNT(*) AS n FROM csv_stream');
    check('大 CSV 重试只写一次失败记录', retry.rowsDone === 1 && Number(count.n) === total);
    createFixture(true);
    const stale = await runWorker(join(workersDir, 'import-worker.cjs'), { ...retryJob, jobId: 'csv-stale', tableName: 'csv_cancel' });
    const [[untouched]] = await admin.query('SELECT COUNT(*) AS n FROM csv_cancel');
    check('CSV 换版本后拒绝重试且不写入数据库', stale.type === 'error' && stale.code === 'SOURCE_CHANGED' && Number(untouched.n) === 0);
    const cancelled = await observeImport({ ...job, jobId: 'csv-cancel', tableName: 'csv_cancel' }, true);
    const [[partial]] = await admin.query('SELECT COUNT(*) AS n FROM csv_cancel');
    await new Promise(resolve => setTimeout(resolve, 150));
    const [[settled]] = await admin.query('SELECT COUNT(*) AS n FROM csv_cancel');
    check('取消大 CSV 保留确认过的写入并停在文件结尾之前', cancelled.cancelled &&
      Number(settled.n) >= cancelled.first.rowsDone && Number(settled.n) < total && Number(settled.n) === Number(partial.n), JSON.stringify(settled));
  }

  // 6. 导出失败 → 半截文件清理
  {
    const out = join(workDir, 'bad.csv');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'j6', format: 'csv', outputPath: out, tableName: 'src', columns, connection: connInfo,
      sql: 'SELECT * FROM nonexistent_table_xyz',
    });
    check('坏 SQL → error 消息', msg.type === 'error', JSON.stringify(msg).slice(0, 100));
    check('失败后不留半截文件', !existsSync(out), existsSync(out) ? '残留 ' + out : '已清理');
  }

  // 7. P0-1 快照导出（rows 通道）
  {
    // 🔴 故意给一个**连不通**的连接（端口 1）：快照路径必须完全不建连、不查库。
    //    这是这条用例的核心证伪能力 —— 如果实现偷偷去重查，这里会立刻失败。
    const deadConn = { host: '127.0.0.1', port: 1, user: 'nobody', password: 'x', database: db };
    const snapColumns = [
      { name: 'id', dataType: 'bigint' },
      { name: 'name', dataType: 'varchar(64)' },
    ];
    const out = join(workDir, 'snap.csv');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'j7', format: 'csv', outputPath: out, tableName: 'src', columns: snapColumns,
      connection: deadConn, rows: [['9007199254740993', 'alpha'], ['9007199254740994', 'bravo']],
      scope: 'snapshot', batchSize: 1,
    });
    check('快照导出 done（2 行，连接不可达也不受影响）', msg.type === 'done' && msg.rowsWritten === 2, JSON.stringify(msg).slice(0, 120));
    const snapText = existsSync(out) ? readFileSync(out, 'utf8') : '';
    const { parseDelimited } = require('@dbstudio/core-import');
    const snapRows = parseDelimited(snapText, ',');
    check('快照 CSV = 表头 + 2 数据行（不是整表 4 行）', snapRows.length === 3, 'rows=' + snapRows.length);
    check('快照只含选中的两行（未混入 charlie/delta）', !/charlie|delta/.test(snapText), snapText.slice(0, 80));
    check('快照 bigint 原样写出不丢精度', snapText.includes('9007199254740993'), '');
  }

  // 8. P0-1 快照列数不符 → 明确失败 + 不留半截文件
  {
    const deadConn = { host: '127.0.0.1', port: 1, user: 'nobody', password: 'x', database: db };
    const out = join(workDir, 'snap-bad.csv');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'j8', format: 'csv', outputPath: out, tableName: 'src',
      columns: [{ name: 'id', dataType: 'bigint' }, { name: 'name', dataType: 'varchar(64)' }],
      connection: deadConn, rows: [['only-one-column']], scope: 'snapshot',
    });
    check('快照列数不符 → error（不写错位文件）', msg.type === 'error' && /列数不一致/.test(String(msg.message)), JSON.stringify(msg).slice(0, 140));
    check('快照失败后不留半截文件', !existsSync(out), existsSync(out) ? '残留 ' + out : '已清理');
  }

  // 表名内含反引号，列名内含点和反引号。实际回放验证转义后仍指向原列。
  {
    const mark = String.fromCharCode(96);
    const table = 'source' + mark + 'copy';
    const column = 'column.' + mark + 'name';
    const quotedTable = mark + 'source' + mark + mark + 'copy' + mark;
    const quotedColumn = mark + 'column.' + mark + mark + 'name' + mark;
    await admin.query('CREATE TABLE ' + quotedTable + ' (' + quotedColumn + ' INT)');
    await admin.query('INSERT INTO ' + quotedTable + ' VALUES (37)');
    const out = join(workDir, 'quoted.sql');
    const result = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'quoted', format: 'sql', outputPath: out, tableName: table,
      columns: [{ name: column, dataType: 'int' }], connection: connInfo,
    });
    check('特殊库表列标识符可用于导出查询', result.type === 'done', result.message);
    if (result.type === 'done') {
      await admin.query(readFileSync(out, 'utf8'));
      const [rows] = await admin.query('SELECT ' + quotedColumn + ' FROM ' + quotedTable);
      check('带特殊标识符的生成 SQL 原样回放成功', rows.length === 2 && rows.every((row) => row[column] === 37));
    }
  }

  {
    const out = join(workDir, 'tls.json');
    const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
      jobId: 'tls', format: 'json', outputPath: out, columns: [],
      connection: { ...connInfo, ssl: { rejectUnauthorized: false } }, sql: "SHOW STATUS LIKE 'Ssl_cipher'",
    });
    const cipher = msg.type === 'done' ? JSON.parse(readFileSync(out, 'utf8'))[0]?.Value : '';
    check('导出 worker 查询实际经过 TLS', typeof cipher === 'string' && cipher.length > 0, msg.message);
  }

  {
    const { Server } = require('ssh2');
    const { generateKeyPairSync } = require('node:crypto');
    const { connect } = require('node:net');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
    let forwarded = 0;
    const gateway = new Server({ hostKeys: [privateKey] }, (client) => {
      client.on('authentication', (request) => {
        if (request.method === 'password' && request.username === 'fixture') request.accept();
        else request.reject();
      });
      client.on('ready', () => client.on('tcpip', (accept, reject, target) => {
        if (target.destIP !== CRED.host || target.destPort !== CRED.port) return reject();
        const upstream = connect(CRED.port, CRED.host, () => {
          forwarded++;
          const stream = accept();
          upstream.pipe(stream).pipe(upstream);
          stream.on('close', () => upstream.destroy());
        });
        upstream.on('error', () => upstream.destroy());
      }));
    });
    await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
    try {
      const out = join(workDir, 'ssh.csv');
      const msg = await runWorker(join(workersDir, 'export-worker.cjs'), {
        jobId: 'ssh', format: 'csv', outputPath: out, columns: [], sql: 'SELECT 81 AS val',
        connection: { ...connInfo, ssh: { host: '127.0.0.1', port: gateway.address().port, user: 'fixture', authType: 'password', password: 'local-fixture' } },
      });
      check('导出 worker 通过真实 SSH channel 完成查询', msg.type === 'done' && forwarded === 1 && readFileSync(out, 'utf8').includes('81'), msg.message);
    } finally {
      gateway.close();
    }
  }

  await admin.query('DROP DATABASE \\\`' + db + '\\\`');
  await admin.end();
  const failed = results.filter((r) => !r[1]);
  console.log('RESULT_JSON ' + JSON.stringify({ total: results.length, failed: failed.length }));
  app.exit(failed.length > 0 ? 1 : 0);
}

app.whenReady().then(main).catch((e) => {
  console.error('e2e 异常：', e);
  app.exit(2);
});
`;

// 写临时 main 脚本。⚠️ 必须放在项目目录内：Electron 的 require('electron') 与
// mysql2/exceljs 都靠 node_modules 向上解析，放 /tmp 会 MODULE_NOT_FOUND。
// 为每次运行分配独占目录，避免并发运行互删脚本或使用默认 Electron 配置。
const parent = join(ROOT, '.tmp');
mkdirSync(parent, { recursive: true });
const workDir = mkdtempSync(join(parent, 'transfer-'));
const mainScript = join(workDir, 'e2e-main.cjs');
writeFileSync(mainScript, WORKER_TEST);

const child = spawn(electronBin, [mainScript, '--no-sandbox', '--disable-gpu', '--user-data-dir=' + join(workDir, 'profile')], {
  env: {
    ...process.env,
    NODE_ENV: 'production',
    TMPDIR: workDir,
    DB_STUDIO_E2E_USER_DATA: join(workDir, 'profile'),
    // 🔴 宿主 shell 可能带着 ELECTRON_RUN_AS_NODE=1（让 Electron 退化成纯 Node，
    //    require('electron') 变 undefined）。必须显式清掉。
    ELECTRON_RUN_AS_NODE: '',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
  // cwd 设项目根：确保 worker 里 require('@dbstudio/core-import') 等包解析正常
  cwd: ROOT,
});

const watchdog = setTimeout(() => {
  console.error('⏰ 看门狗触发（120s）：e2e 挂住');
  child.kill('SIGKILL');
  rmSync(workDir, { recursive: true, force: true });
  process.exit(1);
}, 120_000);

child.on('exit', (code) => {
  clearTimeout(watchdog);
  rmSync(workDir, { recursive: true, force: true });
  process.exit(code ?? 1);
});
