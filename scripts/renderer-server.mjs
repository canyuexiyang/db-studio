import { fileURLToPath } from 'node:url';

const configFile = fileURLToPath(new URL('../apps/desktop/renderer/vite.config.ts', import.meta.url));

// 先确认本进程已绑定端口，再按原有时限探测页面。localhost 的 IPv4/IPv6
// 可能分别由不同进程占用，探测和浏览器都只使用本次监听返回的回环地址。
async function readyUrl(server, signal) {
  await server.listen();
  const url = server.resolvedUrls.local[0];
  while (url && server.httpServer.listening && !signal.aborted) {
    try {
      const response = await fetch(url, { signal, redirect: 'error' });
      await response.body?.cancel();
      if (response.ok) return url;
    } catch { /* 页面尚未就绪 */ }
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error('dev server 起不来');
}

/** Vite 与验证脚本同进程，监听失败、浏览器启动或关闭异常也必须释放自己的资源。 */
export async function withRendererBrowser(port, launch, run) {
  const signal = AbortSignal.timeout(30_000);
  const { createServer } = await import('vite');
  const server = await createServer({
    configFile,
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false, watch: null },
  });
  try {
    const url = await readyUrl(server, signal);
    const browser = await launch();
    try {
      return await run(browser, url);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}
