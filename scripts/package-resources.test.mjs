import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { auditMongoPackages, auditPgPackages, auditRedisPackages, auditResources, packageFiles } from './package-resources.mjs';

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

test('PostgreSQL 根包与传递依赖都必须出现在应用资源中', () => {
  const lock = {
    'node_modules/pg': { dependencies: { 'pg-types': '^2' } },
    'node_modules/pg-cursor': {},
    'node_modules/pg/node_modules/pg-types': { dependencies: { 'pg-int8': '^1' } },
    'node_modules/pg-int8': {},
  };
  const files = Object.keys(lock).map(path => '/' + path + '/package.json');
  auditPgPackages(lock, files);
  assert.throws(() => auditPgPackages(lock, files.filter(file => !file.includes('pg-int8'))), /缺失.*pg-int8/);
  assert.throws(() => auditPgPackages(lock, files.map(file => file.replace('pg/node_modules/pg-types', 'pg-types'))), /缺失.*pg-types/);
});

test('Redis 的作用域包和传递依赖都必须出现在应用资源中', () => {
  const lock = {
    'node_modules/@redis/client': { dependencies: { 'cluster-key-slot': '1.1.2' } },
    'node_modules/cluster-key-slot': {},
  };
  const files = Object.keys(lock).map(path => '/' + path + '/package.json');
  auditRedisPackages(lock, files);
  assert.throws(() => auditRedisPackages(lock, files.slice(0, 1)), /缺失.*cluster-key-slot/);
  assert.throws(() => auditRedisPackages(lock, files.slice(1)), /缺失.*@redis\/client/);
});

test('MongoDB 的 BSON 和连接 URI 解析传递依赖都必须出现在应用资源中', () => {
  const lock = {
    'node_modules/mongodb': { dependencies: { bson: '^7', 'mongodb-connection-string-url': '^7' } },
    'node_modules/bson': {},
    'node_modules/mongodb-connection-string-url': { dependencies: { 'whatwg-url': '^14' } },
    'node_modules/whatwg-url': {},
  };
  const files = Object.keys(lock).map(path => '/' + path + '/package.json');
  auditMongoPackages(lock, files);
  assert.throws(() => auditMongoPackages(lock, files.filter(file => !file.includes('whatwg-url'))), /缺失.*whatwg-url/);
  assert.throws(() => auditMongoPackages(lock, files.filter(file => !file.includes('/bson/'))), /缺失.*bson/);
});
