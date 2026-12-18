# 模块总览

> 下文的批次、测试数量和性能数据记录 2026 年 9 月的开发基线。现行模块见[项目说明](../README.md)，各版验收见[发布记录](../docs/RELEASES.md)。

## 验证入口

```bash
npm run verify     # 类型、动作目录、单测、体积和端到端验证
npm test           # 工作区单元测试
npm run typecheck  # 全项目 TS 严格模式，0 error
npm run e2e        # 真库端到端（需 fixture 在 13306）
npm run e2e:pg     # PostgreSQL 16 真库与 Electron 回读（fixture 在 15432）
npm run e2e:redis  # Redis 7.4 真库与 Electron 回读（fixture 在 16379、16380）
npm run e2e:mongodb # MongoDB 8.0 TLS 真库与 Electron 回读（fixture 在 37017、37018）
npm run e2e:perf   # 真库性能预算（1000 万行表）
```

## 当前调用路径

| 任务 | 核心包与桌面端边界 |
|---|---|
| 连接树展开 | 核心树模块按节点类型默认展开有子项的分组和连接，覆盖多级分组。保存连接后，桌面端调用同一模块展开该连接的全部祖先。 [树模型](core-tree-view/src/index.ts) · [工作区](../apps/desktop/renderer/src/App.tsx) |
| 连接诊断 | 引擎驱动提供握手和连接阶段信息，主进程统一生成测试与正式连接的耗时、脱敏错误和建议。[诊断入口](../apps/desktop/src/main/connection-diagnostics.ts) · [MySQL 驱动](core-driver-mysql/src/index.ts) · [Redis 建连错误](core-driver-redis/src/errors.ts) |
| 发起和停止查询 | 会话注册表按引擎选择驱动，负责选库、只读检查、结果预算和连接释放。MySQL 逐行读取，PostgreSQL 按游标分批读取并通过独立管理连接取消。 [会话注册表](../apps/desktop/src/main/session-registry.ts) · [MySQL 驱动](core-driver-mysql/src/index.ts) · [PostgreSQL 驱动](core-driver-postgresql/src/index.ts) |
| Redis 键浏览与修改 | 驱动串行选库，按页返回原始键和值，限制只读命令并复核单键写入的旧值和 TTL。桌面端负责窗口归属、在线权限和一次性预演。 [Redis 驱动](core-driver-redis/src/index.ts) · [Redis 工作区](../apps/desktop/src/main/redis-workspace.ts) |
| MongoDB 文档浏览与修改 | 驱动按页读取原始 BSON，保留缺失位图与 BSON 类型，限制查询表达式。主进程绑定窗口、标签、集合和会话，生成一次性预演。确认提交时，驱动核对集合 UUID，并用带类型的 `_id`、原值和路径条件限定单文档 `$set`。 [MongoDB 驱动](core-driver-mongodb/src/index.ts) · [写入构造](core-driver-mongodb/src/mutation.ts) · [MongoDB 工作区](../apps/desktop/src/main/mongo-workspace.ts) |
| 解码和比对 | 列式协议为 PostgreSQL 列保留 OID，并按结果列的位置标注可核实的物理来源。网格按可视区解码，结果快照支持按行序或唯一键比对。 [列式协议](core-ipc-codec/src/index.ts) · [结果快照](../apps/desktop/renderer/src/editor/ResultSnapshots.tsx) |
| 从数据定位来源 | MySQL 沿用结构缓存。PostgreSQL 按库、schema 和表维护目录及可靠定位键。导航历史保存浏览位置。 [结构缓存](core-schema-cache/src/index.ts) · [PostgreSQL 元数据](core-schema-cache/src/postgresql.ts) · [数据导航](../apps/desktop/renderer/src/workspace/dataNavigation.ts) |
| 表格查找与筛选 | [网格视图](core-grid-view/src/index.ts)提供导航和选区逻辑，[筛选](core-filter/src/index.ts)区分 SQL NULL、空串与文本。[网格分析](../apps/desktop/renderer/src/grid/gridAnalysis.ts)分片读取可见列和未提交的修改 |
| 写入 | 修改计划按原定位键生成参数化 SQL，只更新改过的单元格。PostgreSQL 由主进程生成一次性预演，确认时复核窗口归属、当前权限及表结构。 [修改计划](core-mutation/src/index.ts) · [PostgreSQL 预演](../apps/desktop/src/main/pg-mutation-plan.ts) |
| 传输 | MySQL 导入导出由 worker 处理。PostgreSQL 首版只开放本窗已完成结果的 CSV 快照，保留 NULL、空串和空二进制的区别。 [导入预检](core-import/src/preview-runtime.cjs) · [导入执行](core-import/src/runtime.cjs) · [导出](core-export/src/index.ts) |

