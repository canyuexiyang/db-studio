# @dbstudio/renderer

渲染层（Vite + React）。三栏布局 + 数据网格 + 保存预演 + 命令面板。

```bash
npm run dev      # 开发服务器
npm run build    # 产物到 dist/
```

## 数据来源

`src/backend.ts` 按运行环境选择后端。Electron 通过 preload 和 IPC 访问主进程的 MySQL 会话，纯浏览器开发与交互测试使用 `src/demoData.ts` 的演示数据。数据库写入、事务与取消需要用隔离的真库测试回读。

## 三条硬约束（改网格时不要违反）

1. **只解可视区**：滚动时调 `decodeRange`，绝不 `decodeAll` / `materialize`
2. **行 DOM 池化**：绝对定位行 + `key=行号`，只渲染可视区 + 缓冲
3. **能否编辑必须问 `isEditable()`**：无主键/唯一键的表网格只读（B5 红线）。
   **组件不自己判有无主键** —— 判断逻辑在 core-mutation，只有一处

## 为什么没有引入 UI 框架

网格是性能热路径。手写绝对定位 + CSS 变量比组件树快得多，
也更容易守住"滚动路径不分配对象"这条线（S1 探针靠这个做到 120.5 FPS）。

## 首屏体积

在仓库根目录运行 `npm run check:bundle`。首屏未压缩体积上限 1.5 MB，CodeMirror 只允许出现在懒加载分块。最新实测、各分块预算和泄漏检查以 `scripts/check-bundle.mjs` 的输出为准。

## 依赖纪律

`core-*` 一律走源码 alias，不打包产物。**渲染层不要引 `core-driver-mysql`**
（会把 mysql2 拖进浏览器）—— 需要标识符转义请用零依赖的 `core-sql-ident`。
