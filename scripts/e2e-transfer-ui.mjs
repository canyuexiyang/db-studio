/**
 * 导入/导出 UI 级自测 —— 驱动打包产物走完导出(4 格式)与导入(4 步向导)全流程。
 *
 * 与 e2e:transfer 的区别：那个脚本直接调 TransferManager 验证 worker；
 * 这个脚本验证的是 **UI 弹窗 → IPC → utilityProcess → 文件落盘 → 数据可回读**
 * 的完整链路，包括树右键直接对"未打开的表"导出/导入的新路径。
 *
 * 原生对话框通过 DB_STUDIO_E2E_TRANSFER_DIR / DB_STUDIO_E2E_IMPORT_FILE 两个
 * 测试接缝绕过（见 ipc-handlers.ts，与 DB_STUDIO_E2E_USER_DATA 同族口径）。
 *
 * 用法：node scripts/e2e-transfer-ui.mjs
 *   DB_STUDIO_INSTALLED_APP=... 可指定被测 .app（默认 /Applications/DB Studio.app）
 *   DB_STUDIO_USE_DIST=1 使用 npm run build 构建的桌面端
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mysqlFixturePassword, submitFixturePassword, useManualPassword } from './e2e-credentials.mjs';
import { e2eFixtureSuffix } from './e2e-fixture-suffix.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = process.env.DB_STUDIO_INSTALLED_APP ?? '/Applications/DB Studio.app';
const BIN = join(APP, 'Contents/MacOS/DB Studio');
const USE_DIST = process.env.DB_STUDIO_USE_DIST === '1';
const executablePath = USE_DIST ? join(ROOT, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron') : BIN;
const main = join(ROOT, 'apps/desktop/dist/main/main.cjs');
const DB_NAME = `transfer_ui_${e2eFixtureSuffix(() => crypto.randomUUID().slice(0, 8))}`;
const TBL = 'items';
const CONN_NAME = '导出导入自测';

if (USE_DIST && !existsSync(main)) throw new Error('桌面主进程尚未构建，请先运行 npm run build');
if (!existsSync(executablePath)) {
  console.log(`⏭️  跳过：找不到被测应用 ${executablePath}`);
  process.exit(0);
}

let electron;
try {
  const mod = await import('playwright-core');
  electron = mod.electron ?? mod._electron;
} catch {
  console.log('⏭️  跳过：未安装 playwright-core');
  process.exit(0);
}

// ---------- 准备 fixture 库（真库，跑完好删） ----------
const { quoteQualified } = await import('../packages/core-sql-ident/src/index.ts');
const { MySqlDriver } = await import('../packages/core-driver-mysql/src/index.ts');
const FIXTURE = { host: '127.0.0.1', port: 13306, user: 'root', password: mysqlFixturePassword() };

const admin = new MySqlDriver(FIXTURE, {});
let ownsDatabase = false;
let csvPath;
try {
  await admin.connect();
  await admin.query(`CREATE DATABASE \`${DB_NAME}\` CHARACTER SET utf8mb4`);
  ownsDatabase = true;
  await admin.query(`USE \`${DB_NAME}\``);
  await admin.query(`CREATE TABLE \`${TBL}\` (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(64) NOT NULL,
    amount DECIMAL(12,2) NOT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'new',
    note VARCHAR(255) NULL,
    created_at DATETIME(6) NULL
  )`);
  await admin.query(`INSERT INTO \`${TBL}\` (name, amount, status, note, created_at) VALUES
    ('数据甲', 10.50, 'paid', '中文备注甲', '2026-09-26 09:00:00.000001'),
    ('数据乙', 20.00, 'new', NULL, NULL),
    ('数据丙', 30.25, 'paid', '', '2026-09-25 08:00:00.123456'),
    ('数据丁', 40.00, 'refunded', '备注丁', '2026-09-24 07:00:00.000000'),
    ('数据戊', 50.75, 'paid', NULL, '2026-09-23 06:00:00.000000'),
    ('数据己', 60.10, 'new', '备注己', '2026-09-22 05:00:00.000000')`);
  console.log(`【准备】fixture 库 ${DB_NAME}.${TBL}（6 行，含中文/NULL/微秒）`);
} catch (error) {
  if (ownsDatabase) await admin.query(`DROP DATABASE IF EXISTS \`${DB_NAME}\``);
  throw error;
} finally {
  await admin.close().catch(() => {});
}

// 导入用 CSV：3 行有效 + 1 行金额非法（应被校验拦下，不写入）
const tmp = mkdtempSync(join(tmpdir(), 'dbstudio-xfer-'));
const exportDir = join(tmp, 'out');
/** P1-10：失败明细 CSV 的落盘目录（FILE_SAVE_BINARY 的 e2e 接缝） */
const saveDir = join(tmp, 'saved');
const { mkdirSync } = await import('node:fs');
mkdirSync(exportDir, { recursive: true });
csvPath = join(tmp, 'import-items.csv');
writeFileSync(
  csvPath,
  'name,amount,note,created_at\n' +
    '导入甲,11.50,中文备注甲,2026-09-26 12:00:00\n' +
    '导入乙,22.00,,2026-09-26 13:00:00\n' +
    '导入丙,33.33,备注丙,\n' +
    '导入坏,abc,坏行,2026-09-26 14:00:00\n',
  'utf8',
);

