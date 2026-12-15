import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listPackage } from '@electron/asar';
import yaml from 'js-yaml';

const root = resolve(import.meta.dirname, '..');
const main = 'apps/desktop/dist/main';
const renderer = 'apps/desktop/renderer/dist';

// Vite 不清空已有构建目录。只选当前构建声明的资源，兼顾动态加载的编辑器和进程依赖。
export function packageFiles() {
  const files = new Set(['package.json', main + '/package.json', 'apps/desktop/dist/preload/preload.cjs', renderer + '/index.html']);
  for (const base of [main, renderer]) {
    const graph = JSON.parse(readFileSync(join(root, base, '.vite/manifest.json'), 'utf8'));
    if (!Object.values(graph).some(item => item.isEntry)) throw new Error('缺少入口清单 ' + base);
    for (const item of Object.values(graph)) {
      for (const asset of [item.file, ...item.css ?? [], ...item.assets ?? []]) {
        files.add(base + '/' + asset);
      }
    }
  }
  for (const asset of readdirSync(join(root, 'apps/desktop/renderer/public'), { recursive: true })) {
    if (statSync(join(root, 'apps/desktop/renderer/public', asset)).isFile()) files.add(renderer + '/' + asset);
  }
  const workers = JSON.parse(readFileSync(join(root, main, '.vite/workers.json'), 'utf8'));
  for (const worker of workers) files.add(main + '/workers/' + worker);
  for (const file of files) {
    if (relative(root, resolve(root, file)) !== file || file.endsWith('.map') || !existsSync(join(root, file))) {
      throw new Error('资源路径无效或文件缺失 ' + file);
    }
  }
  return [...files].sort();
}

export function auditResources(expected, packaged) {
  const paths = new Set(packaged.map(path => path.replace(/^\//, '')));
  const wanted = new Set(expected);
  const missing = expected.filter(file => !paths.has(file));
  const unexpected = [...paths].filter(file =>
    (file.startsWith(main + '/') || file.startsWith(renderer + '/') || file.startsWith('apps/desktop/dist/preload/')) &&
    !wanted.has(file) && ![...wanted].some(asset => asset.startsWith(file + '/')));
  if (missing.length || unexpected.length) {
    throw new Error('应用资源与构建清单不符，缺失 ' + missing.join('、') + '，多余 ' + unexpected.join('、'));
  }
}

export function auditPgPackages(lockPackages, packaged) {
  auditRuntimePackages('PostgreSQL', ['node_modules/pg', 'node_modules/pg-cursor'], lockPackages, packaged);
}

export function auditRedisPackages(lockPackages, packaged) {
  auditRuntimePackages('Redis', ['node_modules/@redis/client'], lockPackages, packaged);
}

export function auditMongoPackages(lockPackages, packaged) {
  auditRuntimePackages('MongoDB', ['node_modules/mongodb'], lockPackages, packaged);
}

function auditRuntimePackages(engine, paths, lockPackages, packaged) {
  const archive = new Set(packaged.map(path => path.replace(/^\//, '')));
  const checked = new Set();
  for (const packagePath of paths) {
    if (checked.has(packagePath)) continue;
    checked.add(packagePath);
    if (!lockPackages[packagePath] || !archive.has(packagePath + '/package.json')) {
      throw new Error(engine + ' 运行时依赖缺失 ' + packagePath);
    }
    for (const dependency of Object.keys(lockPackages[packagePath].dependencies ?? {})) {
      // npm 的锁文件记录实际嵌套结构，保留 Node 从当前包逐层向上查找的次序。
      const candidates = packagePath.split('/node_modules/').map((_, index, ancestors) =>
        ancestors.slice(0, ancestors.length - index).join('/node_modules/') + '/node_modules/' + dependency);
      candidates.push('node_modules/' + dependency);
      paths.push(candidates.find(path => lockPackages[path]) ?? candidates.at(-1));
    }
  }
}

export function reportResources(files) {
  const candidates = ['apps/desktop/dist', renderer].flatMap(dir =>
    readdirSync(join(root, dir), { recursive: true }).map(asset => dir + '/' + asset)
      .filter(asset => !asset.endsWith('.map') && !asset.includes('/.vite/') && statSync(join(root, asset)).isFile()));
  const unused = candidates.filter(file => !files.includes(file));
  const bytes = items => items.reduce((sum, file) => sum + statSync(join(root, file)).size, 0);
  console.log('当前应用文件', files.length, '项，', bytes(files), '字节。排除旧构建残留', unused.length, '项，', bytes(unused), '字节。');
}

// 两个打包入口共用根配置及同一套产物核对。排除残留无需删除本地任何构建文件。
export default function createConfig() {
  const base = yaml.load(readFileSync(join(root, 'electron-builder.yml'), 'utf8'));
  const files = packageFiles();
  reportResources(files);
  return {
    ...base,
    // builder 会原地把字符串改成配置对象，核对时仍需要原始文件名。
    files: [...files],
    afterPack(context) {
      const app = context.packager.appInfo.productFilename + '.app';
      const asar = join(context.appOutDir, app, 'Contents/Resources/app.asar');
      const packaged = listPackage(asar);
      auditResources(files, packaged);
      const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
      auditPgPackages(lock.packages, packaged);
      auditRedisPackages(lock.packages, packaged);
      auditMongoPackages(lock.packages, packaged);
      console.log('已逐项核对 app.asar 中的应用文件');
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) reportResources(packageFiles());
