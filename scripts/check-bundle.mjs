/**
 * 首屏体积门禁（E2 的落地断言）
 *
 * 为什么单独一个脚本而不是靠 `chunkSizeWarningLimit`：
 *   Vite 那个阈值只能警告「单个 chunk 太大」，管不了「CodeMirror 有没有泄漏进首屏」。
 *   而后者才是真正的风险 —— lazy chunk 就算 800KB 也不影响冷启动，
 *   但 CodeMirror 只要漏一个字节进首屏，S2 的 1.5MB 硬约束就开始倒计时。
 *
 * 判据不是体积数字，是**内容**：首屏产物里出现 CodeMirror 的特征串就失败。
 * 这样即使将来换了依赖、改了打包方式，这条断言依然成立。
 *
 * 用法：npm run check:bundle
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const DIST = join(ROOT, 'apps/desktop/renderer/dist');

/** S2 硬约束：首屏 ≤1.5MB 未压缩 */
const MAX_FIRST_SCREEN_BYTES = 1_500_000;

/**
 * 首屏产物里**不许出现**的特征串。
 * 每一条都对应一次真实的泄漏场景，不是凑数。
 */
const FORBIDDEN_IN_FIRST_SCREEN = [
  { pattern: 'cm-editor', why: 'CodeMirror 编辑器本体泄漏进首屏（E2：必须 0 字节）' },
  { pattern: 'cm-content', why: 'CodeMirror 视图层泄漏进首屏' },
  { pattern: 'GROUP_CONCAT', why: 'SQL 函数补全表泄漏进首屏（应随 lazy chunk 加载）' },
  { pattern: 'autocompletion', why: '补全扩展泄漏进首屏' },
];

/**
 * 每次从当前源码构建。dist 会保留上一轮产物，目录存在不能证明测到的是当前代码。
 * `verify` 的后续 Electron 构建晚于这道门禁，因此这里独立刷新渲染层产物。
 */
const build = spawnSync('npm', ['run', 'build:renderer'], { cwd: ROOT, stdio: 'inherit' });
if (build.status !== 0) {
  console.error('❌ 渲染层构建失败');
  process.exit(1);
}

/** 只走当前构建的 manifest，从入口递归统计静态依赖与动态依赖。 */
const manifest = JSON.parse(readFileSync(join(DIST, '.vite/manifest.json'), 'utf8'));
const entries = Object.keys(manifest).filter((key) => manifest[key].isEntry);
function collect(keys, includeDynamic) {
  const visited = new Set();
  const pending = [...keys];
  while (pending.length) {
    const key = pending.pop();
    if (visited.has(key)) continue;
    const chunk = manifest[key];
    if (!chunk) throw new Error(`构建清单缺少 ${key}`);
    visited.add(key);
    pending.push(...(chunk.imports ?? []));
    if (includeDynamic) pending.push(...(chunk.dynamicImports ?? []));
  }
  return [...new Set([...visited].map((key) => manifest[key].file).filter((file) => file.endsWith('.js')))];
}

const firstScreen = collect(entries, false);
const lazy = collect(entries, true).filter((file) => !firstScreen.includes(file));
if (firstScreen.length === 0) throw new Error('构建清单里找不到首屏 JS 入口');

const results = [];
function ok(name, pass, detail = '') {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
}

// 1. 首屏体积
let total = 0;
for (const f of firstScreen) total += readFileSync(join(DIST, f)).length;
ok(
  '首屏 bundle ≤ 1.5MB（S2 硬约束）',
  total <= MAX_FIRST_SCREEN_BYTES,
  `${(total / 1024).toFixed(1)} KB / ${(MAX_FIRST_SCREEN_BYTES / 1024).toFixed(0)} KB`,
);

// 2. CodeMirror 零泄漏（E2 核心断言）
const firstScreenText = firstScreen.map((f) => readFileSync(join(DIST, f), 'utf8')).join('\n');
for (const { pattern, why } of FORBIDDEN_IN_FIRST_SCREEN) {
  ok(`首屏不含 "${pattern}"`, !firstScreenText.includes(pattern), why);
}

