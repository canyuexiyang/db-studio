#!/usr/bin/env node
/**
 * 拷贝 utilityProcess worker 文件到主进程产物目录。
 *
 * 为什么 worker 不走 vite 构建：
 *  - utilityProcess.fork() 在 Electron 44 下加载 CJS 最稳（ESM 路径坑多）
 *  - worker 引了 mysql2 / exceljs / @dbstudio/core-import —— 这些是 external
 *    依赖（主进程产物也是 external），worker 保持同形态才能共享 node_modules 解析
 *  - 拷贝时机：vite build main 之后跑；npm run build 已串联
 *
 * dist/main/main.cjs 旁挂 dist/main/workers/*.cjs —— transfer-manager.ts 的
 * workerPath() 按这个相对关系定位。
 */

import { copyFileSync, mkdirSync, readdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const srcDir = join(root, 'apps/desktop/src/main/workers');
const destDir = join(root, 'apps/desktop/dist/main/workers');

if (!existsSync(srcDir)) {
  console.error('[copy-workers] 源目录不存在：', srcDir);
  process.exit(1);
}

mkdirSync(destDir, { recursive: true });

const workers = [];
for (const f of readdirSync(srcDir)) {
  if (!f.endsWith('.cjs')) continue;
  copyFileSync(join(srcDir, f), join(destDir, f));
  workers.push(f);
  console.log(`[copy-workers] ${f} → dist/main/workers/`);
}

if (workers.length === 0) {
  console.error('[copy-workers] 没有 .cjs 文件可拷贝（src/main/workers/ 为空？）');
  process.exit(1);
}
console.log(`[copy-workers] 完成：${workers.length} 个 worker`);

// 转译后的 sql-ident-core.cjs 会从同目录加载共享的 MySQL 标识符规则。
copyFileSync(join(root, 'packages/core-sql-ident/src/mysql.cjs'), join(destDir, 'mysql.cjs'));
workers.push('mysql.cjs');

// Worker 原样发布为 CJS，直接复用纯 TypeScript 实现。
for (const name of ['sql-ident', 'ssh-tunnel', 'export', 'ipc-codec']) {
  const source = join(root, 'packages', `core-${name}`, 'src/index.ts');
  const { outputText } = ts.transpileModule(readFileSync(source, 'utf8'), {
    fileName: source,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  workers.push(`${name}-core.cjs`);
  writeFileSync(join(destDir, `${name}-core.cjs`), outputText);
}

const manifestDir = join(destDir, '..', '.vite');
mkdirSync(manifestDir, { recursive: true });
writeFileSync(join(manifestDir, 'workers.json'), JSON.stringify(workers));
