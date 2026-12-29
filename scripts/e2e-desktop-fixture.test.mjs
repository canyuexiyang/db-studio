// node --test scripts/e2e-desktop-fixture.test.mjs
// 在隔离上下文中跑脚本真实的初始化和退出分支。所有 I/O 都由替身提供，绝不连接数据库、启动应用或写文件。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import ts from 'typescript';
import { quoteIdentifier } from '../packages/core-sql-ident/src/mysql.cjs';
import { detectSkip } from './verify-status.mjs';
import { withDesktopFixture } from './e2e-desktop-fixture.mjs';

// 将静态及动态 import 统一交给白名单 require，避免测试依赖 Node 实验性模块钩子。
const compiled = new Map();
function load(file, mocks, context) {
  if (!compiled.has(file)) {
    const url = new URL(file, import.meta.url);
    const source = readFileSync(url, 'utf8').replaceAll('import.meta.url', JSON.stringify(url.href));
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    compiled.set(file, new Script('(async (require, exports) => {\n' + outputText + '\n})', { filename: file }));
  }
  const run = compiled.get(file).runInNewContext(context);
  const exports = {};
  return run(name => {
    assert.ok(Object.hasOwn(mocks, name), '禁止加载未模拟的模块 ' + name);
    return mocks[name];
  }, exports).then(() => exports);
}

