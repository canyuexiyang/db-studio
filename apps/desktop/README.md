# @dbstudio/desktop

桌面端由 Electron 主进程、沙箱预加载脚本和 React 渲染层组成。功能入口见[项目说明](../../README.md)，各版验收见[发布记录](../../docs/RELEASES.md)。

> 依据：`docs/engineering/TECH-REVIEW-v1.0.md` §2.1 / §3.2 + Spike **S1 / S4** 实测结论

## 安全基线

```ts
webPreferences: {
  nodeIntegration: false,   // 渲染进程拿不到 Node
  contextIsolation: true,
  sandbox: true,
  preload: 'preload.cjs',   // ⚠️ 必须是 .cjs
}
```

⚠️ **sandbox 开启时 preload 必须是 CommonJS**，ESM preload 会失败。这是 `preload.cjs` 后缀的由来，不要改成 `.mjs`。

## IPC 契约

[类型与通道定义](src/shared/ipc-channels.ts)和 [CommonJS 通道表](src/shared/ipc-channels.cjs)由测试核对一致性。预加载脚本仅暴露已声明的调用和订阅入口。

| 路径 | 责任与边界 |
|---|---|
| [查询会话](src/main/session-registry.ts) | 主进程检查当前只读权限和目标库。只读 SELECT 按行收集，用户取消、预算截断和断线分别处理 |
| [IPC 处理](src/main/ipc-handlers.ts) | 预览只发送给发起窗口。查询面板按语句标识筛选，完成后退订 |
| [传输管理](src/main/transfer-manager.ts) | 快照写入校验所属窗口与批次偏移。worker 应答后再发送下一批。CSV 与 TSV 按块解析 |
| [窗口结果缓存](renderer/src/workspace/resultMemory.ts) | 以列式载荷的对象身份去重，按最近使用时间回收后台数据。预算和保留规则见[数据流](../../README.md#数据流) |

## 窗口配置

[创建窗口](src/main/window.ts)时使用原生标题栏按钮和系统圆角，内容区保持不透明。窗口参数的探针对照见[缺陷清理记录](../../docs/product/REQ-v1.3-缺陷清理.md)。

```ts
{
  titleBarStyle: 'hidden',
  trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION },
  transparent: true,
  backgroundColor: '#00000000',
}
```

不要设置 `frame: false`、`roundedCorners: false` 或开启 `vibrancy`。前两项会让透明窗口丢失原生按钮，后者与透明玻璃冲突。

## 玻璃降级路径（强制要求）

`applyGlass()` **永不抛异常** —— 这是硬要求，否则应用起不来。四条降级路径都有测试覆盖：

| 情况 | mode | reason |
|---|---|---|
| 非 macOS | `none` | 平台不支持 |
| Darwin < 26 | `css` | 系统版本不足 |
| 用户手动关闭 | `css` | 设置项 |
| 原生模块加载失败 | `css` | 异常信息（截断到 120 字符） |

⚠️ **`electron-window-glass` 是 ESM-only**：`exports` 只声明 `import`。用 `require` 会抛 `ERR_PACKAGE_PATH_NOT_EXPORTED`（S1 与 S4 各自独立复现）。必须 `await import()`。

## 交通灯

左上角为系统按钮预留 78 px。仅调用 `setWindowButtonVisibility(true)` 无法创建已经缺失的原生按钮。改动窗口参数后运行 `npm run verify:traffic-lights` 检查实际像素。

## 🔴 Darwin 版本判断（S4 实测更正）

文档原称「Darwin 内核版本是 26，按 27 比较会判错」。**实测反驳**：

```
os.release() → 27.0.0      uname -r → 27.0.0
sw_vers → ProductVersion 27.0, BuildVersion 26A428
```

本机 Darwin 是 **27**，不是 26。原文把 **build 号 `26A428` 误当成了内核版本号**。

阈值 `>= 26` 仍然安全（27 ≥ 26），玻璃正常启用，本次未造成功能问题。但判据必须写对：**用 `os.release()` 取内核主版本，不依赖 build 号，也不假设 Darwin 主版本 = macOS 市场版本减一**。

## FPS 保护降级

`onLowFps(fps)`：原生模式下测得 FPS < 50 时自动降级为 CSS 并说明原因。本机 S1 未触发（120.5 FPS），作为**跨机型保险**保留。

## 测试

```bash
npm test              # 包含窗口、IPC、会话、传输和渲染层逻辑
npm run verify        # 源码验收，包含真库与 Electron 测试
```

`window.test.ts` 用 `vi.mock` 拦掉 `electron`（无 GUI 环境无法构造 BrowserWindow），只测纯逻辑：Darwin 版本解析、玻璃支持判定、**四条降级路径不抛异常**、FPS 保护。
