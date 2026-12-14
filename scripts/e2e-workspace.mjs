// 生产构建上的工作区交互，读取真实页面、选区和布局。只有数据库使用演示后端。
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const cache = join(homedir(), 'Library/Caches/ms-playwright');
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ??
  (existsSync(cache) && readdirSync(cache).filter(x => x.startsWith('chromium-')).sort().reverse()
    .map(x => join(cache, x, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'))
    .find(existsSync));
if (!executablePath) {
  console.log('⏭ 跳过工作区检查，缺少 Chromium');
  process.exit(0);
}
const server = await preview({
  configFile: 'apps/desktop/renderer/vite.config.ts',
  preview: { host: '127.0.0.1', port: 0 },
});
let browser;
try {
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  const by = id => page.getByTestId(id);
  const key = k => page.keyboard.press(k);
  const node = label => page.locator('.tree-row').filter({ has: page.locator('.tree-label').filter({ hasText: label }) }).first();
  const shot = async name => {
    if (process.env.DB_STUDIO_SCREENSHOT_DIR) {
      await page.screenshot({ animations: 'disabled', path: join(process.env.DB_STUDIO_SCREENSHOT_DIR, name + '.png') });
    }
  };
  await page.goto(server.resolvedUrls.local[0]);
  await node(/^order_db$/).locator('.tree-caret').click();
  await node(/^表$/).locator('.tree-caret').click();
  await node(/^order$/).dblclick();
  await page.locator('.grid-row').first().waitFor();
  const identityFits = () => by('toolbar-identity').evaluate(el => {
    const names = ['conn', 'env', 'db'].map(k => el.querySelector('[data-testid="identity-' + k + '"]'));
    return names.every(n => n.clientWidth >= 24 && n.getBoundingClientRect().right <= innerWidth);
  });
  const dirty = () => page.locator('.statusbar').getAttribute('data-dirty-count');
  const row = page.locator('.grid-row').first();
  await row.locator('.grid-cell').first().click({ button: 'right' });
  await by('ctx-duplicate-row').click();
  assert.ok(Number(await dirty()) > 0);
  await page.locator('.grid-viewport').first().focus();
  await key('Meta+z');
  assert.equal(await dirty(), '0', '撤销复制行后不得残留不可见脏格');
  console.log('通过 复制行与撤销');
  // 复制行 → 撤销 → 重排会换掉数据源，旧的行号不能再被重做。
  await page.locator('.grid-header-cell').filter({ hasText: 'amount' }).first().click();
  await page.locator('.grid-header-cell .sort-mark').first().waitFor();
  await page.locator('.grid-viewport').first().focus();
  await key('Meta+Shift+z');
  assert.equal(await dirty(), '0', '重载后不得向新结果重放旧改动');
  assert.ok(await by('data-back').isEnabled(), '完成排序才应记录历史');
  console.log('通过 数据源切换清除旧撤销记录');
  await key('Meta+w');
  await by('pane-order').waitFor({ state: 'detached' });
  await node(/^order$/).dblclick();
  await page.locator('.grid-row').first().waitFor();
  assert.ok(await identityFits(), '常驻身份条须为连接、环境和库保留可见宽度');
  await by('btn-new-query').click();
  await page.locator('.cm-content').first().waitFor();
  await by('btn-new-query').click();
  assert.equal(await page.locator('.ws-tab').count(), 3, '新建查询不得只激活旧查询');
  await key('Meta+w');
  await key('Meta+w');
  await page.locator('.grid-row').first().waitFor();
  console.log('通过 常驻身份和连续新建查询');
  await page.locator('.grid-row').nth(1).locator('.grid-cell').nth(7).dblclick();
  await page.locator('.grid-cell-editor').fill('工作区复核');
  await key('Enter');
  await page.locator('.grid-cell.dirty').waitFor();
  await by('pending-changes').click();
  const pending = by('pending-change-cell');
  assert.match(await pending.innerText(), /工作区复核/);
  await shot('changes13');
  await by('pending-changes-preview').click();
  await page.locator('.modal').filter({ hasText: 'UPDATE' }).waitFor();
  await page.getByRole('button', { name: '取消', exact: true }).first().click();
  await by('pending-changes').click();
  await pending.getByTestId('pending-change-revert').click();
  await by('pending-changes-empty').waitFor();
  await key('Escape');
  await page.locator('.grid-viewport').first().focus();
  await key('Meta+z');
  await page.locator('.grid-cell.dirty').waitFor();
  await row.locator('.grid-cell').nth(1).click();
  await key('F4');
  await page.locator('.grid-cell.dirty.focus').waitFor();
  await key('F12');
  await page.getByLabel('列名', { exact: true }).fill('id');
  await key('Enter');
  await page.locator('.grid-row[data-row="1"] .grid-cell.focus[data-col="0"]').waitFor();
  console.log('通过 修改中心预演、撤销、反撤销、F4 和 F12 联动');
  await by('maximize-workspace').click();
  assert.equal(await by('maximize-workspace').getAttribute('aria-pressed'), 'true');
  await by('maximize-workspace').click();
  await key('Meta+p');
  await page.getByPlaceholder(/最近打开/).waitFor();
  await key('Escape');
  for (const width of [900, 760, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.emulateMedia({ colorScheme: width === 760 ? 'dark' : 'light' });
    await page.waitForFunction(() => document.querySelector('.toolbar').scrollWidth <= document.querySelector('.toolbar').clientWidth + 1);
    assert.ok(await identityFits(), '身份条可用宽度 ' + width);
    await shot('workspace13-' + width);
  }
  console.log('通过 最大化、快速查找和宽窄工作区');
  assert.ok(await by('data-back').isDisabled(), '初次打开表没有历史');
  await page.locator('.grid-header-cell').filter({ hasText: 'amount' }).first().click();
  await by('dirty-guard-cancel').click();
  await by('dirty-reload-guard').waitFor({ state: 'hidden' });
  assert.ok(await by('data-back').isDisabled(), '取消排序不能把未加载的视图写入历史');
  // 先清除练习用草稿，避免后台脏数据守卫掩盖真正的浏览回退。
  await by('pending-changes').click();
  await pending.getByTestId('pending-change-revert').click();
  await by('pending-changes-close').click();
  const table = by('pane-order');
  const view = table.locator('.grid-viewport').first();
  const focus = table.locator('.grid-row[data-row="2"] .grid-cell[data-col="1"]');
  await focus.click();
  await view.evaluate(el => { el.scrollTop = 720; });
  await table.locator('.grid-row[data-row="23"]').waitFor();
  await node(/^order_item$/).dblclick();
  await by('pane-order_item').locator('.grid-row').first().waitFor();
  await by('data-back').click();
  await table.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="pane-order"] .grid-viewport').scrollTop === 720);
  await key('Meta+]');
  await by('pane-order_item').waitFor();
  await key('Meta+[');
  await table.waitFor();
  // 激活后网格在下一帧恢复滚动位置，等恢复完成再滚回定位格。
  await view.evaluate(el => new Promise(resolve => requestAnimationFrame(() =>
    requestAnimationFrame(() => { el.scrollTop = 0; resolve(); }))));
  await focus.waitFor();
  assert.ok(await focus.evaluate(el => el.classList.contains('focus')), '回退要保留焦点列和行');
  await by('btn-filter').click();
  const cond = page.locator('.filter-cond').first();
  await cond.locator('.fb-col').selectOption('remark');
  await cond.locator('input.fb-input').fill('恢复条件');
  await by('btn-filter-apply').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  await by('data-back').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  await by('btn-filter').click();
  await by('recent-filter').selectOption('0');
  assert.equal(await cond.locator('input.fb-input').inputValue(), '恢复条件');
  await shot('filters14');
  await by('btn-filter-cancel').click();
  assert.ok(!(await by('btn-filter').innerText()).includes('(1)'), '取消恢复不应改变已提交条件');
  await by('data-forward').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  console.log('通过 数据浏览跨表前进与回退，恢复滚动、焦点和历史筛选');
  await by('data-back').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  await table.getByRole('tab', { name: '结构', exact: true }).click();
  await by('structure-field-search').fill('order_no');
  await by('structure-field').first().waitFor();
  assert.equal(await by('structure-field').count(), 1);
  assert.equal(await by('structure-field').getAttribute('data-column'), 'order_no');
  await by('structure-field-search').fill('nonexistent_field_123');
  await by('structure-field-empty').waitFor();
  await table.getByRole('tab', { name: '数据', exact: true }).click();
  await table.locator('.grid-row[data-row="0"] .grid-cell[data-col="1"]').click({ button: 'right' });
  await by('ctx-find-referencing-rows').click();
  await by('referencing-rows-open').first().waitFor();
  await shot('references14');
  await by('referencing-rows-open').first().click();
  const child = by('pane-order_item');
  await child.waitFor();
  await page.waitForFunction(() => document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  await child.locator('.grid-row').first().waitFor();
  assert.equal(await child.locator('.grid-row').count(), 1, '按外键精确加载子表');
  assert.match(await child.locator('.grid-row').first().innerText(), /NO100000/);
  await by('data-back').click();
  await table.waitFor();
  console.log('通过 表结构字段搜索与空态、反向外键筛选和回退');
  await by('open-transfer-tasks').click();
  const tasks = page.getByRole('dialog', { name: '传输任务' });
  await tasks.waitFor();
  assert.match(await tasks.innerText(), /暂无传输任务/);
  await key('Escape');
  await tasks.waitFor({ state: 'hidden' });
  assert.match(await by('result-memory').innerText(), /结果缓存 [1-9][0-9]* \/ 256 MiB/);
  console.log('通过 传输任务空态与窗口缓存计量');
  await by('visit-menu').click();
  const visits = page.getByRole('dialog', { name: '浏览历史' });
  await visits.waitFor();
  assert.match(await visits.innerText(), /当前 · .+ \/ order_db\.order\b/);
  assert.match(await visits.innerText(), /order_db\.order_item/);
  await shot('visits16');
  await key('Escape');
  await visits.waitFor({ state: 'hidden' });
  console.log('通过 浏览历史展示当前目标与可返回的表，Esc 退出');

  await table.locator('.grid-row[data-row="1"] .grid-cell').nth(7).dblclick();
  await page.locator('.grid-cell-editor').fill('先保存后筛选');
  await key('Enter');
  await table.locator('.grid-cell.dirty').waitFor();
  await by('btn-filter').click();
  await cond.locator('.fb-col').selectOption('remark');
  await cond.locator('input.fb-input').fill('先保存后筛选');
  await by('btn-filter-apply').click();
  await by('dirty-guard-save').click();
  await by('preview-confirm').waitFor();
  assert.ok(!(await by('btn-filter').innerText()).includes('(1)'), '确认写入前不应用筛选');
  await by('preview-confirm').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  assert.equal(await dirty(), '0', '保存后应清除已提交草稿');
  console.log('通过 先保存、预览确认、再应用筛选');

  // 从已筛选的视图后退，先保存后仍需恢复历史游标，不能把回退当一次新访问。
  await table.locator('.grid-row[data-row="0"] .grid-cell').nth(7).dblclick();
  await page.locator('.grid-cell-editor').fill('回退前保存');
  await key('Enter');
  await table.locator('.grid-cell.dirty').waitFor();
  await by('data-back').click();
  await by('dirty-guard-save').click();
  await by('preview-confirm').click();
  await page.waitForFunction(() => !document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  await page.waitForFunction(() => !document.querySelector('[data-testid="data-forward"]').disabled);
  await by('data-forward').click();
  await page.waitForFunction(() => document.querySelector('[data-testid="btn-filter"]').textContent.includes('(1)'));
  console.log('通过 后退先保存后仍可前进到原筛选');
  const preview = page.locator('.ws-tab[data-preview="1"]');
  const treeKey = async (name, k) => {
    await node(name).click();
    await page.locator('.tree').first().focus();
    await key(k);
  };
  const countBeforePreview = await page.locator('.ws-tab').count();
  await treeKey(/^user$/, 'Space');
  await by('pane-user').locator('.grid-row').first().waitFor();
  assert.equal(await preview.count(), 1);
  await treeKey(/^wide_metrics$/, 'Space');
  await by('pane-wide_metrics').locator('.grid-row').first().waitFor();
  assert.equal(await page.locator('.ws-tab').count(), countBeforePreview + 1);
  assert.match(await preview.innerText(), /wide_metrics/);
  await shot('preview16');
  await treeKey(/^wide_metrics$/, 'Enter');
  await preview.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.ws-tab').count(), countBeforePreview + 1);
  await treeKey(/^user$/, 'Space');
  await by('pane-user').locator('.grid-row[data-row="1"] .grid-cell').nth(7).dblclick();
  await page.locator('.grid-cell-editor').fill('编辑即固定');
  await key('Enter');
  await by('pane-user').locator('.grid-cell.dirty').waitFor();
  await preview.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.ws-tab').count(), countBeforePreview + 2);
  console.log('通过 空格替换临时标签，Enter 和编辑均固定');

  await by('pane-user').getByTestId('btn-transpose').click();
  const transposed = by('pane-user').getByTestId('transposed-view');
  await transposed.waitFor();
  await by('btn-prefs').click();
  await by('prefs-panel').waitFor();
  await key('Escape');
  await by('prefs-panel').waitFor({ state: 'hidden' });
  assert.ok(await transposed.isVisible(), '顶层模态消费 Esc 后不应退出转置');
  await key('Escape');
  await transposed.waitFor({ state: 'hidden' });
  console.log('通过 转置上的偏好弹窗先处理 Esc，第二次才退出转置');
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
