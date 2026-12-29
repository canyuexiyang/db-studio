import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { connect as connectTcp } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { Client } from 'pg';
import { _electron as electron } from 'playwright-core';
import ssh2 from 'ssh2';
import { defaultConnectionConfig } from '../packages/core-connection/src/index.js';
import { PgDriver, pgTlsOptions } from '../packages/core-driver-postgresql/src/index.js';
import { SshTunnel } from '../packages/core-ssh-tunnel/src/index.js';
import { materialize, TypeCode } from '../packages/core-ipc-codec/src/index.js';
import { quotePgIdentifier, quotePgQualified } from '../packages/core-sql-ident/src/index.js';
import { pgTreeKey } from '../packages/core-tree-view/src/index.js';

const suffix = process.env.DB_STUDIO_E2E_SUFFIX;
const adminPassword = process.env.DB_STUDIO_PG_PASSWORD;
if (!suffix || !adminPassword) {
  console.log('⏭️ 跳过 PostgreSQL 真库验证：缺少本轮已授权的 fixture 后缀或管理凭据');
  process.exit(0);
}
if (suffix.length !== 10 || !/^[a-f0-9]+$/.test(suffix)) throw new Error('DB_STUDIO_E2E_SUFFIX 必须是已核对的 10 位小写十六进制值');

const root = resolve(import.meta.dirname, '..');
const appMain = join(root, 'apps/desktop/dist/main/main.cjs');
const installedApp = process.env.DB_STUDIO_PG_INSTALLED_APP;
const executablePath = installedApp ? join(installedApp, 'Contents/MacOS/DB Studio')
  : join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
if (!installedApp && !existsSync(appMain)) {
  console.log('⏭️ 跳过 PostgreSQL Electron 验证：缺少本轮桌面构建');
  process.exit(0);
}
const databaseA = 'dbs_pg_' + suffix;
const databaseB = databaseA + '_b';
const keychain = process.env.DB_STUDIO_E2E_KEYCHAIN === '1';
const databases = keychain ? [databaseA, databaseB, databaseA + '_c'] : [databaseA, databaseB];
const role = databaseA + '_role';
const rolePassword = randomBytes(24).toString('hex');
const sshPassword = randomBytes(24).toString('hex');
const fixture = { host: '127.0.0.1', port: 15432, ssl: false, connectionTimeoutMillis: 5000 };
const schema = 'Sales.Q4';
const audit = 'audit';
const table = 'Order"x';
const target = { database: databaseA, schema, table };
const primaryTable = quotePgQualified([schema, table]);
const auditTable = quotePgQualified([audit, table]);
const identityView = quotePgQualified([schema, 'session_identity']);
const labelType = quotePgQualified([schema, 'label']);
const compositeTable = quotePgQualified([schema, 'composite']);
const generatedTable = quotePgQualified([schema, 'generated']);
const roleIdentifier = quotePgIdentifier(role);
const firstKey = '9007199254740993';
const secondKey = '9007199254740994';
const connectionId = 'e2e-' + databaseA;
const runRoot = join(root, '.tmp/pg-stage1/session');
mkdirSync(runRoot, { recursive: true });
const profile = mkdtempSync(join(runRoot, 'pg-e2e-'));
const screenshotDir = process.env.DB_STUDIO_SCREENSHOT_DIR ?? join(root, '.tmp/pg-stage1/sql', `pg-screenshots-${suffix}`);
const clients = new Set();
const createdDatabases = [];
let admin;
let ownsRole = false;
let app;
let failure;
let checks = 0;
let testStage = '准备隔离 PostgreSQL fixture';

function passed(label) {
  console.log('✅ ' + label);
  checks++;
}

async function connect(database, user = 'postgres', password = adminPassword) {
  const client = new Client({ ...fixture, database, user, password, statement_timeout: 10_000 });
  clients.add(client);
  await client.connect();
  assert.equal((await client.query('SELECT current_database() AS name')).rows[0].name, database);
  return client;
}

