import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';

// 仅供固定的 127.0.0.1:13306 本地 fixture，口令只在测试进程内取用。
export function mysqlFixturePassword() {
  const file = new URL('../spike/s5-fixture-ipc/docker-compose.yml', import.meta.url);
  const password = process.env.DB_STUDIO_E2E_PWD ?? yaml.load(readFileSync(file, 'utf8')).services.mysql.environment.MYSQL_ROOT_PASSWORD;
  if (typeof password !== 'string' || !password) throw new Error('缺少本地 MySQL 测试口令');
  return password;
}

export async function useManualPassword(page) {
  const editor = page.locator('.connection-editor');
  await editor.getByLabel('每次连接手动输入密码（不落盘）', { exact: true }).check();
}

// 只响应当前用例预期的弹窗。快照导出等不需要登录的任务仍应直接完成。
export async function submitFixturePassword(page, name, password) {
  const dialog = page.locator('.password-modal');
  await dialog.waitFor({ timeout: 10_000 });
  const label = (await dialog.locator('header').innerText()).replace(/^输入密码\s+\S+\s+/, '');
  if (label !== name) throw new Error('手输弹窗与测试连接不匹配');
  const manual = await page.evaluate(async name => {
    const list = await window.dbStudio.connList();
    const connection = list.data?.connections.find(item => item.name === name);
    return connection?.promptEveryTime === true && connection.passwordEnc === null;
  }, name);
  if (!manual) throw new Error('日常测试连接未处于手输模式');
  await dialog.locator('input[name="password"]').fill(password).catch(() => {
    throw new Error('测试凭据输入失败');
  });
  await dialog.locator('button[type="submit"]').click();
  await dialog.waitFor({ state: 'hidden', timeout: 5000 });
}