// ---------- 起被测应用（一次性 userData + 测试接缝） ----------
const userData = mkdtempSync(join(tmpdir(), 'dbstudio-xfer-user-'));
const childEnv = { ...process.env };
delete childEnv.ELECTRON_RUN_AS_NODE;
delete childEnv.DB_STUDIO_E2E_PWD;
delete childEnv.DB_STUDIO_DEV_URL;
childEnv.DB_STUDIO_E2E_USER_DATA = userData;
childEnv.DB_STUDIO_E2E_TRANSFER_DIR = exportDir;
childEnv.DB_STUDIO_E2E_SAVE_DIR = saveDir;
childEnv.DB_STUDIO_E2E_IMPORT_FILE = csvPath;
childEnv.DB_STUDIO_NO_SINGLE_LOCK = '1';

const electronApp = await electron.launch({
  executablePath,
  args: ['--no-sandbox', '--user-data-dir=' + userData, ...(USE_DIST ? [main] : [])],
  env: childEnv,
  timeout: 60_000,
});
const page = await electronApp.firstWindow();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(String(e)));
page.on('dialog', (d) => void d.accept().catch(() => {}));

const results = [];
function ok(name, pass, detail = '') {
  results.push({ name, pass });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
}

/**
 * 打开导出弹窗 —— **必须兼容工具栏两种密度**。
 *
 * 0.9.0 起工具栏按「可用宽度」分密度（`workspace/identity.ts` 的
 * `TOOLBAR_COMPACT_BELOW = 820`）：窄于 820px 时导出/导入/设计/粘贴收进
 * `更多 ▾`（`btn-more` → `more-export`），`btn-export` **不在 DOM 里**。
 *
 * 本脚本不设窗口尺寸，跑的是真实 userData 里持久化的布局 —— 侧栏或详情面板
 * 一宽就可能掉进 compact。2026-12-05 实测：只找 `btn-export` 会 30s 超时，
 * 而功能本身完好（折叠后入口仍在）。故此处两条路径都走。
 */
async function openExportModal() {
  const direct = page.locator('[data-testid="btn-export"]');
  if ((await direct.count()) > 0) {
    await direct.click();
  } else {
    await page.locator('[data-testid="btn-more"]').click();
    await page.locator('[data-testid="more-export"]').click();
  }
  await page.waitForSelector('[data-testid="export-modal"]', { timeout: 10_000 });
}

async function exportViaModal(format) {
  await openExportModal();
  await page.locator(`[data-testid="export-format-${format}"]`).check();
  await page.locator('[data-testid="export-start"]').click();
  await submitFixturePassword(page, CONN_NAME, FIXTURE.password);
  await page.waitForSelector('[data-testid="export-done"]', { timeout: 30_000 });
  const text = await page.locator('[data-testid="export-done"]').innerText();
  await page.locator('.export-modal footer button', { hasText: '关闭' }).click();
  await page.waitForTimeout(300);
  return text;
}