async function seed(client, database) {
  const namespace = quotePgIdentifier(schema);
  await client.query('CREATE SCHEMA ' + namespace);
  await client.query('CREATE SCHEMA ' + quotePgIdentifier(audit));
  await client.query(`CREATE TYPE ${labelType} AS ENUM ('new', 'done')`);
  const fields = `id bigint PRIMARY KEY, note text, auxiliary text, amount numeric(38,12),
      ts timestamptz(6), js jsonb, items text[], bytes bytea, uid uuid, state ${labelType}`;
  for (const relation of [primaryTable, auditTable]) {
    await client.query(`CREATE TABLE ${relation} (${fields})`);
    const marker = relation === primaryTable ? database : 'audit-' + database;
    await client.query(`INSERT INTO ${relation}
      VALUES ($1, $2, '', 9007199254740993.123456789012, '2026-12-14 12:30:45.123456+00',
        '{"v":9007199254740993}', ARRAY['','NULL',NULL]::text[], decode('00ff', 'hex'),
        '32eedf48-0edc-46b5-af07-4a623578deb6'::uuid, 'new'),
      ($3, NULL, $4, NULL, NULL, NULL, NULL, decode('', 'hex'), NULL, 'done')`, [firstKey, marker, secondKey, '\\N']);
  }
  await client.query(`CREATE TABLE ${namespace}.no_key (id integer NOT NULL)`);
  await client.query(`CREATE SEQUENCE ${namespace}.document_number`);
  await client.query(`CREATE SEQUENCE ${namespace}.restricted_number`);
  await client.query(`CREATE SEQUENCE ${quotePgIdentifier(audit)}.document_number`);
  await client.query(`CREATE TABLE ${compositeTable} (tenant bigint, id bigint, note text, PRIMARY KEY (tenant, id))`);
  await client.query(`INSERT INTO ${compositeTable} VALUES (10, $1, 'primary'), (20, $1, 'other')`, [firstKey]);
  await client.query(`CREATE TABLE ${generatedTable} (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    note text, auxiliary text NOT NULL DEFAULT 'server-default', upper_note text GENERATED ALWAYS AS (upper(note)) STORED)`);
  await client.query(`CREATE VIEW ${namespace}.visible_view AS SELECT id, note FROM ${primaryTable}`);
  // 只读 SQL 守卫不开放会话函数。由临时库视图返回当前业务连接实际所在库和 PID。
  if (keychain) await client.query(`CREATE VIEW ${identityView} AS
    SELECT current_database()::text AS db, pg_backend_pid()::text AS backend_pid`);
  await client.query(`CREATE MATERIALIZED VIEW ${namespace}.material AS SELECT id, note FROM ${primaryTable}`);
  await client.query(`CREATE TABLE ${namespace}.reference (ref bigint REFERENCES ${primaryTable}(id))`);
  await client.query(`GRANT CONNECT ON DATABASE ${quotePgIdentifier(database)} TO ${roleIdentifier}`);
  await client.query(`GRANT USAGE ON SCHEMA ${namespace}, ${quotePgIdentifier(audit)} TO ${roleIdentifier}`);
  await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${namespace}, ${quotePgIdentifier(audit)} TO ${roleIdentifier}`);
  await client.query(`GRANT USAGE ON SEQUENCE ${namespace}.document_number, ${quotePgIdentifier(audit)}.document_number TO ${roleIdentifier}`);
  await client.query(`REVOKE UPDATE ON ${generatedTable} FROM ${roleIdentifier}`);
}

function checked(response) {
  assert.ok(response?.ok, response?.error ? response.error.code + ' ' + response.error.message : '缺少 Electron IPC 回执');
  return response.data;
}

// Playwright 会把页内 ArrayBuffer 序列化为对象，显式取出同一列式载荷的字节。
async function readColumnar(page, method, request) {
  const result = checked(await page.evaluate(async ([method, request]) => {
    const response = await window.dbStudio[method](request);
    if (!response.ok) return response;
    const payload = response.data.payload;
    return { ...response, data: { ...response.data, payload: {
      ...payload, buffers: payload.buffers.map(buffer => Array.from(new Uint8Array(buffer))),
    } } };
  }, [method, request]));
  result.payload.buffers = result.payload.buffers.map(bytes => Uint8Array.from(bytes).buffer);
  return result;
}

async function activePgConnections() {
  return (await admin.query(`SELECT datname, application_name, pid FROM pg_stat_activity
    WHERE usename = $1 AND application_name LIKE 'DB Studio%' ORDER BY application_name`, [role])).rows;
}

async function testSavedPgSwitch(page, call, cfg) {
  testStage = '真实加密保存 PostgreSQL 凭据并切库';
  const connId = connectionId + '-saved';
  const saved = checked(await call('connCreate', {
    config: { ...cfg, id: connId, name: connId, promptEveryTime: false },
    promptEveryTime: false, password: rolePassword,
  }));
  assert.ok(!saved.promptEveryTime && saved.passwordEnc === '', '必须真实保存加密凭据，不能把密文交给渲染层');
  let previous;
  for (const database of [...databases, databaseA]) {
    const handshake = previous ? checked(await call('pgSwitchDatabase', connId, database))
      : checked(await call('connConnect', connId));
    assert.equal(handshake.currentDatabase, database);
    assert.equal(checked(await call('pgCatalog', connId)).activeDatabase, database);
    if (previous) {
      const stale = await call('pgOpenTable', { connId, target: { ...target, database: previous } });
      assert.equal(stale.error?.code, 'SOURCE_CHANGED');
    }
    const sessions = await activePgConnections();
    assert.deepEqual(sessions.map(row => [row.datname, row.application_name]), [
      [database, 'DB Studio'], [database, 'DB Studio cancel'],
    ]);
    for (const namespace of [schema, audit, schema]) {
      const opened = await readColumnar(page, 'pgOpenTable', {
        connId, target: { database, schema: namespace, table }, limit: 1, orderBy: [{ column: 'id', direction: 'ASC' }],
      });
      const expected = namespace === audit ? 'audit-' + database : database === databaseA ? 'new-value' : database;
      assert.equal(materialize(opened.payload)[0][1], expected);
      const identity = await readColumnar(page, 'pgRunQuery', {
        connId, database, schema: namespace, sql: `SELECT db, backend_pid FROM ${identityView}`,
      });
      assert.deepEqual(materialize(identity.payload), [[database, String(sessions[0].pid)]]);
      assert.deepEqual(await activePgConnections(), sessions);
    }
    const write = await call('pgPrepareMutation', {
      connId, mode: 'grid', target: { ...target, database }, inserts: [], deletes: [],
      edits: [{ rowId: firstKey, locate: 'pk', locateValues: [firstKey], column: 'note',
        oldValue: database === databaseA ? 'new-value' : database, newValue: 'blocked' }],
    });
    assert.equal(write.error?.code, 'READ_ONLY');
    previous = database;
  }
  checked(await call('connDisconnect', connId));
  await until(async () => (await activePgConnections()).length === 0);
  passed('加密保存后无密码参数切库 A → B → C → A，回读库名、双会话 PID 和同名表，旧目标与写入被拒，断开后全部回收');
}

async function inspectInstalledPgModules(electronApp) {
  return electronApp.evaluate(({ app }) => {
    const modules = process.getBuiltinModule('module');
    const { basename, sep } = process.getBuiltinModule('path');
    const archive = app.getAppPath();
    const fromApplication = archive + sep;
    const paths = Object.keys(modules._cache);
    const inspect = name => {
      const match = paths.filter(file => file.includes(`${sep}node_modules${sep}${name}${sep}`));
      return { loaded: match.length > 0, archiveOnly: match.length > 0 && match.every(file => file.startsWith(fromApplication)) };
    };
    return { packaged: basename(archive) === 'app.asar', pg: inspect('pg'), cursor: inspect('pg-cursor') };
  });
}

async function until(check, timeout = 8000) {
  const deadline = Date.now() + timeout;
  do {
    if (await check()) return;
    await pause(50);
  } while (Date.now() < deadline);
  assert.fail('等待可证伪的服务端前置条件超时');
}

function hasCode(error, code) {
  return error?.code === code || (error instanceof AggregateError && error.errors.some(entry => hasCode(entry, code)));
}

async function testPgTransport(admin) {
  const caPath = process.env.DB_STUDIO_PG_CA;
  const ca = caPath ? readFileSync(caPath, 'utf8') : undefined;
  const ssl = ca ? pgTlsOptions('verify-full', fixture.host, { ca }) : false;
  const connectionOptions = { ...fixture, database: databaseA, user: role, password: rolePassword, ssl };
  if (ca) {
    testStage = '验证 PostgreSQL TLS 握手和错误主机名';
    const direct = new PgDriver(connectionOptions);
    try {
      await direct.connect();
      assert.equal((await direct.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0][0], true);
    } finally {
      await direct.close();
    }
    const wrongHost = new PgDriver({ ...connectionOptions, ssl: pgTlsOptions('verify-full', 'mismatched.invalid', { ca }) });
    try {
      await assert.rejects(wrongHost.connect(), error => hasCode(error, 'ERR_TLS_CERT_ALTNAME_INVALID'));
    } finally {
      await wrongHost.close();
    }
    passed('PostgreSQL verify-full 真实握手，服务端确认已加密，错误主机名拒连');
  } else {
    console.log('⏭️ 跳过 PostgreSQL TLS 正反例：未提供 DB_STUDIO_PG_CA');
  }

  const clients = new Set();
  const channels = new Set();
  let opened = 0;
  let refuseManagement = false;
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs1' },
    publicKeyEncoding: { format: 'pem', type: 'pkcs1' },
  });
  const relay = new ssh2.Server({ hostKeys: [privateKey] }, (ssh) => {
    clients.add(ssh);
    ssh.once('close', () => clients.delete(ssh));
    ssh.on('authentication', context => {
      if (context.method === 'password' && context.username === 'fixture' && context.password === sshPassword) context.accept();
      else context.reject();
    });
    ssh.on('ready', () => ssh.on('tcpip', (accept, reject, { destIP, destPort }) => {
      if (destIP !== fixture.host || destPort !== fixture.port || (refuseManagement && channels.size > 0)) return reject();
      const channel = accept();
      const upstream = connectTcp({ host: fixture.host, port: fixture.port });
      channels.add(channel);
      opened++;
      channel.pipe(upstream).pipe(channel);
      channel.on('error', () => upstream.destroy());
      upstream.on('error', () => channel.destroy());
      channel.once('close', () => { channels.delete(channel); upstream.destroy(); });
    }));
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const createDriver = async () => {
    const tunnel = new SshTunnel({
      host: '127.0.0.1', port: relay.address().port, user: 'fixture', authType: 'password', password: sshPassword,
      privateKey: null, passphrase: null,
    });
    await tunnel.connect();
    return new PgDriver({ ...connectionOptions, tunnel,
      streamFactory: async () => (await tunnel.openChannel({ host: fixture.host, port: fixture.port })).stream,
    });
  };
  const noDriverSessions = async () => (await admin.query(
    "SELECT pid FROM pg_stat_activity WHERE usename = $1 AND application_name LIKE 'DB Studio%'", [role],
  )).rowCount === 0;
  try {
    testStage = '验证 SSH 双通道、查询取消和复用';
    const tunneled = await createDriver();
    try {
      assert.equal((await tunneled.connect()).currentDatabase, databaseA);
      assert.equal(opened, 2);
      assert.equal(channels.size, 2);
      assert.equal((await tunneled.query('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')).rows[0][0], Boolean(ca));
      const blocker = await connect(databaseA);
      await blocker.query('BEGIN');
      await blocker.query(`LOCK TABLE ${primaryTable} IN ACCESS EXCLUSIVE MODE`);
      const observer = { onFields: () => {}, onRow: () => true };
      const completion = tunneled.queryRows(`SELECT id FROM ${primaryTable}`, [], observer).then(
        value => ({ value }), error => ({ error }),
      );
      try {
        await until(async () => (await admin.query(`SELECT pid FROM pg_stat_activity
          WHERE datname = $1 AND usename = $2 AND application_name = 'DB Studio' AND wait_event_type = 'Lock'`,
        [databaseA, role])).rowCount === 1);
        assert.equal(await tunneled.cancel(), true);
        const result = await completion;
        if (result.error && !hasCode(result.error, 'CANCELLED')) throw result.error;
        assert.ok(result.error, '原游标必须返回真实的取消错误');
        const afterCancel = [];
        await tunneled.queryRows('SELECT 1', [], { ...observer, onRow: row => { afterCancel.push(row); return true; } });
        assert.deepEqual(afterCancel, [[1]]);
      } finally {
        await blocker.query('ROLLBACK');
        const result = await completion;
        if (result.error && !hasCode(result.error, 'CANCELLED')) throw result.error;
      }
    } finally {
      await tunneled.close();
    }
    await until(async () => channels.size === 0 && clients.size === 0 && await noDriverSessions());
    passed('真实 SSH 分开转发业务与管理连接，持锁撤销后复用会话，断开后通道及服务端会话归零');

    testStage = '验证 SSH 拒绝管理通道后的资源释放';
    refuseManagement = true;
    const missingSecondChannel = await createDriver();
    try {
      await assert.rejects(missingSecondChannel.connect());
      assert.equal(opened, 3, '第二次握手仅打开业务通道');
      await until(async () => channels.size === 0 && clients.size === 0 && await noDriverSessions());
    } finally {
      await missingSecondChannel.close();
    }
    passed('跳板拒绝第二通道时，驱动向调用方返回错误前已释放业务会话与隧道');
  } finally {
    for (const ssh of clients) ssh.end();
    await new Promise(resolveClose => relay.close(resolveClose));
  }
}

async function openTreeBranch(row) {
  const caret = row.locator('.tree-caret');
  await caret.waitFor();
  if (await caret.getAttribute('title') === '展开') await caret.click();
}

async function captureWorkspace(page, pane) {
  mkdirSync(screenshotDir, { recursive: true });
  for (const [theme, background] of [['light', 'rgb(255, 255, 255)'], ['dark', 'rgb(21, 21, 23)']]) {
    testStage = `通过真实偏好设置切换 ${theme} 并截图`;
    await page.keyboard.press('Meta+,');
    const prefs = page.getByTestId('prefs-panel');
    await prefs.getByTestId(`prefs-theme-${theme}`).click();
    await page.keyboard.press('Escape');
    await prefs.waitFor({ state: 'hidden' });
    await page.mouse.move(1, 1);
    await page.waitForFunction(({ theme, background }) => document.documentElement.dataset.theme === theme &&
      getComputedStyle(document.body).backgroundColor === background, { theme, background });
    await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const finite = document.getAnimations().filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime));
      await Promise.allSettled(finite.map(animation => animation.finished));
    });
    await pane.waitFor();
    assert.equal(await page.locator('input[type="password"]').count(), 0);
    await page.screenshot({ animations: 'disabled', path: join(screenshotDir, `postgresql-${theme}.png`) });
  }
  passed('真实 Electron 工作区切换浅色与深色，校验最终底色后保存实际画面');
}

async function testEditor(page, independentA, valueFor, oldValue) {
  testStage = '使用 PostgreSQL 查询编辑器运行含 dollar 引号和嵌套注释的批次';
  await page.getByTestId('btn-new-query').click();
  const pane = page.locator('.ws-tab-pane:not(.hidden) .sql-editor');
  const editor = pane.locator('.cm-content');
  const run = pane.getByTestId('sql-run-all');
  const enter = async (sql) => {
    await editor.click();
    await editor.press('ControlOrMeta+a');
    await page.keyboard.insertText(sql);
    await page.waitForFunction(text => document.querySelector('.ws-tab-pane:not(.hidden) .cm-content')?.textContent === text, sql);
    await run.click();
  };
  const first = 'SELECT $$literal;value$$ AS result';
  const second = `/* outer /* inner ; */ comment */ SELECT note FROM ${primaryTable} WHERE id = ${firstKey}`;
  await enter(`${first}; ${second}`);
  const batch = pane.getByTestId('sql-batch-log');
  await batch.locator('summary').waitFor();
  await batch.locator('summary').click();
  await batch.locator('li[data-status="success"]').nth(1).waitFor();
  assert.deepEqual(await batch.locator('li code').allInnerTexts(), [first, second]);
  const resultTabs = pane.getByTestId('sql-result-tabs');
  const tabs = resultTabs.locator('.sql-tab');
  assert.equal(await tabs.count(), 2);
  await tabs.nth(0).click();
  await pane.getByText('literal;value', { exact: true }).waitFor();
  await tabs.nth(1).click();
  await pane.getByText(oldValue, { exact: true }).waitFor();
  passed('真实 PostgreSQL 编辑器按方言分句，两条结果与语句原文一一对应');

  testStage = '使用 PostgreSQL 查询编辑器预演并确认一条 UPDATE';
  const newValue = '编辑器已核对';
  const dml = `UPDATE ${primaryTable} SET note = '${newValue}' WHERE id = ${firstKey} AND note = '${oldValue}'`;
  await enter(dml);
  const confirmation = page.getByTestId('danger-confirm');
  await confirmation.waitFor();
  assert.deepEqual(await confirmation.locator('.danger-sql pre').allInnerTexts(), [dml]);
  assert.deepEqual(await valueFor(independentA, primaryTable, firstKey), { note: oldValue, auxiliary: '' });
  await confirmation.getByTestId('danger-confirm-btn').click();
  await confirmation.waitFor({ state: 'hidden' });
  await until(async () => (await valueFor(independentA, primaryTable, firstKey)).note === newValue);
  assert.deepEqual(await valueFor(independentA, primaryTable, firstKey), { note: newValue, auxiliary: '' });
  assert.deepEqual(await valueFor(independentA, auditTable, firstKey), { note: 'audit-' + databaseA, auxiliary: '' });
  passed('真实 PostgreSQL 编辑器单条 DML 先展示原文，确认后独立回读目标与同名关系');
}

async function testGridConflict(page, pane, independentA, valueFor) {
  testStage = '用独立会话制造 PostgreSQL 网格原值冲突，并从冲突弹窗按原键回读';
  const oldValue = 'concurrent';
  const draft = '冲突中的草稿';
  const currentValue = '其他会话已提交';
  const note = pane.locator('.grid-row[data-row="1"] .grid-cell[data-col="1"]');
  await until(async () => (await note.innerText()).trim() === oldValue);
  assert.deepEqual(await valueFor(independentA, primaryTable, secondKey), { note: oldValue, auxiliary: '\\N' });
  await note.dblclick();
  const editor = pane.getByTestId('cell-editor');
  await editor.fill(draft);
  await editor.press('Enter');
  await pane.locator('.grid-cell.dirty').waitFor();
  assert.equal(await pane.locator('.grid-cell.dirty').count(), 1);
  await page.getByTestId('btn-save').click();
  const preview = page.getByTestId('save-preview-mask');
  await preview.getByTestId('preview-sql').locator('pre').filter({ hasText: `$2 · bigint "${secondKey}"` }).waitFor();
  assert.equal((await independentA.query(`UPDATE ${primaryTable} SET note = $1 WHERE id = $2`, [currentValue, secondKey])).rowCount, 1);
  await preview.getByTestId('preview-confirm').click();
  const conflict = page.getByTestId('save-conflict-modal');
  await conflict.getByTestId('conflict-rolled-back').waitFor();
  await conflict.getByTestId('conflict-draft-kept').waitFor();
  const card = conflict.getByTestId('conflict-card');
  assert.equal(await card.count(), 1);
  await card.getByRole('button', { name: '重载该行并对比', exact: true }).click();
  const difference = card.getByTestId('conflict-diff').locator('tbody tr');
  await difference.waitFor();
  assert.equal(await difference.count(), 1);
  assert.equal(await difference.getAttribute('data-drifted'), '1');
  assert.deepEqual(await difference.locator('td').allInnerTexts(), ['note', oldValue, draft, currentValue + '（已变化）']);
  await conflict.getByTestId('conflict-ack').click();
  await conflict.waitFor({ state: 'hidden' });
  assert.equal((await note.innerText()).trim(), draft);
  assert.equal(await pane.locator('.grid-cell.dirty').count(), 1);
  assert.deepEqual(await valueFor(independentA, primaryTable, secondKey), { note: currentValue, auxiliary: '\\N' });
  passed('真实 PostgreSQL 冲突按原键只读回查，原值、草稿、库中现值分开显示且草稿保留');
}

async function testUntouchedGridCells(page, pane, independentA) {
  testStage = 'PostgreSQL 网格无输入退出，保留 NULL、字面量与二进制';
  const cell = (row, col) => pane.locator(`.grid-row[data-row="${row}"] .grid-cell[data-col="${col}"]`);
  const editor = pane.getByTestId('cell-editor');
  const readCells = async () => (await independentA.query(
    `SELECT id, note, auxiliary, uid, encode(bytes, 'hex') AS hex FROM ${primaryTable} ORDER BY id`,
  )).rows;
  const before = await readCells();
  assert.deepEqual(before.map(value => [value.auxiliary, value.hex, value.uid === null]), [
    ['', '00ff', false], ['\\N', '', true],
  ]);
  const preview = page.getByTestId('save-preview-mask');
  const dirty = pane.locator('.grid-cell.dirty');
  for (const [row, col] of [[1, 8], [1, 2], [0, 7], [1, 7], [0, 1]]) {
    for (const exit of ['Enter', 'Tab', 'blur']) {
      await cell(row, col).dblclick();
      await editor.waitFor();
      if (exit === 'blur') await editor.blur();
      else await editor.press(exit);
      await editor.waitFor({ state: 'hidden' });
      assert.equal(await dirty.count(), 0, `无输入退出不应标脏：第 ${row + 1} 行第 ${col + 1} 列 ${exit}`);
    }
  }
  assert.equal(await page.getByTestId('btn-save').getAttribute('data-pending'), '0');
  await pane.locator('.grid-viewport').dispatchEvent('keydown', { key: 's', metaKey: true, bubbles: true });
  await page.getByTestId('toast').filter({ hasText: '没有待保存的改动' }).waitFor();
  assert.equal(await preview.isVisible(), false);
  assert.deepEqual(await readCells(), before);

  await cell(0, 1).dblclick();
  await editor.fill('保留暂存草稿');
  await editor.press('Escape');
  await editor.waitFor({ state: 'hidden' });
  assert.match(await cell(0, 1).getAttribute('class'), /gd-draft/);
  await cell(0, 1).dblclick();
  assert.equal(await editor.inputValue(), '保留暂存草稿');
  await editor.press('Enter');
  await editor.waitFor({ state: 'hidden' });
  assert.match(await cell(0, 1).getAttribute('class'), /gd-draft/);
  assert.equal(await dirty.count(), 0);

  for (const [row, col, draft, parameter] of [[0, 1, '', '""'], [1, 2, 'NULL', 'NULL']]) {
    await cell(row, col).dblclick();
    await editor.fill(draft);
    await editor.press('Enter');
    await dirty.waitFor();
    assert.equal(await dirty.count(), 1);
    assert.doesNotMatch(await cell(row, col).getAttribute('class'), /gd-draft/);
    await page.getByTestId('btn-save').click();
    const statement = preview.getByTestId('preview-sql');
    await statement.waitFor();
    assert.equal(await statement.count(), 1);
    const lines = await statement.locator('pre').allInnerTexts();
    assert.ok(lines[0].includes(`SET "${col === 1 ? 'note' : 'auxiliary'}" = $1 WHERE`));
    assert.equal(lines[1], `$1 · text ${parameter}`);
    await preview.getByRole('button', { name: '取消', exact: true }).click();
    await preview.waitFor({ state: 'hidden' });
    await pane.getByTestId('btn-undo').click();
    await dirty.waitFor({ state: 'hidden' });
  }
  assert.deepEqual(await readCells(), before);
  passed('PostgreSQL 无输入 Enter、Tab、失焦零修改，独立读回含空字节；暂存草稿、显式清空和 NULL 均保留语义');
}

async function testReadOnlyPgArray(page, pane) {
  testStage = 'PostgreSQL 数组列拦截编辑、直接输入和粘贴';
  const array = pane.locator('.grid-row[data-row="0"] .grid-cell[data-col="6"]');
  const editor = pane.getByTestId('cell-editor');
  const notice = page.getByTestId('toast');
  await array.dblclick();
  await notice.filter({ hasText: '该 PostgreSQL 单元格当前不可写' }).waitFor();
  assert.equal(await editor.count(), 0);
  await array.click();
  await page.keyboard.press('x');
  assert.equal(await editor.count(), 0);

  // 只替换剪贴板读取，仍经过网格键盘入口、粘贴计划和列权限检查。
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'readText', { configurable: true, value: async () => '{改动}' });
  });
  try {
    await pane.locator('.grid-viewport').dispatchEvent('keydown', { key: 'v', metaKey: true, bubbles: true });
    await notice.filter({ hasText: '粘贴范围包含 PostgreSQL 只读字段' }).waitFor();
    assert.equal(await pane.locator('.grid-cell.dirty').count(), 0);
  } finally {
    await page.evaluate(() => { delete navigator.clipboard.readText; });
  }
  passed('PostgreSQL 数组列在双击、打字和粘贴入口均保持只读');
}

async function testDesktopWorkflow(page, call, independentA, independentB, valueFor) {
  const name = `PG 界面验收 ${suffix}`;
  testStage = '界面填写连接表单与 TLS 模式';
  await page.bringToFront();
  await page.getByTestId('btn-new-connection').click();
  const form = page.locator('.connection-editor');
  const field = (key, control = 'input') => form.locator(`[data-field="${key}"] ${control}`);
  await field('type', 'select').selectOption('postgresql');
  const readOnly = form.getByLabel('只读模式，禁止写入', { exact: true });
  assert.equal(await readOnly.isChecked(), true, '新建 PostgreSQL 连接默认只读');
  await readOnly.uncheck();
  await form.getByLabel('每次连接手动输入密码（不落盘）', { exact: true }).check();
  await field('name').fill(name);
  await field('host').fill(fixture.host);
  await field('port').fill(String(fixture.port));
  await field('user').fill(role);
  await field('defaultDatabase').fill(databaseA);
  await field('postgres.schema').fill(schema);
  await form.locator('.ce-tabs button').filter({ hasText: /^SSL\/TLS$/ }).click();
  const sslMode = field('postgres.sslMode', 'select');
  assert.equal(await sslMode.inputValue(), 'verify-full', '新建 PostgreSQL 连接默认校验证书链与主机名');
  const ca = process.env.DB_STUDIO_PG_CA;
  if (ca) await field('ssl.caPath').fill(resolve(ca));
  else await sslMode.selectOption('disable');
  testStage = '通过界面保存连接并在独立弹窗认证';
  await form.getByRole('button', { name: '保存并连接', exact: true }).click();
  const prompt = page.locator('.password-modal');
  await prompt.locator('input[name="password"]').fill(rolePassword);
  await prompt.getByRole('button', { name: '连接', exact: true }).click();
  await form.waitFor({ state: 'hidden' });
  await prompt.waitFor({ state: 'hidden' });
  await page.getByTestId(`tree-conn-${name}`).waitFor();
  await until(async () => checked(await call('connList')).connections.some(item => item.name === name));
  const record = checked(await call('connList')).connections.find(item => item.name === name);
  assert.equal(record.type, 'postgresql');
  assert.equal(record.passwordEnc, null);
  assert.equal(record.promptEveryTime, true);
  assert.equal(record.postgres.sslMode, ca ? 'verify-full' : 'disable');
  testStage = '按完整路径展开已连接库与两个 schema';
  const row = (...path) => page.locator(`[data-node-key=${JSON.stringify(pgTreeKey(record.id, ...path))}]`);
  await openTreeBranch(row('database', databaseA));
  for (const namespace of [audit, schema]) {
    await openTreeBranch(row('schema', databaseA, namespace));
    await openTreeBranch(row('kind', databaseA, namespace, 'table'));
  }
  passed('真实 Electron 从界面创建并连接 PostgreSQL，独立库与 schema 展开，密码保持一次性');

  const open = async (namespace, marker) => {
    testStage = `界面打开 ${namespace} 中的同名表并定位第一行`;
    await row('object', databaseA, namespace, 'table', table, '', '').dblclick();
    const tab = page.getByTestId(`ws-tab-${namespace}.${table}`);
    await tab.waitFor();
    const pane = page.getByTestId(`pane-${table}`).filter({ visible: true });
    const first = pane.locator('.grid-row[data-row="0"]');
    const note = first.locator('.grid-cell[data-col="1"]');
    await note.waitFor();
    await until(async () => (await note.innerText()).trim() === marker);
    assert.equal((await first.locator('.grid-cell[data-col="0"]').innerText()).trim(), firstKey);
    return { pane, note };
  };
  const beforeSchemaChange = await activePgConnections();
  assert.equal(beforeSchemaChange.length, 2);
  await open(audit, 'audit-' + databaseA);
  assert.deepEqual(await activePgConnections(), beforeSchemaChange);
  const { pane, note } = await open(schema, 'new-value');
  assert.deepEqual(await activePgConnections(), beforeSchemaChange);
  assert.equal(await prompt.count(), 0);
  await testUntouchedGridCells(page, pane, independentA);
  await testReadOnlyPgArray(page, pane);
  testStage = '界面修改一格并核对保存预演绑定';
  const newValue = '界面已核对';
  await note.dblclick();
  const editor = pane.getByTestId('cell-editor');
  await editor.fill(newValue);
  await editor.press('Enter');
  await pane.locator('.grid-cell.dirty').waitFor();
  await note.dblclick();
  assert.equal(await editor.inputValue(), newValue);
  await editor.press('Tab');
  assert.equal(await pane.locator('.grid-cell.dirty').count(), 1);
  await page.getByTestId('btn-save').click();
  const preview = page.getByTestId('save-preview-mask');
  const statement = preview.getByTestId('preview-sql');
  await statement.waitFor();
  assert.equal(await statement.count(), 1);
  assert.ok((await statement.locator('pre').first().innerText()).includes(
    `UPDATE ${primaryTable} SET "note" = $1 WHERE "id" = $2 AND "note" = $3 RETURNING "id"`,
  ));
  assert.deepEqual(await statement.locator('pre').allInnerTexts().then(lines => lines.slice(1)), [
    `$1 · text "${newValue}"`, `$2 · bigint "${firstKey}"`, '$3 · text "new-value"',
  ]);
  assert.deepEqual(await valueFor(independentA, primaryTable, firstKey), { note: 'new-value', auxiliary: '' });
  testStage = '确认保存并从两库独立回读';
  await preview.getByTestId('preview-confirm').click();
  await preview.waitFor({ state: 'hidden' });
  await until(async () => (await valueFor(independentA, primaryTable, firstKey)).note === newValue);
  assert.deepEqual(await valueFor(independentA, primaryTable, firstKey), { note: newValue, auxiliary: '' });
  assert.deepEqual(await valueFor(independentA, primaryTable, secondKey), { note: 'concurrent', auxiliary: '\\N' });
  assert.deepEqual(await valueFor(independentA, auditTable, firstKey), { note: 'audit-' + databaseA, auxiliary: '' });
  assert.deepEqual(await valueFor(independentB, primaryTable, firstKey), { note: databaseB, auxiliary: '' });
  passed('界面打开两个同名关系，单格预演显示原键和绑定值，独立回读确认只有目标单元格变化');

  await captureWorkspace(page, pane);
  await testGridConflict(page, pane, independentA, valueFor);
  await testEditor(page, independentA, valueFor, newValue);

  checked(await call('connDisconnect', record.id));
}

try {
  admin = await connect('postgres');
  const version = Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num);
  assert.ok(version >= 160000 && version < 170000, '本轮 fixture 必须是 PostgreSQL 16');
  const sameDatabase = await admin.query('SELECT datname FROM pg_database WHERE datname = ANY($1)', [databases]);
  const sameRole = await admin.query('SELECT rolname FROM pg_roles WHERE rolname = $1', [role]);
  assert.equal(sameDatabase.rowCount + sameRole.rowCount, 0, '发现同名库或角色，停止并保持原对象');
  await admin.query(`CREATE ROLE ${roleIdentifier} LOGIN PASSWORD '${rolePassword}'`);
  ownsRole = true;
  for (const database of databases) {
    await admin.query('CREATE DATABASE ' + quotePgIdentifier(database));
    createdDatabases.push(database);
    await seed(await connect(database), database);
  }
  const independentA = await connect(databaseA);
  const independentB = await connect(databaseB);

  const driver = new PgDriver({ ...fixture, user: role, password: rolePassword, database: databaseA });
  testStage = '验证真实 PostgreSQL 驱动和保真结果';
  try {
    const established = await driver.connect();
    assert.equal(established.currentDatabase, databaseA);
    const out = [];
    let columns;
    await driver.queryRows(`SELECT id, ts FROM ${primaryTable} ORDER BY id`, [], {
      onFields: fields => { columns = fields; },
      onRow: row => { out.push(row); return true; },
    });
    assert.equal(columns.length, 2);
    assert.match(out[0][1], /\.123456/);
    assert.equal(out[0][0], firstKey);
  } finally {
    await driver.close();
  }
  passed('真实驱动完成双连接建连、流式读取和微秒/大整数保真');
  await testPgTransport(admin);

  testStage = '启动隔离 Electron 进程';
  const env = { ...process.env, DB_STUDIO_E2E_USER_DATA: profile, DB_STUDIO_NO_SINGLE_LOCK: '1', NODE_ENV: 'production' };
  delete env.DB_STUDIO_PG_PASSWORD;
  delete env.ELECTRON_RUN_AS_NODE;
  const args = ['--no-sandbox', '--user-data-dir=' + profile];
  if (!installedApp) args.push(appMain);
  app = await electron.launch({ executablePath, args, env, timeout: 60_000 });
  testStage = '等待隔离 Electron 首个窗口';
  const page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  testStage = '等待 Electron 界面的预加载 IPC';
  await page.waitForFunction(() => window.dbStudioRuntime?.hasIpc === true);
  if (installedApp) {
    testStage = '核对候选包 PostgreSQL 驱动在连接前尚未加载';
    const modules = await inspectInstalledPgModules(app);
    assert.equal(modules.packaged, true);
    assert.equal(modules.pg.loaded, false);
    assert.equal(modules.cursor.loaded, false);
  }
  const call = (method, ...args) => page.evaluate(([method, args]) => window.dbStudio[method](...args), [method, args]);
  const cfg = defaultConnectionConfig({
    id: connectionId, name: connectionId, type: 'postgresql', host: fixture.host, port: fixture.port,
    user: role, defaultDatabase: databaseA, readOnly: true, promptEveryTime: true, postgres: { sslMode: 'disable' },
  });
  const save = async readOnly => checked(await call('connUpdate', { config: { ...cfg, readOnly }, promptEveryTime: true }));
  testStage = '保存 PostgreSQL 手动输密码连接配置（connCreate）';
  checked(await call('connCreate', { config: cfg, promptEveryTime: true }));
  testStage = '按本次密码连接 PostgreSQL（connConnect）';
  const handshake = checked(await call('connConnect', connectionId, rolePassword));
  assert.equal(handshake.currentDatabase, databaseA);
  if (installedApp) {
    testStage = '核对候选包 PostgreSQL 驱动从自身归档加载';
    const modules = await inspectInstalledPgModules(app);
    assert.equal(modules.pg.archiveOnly, true);
    assert.equal(modules.cursor.archiveOnly, true);
    passed('候选包首次连接前未加载 PostgreSQL 驱动，连接后 pg 和 pg-cursor 均来自应用自身归档');
  }
  testStage = '读取 PostgreSQL 物理目录';
  const catalog = checked(await call('pgCatalog', connectionId, { refresh: true }));
  assert.equal(catalog.activeDatabase, databaseA);
  assert.ok(catalog.databases.includes(databaseB));
  const selected = catalog.database.schemas.find(item => item.name === schema);
  const gridRelation = selected?.objects.find(item => item.name === table && item.kind === 'table');
  assert.ok(gridRelation?.indexes.some(index => index.primary && index.columns[0] === 'id'));
  assert.deepEqual(selected.objects.filter(item => item.kind === 'sequence').map(item => item.name), ['document_number']);
  assert.deepEqual(catalog.database.schemas.find(item => item.name === audit)?.objects.filter(item => item.kind === 'sequence')
    .map(item => item.name), ['document_number']);
  assert.equal((await independentA.query(`SELECT relkind FROM pg_class WHERE oid = $1::regclass`,
    [quotePgQualified([schema, 'restricted_number'])])).rows[0].relkind, 'S');
  assert.equal(gridRelation.columns.find(column => column.name === 'js')?.postgres.oid, 3802);
  assert.equal((await independentA.query(`SELECT reltoastrelid <> 0 AS has_toast FROM pg_class WHERE oid = $1::regclass`, [primaryTable])).rows[0].has_toast, true);
  const view = selected.objects.find(item => item.kind === 'view' && item.name === 'visible_view');
  const info = checked(await call('pgObjectInfo', {
    connId: connectionId, database: databaseA, schema, oid: view.oid, kind: view.kind,
  }));
  assert.match(info.definition, /SELECT/);
  assert.equal(checked(await call('pgForeignKeys', { connId: connectionId, target })).incoming[0].source.schema, schema);
  passed('Electron 真实 IPC 保留库、schema、表及外键物理身份，视图定义可回读');

  testStage = '验证 PostgreSQL 列式结果与快照 CSV';
  const pageData = checked(await call('pgOpenTable', {
    connId: connectionId, target, limit: 1,
    filter: { groups: [{ id: 'g', logic: 'AND', conditions: [{ id: 'c', column: 'id', operator: 'eq', value: firstKey }] }] },
  }));
  assert.equal(pageData.currentDatabase, databaseA);
  assert.equal(pageData.stableOrder, true);
  assert.equal(pageData.rowCount, 1);
  assert.equal(pageData.hasMore, false);
  assert.equal(pageData.estimatedRows, null);
  const ordered = await readColumnar(page, 'pgOpenTable', {
    connId: connectionId, target, limit: 1, orderBy: [{ column: 'id', direction: 'DESC' }],
  });
  assert.equal(ordered.hasMore, true);
  assert.equal(ordered.stableOrder, true);
  assert.equal(materialize(ordered.payload)[0][0], secondKey);
  const result = checked(await call('pgRunQuery', {
    connId: connectionId, database: databaseA,
    sql: `SELECT id AS same, amount AS same, ts, js, items, bytes, uid, state, auxiliary, note FROM ${primaryTable} ORDER BY id`,
  }));
  const { payload, snapshotQueryId } = await readColumnar(page, 'pgRunQuery', {
    connId: connectionId, database: databaseA,
    sql: `SELECT id AS same, amount AS same, ts, js, items, bytes, uid, state, auxiliary, note FROM ${primaryTable} ORDER BY id`,
  });
  const rows = materialize(payload);
  assert.deepEqual(payload.columns.slice(0, 2).map(column => column.name), ['same', 'same']);
  assert.deepEqual(rows[0].slice(0, 2), [firstKey, '9007199254740993.123456789012']);
  assert.match(rows[0][2], /\.123456/);
  assert.equal(rows[0][3], '{"v": 9007199254740993}');
  assert.equal(rows[0][4], '{"","NULL",NULL}');
  assert.deepEqual(rows[0][5], Uint8Array.of(0, 255));
  assert.equal(payload.columns[5].typeCode, TypeCode.BIN);
  assert.equal(rows[0][6], '32eedf48-0edc-46b5-af07-4a623578deb6');
  assert.equal(rows[0][7], 'new');
  assert.deepEqual(rows[1].slice(5), [new Uint8Array(), null, 'done', '\\N', null]);
  assert.equal(rows[0][8], '');
  assert.equal(result.source?.schema, schema);
  passed('真实表筛选与降序分页保留精确键，列式结果保留同名列、精确数字、时间、JSONB、数组、UUID、枚举及空值差异');

  const pgExportPath = join(profile, 'snapshot.csv');
  const exportJob = checked(await call('exportStart', {
    connId: connectionId, database: databaseA, table, outputPath: pgExportPath, format: 'csv', scope: 'snapshot',
    snapshotRowCount: rows.length, snapshotQueryId, snapshotColumnIndices: [5, 8, 9],
    columns: [{ name: 'bytes', dataType: 'bytea' }, { name: 'auxiliary', dataType: 'text' }, { name: 'note', dataType: 'text' }],
  }));
  // 来自真查询的字节恢复为 TypedArray 后再送入沙箱桥。
  const batch = rows.map(row => [Array.from(row[5]), row[8], row[9]]);
  checked(await page.evaluate(({ jobId, batch }) => window.dbStudio.exportSnapshotWrite({
    jobId, offset: 0, rows: batch.map(([bytes, auxiliary, note]) => [Uint8Array.from(bytes), auxiliary, note]),
  }), { ...exportJob, batch }));
  await until(() => existsSync(pgExportPath));
  const csv = readFileSync(pgExportPath, 'utf8');
  assert.ok(csv.includes('\\x00ff,,' + databaseA));
  assert.ok(csv.includes('\\x,\\\\N,\\N'));
  assert.equal((await call('exportStart', {
    connId: connectionId, database: databaseA, table, outputPath: pgExportPath, format: 'csv', scope: 'table',
    sql: 'SELECT 1',
  })).ok, false);
  const tableSnapshotPath = join(profile, 'table-snapshot.csv');
  const tableSnapshot = {
    connId: connectionId, database: databaseA, table, snapshotSchema: schema, outputPath: tableSnapshotPath,
    format: 'csv', scope: 'snapshot', snapshotRowCount: 1, snapshotQueryId: pageData.snapshotQueryId,
    snapshotColumnIndices: [1], columns: [{ name: 'note', dataType: 'text' }],
  };
  const wrongSchema = await call('exportStart', { ...tableSnapshot, snapshotSchema: audit });
  assert.equal(wrongSchema.error?.code, 'SOURCE_CHANGED');
  assert.equal(existsSync(tableSnapshotPath), false);
  const tableJob = checked(await call('exportStart', tableSnapshot));
  checked(await call('exportSnapshotWrite', { ...tableJob, offset: 0, rows: [[databaseA]] }));
  await until(() => existsSync(tableSnapshotPath));
  assert.match(readFileSync(tableSnapshotPath, 'utf8'), new RegExp(`^note\\r?\\n${databaseA}\\r?\\n?$`));
  passed('PG 仅支持本窗已加载范围的 CSV，NULL、字面反斜杠和空二进制分别编码');

  testStage = '验证写入预演权限、批次边界与取消前提';
  const edit = (id, oldValue, newValue) => ({
    rowId: id, locate: 'pk', locateValues: [id], column: 'note', oldValue, newValue,
  });
  const prepare = (...edits) => call('pgPrepareMutation', {
    connId: connectionId, mode: 'grid', target, edits, inserts: [], deletes: [],
  });
  let outcome = await prepare(edit(firstKey, databaseA, 'new-value'));
  assert.equal(outcome.error.code, 'READ_ONLY');
  const editorPreview = sql => call('pgPrepareMutation', { connId: connectionId, mode: 'editor', database: databaseA, sql });
  assert.equal((await editorPreview('SELECT 1; CREATE TABLE public.forbidden(id int)')).ok, false);
  assert.equal((await editorPreview('SELECT * FROM pg_class')).ok, false);
  assert.equal(checked(await call('pgRunQuery', { connId: connectionId, database: databaseA, schema,
    sql: `WITH r AS (SELECT id FROM ${primaryTable}) SELECT count(*) FROM r`,
  })).rowCount, 1);
  const pgBatch = `SELECT $$literal;value$$; /* 外层 /* 内层 ; */ 继续 */ SELECT 2`;
  const batchPreview = checked(await editorPreview(pgBatch));
  assert.deepEqual(batchPreview.statements.map(statement => pgBatch.slice(statement.start, statement.end)), [
    'SELECT $$literal;value$$', '/* 外层 /* 内层 ; */ 继续 */ SELECT 2',
  ]);
  assert.equal((await call('queryRun', { connId: connectionId, sql: 'SELECT 1' })).ok, false);
  assert.equal((await call('mutationApply', { connId: connectionId, database: databaseA, mode: 'ddl', statements: [] })).ok, false);
  const valueFor = async (client, relation, id) => (await client.query(`SELECT note, auxiliary FROM ${relation} WHERE id = $1`, [id])).rows[0];
  assert.deepEqual(await valueFor(independentA, primaryTable, firstKey), { note: databaseA, auxiliary: '' });
  await save(false);
  const invalidated = checked(await prepare(edit(firstKey, databaseA, 'new-value')));
  await save(true);
  await save(false);
  assert.equal((await call('pgConfirmMutation', invalidated.planId)).ok, false);
  const preview = checked(await prepare(edit(firstKey, databaseA, 'new-value')));
  assert.ok(preview.planId);
  assert.deepEqual(preview.statements[0].params, ['new-value', firstKey, databaseA]);
  assert.deepEqual(preview.statements[0].paramTypes, ['text', 'bigint', 'text']);
  assert.deepEqual(preview.statements[0].probe, { columns: ['id'], values: [firstKey] });
  assert.match(preview.statements[0].sql, /RETURNING "id"/);
  const preload = join(installedApp ? join(installedApp, 'Contents/Resources/app.asar') : root, 'apps/desktop/dist/preload/preload.cjs');
  const [secondWindow, secondWindowId] = await Promise.all([
    app.waitForEvent('window'),
    app.evaluate(async ({ BrowserWindow }, preloadPath) => {
      const first = BrowserWindow.getAllWindows()[0];
      const sibling = new BrowserWindow({ show: false, webPreferences: {
        preload: preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false,
      } });
      await sibling.loadURL(first.webContents.getURL());
      return sibling.id;
    }, preload),
  ]);
  try {
    assert.equal((await secondWindow.evaluate(id => window.dbStudio.pgConfirmMutation(id), preview.planId)).ok, false);
    assert.equal((await valueFor(independentA, primaryTable, firstKey)).note, databaseA);
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), secondWindowId);
  }
  outcome = checked(await call('pgConfirmMutation', preview.planId));
  assert.equal(outcome.committed, true);
  assert.equal((await call('pgConfirmMutation', preview.planId)).ok, false);
  assert.deepEqual(await valueFor(independentA, primaryTable, firstKey), { note: 'new-value', auxiliary: '' });
  assert.equal((await valueFor(independentA, auditTable, firstKey)).note, 'audit-' + databaseA);
  assert.equal((await valueFor(independentB, primaryTable, firstKey)).note, databaseB);
  const catalogRead = await independentA.query(
    'SELECT table_schema FROM information_schema.tables WHERE table_name = $1 AND table_schema = ANY($2) ORDER BY table_schema',
    [table, [schema, audit]],
  );
  assert.deepEqual(new Set(catalogRead.rows.map(row => row.table_schema)), new Set([schema, audit]));
  assert.equal((await call('pgPrepareMutation', {
    connId: connectionId, mode: 'grid', target: { ...target, table: 'no_key' },
    edits: [], inserts: [{ tempId: 'new', values: { id: 1 } }], deletes: [],
  })).error.code, 'READ_ONLY');
  passed('预演仅本窗一次性使用、权限切换失效、无可靠键拒绝写入，且同名关系与另一库独立回读');

  const conflict = checked(await prepare(edit(firstKey, 'new-value', 'rolled-back'), edit(secondKey, null, 'should-not-win')));
  await independentA.query(`UPDATE ${primaryTable} SET note = 'concurrent' WHERE id = $1`, [secondKey]);
  outcome = checked(await call('pgConfirmMutation', conflict.planId));
  assert.equal(outcome.outcome, 'conflict');
  assert.equal(outcome.committed, false);
  assert.equal((await valueFor(independentA, primaryTable, firstKey)).note, 'new-value');
  assert.equal((await valueFor(independentA, primaryTable, secondKey)).note, 'concurrent');
  passed('第 2 条原值冲突导致第 1 条一并回滚，独立会话写入仍保留');

  const compositeTarget = { ...target, table: 'composite' };
  const composite = { ...edit(firstKey, 'primary', 'composite-ok'), locateValues: ['10', firstKey] };
  const prepareComposite = edit => call('pgPrepareMutation', {
    connId: connectionId, mode: 'grid', target: compositeTarget, edits: [edit], inserts: [], deletes: [],
  });
  testStage = '使用原复合定位键写入并回读两条同 id 的记录';
  const incomplete = checked(await prepareComposite({ ...composite, locateValues: [firstKey] }));
  assert.equal(incomplete.planId, null);
  assert.equal(incomplete.statements.length, 0);
  assert.equal(incomplete.rejected.length, 1);
  const compositePreview = checked(await prepareComposite(composite));
  assert.deepEqual(compositePreview.statements[0].params, ['composite-ok', '10', firstKey, 'primary']);
  assert.match(compositePreview.statements[0].sql, /WHERE "tenant" = \$2 AND "id" = \$3 AND "note" = \$4/);
  assert.equal(checked(await call('pgConfirmMutation', compositePreview.planId)).committed, true);
  const compositeRows = await independentA.query(`SELECT tenant, note FROM ${compositeTable} WHERE id = $1 ORDER BY tenant`, [firstKey]);
  assert.deepEqual(compositeRows.rows, [{ tenant: '10', note: 'composite-ok' }, { tenant: '20', note: 'other' }]);
  passed('真实复合键拒绝缺列，完整原键和旧值保证同 id 的另一行不变');

  testStage = '用只有 INSERT/DELETE 权限的 PostgreSQL 固定表回填生成键并独立回读';
  const generatedTarget = { ...target, table: 'generated' };
  const generatedMeta = checked(await call('pgOpenTable', { connId: connectionId, target: generatedTarget }));
  assert.ok(generatedMeta.table.postgres.key);
  assert.equal(generatedMeta.table.postgres.canUpdate, false);
  assert.equal(generatedMeta.table.postgres.canInsert, true);
  assert.equal(generatedMeta.table.postgres.canDelete, true);
  const prepareGenerated = changes => call('pgPrepareMutation', {
    connId: connectionId, mode: 'grid', target: generatedTarget, edits: [], inserts: [], deletes: [], ...changes,
  });
  const insert = checked(await prepareGenerated({ inserts: [{ tempId: 'added', values: { note: 'new row' } }] }));
  assert.equal(insert.statements[0].sql, `INSERT INTO ${generatedTable} ("note") VALUES ($1) RETURNING "id", "upper_note"`);
  assert.deepEqual(insert.statements[0].params, ['new row']);
  assert.deepEqual((await independentA.query(`SELECT id FROM ${generatedTable}`)).rows, []);
  const inserted = checked(await call('pgConfirmMutation', insert.planId));
  assert.equal(inserted.committed, true);
  assert.equal(inserted.returned[0]?.refId, 'added');
  assert.deepEqual(inserted.returned[0].columns, ['id', 'upper_note']);
  const [generatedId, upperNote] = inserted.returned[0].values;
  assert.match(generatedId, /^\d+$/);
  assert.equal(upperNote, 'NEW ROW');
  assert.deepEqual((await independentA.query(`SELECT * FROM ${generatedTable} WHERE id = $1`, [generatedId])).rows,
    [{ id: generatedId, note: 'new row', auxiliary: 'server-default', upper_note: 'NEW ROW' }]);
  const deniedUpdate = checked(await prepareGenerated({ edits: [edit(generatedId, 'new row', 'denied')] }));
  assert.equal(deniedUpdate.planId, null);
  assert.match(deniedUpdate.rejected[0].reason, /UPDATE 权限/);
  const erase = checked(await prepareGenerated({ deletes: [{ rowId: 'added', locate: 'pk', locateValues: [generatedId] }] }));
  assert.equal(erase.statements[0].sql, `DELETE FROM ${generatedTable} WHERE "id" = $1`);
  assert.deepEqual(erase.statements[0].params, [generatedId]);
  assert.equal(checked(await call('pgConfirmMutation', erase.planId)).committed, true);
  assert.equal((await independentA.query(`SELECT id FROM ${generatedTable} WHERE id = $1`, [generatedId])).rowCount, 0);
  passed('真实 INSERT 仅写显式列并回填生成键与生成列，禁 UPDATE 的角色仍可按原键 DELETE');

  testStage = '在真实服务器阻塞期间测试 Electron 取消与会话复用';
  const locker = await connect(databaseA);
  await locker.query('BEGIN');
  await locker.query(`LOCK TABLE ${primaryTable} IN ACCESS EXCLUSIVE MODE`);
  const queryId = randomUUID();
  const selection = call('pgRunQuery', {
    connId: connectionId, database: databaseA, sql: `SELECT id FROM ${primaryTable}`, queryId,
  });
  try {
    const waiting = `SELECT pid FROM pg_stat_activity WHERE datname = $1 AND usename = $2
      AND application_name = 'DB Studio' AND state = 'active' AND wait_event_type = 'Lock'`;
    await until(async () => (await admin.query(waiting, [databaseA, role])).rowCount === 1);
    assert.equal(checked(await call('queryCancel', queryId)), true);
    assert.equal(checked(await selection).cancelled, true);
    assert.equal((await admin.query(waiting, [databaseA, role])).rowCount, 0);
    assert.equal(checked(await call('pgRunQuery', { connId: connectionId, database: databaseA, sql: 'SELECT 1' })).rowCount, 1);
  } finally {
    await locker.query('ROLLBACK');
    await selection;
  }
  passed('另一会话持锁造成真实等待，取消后活动消失且同会话可继续查询');

  testStage = '切换 PostgreSQL 数据库、验证旧目标拒绝和物理释放';
  assert.equal((await call('pgSwitchDatabase', connectionId, databaseB)).error?.code, 'VALIDATION');
  const switched = checked(await call('pgSwitchDatabase', connectionId, databaseB, { password: rolePassword }));
  assert.equal(switched.currentDatabase, databaseB);
  assert.equal((await call('pgOpenTable', { connId: connectionId, target })).error?.code, 'SOURCE_CHANGED');
  assert.equal(checked(await call('pgOpenTable', {
    connId: connectionId, target: { ...target, database: databaseB },
  })).currentDatabase, databaseB);
  checked(await call('connDisconnect', connectionId));
  await until(async () => (await activePgConnections()).length === 0);
  passed('明确手输的连接切库缺少密码被拒，旧完整目标被拒，断开回收业务和管理连接');
  if (keychain) await testSavedPgSwitch(page, call, cfg);
  await testDesktopWorkflow(page, call, independentA, independentB, valueFor);
} catch (error) {
  failure = error;
} finally {
  const cleanup = [];
  if (app) {
    // 出错时可能留有脏格或确认框，先关闭隔离窗口再结束进程。
    try { await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())); }
    catch (error) { cleanup.push(error); }
    try { await app.close(); } catch (error) { cleanup.push(error); }
  }
  for (const client of clients) {
    if (client === admin) continue;
    try { await client.end(); } catch (error) { cleanup.push(error); }
  }
  if (admin) {
    for (const database of createdDatabases.reverse()) {
      try { await admin.query('DROP DATABASE ' + quotePgIdentifier(database)); } catch (error) { cleanup.push(error); }
    }
    if (ownsRole) {
      try { await admin.query('DROP ROLE ' + roleIdentifier); } catch (error) { cleanup.push(error); }
    }
    try { await admin.end(); } catch (error) { cleanup.push(error); }
  }
  try { rmSync(profile, { recursive: true, force: true }); } catch (error) { cleanup.push(error); }
  if (failure || cleanup.length > 0) {
    const errors = [failure, ...cleanup].filter(Boolean).map(error => {
      const message = String(error?.message ?? error).replaceAll(adminPassword, '[隐藏凭据]')
        .replaceAll(rolePassword, '[隐藏凭据]').replaceAll(sshPassword, '[隐藏凭据]');
      const location = String(error?.stack ?? '').match(/e2e-pg\.mjs:\d+:\d+/)?.[0];
      return location ? `${location} ${message}` : message;
    });
    console.error('❌ PostgreSQL 真库验收失败（' + testStage + '）', errors.join(' / '));
    process.exitCode = 1;
  } else {
    console.log('通过 ' + checks + ' 项 PostgreSQL 真库场景，清理完成');
  }
}