// 3. lazy chunk 确实存在且体积在预算内（E2：≤150KB gzip）
//    ⚠️ 预算按【chunk 的身份】分三组管理（2026-09-27 口径修正）：
//     - 编辑器组（含 cm-editor 特征）：CodeMirror 本体/方言/补全 —— E2 红线的
//       原意就是"编辑器 lazy chunk ≤150KB"。早期 lazy 集合恰好只有编辑器相关
//       chunk，"全体 lazy 求和"与"编辑器"等价是巧合；每加一个 lazy 功能弹窗
//       （导出/导入/设计器/脚本…）都会挤爆这条线，但它们与编辑器加载体验无关。
//     - sql-guard 组（JSON_TABLE 特征）：node-sql-parser，体积由上游库决定。
//     - 功能组（其余 lazy chunk）：手写的低频功能弹窗，各自独立按需加载，
//       合并给一个小预算，防止有人把大依赖顺手塞进某个弹窗。
const { gzipSync } = await import('node:zlib');

const EDITOR_MARKER = 'cm-editor';
const GUARD_MARKER = 'JSON_TABLE';
const MAX_EDITOR_GZIP = 150 * 1024;
/**
 * 0.7.2：60 → 64KB。
 * 增量来自本迭代给弹窗补的**真功能**（都是手写代码，没有塞依赖）：
 * P1-12 设计器结构化失败报告块、P1-10 导入编码/分隔符选项、
 * P2-18d 行高三档切换的弹窗侧文案。涨预算必须留理由 —— 这条线的本意是
 * 防"顺手 import 个大库"，不是冻结功能。
 *
 * 0.11.0：64 → 68KB。
 * 增量来自 UX-01 快捷键一览面板（`ui/ShortcutPanel.tsx`，约 1.5KB gzip）：
 * 纯手写 React + 从 `ACTIONS` 派生，**零新依赖**（内容全部来自既有 action-catalog，
 * 没有引入图标库/表格库/虚拟列表）。面板本身必须 lazy（它是「查一下就关」的低频
 * 入口，不该占首屏），所以它落在「功能组」而不是首屏。
 * 实测 64.0 KB / 64 KB —— 超出 0.02 KB，不是塞了依赖，是预算刚好卡在边界上。
 */
const MAX_FEATURE_GZIP = 68 * 1024;
const MAX_GUARD_GZIP = 600 * 1024;

let editorGzipTotal = 0;
let featureGzipTotal = 0;
let guardGzipTotal = 0;
for (const f of lazy) {
  const raw = readFileSync(join(DIST, f));
  const gz = gzipSync(raw).length;
  if (raw.includes(GUARD_MARKER)) {
    guardGzipTotal += gz;
  } else if (raw.includes(EDITOR_MARKER)) {
    editorGzipTotal += gz;
  } else {
    featureGzipTotal += gz;
  }
}
ok(
  'lazy chunk 分成独立文件（动态 import 生效）',
  lazy.length > 0,
  `${lazy.length} 个：${lazy.join(', ')}`,
);
ok(
  '编辑器 lazy chunk ≤ 150KB gzip（E2 红线本意：CodeMirror/方言/补全）',
  editorGzipTotal <= MAX_EDITOR_GZIP,
  `${(editorGzipTotal / 1024).toFixed(1)} KB / ${(MAX_EDITOR_GZIP / 1024).toFixed(0)} KB gzip`,
);
ok(
  `功能弹窗 lazy chunk 合计 ≤ ${MAX_FEATURE_GZIP / 1024}KB gzip（导出/导入/脚本/设计器等，手写代码）`,
  featureGzipTotal <= MAX_FEATURE_GZIP,
  `${(featureGzipTotal / 1024).toFixed(1)} KB / ${(MAX_FEATURE_GZIP / 1024).toFixed(0)} KB gzip`,
);
ok(
  'sql-guard chunk ≤ 600KB gzip（危险分级的 node-sql-parser，非热路径）',
  guardGzipTotal <= MAX_GUARD_GZIP,
  `${(guardGzipTotal / 1024).toFixed(1)} KB gzip`,
);

const failed = results.filter((r) => !r.pass);
console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
if (failed.length) {
  console.log('失败项：');
  for (const f of failed) console.log('  - ' + f.name + '  ' + f.detail);
}
process.exit(failed.length ? 1 : 0);
