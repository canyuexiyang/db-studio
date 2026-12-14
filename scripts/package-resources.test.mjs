import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { auditResources, packageFiles } from './package-resources.mjs';

test('当前清单覆盖主程序、编辑器、预加载、主题与 worker，缺资源和过期构建必须失败', () => {
  const files = packageFiles();
  for (const name of ['main/main.cjs', 'preload/preload.cjs', 'theme-boot.js', 'workers/import-worker.cjs', 'workers/export-worker.cjs']) {
    assert.ok(files.some(file => file.endsWith('/' + name)), name);
  }
  assert.ok(files.some(file => file.includes('sqlWorkspaceRuntime-')));
  assert.ok(files.every(file => !file.endsWith('.map')));
  auditResources(files, files.map(file => '/' + file));
  assert.throws(() => auditResources(files, files.filter(file => !file.endsWith('theme-boot.js'))), /缺失.*theme-boot/);
  assert.throws(() => auditResources(files, [...files, 'apps/desktop/renderer/dist/assets/stale.js']), /多余.*stale/);
});
