import { accessSync, constants, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { quoteIdentifier } from '../packages/core-sql-ident/src/mysql.cjs';

// 显式选项目锁定的 Electron，不能退回 Playwright 自带的运行时。
// 只有未安装本地 Electron 属于可跳过的前提，构建产物缺失和权限异常均须失败。
export function desktopEntry(root, installedBinary) {
  const executablePath = installedBinary ?? join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
  let binary;
  try {
    binary = statSync(executablePath);
  } catch (error) {
    if (installedBinary || error.code !== 'ENOENT') throw error;
    console.log('⏭️  跳过真机验证：找不到 Electron 可执行文件');
    console.log('    执行 npm i 安装 electron（当前锁定 44.x）');
    return null;
  }
  if (!binary.isFile()) throw new Error('被测应用入口不是文件：' + executablePath);
  accessSync(executablePath, constants.X_OK);
  if (installedBinary) return { executablePath, args: [] };
  const main = join(root, 'apps/desktop/dist/main/main.cjs');
  if (!statSync(main).isFile()) throw new Error('主进程入口不是文件：' + main);
  accessSync(main, constants.R_OK);
  return { executablePath, args: [main] };
}

// 资源到手立即登记，逆序释放。单项清理失败不能阻断其余清理，也不能覆盖首错或令测试假绿。
async function withCleanup(run) {
  const releases = [], errors = [];
  let result;
  try {
    result = await run(release => releases.push(release));
  } catch (error) {
    errors.push(error);
  }
  for (const release of releases.reverse()) {
    try { await release(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, errors.map(String).join('\n'));
  return result;
}

export function withDriver(driver, run) {
  return withCleanup(async defer => {
    defer(() => driver.close());
    await driver.connect();
    return run(driver);
  });
}

export function withDesktopFixture({ database, createDriver, utf8mb4 = false, keep = false }, prepare, run) {
  return withDesktopApp(async resources => {
    await withDriver(createDriver(), async admin => {
      async function createAndUse(database) {
        const name = quoteIdentifier(database);
        await admin.query('CREATE DATABASE ' + name + (utf8mb4 ? ' CHARACTER SET utf8mb4' : ''));
        // 每个库各自登记。第二库同名时仅清理已建的第一库，某次清理失败不影响下一库。
        resources.defer(() => keep ? console.log('ℹ️ KEEP_FIXTURE=1：保留 ' + database)
          : withDriver(createDriver(), cleanup => cleanup.query('DROP DATABASE IF EXISTS ' + name)));
        await admin.query('USE ' + name);
      }
      await createAndUse(database);
      await prepare(admin, createAndUse);
    });
    return run(resources);
  }, keep);
}

async function closeApp(app, closeMs) {
  if (closeMs === undefined) return app.close();
  let timer;
  try {
    await Promise.race([
      app.close(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`关闭测试应用超时（${closeMs} ms）`)), closeMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// 空闲重连只需隔离窗口和临时目录，不需要建库。
export function withDesktopApp(run, keep = false) {
  return withCleanup(async defer => {
    function tempDir(prefix) {
      const path = mkdtempSync(join(tmpdir(), prefix));
      defer(() => keep ? console.log('ℹ️ KEEP_FIXTURE=1：保留 ' + path)
        : rmSync(path, { recursive: true, force: true }));
      return path;
    }
    async function launch(electron, options, { closeMs, killSignal } = {}) {
      const app = await electron.launch(options);
      // 逆序先走 Playwright 关闭；失败后才尝试终止本次启动且仍在运行的子进程。
      // 两次清理各自登记，避免 process() 或 kill() 失败覆盖 close() 的报错。
      let closed = false;
      defer(() => {
        if (closed) return;
        const child = app.process();
        if (child?.exitCode === null && child.signalCode === null && !child.killed) {
          if (child.kill(killSignal) === false) throw new Error('未能终止本次测试应用进程');
        }
      });
      defer(async () => {
        await closeApp(app, closeMs);
        closed = true;
      });
      return app;
    }
    return run({ tempDir, launch, defer });
  });
}