/** 主流程抛错时记下来 —— 结尾必须据此判死，不能只看 `failed` 计数（见结尾注释） */
let aborted = null;

try {
  await page.waitForLoadState('domcontentloaded');
  await page.waitForSelector('.sidebar', { timeout: 20_000 });

  // Electron 创建窗口早于 ready-to-show。首个点击须落在已激活的工作区。
  await page.bringToFront();
  await page.waitForFunction(() => document.hasFocus() && globalThis.__dbstudioEditorWarmed === true, null, { timeout: 10000 });
  // ---------- 1. UI 建连接并连接 ----------
  await page.locator('[data-testid="btn-new-connection"]').click();
  await page.waitForSelector('.connection-editor', { timeout: 15_000 });
  await page.locator('.ce-field', { hasText: '连接名' }).locator('input').fill(CONN_NAME);
  await page.locator('.ce-field', { hasText: /^主机/ }).first().locator('input').fill(FIXTURE.host);
  await page.locator('.ce-field', { hasText: '端口' }).locator('input').fill(String(FIXTURE.port));
  await page.locator('.ce-field', { hasText: '用户名' }).locator('input').fill(FIXTURE.user);
  await useManualPassword(page);
  await page.locator('.connection-editor footer button.primary').click();
  await page.waitForSelector('.connection-editor', { state: 'detached', timeout: 10_000 });
  await submitFixturePassword(page, CONN_NAME, FIXTURE.password);
  let dbsReady = false;
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(300);
    dbsReady = (await page.locator('.tree-row', { hasText: DB_NAME }).count()) > 0;
    if (dbsReady) break;
  }
  ok('连接建立且库自动展开', dbsReady);

  // ---------- 2. 打开 items 表 ----------
  await page.locator('.tree-row', { hasText: DB_NAME }).first().click();
  await page.waitForTimeout(400);
  const kindRow = page.locator('.tree-row').filter({ has: page.locator('.tree-label', { hasText: /^表$/ }) }).first();
  await kindRow.locator('.tree-caret').click();
  await page.waitForTimeout(400);
  const itemsRow = page.locator('.tree-row').filter({ has: page.locator('.tree-label', { hasText: new RegExp(`^${TBL}$`) }) }).first();
  await itemsRow.dblclick();
  await page.waitForSelector('.grid-row', { timeout: 15_000 });
  ok('表已打开（网格有数据）', true);

  // ---------- 3. 工具栏导出 × 4 格式 ----------
  for (const f of ['xlsx', 'csv', 'json', 'sql']) {
    const doneText = await exportViaModal(f);
    ok(`导出 ${f} 完成`, /导出完成/.test(doneText), doneText.replace(/\n/g, ' ').slice(0, 40));
  }

  // 文件落盘与内容抽检
  const csvFile = join(exportDir, `${TBL}.csv`);
  const jsonFile = join(exportDir, `${TBL}.json`);
  const sqlFile = join(exportDir, `${TBL}.sql`);
  const xlsxFile = join(exportDir, `${TBL}.xlsx`);
  ok('CSV 文件落盘', existsSync(csvFile) && statSync(csvFile).size > 50);
  if (existsSync(csvFile)) {
    const csv = readFileSync(csvFile, 'utf8');
    ok('CSV 含 6 行数据且中文无损', (csv.match(/\n/g) ?? []).length >= 7 && /数据甲/.test(csv),
      `${(csv.match(/\n/g) ?? []).length} 行`);
  }
  if (existsSync(jsonFile)) {
    const arr = JSON.parse(readFileSync(jsonFile, 'utf8'));
    ok('JSON 可解析且 6 条记录', Array.isArray(arr) && arr.length === 6, `${arr.length ?? '?'} 条`);
  }
  if (existsSync(sqlFile)) {
    const sql = readFileSync(sqlFile, 'utf8');
    ok('SQL 导出含 INSERT', /INSERT INTO/i.test(sql), sql.slice(0, 60).replace(/\n/g, ' '));
  }
  ok('XLSX 文件落盘', existsSync(xlsxFile) && statSync(xlsxFile).size > 500);

  // ---------- 3.5 P0-1：选区快照导出（网格选 2 行 → 只写这 2 行，不重查） ----------
  {
    const gutter = page.locator('.grid-row .gd-rowno');
    await gutter.nth(0).click();
    await page.keyboard.down('Shift');
    await gutter.nth(1).click();
    await page.keyboard.up('Shift');
    await page.waitForTimeout(200);
    await openExportModal();
    const selHint = await page.locator('[data-testid="export-scope-hint-selection"]').innerText();
    ok('选区范围选项可用且行数正确（2 行）', /2 行/.test(selHint), selHint);
    const colScopeDisabled = await page.locator('[data-testid="export-only-visible-columns"]').isDisabled();
    ok('仅可见列已可用（网格上报了可见列）', colScopeDisabled === false, 'disabled=' + colScopeDisabled);
    await page.locator('[data-testid="export-scope-selection"]').check();
    await page.locator('[data-testid="export-format-csv"]').check();
    await page.locator('[data-testid="export-start"]').click();
    await page.waitForSelector('[data-testid="export-done"]', { timeout: 30_000 });
    const selDoneText = await page.locator('[data-testid="export-done"]').innerText();
    await page.locator('.export-modal footer button', { hasText: '关闭' }).click();
    await page.waitForTimeout(300);
    ok('选区快照导出完成且报告 2 行', /2 行/.test(selDoneText), selDoneText.replace(/\n/g, ' ').slice(0, 40));
    // 🔴 核心断言：文件里就是 2 行（表头 + 2），不是重查出来的 6 行。
    //    真重查的话这里会是 7 行 —— 这是「快照被偷偷降级成重查」的唯一防线。
    const selCsv = existsSync(csvFile) ? readFileSync(csvFile, 'utf8') : '';
    const selLines = selCsv.split('\n').filter((l) => l !== '');
    ok('选区快照 CSV = 表头 + 2 数据行（未重查整表）', selLines.length === 3, `${selLines.length} 行`);
  }

  // ---------- 4. 树右键导出（未经过工具栏的同链路） ----------
  await itemsRow.click({ button: 'right' });
  await page.waitForSelector('.ctx-menu', { timeout: 5_000 });
  ok('表节点右键菜单出现', true);
  const menuLabels = await page.locator('.ctx-item .ctx-label').allInnerTexts();
  ok('表级右键含 打开/设计/导出/导入/清空/删除', /打开表/.test(menuLabels.join()) && /设计表/.test(menuLabels.join()) &&
     /导出数据/.test(menuLabels.join()) && /导入数据/.test(menuLabels.join()) &&
     /清空表/.test(menuLabels.join()) && /删除表/.test(menuLabels.join()), menuLabels.join('/'));
  await page.locator('.ctx-item', { hasText: '导出数据…' }).click();
  await page.waitForSelector('[data-testid="export-modal"]', { timeout: 10_000 });
  await page.locator('[data-testid="export-start"]').click();
  await submitFixturePassword(page, CONN_NAME, FIXTURE.password);
  await page.waitForSelector('[data-testid="export-done"]', { timeout: 30_000 });
  await page.locator('.export-modal footer button', { hasText: '关闭' }).click();
  ok('树右键导出全链路走通', true);
  await page.waitForTimeout(300);

  // ---------- 5. 树右键导入（4 步向导） ----------
  await itemsRow.click({ button: 'right' });
  await page.waitForSelector('.ctx-menu', { timeout: 5_000 });
  await page.locator('.ctx-item', { hasText: '导入数据…' }).click();
  await page.waitForSelector('[data-testid="import-modal"]', { timeout: 10_000 });
  await page.locator('[data-testid="import-pick-file"]').click();
  await page.waitForSelector('[data-testid="import-mapping"]', { timeout: 15_000 });
  ok('导入 Step2 列映射出现（自动映射）', true);
  // 自动映射应把 name/amount/note/created_at 都对上
  const mappingText = await page.locator('[data-testid="import-mapping"]').innerText();
  ok('列映射自动对齐', /name/.test(mappingText) && /amount/.test(mappingText), '');

  // 分隔符改变后，检查 UI、校验和实际预演 SQL 中都没有已消失的源列。
  {
    const encSel = page.locator('[data-testid="import-encoding"]');
    const delimSel = page.locator('[data-testid="import-delimiter"]');
    ok('Step2 编码控件存在且预选 UTF-8', (await encSel.count()) === 1 && (await encSel.inputValue()) === 'utf8', '');
    ok('Step2 分隔符控件存在且预选逗号', (await delimSel.inputValue()) === ',', '');
    const hint = await page.locator('[data-testid="import-encoding-hint"]').innerText().catch(() => '');
    ok('无 BOM 的 CSV 明示按样本探测到 UTF-8', hint.trim() === '样本探测：UTF-8', hint.replace(/\n/g, ' ').slice(0, 40));

    const columnRows = page.locator('[data-testid="import-mapping"] tbody tr');
    const before = await columnRows.count();
    const targetColumns = () => columnRows.locator('td:nth-child(2) select');
    await delimSel.selectOption(';');
    await columnRows.nth(1).waitFor({ state: 'detached' });
    const after = await columnRows.count();
    ok('🔴 改分隔符 → 真的重新解析（列数 4 → 1）', before === 4 && after === 1, `${before} → ${after}`);
    await targetColumns().first().selectOption('note');
    await page.getByTestId('import-next-3').click();
    await page.getByTestId('import-preview-sql').click();
    const sql = await page.getByTestId('import-sql-preview').locator('pre').innerText();
    ok('🔴 不可见列已清除，预演 SQL 只映射唯一可见列', /\(\x60note\x60\) VALUES/.test(sql));
    await page.getByTestId('import-modal').getByRole('button', { name: '上一步' }).click();

    await delimSel.selectOption(',');
    await columnRows.nth(3).waitFor();
    const mapped = await targetColumns().evaluateAll((controls) => controls.map((control) => control.value));
    ok('改回逗号 → 列数恢复且按新结构正确映射', mapped.join(',') === 'name,amount,note,created_at', mapped.join(','));
  }
  await page.locator('[data-testid="import-next-3"]').click();
  await page.getByTestId('import-preview-rows').click();
  await page.waitForTimeout(300);
  const previewText = await page.locator('[data-testid="import-preview"]').innerText().catch(() => '');
  ok('Step3 预览渲染', previewText.length > 0, '');
  await page.locator('[data-testid="import-next-4"]').click();
  await page.waitForTimeout(200);
  await page.locator('[data-testid="import-confirm"]').click();
  await submitFixturePassword(page, CONN_NAME, FIXTURE.password);
  await page.waitForSelector('[data-testid="import-done"]', { timeout: 60_000 });
  const doneText = await page.locator('[data-testid="import-done"]').innerText();
  ok('🔴 导入 3 行有效 + 1 行非法被拦', /已插入 3 行/.test(doneText) && /1 行校验未通过/.test(doneText),
    doneText.replace(/\n/g, ' ').slice(0, 80));

  /**
   * P1-10：失败明细导出 CSV。
   * `issuesToCsv` 早就实现并有单测，却一直没有调用方 —— 用户只能把「1 行校验未通过」
   * 手抄出去。这里验的是**落盘内容**：带 UTF-8 BOM（Excel 中文不乱码）+
   * 表头 + 那一行的物理行号（含表头偏移，本文件坏行是第 5 行）。
   * 落盘路径走 `DB_STUDIO_E2E_SAVE_DIR` 接缝，不弹原生保存框。
   */
  {
    await page.locator('[data-testid="import-issues-csv"]').click();
    await page.waitForTimeout(1200);
    const files = existsSync(saveDir) ? readdirSync(saveDir).filter((f) => f.includes('导入失败明细')) : [];
    ok('失败明细 CSV 已落盘', files.length === 1, files.join(',') || '(无)');
    if (files.length === 1) {
      const raw = readFileSync(join(saveDir, files[0]), 'utf8');
      ok('🔴 CSV 带 UTF-8 BOM（Excel 打开中文不乱码）', raw.charCodeAt(0) === 0xfeff, `首字符 U+${raw.charCodeAt(0).toString(16)}`);
      const lines = raw.replace(/^\ufeff/, '').trim().split('\n');
      ok('CSV 表头正确', lines[0] === 'file_row,column,reason', lines[0]);
      ok('坏行的物理行号与原因都在', lines.length === 2 && lines[1].startsWith('5,'), lines[1]?.slice(0, 60) ?? '(无)');
    }
  }
  // 文件修复后旧行号不能直接用于重试，应返回正式预检并保留上一批数据。
  writeFileSync(csvPath, readFileSync(csvPath, 'utf8').replace(',abc,', ',456,'));
  await page.getByTestId('import-retry').click();
  await submitFixturePassword(page, CONN_NAME, FIXTURE.password);
  const stale = page.getByTestId('import-error');
  await stale.waitFor();
  ok('🔴 编辑源文件后按旧版本重试被拒绝', /源文件已变化/.test(await stale.innerText()));
  await stale.getByRole('button', { name: '重新预检' }).click();
  await page.getByTestId('import-mapping').waitFor();
  await page.locator('.import-modal footer').getByRole('button', { name: '取消' }).click();

  // ---------- 6. 回读真库核对 ----------
  // ⚠️ MySqlDriver 的 rows 是【数组形态】（rowsAsArray，R10 列式口径），按列下标取值
  const verify = new MySqlDriver(FIXTURE, {});
  try {
    await verify.connect();
    await verify.query(`USE \`${DB_NAME}\``);
    const cnt = await verify.query(`SELECT COUNT(*) AS n FROM \`${TBL}\``);
    const n = Number(cnt.rows[0]?.[0] ?? 0);
    ok('🔴 回读真库：6 + 3 = 9 行', n === 9, `实际 ${n} 行`);
    const zh = await verify.query(`SELECT note, status FROM \`${TBL}\` WHERE name = '导入甲'`);
    ok('🔴 导入的中文数据无损', zh.rows[0]?.[0] === '中文备注甲', JSON.stringify(zh.rows[0]));
    ok('未映射列走表默认值（status=new）', zh.rows[0]?.[1] === 'new', JSON.stringify(zh.rows[0]));
  } finally {
    await verify.close().catch(() => {});
  }

  // 任务中心须保留关闭向导后的真实终态，包括部分成功的导入。
  await page.getByTestId('open-transfer-tasks').click();
  const center = page.getByRole('dialog', { name: '传输任务' });
  await center.waitFor();
  const transfers = await center.locator('.transfer-task-row').allInnerTexts();
  ok('传输任务保留完成的导出', transfers.filter(line => /导出.*已完成/.test(line)).length >= 4);
  ok('已写入有效行且存在无效行时显示部分成功', transfers.some(line => /导入.*部分成功/.test(line)));
  const partial = center.locator('.transfer-task-row', { hasText: '部分成功' });
  await partial.locator('summary').click();
  await partial.getByText(/第 5 行/).waitFor();
  ok('任务中心能展开失败位置与原因', /第 5 行.*合法数值/.test(await partial.innerText()));
  await partial.getByRole('button', { name: '导出脱敏错误报告' }).click();
  await partial.getByText('已导出脱敏报告').waitFor();
  const privateReport = readFileSync(join(saveDir, '传输错误报告.csv'), 'utf8');
  ok('任务中心报告有原始行号和分类原因，省略原始值、路径与任务名',
    /5,,数值格式不正确/.test(privateReport) && !privateReport.includes('abc') && !privateReport.includes(csvPath) && !privateReport.includes(DB_NAME));
  if (process.env.DB_STUDIO_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.DB_STUDIO_SCREENSHOT_DIR, 'tasks15.png') });
  }
  await center.getByRole('button', { name: '关闭' }).click();

  // 只读查询。每行带足够长的字段使 MySQL 刷出协议缓冲，限制 600 行并放慢返回速度。
  const source = quoteQualified([DB_NAME, TBL]);
  const sql = "SELECT a.id, REPEAT('x', 256) AS sample, SLEEP(0.002) AS elapsed FROM " +
    source + " a CROSS JOIN " + source + " b CROSS JOIN " + source + " c LIMIT 600";
  await page.getByTestId('btn-new-query').click();
  await page.locator('.cm-content:visible').click();
  await page.keyboard.press('Meta+a');
  await page.keyboard.insertText(sql);
  const runButton = page.getByTestId('sql-run-all');
  await runButton.click();
  const preview = page.getByTestId('query-progress');
  await preview.locator('.grid-row').first().waitFor({ timeout: 8000 });
  ok('真库首批先于执行结束出现', await runButton.isDisabled() && /128|512/.test(await preview.innerText()));
  if (process.env.DB_STUDIO_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.DB_STUDIO_SCREENSHOT_DIR, 'stream-real15.png') });
  }
  await preview.waitFor({ state: 'hidden' });
  await page.getByTestId('sql-result-tabs').waitFor();
  ok('预览被完整结果替换', /600/.test(await page.locator('.sql-result-message').innerText()));

  ok('无控制台错误', consoleErrors.length === 0, consoleErrors.slice(0, 2).join(' ; '));
} catch (e) {
  if (process.env.DB_STUDIO_SCREENSHOT_DIR) {
    await page.screenshot({ path: join(process.env.DB_STUDIO_SCREENSHOT_DIR, 'transfer-failed.png') }).catch(() => {});
  }
  // 失败现场 dump，别对着一句 timeout 猜
  const dump = await page
    .evaluate(() => ({
      modal: document.querySelector('.modal')?.textContent?.slice(0, 200) ?? null,
      banner: document.querySelector('.banner')?.textContent?.slice(0, 200) ?? null,
      tree: document.querySelector('.tree')?.textContent?.slice(0, 120) ?? null,
    }))
    .catch(() => null);
  console.error('❌ 异常：', String(e).slice(0, 200));
  console.error('   现场：', JSON.stringify(dump));
  aborted = e;
  process.exitCode = 1;
} finally {
  // 本脚本的隔离窗口含测试 SQL 草稿。原生关窗守卫由 e2e:app 专项覆盖。
  await electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.destroy();
  }).catch(() => {});
  await electronApp.close().catch(() => {});
  // 清理 fixture 库与临时目录（KEEP_FIXTURE=1 时保留现场供人工排查）
  if (process.env.KEEP_FIXTURE !== '1') {
    try {
      const cleanup = new MySqlDriver(FIXTURE, {});
      await cleanup.connect();
      await cleanup.query(`DROP DATABASE IF EXISTS \`${DB_NAME}\``);
      await cleanup.close();
    } catch {}
    rmSync(tmp, { recursive: true, force: true });
    rmSync(userData, { recursive: true, force: true });
  } else {
    console.log(`ℹ️ KEEP_FIXTURE=1：保留 ${DB_NAME} 与 ${tmp}`);
  }
}

const failed = results.filter((r) => !r.pass);
// 🔴 异常中断时 `failed` 必然为空（已到达的断言都过了），原来这里会照常打印
// 「通过 N/N」—— 看着像全绿，其实后半程一条都没跑。2026-12-05 实测踩过：
// 导出入口找不到 → 抛错 → 仍输出「通过 2/2」。异常必须单独判死，不许走计数口径。
if (aborted) {
  console.log(
    `\n❌ 异常中断：只执行到第 ${results.length} 项断言就抛错，后续断言一条未跑 —— 不能算通过（见上方「异常」与「现场」）`,
  );
  process.exit(1);
}
console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log('  - ' + f.name);
  process.exit(1);
}
