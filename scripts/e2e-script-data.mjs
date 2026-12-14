#!/usr/bin/env node
/** 从 Electron 启动构建后的 SQL 脚本 worker，再用独立 MySQL 连接核对数据与终态。 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import mysql from 'mysql2/promise';
import { e2eFixtureSuffix } from './e2e-fixture-suffix.mjs';

const suffix = e2eFixtureSuffix(() => randomUUID().replaceAll('-', '').slice(0, 16));

const root = resolve(import.meta.dirname, '..');
const worker = join(root, 'apps/desktop/dist/main/workers/sql-script-worker.cjs');
const connection = {
  host: '127.0.0.1',
  port: Number(process.env.DB_STUDIO_E2E_PORT ?? 13306),
  user: 'root',
  password: process.env.DB_STUDIO_E2E_PWD ?? 'dbstudio_local_2026',
};

function fixtureAvailable() {
  return new Promise((resolveAvailable) => {
    const socket = createConnection({ host: connection.host, port: connection.port });
    socket.setTimeout(2000);
    socket.once('connect', () => { socket.destroy(); resolveAvailable(true); });
    socket.once('error', () => resolveAvailable(false));
    socket.once('timeout', () => { socket.destroy(); resolveAvailable(false); });
  });
}

function executeScript(utilityProcess, cwd, database, statements, { onError = 'stop', afterScan, cancelAfterScan = false } = {}) {
  const jobId = randomUUID();
  const filePath = join(cwd, jobId + '.sql');
  writeFileSync(filePath, statements.join(';\n') + ';\n');
  return new Promise((resolveResult, reject) => {
    const child = utilityProcess.fork(worker, undefined, { stdio: 'pipe' });
    let scanned = false;
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('SQL 工作进程超时'));
    }, 60_000);
    child.on('message', (message) => {
      if (message?.jobId !== jobId) return;
      if (message.type === 'scan') {
        try {
          assert.equal(message.stats.statements, statements.length);
          scanned = true;
          afterScan?.(filePath, message.stats);
          if (cancelAfterScan) assert.equal(child.kill(), true);
          else child.postMessage({ type: 'execute' });
        } catch (error) {
          clearTimeout(timeout);
          child.kill();
          reject(error);
        }
      }
      if (message.type === 'done' || message.type === 'error') {
        clearTimeout(timeout);
        if (!scanned) reject(new Error(message.message ?? '工作进程未扫描脚本'));
        else resolveResult(message);
      }
    });
    child.on('exit', () => {
      clearTimeout(timeout);
      if (scanned && cancelAfterScan) resolveResult({ type: 'cancelled' });
      else reject(new Error('SQL 工作进程提前退出'));
    });
    child.postMessage({ jobId, filePath, encoding: 'utf8', onError, connection: { ...connection, database } });
  });
}

export async function run(utilityProcess, cwd) {
  const admin = await mysql.createConnection(connection);
  const database = 'e2e_scriptdata_' + suffix;
  const schema = mysql.escapeId(database);
  let created = false;
  const run = (statements, options) => executeScript(utilityProcess, cwd, database, statements, options);
  const insert = (table, id) => `INSERT INTO ${mysql.escapeId(table)} (id) VALUES (${id})`;
  const ids = async (table) => {
    const [rows] = await admin.query(`SELECT id FROM ${schema}.${mysql.escapeId(table)} ORDER BY id`);
    return rows.map((row) => row.id);
  };
  function resultFields(result, expected) {
    for (const [name, value] of Object.entries(expected)) assert.equal(result[name], value, name);
  }

  try {
    await admin.query('CREATE DATABASE ' + schema);
    created = true;
    await admin.query('USE ' + schema);
    {
      const total = 50_000;
      const statements = [
        'CREATE TABLE `odd.name` (id INT PRIMARY KEY, value VARCHAR(100)) ENGINE=InnoDB',
        'CREATE TABLE `odd other` (id INT PRIMARY KEY) ENGINE=InnoDB',
      ];
      const special = "x*/y; 中文 'quoted' /*!40101 z */";
      const values = [special, '普通内容'];
      for (let id = 1; id <= total; id++) {
        const tuple = admin.format('?', [values[(id - 1) % values.length]]);
        statements.push(`INSERT INTO ${mysql.escapeId('odd.name', true)} (id, value) VALUES (${id}, ${tuple})`);
        if (id % 97 === 0) statements.push(insert('odd other', id));
      }
      const result = await run(statements);
      const [[aggregate]] = await admin.query('SELECT COUNT(*) AS total, SUM(id) AS totalId FROM `odd.name`');
      const [[sample]] = await admin.query('SELECT value FROM `odd.name` WHERE id = 1');
      resultFields(result, { type: 'done', executed: statements.length, failed: 0, aborted: false,
        committed: statements.length, affectedRows: total + Math.floor(total / 97) });
      assert.equal(aggregate.total, total);
      assert.equal(Number(aggregate.totalId), total * (total + 1) / 2);
      assert.equal(sample.value, special);
      assert.equal((await ids('odd other')).length, Math.floor(total / 97));
      console.log('通过：生产 worker 合并跨批 50,000 行、交替表和特殊字面量保真');
    }

    for (const atBoundary of [false, true]) {
      const first = atBoundary ? 'boundary_first' : 'tail_first';
      const next = atBoundary ? 'boundary_next' : 'tail_next';
      for (const table of [first, next]) await admin.query(`CREATE TABLE ${mysql.escapeId(table)} (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await admin.query(insert(next, 9));
      const take = atBoundary ? 48 : 1;
      const statements = [insert(first, 1), insert(next, 9), ...Array.from({ length: take }, (_, i) => insert(next, i + 10))];
      if (atBoundary) statements.push(insert(first, 2));
      const result = await run(statements);
      resultFields(result, { type: 'done', aborted: true, executed: 1, committed: 0, rolledBack: 1,
        failed: take + 1, unknown: 0, affectedRows: 0 });
      assert.equal(result.errors[0]?.no, 2);
      assert.equal(result.errors[0]?.errno, 1062);
      assert.deepEqual(await ids(first), []);
      assert.deepEqual(await ids(next), [9]);
      console.log(`通过：${atBoundary ? '批次提交点' : '文件末尾'}合批失败后回滚且停止`);
    }

    await admin.query('CREATE TABLE continue_rows (id INT PRIMARY KEY) ENGINE=InnoDB');
    const continued = await run([1, 1, 2].map((id) => insert('continue_rows', id)), { onError: 'continue' });
    resultFields(continued, { type: 'done', aborted: false, executed: 2, committed: 2, failed: 1, affectedRows: 2 });
    assert.deepEqual(await ids('continue_rows'), [1, 2]);
    console.log('通过：继续模式跳过失败语句，保留前后成功写入');

    const transaction = await run(['START TRANSACTION', insert('continue_rows', 3), 'COMMIT AND CHAIN', insert('continue_rows', 4), 'ROLLBACK']);
    resultFields(transaction, { type: 'done', executed: 5, committed: 1, rolledBack: 1, unknown: 0, affectedRows: 1 });
    assert.deepEqual(await ids('continue_rows'), [1, 2, 3]);
    console.log('通过：尊重脚本的事务边界，回滚写入不计入提交');

    await admin.query('CREATE TABLE script_parent (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(20)) ENGINE=InnoDB');
    await admin.query('CREATE TABLE script_observed (label VARCHAR(20) PRIMARY KEY, observed INT) ENGINE=InnoDB');
    const sessionDependent = await run([
      "INSERT INTO script_parent (name) VALUES ('first')",
      "INSERT INTO script_parent (name) VALUES ('second')",
      "INSERT INTO script_observed (label, observed) VALUES ('parent', LAST_INSERT_ID())",
      "INSERT INTO script_parent (name) VALUES ('third')",
      "INSERT INTO script_parent (name) VALUES ('fourth')",
      "INSERT INTO script_observed (label, observed) VALUES ('count', ROW_COUNT())",
    ]);
    resultFields(sessionDependent, { type: 'done', executed: 6, committed: 6, failed: 0, affectedRows: 6 });
    const [[parent]] = await admin.query("SELECT p.name FROM script_parent p JOIN script_observed o ON p.id = o.observed WHERE o.label = 'parent'");
    const [[count]] = await admin.query("SELECT observed FROM script_observed WHERE label = 'count'");
    assert.equal(parent.name, 'second');
    assert.equal(count.observed, 1);
    console.log('通过：回读确认 LAST_INSERT_ID() 对应第二条 INSERT，ROW_COUNT() 保留上一条的行数');

    const guarded = await run([['DROP', '/*!80000 SCHEMA */', schema].join(' ')], {
      afterScan: (_file, stats) => assert.equal(stats.hasDropDatabase, true),
      cancelAfterScan: true,
    });
    resultFields(guarded, { type: 'cancelled' });
    assert.deepEqual(await ids('continue_rows'), [1, 2, 3]);
    console.log('通过：内嵌版本注释触发删库确认，扫描后取消且表仍可读取');

    const changed = await run([insert('continue_rows', 7)], {
      afterScan: (file) => writeFileSync(file, insert('continue_rows', 8) + ';\n'),
    });
    resultFields(changed, { type: 'error', code: 'SOURCE_CHANGED' });
    assert.deepEqual(await ids('continue_rows'), [1, 2, 3]);
    console.log('通过：同大小文件改写后要求重新扫描，库内无新增数据');

    const cancelled = await run([insert('continue_rows', 9)], {
      afterScan: () => assert.equal(readdirSync(cwd).some((name) => name.startsWith('dbstudio-import-')), false),
      cancelAfterScan: true,
    });
    resultFields(cancelled, { type: 'cancelled' });
    assert.equal(readdirSync(cwd).some((name) => name.startsWith('dbstudio-import-')), false);
    assert.deepEqual(await ids('continue_rows'), [1, 2, 3]);
    console.log('通过：扫描后终止 utilityProcess，快照无磁盘残留且未写入数据库');
  } finally {
    try {
      if (created) await admin.query('DROP DATABASE ' + schema);
    } finally {
      await admin.end();
    }
  }
}

if (!process.versions.electron) {
  const electron = join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  if (!existsSync(worker)) throw new Error('SQL 脚本 worker 尚未构建，请先运行 npm run build');
  if (!existsSync(electron) || !await fixtureAvailable()) {
    console.log('跳过：未找到 Electron 或本机 MySQL fixture');
    process.exit(0);
  }

  const workDir = mkdtempSync(join(tmpdir(), 'dbstudio-script-data-'));
  const mainScript = join(workDir, 'main.cjs');
  writeFileSync(mainScript, `
const { app, utilityProcess } = require('node:module').createRequire(${JSON.stringify(join(root, 'package.json'))})('electron');
app.whenReady()
  .then(() => import(${JSON.stringify(import.meta.url)}))
  .then((test) => test.run(utilityProcess, ${JSON.stringify(workDir)}))
  .then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
`);
  const proc = spawn(electron, [mainScript, '--user-data-dir=' + join(workDir, 'profile'), '--disable-gpu'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '', TMPDIR: workDir, DB_STUDIO_E2E_USER_DATA: join(workDir, 'profile') },
    stdio: 'inherit',
  });
  const watchdog = setTimeout(() => {
    console.error('SQL 脚本真库验证超过 120 秒');
    proc.kill('SIGKILL');
  }, 120_000);
  try {
    process.exitCode = await new Promise((resolveCode, reject) => {
      proc.once('error', reject);
      proc.once('exit', (code) => resolveCode(code ?? 1));
    });
  } finally {
    clearTimeout(watchdog);
    rmSync(workDir, { recursive: true, force: true });
  }
}
