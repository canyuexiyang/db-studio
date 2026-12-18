/**
 * R14 / AC-22 / AC-24 真机专项。在获准的 macOS 测试账号上运行。
 * DB_STUDIO_E2E_KEYCHAIN=1 DB_STUDIO_INSTALLED_APP="候选包路径" node scripts/e2e-keychain.mjs
 * 加 DB_STUDIO_KEYCHAIN_BASELINE_APP="0.19.2 路径" 进行同一位置的升级对照。
 * 使用 DB_STUDIO_USE_DIST=1 则单独检查已构建的开发版 Electron。
 * 三条只读连接共用本机 MySQL fixture。SSH 仅在回环地址临时监听，使用本轮生成的凭据。
 * 人工分别记录两次启动的系统授权次数。
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { connect as connectTcp } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright-core';
import ssh2 from 'ssh2';
import { mysqlFixturePassword } from './e2e-credentials.mjs';

if (process.env.DB_STUDIO_E2E_KEYCHAIN !== '1') {
  console.log('跳过：真实钥匙串及跨启动复连待验，须显式设置 DB_STUDIO_E2E_KEYCHAIN=1');
  process.exit(2);
}

const root = resolve(import.meta.dirname, '..');
const development = process.env.DB_STUDIO_USE_DIST === '1';
const baseline = process.env.DB_STUDIO_KEYCHAIN_BASELINE_APP;
const candidate = development ? join(root, 'node_modules/electron/dist/Electron.app')
  : resolve(process.env.DB_STUDIO_INSTALLED_APP || '/Applications/DB Studio.app');
const target = { host: '127.0.0.1', port: 13306, user: 'root', defaultDatabase: 'information_schema' };
const name = '钥匙串复连验证';
const work = join(root, '.tmp', 'keychain');
let stage = '检查测试环境';

function check(pass, step) {
  if (!pass) {
    stage = step;
    throw new Error(step);
  }
}

// 真实主进程内直接检查原始对象，避免归一化或替身掩盖 Electron 契约变化。
async function nativeRoundTrip({ safeStorage }) {
  const probe = process.getBuiltinModule('crypto').randomUUID();
  const cipher = await safeStorage.encryptStringAsync(probe);
  if (!Buffer.isBuffer(cipher) || !cipher.length || cipher.includes(probe)) return { ok: false };
  for (let attempt = 0; attempt <= 3; attempt++) {
    const value = await safeStorage.decryptStringAsync(cipher);
    if (value?.result !== probe || typeof value.shouldReEncrypt !== 'boolean') return { ok: false };
    if (value.shouldReEncrypt) continue;
    if (attempt === 0) return { ok: true, rotated: false };
    const replacement = await safeStorage.encryptStringAsync(value.result);
    const verified = await safeStorage.decryptStringAsync(replacement);
    return { ok: verified?.result === probe && verified.shouldReEncrypt === false, rotated: true };
  }
  return { ok: false };
}

function signature(bundle) {
  const result = spawnSync('/usr/bin/codesign', ['-dvvv', '-r-', bundle], { encoding: 'utf8' });
  check(result.status === 0, '读取签名');
  const text = result.stdout + '\n' + result.stderr;
  const lines = text.split('\n').map(line => line.replace(/^#\s+/, ''))
    .filter(line => /^(Identifier=|Signature=|Authority=|TeamIdentifier=|CDHash=|designated =>)/.test(line));
  const hash = lines.find(line => line.startsWith('CDHash='));
  check(hash && lines.some(line => line.startsWith('designated =>')), '核对签名身份及指定要求');
  console.log(lines.join('\n'));
  return hash;
}

async function startSshFixture(profile) {
  const sshPassword = randomUUID();
  const passphrase = randomUUID();
  const keyPath = join(profile, 'id_ed25519');
  const key = ssh2.utils.generateKeyPairSync('ed25519', { cipher: 'aes256-ctr', passphrase });
  const pub = ssh2.utils.parseKey(key.public);
  check(!(pub instanceof Error) && ssh2.utils.parseKey(key.private) instanceof Error &&
    !(ssh2.utils.parseKey(key.private, passphrase) instanceof Error), 'SSH 测试私钥必须使用口令解锁');
  writeFileSync(keyPath, key.private, { mode: 0o600, flag: 'wx' });
  const clients = new Set();
  const sockets = new Set();
  const stats = { password: { logins: 0, channels: 0 }, privateKey: { logins: 0, channels: 0 } };
  const hostKey = ssh2.utils.generateKeyPairSync('ed25519').private;
  const server = new ssh2.Server({ hostKeys: [hostKey] }, client => {
    clients.add(client);
    client.once('close', () => clients.delete(client));
    client.on('error', () => client.end());
    let method;
    client.on('authentication', ctx => {
      if (ctx.method === 'password' && ctx.username === 'fixture-password' && ctx.password === sshPassword) {
        method = 'password';
      } else if (ctx.method === 'publickey' && ctx.username === 'fixture-key' &&
          ctx.key.algo === pub.type && ctx.key.data.equals(pub.getPublicSSH())) {
        // ssh2 先询问公钥是否可用。只有收到正确签名才记录成功认证。
        if (!ctx.signature) return ctx.accept();
        if (pub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true) return ctx.reject();
        method = 'privateKey';
      } else return ctx.reject();
      ctx.accept();
    });
    client.on('ready', () => {
      if (!method) return client.end();
      const record = stats[method];
      record.logins++;
      client.on('tcpip', (accept, reject, { destIP, destPort }) => {
        if (destIP !== target.host || destPort !== target.port) return reject();
        const channel = accept();
        const socket = connectTcp({ host: target.host, port: target.port });
        sockets.add(socket);
        socket.once('connect', () => record.channels++);
        socket.once('close', () => sockets.delete(socket));
        socket.on('error', () => channel.destroy());
        channel.on('error', () => socket.destroy());
        channel.once('close', () => socket.destroy());
        channel.pipe(socket).pipe(channel);
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const jump = { enabled: true, host: '127.0.0.1', port: server.address().port };
  return {
    credentials: { sshPassword, passphrase },
    profiles: [
      { name, ssh: { enabled: false } },
      { name: 'SSH 密码', ssh: { ...jump, user: 'fixture-password', authType: 'password' } },
      { name: 'SSH 加密私钥', ssh: { ...jump, user: 'fixture-key', authType: 'privateKey', privateKeyPath: keyPath } },
    ],
    stats,
    async checkReleased() {
      for (let i = 0; i < 100 && (clients.size || sockets.size); i++) await delay(30);
      check(!clients.size && !sockets.size, '退出后 SSH 客户端或转发连接未释放');
    },
    close() {
      for (const client of clients) client.end();
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

async function saveOnce(page, file, exportDir, profiles, credentials) {
  const password = mysqlFixturePassword();
  // 通过真实 IPC 保存 SSH 配置，避免操作系统文件选择框。随后 UI 保存直连时刷新全部连接。
  for (const { name, ssh } of profiles.filter(item => item.ssh.enabled)) {
    stage = '首次保存' + name;
    const created = await page.evaluate(async input => {
      const reply = await window.dbStudio.connCreate(input);
      return reply.ok && reply.data.passwordEnc === '' && !reply.data.ssh.passwordEnc && !reply.data.ssh.passphraseEnc;
    }, {
      config: { ...target, type: 'mysql', name, readOnly: true, ssh }, password, promptEveryTime: false,
      ...(ssh.authType === 'password' ? { sshPassword: credentials.sshPassword } : { passphrase: credentials.passphrase }),
    });
    check(created, stage);
  }
  stage = '创建、测试并保存只读直连';
  await page.getByTestId('btn-new-connection').click();
  const form = page.locator('.connection-editor');
  for (const [field, value] of Object.entries({ name, ...target })) {
    await form.locator(`[data-field="${field}"] input`).fill(String(value));
  }
  await form.getByLabel('只读模式，禁止写入', { exact: true }).check();
  if (!baseline) {
    await form.locator('.ce-advanced > summary').click();
    await form.locator('[data-field="mysqlConnectTimeoutMs"] input').fill('31');
  }
  await form.locator('[data-field="password"] input').fill(password);
  await form.getByRole('button', { name: '测试连接', exact: true }).click();
  await form.locator('.ce-issues.ok').filter({ hasText: '连接成功' }).waitFor();
  await form.getByRole('button', { name: '保存并连接', exact: true }).click();
  await form.waitFor({ state: 'detached' });
  const raw = readFileSync(file, 'utf8');
  const clean = text => !text.includes('BEGIN OPENSSH PRIVATE KEY') &&
    [password, credentials.sshPassword, credentials.passphrase].every(value =>
      !text.includes(JSON.stringify(value)) && !text.includes(Buffer.from(value).toString('base64')));
  check(clean(raw), '配置包含明文、直接编码的密码或私钥内容');
  const row = page.getByTestId(`tree-conn-${name}`);
  // 首次加载目录占用同一会话，等它结束再做导出和目标核对。
  await row.locator('.tree-caret[title="收起"]').or(page.locator('.password-modal')).first().waitFor();
  check(await page.locator('.password-modal').count() === 0, '首次保存后重复提示密码');
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '导出全部连接…', exact: true }).click();
  await page.getByTestId('toast').filter({ hasText: `已导出 ${profiles.length} 条连接` }).waitFor();
  const [fileName] = readdirSync(exportDir);
  const backup = readFileSync(join(exportDir, fileName), 'utf8');
  const exported = JSON.parse(backup).connections;
  const sensitive = JSON.parse(raw).connections.flatMap(c =>
    [c.passwordEnc, c.ssh.passwordEnc, c.ssh.passphraseEnc, c.ssh.privateKeyPath]).filter(Boolean);
  check(clean(backup) && sensitive.every(value => !backup.includes(value)) && exported.length === profiles.length &&
    profiles.every(item => exported.some(c => c.name === item.name && c.promptEveryTime && !('passwordEnc' in c) &&
      !c.ssh.passwordEnc && !c.ssh.passphraseEnc && !c.ssh.privateKeyPath)), '导出凭据脱敏');
}

function readSavedIds(file, profiles) {
  const { connections } = JSON.parse(readFileSync(file, 'utf8'));
  check(connections.length === profiles.length && new Set(connections.map(c => c.id)).size === profiles.length, '连接数量或唯一 ID 异常');
  const cipher = value => typeof value === 'string' && value.length > 0 && Buffer.from(value, 'base64').toString('base64') === value;
  return profiles.map(({ name, ssh }) => {
    const config = connections.find(c => c.name === name);
    check(config?.id && config.type === 'mysql' && config.readOnly && Object.entries(target).every(([k, v]) => config[k] === v) &&
      Object.entries(ssh).every(([k, v]) => config.ssh[k] === v), '核对只读目标和 SSH 参数');
    if (!baseline && !ssh.enabled) check(config.mysqlConnectTimeoutMs === 31_000, '建连超时未按毫秒保存');
    check(!config.ssh.promptEveryTime && config.promptEveryTime === false && cipher(config.passwordEnc) &&
      (ssh.authType === 'password' ? cipher(config.ssh.passwordEnc) : config.ssh.passwordEnc === null) &&
      (ssh.authType === 'privateKey' ? cipher(config.ssh.passphraseEnc) : config.ssh.passphraseEnc === null),
    '配置缺少有效密文或已降级为手输');
    return config.id;
  });
}

async function login(page, id, authType, reopen) {
  const safe = await page.evaluate(async ({ id, authType }) => {
    const reply = await window.dbStudio.connList();
    const saved = reply.data?.connections?.find(c => c.id === id);
    return reply.ok && !reply.data.loadProblem && saved?.id === id && saved.promptEveryTime === false &&
      saved.passwordEnc === '' && saved.ssh.passwordEnc === (authType === 'password' ? '' : null) &&
      saved.ssh.passphraseEnc === (authType === 'privateKey' ? '' : null);
  }, { id, authType });
  check(safe, '原 ID 未加载，或渲染层收到凭据材料');
  const row = page.locator(`.tree-row[data-node-key="conn:${id}"]`);
  if (reopen || authType) await row.click();
  await row.locator('.tree-state.state-connected').or(page.locator('.password-modal')).first().waitFor();
  check(await page.locator('.password-modal').count() === 0, '复用密码时弹出应用内密码框');
  await row.locator('.tree-caret[title="收起"]').waitFor();
  const confirmed = await page.evaluate(async ({ id, database }) => {
    // 查询不带 database，避免隐式 USE 掩盖重开后进入错误库。
    const result = await window.dbStudio.queryRun({ connId: id, sql: 'SELECT DATABASE() AS current_db' });
    const payload = result.data?.payload;
    return result.ok && payload?.rowCount === 1 && payload.columns.length === 1 &&
      new TextDecoder().decode(payload.buffers.at(-1)) === database;
  }, { id, database: target.defaultDatabase });
  check(confirmed, '登录后回读当前数据库');
  const state = await page.evaluate(() => window.dbStudio.secretState());
  check(state.ok && state.data?.available === true && state.data.mode === 'async', '异步钥匙串不可用');
  if (reopen && !baseline && !authType) {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: '编辑连接…', exact: true }).click();
    const form = page.locator('.connection-editor');
    check(await form.locator('[data-field="mysqlConnectTimeoutMs"] input').inputValue() === '31', '重开后表单未保留 31 秒建连超时');
    await form.getByRole('button', { name: '取消', exact: true }).click();
    await form.waitFor({ state: 'detached' });
  }
}

async function runPhase(profile, bundle, relay, original, credentials) {
  const label = original ? '第二次启动' : '首次保存';
  stage = label + '，启动应用';
  const file = join(profile, 'data/connections.json');
  // 不继承运行器的口令、开发 URL 和调试配置。第二个进程只从原目录取凭据。
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR,
    DB_STUDIO_E2E_USER_DATA: join(profile, 'data'), DB_STUDIO_NO_SINGLE_LOCK: '1',
    DB_STUDIO_E2E_SAVE_DIR: join(profile, 'export') };
  const app = await electron.launch({
    executablePath: join(bundle, 'Contents/MacOS', development ? 'Electron' : 'DB Studio'),
    args: [`--user-data-dir=${join(profile, 'chromium')}`, ...(development ? [join(root, 'apps/desktop/dist/main/main.cjs')] : [])],
    env, timeout: 60_000,
  });
  const child = app.process();
  try {
    const meta = await app.evaluate(({ app }) => ({
      version: app.getVersion(), packaged: app.isPackaged, mock: app.commandLine.hasSwitch('use-mock-keychain'),
    }));
    check(meta.packaged === !development && !meta.mock, '应用类型不符或钥匙串被模拟');
    if (baseline && !original) check(meta.version === '0.19.2', '升级对照必须从 0.19.2 开始');
    console.log(`${label} · ${meta.version} · PID ${child.pid}`);
    const page = await app.firstWindow();
    page.setDefaultTimeout(60_000);
    await page.waitForFunction(() => window.dbStudioRuntime?.hasIpc === true);
    await page.evaluate(() => {
      window.promptCount = 0;
      new MutationObserver(changes => {
        for (const change of changes) for (const node of change.addedNodes) {
          if (node.matches?.('.password-modal') || node.querySelector?.('.password-modal')) window.promptCount++;
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    if (!original) {
      stage = '创建、测试并保存只读连接';
      await saveOnce(page, file, env.DB_STUDIO_E2E_SAVE_DIR, relay.profiles, credentials);
    }
    const ids = readSavedIds(file, relay.profiles);
    if (original) check(ids.every((id, index) => id === original.ids[index]) && child.pid !== original.pid, '连接 ID 改变或旧进程仍在使用');
    for (const [index, { name, ssh }] of relay.profiles.entries()) {
      stage = label + '，' + name + '登录与回读';
      await login(page, ids[index], ssh.authType, Boolean(original));
      if (ssh.enabled) {
        const expected = original ? 2 : 1;
        const record = relay.stats[ssh.authType];
        check(record.logins === expected && record.channels === expected * 2, name + '未通过指定认证和两条转发通道');
      }
      console.log(`${label} · ${name} · ID ${ids[index]} · 只读回读通过`);
    }
    stage = label + '，R14 原始返回值及轮换契约';
    const contract = await app.evaluate(nativeRoundTrip);
    check(contract.ok, stage);
    const prompts = await page.evaluate(() => window.promptCount);
    console.log(`${label} · 应用密码框 ${prompts} 次 · 系统授权次数需人工记录`);
    check(prompts === 0, '出现重复输入密码提示');
    console.log(contract.rotated ? 'R14 触发轮换并成功重新解密' : 'R14 真实往返通过，本次未触发密钥轮换');
    return { ids, pid: child.pid };
  } finally {
    await app.close();
    check(child.exitCode === 0 && !child.signalCode, label + '，主进程未正常退出');
    await relay.checkReleased();
  }
}

async function verify() {
  check(process.platform === 'darwin' && !(baseline && development), '需在 macOS 上运行，升级对照仅支持打包应用');
  mkdirSync(work, { recursive: true });
  const profile = mkdtempSync(join(work, 'run-'));
  try {
    // 升级仅替换本轮新建的隔离副本，两个输入包及用户安装目录保持原状。
    const bundle = baseline ? join(profile, 'DB Studio.app') : candidate;
    if (baseline) execFileSync('/usr/bin/ditto', [resolve(baseline), bundle]);
    const before = signature(bundle);
    stage = '准备回环 SSH 测试服务';
    const { credentials, ...relay } = await startSshFixture(profile);
    try {
      const original = await runPhase(profile, bundle, relay, undefined, credentials);
      if (baseline) {
        stage = '核对同路径升级的候选包';
        renameSync(bundle, join(profile, 'previous.app'));
        execFileSync('/usr/bin/ditto', [candidate, bundle]);
      }
      const after = signature(bundle);
      check(baseline ? before !== after : before === after, '签名哈希与同版或升级测试场景不符');
      await runPhase(profile, bundle, relay, original);
    } finally {
      relay.close();
    }
    console.log('两阶段登录和目标回读通过。系统授权次数、系统重启及授权撤销恢复仍需人工核对。');
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

try {
  await verify();
} catch {
  // Playwright 异常可能包含输入参数，仅输出脱敏的操作阶段。
  console.error('真机钥匙串专项失败，检查步骤为' + stage);
  process.exitCode = 1;
}
