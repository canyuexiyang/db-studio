/**
 * 查询工作区回归。运行真实 App 和 CodeMirror，在 demo 后端边界记录查询、
 * 表格提交、导入导出、文件读写和元数据请求，不需要 MySQL。
 * 用法：node scripts/e2e-query-workspace.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const cache = join(homedir(), 'Library/Caches/ms-playwright');
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  ?? (existsSync(cache) ? readdirSync(cache).filter((name) => name.startsWith('chromium-')).sort().reverse()
    .map((name) => join(cache, name, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'))
    .find(existsSync) : undefined);
if (!executablePath) {
  console.log('⏭️ 跳过查询工作区验证：未找到 Chromium，可设置 PLAYWRIGHT_CHROMIUM_EXECUTABLE');
  process.exit(0);
}
const server = await createServer({
  configFile: join(root, 'apps/desktop/renderer/vite.config.ts'),
  cacheDir: process.env.DB_STUDIO_QUERY_VITE_CACHE ?? join(root, '.tmp/e2e-query-workspace/vite'),
  // 仅改工作区里的 preview-runtime.cjs 时，Vite 可能沿用上次的 core-import/preview。
  // 每次查询回归都重新预构建依赖，让浏览器验证当前源码。
  optimizeDeps: { force: true },
  server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
});
const outcomeHarness = `
  import { pickBackend } from '/src/backend.ts';
  import { buildDemoPayload } from '/src/demoData.ts';
  import { encodeColumnar } from ${JSON.stringify(`/@fs${join(root, 'packages/core-ipc-codec/src/index.ts')}`)};
  const backend = pickBackend();
  const trace = window.queryTrace = { runs: [], cancels: [], opens: [], exports: [], exportBatches: [], saves: [], mutations: [] };
  const pending = new Map();
  let currentDatabase = null;
  const historyList = backend.historyList;
  backend.historyList = async (connId, limit, options) => window.queryHistoryFixture
    ? window.queryHistoryFixture.filter((row) =>
      (!connId || row.connectionId === connId) &&
      (options?.success === undefined || options.success === row.success) &&
      (options?.starred === undefined || options.starred === row.starred) &&
      row.sql.includes(options?.keyword ?? ''),
    ).slice(0, limit)
    : historyList(connId, limit, options);
  const schemaGetTable = backend.schemaGetTable;
  const listeners = window.progressListeners = new Set();
  backend.onQueryProgress = cb => {
    listeners.add(cb);
    return () => listeners.delete(cb);
  };
  backend.queryRun = async (req) => {
    trace.runs.push(req);
    if (req.database) currentDatabase = req.database;
    if (/^USE log_db$/i.test(req.sql.trim().replace(/;$/, ''))) {
      currentDatabase = 'log_db';
      return { cancelled: false, currentDatabase, elapsedMs: 1, rowCount: 0, payload: encodeColumnar([], []), statementKind: 'other' };
    }
    if (req.sql.includes('batch_wait')) await new Promise((resolve) => { window.releaseBatch = resolve; });
    if (req.sql.includes('batch_error') && !window.batchErrorCleared) throw new Error('测试语句执行失败');
    if (req.sql.includes('batch_database')) {
      return { cancelled: false, currentDatabase, elapsedMs: 2, rowCount: 1, payload: encodeColumnar([[currentDatabase]], ['库名']) };
    }
    if (req.sql.includes('151515')) {
      const payload = encodeColumnar([[12.5, true, new Uint8Array([1]), new Date(0)]], ['amount', 'enabled', 'raw', 'at']);
      return { cancelled: false, elapsedMs: 1, rowCount: 1, payload, truncated: false };
    }
    if (req.sql.includes('150256')) {
      // 最后一行放大 BLOB，前 99 行仍可正常渲染。测试只需列式载荷，不创建等大的行数组。
      const payload = encodeColumnar(Array.from({ length: 100 }, () => [new Uint8Array([1])]), ['blob']);
      payload.buffers[2] = new ArrayBuffer(54 * 1024 * 1024);
      new Uint32Array(payload.buffers[1])[100] = payload.buffers[2].byteLength;
      return { cancelled: false, elapsedMs: 1, rowCount: 100, payload, truncated: false };
    }
    if (req.sql.includes('152048')) {
      const { queryId, progressId } = req;
      for (const next of listeners) {
        next({ queryId, progressId, loadedRows: 128, payload: buildDemoPayload(128) });
        next({ queryId, progressId: 'other', loadedRows: 512, payload: buildDemoPayload(512) });
      }
      await new Promise(resolve => { window.finishStream = resolve; });
      return { cancelled: false, elapsedMs: 10, rowCount: 513, payload: buildDemoPayload(513), truncated: false };
    }
    if (req.sql.includes('314159')) {
      await new Promise((resolve) => pending.set(req.queryId, resolve));
      pending.delete(req.queryId);
      return { cancelled: true, elapsedMs: 10, rowCount: 0, payload: buildDemoPayload(0), truncated: false };
    }
    const compound = req.sql.includes('compound_key');
    const field = (name, original = name) => ({
      name, typeCode: 0, sourceColumn: original, sourceDatabase: 'order_db', sourceTable: 'compound_key',
    });
    const payload = req.sql.includes('filter_export') ? encodeColumnar([['only-match'], ['excluded']], ['内容']) :
      req.sql.includes('snapshot_before') ? encodeColumnar([['a', '1', '甲'], ['b', '1', '乙']], ['租户', '编号', '内容']) :
      req.sql.includes('snapshot_after') ? encodeColumnar([['b', '1', '乙'], ['a', '1', '新']], ['租户', '编号', '内容']) :
      !compound ? buildDemoPayload(1) : req.sql.includes('missing_key')
      ? encodeColumnar([['1', '完整键']], [field('alias_id', 'id'), field('missing_key')])
      : encodeColumnar([['1']], [field('id', req.sql.includes('user_id AS id') ? 'user_id' : 'id')]);
    return {
      cancelled: false, elapsedMs: 2, rowCount: payload.rowCount, payload, truncated: req.sql.includes('888889') || req.sql.includes('snapshot_before'),
      source: /FROM/i.test(req.sql)
        ? { database: req.sql.includes('log_db.') ? 'log_db' : null, table: compound ? 'compound_key' : 'user' } : null,
    };
  };
  backend.queryCancel = async (id) => {
    trace.cancels.push(id);
    const resolve = pending.get(id);
    resolve?.();
    return Boolean(resolve);
  };
  backend.schemaGetTable = async (connId, database, table) => {
    trace.opens.push({ connId, database, table });
    if (window.pauseQuerySchema) {
      await new Promise((resolve) => { window.releaseQuerySchema = resolve; });
    }
    const result = await schemaGetTable(connId, database, table);
    if (table === 'blank_pure') {
      result.table.columns = result.table.columns.map((column) => ({ ...column, defaultValue: '1' }));
    }
    if (table === 'compound_key') {
      result.table.columns = result.table.columns.map((column) => ({
        ...column, isPrimaryKey: column.name === 'id',
      }));
      result.table.columns.push({ ...result.table.columns[0], name: 'missing_key', isPrimaryKey: true });
    }
    return result;
  };
  const open = backend.queryOpenTable;
  trace.tableQueries = [];
  backend.queryOpenTable = (req) => {
    trace.tableQueries.push(req);
    return req.table === 'blank_pure'
      ? Promise.resolve({ payload: buildDemoPayload(0), rowCount: 0, elapsedMs: 1, truncated: false })
      : open(req);
  };
  backend.mutationApply = async (req) => {
    trace.mutations.push(req);
    await new Promise((resolve) => { window.finishMutation = resolve; });
    throw new Error('模拟写入失败');
  };
  backend.exportPickPath = async () => '/unused-test-output.csv';
  backend.exportStart = async (req) => {
    trace.exports.push(req);
    if (req.scope === 'snapshot' && req.snapshotRowCount > 0) return { jobId: 'query-snapshot-fixture' };
    throw new Error('测试接缝：未写入文件');
  };
  backend.exportSnapshotWrite = async (batch) => { trace.exportBatches.push(batch); };
  backend.sqlFilePick = async () => '/unused-test-input.sql';
  backend.sqlFileRead = async (path) => ({ path, text: 'SELECT 409;', encoding: 'utf-8', stamp: null });
  backend.sqlFileSave = async (req) => {
    trace.saves.push(req);
    return { path: '/unused-test-saved.sql', stamp: null, conflict: false };
  };
  await import('/src/main.tsx?app');
`;

let browser;
let failed = 0;
const sessionKey = 'dbstudio.session.v1';
const sqlPane = (page) => page.locator('.ws-tab-pane:not(.hidden) .sql-editor');
const editor = (page) => sqlPane(page).locator('.cm-content');
const runAll = (page) => sqlPane(page).getByTestId('sql-run-all');
const withSql = (initialSql, database = 'order_db') => ({ kind: 'query', connId: 'c1', database, initialSql });

async function setupPage(context, { tabs, activeIndex = 0, mainWindow = true, pauseSchema = false } = {}) {
  const page = await context.newPage();
  if (pauseSchema) {
    await page.addInitScript(() => { window.pauseQuerySchema = true; });
  }
  if (!mainWindow) {
    await page.addInitScript(() => {
      window.dbStudioInitialTab = { connId: 'c1', database: 'order_db', table: 'user' };
    });
  }
  if (tabs) {
    await page.addInitScript(({ key, tabs, activeIndex }) => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', 'yes');
      localStorage.setItem(key, JSON.stringify({ version: 1, savedAt: Date.now(), tabs, activeIndex }));
    }, { key: sessionKey, tabs, activeIndex });
  }
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator('.tree-row').first().waitFor();
  if (tabs?.[activeIndex]?.kind === 'query' && !pauseSchema) await editor(page).waitFor();
  return page;
}

async function enterSql(page, sql) {
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  if (sql === '') await page.keyboard.press('Backspace');
  else await page.keyboard.insertText(sql);
  await page.waitForFunction((value) =>
    document.querySelector('.ws-tab-pane:not(.hidden) .cm-content')?.textContent === value, sql);
}

async function readTrace(page, key, count) {
  await page.waitForFunction(({ key, count }) => window.queryTrace[key].length >= count, { key, count });
  return page.evaluate((key) => window.queryTrace[key], key);
}

async function verify(label, test) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  context.setDefaultTimeout(12_000);
  await context.route((url) => url.pathname === '/src/main.tsx' && !url.search, (route) =>
    route.fulfill({ contentType: 'text/javascript', body: outcomeHarness }));
  try {
    await test(context);
    console.log(`通过 ${label}`);
  } catch (error) {
    failed++;
    console.error(`失败 ${label}: ${error.message}`);
  } finally {
    await context.close();
  }
}

try {
  await server.listen();
  browser = await chromium.launch({ executablePath, headless: true });
  await verify('导入向导可打开，JSON 预演保真，失败行号缺失时禁止重试', async (context) => {
    const table = { kind: 'table', connId: 'c1', database: 'order_db', tableName: 'order' };
    const page = await setupPage(context, { tabs: [table] });
    await page.evaluate(async () => {
      const { pickBackend } = await import('/src/backend.ts');
      const backend = pickBackend();
      backend.importPickPath = async () => '/unused-test-input.json';
      backend.importPeek = async () => ({
        format: 'json', delimiter: null,
        rows: [['user_id', 'remark'], ['9007199254740993', null], ['177', ''], ['178', 'NULL'], ['179', '\\N']],
      });
      const subscribe = backend.onTransferEvent;
      backend.onTransferEvent = (type, listener) => {
        if (type !== 'import') return subscribe(type, listener);
        window.importResult = listener;
        return () => { delete window.importResult; };
      };
      backend.importStart = async (request) => {
        window.importRequest = request;
        return { jobId: 'test-import' };
      };
    });
    await page.getByTestId('btn-import').click();
    await page.getByTestId('import-pick-file').click();
    await page.getByTestId('import-next-3').click();
    await page.getByTestId('import-preview-sql').click();
    const title = await page.locator('.import-title').boundingBox();
    const steps = page.getByTestId('wizard-steps');
    assert.ok((await steps.boundingBox()).y > title.y + title.height, '步骤须与库表名分行显示');
    assert.match(await steps.locator('[aria-current="step"]').innerText(), /预览校验/);
    const sql = await page.getByTestId('import-sql-preview').locator('pre').innerText();
    assert.equal(sql, "INSERT INTO `order_db`.`order` (`user_id`, `remark`) VALUES " +
      "('9007199254740993', NULL), ('177', ''), ('178', 'NULL'), ('179', _utf8mb4 X'5c4e');");
    await page.getByTestId('import-next-4').click();
    await page.getByTestId('import-confirm').click();
    await page.waitForFunction(() => window.importRequest);
    assert.equal(await page.evaluate(() => window.importRequest.emptyAsNull), false);
    await page.evaluate(() => window.importResult({
      jobId: 'test-import', type: 'done', rowsDone: 4, totalRows: 1008,
      invalidRows: 1004, invalidDetailsTruncated: true,
      invalidDetail: Array.from({ length: 1000 }, (_, i) => ({ fileRow: i + 5, column: 'user_id', reason: '需要整数' })),
    }));
    const done = await page.getByTestId('import-done').innerText();
    assert.match(done, /1004 行校验未通过/);
    assert.match(done, /失败明细仅保留前 1000 项/);
    assert.equal(await page.getByTestId('import-retry').count(), 0);
  });
  await verify('全默认值空行可预演，提交中防止重入，失败后保留草稿', async (context) => {
    const table = { kind: 'table', connId: 'c1', database: 'order_db', tableName: 'blank_pure' };
    const page = await setupPage(context, { tabs: [table] });
    await page.getByTestId('grid-state-add-blank-row').click();
    const count = () => page.locator('.statusbar').getAttribute('data-dirty-count');
    assert.equal(await count(), '1');
    await page.keyboard.press('Meta+w');
    await page.getByTestId('tab-dirty-close-cancel').click();
    await page.keyboard.press('Meta+s');
    const confirm = page.getByTestId('preview-confirm');
    const preview = await page.getByTestId('preview-sql').textContent();
    assert.match(preview, /INSERT INTO .*blank_pure.*\(\) VALUES \(\)/);
    await confirm.click();
    const [job] = await readTrace(page, 'mutations', 1);
    assert.equal(job.statements.length, 1);
    assert.equal(job.statements[0].sql, 'INSERT INTO `order_db`.`blank_pure` () VALUES ()');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Meta+s');
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await page.evaluate(() => window.queryTrace.mutations.length), 1);
    await page.evaluate(() => window.finishMutation());
    await confirm.waitFor({ state: 'hidden' });
    assert.equal(await count(), '1');
  });
  await verify('切库后工具栏和编辑器快捷键使用同一执行上下文', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 123;')] });
    await sqlPane(page).getByTestId('sql-db-select').selectOption('log_db');
    await runAll(page).click();
    await readTrace(page, 'runs', 1);
    const shortcuts = ['ControlOrMeta+r', 'ControlOrMeta+Enter', 'ControlOrMeta+Shift+x'];
    for (const [index, shortcut] of shortcuts.entries()) {
      await runAll(page).waitFor();
      await editor(page).click();
      await page.keyboard.press(shortcut);
      await readTrace(page, 'runs', index + 2);
    }
    const runs = await readTrace(page, 'runs', 4);
    assert.deepEqual(runs.map(({ connId, database }) => [connId, database]), Array(4).fill(['c1', 'log_db']));
    assert.match(runs[3].sql, /^EXPLAIN FORMAT=JSON/i);
  });

  await verify('SQL 批次即时发布结果，USE 和失败续跑保留实际数据库', async (context) => {
    const first = withSql("USE log_db; SELECT DATABASE() AS batch_database; SELECT 'batch_wait'; SELECT 'batch_error'; SELECT 'batch_tail';");
    const page = await setupPage(context, { tabs: [first, withSql('SELECT 321;')] });
    const queryTabs = page.locator('.ws-tab[data-tab-id^="q"]');
    await runAll(page).click();
    await readTrace(page, 'runs', 3);
    const visible = sqlPane(page).getByTestId('sql-result-tabs');
    await visible.locator('.sql-tab').nth(1).click();
    await sqlPane(page).locator('.grid-cell[data-col="0"]').getByText('log_db', { exact: true }).waitFor();
    assert.deepEqual((await readTrace(page, 'runs', 3)).map(({ database }) => database), ['order_db', 'log_db', 'log_db']);
    await page.evaluate(() => window.releaseBatch());
    await sqlPane(page).getByTestId('sql-resume-banner').waitFor();
    if (process.env.DB_STUDIO_SCREENSHOT_DIR) {
      const log = sqlPane(page).getByTestId('sql-batch-log');
      await log.locator('summary').click();
      await log.locator('li[data-status="failed"]').waitFor();
      await page.screenshot({ animations: 'disabled', path: join(process.env.DB_STUDIO_SCREENSHOT_DIR, 'batch16.png') });
      await log.locator('summary').click();
    }
    await sqlPane(page).getByTestId('sql-locate-statement').click();
    const offset = await editor(page).evaluate((editor) => {
      const selection = window.getSelection();
      const preceding = document.createRange();
      preceding.setStart(editor, 0);
      preceding.setEnd(selection.anchorNode, selection.anchorOffset);
      return preceding.toString().length;
    });
    assert.equal(offset, first.initialSql.indexOf("SELECT 'batch_error'"));
    await queryTabs.nth(1).click();
    await runAll(page).click();
    assert.equal((await readTrace(page, 'runs', 5))[4].database, 'order_db');
    await queryTabs.nth(0).click();
    await page.evaluate(() => { window.batchErrorCleared = true; });
    await sqlPane(page).getByTestId('sql-resume-continue').click();
    assert.deepEqual((await readTrace(page, 'runs', 7)).slice(-2).map(({ database }) => database), ['log_db', 'log_db']);
  });

  await verify('超过二十条的批次保留最后的失败和逐句执行记录', async (context) => {
    const statements = Array.from({ length: 21 }, (_, index) => `SELECT ${index};`);
    const page = await setupPage(context, { tabs: [withSql([...statements, "SELECT 'batch_error';", 'SELECT 999;'].join('\n'))] });
    await runAll(page).click();
    await sqlPane(page).getByTestId('sql-resume-banner').waitFor();
    await sqlPane(page).getByText('测试语句执行失败', { exact: true }).waitFor();
    const log = sqlPane(page).getByTestId('sql-batch-log');
    await log.locator('summary').click();
    const failure = log.locator('li[data-status="failed"]');
    assert.match(await failure.innerText(), /第 22 条\s+失败\s+order_db\s+\d+ ms/);
    assert.match(await log.locator('li[data-status="pending"]').innerText(), /第 23 条/);
    assert.equal((await readTrace(page, 'runs', 22)).length, 22);
  });

  await verify('结果列类型提示与列式协议一致', async context => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 151515;')] });
    await runAll(page).click();
    const headers = sqlPane(page).locator('.grid-header-cell[data-col]');
    await headers.first().waitFor();
    assert.deepEqual(await headers.evaluateAll(cells => cells.map(c => c.title.split('\n')[0])),
      ['amount · F64', 'enabled · BOOL', 'raw · BIN', 'at · DATE']);
  });

  await verify('窗口超出 256 MiB 时保护前台并释放最旧结果，返回不自动重跑', async context => {
    const page = await setupPage(context, { tabs: Array.from({ length: 5 }, (_, i) => withSql('SELECT 150256, ' + i + ';')) });
    const tabs = page.locator('.ws-tab[data-tab-id^="q"]');
    for (let i = 0; i < 5; i++) {
      await tabs.nth(i).click();
      await runAll(page).click();
      await sqlPane(page).locator('.grid-row').first().waitFor({ timeout: 4000 });
    }
    await tabs.first().click();
    await sqlPane(page).getByTestId('query-released').waitFor({ timeout: 4000 });
    assert.match(await editor(page).textContent(), /SELECT 150256, 0/);
    assert.match(await page.getByTestId('result-memory').innerText(), /217 \/ 256 MiB/);
    assert.equal((await readTrace(page, 'runs', 5)).length, 5);
  });

  await verify('首批结果在完成前展示，忽略其他请求且结束后退订', async context => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 152048;')] });
    await runAll(page).click();
    const [{ progressId }] = await readTrace(page, 'runs', 1);
    assert.ok(progressId, '发起执行时须注册独立分段标识');
    const preview = page.getByTestId('query-progress');
    await preview.locator('.grid-row').first().waitFor({ timeout: 4000 });
    assert.match(await preview.innerText(), /128/);
    assert.ok(await runAll(page).isDisabled());
    assert.equal(await sqlPane(page).locator('[data-testid^="sql-export-result-"]:visible').count(), 0);
    if (process.env.DB_STUDIO_SCREENSHOT_DIR) {
      await page.screenshot({ animations: 'disabled', path: join(process.env.DB_STUDIO_SCREENSHOT_DIR, 'stream15.png') });
    }
    await page.evaluate(() => window.finishStream());
    await preview.waitFor({ state: 'hidden' });
    await page.getByTestId('sql-result-tabs').waitFor();
    assert.equal(await page.evaluate(() => window.progressListeners.size), 0);
    assert.equal((await readTrace(page, 'runs', 1)).length, 1);
  });

  await verify('运行中快捷键不重入，取消后不执行后续语句', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 314159; SELECT 271828;')] });
    await runAll(page).click();
    const [{ queryId }] = await readTrace(page, 'runs', 1);
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+r');
    await page.keyboard.press('ControlOrMeta+Shift+x');
    await page.keyboard.press('ControlOrMeta+.');
    assert.deepEqual(await readTrace(page, 'cancels', 1), [queryId]);
    await page.waitForFunction(() =>
      !document.querySelector('.ws-tab-pane:not(.hidden) [data-testid="sql-run-all"]')?.disabled);
    assert.deepEqual((await readTrace(page, 'runs', 1)).map(({ sql }) => sql.replace(/;$/, '')), ['SELECT 314159']);
    assert.equal(await sqlPane(page).getByText('从失败处继续', { exact: true }).count(), 0);
  });

  await verify('多语句收到已取消返回值便停止', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 314159; SELECT 271828;')] });
    await runAll(page).click();
    await readTrace(page, 'runs', 1);
    await sqlPane(page).getByRole('button', { name: /取消查询/ }).click();
    await page.waitForFunction(() =>
      !document.querySelector('.ws-tab-pane:not(.hidden) [data-testid="sql-run-all"]')?.disabled);
    assert.deepEqual((await readTrace(page, 'runs', 1)).map(({ sql }) => sql.replace(/;$/, '')), ['SELECT 314159']);
  });

  await verify('放弃危险语句确认后整批停下', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('DELETE FROM user; SELECT 271828;')] });
    await runAll(page).click();
    await page.getByTestId('danger-confirm').getByRole('button', { name: '取消', exact: true }).click();
    await page.waitForFunction(() =>
      !document.querySelector('.ws-tab-pane:not(.hidden) [data-testid="sql-run-all"]')?.disabled);
    assert.deepEqual(await page.evaluate(() => window.queryTrace.runs), []);
  });

  await verify('复用查询历史保留选中草稿，显示原连接、耗时与取消状态', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 481')] });
    await page.evaluate(() => {
      window.queryHistoryFixture = [{
        id: 91, connectionId: 'c1', database: 'log_db', sql: 'SELECT 482',
        success: false, error: '已取消', durationMs: 17, rowCount: 0, executedAt: Date.now(), starred: false,
      }];
    });
    await editor(page).click();
    await page.keyboard.press('ControlOrMeta+a');
    await sqlPane(page).getByTestId('sql-recent').click();
    const row = sqlPane(page).getByTestId('sql-recent-item').filter({ hasText: 'SELECT 482' });
    await row.click();
    assert.match(await editor(page).textContent(), /^SELECT 481\s*;\s*SELECT 482$/);
    assert.deepEqual(await page.evaluate(() => window.queryTrace.runs), []);
    await sqlPane(page).getByTestId('sql-recent').click();
    const recentText = await row.innerText();
    assert.match(recentText, /已取消.*17 ms|17 ms.*已取消/s);
    assert.match(recentText, /prod_order/);
    await sqlPane(page).getByText('查看查询历史', { exact: true }).click();
    const history = page.getByRole('dialog', { name: '查询历史' });
    const historyText = await history.getByRole('button', { name: /SELECT 482/ }).innerText();
    assert.match(historyText, /已取消.*17 ms|17 ms.*已取消/s);
    assert.match(historyText, /prod_order/);
    await history.getByRole('button', { name: '追加到编辑器' }).click();
    assert.match(await editor(page).textContent(), /^SELECT 481\s*;\s*SELECT 482\s*;\s*SELECT 482$/);
  });

  await verify('查询摘要使用执行时的连接和库，切库后标明差异与截断', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 888889; SELECT 888890;')] });
    await runAll(page).click();
    await readTrace(page, 'runs', 2);
    await sqlPane(page).getByTestId('sql-db-select').selectOption('log_db');
    const summary = sqlPane(page).locator('.sql-message').first();
    await summary.waitFor();
    assert.match(await summary.innerText(), /prod_order.*order_db/s);
    assert.match(await summary.innerText(), /与当前查询目标不同/);
    assert.match(await summary.innerText(), /执行全部.*第 1\/2 条/s);
    assert.match(await summary.innerText(), /结果已截断/);
    await sqlPane(page).locator('[data-testid^="sql-result-tab-"]').nth(1).click();
    assert.match(await summary.innerText(), /执行全部.*第 2\/2 条/s);
    assert.doesNotMatch(await summary.innerText(), /结果已截断/);
  });

  await verify('结果行缺少复合键的一列时，打开源表不带部分键条件', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT id FROM compound_key;')] });
    await runAll(page).click();
    await sqlPane(page).locator('.grid-cell[data-col="0"]').first().click();
    await sqlPane(page).getByTestId('sql-open-editable').click();
    const [query] = await readTrace(page, 'tableQueries', 1);
    assert.equal(query.table, 'compound_key');
    assert.equal(query.where, null);
    assert.deepEqual(query.whereParams, []);
    await page.getByText(/缺少.*missing_key/).waitFor();
  });

  await verify('真实键列使用别名时仍能定位完整复合键', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT id AS alias_id, missing_key FROM compound_key;')] });
    await runAll(page).click();
    const column = sqlPane(page).locator('.grid-header-cell').filter({ hasText: 'alias_id' });
    assert.match(await column.getAttribute('title'), /order_db\.compound_key\.id/);
    await sqlPane(page).locator('.grid-cell[data-col="0"]').first().click();
    await sqlPane(page).getByTestId('sql-open-editable').click();
    const [query] = await readTrace(page, 'tableQueries', 1);
    assert.equal(query.table, 'compound_key');
    assert.match(query.where, /`id` = \?.*AND.*`missing_key` = \?/);
    assert.deepEqual(query.whereParams, ['1', '完整键']);
  });

  await verify('普通列伪装成键列别名时不使用别名值定位', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT user_id AS id FROM compound_key;')] });
    await runAll(page).click();
    await sqlPane(page).locator('.grid-cell[data-col="0"]').first().click();
    await sqlPane(page).getByTestId('sql-open-editable').click();
    const [query] = await readTrace(page, 'tableQueries', 1);
    assert.equal(query.table, 'compound_key');
    assert.equal(query.where, null);
    assert.deepEqual(query.whereParams, []);
  });

  await verify('快照按复合键匹配重排结果，明确截断的覆盖范围', async (context) => {
    const page = await setupPage(context, { tabs: [withSql("SELECT 'snapshot_before';")] });
    const trigger = sqlPane(page).getByRole('button', { name: '结果快照', exact: true });
    await runAll(page).click();
    await trigger.click();
    const modal = page.getByRole('dialog', { name: '结果快照' });
    await modal.getByRole('button', { name: '保存当前结果' }).click();
    await modal.getByRole('button', { name: '关闭' }).click();
    await enterSql(page, "SELECT 'snapshot_after';");
    await runAll(page).click();
    await sqlPane(page).getByText('新', { exact: true }).waitFor();
    await trigger.click();
    await modal.getByLabel('对比方式').selectOption('key');
    await modal.getByRole('checkbox', { name: '租户' }).check();
    await modal.getByRole('checkbox', { name: '编号' }).check();
    await modal.getByRole('button', { name: '与当前结果对比' }).click();
    assert.match(await modal.getByRole('status').innerText(), /匹配 2 行.*1 处不同.*当前结果中 0 行/);
    await modal.getByText(/仅对比已载入的行/).waitFor();
    assert.match(await modal.locator('.result-snapshot-changes').innerText(), /当前第 2 行.*甲 → 新/);
    await modal.getByRole('button', { name: '当前第 2 行 · 内容' }).click();
    await modal.waitFor({ state: 'hidden' });
    await sqlPane(page).locator('.grid-cell.focus[data-col="2"]').getByText('新', { exact: true }).waitFor();
  });

  await verify('查询可分别最大化，快捷键用当前本地筛选快照导出', async (context) => {
    const page = await setupPage(context, { tabs: [withSql("SELECT 'filter_export';")] });
    const layout = sqlPane(page).getByLabel('查询布局');
    await runAll(page).click();
    await sqlPane(page).getByText('only-match', { exact: true }).waitFor();
    await editor(page).click();
    await page.keyboard.press('Meta+Shift+e');
    await page.getByTestId('export-modal').waitFor();
    await page.keyboard.press('Escape');
    await page.getByTestId('export-modal').waitFor({ state: 'hidden' });
    await layout.selectOption('sql');
    await sqlPane(page).locator('.sql-results').waitFor({ state: 'hidden' });
    await layout.selectOption('grid');
    await editor(page).waitFor({ state: 'hidden' });
    const filter = sqlPane(page).getByRole('searchbox', { name: '本地筛选查询结果' });
    await filter.fill('only-match');
    await sqlPane(page).getByText('匹配 1 / 2 行（已加载）').waitFor();
    await page.keyboard.press('Meta+Shift+e');
    assert.equal(await page.getByTestId('export-scope-loaded').isChecked(), true);
    assert.match(await page.getByTestId('export-scope-hint-matched').innerText(), /忽略本地筛选/);
    await page.getByTestId('export-start').click();
    const [result] = await readTrace(page, 'exports', 1);
    assert.equal(result.scope, 'snapshot');
    assert.equal(result.snapshotRowCount, 1);
    const [batch] = await readTrace(page, 'exportBatches', 1);
    assert.deepEqual(batch.rows, [['only-match']]);
  });

  await verify('查询收藏可按库或自定义名称分组，并支持组合搜索', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT 1;')] });
    await page.evaluate(() => {
      window.queryHistoryFixture = Array.from({ length: 204 }, (_, i) => ({
        id: i + 1, connectionId: 'c1', database: 'order_db', sql: 'SELECT 999',
        success: true, error: null, durationMs: 1, rowCount: 1, executedAt: Date.now(), starred: false,
      })).concat([
        { id: 400, connectionId: 'c1', database: 'order_db', sql: 'SELECT 777', success: true, durationMs: 3, starred: true },
        { id: 401, connectionId: 'c1', database: 'log_db', sql: 'SELECT 778', success: true, durationMs: 3, starred: true },
      ]);
    });
    const open = async () => {
      await sqlPane(page).getByTestId('sql-recent').click();
      await sqlPane(page).getByText('查看查询历史', { exact: true }).click();
      const dialog = page.getByRole('dialog', { name: '查询历史' });
      await dialog.getByLabel('历史范围').selectOption('favorites');
      return dialog;
    };
    const dialog = await open();
    await dialog.getByRole('heading', { name: 'prod_order / order_db' }).waitFor();
    await dialog.getByRole('heading', { name: 'prod_order / log_db' }).waitFor();
    await dialog.getByRole('button', { name: /SELECT 777/ }).click();
    await dialog.getByLabel('收藏分组').fill('日常排查');
    await dialog.getByRole('button', { name: '保存分组' }).click();
    await dialog.getByRole('heading', { name: '日常排查' }).waitFor();
    await dialog.getByRole('button', { name: '关闭' }).click();
    await open();
    await dialog.getByRole('heading', { name: '日常排查' }).waitFor();
    await dialog.getByLabel('搜索 SQL').fill('778');
    await dialog.getByRole('heading', { name: '日常排查' }).waitFor({ state: 'hidden' });
    await dialog.getByRole('button', { name: /SELECT 778/ }).waitFor();
  });

  await verify('切库后旧结果导出与打开源表仍使用执行时的库', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT id FROM user;')] });
    await runAll(page).click();
    await sqlPane(page).getByTestId('sql-open-editable').waitFor();
    await sqlPane(page).getByTestId('sql-db-select').selectOption('log_db');
    await sqlPane(page).locator('[data-testid^="sql-export-result-"]').click();
    await page.getByTestId('export-start').click();
    const [request] = await readTrace(page, 'exports', 1);
    await page.keyboard.press('Escape');
    await sqlPane(page).getByTestId('sql-open-editable').click();
    const [source] = await readTrace(page, 'opens', 1);
    assert.deepEqual([request.connId, request.database, source], [
      'c1', 'order_db', { connId: 'c1', database: 'order_db', table: 'user' },
    ]);
  });

  await verify('已产生的结果缺库时只导出快照，定位源表明确提示', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT id FROM user;', null)] });
    await runAll(page).click();
    const [run] = await readTrace(page, 'runs', 1);
    assert.equal(run.database, null);
    await sqlPane(page).getByTestId('sql-db-select').selectOption('log_db');
    await sqlPane(page).getByTestId('sql-open-editable').click();
    await page.getByText('找不到打开源表所需的原连接或数据库', { exact: true }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.queryTrace.opens), []);
    await sqlPane(page).locator('[data-testid^="sql-export-result-"]').click();
    assert.equal(await page.getByTestId('export-scope-matched').isDisabled(), true);
    await page.getByTestId('export-scope-loaded').check();
    await page.getByTestId('export-start').click();
    const [request] = await readTrace(page, 'exports', 1);
    assert.equal(request.scope, 'snapshot');
    assert.equal(request.connId, 'c1');
    assert.equal(request.sql, null);
    assert.equal(request.snapshotRowCount, 1);
    assert.equal(request.rows, undefined);
    const [batch] = await readTrace(page, 'exportBatches', 1);
    assert.equal(batch.jobId, 'query-snapshot-fixture');
    assert.equal(batch.offset, 0);
    assert.equal(batch.rows.length, 1);
    assert.equal(batch.rows[0].length, request.columns.length);
  });

  await verify('显式限定的源表使用 SQL 源库', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT id FROM log_db.user;')] });
    await runAll(page).click();
    await sqlPane(page).getByTestId('sql-open-editable').click();
    const [source] = await readTrace(page, 'opens', 1);
    assert.deepEqual(source, { connId: 'c1', database: 'log_db', table: 'user' });
  });

  await verify('写入后立即切走并刷新，按标签恢复草稿（含已清空）', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT * FROM '), withSql('SELECT 702;')] });
    const tabs = page.locator('.ws-tab[data-tab-id^="q"]');
    await enterSql(page, 'SELECT 701;');
    await tabs.nth(1).click();
    await enterSql(page, '');
    await page.reload();
    await editor(page).waitFor();
    assert.equal(await editor(page).textContent(), '');
    await tabs.nth(0).click();
    assert.equal(await editor(page).textContent(), 'SELECT 701;');
  });

  await verify('首张表延迟加载时仍保留有序的会话草稿，后台表到激活才请求元数据', async (context) => {
    const tabs = [
      { kind: 'table', connId: 'c1', database: 'order_db', tableName: 'user' },
      { ...withSql('SELECT 106;'), draftDirty: true },
      { kind: 'table', connId: 'c2', database: 'order_db', tableName: 'order' },
    ];
    const readSnapshot = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), sessionKey);
    const slow = await setupPage(context, { tabs, activeIndex: 0, pauseSchema: true });
    const started = (await readSnapshot(slow)).savedAt;
    await slow.waitForFunction(({ key, started }) => JSON.parse(localStorage.getItem(key))?.savedAt > started, { key: sessionKey, started });
    const afterTimer = await readSnapshot(slow);
    const initialRequest = { connId: 'c1', database: 'order_db', table: 'user' };
    assert.deepEqual(await readTrace(slow, 'opens', 1), [initialRequest]);
    const refreshed = await setupPage(context, { tabs, activeIndex: 0, pauseSchema: true });
    await readTrace(refreshed, 'opens', 1);
    await refreshed.reload();
    await refreshed.locator('.tree-row').first().waitFor();
    const afterRefresh = await readSnapshot(refreshed);
    assert.deepEqual([afterTimer?.tabs ?? null, afterRefresh?.tabs ?? null], [tabs, tabs]);
    assert.deepEqual([afterTimer?.activeIndex, afterRefresh?.activeIndex], [0, 0]);
    assert.deepEqual(await readTrace(refreshed, 'opens', 1), [initialRequest]);
    await refreshed.evaluate(() => window.releaseQuerySchema());
    await refreshed.locator('.ws-tab[data-tab-id^="q"]').click();
    await editor(refreshed).waitFor();
    assert.equal(await editor(refreshed).textContent(), 'SELECT 106;');
    assert.deepEqual(await readTrace(refreshed, 'opens', 1), [initialRequest]);
    await refreshed.getByTestId('ws-tab-order').click();
    assert.deepEqual((await readTrace(refreshed, 'opens', 2))[1], { connId: 'c2', database: 'order_db', table: 'order' });
    await refreshed.evaluate(() => window.releaseQuerySchema());
  });

  await verify('草稿关闭守卫区分默认初始文本与用户输入，丢弃后不串到新查询', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT * FROM ')] });
    await page.keyboard.press('Meta+w');
    await sqlPane(page).waitFor({ state: 'hidden' });
    await page.keyboard.press('Meta+t');
    await editor(page).waitFor();
    await enterSql(page, 'SELECT 811;');
    await page.keyboard.press('Meta+w');
    const modal = page.getByTestId('tab-dirty-close-modal');
    await modal.waitFor({ timeout: 2500 });
    await page.getByTestId('tab-dirty-close-cancel').click();
    assert.equal(await editor(page).textContent(), 'SELECT 811;');
    await page.keyboard.press('Meta+w');
    await page.getByTestId('tab-dirty-close-confirm').click();
    await sqlPane(page).waitFor({ state: 'hidden' });
    await page.keyboard.press('Meta+t');
    await editor(page).waitFor();
    assert.equal((await editor(page).textContent()).trim(), 'SELECT * FROM');
  });

  await verify('任务窗口与主窗口复用标签编号时各自保留编辑内容', async (context) => {
    const table = { kind: 'table', connId: 'c1', database: 'order_db', tableName: 'user' };
    const main = await setupPage(context, { tabs: [table, withSql('SELECT * FROM ')], activeIndex: 1 });
    const task = await setupPage(context, { mainWindow: false });
    await task.getByTestId('ws-tab-user').waitFor();
    await task.keyboard.press('Meta+t');
    await editor(task).waitFor();
    const id = (page) => page.locator('.ws-tab.active').getAttribute('data-tab-id');
    assert.equal(await id(task), await id(main));
    await enterSql(main, 'SELECT 901;');
    await enterSql(task, 'SELECT 902;');
    await task.close({ runBeforeUnload: true });
    await main.reload();
    await editor(main).waitFor();
    assert.equal(await editor(main).textContent(), 'SELECT 901;');
  });

  await verify('打开与保存 SQL 文件保持正文和文件绑定，全程不执行', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT * FROM ')] });
    const fileMenu = sqlPane(page).getByTestId('sql-file-more');
    await fileMenu.click();
    await sqlPane(page).getByTestId('sql-open-file').click();
    await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent === 'SELECT 409;');
    await enterSql(page, 'SELECT 410;');
    await page.keyboard.press('Meta+w');
    await page.getByTestId('tab-dirty-close-cancel').click();
    await fileMenu.click();
    await sqlPane(page).getByTestId('sql-save-file').click();
    const [save] = await readTrace(page, 'saves', 1);
    assert.equal(save.path, '/unused-test-input.sql');
    assert.equal(save.content, 'SELECT 410;');
    await page.waitForFunction(() =>
      !document.querySelector('[data-testid="sql-save-file"]')?.getAttribute('aria-label')?.endsWith('*'));
    await page.keyboard.press('Meta+w');
    await sqlPane(page).waitFor({ state: 'hidden' });
    assert.deepEqual(await page.evaluate(() => window.queryTrace.runs), []);
  });

  await verify('窄窗的文件菜单和快捷键可用，打开文件先保护脏草稿', async (context) => {
    const page = await setupPage(context, { tabs: [withSql('SELECT * FROM ')] });
    await page.setViewportSize({ width: 900, height: 720 });
    await enterSql(page, 'SELECT 502;');
    const pane = sqlPane(page);
    const fileMenu = pane.getByTestId('sql-file-more');
    const databaseSelect = await pane.getByTestId('sql-db-select').boundingBox();
    const scrollWidth = await pane.locator('.sql-toolbar-scroll').evaluate((el) => el.clientWidth);
    assert.ok(scrollWidth >= databaseSelect.width, '滚动工具区至少能完整显示库选择器');
    await pane.locator('.sql-toolbar-scroll').evaluate((el) => el.scrollTo({ left: el.scrollWidth, behavior: 'instant' }));
    for (const control of [runAll(page), pane.getByTestId('sql-run-selection'), fileMenu]) {
      assert.equal(await control.evaluate((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }), true);
    }
    await fileMenu.click();
    await pane.getByTestId('sql-save-as-file').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    await editor(page).click();
    await page.keyboard.press('Meta+o');
    const ask = pane.getByTestId('sql-unsaved-ask');
    await ask.waitFor();
    await page.keyboard.press('Escape');
    await ask.waitFor({ state: 'hidden' });
    assert.equal(await editor(page).textContent(), 'SELECT 502;');
    await editor(page).click();
    await page.keyboard.press('Meta+Shift+s');
    const [saveAs] = await readTrace(page, 'saves', 1);
    assert.equal(saveAs.path, null);
    assert.equal(saveAs.content, 'SELECT 502;');
    await page.keyboard.press('Meta+o');
    await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent === 'SELECT 409;');
    await enterSql(page, 'SELECT 503;');
    await page.keyboard.press('Meta+s');
    const [, save] = await readTrace(page, 'saves', 2);
    assert.equal(save.path, '/unused-test-input.sql');
    assert.equal(save.content, 'SELECT 503;');
    assert.deepEqual(await page.evaluate(() => window.queryTrace.runs), []);
  });
} finally {
  await browser?.close();
  await server.close();
}
process.exitCode = failed ? 1 : 0;
