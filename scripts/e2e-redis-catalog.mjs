/** 对本轮单独启动的无认证空实例做只读验证。tsx scripts/e2e-redis-catalog.mjs <回环端口> <8|16|32> */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { _electron as electron } from 'playwright-core';
import { defaultConnectionConfig, emptySsl } from '../packages/core-connection/src/index.ts';
import { redisFaultProxy } from './e2e-redis-proxy.mjs';

const [port, count] = process.argv.slice(2).map(Number);
assert.ok(Number.isInteger(port) && port > 1024 && port < 65536 && [8, 16, 32].includes(count));
const root = resolve(import.meta.dirname, '..');
const work = join(root, '.tmp/redis-stage2');
mkdirSync(work, { recursive: true });
const profile = mkdtempSync(join(work, 'catalog-'));
const proxy = await redisFaultProxy({ host: '127.0.0.1', port });
const calls = command => proxy.trace.filter(row => row.command === command).length;
const config = defaultConnectionConfig({ id: 'catalog', name: '空库目录', type: 'redis',
  host: '127.0.0.1', port: proxy.port, user: '', redisAuth: 'none', redisDb: 3, ssl: emptySsl(), redisDbCount: 5, readOnly: true });
let app;
try {
  app = await electron.launch({
    executablePath: join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
    args: [`--user-data-dir=${profile}/chromium`, join(root, 'apps/desktop/dist/main/main.cjs')],
    env: { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
      DB_STUDIO_E2E_USER_DATA: join(profile, 'data'), DB_STUDIO_NO_SINGLE_LOCK: '1' },
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(7000);
  await page.waitForFunction(() => window.dbStudioRuntime?.hasIpc);
  const call = (method, ...args) => page.evaluate(async ([method, args]) => {
    const result = await window.dbStudio[method](...args);
    if (!result.ok) throw new Error(result.error.code);
    return result.data;
  }, [method, args]);
  await call('connCreate', { config });
  const tested = await call('connTest', { config });
  assert.ok(tested.ok, tested.message);
  assert.equal(calls('CONFIG'), 0, '测试连接不能探测目录');
  assert.equal(calls('SELECT'), 1, '测试连接只选一次默认库');
  const first = await call('connConnect', config.id);
  assert.deepEqual(first.redisCatalog, { count });
  assert.deepEqual((await call('connConnect', config.id)).redisCatalog, first.redisCatalog);
  assert.equal(calls('CONFIG'), 1);
  assert.equal(calls('SELECT'), 2, '首次正式握手只选一次默认库，复用不选库');
  await call('connDisconnect', config.id);
  await page.reload();
  const row = page.locator('[data-node-key="conn:catalog"]');
  await row.click();
  const nodes = page.getByTestId('redis-db-node');
  await nodes.nth(count - 1).waitFor({ state: 'attached' });
  assert.deepEqual(await nodes.evaluateAll(items => items.map(item => Number(item.dataset.redisDb))),
    Array.from({ length: count }, (_, i) => i));
  assert.equal(calls('CONFIG'), 2, '重连只允许再探测一次');
  assert.equal(calls('SCAN'), 0);
  assert.equal(calls('SELECT'), 3, '重连仅选一次默认库，展开目录不得循环切库');
  const pane = page.locator('[data-testid="pane-redis"]:visible');
  const open = async db => {
    await nodes.nth(db).dblclick();
    await pane.locator('[data-testid="btn-redis-search"]:enabled').waitFor();
    assert.equal(await pane.getByTestId('input-redis-db').inputValue(), String(db));
    assert.match(await pane.getByTestId('status-redis-scan').innerText(), /已加载 0 个键/);
    assert.equal(await pane.getByTestId('status-redis-error').count(), 0);
  };
  await open(count - 1);
  await open(0);
  await open(count - 1);
  assert.equal(await page.getByTestId('pane-redis').count(), 2);
  assert.equal(calls('CONFIG'), 2);
  if (process.env.DB_STUDIO_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.DB_STUDIO_SCREENSHOT_DIR, `redis-${count}.png`) });
  console.log(`通过 ${count} 库，默认 DB 3，覆盖手填 5，回执复用、重连探测次数、顺序和空库标签均正确`);
} finally {
  await app?.close();
  await proxy.close();
  rmSync(profile, { recursive: true, force: true });
}
