# DB Studio 0.12.1 迭代清单

**状态**　源码验收 23/23 项通过，[功能提交 `10e82a8`](https://github.com/canyuexiyang/db-studio/commit/10e82a800b5f797e506cc368bb678cace0d43c60) 随 [0.13.0](PLAN-0.13.0-迭代清单.md) 分发，无单独安装包。

基于 [0.12.0](PLAN-0.12.0-迭代清单.md) 的查询、表格和传输工作流，优先处理发错库、意外写入、未保存内容丢失及数据失真。

## 功能与验收

每项沿用审查编号。发布前应同时检查正常操作、取消、失败和重试。

| 编号与入口 | 预期行为 | 验收依据 |
| --- | --- | --- |
| 01　查询工具栏与编辑器 | 切库后，按钮、`⌘R`、`⌘Enter`、`⇧⌘X` 使用执行时的库。重连清除旧会话的选库缓存。 | 对照按钮与按键请求，核对重连后实际发往驱动的 `USE`。 |
| 02　停止执行 | 同一编辑器执行中禁止重入。取消危险确认、切库中取消或收到已取消回执后，不发送后续语句。已取消查询在历史中显示原因。 | 记录请求序列，确认下一条从未发出。真库另验长查询中止。 |
| 03　在线切换只读 | 主进程按最新保存的权限检查新请求。读查询继续工作，SQL 写入与网格提交受限，解除后无需重连。 | 通过 IPC 在同一连接上切换两次，分别验证拒绝和放行。 |
| 04　网格删除与保存 | 存在其他待提交改动时，删除行会提示先保存或撤销。提交和回读期间禁止重复确认，失败保留输入。 | 编辑一行后删除另一行。延迟写入并模拟失败，检查请求次数和草稿。 |
| 05　保存预演与新增空白行 | 有被拒项时整批不能提交，取消可回到网格撤销。全为自增或默认值的新行也计入待提交，可预演空列 INSERT。 | 混合主键和普通列编辑，核对禁用、撤销和剩余修改。空表新增行，真库回读默认值。 |
| 06　草稿与关闭 | 未绑定文件的改动同样进入关闭确认。主窗口以会话保存最新正文与修改标记，页面离开时同步保存。任务窗口不会覆盖主窗口快照。 | 逐项验证快速刷新、空稿、挂起恢复、关页取消与放弃、多窗口编号重复和文件读写。 |
| 07　树与对象菜单 | 删库、删表、清空、批量删除和改名先检查当前窗口受影响的标签。有未保存内容时中止并定位，成功后按最新状态关闭。 | 带修改尝试 F2 改名，原表及内容都保留。另验无改动路径的真实 DDL。 |
| 08　全部匹配导出 | 已应用的筛选表达式与参数一起交给 worker。带参数的重查使用 MySQL 预处理语句。保留主进程单条只读检查。 | 以含引号、问号和大整数的条件验证结果行数、BIGINT 与微秒时间。 |
| 09　查询结果工具栏 | 重查绑定原始执行连接与库。打开源表优先用显式限定库。无法确定查询库时只提供可用快照，不使用当前下拉框的库。 | 在 A 库执行、切至 B 库、从原结果导出和定位源表。无库时确认重查禁用。 |
| 10　数据保真 | 保留超大自增 ID、JSON 数字和空值。Excel 日期预览与写入采用同一日历时间。SQL 转储用十六进制保留原始字节。 | 真库回读超过安全整数的 ID、JSON、空二进制与 NULL。ExcelJS 工作簿单独比对预览和 INSERT 参数。 |
| 11　失败行重试 | 按失败行去重计数。仅未指定范围时导入全部，空名单或全越界写入零行。明细超过 1,000 项提示截断，行号不全时不提供重试。 | 3 行文件传入空列表和越界列表，确认写入为零。另测 1,004 行失败及一行多项错误。 |
| 12　整库导出 | 从库节点进入默认 SQL，可选 Markdown。只处理基础表，不对视图生成数据写入语句。 | 同库建基础表与视图，检查真实导出内容、可选格式与默认值。 |

## 使用约定

**保存表格**　先用 `⌘S` 核对 SQL 和改动摘要。预演有拒绝项时取消并修正，或按 `⌘Z` 撤销最近一次编辑。删除与表结构操作独立执行，需先处理受影响标签的改动。

**恢复查询**　主窗口恢复前 20 个标签，单份 SQL 上限 204,800 个字符，所有 SQL 合计上限 2,097,152 个序列化字符，包含转义开销。超过容量的正文留空并提示，避免恢复半条语句。持久化依赖本地存储可用空间，重要 SQL 请保存为文件。

旧版会话仍可读。旧的 `dbstudio.draft.v1:qN` 键只有可复用的标签编号，无法判断归属，保留原记录，不自动拼接到新查询。

**导入**　JSON 默认区分 `null`、`""`、`"NULL"` 和 `"\\N"`。选择空字段按 NULL 处理时，空串才转换为 NULL。CSV、TSV、XLSX 沿用原空值规则。ExcelJS 流式预览遇到特定工作簿顺序错误时会改用整本读取，返回的预览行数仍受限，峰值内存可能增加。

**导入向导**　开发模式预构建与 worker 共用的导入核心，修复首次打开时的 `require is not defined`。库表名和四步进度分行，长名称可悬停查看。完成页区分已插入行数、失败行数和保留的错误明细数。

**导出**　选区和已加载使用快照。全部匹配会重新查询，数据可能随时间变化。整库用于基础表导出，视图、例程等对象不在范围内。

## 实现位置

| 审查编号 | 主要实现 | 回归用例 |
| --- | --- | --- |
| 01、02、03、09 | [编辑器与结果操作](../../apps/desktop/renderer/src/editor/SqlEditorPanel.tsx)、[会话与权限](../../apps/desktop/src/main/session-registry.ts)、[IPC 和历史记录](../../apps/desktop/src/main/ipc-handlers.ts) | [会话单测](../../apps/desktop/src/main/session-registry.test.ts)、[工作区](../../scripts/e2e-query-workspace.mjs)、[真机只读切换](../../scripts/e2e-app.mjs) |
| 04、05、07 | [保存和对象操作](../../apps/desktop/renderer/src/App.tsx)、[网格改动](../../apps/desktop/renderer/src/grid/useGridData.ts)、[预演弹窗](../../apps/desktop/renderer/src/grid/SavePreviewModal.tsx) | [网格单测](../../apps/desktop/renderer/src/grid/useGridData.test.ts)、[浏览器交互](../../scripts/e2e-ui.mjs)、[全默认行与失败回执](../../scripts/e2e-query-workspace.mjs) |
| 06 | [标签草稿](../../apps/desktop/renderer/src/workspace/useWorkspaceTabs.ts)、[会话快照](../../apps/desktop/renderer/src/workspace/sessionSnapshot.ts)、[关闭保护](../../apps/desktop/renderer/src/workspace/useWorkspaceClose.tsx) | [容量与兼容](../../apps/desktop/renderer/src/workspace/sessionSnapshot.test.ts)、[快速刷新与恢复](../../scripts/e2e-query-workspace.mjs) |
| 08、10、12 | [导出范围](../../apps/desktop/renderer/src/transfer/exportScope.ts)、[参数传递](../../apps/desktop/src/main/transfer-manager.ts)、[导出执行](../../apps/desktop/src/main/workers/export-worker.cjs)、[自增 ID](../../packages/core-driver-mysql/src/index.ts) | [导出文件与真实数据](../../scripts/e2e-transfer.mjs)、[自增值回读](../../scripts/e2e-affected.mjs) |
| 10、11 | [导入向导](../../apps/desktop/renderer/src/transfer/ImportWizard.tsx)、[文件解析](../../apps/desktop/src/main/workers/import-file.cjs)、[预演与写入规则](../../packages/core-import/src/runtime.cjs)、[导入执行](../../apps/desktop/src/main/workers/import-worker.cjs) | [导入执行单测](../../apps/desktop/src/main/workers/import-worker.test.ts)、[失败重试回读](../../scripts/e2e-transfer.mjs) |

## 验证入口

| 命令 | 覆盖范围 |
| --- | --- |
| `npm run e2e:query` | Chromium 加载真实工作区、CodeMirror 和导入向导。在后端边界记录调用、延迟返回或模拟取消和失败，验证按钮、按键、草稿、结果来源、提交保护与导入预演。 |
| `npm run e2e:ui` | Chromium 演示工作区。验证网格、树、模态、筛选和布局交互。 |
| `npm run build:runtime` 后运行 `npm run e2e:transfer` | Electron 真实 worker 与本机 MySQL 测试库，核对文件内容与回读值。 |
| `npm run verify` | 从源码构建，检查类型、动作文档、单测、体积、浏览器、原生窗口和真实 MySQL。运行前确认测试库名无冲突。 |

各阶段由[验收脚本](../../scripts/verify.mjs)统一统计。模拟回执仅验证交互，写入效果以真库回读为准。安装包、发布与原生菜单等人工检查单独记录。

## 2026-12-14 源码验收结果

最终一次 `npm run verify` 连续通过 23 个阶段，失败 0，跳过 0。两套类型检查、动作目录同步和 109 个文件中的 2,652 项单测均通过。

| 类别 | 实测结果 |
| --- | --- |
| 浏览器与桌面 | UI 496/496，工作区 14/14，工具栏 28/28，Electron 应用 77/77，快捷键 53/53。未保存 SQL 的原生关窗确认、取消和再次关闭均有覆盖。 |
| MySQL 8.0.46 | 冒烟 74/74，传输 48/48，影响行数 22/22，并发冲突 17/17，DDL 22/22。另用真实连接确认手动重连后的选库和取消长查询后的同连接复用。测试前后库名清单一致。 |
| 额外界面检查 | 使用源码构建的 Electron、隔离用户目录和测试文件选择入口运行传输界面用例，35/35。导入 3 行、拦截 1 行，回读由 6 行增至 9 行。另核对浅深主题下的工作区、导入向导和整库导出。 |
| 构建体积 | 9/9。首屏 635.8 KB，编辑器 140.8 KB gzip。功能弹窗合计 67.9 KB gzip，接近 68 KB 上限，后续新增功能需复查。 |
| 性能 | 本地约千万行表取 3,000 行，查询、编码至解码首屏 60 行的总耗时中位数为 8.3 ms，采样 5 次，不含窗口绘制。另在 60 行键盘测试表上记录到首次可见耗时 48 ms，含查询与等待两帧，仅作单次观测。 |

**发布前待人工核对**　macOS 原生菜单快捷键、真实中文输入法候选、网格与 SQL 编辑器中的系统复制粘贴与撤销，以及五种焦点下的完整命令矩阵。四类均未计入自动化通过数。本轮未打包安装，未运行已安装版本和原生交通灯像素检查。