async function scenario(script, faults, { keep = false, installed = false } = {}) {
  const events = [], logs = [], removed = [], created = [];
  const fault = name => {
    events.push(name);
    if (faults.includes(name)) throw new Error('故障-' + name);
  };
  const exists = file => !(faults.includes('missing') && file.endsWith('/Electron'))
    && !(faults.includes('no-main') && file.endsWith('main.cjs'));
  const fs = {
    constants: { X_OK: 1, R_OK: 4 }, existsSync: exists,
    statSync: file => {
      if (!exists(file)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    accessSync: () => fault('access'),
    mkdtempSync: prefix => {
      fault('dir' + created.length);
      const dir = prefix + 'ABC123';
      created.push(dir);
      return dir;
    },
    mkdirSync: () => fault('mkdir'), writeFileSync: () => fault('file'),
    rmSync: dir => { removed.push(dir); fault('remove' + created.indexOf(dir)); },
  };
  const child = { exitCode: faults.includes('exited') ? 1 : null, signalCode: null, kill: () => fault('kill') };
  const page = {
    on: () => fault('listen'), isClosed: () => false, evaluate: async () => null,
    waitForLoadState: async () => { throw new Error('故障-ui'); },
  };
  const electron = { launch: async options => {
    fault('launch');
    assert.ok(created.includes(options.env.DB_STUDIO_E2E_USER_DATA));
    assert.equal(options.timeout, 60_000);
    return {
      process: () => {
        if (events.includes('close')) fault('process');
        return child;
      },
      firstWindow: async () => { fault('window'); return page; },
      evaluate: async () => fault('destroy'), close: async () => fault('close'),
    };
  } };
  let driverId = 0;
  class MySqlDriver {
    id = driverId++;
    async connect() { fault('connect' + this.id); }
    async query(sql) {
      if (sql.startsWith('CREATE DATABASE ')) fault('create');
      if (sql.trimStart().startsWith('CREATE TABLE ')) fault('prepare');
      if (sql.startsWith('DROP DATABASE ')) fault('drop');
    }
    async close() { fault('dbClose' + this.id); }
  }
  const mocks = {
    'node:fs': fs, 'node:path': path, 'node:url': { fileURLToPath }, 'node:child_process': {},
    'node:os': { tmpdir: () => '/mock' },
    'node:net': { createConnection() {
      fault('probe');
      return { setTimeout() {}, destroy() {}, on(event, cb) { if (event === 'connect') cb(); } };
    } },
    'playwright-core': { _electron: faults.includes('unsupported') ? undefined : electron },
    '../packages/core-driver-mysql/src/index.ts': { MySqlDriver },
    '../packages/core-ipc-codec/src/index.ts': {}, '../packages/core-mutation/src/index.ts': {},
    '../packages/core-sql-ident/src/mysql.cjs': { quoteIdentifier },
    './e2e-credentials.mjs': { mysqlFixturePassword: () => 'mock' },
    './e2e-fixture-suffix.mjs': { e2eFixtureSuffix: () => 'abcdef1234' },
  };
  const print = (...msg) => logs.push(msg.join(' '));
  const process = {
    env: { KEEP_FIXTURE: keep ? '1' : '0', DB_STUDIO_USE_DIST: installed ? '0' : '1' },
    exitCode: 0, exit(code) { this.exitCode = code; throw this; },
  };
  const context = { process, console: { log: print, error: print } };
  mocks['./e2e-desktop-fixture.mjs'] = await load('./e2e-desktop-fixture.mjs', mocks, context);
  function report(error) {
    print(String(error));
    for (const inner of error.errors ?? []) report(inner);
  }
  try { await load(script, mocks, context); }
  catch (error) {
    if (error !== process) { process.exitCode = 1; report(error); }
  }
  return { events, created, removed, exit: process.exitCode, skip: logs.some(detectSkip), output: logs.join('\n') };
}

for (const script of ['./e2e-app.mjs', './e2e-script-ui.mjs']) {
  const app = script === './e2e-app.mjs';
  test(script + ' 缺 Electron 明确跳过，不申请资源', async () => {
    const result = await scenario(script, ['missing']);
    assert.equal(result.exit, 0);
    assert.equal(result.skip, true);
    assert.deepEqual(result.events, []);
  });

  test(script + ' Playwright 无 Electron 支持时不能先开库', async () => {
    const run = await scenario(script, ['unsupported']);
    assert.equal(run.exit, 0);
    assert.equal(run.skip, true);
    assert.ok(!run.events.includes('probe') && !run.events.includes('connect0'));
  });

  test(script + ' 入口缺失或无执行权限在连接前报错', async () => {
    for (const fault of ['no-main', 'access']) {
      const result = await scenario(script, [fault]);
      assert.equal(result.exit, 1);
      assert.equal(result.skip, false);
      assert.ok(!result.events.includes('probe') && !result.events.includes('connect0'));
      assert.deepEqual(result.created, []);
    }
  });

  for (const failure of ['connect0', 'create', 'prepare', 'dbClose0', 'dir0', app ? 'mkdir' : 'dir1',
    'file', 'launch', 'window', 'listen', 'ui']) {
    test(script + ' ' + failure + ' 只清理本次获得的资源', async () => {
      const { events, created, removed, exit, skip, output } = await scenario(script, [failure]);
      assert.equal(exit, 1);
      assert.equal(skip, false);
      assert.match(output, new RegExp('故障-' + failure));
      assert.equal(events.filter(e => e === 'dbClose0').length, 1);
      const owned = !['connect0', 'create'].includes(failure);
      assert.equal(events.filter(e => e === 'drop').length, Number(owned));
      assert.deepEqual(removed.sort(), created.sort());
      assert.equal(events.filter(e => e === 'close').length, Number(['window', 'listen', 'ui'].includes(failure)));
    });
  }

  for (const fallback of ['process', 'kill']) {
    test(script + ' 关闭失败后 ' + fallback + ' 再次失败，报告每一项', async () => {
      const run = await scenario(script, ['window', 'close', fallback]);
      assert.equal(run.exit, 1);
      assert.match(run.output, new RegExp('故障-window[\\s\\S]*故障-close[\\s\\S]*故障-' + fallback));
      assert.ok(run.events.includes('drop'));
      assert.deepEqual(run.created.sort(), run.removed.sort());
    });
  }

  test(script + ' 关闭、目录与清库均失败，保留原始错误并继续其它清理', async () => {
    const faults = ['window', 'close', 'drop', 'remove0'];
    if (app) faults.push('destroy');
    const { events, created, removed, exit, output } = await scenario(script, faults);
    assert.equal(exit, 1);
    for (const fault of faults) assert.match(output, new RegExp('故障-' + fault));
    assert.ok(output.indexOf('故障-window') < output.indexOf('故障-close'));
    assert.deepEqual(removed.sort(), created.sort());
    assert.ok(events.includes('kill') && events.includes('dbClose1'));
    const exited = await scenario(script, ['window', 'close', 'exited']);
    assert.ok(!exited.events.includes('kill'));
  });
}

test('安装版不需要本地 Electron，KEEP_FIXTURE 仅保留库和目录', async () => {
  const run = await scenario('./e2e-script-ui.mjs', ['missing', 'no-main', 'window'], { keep: true, installed: true });
  assert.equal(run.exit, 1);
  assert.match(run.output, /故障-window/);
  assert.match(run.output, /KEEP_FIXTURE/);
  assert.ok(run.events.includes('close') && run.events.includes('dbClose0'));
  assert.ok(!run.events.includes('drop'));
  assert.equal(run.created.length, 2);
  assert.deepEqual(run.removed, []);
});

test('断言通过后若只有清理失败，仍须以失败退出并关闭清库连接', async () => {
  const calls = [];
  const createDriver = () => ({
    async connect() {},
    async query(sql) {
      calls.push(sql);
      if (sql.startsWith('DROP DATABASE ')) throw new Error('清库失败');
    },
    async close() { calls.push('close'); },
  });
  await assert.rejects(withDesktopFixture({ database: 'owned', createDriver },
    async () => {}, async () => calls.push('ok')), /清库失败/);
  assert.deepEqual(calls, ['CREATE DATABASE `owned`', 'USE `owned`', 'close', 'ok', 'DROP DATABASE IF EXISTS `owned`', 'close']);
});

test('正常执行仅关闭应用，成功后不再尝试终止进程', async () => {
  const events = [];
  const createDriver = () => ({
    async connect() {},
    async query(sql) { events.push(sql); },
    async close() { events.push('db-close'); },
  });
  const electron = { async launch() {
    return { async close() { events.push('close'); }, process() { assert.fail('已关闭的应用不可再取进程'); } };
  } };
  await withDesktopFixture({ database: 'fixture', createDriver, utf8mb4: true },
    async () => events.push('prepare'), async ({ launch }) => {
      await launch(electron, {});
      events.push('ok');
    });
  assert.deepEqual(events, [
    'CREATE DATABASE `fixture` CHARACTER SET utf8mb4', 'USE `fixture`', 'prepare', 'db-close',
    'ok', 'close', 'DROP DATABASE IF EXISTS `fixture`', 'db-close',
  ]);
});
