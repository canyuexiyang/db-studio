import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';

const host = '127.0.0.1';

async function listen(t, port = 0, address = host) {
  const server = createServer();
  server.listen(port, address);
  await once(server, 'listening');
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  return server;
}

for (const [script, key] of [['e2e-ui.mjs', 'DB_STUDIO_UI_PORT'], ['verify-toolbar-fit.mjs', 'DB_STUDIO_FIT_PORT']]) {
  test(`${script} 不访问或关闭占用端口的服务，也不改到别的端口启动浏览器`, async t => {
    const occupied = await listen(t);
    const { port } = occupied.address();
    let requests = 0;
    function respond(_req, res) {
      requests++;
      res.writeHead(503).end();
    }
    occupied.on('request', respond);
    // 旧脚本请求 localhost。双栈时两条回环都由测试占有，避免依赖 DNS 顺序。
    try {
      (await listen(t, port, '::1')).on('request', respond);
    } catch (error) {
      if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) throw error;
    }
    // 只给子进程一个不存在的浏览器路径。如擅自换端口会在启动浏览器时报另一种错误。
    const child = spawn(process.execPath, [join(import.meta.dirname, script)], {
      env: { ...process.env, [key]: String(port), PLAYWRIGHT_CHROMIUM_EXECUTABLE: join(import.meta.dirname, 'no-browser') },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 45_000,
    });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
    const [code, signal] = await once(child, 'close');
    assert.equal(signal, null, output);
    assert.equal(requests, 0);
    assert.equal(occupied.listening, true);
    assert.notEqual(code, 0);
    assert.match(output, new RegExp(`Port ${port} is already in use`));
    assert.doesNotMatch(output, /browserType\.launch/);
  });
}

test('使用 Vite 实际绑定的随机端口，正常退出后可以立刻重绑', async t => {
  const { withRendererBrowser } = await import('./renderer-server.mjs');
  let closes = 0;
  const browser = { close: async () => { closes++; } };
  const port = await withRendererBrowser(0, async () => browser, async (current, url) => {
    assert.equal(current, browser);
    const actual = new URL(url);
    assert.equal(actual.hostname, host);
    assert.ok(Number(actual.port) > 0);
    assert.match(await (await fetch(url)).text(), /<title>DB Studio<\/title>/);
    return Number(actual.port);
  });
  assert.equal(closes, 1);
  await listen(t, port);
});

for (const failure of ['启动浏览器', '使用页面', '关闭浏览器']) {
  test(`${failure}异常后释放自有端口并保留原始错误`, async t => {
    const { withRendererBrowser } = await import('./renderer-server.mjs');
    const seed = await listen(t);
    const { port } = seed.address();
    await new Promise(resolve => seed.close(resolve));
    const error = new Error(failure);
    let runs = 0;
    let closes = 0;
    await assert.rejects(withRendererBrowser(port, async () => {
      if (failure === '启动浏览器') throw error;
      return { close: async () => {
        closes++;
        if (failure === '关闭浏览器') throw error;
      } };
    }, async (_browser, url) => {
      runs++;
      assert.equal(url, `http://${host}:${port}/`);
      if (failure === '使用页面') throw error;
    }), e => e === error);
    assert.equal(runs, failure === '启动浏览器' ? 0 : 1);
    assert.equal(closes, runs);
    await listen(t, port);
  });
}