完整版本边界见[桌面端 IPC 契约](../apps/desktop/README.md#ipc-契约)和[版本总览](../docs/RELEASES.md#版本总览)。MongoDB 驱动、真库与桌面候选包的实测结果见 [0.19.0 开发与候选包验收证据](../docs/product/PLAN-0.19.0-迭代清单.md#开发与候选包验收证据)。下文保留开发时的批次及实测条件。

## 第一批：6 个不依赖 Spike 的纯逻辑模块（事项 rhhxcK）

| 模块 | 包 | 测试 | 依据 | 状态 |
|---|---|---|---|---|
| 1. 工程骨架 / IPC 框架 | `apps/desktop` | 21 | TECH-REVIEW §2.1 / §3.2 + S1/S4 实测 | ✅ |
| 2. SQL AST 只读校验 | `packages/core-sql-guard` | 50 | §4.2（B4 阻塞级安全问题） | ✅ |
| 3. Schema 缓存 | `packages/core-schema-cache` | 16 | §4.5 / PRD R11 | ✅ |
| 4. 历史库 | `packages/core-history` | 22 | §1.4 | ✅ |
| 5. safeStorage 凭据层 | `packages/core-secret` | 17 | §1.3（替换 keytar） | ✅ |
| 6. 导出 utilityProcess 骨架 | `packages/core-export` | 27 | §2.1 / §5.3 + S3 实测 | ✅ |
| 集成验证 | `packages/_integration` | 7 | —— | ✅ |

## 第二批：打通「连接→定位表→查改数据」闭环（2026-09-21 完成）

| 模块 | 包 | 测试 | 依据 | 状态 |
|---|---|---|---|---|
| 7. 连接配置与生命周期 | `packages/core-connection` | 30 | PRD §6.1.1~6.1.5 | ✅ |
| 8. MySQL 驱动封装 | `packages/core-driver-mysql` | 37 | §4.3 / §4.4（R10）/ §4.5 | ✅ |
| 9. 列式 IPC 编解码 | `packages/core-ipc-codec` | 35 | §2.2 + S5 修正论证 | ✅ |
| 10. 编辑保存构造器 | `packages/core-mutation` | 39 | §4.1（B5 头号红线） | ✅ |

真库端到端 `scripts/e2e-smoke.mjs`：36/36 通过。
真库性能 `scripts/e2e-perf.mjs`：表首屏 P50 **8.3ms**（预算 1000ms）。

## 跨模块的四个关键契约

### 1. 只读模式是两层，只有第二层算数

- **体验层**：UI 写操作入口置灰
- **安全层**：`core-sql-guard` 的 AST 白名单 + 连接层拦截

快捷键、粘贴、SQL 编辑器都能绕过 UI 置灰，**所以 UI 置灰不能替代 sql-guard**。

### 2. 无唯一键 → 网格只读（B5 / R4 红线）

`core-schema-cache` 的 `locateStrategy()` 把这条从口号变成可验收机制：

| 表具备 | 策略 | 可编辑 |
|---|---|---|
| 主键 | `pk` | ✅ |
| 唯一键 | `unique` | ✅ |
| **无唯一键** | `none` | ❌ **只读** |

网格实现必须调用 `isEditable()`，**不要自己判断**。
`core-mutation` 的 `isEditable()` 与之等价且**能识别复合唯一键**（读
`TableMeta.uniqueGroups`），新代码统一用它。

### 3. 导出走 exceljs 流式，不选手写 XML（S3 实测）

`core-export` 的 `excelWriterOptions()` 已强制 `useSharedStrings:false + useStyles:false`。

**不要**为 2 倍加速改用手写 sheet XML —— 它会让**日期退化为裸数字**（数据类型损坏）。

### 4. 网格拿到的原始值几乎全是字符串（真库实测，2026-09-21）

R10 的 `supportBigNumbers + bigNumberStrings` 让 mysql2 把 **LONGLONG 列
所有值都以字符串返回**，普通 `INT` 也是 `"1"`。这是"不丢 BIGINT 精度"的必然代价。

因此：**排序必须服务端执行**（PRD §6.3.3 本就如此要求，不是巧合）；
要拿真正的数值列，必须把列定义 `dataType` 传给 `core-ipc-codec`。

## 已修正的上游论证（建议同步架构文档）

来自 Spike 与真库实测，与评审/PRD 原文不符，但**不影响模块实现**：

1. **列式 IPC**：在 PRD 规模下体积不更小、编码反而比 JSON 慢 3~5 倍。真实价值是「只解可视区 + 内存有界 + 大结果集可扩展」，不是"省体积"。
2. **Darwin 版本**：本机 `os.release()` = **27.0.0**，不是文档所称的 26（原文误把 build 号 26A428 当内核版本）。阈值 `>= 26` 仍安全。

## 真库实测发现的两个驱动行为（写进代码注释了，这里再提醒一次）

1. **`KILL QUERY ?` 会被服务端拒绝** —— KILL 语句不接受占位符参数，
   connection_id 必须内联（整数强转）。这是 e2e 冒烟跑出来的真缺陷。
2. 早期 SLEEP 实测中，驱动被中断后仍可能正常返回。当前会话按用户取消标记、预算截断和驱动错误区分结果，不能单凭是否抛错或提前返回判断取消成功。

## 性能实测（1000 万行 fixture，5 次采样）

| 项 | P50 | 预算 |
|---|---|---|
| 服务端查询 3000 行 | 4.5ms | 1000ms |
| 列式编码 | 3.8ms | 500ms |
| 首屏可视区解码 | 0.2ms | 500ms |
| **端到端表首屏** | **8.3ms** | **1000ms** |
| 带索引排序 | 1.6ms | 1500ms |

只解可视区的可扩展性：3千→3万→10万 行，首屏解码 0.092 → 0.102 → **0.149ms**（几乎恒定）；
对照全量物化 10 万行 46.7ms。

## 测试策略说明

- 各包单测覆盖自身行为与边界
- `_integration` 只测**跨模块协作**（4 条链路），不重复单测
- `window.test.ts` 用 `vi.mock` 拦掉 electron —— 无 GUI 环境无法构造 BrowserWindow，但纯逻辑（版本判断/降级路径）恰恰是最容易写错且错了会让应用起不来的部分，必须测

集成测试驱动发现并修复了一个真实缺陷：`ExportTask.cancel()` 原先在未 attach 子进程时不记录取消意图，导致 UI 会一直显示"进行中"。已修（见 `core-export/README.md`）。
