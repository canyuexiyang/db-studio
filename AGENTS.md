# DB Studio 项目协作规则

适用于 `database-app/` 仓库及其子目录。红线是评审否决项，禁止项不得执行，其他规范默认遵循，偏离时说明理由。命令从仓库根目录运行。

## 一、项目定位与范围

DB Studio 面向间歇性查看、修改数据的开发者，单机自用，MySQL 优先，只做 macOS 和简体中文界面。核心路径是「连接 → 定位表 → 查改数据」。按 [PRD 第七章](docs/product/PRD-v1.0.md) 的 M5 Pro、120 Hz 口径验收，否决拖慢这条路径的设计。

新增功能前必查 PRD 第三章和[竞品路线图 §3.5](docs/research/竞品调研与功能路线图.md)。不做数据或结构同步、ER 图、定时任务、权限管理、服务器监控、BI 图表、团队协作、云同步、账号体系、存储过程调试器和 Windows/Linux 客户端。历史建议不代表当前需求。

| 要查什么 | 先看哪里 |
|---|---|
| 当前操作与版本差异 | [README](README.md)、[近期迭代与文档索引](docs/README.md#近期迭代)、[发布与验收记录](docs/RELEASES.md) |
| 功能改动 | 先查 [PRD §6.x](docs/product/PRD-v1.0.md)、对应迭代清单及 `docs/devlog/DEV-PROGRESS-*.md`，按需回查 [技术评审](docs/engineering/TECH-REVIEW-v1.0.md)和 [Spike 实测](docs/engineering/SPIKE-REPORT-v1.0.md) |
| 视觉、菜单与键位 | [UI 执行手册](docs/design/UI-STYLE-GUIDE.md)、[动作目录](docs/product/ACTION-CATALOG-自动生成.md)、[键盘验收矩阵](docs/engineering/T13-键盘矩阵验收清单.md) |

## 二、技术栈与工程划分

- Electron 锁定 44.x，禁止随意升级或使用 alpha、beta。React 19、npm workspaces、Node.js ≥ 22.13，建议使用已验证的 Node 24。依赖版本、可用命令以根 [package.json](package.json) 和锁文件为准。
- TypeScript 使用严格模式，开启 `noUnusedLocals` 和 `noUnusedParameters`。根 [tsconfig](tsconfig.json) 覆盖核心包和主进程，不含 DOM。渲染层使用[独立配置](apps/desktop/renderer/tsconfig.json)，包含 DOM 和 JSX。代码改动后 `npm run typecheck` 两套检查必须都通过。
- 新增 `@dbstudio/*` 包或子入口时，同步两套 tsconfig、[Vitest](vitest.config.ts) 和[渲染层 Vite](apps/desktop/renderer/vite.config.ts)。主进程用到的入口另加到[主进程 Vite](apps/desktop/vite.main.config.ts)。对象形式的别名按前缀和插入顺序匹配，子入口排在主入口前。渲染层沿用带 `$` 的精确正则。改别名后必须跑 `npm test`。
- 核心逻辑优先放到无 Electron、React 依赖的包中。`*.test.ts` 与源码同目录，Vitest 覆盖 `packages/` 和 `apps/`。资源清单另用 Node 测试，见第七节。

## 三、架构与修改入口

[核心包](packages/README.md)负责可离线验证的逻辑，[桌面端](apps/desktop/README.md)负责会话、权限、原生资源与交互。以下主进程路径相对 `apps/desktop/src/`，渲染层路径相对 `apps/desktop/renderer/src/`。

| 场景 | 修改入口与职责 |
|---|---|
| 查询和连接 | `main/session-registry.ts` 管理选库、串行执行和取消。`core-driver-mysql` 接收行与字段，`main/result-budget.ts` 限制收集量，`core-ipc-codec` 生成列式载荷 |
| MongoDB | `main/mongo-ipc.ts` 校验调用与目标，`main/mongo-workspace.ts` 管理游标、文档句柄和预演，`main/session-registry.ts` 管理物理会话与在线权限，`core-driver-mongodb` 负责查询约束、BSON 保真与写入 |
| IPC | `shared/ipc-channels.ts` 与 `shared/ipc-channels.cjs` 的通道名要一致。同步核对 `main/ipc-handlers.ts`、`preload/preload.cjs`、共享类型和渲染层 `backend.ts` 的真实与演示实现 |
| 表格与工作区 | `App.tsx` 协调标签、加载与守卫，`workspace/` 管理修改中心、浏览历史、焦点和结果缓存，`grid/` 负责虚拟网格。选择、定位键和变更计划分别在 `core-grid-view`、`core-schema-cache`、`core-mutation` |
| SQL 编辑器 | `editor/SqlEditorPanel.tsx` 管理执行和结果标签。`editor/sqlWorkspaceRuntime.ts` 延迟加载编辑器、结果快照和执行计划 |
| DDL | 库、改名、复制表、表维护与对象模板复用 `database/ddlTemplates.ts`，弹窗在 `database/DdlDialogs.tsx`。表设计器的建表和差异 SQL 由 `core-table-designer` 生成 |
| 导入、导出和脚本 | `transfer/transferTasks.ts` 汇总窗口任务，`main/transfer-manager.ts` 管理 `main/workers/`，格式和映射逻辑复用 `core-import`、`core-export` |
| 快捷键与命令 | [action-catalog.ts](apps/desktop/src/shared/action-catalog.ts) 定义动作、键位、入口和可用条件。核对原生菜单、全局处理、局部焦点和输入法组合期，改后运行 `npm run gen:actions`，不要手改生成文档 |

## 四、红线（代码评审一票否决项）

1. **最小写入。** `core-mutation` 只提交被编辑的单元格，绝不整行覆盖。任何写操作都必须先展示可逐条预览的 SQL 原文。
2. **可编辑性。** 无可用主键或唯一键的表只读。只通过 `isEditable()` 判断，规则集中在 `core-mutation` 和 `core-schema-cache`。UI 不自判。查询结果只读，编辑需进入源表。
3. **凭据。** 密码只经 `safeStorage` 加密后保存为 `passwordEnc`。不可用时强制 `promptEveryTime=true`，不落密文。`connection-store` 拒绝疑似明文字段。
4. **只读连接。** 主进程以当前权限和 `core-sql-guard` 拦截写入，在线切换只读后新请求立即生效。UI 禁用仅作提示。
5. **SQL 构造。** 标识符一律经 `core-sql-ident` 转义，禁止手拼反引号。筛选值和参数随已生效条件一起传递，重查时保持参数绑定。
6. **数据保真。** 严格区分 NULL、空串和空二进制。BIGINT 超过 2^53 仍保留精度，DATETIME(6) 保留微秒。改编解码或传输层前先用 `npm run e2e` 核对[真库冒烟断言](scripts/e2e-smoke.mjs)。
7. **隧道释放。** 调用方收到异常时 SSH 隧道必须已关闭。`driver.close()` 负责释放，空闲断开也不能留下驱动或隧道。
8. **虚拟滚动。** 只渲染可视区和缓冲区，按全局行号复用绝对定位的 DOM 行。滚动路径禁止分配对象，禁止用 `decodeAll()` 或 `materialize()` 全量展开结果。
9. **编辑器隔离。** CodeMirror 首屏 0 字节。编辑器、方言和补全保持单个延迟加载块，gzip ≤ 150 KiB。编辑器、连接编辑器、导入导出和表设计器等懒加载组件的外壳样式必须在首屏 `styles.css` 就位。
10. **构建预算。** 首屏未压缩 ≤ 1,500,000 字节，功能弹窗合计 gzip ≤ 68 KiB，SQL 守卫 gzip ≤ 600 KiB。以 [check-bundle.mjs](scripts/check-bundle.mjs) 的分组、特征串和体积检查为准。
11. **窗口内容。** 渲染层内容区必须不透明。原生玻璃只在 Electron 侧处理，CSS 毛玻璃降级限于侧栏和浮层。
12. **原生交通灯。** 必须使用 `transparent: true`、`titleBarStyle: 'hidden'` 和 `trafficLightPosition`，按 `TRAFFIC_LIGHT_MEASURED` 留足左侧 78 px。禁止自绘、`frame: false`、`roundedCorners: false` 和 `vibrancy`。缺失的系统按钮无法用 `setWindowButtonVisibility(true)` 补回。改窗口参数必须构建后跑 `npm run verify:traffic-lights`，详见[探针对照](docs/product/REQ-v1.3-缺陷清理.md)。
13. **真正取消。** 查询使用 `KILL QUERY`，传输使用可终止的 `utilityProcess`。保留流式查询停止超时后的断开与释放逻辑。原查询与停止请求收尾前不得放行同会话下一条语句。不可弱化 SSH 和驱动释放语义。
14. **验收必须能证伪。** 新增断言先在错误实现上确认会失败，再验证正确实现。演示后端的成功回执不能证明数据库写入成功。改 DDL 模板、弹窗或对象生命周期必须跑 `npm run e2e:ddl:real`，复用生产构造器、回读 `information_schema` 并保留反例。缺少测试库时记为跳过。
15. **视觉变量。** 新增 `var(--x)` 先确认在 `styles.css` 的 `:root` 已定义。未定义且无回退值的变量会使整条声明失效，[designTokens.test.ts](apps/desktop/renderer/src/theme/designTokens.test.ts) 中此类引用必须为零。
16. **并发弹窗。** 用单槽位 ref 保存 resolve 或回滚闭包前，必须证明不会并发。检查遍历标签、批量重载等调用点，有并发就用 `workspace/singleModalGate.ts` 的占用语义，不能覆盖上一次操作。
17. **全局状态改动前的基线。** 改全局并发或状态逻辑前必须先跑 `npm run e2e:ui`、`npm run e2e:keys`、`npm run check:bundle`。关注 ⌘W 和焦点路由。首屏连 `cm-editor`、`autocompletion`、`GROUP_CONCAT` 等特征串都不能引入，识别编辑器焦点用 `isContentEditable`。
18. **MongoDB 单文档写入。** 视图、投影和聚合结果只读。仅允许可写集合的源文档提交已编辑的标量叶子。主进程展示实际过滤器、补丁与选项，预演绑定窗口、标签、连接、目标和物理会话并限用一次。提交时重新核对在线权限、节点角色及集合 UUID，按带类型的 BSON `_id`、原值及路径条件执行一次 `updateOne`，禁止 upsert 和自动重试写入。结果未知时先回读。

## 五、禁止操作

- 禁止实现第一节列出的非目标。引入新依赖前必须先跑 `npm run check:bundle`，沿用拒绝 `sql-formatter` 的体积决策。
- 禁止将结果集传输改为 JSON。列式 ArrayBuffer 支持按需解码，避免大结果集全量解析阻塞。禁止在滚动或编码热路径分配对象、执行正则或拼接字符串。
- 导入导出必须使用 `utilityProcess`，禁用 `worker_threads`。禁止用手写 sheet XML 替代 ExcelJS 流式写入，XLSX 日期必须能按 Date 读回。
- 禁止用 emoji 作图标，禁止紫色及紫蓝渐变配色。视觉细则见第六节。
- 禁止跳过 `npm run verify` 宣告研发完成。定向测试用于开发反馈，失败、跳过、待运行和人工项分别报告。

## 六、样式与 UI 规范

视觉基调为中性精修。[UI 执行手册](docs/design/UI-STYLE-GUIDE.md) 是唯一的视觉和组件规范，尺寸、状态、断点及存量迁移按手册执行。工程红线和窗口约束仍按本文执行。

- 主题由 `data-theme`（`light` 或 `dark`）决定。`public/theme-boot.js` 在首帧 CSS 前同步写入，媒体查询只作 JS 失效兜底。两处深色调色板必须同步。
- 生产样式和视觉变量统一在 `styles.css`。不引入第二套 `--dsw-*`、硬编码颜色、CSS Modules、组件库、图标库或外部字体。DSH 案例仅作参考。
- 界面字体使用 `-apple-system`、SF Pro Text、PingFang SC。数据和数字列用 SF Mono、Menlo 与 `tabular-nums`。图标统一在 `ui/icons.tsx`，使用 lucide 风格的内联 SVG 和 `currentColor`。
- 每个视图仅一个反色主按钮。蓝色只用于链接、焦点和选中条。按钮 12 px、不换行、不收缩，说明文本可收缩并省略，`.env-tag` 永不收缩。悬停用灰底浮起，焦点用 `--focus-ring`。
- 树选中用灰底和主文字。网格仅画横向分隔线，无斑马纹或竖线。行高 28、32、36 px，默认 32 px。
- 改样式必须跑 `npm run e2e:ui` 和 `node docs/design-mockups/verify.mjs`，亲自检查浅深主题截图。仅做验证时用 `DB_STUDIO_SCREENSHOT_DIR` 指向本轮 `.tmp/` 子目录，避免覆盖文档图片。改视觉变量另跑 `npm test`。

## 七、验证、构建与发布

### 验证方法论

全量入口为 `npm run verify`。顺序以 [scripts/verify.mjs](scripts/verify.mjs) 为准，包含两套类型检查、动作目录一致性、单测、体积、运行时构建、资源核对和端到端验证。失败会中止，跳过或待运行也不能算全绿。仅调整规则或文档时核对受影响的路径、链接、命令和约束，不因文档变更触发真库写入或发版。

| 改动范围 | 定向验证与前置条件 |
|---|---|
| 类型、纯逻辑、动作目录 | `npm run typecheck`、`npm test`、`npm run gen:actions -- --check` |
| 交互与编辑器 | `npm run e2e:ui` 检查演示后端交互，`npm run e2e:query` 检查查询、草稿和文件。先跑 `npm run check:bundle` 构建渲染层，再跑 `npm run e2e:workspace` 验证生产构建 |
| 键盘与布局 | `npm run e2e:keys` 依赖桌面构建和真库，构建过期时用 `npm run e2e:keys:build`。工具栏用 `npm run verify:toolbar-fit`。原生菜单、真实输入法、系统剪贴板优先级、完整焦点矩阵另行人工核对 |
| 数据与连接 | `npm run e2e` 为真库冒烟，`npm run e2e:app` 覆盖真实 Electron。按需跑 `npm run e2e:idle`、`npm run e2e:idle:ui`、`npm run e2e:transfer`、`npm run e2e:perf`。DDL 见第四节第 14 条 |
| MongoDB | `npm run e2e:mongodb` 覆盖 TLS 单机、副本集主节点、Electron IPC 与独立连接回读。照 [MongoDB fixture 指南](spike/mongodb-fixture/README.md) 核对本轮目标与写入授权 |
| 构建与资源 | `npm run build` 构建渲染层和运行时，再跑 `npm run check:resources`。`npm run start` 会先构建再启动 Electron |

**独立验证。** `verify:traffic-lights` 和 `verify:installed` 不在 `verify` 内。改窗口参数后先 `npm run build` 再 `npm run verify:traffic-lights`。`verify` 内的 `e2e:transfer:ui` 使用当次桌面构建（`DB_STUDIO_USE_DIST=1`）。独立验收打包应用时，不设该变量，`npm run verify:installed` 和 `npm run e2e:transfer:ui` 默认指向 `/Applications/DB Studio.app`，可用 `DB_STUDIO_INSTALLED_APP` 指定候选包。前者设置 `DB_STUDIO_VERIFY_PROFILE` 为独立目录，后者会创建和清理测试库。

**隔离与授权。** 真机测试同时隔离 `--user-data-dir` 和 `DB_STUDIO_E2E_USER_DATA`，后者只隔离主进程文件，无法隔离 Chromium 的 localStorage。浏览器测试复用 `~/Library/Caches/ms-playwright/`，缺失时按对应脚本设置 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`。

运行涉及数据库写入的脚本前，按本次授权核对实际主机、端口及库名。项目的[本机测试容器](spike/s5-fixture-ipc/README.md)为 `dbstudio-mysql`（`127.0.0.1:13306`）。部分脚本固定端口，例如 [e2e-keys.mjs](scripts/e2e-keys.mjs) 不读取 `DB_STUDIO_E2E_PORT`。历史测试授权不能当作长期许可。

影响行数、脚本数据、脚本界面、并发冲突与传输界面测试使用带随机后缀的临时库名。创建时发现同名库必须停止，只清理本次成功创建的库。随机命名不能代替真库授权。

### 版本号、打包与安装

- 根 `package.json` 的 `version` 是唯一版本来源，同步根锁文件，不改 `apps/desktop/package.json`。每版从对应提交构建，核对 `Info.plist`。提交推送、创建标签、公开 Release 和覆盖安装按各自授权执行。
- `npm run dist` 直接制作 arm64 应用和 DMG。`npm run dist:dir` 通过 [pack-dir.mjs](scripts/pack-dir.mjs) 写入更新配置、逐层 ad-hoc 重签并严格校验。可用 `DB_STUDIO_PACK_DIR` 隔离输出。只用 `--deep` 验证，不用它签名。
- 两个入口均用 [package-resources.mjs](scripts/package-resources.mjs) 根据 Vite 产物、静态文件和 [worker 清单](scripts/copy-workers.mjs) 选择资源。新增 worker 同步检查复制与打包路径。保留 `--publish never`，构建不自动上传。
- 正式分发用已验收的签名应用作为 `--prepackaged` 输入，核对 DMG 内应用、签名、版本和更新元数据。每版附 DMG、对应的 `.dmg.blockmap`、`latest-mac.yml` 和 `SHA256SUMS-<版本>.txt`。核对下载文件大小、摘要与 Latest 指向。发布说明取自 [RELEASES.md](docs/RELEASES.md)，发版后同步主题、验证基线和遗留项。
- 覆盖安装前先将旧应用用 `mv` 移到 `apps/desktop/release/.prev-installed-<旧版本>.app` 留作回滚，重名时保留原备份。再用 `ditto` 安装已核验的新包，仅对目标应用执行 `xattr -dr com.apple.quarantine`。用隔离配置验收，保留用户数据。

## 八、易复发问题

### 连接、工作区和弹窗

- 渲染层订阅主进程连接状态。表数据统一由 `loadTable` 调用 `ensureConnection`，空闲断开走 `releaseIdleSession`。重连清空选库缓存，会话恢复用 `restorePlan(snapshot, isKnown)` 排除已删除连接。
- `tab.filter` 是生效条件，`filterDraft` 只用于编辑。徽标、状态栏、导出均从当前表的生效条件派生。`effectiveConditionCount()` 与 `buildWhere` 使用相同判据。浏览历史只记录成功切换的位置，不保存载荷。
- 表标签的 ⌘S 预演修改，查询标签的 ⌘S 保存 SQL 文件。切换、关闭、重载和对象操作都要保留未提交修改与查询草稿的保护。主窗口与任务窗口不能互相覆盖草稿。
- 新模态必须支持 Esc、点击遮罩和显式取消按钮。Esc 优先让内层处理。操作需要确认或保护进行中任务时，三个入口沿用同一关闭策略。
- DDL 后定位按固定顺序执行。在 `await` 前登记 `pendingRevealRef`，接着刷新结构，最后 `setToast`，避免成功回执被刷新提示覆盖。
- SQL 守卫的文本兜底只在解析失败后使用，限定闭合枚举并整串锚定，拒绝多语句和 `/*!` 可执行注释。新增兜底必须补反例。

### 查询与传输

- 可识别且通过只读检查的 SELECT 在原会话逐行读取。区分用户取消、超过预算和断线，失败不自动重发 SQL。预览只发给发起窗口，按 `queryId` 与 `progressId` 匹配并在结束后退订。预览只读，最终回执替换预览，历史只记一次。
- 单次结果预算见 [result-budget.ts](apps/desktop/src/main/result-budget.ts)。窗口缓存见 [resultMemory.ts](apps/desktop/renderer/src/workspace/resultMemory.ts)，按载荷身份去重，先释放最久未用的后台数据。保护当前、固定、加载中、编辑中数据和快照。返回已释放的标签不自动重跑 SQL。
- 旧结果导出、重查和定位源表沿用执行时的连接、库及物理列来源，不用当前下拉框或别名猜测。不完整的复合键不能部分定位。按键比对遇空键或重复键要说明原因，截断结果只比较已返回部分。
- 快照先确定原始列下标再分批解码，保留同名列和本地筛选后的行映射。核对所属窗口与批次偏移，收到 worker 应答后才读取下一批。CSV、TSV 预览与执行共用增量解析，沿用确认的编码和分隔符，重试依据原文件逻辑记录号。
- 传输任务转后台后仍要接收终态，按最新标签状态刷新。区分完成、部分成功、取消与失败，不把已提交批次显示成已回滚。

### 测试与排障

- 断言先建立可验证的前提，核对不变量并验证错误输入。演示后端每次返回新对象，避免相同引用掩盖刷新。树节点按 `data-node-key` 精确匹配，菜单项按完整名称匹配。
- 首次启动时 CDP 探活成功不代表 WebSocket 已就绪。保留 [verify-installed.mjs](scripts/verify-installed.mjs) 的握手重试，必要时用旧包对照。剪贴板写入异步完成，等待实际内容再核对行数与列数。
- 更新通道要核对根 `package.json` 的 `repository`、[electron-builder.yml](electron-builder.yml) 的 `publish`、[updater.ts](apps/desktop/src/main/updater.ts) 回退地址和包内 `app-update.yml`。涉及相同外部标识时用相等性断言防止漂移。

## 九、工作约定

- 保留架构决策及其证据。推翻 E1 至 E4、D1 至 D5、R 系等既有结论需给出可复现实测。历史日志只追加，`docs/archive/` 不作为现行实现依据。
- 文档、提交信息、报错和界面使用简体中文。代码注释解释约束和原因，移除代码时同步处理相关注释。懒加载组件的首屏外壳约束见第四节第 9 条。
- 先核对工作区，保留用户未提交内容。仅撤销自己的改动时手工反向编辑，不用 `git checkout <file>` 覆盖工作区。
