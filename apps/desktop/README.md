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
| [认证目标](src/shared/connection-target.ts)与[连接存储](src/main/connection-store.ts) | 区分数据库和 SSH 认证目标。目标变化时对应凭据不复用。更换连接前检查窗口、会话与传输占用 |
| [查询会话](src/main/session-registry.ts) | 主进程检查当前只读权限和目标库。只读 SELECT 按行收集，用户取消、预算截断和断线分别处理 |
| [IPC 处理](src/main/ipc-handlers.ts) | 预览只发送给发起窗口。查询面板按语句标识筛选，完成后退订。文件选择框也归属发起窗口 |
| [传输管理](src/main/transfer-manager.ts) | 快照写入校验所属窗口与批次偏移。worker 应答后再发送下一批。凭据按需询问，任务启动阶段也参与关闭保护 |
| [窗口结果缓存](renderer/src/workspace/resultMemory.ts) | 以列式载荷的对象身份去重，按最近使用时间回收后台数据。预算和保留规则见[数据流](../../README.md#数据流) |

### 连接编辑与诊断

[连接表单](renderer/src/connection/ConnectionEditor.tsx)按引擎和认证方式展示字段并提示缺项。PostgreSQL、Redis 和 MongoDB 的「常规」页与「SSL/TLS」页共用一份传输加密设置。修改连接设置后，表单清除已有测试结果，忽略晚到的旧请求回执。

[分组选择器](renderer/src/connection/ConnectionGroupField.tsx)列出已有连接所在的分组、空分组及其父路径。新路径通过[分组校验](renderer/src/workspace/connectionGroups.ts)后随连接保存，[工作区](renderer/src/App.tsx)逐级展开该连接所在的分组。

连接树右键测试优先复用已保存的凭据，按需补录对应字段。临时测试会话结束即关闭。[凭据补录](renderer/src/credentialRetry.ts)只在建连或启动任务前处理相应错误，禁止重放已执行的操作。

[测试连接](src/main/ipc-handlers.ts)和[正式建连](src/main/session-registry.ts)共用[连接诊断](src/main/connection-diagnostics.ts)。MySQL 业务和管理连接默认各有 20 秒。建连期间的开表请求[等待同一次握手](renderer/src/workspace/connectionAttempts.ts)，网络错误不重置已存密码。

### 结构、批次和文件

MySQL 的 `schemaGet` 成功时返回 `{ databases, capturedAt }`。树结构与采集时间按连接保存，同一结构再次回源可只更新采集时间。结构过期或结果列与定义不符时，先刷新核实再提交修改。

多语句执行读取每句返回的 `currentDatabase`，后续语句与失败续跑沿用实际会话库。[批次执行](renderer/src/editor/queryBatch.ts)保留原始 SQL 和先前结果。后台结果被释放后，切回标签不会自动重新执行。

[导入源校验](src/main/workers/import-source.cjs)用于限定预检和后续写入对应的文件版本。脚本扫描完成后，[传输管理](src/main/transfer-manager.ts)在确认时核对发起窗口、任务阶段和当前可写权限。[脚本进程](src/main/workers/sql-script-worker.cjs)区分已执行、已提交、已回滚及结果未知。

### PostgreSQL IPC

沿用 `connConnect`、`connDisconnect` 和取消查询通道。`pgCatalog` 返回数据库清单和当前数据库的 schema 目录，`pgSwitchDatabase` 重建当前连接的业务与管理会话。同一连接在认证目标不变时复用凭据，切换 schema 沿用现有会话。开表、定义、外键使用 `pgOpenTable`、`pgObjectInfo`、`pgForeignKeys`，对象身份包含独立的库、schema 和对象名。开表传结构化筛选和排序，冲突回读按实时完整定位键绑定等值条件，最多读取两行。 [PostgreSQL IPC](src/main/pg-ipc.ts) · [查询与目录构造](src/main/pg-workspace.ts)

`pgRunQuery` 执行单条经校验的只读语句，预览只回发起窗口。`pgPrepareMutation` 接收网格草稿或编辑器批次，主进程校验整个批次并生成 SQL、绑定参数及定位信息。写入由所属窗口用一次性 ID 调用 `pgConfirmMutation`，放弃时可调用 `pgDiscardMutation`。确认前按目标复核结构，逐条发送前检查在线权限和取消状态。网格写入采用单事务，编辑器按语句保留结果。 [主进程预演与执行](src/main/pg-mutation-plan.ts)

PG 的 `exportStart` 只接受已完成结果的 CSV 快照。结果返回的 `snapshotQueryId` 绑定发起窗口、连接目标与已加载范围，源表页还绑定实际 schema 与表。主进程核对列下标和行数，`exportSnapshotWrite` 按批次偏移写入，收到 worker 应答再提交下一批。快照路径只使用已加载结果。 [快照校验](src/main/pg-snapshot.ts) · [传输管理](src/main/transfer-manager.ts)

### Redis IPC

正式建连时驱动只读一次固定的 `CONFIG GET databases`，测试连接和复用现有会话时不重复探测。[目录与访问记录](renderer/src/redis/redisVisits.ts)优先使用本次有效总数，再用手填总数，均不可用时只列默认库和已访问的库。目录上限为 1024，保留手输编号入口。

`redisScan`、`redisRead` 和 `redisRunCommand` 在同一会话排他区内按请求 DB 执行，键和值保留原始字节。主进程签发的游标绑定窗口、连接、DB 和查询目标，单次使用。`redisCancel` 仅接受发起窗口当前操作的句柄，在途读取通过释放该连接停止。 [通道授权](src/main/redis-ipc.ts) · [窗口与请求归属](src/main/redis-workspace.ts)

`redisPrepareMutation` 根据单键编辑意图生成命令和参数，预演显示绑定的连接名。字符串草稿携带编辑时的原始字节，驱动用一次有界的 `GETRANGE` 核对完整原值。`redisConfirmMutation` 复核一次性计划、在线权限和环境确认，驱动在 `WATCH` 后核对旧值及 TTL，由 `EXEC` 返回实际结果。`redisDiscardMutation` 主动作废预演。断开或确认结果未知时，界面可保留草稿供回读。 [会话注册表](src/main/session-registry.ts) · [最小修改事务](../../packages/core-driver-redis/src/mutation.ts)

### MongoDB IPC

`mongoListDatabases`、`mongoListCollections`、`mongoListIndexes` 返回按权限可见的目录。`mongoQuery` 接受受限 MQL，`mongoNextPage` 继续读取服务端游标，`mongoReadDocument` 读取本工作区文档详情。游标和文档句柄由主进程签发，绑定窗口、标签、连接、目标和物理会话。`mongoCancel` 检查发起窗口和当前操作 ID，`mongoCloseCursor` 与 `mongoReleaseWorkspace` 关闭相应资源。 [通道授权](src/main/mongo-ipc.ts) · [窗口与请求归属](src/main/mongo-workspace.ts)

`mongoPrepareMutation` 接收单文档的已编辑叶子路径与带类型的新值，由主进程生成一次性预演。`mongoConfirmMutation` 按目标和计划 ID 提交，复核生产环境确认、在线可写权限及计划有效期。驱动复核节点和集合，执行一次禁止 upsert 的 `updateOne`，区分冲突、应用成功与结果未知。`mongoDiscardMutation` 作废预演。来源引用失效后，回读路径重新核对 BSON `_id` 与集合 UUID。 [会话注册表](src/main/session-registry.ts) · [驱动执行](../../packages/core-driver-mongodb/src/index.ts) · [首版边界与验收](../../docs/product/PLAN-0.19.0-迭代清单.md)

写入被唯一索引拒绝时保留草稿。用户回读并核对源文档后，可修正草稿并生成新预演。旧预演仍为一次性。 [MongoDB 使用流程](../../README.md#mongodb-上手)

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

[`onLowFps(fps)`](src/main/window.ts) 在原生模式下收到低于 50 FPS 的值时更新玻璃状态，返回是否需要重绘。当前未接入网格滚动采样。单测仅验证函数行为。

## 测试

```bash
npm test              # 包含窗口、IPC、会话、传输和渲染层逻辑
npm run verify        # 源码验收，包含真库与 Electron 测试
npm run build         # 单独测脚本前生成最新 worker
npm run e2e:script:data # 生产 worker 与独立 MySQL 连接回读
npm run e2e:mongodb     # MongoDB 双拓扑 TLS 真库与 Electron 回读
```

`window.test.ts` 用 `vi.mock` 拦掉 `electron`（无 GUI 环境无法构造 BrowserWindow），只测纯逻辑：Darwin 版本解析、玻璃支持判定、**四条降级路径不抛异常**、FPS 保护。
