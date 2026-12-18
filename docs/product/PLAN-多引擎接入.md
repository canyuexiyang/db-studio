# DB Studio 多引擎接入方案

> **阶段 3 · MongoDB 0.19.0**　2026-12-15。阶段 1 开工基线为 `0.16.0`（`3ebc1be`），PostgreSQL 功能提交为 `176dee8`。

**按 PostgreSQL → Redis → MongoDB 串行交付。** 每版都让用户能连接、找到对象、查看数据、预演一次最小修改，并从服务端重新读回。只有通过该引擎真库和 MySQL 回归的版本才点亮入口。

共用连接管理、工作区、任务和安全检查。PostgreSQL 复用关系型网格，Redis 使用键浏览器，MongoDB 使用文档列表与树。三个入口都要直达数据，不能要求用户先写查询。

[产品决策](#1-六项产品决策) · [能力矩阵](#2-能力矩阵) · [源码核对](#3-现有实现逐项核对) · [驱动契约](#4-公共契约与安全边界) · [PostgreSQL](#5-阶段-1-postgresql) · [Redis](#61-阶段-2-redis-键浏览器) · [MongoDB](#63-阶段-3-mongodb-文档浏览器) · [桌面与传输](#7-桌面端传输与兼容) · [打包](#8-依赖体积与桌面打包) · [验收](#9-测试环境与验收)

**阶段 1 开工基线。** MySQL 守卫若直接用于 PG，会放行创建表和推进序列的语句。接入前构建的动态功能组余 **922 字节**。 [离线反例](#31-可复查的离线反例) · [体积预算](#82-不可突破的构建预算)

### 阶段 1 实施状态

0.17.0 接入 PostgreSQL 驱动、独立数据库和 schema 目录、受限 SQL、网格写入预演和取消。新连接默认只读，TLS 默认 `verify-full`。可选择每次连接手输密码，文件导出仅支持已加载结果的 CSV。 [0.17.0 迭代清单](PLAN-0.17.0-迭代清单.md) · [PostgreSQL 16 fixture 指南](../../spike/postgresql-fixture/README.md)

开发阶段的冻结源码 `verify` 为 27/27，隔离候选包 PostgreSQL 真库为 20/20。0.17.0 发布产物已用隔离配置补验 PostgreSQL、MySQL 和传输。 [阶段 1 验收记录](#96-阶段-1-验收记录)

实际执行路径固定为 `pg_catalog, pg_temp`。选中的 schema 用于 `USAGE` 校验、补全和对象定位，SQL AST 要求基础关系显式限定。这样数据库中的用户 schema 无法通过搜索路径隐式重载内置函数或运算符。已完成快照以按窗口签名的凭证验证导出来源，表页凭证包含完整的库、schema 和表。

### 阶段 2 实施状态

0.18.0 接入 Redis 单实例直连、按 DB 浏览、按类型限量读取、受限只读命令和单键修改预演。开发阶段源码 `verify` 28/28，Redis 7.4.12 定向真库和最终隔离 arm64 候选包均通过。发布流程按本轮安排跳过测试与验证。 [0.18.0 迭代清单](PLAN-0.18.0-迭代清单.md) · [Redis 7.4 fixture 指南](../../spike/redis-fixture/README.md)

### 阶段 3 实施状态

0.19.0 接入 MongoDB 单机与指定副本集主节点直连，提供集合与视图浏览、受限查询、BSON 文档树和单文档字段修改预演。客户端驱动锁定 `mongodb@7.10.0`，生产主进程按需加载。开发阶段源码 `verify` 29/29，独立与候选包 MongoDB 双拓扑真库均为 11/11。正式发版流程按本轮安排跳过测试与验证。 [0.19.0 操作、限制与验收](PLAN-0.19.0-迭代清单.md) · [0.19.0 发布记录](../RELEASES.md#v0190-mongodb-文档浏览器与单文档修改) · [MongoDB fixture 指南](../../spike/mongodb-fixture/README.md)

## 1. 六项产品决策

| 原问题 | 本轮裁决 | 对用户的影响 |
|---|---|---|
| PG 的 schema 怎么放 | 库下独立一层 | `sales.orders` 和 `audit.orders` 分开定位、编辑、恢复 |
| Redis、MongoDB 如何呈现 | 各自提供专属视图 | 键按类型编辑，文档按路径编辑，保留同一套标签与修改预演 |
| 是否增加驱动 | 接受，按版本引入 | PG 选 `pg` 与 `pg-cursor`，Redis 选 `@redis/client`，MongoDB 选 `mongodb`。见第 8 节的体积与比较 |
| 是否默认只读 | 三个新引擎均开启 | 新建、粘贴 URI、新导入和复制的新连接均从只读开始。修改现有配置尊重已明确保存的选择。MySQL 不变 |
| 如何做导入导出 | PG 首版只导出已加载结果为 CSV | 三者均不做首版导入、整库导出或脚本执行。Redis、MongoDB 首版只支持复制选中内容 |
| 如何发版 | 每个引擎一个 minor | PostgreSQL 纳入 `0.17.0`，Redis 纳入 `0.18.0`，MongoDB 纳入 `0.19.0` |

**当前授权边界**　以上六项及三个阶段的实施范围已确认。真库写入、建删临时库、发布和覆盖安装按各自授权执行。

### 1.1 首版怎样算能用

| 阶段 | 一次完整操作 | 必须看见的结果 |
|---|---|---|
| 1 · PostgreSQL | 展开库和 schema，选中同名表之一，筛选、排序、改一格并保存 | 预演包含完整目标、原键和参数。独立连接回读只有目标字段变化。另一张同名表原样保留 |
| 2 · Redis | 在指定 DB 按前缀找键，查看类型与剩余时间，修改某个 Hash 字段 | 同键其他字段、键的过期时刻和另一个 DB 的同名键不变。过期或并发变更会阻止写入 |
| 3 · MongoDB | 找到集合，用条件查文档，在树中改一个嵌套字段 | 预演含带类型的 `_id` 和精确路径。回读保留同级字段、数组顺序、数值类型和二进制子类型 |

首次测试连接应返回耗时、服务端版本及脱敏的原生错误码和原因。连接后能区分空对象、无权、加载中、已截断、失联和未加载。查询结果与历史快照只读，修改必须回到已核实的源对象。

**范围依据**　沿用 [PRD](PRD-v1.0.md) 第三章、§5.1、§6.1、§7 和 Q13，以及[竞品路线图](../research/竞品调研与功能路线图.md) §2.3、§3.5。仅做 macOS 简体中文单机客户端。不引入同步、跨源查询、ER 图、定时任务、权限管理、监控、BI、账号、云协作、调试器、插件运行时或其他平台。

### 1.2 参考产品带来的取舍

[DBeaver 对象导航](https://dbeaver.com/docs/dbeaver/Database-Navigator/)把对象层级与打开方式分开，[pgcli](https://github.com/dbcli/pgcli) 提供表列补全。PG 保留完整路径，补全优先当前 schema，同名候选显示限定名。

[Redis Insight](https://github.com/redis/RedisInsight) 按结构浏览键值，并提供不同显示格式。采用键列表、值详情、文本与十六进制切换，排除监控、批量删除与管理控制台。

[Compass 的采样](https://www.mongodb.com/docs/compass/schema/)与[单文档编辑](https://www.mongodb.com/docs/compass/documents/modify/)分别用于字段提示和局部修改。原文视图只读，避免整文档替换。[VS Code Playgrounds](https://www.mongodb.com/docs/mongodb-vscode/playgrounds/) 的查询和聚合编辑值得借鉴，执行入口限定为结构化数据，禁用 JavaScript。

## 2. 能力矩阵

按各引擎首个可用版本标记。**复用**沿用现有行为，**改造**保留入口并适配语义，**新建**增加独立实现，**不支持**在界面和主进程同时关闭。MySQL 列表示应保留的能力。

| 能力 | MySQL 8.0+ | PostgreSQL |
|---|---|---|
| 连接与测试 | 复用 | 改造，单库会话、TLS、SSH |
| 元数据 | 复用 | 新建，系统目录与权限范围 |
| 对象树 | 复用 | 改造，增加 schema 和对象类别 |
| 浏览分页 | 复用 | 改造，表分页、查询游标 |
| 排序 | 复用 | 改造，服务端稳定排序 |
| 筛选 | 复用 | 改造，按类型选操作符并绑定 `$n` |
| 编辑与预演 | 复用 | 改造，单表增改删、事务、`RETURNING` |
| 只读 | 复用 | 新建，PG 语法树规则与只读事务 |
| 取消 | 复用 | 新建，独立管理连接与超时 |
| 导入 | 复用 | 不支持 |
| 导出 | 复用 | 改造，已加载结果 CSV |
| 编辑器 | 复用 | 改造，PG SQL、分句、补全、执行记录 |
| 结构写入与脚本 | 复用 | 不支持，结构只读 |

| 能力 | Redis | MongoDB |
|---|---|---|
| 连接与测试 | 改造，单实例、DB 编号、TLS | 改造，直连、认证库、TLS |
| 元数据 | 新建，类型、长度、过期时间 | 新建，集合、索引、字段推断 |
| 对象树 | 新建，DB 与键空间 | 新建，库与集合 |
| 浏览分页 | 新建，扫描游标、类型分段 | 新建，服务端游标 |
| 排序 | 新建，仅当前已加载键，ZSet 按分值 | 新建，服务端排序 |
| 筛选 | 新建，`MATCH`、类型、已加载项 | 新建，带 BSON 类型的 MQL |
| 编辑与预演 | 新建，单键命令 | 新建，单文档路径补丁 |
| 只读 | 新建，命令及参数白名单 | 新建，操作与嵌套表达式白名单 |
| 取消 | 新建，停止续取、断开在途请求 | 新建，终止请求、关闭游标 |
| 导入 | 不支持 | 不支持 |
| 导出 | 不支持 | 不支持 |
| 编辑器 | 新建，受限只读命令与分类型值编辑 | 新建，查询条件、聚合管道与文档树 |
| SQL、表设计器及 SQL 脚本 | 不支持 | 不支持 |

**引擎语义决定的边界**　PG 单连接没有跨库 `USE`、通用 `insertId` 或 MySQL 式 `SHOW CREATE`。Redis 没有关系表、键空间全局有序分页、事务执行错误后的整批回滚或通用查询中断。MongoDB 集合没有必备的固定列结构，单机部署没有多文档事务。Redis、MongoDB 都没有本产品关系型 SQL 方言。

**产品主动限定的边界**　PG 首版不开 DDL、表设计器和任意脚本。Redis 首版不开 Cluster、Sentinel、订阅和阻塞命令。MongoDB 首版不开分片路由、拓扑自动发现、多文档提交和脚本。Redis、MongoDB 首版均不开放 SSH，选择带隧道的配置必须明确拒绝，禁止静默直连。文件传输范围按第 7 节执行。

## 3. 现有实现逐项核对

以下链接指向当前实现，右列是拟做的改动。现有版本仅 MySQL 可用，离线反例说明直接开放新类型会出现的问题。

| 位置 | `0.16.0` 事实 | 处理 |
|---|---|---|
| [core-connection](../../packages/core-connection/src/index.ts) | 四种 `DbType` 和端口已在，`SUPPORTED_TYPES` 只含 MySQL。Redis 仅免用户名，仍检查密码。`parseMysqlUrl` 只识别 mysql、mariadb | 每阶段只新增一个可用类型。按类型解析 URI、校验认证与专有字段，测试连接和保存都检查支持范围 |
| [core-sql-guard](../../packages/core-sql-guard/src/index.ts) | `Dialect` 已含 PG，`STATEMENT_WHITELIST`、`SAFE_SET_VARS`、`normalizeBlankInsert`、`CHARSET_SET`、`ADMIN_DDL_FORMS` 仍共享 MySQL 规则 | 解析前分方言。分类、只读、危险分级、来源、DML 与 DDL 分别路由。非 SQL 走各自规则 |
| [session-registry](../../apps/desktop/src/main/session-registry.ts) | 工厂固定 `new MySqlDriver`。`DriverLike` 有 13 个方法、2 个只读属性。查询和保存共 5 次传入 `'mysql'`，另有 `USE`、事务、保活、错误码、`quoteDb`、开表 SQL | 保留一份注册表。工厂、会话生命周期和按引擎分组的接口见第 4 节 |
| [core-sql-ident](../../packages/core-sql-ident/src/index.ts) | 反引号、64 长度判断、字符串按点切分、`insertTemplate` 使用问号 | 保留 MySQL 默认行为。PG 逐段双引号、按字节检查，模板与绑定共用方言 |
| [core-driver-mysql](../../packages/core-driver-mysql/src/index.ts) | R10 参数、`orgTable/schema/orgName`、预取 SSH channel、管理连接、六条 `information_schema` 查询、六类 `SHOW CREATE` 列名映射 | 全部留在 MySQL 适配器。其他引擎分别提供原始值、来源、目录、取消与清理 |
| [core-mutation](../../packages/core-mutation/src/index.ts) | 定位键、原值比较、反引号、`?`、`expect: 'one'` 与 `interpretResult` 相连 | 关系型复用变更意图和定位判定，按方言生成语句与计数。Redis、MongoDB 各自生成操作计划 |
| [core-filter](../../packages/core-filter/src/index.ts) | `operatorsForColumn` 识别 MySQL 类型，`buildWhere` 输出 SQL、参数、预览 | PG 复用条件模型，按列类型和参数起点编译。Redis 原生扫描参数，MongoDB 生成带类型的查询对象 |
| [core-schema-cache](../../packages/core-schema-cache/src/index.ts) | `DatabaseMeta.tables`、`TableMeta.columns`、六类 `ObjectKind`。版本严格等于 1 才读，TTL 为 7 天 | 保留旧文件和读写器。新增引擎独立目录结构，分引擎、分目标隔离缓存 |
| [core-ipc-codec](../../packages/core-ipc-codec/src/index.ts) | 六种物理类型。`encodeColumnar` 重新推断类型，`isNumericDataType` 已识别 `numeric`，可能转 `F64` | 在驱动解析和列编码两处保真。为新列指定编码策略，不能只给 `ColumnDescriptor.typeCode` 赋值 |
| [core-tree-view](../../packages/core-tree-view/src/index.ts) | `group → connection → database → kind → object`，标签和排序固定 | 共用展平、选择、展开和搜索。每引擎构造自己的子树、键与操作 |
| [workers](../../apps/desktop/src/main/workers) 与 [core-import](../../packages/core-import/src/runtime.cjs) | `worker-connection.cjs` 直接加载 `mysql2/promise` 并重复 R10。导出用 MySQL 流，脚本识别反引号、`#`、`-- `、`/*!` 和 INSERT 合并 | 任务入口按能力选择，首版 PG 快照导出全程离线。MySQL 文件解析、脚本与事务实现保持隔离 |
| [ConnectionEditor](../../apps/desktop/renderer/src/connection/ConnectionEditor.tsx)、[backend](../../apps/desktop/renderer/src/backend.ts)、[resultMessage](../../apps/desktop/renderer/src/editor/resultMessage.ts)、[editability](../../apps/desktop/renderer/src/workspace/editability.ts) | 三种类型置灰，URL 种子固定 MySQL。真实与演示后端共用接口。回执依赖 `matched/changed`，编辑依赖 `isEditable` | 同步入口、两套后端、结果文案和禁用原因。演示每次返回新对象，包括嵌套变更，不用演示回执证明写入 |

**会话里的五个方言调用**　`statementKindOf`、`checkReadOnly`、`extractSingleTable`、`checkMutationStatement`、`checkDdlStatement` 全部改从连接取方言。`quoteDb` 随标识符策略走，`isQueryInterrupted` 随错误分类走，不能只改查询入口。

**MySQL 保真基线**　主驱动与联网 worker 继续对齐 R10。开启 `supportBigNumbers`、`bigNumberStrings`、`dateStrings`、`jsonStrings`、`rowsAsArray`，关闭 `decimalNumbers`、`multipleStatements`，保留 `timezone: 'local'`。新增驱动单独验证对应语义。

**另有四条不能遗漏的调用路径。**

**连接目标**　[欢迎页](../../apps/desktop/renderer/src/workspace/EmptyState.tsx)也会提前解析 URL。[配置归一化](../../apps/desktop/src/main/connection-store.ts)从 MySQL 默认值起步。[连接包](../../apps/desktop/renderer/src/connection/connectionBundle.ts)按字段导出。三处与[认证目标比较](../../apps/desktop/src/shared/connection-target.ts)一起改，防止新字段丢失或旧凭据串用。

**语句与结果**　[SqlEditorCore](../../apps/desktop/renderer/src/editor/SqlEditorCore.ts) 固定 MySQL。[编辑器分句](../../packages/core-sql-editor/src/index.ts)、[批次续跑](../../apps/desktop/renderer/src/editor/queryBatch.ts)、[App](../../apps/desktop/renderer/src/App.tsx) 的危险分级、[USE 识别](../../apps/desktop/src/shared/sql-database.ts)都要使用执行时的引擎和目标。

**保存与重查**　[占位符展示](../../apps/desktop/renderer/src/grid/fillParams.ts)处理问号，[冲突探测](../../apps/desktop/renderer/src/grid/conflictProbe.ts)用 MySQL 的 `<=>`。[IPC](../../apps/desktop/src/main/ipc-handlers.ts) 还有精确计数和历史落盘，[传输管理器](../../apps/desktop/src/main/transfer-manager.ts)重查固定用 MySQL 守卫。PG 禁止走这些 MySQL 默认分支。

**资源与恢复**　[隧道管理器](../../apps/desktop/src/main/tunnel-manager.ts)从 MySQL 驱动导入句柄类型。[会话快照](../../apps/desktop/renderer/src/workspace/sessionSnapshot.ts)、[浏览历史](../../apps/desktop/renderer/src/workspace/dataNavigation.ts)、列布局、补全、外键、修改中心、查询片段和结果快照都要识别完整对象路径。

### 3.1 可复查的离线反例

在本次仓库直接调用现有函数，解析器为锁文件中的 `node-sql-parser@5.4.0`。未连接数据库。以下是现状和后续必须验证的差异。

| 调用或输入 | 当前实测 | 新实现必须满足 |
|---|---|---|
| `checkReadOnly` 传 `postgresql`，输入 `SELECT * INTO t2 FROM t1`、`SELECT nextval('s')` | 两条都允许 | 两条都拒绝，分别会[创建表](https://www.postgresql.org/docs/current/sql-selectinto.html)和[推进序列](https://www.postgresql.org/docs/current/functions-sequence.html) |
| PG 输入 `SET NAMES utf8mb4` | 解析失败后仍由 MySQL 兜底放行 | 不得命中 MySQL 兜底 |
| `extractSingleTable` 处理 `SELECT * FROM "sales"."Orders"` | 返回 `null`，解析器的 `from[0].db` 是 `sales` | 它表示 schema。优先核对物理来源，不能拿它切数据库 |
| `splitStatements` 处理 `SELECT $$a;b$$ AS s; SELECT 2;` | 错拆为 3 段 | 正确得到 2 段，定位与续跑偏移一致 |
| `checkMutationStatement` 解析带 `RETURNING` 的 PG UPDATE | `IS NOT DISTINCT FROM $3` 解析失败，等值和 `IS NULL` 两种模板可解析 | 用原值是否为 NULL 选择模板，保持参数顺序，不放宽守卫 |
| `encodeColumnar` 输入声明为 `numeric` 的文本 `1.25` | 得到 `F64` | PG 精确数值整列保持 `STR`，覆盖小数尾零、超长小数和大整数 |
| `defaultConnectionConfig` 传三种新类型 | 端口正确，`readOnly` 都为 `false` | 只改变新引擎新连接的默认值，保留存量 MySQL 配置 |

## 4. 公共契约与安全边界

### 4.1 驱动只共享生命周期

**一份注册表，按引擎选择实现。** 在阶段 1 先用真实 MySQL 驱动拆出公共类型和关系型接口。通用类型放在无 Electron、React 和驱动依赖的核心包，注册表保留连接限额、状态推送、排他执行、空闲释放、重连、取消、进度与窗口归属。后两个阶段才增加对应的非 SQL 接口。

| 契约 | 入参和返回 | 责任 |
|---|---|---|
| `DriverFactory` | 已校验配置、当次凭据、TLS 材料、通道工厂 → 对应引擎的驱动 | 仅按已保存类型或测试表单选择，未知、未上线类型拒绝。禁止默认回落 MySQL |
| `SessionDriver` | `connect()` 返回服务端版本、实际目标、耗时和能力。另有 `ping()`、`cancel(operationId)`、`abort()`、`close()` | 内部操作句柄由主进程生成，与窗口的 `queryId/progressId` 关联。后端 PID 留在驱动内。`close` 可重复调用，归还全部资源 |
| `SqlDriver` | 关系目标、SQL、参数、按字段和行接收的观察器 → 结果及命令回执 | 仅 MySQL、PG 使用。包括上下文切换、查询流、事务和关系目录，方言策略供构造器与守卫共用 |
| `RedisDriver` | DB 编号、二进制键、扫描参数或经审核的命令参数向量 → 键页、值片段或命令回执 | 管理 DB 选择、扫描、类型读取、条件修改，不实现表接口 |
| `MongoDriver` | 库、集合、带类型的查询或补丁 → 文档批次、游标或单文档回执 | 管理 BSON、游标、查询与更新，不接受任意方法名或 JavaScript |
| `classifyError` | 原生错误、操作阶段、停止原因 → 分类、原生码、脱敏说明、连接是否可复用、提交是否确定 | 统一展示和资源清理。找不到对象、无权限、超时、客户端取消、服务端中断分别处理 |

原 `DriverLike` 的 `connect`、`cancel`、`close` 与 `abortQuery` 强断能力进入公共层。`query`、`queryRows` 进入 SQL 层。

关系目录接收 `introspect`、`listDatabases`、`getTableInfo`。定义查看 `showCreateObject` 和外键操作 `listForeignKeys`、`listReferencingForeignKeys`、`lookupReferencedValues` 按能力开放。PG 不生成伪造的 `SHOW CREATE` 原文。

`serverVersion` 作为建连结果返回。`connectionId` 区分配置 ID 与服务端句柄。把 `TunnelHandle` 从 MySQL 类型中移出，生产、测试和重连使用同一工厂。在引擎判别后调用窄接口，避免 `as unknown as DriverLike`、空实现和跨引擎可选方法堆积。

### 4.2 方言与回执不能混用

| 参数 | MySQL 保留 | PostgreSQL |
|---|---|---|
| 方言与语句 | `mysql`，现有语法树及封闭兜底 | `postgresql`，独立语法树白名单 |
| 参数与标识符 | `?`、反引号、现有长度规则 | `$1..$n`，双引号逐段转义，默认 63 字节 |
| 选库与保活 | `USE` 与手写选库跟踪，`SELECT 1` | 切库重新建连，schema 限定，`SELECT 1` |
| 事务 | 表修改沿用 `START TRANSACTION / COMMIT / ROLLBACK`。既有 DDL 隐式提交提示不变 | 同一物理会话 `BEGIN / COMMIT / ROLLBACK`。只读查询用 `BEGIN READ ONLY` |
| 取消 | 独立连接 `KILL QUERY`，保留停止超时强断 | 独立连接 `pg_cancel_backend`、会话超时、必要时断开 |
| 写入计数 | `affectedRows` 与 `info` 区分匹配数、变化数，缺信息中性显示 | `command`、可空 `rowCount` 与返回行数分别记录 |
| 回填 | 原 `insertId` | `RETURNING` 返回带类型的单键、复合键和必要生成列 |

| 参数 | Redis | MongoDB |
|---|---|---|
| 方言、参数与名字 | 命令枚举和独立字节参数，键不走 SQL 转义 | MQL 与 BSON 值，库、集合和字段路径结构化传递 |
| 选库与保活 | 会话内 `SELECT n`，`PING` | 客户端选择 `db(name)` 与集合句柄，`ping` |
| 一次提交 | 同一连接，`WATCH` 校验后一次 `EXEC`，不承诺回滚 | 单文档 `updateOne`，无跨文档原子承诺 |
| 取消 | 不再拉取下一页，必要时销毁当前连接 | 中断当前请求并关闭游标，服务端 `maxTimeMS` 兜底 |
| 回执与回填 | 按命令返回状态、数量、分值或 Stream ID，不能一律解释为行数 | `acknowledged / matchedCount / modifiedCount`，保留原始 `_id`，禁用 upsert |

**错误映射**　同一原生码可能表示多种原因。先核对是否有对应的在途句柄及停止请求，保留可诊断的原生码。写请求已送达且确认丢失时统一显示「结果未知，请先回读」，禁止自动重放。

| 引擎 | 断线与对象不存在 | 中断与其他结果 |
|---|---|---|
| MySQL | 保留 `CONNECTION_LOST_CODES`、`MISSING_OBJECT_CODES` 和现有明确文案判断 | `ER_QUERY_INTERRUPTED / 1317` 或提前返回结合本地取消状态判定 |
| PG | [SQLSTATE](https://www.postgresql.org/docs/current/errcodes-appendix.html) 的连接异常类 `08`、服务关闭 `57P01` 等按连接状态判断。`3D000/3F000/42P01/42703` 区分库、schema、表、列 | `57014` 可能是取消或超时。`42501` 是权限问题，不能显示对象不存在 |
| Redis | socket 关闭或重置按断线处理。`TYPE none`、`PTTL -2` 或查询缺失按命令解释 | `WRONGTYPE` 需重读，`NOPERM` 是权限问题。主动断开的操作标记与网络失败分开 |
| MongoDB | 网络错误结合拓扑状态判断。[错误码](https://www.mongodb.com/docs/manual/reference/error-codes/) `26` 表示命名空间不存在，普通空查询不能据此判断集合消失 | `50` 超时，`11601` 中断，驱动取消还需匹配本地信号。`matchedCount=0` 是未匹配 |

### 4.3 配置、凭据和连接生命周期

沿用 `type`、主机、端口、分组、环境标记、只读、超时和 TLS 共用字段。用按 `type` 区分的专有字段保存 schema、DB 编号、认证库等，禁止把它们都塞入 `defaultDatabase`。切换类型时按现有规则只替换原默认端口，清除不适用的选项与临时凭据。

| 引擎 | 新建与粘贴 | 明确的配置规则 |
|---|---|---|
| MySQL | `mysql://`、`mariadb://`，3306 | 保持既有存储、认证和只读默认值 |
| PG | `postgres://`、`postgresql://`，5432 | 用户必填，初始库留空时明确展示使用与用户同名的库。失败时提示填写可连接的库。默认 schema 可空 |
| Redis | `redis://`、`rediss://`，6379 | 无认证、仅密码、ACL 用户名加密码三选一。DB 默认 0，非负整数，服务端拒绝时不得回落到 0 |
| MongoDB | 单主机 `mongodb://`，27017 | 无认证或用户名密码认证。区分浏览库和 `authSource`，有认证时后者缺省取 URI 默认库，再缺省用 `admin` |

仅支持明确列出的 URI 和连接选项。百分号编码按字段解码一次。未知参数、重复冲突参数、多主机、`mongodb+srv` 或不支持的认证方式明确报错，禁止静默丢弃 TLS、认证和目标信息。原始 URI 不进连接文件、历史、错误日志和诊断报告。

**安全默认值**　Redis 与 MongoDB 新建连接默认校验证书链与目标主机名。粘贴 URI 时明示 TLS 模式，未加密须提示风险，无认证必须显式选择，不能用密码为空或密钥服务不可用推断。数据库密码、SSH 密码和私钥口令分别经 `safeStorage` 加密。加密不可用时对应凭据改为手输，临时解密失败时保留旧密文。连接包按层白名单导出，剔除凭据和私钥路径。

更换类型、主机、端口、用户、认证方式、实际认证库、SSH 路由或 TLS 信任配置时重新核对凭据与占用。切换目标前拒绝在途查询、其他窗口和传输占用，处理脏修改、草稿，失效旧缓存与计划。测试连接复用真实工厂，不写入保存配置。

**释放顺序**　保留 20 个活动连接配置的上限、默认空闲 120 分钟、60 秒保活、连续 2 次失败及现有重连节奏。保活避开忙会话，不更新用户活跃时间。重连代次变化后，旧请求不能推送结果或复活连接，旧游标、选库状态和预演全部作废。

每条物理连接使用独立 SSH channel，先等待通道建立再交给驱动。测试、握手失败、取消、空闲、休眠、主动断开和退出均依次停止操作、关闭游标和驱动、释放通道及隧道，再向调用方返回。驱动接管前由工厂兜底，清理错误和原始失败都留脱敏诊断，不吞异常。

### 4.4 主进程预演、执行与取消

**读操作**　主进程从可信连接配置确定引擎和当前权限，按能力检查请求类型、来源窗口、目标和参数。编辑器、开表、历史续跑、计数、预览、传输和直接 IPC 均受约束。用户查询与内部选库、事务、心跳、取消管理命令分开，调用者不能伪造内部标志。

**准备写入**　PG 预演 SQL 原文与绑定值，Redis 预演原命令与参数，MongoDB 预演原操作、过滤器、补丁与选项。新引擎由主进程根据受检语句或结构化意图和最新元数据生成不可变计划，返回逐条原文、参数位置和类型、环境、目标、定位条件、旧值与新值、提交单位及失败影响。二进制用可展开、可核对的无损表示。生产环境及危险操作保留额外确认。

**确认写入**　提交只引用所属窗口的一次性计划。主进程在执行前重新读取在线只读状态，核对目标、连接代次、结构版本与授权范围。更改内容、重连、切目标、切只读、取消、关窗或重复提交都不能沿用旧计划。计划仅驻内存，不把明文凭据或整份数据写入日志。

**处理结果**　只读切换立即约束新请求和尚未发送的操作。在途写入按真实回执报告，不能假定已撤销。提交成功再刷新源对象，刷新失败显示「已提交，刷新失败」。冲突保留草稿和原筛选，显示差异后重新预演。没有确认结果时先回读，禁止自动重试。

**停止操作**　保留 `queryId/progressId` 与发起窗口匹配、收尾退订、历史只记一次。每次执行只发一次，原请求和停止请求都收尾后才能释放会话。区分用户取消、超时、预算截断、断线和正常耗尽。保留现有流式停止 3 秒超时强断及隧道释放，不把发送取消请求当成服务端停止证明。

### 4.5 模型、快照和结果协议

**对象身份**　用引擎、连接 ID、目标版本和以下原始分段组成身份。界面显示名只用于阅读，不能用点号拆分或取当前下拉框反推来源。节点键沿用 MySQL 原值，新引擎按段无歧义编码。

| 引擎 | 独立模型与路径 | 树与内容区 |
|---|---|---|
| MySQL | 继续使用 `DatabaseMeta → TableMeta → ColumnMeta` | 保留原树、网格和键 |
| PG | `PgDatabase → PgSchema → PgObject`，关系对象才带列和键。身份含库、schema、类别、对象名，重载函数再含签名 | 每个 schema 下按类别展开。只有关系对象适配为网格列 |
| Redis | `RedisDb → KeyPage → KeyRef`，身份为 DB 编号和原始 key 字节，类型、长度、TTL 是可变属性 | 树止于 DB，键列表与值详情独立。前缀只作筛选 |
| MongoDB | `MongoDatabase → CollectionRef → DocumentRef`，文档按 BSON 类型和值标识 `_id`，另有推断字段列表 | 树止于集合，文档列表与详情树联动 |

**结构快照**　MySQL 继续读写原 `schema-cache/<connId>.json`，保留 `SCHEMA_CACHE_VERSION = 1`、原字段与 TTL。旧快照缺可选字段可加载，过期可展示、后台刷新，提交前必须取活结构。不得全局升版本让旧文件被 `load()` 当成不兼容。

PG 按连接、目标和库单独保存带 `engine/version/capturedAt` 的目录快照，按 schema 增量刷新。Redis 只记 DB 与展开偏好。MongoDB 只缓存库、集合、索引等目录，推断信息限当前窗口。磁盘不保存 key 集合、值、文档、游标或待提交补丁。

**工作区恢复**　保留 `CONNECTIONS_VERSION = 1` 及旧会话、展开记忆的读取路径。仅旧版连接文件缺少类型时沿用 MySQL 默认值。未知类型不能自动连接。旧条目只在匹配已知 MySQL 连接时恢复，不能按当前引擎重新解释。新条目带引擎和完整路径，连接删除、目标不符或版本未知时只跳过对应项。更换目标时清除其旧身份，保留其他连接和未保存草稿。恢复只还原位置，不执行旧命令。

**结果协议**　继续使用列式 `ArrayBuffer`。区分物理编码和逻辑类型，保留 `NULL / F64 / BOOL / STR / DATE / BIN` 的现有编号和读取语义。对新引擎指定保真策略，列附引擎类型、来源和必要子类型，禁止整集 JSON 化。渲染层沿用虚拟行、列和按需解码，滚动热路径不解析文档、不新建行对象。

| 来源 | 物理编码与保真要求 |
|---|---|
| MySQL | 原 R10 与列式逻辑不变。NULL、空串、空二进制、超安全整数和微秒实测必须继续通过 |
| PG | `int2/int4` 用 `F64`，布尔用 `BOOL`，`bytea` 用 `BIN`。`int8/numeric`、时间、数组、JSON、UUID、枚举等保留服务端文本并附 OID。NULL 独立标记 |
| Redis | key、value、field、member 都保留 `BIN`，文本仅是可逆显示。序列 ID、游标和可能超精度的整数按原文存。空字节与不存在分开 |
| MongoDB | 主进程持有源文档的带类型 BSON `_id` 及集合身份。列表返回列式显示值、逐格 BSON 类型码、缺失位图及文档句柄。详情经句柄按需读取，返回 Canonical Extended JSON |

[单结果预算](../../apps/desktop/src/main/result-budget.ts)继续限制 20 万行、64 MiB 估算值，新增流式路径在保留每行前累计字节，首行超限也不强留。[窗口预算](../../apps/desktop/renderer/src/workspace/resultMemory.ts)仍为 256 MiB，新增载荷和类型标记一起计量，按对象身份去重。保护当前、固定、加载中、编辑中结果和快照，优先释放最久未用的后台数据。已释放结果不自动重跑。

## 5. 阶段 1 PostgreSQL

### 5.1 连接、选库和 TLS

**一个配置同时只保留一个活动数据库。** 首次连到明示的初始库，列出有 `CONNECT` 权限且允许连接的数据库。展开当前库才取 schema 和对象，其他库提供「切换到此库」。切库前完成在途操作和脏数据保护，重新建立目标库的业务、管理连接并核对 `current_database()`。失败时保留原标签、提示实际连接状态，绝不把请求送回旧库。

切 schema 不换库。浏览、筛选、回查、外键、保存以及编辑器中的基础关系一律使用 `"schema"."table"`。查询事务设置 `SET LOCAL search_path TO pg_catalog, pg_temp`，所选 schema 单独核对 `USAGE` 并用于补全。 [PostgreSQL 的命名空间规则](https://www.postgresql.org/docs/current/ddl-schemas.html)

**TLS 模式**　默认 `verify-full`，校验证书链和原目标主机名。`verify-ca` 只验链，提示不校验主机名。`require` 仅要求加密，未验证身份须显著警示。`disable` 明示明文。首版不做 `allow/prefer` 自动降级。CA、客户端证书和私钥在保存前校验，失败不降级。

按[证书校验语义](https://www.postgresql.org/docs/current/libpq-ssl.html)分别配置证书链与主机名检查。不能用一个 `rejectUnauthorized` 布尔值表示四种模式。统一解析 URI 与表单后只向驱动交一套显式配置，防止 [pg 的 URI 选项覆盖 SSL 对象](https://node-postgres.com/features/ssl)。

SSH 复用现有 `forwardOut`，先验证 PG 所需 socket 接口、TLS 主机名和两条独立 channel。不得把 mysql2 的 `streamFactory` 直接塞给 `pg`，不得另开本地监听端口。直连、隧道、隧道加 TLS、管理连接建连失败和取消后复用都列为阶段 1 验收项。

### 5.2 目录与网格

**元数据**　以 [`pg_catalog`](https://www.postgresql.org/docs/current/catalog-pg-class.html) 为主，按对象权限过滤。`pg_database/pg_namespace` 定位库和 schema，`pg_class/pg_attribute/pg_type` 取关系、列和类型，`pg_constraint/pg_index` 取主键、唯一键和双向外键，`pg_proc/pg_trigger/pg_extension` 补对象。`information_schema` 只用于标准字段补充及独立回读。权限不足显示不可见范围。

**树节点**　库下独立列扩展并显示所属 schema。schema 下分别列普通表、分区表及其分区、视图、物化视图、序列、类型、域、函数、过程。触发器跟所属表，重载函数按签名区分。视图和物化视图可浏览，其余非表对象查看属性或[重建定义](https://www.postgresql.org/docs/current/functions-info.html)，清楚标注来源，不伪称建表原文。

**可写范围**　首版只开放可稳定定位的普通表。视图、物化视图、分区关系、传统继承关系和无可靠定位键的表只读。沿用 `isEditable()` 入口，PG 目录提供完整键组。优先主键，次选[有效且唯一的索引](https://www.postgresql.org/docs/current/catalog-pg-index.html)，排除部分索引、表达式、可空键、延迟唯一性和非键 INCLUDE 列。复合键缺一列即拒绝，禁止用 `ctid` 或显示行号。

**浏览**　表默认 3,000 行，额外取 1 行判断能否续取。服务端按选定列排序，有可靠键时补齐键作稳定次序。没有稳定次序时标注页间可能变化。表总量仅展示估算，筛选后不借用全表估算，不自动 `COUNT(*)`。首次加载、重查和切换筛选共用同一目标与生效参数。

**筛选**　复用 `FilterModel`、草稿、生效条件和计数判据。PG 根据类型提供相等、范围、NULL、列表和文本匹配，无法证明语义的操作符不展示。字段、方向、运算符从可信元数据和枚举选择，值从 `$1` 起连续编号，分页参数接在筛选参数之后。保持空串、字面量 NULL 和数据库 NULL 的区别。

### 5.3 SQL 编辑、只读与来源

[标识符](https://www.postgresql.org/docs/current/sql-syntax-lexical.html)按 UTF-8 字节数与服务端 `max_identifier_length` 校验，默认 63 字节，拒绝截断。目录名保留原始大小写，内含双引号时加倍。未加引号的 SQL 名称遵循 PG 小写折叠。限定名按原始分段传入 `core-sql-ident`，名字内的点号不可再切。

**编辑器**　沿用单个 CodeMirror 延迟块中的 PG 方言、当前 schema 表列补全、选中执行、执行全部、停止、文件草稿和失败定位。分句处理 `$$`、`$tag$`、`E'…'`、双引号、无需空白的 `--`、嵌套块注释和 `$n`。不能套用 MySQL 的 `#`、反引号和反斜杠规则。未适配的格式化、诊断、计划图和模板关闭。

**执行入口**　整批先拆分、逐句解析并校验，任何不支持项使全批零发送。通过后按原句串行执行，单句只发送一次。首版支持可证明只读的查询，以及可写连接显式预演后的单目标简单 `INSERT/UPDATE/DELETE`。编辑器写入要求 schema 限定，更新与删除须有明确条件。拒绝手动事务、任意 DDL、脚本导入和用户自写的 `RETURNING`。查询结果始终只读。

**手写 DML**　只允许单行 `VALUES` 插入、为明确列赋字面值的更新和带条件的删除。过滤条件限已支持的字段比较和逻辑组合，拒绝嵌套写入、联表写、函数副作用和未识别节点。逐句展示原文和目标，提示可能影响多行。网格的单行回填由主进程生成 `RETURNING`。

**只读白名单**　递归核对 SELECT、只读 CTE、子查询、集合分支与表达式。仅放行支持的节点、内置操作和核准的纯函数、有限的 `SHOW` 配置项。拒绝数据修改 CTE、`SELECT INTO`、行锁、`nextval/setval`、未知函数、`COPY`、`CALL/DO`、任意 `SET` 和 `EXPLAIN ANALYZE`。查询在同一连接的[只读事务](https://www.postgresql.org/docs/current/sql-set-transaction.html)内运行，服务端最小权限作为补充。

**失败策略**　首版用户 SQL 解析失败直接拒绝。仅在解析失败后才可评估新增的封闭语法兜底，必须整串锚定、拒绝多语句和 `/*!` 可执行注释，并为每个模板建立反例。已解析而策略拒绝的语句永不走文本放行。内部目录查询使用固定参数化模板，不能通过用户入口冒充。

**物理来源**　从[结果字段](https://www.postgresql.org/docs/current/protocol-message-formats.html)的 `tableID/columnID` 与当前数据库目录反查真实 schema、表和列。保留同名列下标。表达式、跨表、来源为 0 或键不全时关闭源行定位，禁止用别名猜。历史、补全、快照、失败续跑均使用执行时的库与 schema。续跑只处理原批次未确定成功的部分，写入结果未知时先核实。

### 5.4 保真、写入、取消

**逐批接收**　用 [`pg-cursor`](https://node-postgres.com/apis/cursor) 在原连接上按需读取，`rowMode: 'array'` 保留重名列，在单次查询配置[类型解析器](https://node-postgres.com/features/types)，不改进程级默认值。拿到字段后再接收行，零行结果也有列。符合预算时沿用 128、512、2,048 行只读预览，最终结果替换预览。超限停止取数并关闭游标，禁用先全取再切。

`numeric/int8` 不经 JS Number。日期、时间、`timestamp/timestamptz` 不经毫秒精度的 JS Date，保留服务端输出及会话时区。[带时区时间](https://www.postgresql.org/docs/current/datatype-datetime.html)不保留原始输入时区。[`jsonb`](https://www.postgresql.org/docs/current/datatype-json.html) 保留服务端返回的数值文本，不承诺恢复输入空格、键序或重复键。数组保留维度、转义和 NULL 元素，`bytea` 保留原字节。无法无损反向绑定或比较的类型只读。

**网格预演示例**　目标为测试连接的 `shop` 库。改动只涉及 `sales.Orders` 中一个备注字段。

```sql
UPDATE "sales"."Orders"
SET "note" = $1
WHERE "id" = $2 AND "note" = $3
RETURNING "id"
```

| 绑定 | 类型 | 值 |
|---|---|---|
| `$1` | text，新值 | 已核对 |
| `$2` | int8，原键 | `9007199254740993` |
| `$3` | text，旧值 | 待核对 |

原值为 NULL 时用 `IS NULL`，不占参数。变更键值也按原键定位，未修改列不进入 SET。新增只传显式赋值列，使用 [`RETURNING`](https://www.postgresql.org/docs/current/sql-insert.html) 回填生成键。无显式赋值且当前解析器不能校验的空插入不发送。删除按原完整键预演并再次确认。

一轮网格保存使用单事务，逐条检查 `expect: 'one'`。0 行表示未命中或被触发器抑制，提示回读。大于 1 行表示定位失效，均回滚整轮。提交确认前不回填成功状态。编辑器批次按句记录已提交和未执行项，不能承诺整批回滚。

**回执纠偏**　[PG UPDATE](https://www.postgresql.org/docs/current/sql-update.html) 会统计值未变的更新，触发器也可能抑制操作。[`pg.Result.rowCount`](https://node-postgres.com/apis/result) 来自命令标签，可能为空。显示「已更新 N 行」，不显示「值发生变化 N 行」。`RETURNING` 的返回行数另列，缺计数时显示命令状态，不能虚构 0 行。

**取消**　业务连接握手后保存可信后端 PID，独立管理连接参数化调用 [`pg_cancel_backend($1)`](https://www.postgresql.org/docs/current/functions-admin.html)。管理连接同目标、同 TLS 策略，PID 不从渲染层接收。以[会话级 `statement_timeout`](https://www.postgresql.org/docs/current/runtime-config-client.html) 兜底，首版建议 30 秒，若服务器已有更短的正超时则沿用。游标分批取数另核对客户端截止时间，不能把单次服务端超时当作整次取数的总时限。不修改服务器全局配置。

取消发生在取数间隙时直接关游标，在途时等待中断、游标关闭、事务回滚及管理请求结束。管理连接无权限或超时且原操作未停，按停止超时规则断开并释放。连接代次不符、操作已结束或状态不明均不得向其他会话补发取消。

## 6. Redis 与 MongoDB 工作区

### 6.1 阶段 2 Redis 键浏览器

**接入范围**　单实例直连，支持 TLS 和 ACL 认证。展示连接、[逻辑 DB](https://redis.io/docs/latest/commands/select/)、键列表与值详情。[v0.20.0 目录约定](req-0.20.0-connections.md#r1-redis-逻辑库)允许驱动在正式连接时只读一次固定的 `CONFIG GET databases`。自动发现受限时按手填总数或已访问记录展示，始终可输入 DB 编号。通用命令仍拒绝 `CONFIG`。切换时将 `SELECT n` 与后续操作放进同一串行区，重连后重选。Cluster 仅有 DB 0，首版检测到集群或重定向即提示不支持。

**找键**　使用 [`SCAN cursor MATCH pattern COUNT 100`](https://redis.io/docs/latest/commands/scan/)，可选 `TYPE`。前缀搜索默认转义模式字符，显式模式搜索才解释通配符。禁止 `KEYS`、启动即全扫描、自动精确计数和自动拉取所有值。键名以原始字节去重并显示类型和 [`PTTL`](https://redis.io/docs/latest/commands/pttl/)，`-1` 表示永久，`-2` 表示已不存在。

游标作为不透明值传递，只有返回 0 才结束。非零空页提供「继续扫描」。保留已加载范围内的去重记录，切换 DB、模式、类型或重连时清空。扫描期间键可能增删，不提供总页数或快照承诺。列头明确「仅排序已加载的键」，本地筛选同样标范围，ZSet 分值顺序由服务端提供。

| 类型 | 限量读取 | 首版可预演的最小动作 |
|---|---|---|
| String | `STRLEN`、`GETRANGE`，文本或十六进制 | 完整小值用 `SET key value XX KEEPTTL`，保留到期时刻 |
| Hash | `HLEN`、`HSCAN`，按字段查看 | `HSET` 一字段。单独设置了[字段过期时间](https://redis.io/docs/latest/manual/data-types/hashes/)或无法核实其状态时禁止覆盖 |
| List | `LLEN`、有界 `LRANGE` | `LSET` 只改一个下标，核对原长度及该位置旧值 |
| Set | `SCARD`、`SSCAN` | `SADD` 或 `SREM` 一个成员，不把改名伪装成单操作 |
| ZSet | `ZCARD`、`ZSCAN` 或限量 `ZRANGE WITHSCORES` | `ZADD XX CH` 调整一个既有成员的分值 |
| Stream | `XLEN`、[`XRANGE`](https://redis.io/docs/latest/commands/xrange/) 按最后一个 ID 的开区间续取 | [`XADD NOMKSTREAM`](https://redis.io/docs/latest/commands/xadd/) 追加一条并返回新 ID，既有条目只读 |

**读取预算**　建议每次只请求一页，集合每页目标 100 项，String 每片 64 KiB，单页可见数据上限 4 MiB，单值完整编辑上限 1 MiB。超过上限只读、明确截断，禁止把预览片段当完整值写回。完整载荷仍计入第 4 节的累计预算。

`COUNT` 只提示服务端工作量，紧凑集合可能整批返回，单成员也可能很大。先查长度，能分段则分段，只有少量可见键才批取属性。不开放 `HGETALL`、`SMEMBERS`、无界范围、全量取值等捷径。区分驱动收到的单回复峰值与应用保留预算，真机压测超大单回复，无法保证受控的读取方式不开放。

**命令守卫**　命令面板仅开放无参 `PING`、单键 `TYPE`、`EXISTS`、`PTTL`、上表的长度与有界读取命令、`SCAN`、单成员 `SISMEMBER` 和 `ZSCORE`。按命令校验参数个数、参数类型、游标、选项和键字节。扫描 `COUNT` 与范围读取最多请求 100 项，`GETRANGE` 最多请求 64 KiB，拒绝无界区间与未知选项。

内部认证、切库、旧值核对和事务控制命令不对用户开放。检查单个 Hash 字段等无法在命令中限定返回字节的操作前，先核对长度与剩余预算，超限禁止编辑。

拒绝脚本、函数、任意事务、管理命令、带写入选项的命令、多命令粘贴和所有阻塞、订阅请求，包括 `BLPOP`、`XREAD BLOCK`、`SUBSCRIBE`、`MONITOR`。可写连接也只能通过类型编辑器发起受控写入。禁用[离线命令排队](https://redis.io/docs/latest/develop/clients/nodejs/produsage/)和驱动自行重连重发。

### 6.2 Redis 预演与失败语义

以 DB 3 的 `order:42` 为例，用户把一个无字段 TTL 的 `status` 从 `open` 改成 `paid`。预演时展示命令及完整参数边界，二进制逐参数展示十六进制。确认后才在同一个已选 DB 的连接执行，禁止用户思考期间一直占用 `WATCH`。

```text
WATCH order:42
TYPE order:42
PEXPIRETIME order:42
HGET order:42 status
HPTTL order:42 FIELDS 1 status
MULTI
HSET order:42 status paid
EXEC
```

核对类型、[绝对过期时刻](https://redis.io/docs/latest/commands/pexpiretime/)、字段存在性、旧值及字段 TTL 后才进入 `MULTI`。不一致先 `UNWATCH` 并返回冲突。键过期或并发修改导致 [`EXEC` 返回空值](https://redis.io/docs/latest/commands/exec/)或驱动报告 [`WatchError`](https://redis.io/docs/latest/develop/clients/nodejs/transpipe/) 时，按冲突处理，不重试。

发生异常时清理监视或事务状态，无法确认清理成功就关闭连接。示例按 Redis 7.4 的 [`HPTTL`](https://redis.io/docs/latest/commands/hpttl/) 能力验收。

一次确认只操作一个键的一项变更。[Redis 事务](https://redis.io/docs/latest/develop/using-commands/transactions/)没有执行失败后回滚的能力。逐项检查 `EXEC` 里的回复，[`HSET` 返回 0](https://redis.io/docs/latest/commands/hset/) 也可能已更新既有字段，必须按命令判读并回读。更改键 TTL 是独立预演，允许正时长 `PEXPIRE` 或 `PERSIST`，禁止以非正时长隐式删键。移除最后一个成员需提示键会消失并再次确认。

**停止**　停止扫描或分片时不再发送下一条命令，尚在等待回复时销毁该操作持有的连接，清除 DB 选择、监视与游标状态。显示「已停止读取」或「连接已断开」，不能承诺服务器撤销已收命令。[`CLIENT UNBLOCK`](https://redis.io/docs/latest/commands/client-unblock/) 仅适用部分阻塞场景。`EXEC` 发出后丢失回执标为未知，尤其不能重发追加命令。

### 6.3 阶段 3 MongoDB 文档浏览器

**接入范围**　支持单机和副本集单节点[直连](https://www.mongodb.com/docs/manual/reference/connection-string-options/)，首版业务请求仅发往单机或副本集主节点。若直连目标为从节点或发生降级，显示目标角色并暂停操作，禁止自动转发到其他节点。显式限制连接池，关闭驱动自动重试读写。按权限列出数据库、集合、视图和索引。视图、使用投影或聚合的结果、无法确认集合或文档身份的结果均只读。

**动态结构**　首批最多抽取已加载的 100 份文档，汇总字段路径、出现次数和 BSON 类型，标明「推断，来自已加载的 N 份文档」。空集合可正常打开。新增字段按需展开，不因样本缺少某字段就禁止查询。推断不生成 DDL、约束或写入类型。

**列表与详情**　默认展示 `_id` 和少量用户选定路径。混合类型逐格显示，数组和对象以摘要展开。选中可定位的源文档后按原始 `_id` 读取详情，打开树编辑前核对当前值。详情按 4 MiB 原始 BSON 限量并展示只读的 [Canonical Extended JSON](https://www.mongodb.com/docs/manual/reference/mongodb-extended-json/)，字段修改在带类型的控件中完成。

[BSON](https://www.mongodb.com/docs/drivers/node/current/data-formats/bson/) 由驱动保留原始类型。ObjectId 与同形字符串分开，Long 与 Decimal128 用精确文本或原始字节，Binary 保留 subtype 和空字节，ISODate 对应 BSON Date 的时间点与毫秒精度。缺失、null、空串、空对象、空数组和空二进制分别表示。超安全范围数值禁止先经过普通 JSON 数字或 JS Number。

**查询与分页**　提供条件、投影、排序和聚合管道输入。条件构造器按路径和显式类型生成 MQL，文本输入只接受合法数据结构与受支持的 Extended JSON，不解释 shell 调用。普通浏览按 `_id` 排序，用户排序末尾补 `_id` 消除同值歧义。聚合以用户管道为准，不向改变形状的阶段后擅加排序。

主进程持有[游标](https://www.mongodb.com/docs/drivers/node/current/crud/query/cursor/)，逐份计量，每页最多 100 份文档或 24 MiB 原始 BSON。超过单页预算的下一份文档留给下一页。上一页仅回看缓存。深页不靠不断增加 [`skip`](https://www.mongodb.com/docs/manual/reference/method/cursor.skip/) 实现。换条件、切目标、关标签、空闲回收时关游标。失效后提示重新查询，不冒充连续快照。采用 `maxTimeMS` 和有限批次，不调用全量 `toArray()`。

**主进程守卫**　按操作、请求字段和嵌套节点逐层校验，不暴露任意 `runCommand`。查询只开放 `find` 与受限 `aggregate`。过滤允许带类型的相等、比较、有限列表、存在性和逻辑组合。投影只开放字段选择，排序方向只接受 `1/-1`。聚合首版仅开放 `$match`、字段选择型 `$project`、`$sort`、有界 `$limit` 及简单 `$group` 计数和数值汇总。

拒绝 `$out`、[`$merge`](https://www.mongodb.com/docs/manual/reference/operator/aggregation/merge/)、`$where`、`$function`、`$accumulator`、未知嵌套操作符和任意子管道。禁用 JS 求值、自定义函数、自由更新表达式、隐式 upsert 与批量写入。内部生成的乐观并发检查只供保存流程使用。

### 6.4 MongoDB 预演与失败语义

一次只提交一份源文档，要求原始带类型 `_id`。同文档最多 32 处已有标量叶子的修改合成一次 [`updateOne`](https://www.mongodb.com/docs/manual/reference/method/db.collection.updateone/) 与 [`$set`](https://www.mongodb.com/docs/manual/reference/operator/update/set/)。以下示例在 `shop.orders` 中只改 `delivery.city`，展示预演内容，实际由驱动传入 BSON。

```json
{
  "operation": "updateOne",
  "filter": {
    "_id": { "$oid": "64b000000000000000000042" },
    "$expr": {
      "$and": [
        { "$eq": [{ "$type": "$delivery" }, "object"] },
        { "$eq": [{ "$type": "$delivery.city" }, "string"] },
        { "$eq": ["$delivery.city", { "$literal": "杭州" }] }
      ]
    }
  },
  "update": { "$set": { "delivery.city": "上海" } },
  "options": { "upsert": false, "collation": { "locale": "simple" } }
}
```

按[单文档原子写入](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/)在同一过滤条件内比较旧值、类型和父路径形状。[`$type`](https://www.mongodb.com/docs/manual/reference/operator/aggregation/type/) 区分 missing 与 null，[`$literal`](https://www.mongodb.com/docs/manual/reference/operator/aggregation/literal/) 保护以美元符号开头的字面量。不能用单独一次写前查询替代并发条件。

数组仅支持已有下标的标量或对象叶子，例如 `items.2.qty`。在过滤条件内校验原数组顺序、相关元素类型和值，无法有界地核对时禁用。禁止重排、追加、整体替换数组或父文档，拒绝 `_id`、路径冲突、字段名本身带点或以 `$` 起始等无法无歧义定位的修改。聚合结果不可直接编辑。

`acknowledged=true` 后分开显示匹配数与修改数。匹配 0 则冲突，匹配 1 且修改 0 则显示「值未变化」。只回读原文档，不用列表推断结果。[副本集和分片集群均有事务能力](https://www.mongodb.com/docs/manual/core/transactions/)，单机不支持多文档事务。首版统一采用单文档原子更新，不依赖部署拓扑提供批量回滚。

**草稿恢复**　旧来源失效后，仅在能精确回查原 BSON `_id` 并确认集合 UUID 一致时采用回读。嵌入文档型 `_id` 等不支持自动回查的类型保留草稿。集合身份无法核实、同名集合重建，或相关数组内容或顺序变化时，保留草稿并阻止重新预演。 [回读操作与限制](PLAN-0.19.0-迭代清单.md#操作流程)

**停止**　对在途读取使用驱动支持的 `AbortSignal`，结束时显式 `cursor.close()`，核实后续取数停止。驱动文档注明该能力可能关闭连接，必须测试取消后连接可用性。正在提交的写入丢失确认时返回「结果未知」，不能按读取取消处理。

## 7. 桌面端、传输与兼容

### 7.1 界面与 IPC

**入口**　新引擎由同一支持清单控制新建、编辑、复制、URI 粘贴、配置导入、测试、连接和重连。研发期间使用定向测试输入，未通过阶段验收的类型在发布构建保持置灰。每次仅点亮本阶段引擎，已有 MySQL 连接不重写、不改默认值。

**通道**　沿用 [IPC 契约](../../apps/desktop/README.md#ipc-契约)。同步 [TS 通道与 DTO](../../apps/desktop/src/shared/ipc-channels.ts)、[CJS 通道](../../apps/desktop/src/shared/ipc-channels.cjs)、[主进程处理](../../apps/desktop/src/main/ipc-handlers.ts)、[沙箱预加载](../../apps/desktop/src/preload/preload.cjs)、[渲染层类型](../../apps/desktop/src/shared/renderer-types.ts)和 `backend.ts` 双实现。不要暴露原始驱动或通用执行任意方法的 IPC。

保留旧 `ConnListResult.schemas` 和 `schemaGet` 的 MySQL 数据结构。其他目录按引擎带类型返回。PG 开表传结构化条件和完整目标，主进程重新编译。Redis 与 MongoDB 各有浏览、读取、预演、确认入口。游标、预演与取消句柄校验窗口和连接归属，不能仅凭 ID 跨窗口使用。

**操作一致性**　连接栏、标签、对象树、右键、更多菜单、原生菜单、命令面板、快捷键和文件拖放共用能力判定。界面禁用时说明原因。演示后端返回新引用，真实测试另核对数据库。新引擎首版执行记录只保留当窗上下文，不改 [MySQL 历史库](../../packages/core-history/src/index.ts) schema，不把命令、文档值和凭据混入 SQL 历史。

**保护现有习惯**　数据页 `⌘S` 进入预演，SQL 标签 `⌘S` 保存文件，`⌘R` 仍执行整个 SQL 批次。Redis、MongoDB 只读查询面板不得把保存或执行键误路由到 SQL。`⌘.` 对应当前可停止任务，`⌘W` 遵循焦点和草稿保护。切换、筛选、重载、关闭和修改中心共用已有守卫，批量关闭使用单弹窗占用语义。

执行 [UI 手册](../design/UI-STYLE-GUIDE.md)、[动作目录](ACTION-CATALOG-自动生成.md)和[键盘矩阵](../engineering/T13-键盘矩阵验收清单.md)。保持浅深主题、原生交通灯、内容区不透明与既有令牌。新模态的 Esc、遮罩、取消按钮采用同一关闭策略。更新动作时修改 [action-catalog.ts](../../apps/desktop/src/shared/action-catalog.ts)，再运行 `npm run gen:actions`。

### 7.2 文件传输

**PG 唯一开放路径**　复用[快照选列与分批读取](../../apps/desktop/renderer/src/grid/exportSnapshot.ts)、任务进度和 `utilityProcess`。只导出已完成、已加载的源表页或查询结果，明确显示真实行数、截断范围和是否只选了部分列。排除进行中预览和未提交草稿，禁止自动补行、重连或重执行 SQL。

按原始列下标及本地筛选后的行映射导出，保留同名列。主进程检查窗口、目标、格式、范围、批次偏移和总行数，收到 worker 应答才发送下一批。临时目标完整写入后再交付，取消终止进程，不交付残缺文件。

**单独处理 PG 值**　离线调用现有 [`makeCsvCellWriter`](../../packages/core-export/src/index.ts)，空 `Uint8Array` 和空串都输出空字段，文本 `\N` 与默认 NULL 标记也相同。PG 在 CSV 转义前先做无损表示。NULL 为 `\N`，二进制为 `\x` 加十六进制，空二进制为 `\x`，空串为空字段，普通文本开头的反斜杠额外转义一次。精确数值与时间保持文本。独立读取文件反解对照，不改变 MySQL 格式。

**任务分发**　在 `transfer-manager.ts` 进入 worker 前按引擎、任务种类与范围选处理器，关闭的能力在取凭据前拒绝。PG 快照任务不调用 `connectWorker`。MySQL 原有重查、整库、导入、脚本、ExcelJS 日期、失败重试与批次回执全部保留。禁止在多个 worker 中散布引擎条件。

若以后单独立项，PG 联机传输使用独立连接、流式读写、PG 绑定和分句规则。Redis 需保留键字节、类型、TTL 与部分成功，MongoDB 需保留 BSON 类型及写入策略。三者均不得走 MySQL 的 `DELIMITER`、条件注释、INSERT 合并或事务脚本路径。本轮没有这些实施任务。

## 8. 依赖、体积与桌面打包

### 8.1 选型和体积证据

阶段 0 于 2026-12-14 读取 npm 官方发布元数据及归档，以下是纳入依赖锁前的候选样本。当时只核对选型、兼容性、许可证与样本体积。

阶段 1 锁定 `pg@8.23.1` 与 `pg-cursor@2.22.1`，阶段 2 锁定 `@redis/client@6.4.0`，阶段 3 锁定 `mongodb@7.10.0`。实际传递版本以锁文件为准。 [根依赖声明](../../package.json) · [MongoDB 驱动工作区](../../packages/core-driver-mongodb/package.json) · [依赖锁](../../package-lock.json)

| 驱动样本与直接包许可 | npm 压缩包 / 解包字节 | 决策 |
|---|---|---|
| [pg 8.23.1](https://registry.npmjs.org/pg/8.23.1) · MIT | 28,809 / 102,632 | 采用。纯 JS 客户端，阶段 1 |
| [pg-cursor 2.22.1](https://registry.npmjs.org/pg-cursor/2.22.1) · MIT | 3,657 / 10,322 | 采用。与 pg 配合按批拉取，避免全量物化 |
| [ioredis 6.1.1](https://registry.npmjs.org/ioredis/6.1.1) · MIT | 204,371 / 1,480,019 | 候选比较，未选 |
| [@redis/client 6.4.0](https://registry.npmjs.org/@redis%2Fclient/6.4.0) · MIT | 1,027,189 / 6,203,564 | 采用。只引入核心客户端，阶段 2 |
| [mongodb 7.10.0](https://registry.npmjs.org/mongodb/7.10.0) · Apache-2.0 | 786,541 / 3,568,991 | 采用。通过驱动提供的 BSON 支持处理类型，阶段 3 |

**Redis 取舍**　[ioredis 维护说明](https://github.com/redis/ioredis)建议新项目采用 node-redis。[官方客户端](https://github.com/redis/node-redis)提供字节映射、关闭连接与禁用队列能力。选 `@redis/client`，接受约 4.30 MiB 的额外样本解包量，避免同时引入两套驱动和不需要的扩展模块。

**依赖合计**　按下列固定样本递归汇总必需 `dependencies`，同名同版本去重。优先取 `dist.unpackedSize`，缺失时校对发布归档摘要后加总普通文件大小。未计算可选依赖、可选 peer、已有应用复用、裁剪、签名或 DMG 压缩。所选组合合计 13,562,122 字节，约 12.93 MiB，不能据此宣称安装包增量。

| 组合 | 包数 / 解包字节 | 说明 |
|---|---|---|
| PG 与游标 | 14 / 451,357 | 包含 `pg-protocol` 等。若带上可选 `pg-cloudflare`，该样本为 477,058 字节 |
| ioredis | 7 / 1,691,360 | 仅供比较，不计入所选组合 |
| @redis/client | 1 / 6,203,564 | 样本没有必需子依赖 |
| MongoDB | 12 / 6,907,201 | 包含 `bson`、认证处理和 URI 解析依赖 |

<details>
<summary>复核体积所用的传递依赖样本</summary>

这些版本用于复算阶段 0 的样本体积。逐项核对了 npm 依赖范围、必需的 peer 依赖与 Node 24.0.0 版本范围。生产传递闭包以当前依赖锁为准。

```text
pg
  pgpass@1.0.5 split2@4.1.0 pg-pool@3.14.0 pg-types@2.2.0 pg-int8@1.0.1
  postgres-date@1.0.4 postgres-array@2.0.0 postgres-bytea@1.0.0
  postgres-interval@1.1.0 xtend@4.0.0 pg-protocol@1.16.1 pg-connection-string@2.14.1
ioredis
  debug@4.4.3 ms@2.1.3 denque@2.1.0 redis-errors@1.2.0
  @ioredis/commands@2.4.0 standard-as-callback@2.1.0
mongodb
  bson@7.3.4 @mongodb-js/saslprep@1.5.0 sparse-bitfield@3.0.3 memory-pager@1.0.2
  mongodb-connection-string-url@7.0.2 whatwg-url@14.1.0 tr46@5.0.0
  punycode@2.3.1 webidl-conversions@7.0.0 @types/whatwg-url@13.0.0
  @types/webidl-conversions@7.0.3
```

</details>

**驱动接口实证**　[pg 发布源码](https://raw.githubusercontent.com/brianc/node-postgres/0980cefebe0ae461da8883703be049fe13ca96cf/packages/pg/lib/connection.js)会调用 `stream.setNoDelay` 与 `stream.connect`，SSH channel 需要适配其 socket 生命周期。[pg-cursor 发布源码](https://raw.githubusercontent.com/brianc/node-postgres/0980cefebe0ae461da8883703be049fe13ca96cf/packages/pg-cursor/index.js)的 Promise 读取返回行数组，回调还给出结果对象。使用回调核对字段、零行和重名列，不依赖私有字段或只照文档示例解构。

### 8.2 不可突破的构建预算

以下是阶段 0 按清单遍历和逐文件 gzip 口径只读复算的接入前渲染基线。当前阶段的生产产物需单独执行构建门禁。 [构建预算脚本](../../scripts/check-bundle.mjs) · [0.16.0 验收记录](PLAN-0.16.0-迭代清单.md)

| 计量组 | 现有字节 / 上限字节 | 余量 |
|---|---|---|
| 首屏静态 JS，未压缩 | 722,040 / 1,500,000 | 777,960 字节，CodeMirror 与驱动均须零引入 |
| CodeMirror 编辑器 gzip | 147,054 / 153,600 | 6,546 字节，上限 150 KiB |
| 其余动态功能合计 gzip | 68,710 / 69,632 | **922 字节**，上限 68 KiB |
| SQL 守卫 gzip | 437,531 / 614,400 | 176,869 字节，上限 600 KiB |

**首要风险在功能组。** 阶段 0 样本的 16 个功能块中，`SqlEditorPanel` 和 `ConnectionEditor` 分别占 16,120 和 4,597 字节。新建普通延迟块仍计入合计。合并有共享依赖的延迟模块可以降低重复计入的压缩开销，门禁继续按原有类别和阈值检查实际产物。 [阶段 3 构建体积对照](PLAN-0.19.0-迭代清单.md#构建体积对照)

阶段 1 先用生产构建实测连接表单与 SQL 面板。公共字段只渲染一份，规则、类型转换和预演生成放主进程。分别测接入前、共享调整后、接入后的每组字节。若仍超限，保留失败结果并暂停开放入口。

阶段 2 优先复用 [TextValueEditor](../../apps/desktop/renderer/src/detail/TextValueEditor.tsx) 的文本草稿和查找。阶段 3 复用 [JsonTreeView](../../apps/desktop/renderer/src/detail/JsonTreeView.tsx) 的只读展开和搜索。文档写入路径从原始 BSON 字段分段生成，不能拿 JSON Pointer 或扩展 JSON 的类型包装层直接当更新路径。

阶段 0 用项目现有 Rolldown 在内存中分别导出 `@codemirror/lang-sql` 的 MySQL 方言及 MySQL 加 PostgreSQL 方言，浏览器平台、ES 模块、压缩后 gzip 为 88,512 与 90,532 字节，相差 2,020 字节。该差值仅用于选型，实际编辑器仍受单块、首屏特征串和完整生产构建约束。

### 8.3 懒加载和资源验收

三个新增引擎均在对应连接路径按需加载驱动。PG 的游标模块随 PG 连接加载，MongoDB 由主进程工厂加载工作区驱动，再在 `connect()` 中加载 `mongodb`。禁止从渲染层、预加载、公共类型、启动注册或其他引擎提前加载驱动。主进程 Vite 声明外部依赖，在隔离应用检查启动、只连 MySQL、首次连目标库时加载的模块。

新增包及子入口核对 [根 tsconfig](../../tsconfig.json)、[渲染层 tsconfig](../../apps/desktop/renderer/tsconfig.json)、[Vitest](../../vitest.config.ts)、[渲染层 Vite](../../apps/desktop/renderer/vite.config.ts) 与[主进程 Vite](../../apps/desktop/vite.main.config.ts) 五处。按目标端注册，子入口在前，渲染层精确匹配。驱动实现不得向渲染层导出运行时入口。别名变更后执行 `npm test` 与实际构建。

`npm run dist:dir` 与 `npm run dist` 共用资源清单。阶段 1 通过根生产依赖将 PG 驱动和游标收进 `app.asar`，打包后按锁文件核对必需依赖及嵌套路径。其他需要置于 asar 外的依赖仍按现有 `extraResources` 配置处理。 [打包脚本](../../scripts/pack-dir.mjs) · [资源审计](../../scripts/package-resources.mjs) · [打包配置](../../electron-builder.yml)

[copy-workers.mjs](../../scripts/copy-workers.mjs) 原样复制顶层 `.cjs`，另转译 `sql-ident/ssh-tunnel/export` 单文件并生成 `workers.json`。拆出方言子文件时不能让现有转译产物引用未复制的源文件。检查 CJS 解析、主进程清单、worker 清单、`app.asar` 和外部目录，缺传递依赖的反例必须在隔离包中失败。

`npm run check:resources` 只覆盖其声明的资源范围，不能证明外部驱动能运行。每阶段使用隔离的 `DB_STUDIO_PACK_DIR` 运行 `npm run dist:dir`，保留 `--publish never`。候选应用脱离仓库依赖解析，验证真实连库、取消、回读、适用的 worker 路径与签名，并记录同机 arm64 应用体积差值。不得覆盖安装或上传。

## 9. 测试环境与验收

### 9.1 版本与执行基线

`0.16.0` 的源码链有 26 项，含 `e2e:transfer:ui`。三个阶段依次追加 `e2e:pg`、`e2e:redis` 和 `e2e:mongodb`。`0.19.0` 开发版本的源码链现有 29 项，沿用阈值、跳过识别和非零退出码。 [现行验证链](../../scripts/verify.mjs) · [0.16.0 迭代清单](PLAN-0.16.0-迭代清单.md) · [发布记录](../RELEASES.md)

| 历史记录 | `0.16.0` 结果 | 本次要求 |
|---|---|---|
| 源码 | 26/26，2,802 项单测，500 项浏览器 UI，88 项 Electron，53 项键盘 | 同口径不减少原场景，每阶段追加独立真库项 |
| 真库与传输 | 冒烟 79、影响行数 22、冲突 17、DDL 22、worker 56、传输界面 43 | 原 MySQL 断言逐项保留，新引擎另计 |
| 候选应用 | 隔离应用 22/22，传输 43/43 | 源码验收与候选包验收分开报告 |

**执行前置**　改全局状态或并发前，先跑 `npm run e2e:ui`、`npm run e2e:keys`、`npm run check:bundle`。桌面构建过期时用 `npm run e2e:keys:build`。引入依赖前先有本阶段体积基线。改编码、传输前先跑 `npm run e2e`。涉及数据库的步骤先完成下节授权，未授权不运行。

| 定向回归 | 执行顺序与证据 |
|---|---|
| 类型、逻辑、动作 | `npm run typecheck` 覆盖两套配置，再运行 `npm test` 和 `npm run gen:actions -- --check` |
| 编辑器与交互 | `npm run e2e:query`、`npm run e2e:ui`。生产工作区先跑 `npm run check:bundle`，再跑 `npm run e2e:workspace` |
| 布局与资源 | `npm run verify:toolbar-fit` 核对工具栏。`npm run build` 后运行 `npm run check:resources` |
| DDL 或对象生命周期 | 涉及时必须执行 `npm run e2e:ddl:real` 及对应引擎对象回读 |

**界面与安装包**　改样式另跑 `node docs/design-mockups/verify.mjs`，用 `DB_STUDIO_SCREENSHOT_DIR` 指向本轮 `.tmp/` 子目录并亲检浅深截图。改窗口参数另跑构建及 `npm run verify:traffic-lights`。测试同时隔离 `--user-data-dir` 和 `DB_STUDIO_E2E_USER_DATA`，禁止写入真实用户配置。

用 `DB_STUDIO_INSTALLED_APP` 指向候选应用、`DB_STUDIO_VERIFY_PROFILE` 指向隔离目录，独立执行 `npm run verify:installed`。候选包传输验证不设 `DB_STUDIO_USE_DIST`，单独运行 `npm run e2e:transfer:ui`。真实中文输入法、原生菜单、剪贴板优先级和五焦点矩阵仍是人工项。

### 9.2 Docker fixture 与写入授权

下表列出各阶段的测试目标。PostgreSQL、Redis 与 MongoDB fixture 使用固定镜像摘要、独立回环端口、临时存储及 TLS。 [PostgreSQL 16 fixture 指南](../../spike/postgresql-fixture/README.md) · [Redis 7.4 fixture 指南](../../spike/redis-fixture/README.md) · [MongoDB 8.0 fixture 指南](../../spike/mongodb-fixture/README.md)

| 测试目标 | 客户端访问地址 → 容器端口 | 隔离范围 |
|---|---|---|
| 既有 `dbstudio-mysql`，MySQL 8.0 | `127.0.0.1:13306 → 3306` | `bench` 性能读取，现有脚本的实际临时库逐项核对，含固定端口的 `e2e:keys` |
| PostgreSQL 16 fixture | `127.0.0.1:15432 → 5432` | 管理入口 `postgres`。固定本轮后缀，临时库 `dbs_pg_<后缀>`、`dbs_pg_<后缀>_b` 与角色 `dbs_pg_<后缀>_role`。独立钥匙串专项还需授权 `dbs_pg_<后缀>_c` |
| Redis 7.4.12 fixture | 明文 `127.0.0.1:16379 → 6379`，TLS `127.0.0.1:16380 → 6380` | 独占实例的 DB 14、15，分别使用 `dbs:<随机串>:` 命名空间 |
| MongoDB 8.0.40 TLS 单机 | `127.0.0.1:37017 → 27017` | 临时库 `dbs_mongo_<后缀>`、`dbs_mongo_<后缀>_b` 与受限账号 `dbs_mongo_<后缀>_role` |
| MongoDB 8.0.40 TLS 单节点副本集 | `127.0.0.1:37018 → 27017` | 独立实例，使用同一命名规则验证直连和单文档语义 |

**既有环境提示**　表中的 `127.0.0.1` 是脚本使用的地址。MySQL 测试配置的端口映射未限定宿主地址，其他网卡也可能接受连接。阶段 0 只审阅配置。阶段 1 的真库操作按本轮授权核对实际监听范围、容器和目标。 [MySQL 测试配置](../../spike/s5-fixture-ipc/docker-compose.yml) · [Docker 端口发布规则](https://docs.docker.com/engine/network/port-publishing/)

**事前核对**　每轮写库前列明实际主机、映射端口、容器归属、账号权限范围、完整库名或 DB 编号及键前缀、会创建和清理的对象、影响与恢复方法，取得单独确认。新增脚本在授权前生成本轮随机标识并固定传入，执行前再核对。旧脚本需逐个核查实际目标，不能只改一个环境变量就假定全链已隔离。

旧脚本若在运行时才生成随机库名，需先确定本轮名称，确保核对和执行使用同一组值。未获授权不进入写入步骤。不得用历史许可或库名前缀代替当次确认。

**所有权**　同名、同前缀、目标不符或无法证明独占时立即停止。PG 从其他库连接清理本轮成功创建的库。Redis 只移除本轮登记且创建成功的键，禁用 `FLUSHDB/FLUSHALL` 和通配删除。MongoDB 先检查库名、创建独占标识集合并核对归属，再创建用例对象。不能确认独占时只报告残留，不能删库。

**收尾**　业务路径由受限账号验证，独立连接从目标回读。成功、失败、取消都检查会话、游标、隧道、worker、临时文件和数据库残留。清理失败单独报错。凭据不进仓库、日志、命令回显和截图。原 MySQL fixture 和用户数据库均不重建、不清空。

### 9.3 必须能证伪的用例

每个新增断言先调用生产实现建立前提，保留改前失败或受控错误输入导致失败的证据，再验证正确结果。测试必须能指出具体错误，不能只数回执、菜单或进程数量。参考[真实取消教训](../devlog/DEV-PROGRESS-2026-09-21.md)、[隧道释放](../devlog/DEV-PROGRESS-2026-09-24.md)、[并发与回读](../devlog/DEV-PROGRESS-2026-11-11.md)。

| 对象 | 先证明错误会被发现 | 正确实现的验收证据 |
|---|---|---|
| 连接与权限 | 未上线类型、跨目标复用凭据、预演后切只读、跨窗口提交、重复提交 | 主进程拒绝，目标无写入。加密不可用时不保存新凭据，临时解密失败保留旧密文。连接包不得泄露明文或密文 |
| 旧档与上下文 | 旧版快照被全局升版丢弃，或同名对象串库 | 用原 v1 文件恢复 MySQL 树、展开状态和标签。新引擎目标在刷新、重连、恢复和回查时一致 |
| PG 守卫 | 第 3.1 节反例、写 CTE、锁、未知函数、混合批次、第二条非法、MySQL 兜底 | 正常 SELECT 可用，非法整批在发送前拒绝。验证 63/64 字节、大小写、内含点和引号、参数顺序及分句偏移 |
| PG 写入 | 同名表、复合键缺列、无键、错误原值、第二条冲突、同值更新 | 独立连接对照两库两 schema。只改目标列，冲突整轮回滚。核实生成键、同值计数、触发器抑制与未知提交 |
| PG 保真与取消 | 丢微秒、错误数字转换、空列、错列、假取消、SSH 第二通道失败 | 对照 `int8/numeric/timestamptz/jsonb/数组/bytea/uuid/枚举` 原始值。用另一会话持锁让真实 SELECT 等待，确认后端正在等待，再取消并核对活动消失、后续查询及隧道数 |
| Redis 扫描 | 首个空页就结束、重复键、游标转浮点、把局部排序当全局 | 用可控游标序列覆盖空页和重复，真库验证大量键、二进制键、跨 DB、六种结构和 TTL。记录无 `KEYS` 与无界读取 |
| Redis 写入与取消 | WATCH 后由另一连接修改或令键过期、字段 TTL、零返回值、EXEC 后断线 | 核对其他成员、过期时刻、列表位置、分值与 Stream ID。无重发、无伪回滚。取消停止实际取数并可重选目标 DB |
| MongoDB 守卫与保真 | 嵌套写阶段、脚本、伪造操作符、同形 `_id`、缺失与 null 混淆 | 合法条件与管道可运行。核对 ObjectId、Long、Decimal128、Binary subtype、Date、混合类型、嵌套数组和空集合 |
| MongoDB 写入与取消 | 并发改同字段、移动数组元素、投影丢键、整对象替换、游标未关闭 | 单机和副本集分别回读。其他字段和 BSON 类型不变，冲突不覆盖，区分匹配与修改。取消后无后续批次或遗留游标 |
| 传输与安装包 | 伪造重查、跨窗口发批次、CSV 空值混淆、缺驱动子依赖 | PG 快照无额外数据库请求，文件反解一致。禁用路径直调也拒绝。隔离应用离开工作区仍能连接和取消 |

### 9.4 各阶段如何纳入 verify

`e2e:pg`、`e2e:redis` 和 `e2e:mongodb` 已接入现行验证链，覆盖真实驱动、主进程、Electron 操作和独立回读。

| 阶段 | 脚本与 npm 命令 | 验收范围 |
|---|---|---|
| 1 | 已接入 `scripts/e2e-pg.mjs`，`npm run e2e:pg` | 原 26 项及 PostgreSQL 1 项 |
| 2 | `scripts/e2e-redis.mjs`，`npm run e2e:redis` | 保留 PG，累计 28 项 |
| 3 | `scripts/e2e-mongodb.mjs`，`npm run e2e:mongodb` | 保留前两项，累计 29 项 |

每阶段收尾运行 `npm run verify`，保留[跳过识别](../../scripts/verify-status.mjs)、错误即停、待运行统计及退出码。缺少 fixture、无授权或环境不足必须报告阻塞或跳过，禁止用演示后端回填。只有退出码 0、失败 0、跳过 0、待运行 0 才通过源码链。候选包和人工项分列，不用管道截断日志掩盖失败。

### 9.5 性能与交付顺序

按 PRD 第七章在 M5 Pro、120 Hz、同一数据集与相同隔离配置复测。先建立当轮改前基线，改后交替运行并留存原始采样。冷启动取 5 次 P50，区分网络查询、可视区解码和真正绘制。出现可重复的 MySQL 退化即阻断，即使仍在绝对预算内也要排查。

保留冷启动 ≤ 1,500 ms、恢复和首行各 ≤ 1,000 ms、索引排序筛选 ≤ 1,500 ms、结果首屏渲染 ≤ 500 ms、滚动 ≥ 55 FPS（120 Hz 目标 ≥ 100 FPS）。编辑器首次加载 ≤ 300 ms、可输入后首字符 ≤ 16 ms、补全 ≤ 100 ms。保留 MySQL 百万行 XLSX 耗时 ≤ 30 秒、峰值内存 ≤ 1.2 GB 等原预算。

**历史采样不可混用**　已连接窗口双击 5,000 行表到首行可见 30.7 ms 是单次采样。约 993 万行表首批 3,000 行的 7.4 ms 是 5 次查询至可视区解码的中位数，不含绘制。空窗口空闲 5 分钟的 Electron 工作集合计 335.5 MiB，已高于 250 MB 目标，和 PRD 的一个连接、五个标签场景不同。分别复测、保留未达标项，不能以其他内存口径抵消。

**实施顺序**　每个引擎按以下检查点推进，前一引擎未通过时不启动后一引擎。

| 检查点 | 交付证据 |
|---|---|
| A · 基线与契约 | 记录改前门禁、体积、性能、旧快照。阶段 1 先以 MySQL 单独完成接口拆分回归 |
| B · 连接与只读 | 只引入当前驱动。真实连接、认证、目录、类型、查询、拒绝路径、取消和释放均可复现 |
| C · 原生工作区与写入 | 最小预演、确认、冲突、结果未知、独立回读、UI 双主题和焦点。PG 增加快照导出 |
| D · 合入验收 | 在候选构建点亮本引擎，跑完累计验证链、隔离包与对照采样。失败则不交付该入口，未授权不提交、推送、发布或安装 |

**当前检查点**　0.17.0 发布产物隔离补验已完成。0.18.0 的开发和隔离候选包结果归入 Redis 迭代清单。0.19.0 的源码全量、隔离候选包和同机性能对照均已记录。 [Redis 验收记录](PLAN-0.18.0-迭代清单.md#开发与候选包验收证据) · [MongoDB 源码与候选包记录](PLAN-0.19.0-迭代清单.md#开发与候选包验收证据) · [0.19.0 性能对照](PLAN-0.19.0-迭代清单.md#性能对照) · [发布记录](../RELEASES.md)

### 9.6 阶段 1 验收记录

以下结果来自开发阶段的冻结源码和独立候选包。0.17.0 发布流程按本次安排跳过测试与验证。

**冻结源码**　2026-12-14 22:07，`npm run verify` 27/27，退出码 0，失败、跳过、待运行均为 0。除文档外，116 个受影响文件的哈希保持稳定。Vitest 覆盖 131 个文件、2,888 个测试。

浏览器 500 项、Electron 88 项、自动化键盘 53 项、MySQL 冒烟 79 项、DDL 22 项、传输 56 项、传输界面 43 项及 PostgreSQL 真库 19 个场景通过。原生菜单、真实输入法、剪贴板优先级和完整焦点矩阵四项人工验收未执行。 [验证脚本](../../scripts/verify.mjs) · [PostgreSQL 真库脚本](../../scripts/e2e-pg.mjs)

**构建门禁**　9/9。首屏静态 JS 未压缩 766,755 字节，编辑器 gzip 150,639 字节，功能弹窗 gzip 69,501 字节（余 131 字节），SQL 守卫 gzip 437,634 字节。 [构建门禁脚本](../../scripts/check-bundle.mjs)

**MySQL 性能**　已连接窗口打开 5,000 行表，首行绘制单次 24.8 ms，滚动 120.5 FPS（P50）。真库从发出查询到可视区解码为 8.6 ms（P50）。同期 5 组交替对照的组中位数由 10.0 ms 变为 9.9 ms。

**冷启动**　同机交替启动原 `0.16.0` 与最终候选包，每次新建隔离配置，从拉起进程计时至 Chromium 首次内容绘制。3 组各测两端 5 次，P50 分别为 756 → 813 ms、760 → 738 ms、713 → 733 ms。合并后各 15 次的中位数为 748 → 743 ms，未观察到稳定退化。

**arm64 候选包**　同机以 `0.16.0` 为基线，普通文件合计从 436,009,585 字节增至 436,633,163 字节，增加 623,578 字节。应用签名校验通过，隔离候选包的 PostgreSQL 真库 20/20，含 `app.asar` 内驱动懒加载实测。候选包未安装、未发布。

**候选包 MySQL**　`verify:installed` 和独立 `e2e:transfer:ui` 在保存密码时分别等待系统钥匙串 20 秒和 10 秒后超时退出，原检查仍待系统授权。使用隔离脚本走应用自带的每次手输密码模式，分别通过同一组 22/22 和 43/43 断言。

**0.17.0 发布产物补验**　2026-12-15 以隔离原生配置运行 `verify:installed`，22/22 通过，PostgreSQL 20/20 通过。传输界面首次等待 SQL 导出超时，同包按原断言复跑 43/43 通过。

**测试资源收尾**　22:07 回读确认本轮 PostgreSQL 临时库、角色和客户端残留均为 0。临时容器已停止并自动移除，原 MySQL 容器运行正常。
