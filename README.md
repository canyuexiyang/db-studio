<div align="center">

# DB Studio

**面向开发者的 macOS 数据库查看器**

连接 MySQL 和 PostgreSQL，按对象树找到数据，预览 SQL 后只提交改过的单元格。用 Redis 键浏览器查看类型与 TTL，用 MongoDB 文档浏览器筛选和查看 BSON 文档，也可分别预演单键和单文档字段修改。

Electron 44 · React 19 · TypeScript strict · CodeMirror 6 · 列式 IPC · 虚拟滚动

[![version](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fcanyuexiyang%2Fdb-studio%2Fmain%2Fpackage.json&query=%24.version&label=version)](docs/RELEASES.md)
[![platform](https://img.shields.io/badge/platform-macOS%2026%2B-blue)](#系统与环境限制)
[![arch](https://img.shields.io/badge/arch-Apple%20Silicon-orange)](#适配芯片)
[![license](https://img.shields.io/badge/license-MIT-lightgrey)](LICENSE)

[下载 0.20.0 · Apple Silicon](https://github.com/canyuexiyang/db-studio/releases/download/v0.20.0/DB-Studio-0.20.0-arm64.dmg) · [SHA-256 校验清单](https://github.com/canyuexiyang/db-studio/releases/download/v0.20.0/SHA256SUMS-0.20.0.txt) · [版本说明](https://github.com/canyuexiyang/db-studio/releases/tag/v0.20.0)

[0.20.0 迭代清单](docs/product/plan-0.20.0-iteration.md) · [新建连接](#新建连接) · [MongoDB 上手](#mongodb-上手)

</div>

---

<details open>
<summary><b>0.16.0 操作示例（演示数据）</b></summary>

| 空格预览表 | 逐句执行和失败续跑 |
|---|---|
| <img src="docs/design-mockups/0.16.0/preview16.png" width="440" alt="临时预览宽表"> | <img src="docs/design-mockups/0.16.0/batch16.png" width="440" alt="查询切换数据库并在失败处暂停"> |

[查看迭代清单与使用边界](docs/product/PLAN-0.16.0-迭代清单.md)

</details>

<details>
<summary><b>0.15.0 工作区预览（浅色 / 深色，演示数据）</b></summary>

| 浅色 | 深色 |
|---|---|
| <img src="docs/design-mockups/verify-light.png" width="440" alt="主界面浅色"> | <img src="docs/design-mockups/verify-dark.png" width="440" alt="主界面深色"> |

更多截图（连接编辑器、库表树、右键菜单、SQL 编辑器、网格交互）见 [`docs/design-mockups/`](docs/design-mockups/)；最新的 DSH 风格四界面案例见 [`docs/design-mockups/dsh-ui-case/`](docs/design-mockups/dsh-ui-case/)。

</details>

---

## 目录

- [常用操作](#常用操作)
  - [新建连接](#新建连接) · [PostgreSQL 上手](#postgresql-上手) · [Redis 上手](#redis-上手) · [MongoDB 上手](#mongodb-上手)
- [版本变化](#版本变化)
- [性能实测](#性能实测)
- [核心特性](#核心特性)
- [整体架构](#整体架构)
- [下载与升级](#下载与升级)
- [快速开始](#快速开始)
- [打包与构建](#打包与构建)
- [适配芯片](#适配芯片)
- [支持的客户端](#支持的客户端)
- [系统与环境限制](#系统与环境限制)
- [验证](#验证)
- [文档地图](#文档地图)
- [设计红线](#设计红线)
- [License](#license)

---

## 常用操作

新建连接并测试成功后，双击表名即可浏览。先核对标签下方的连接、环境和库名。只读连接以及没有可用定位键的表无法直接编辑。

| 任务 | 操作 |
|---|---|
| 快速预览 | 对象树选中表后按空格，继续预览只替换临时标签。按 Enter、双击表名或开始编辑可转为普通标签。固定标签需另行操作 |
| 找表和字段 | `⌘P` 搜索表或视图，留空查看最近访问。`F12` 在表或查询结果里按列名定位 |
| 追查关联数据 | 按 `⇧⌘J` 查看引用行，选择外键进入子表。`⌘[` 后退、`⌘]` 前进 |
| 复核修改 | 直接退出未改动的单元格会保留原值。按 `⇧⌘M` 打开「待提交修改」，用 `F4` 和 `⇧F4` 跨表定位。表标签按 `⌘S` 预览 SQL，核对后按表提交 |
| 刷新 | `⌥⌘R` 刷新当前表数据，保留筛选与排序。`⇧⌘R` 刷新表结构 |
| 执行 SQL | `⌘Enter` 执行当前语句或选区，`⌘R` 执行全部，`⌘.` 取消。查询标签按 `⌘S` 保存文件，`⇧⌘S` 另存为 |
| 继续执行 | 多句执行失败后，在执行记录中定位失败语句。续跑沿用原批次和实际选中的数据库，跳过先前成功的语句。改写后的 SQL 需要重新执行 |
| 导出查询结果 | 按 `⇧⌘E`，核对结果范围与列。使用本地筛选后，默认导出筛选后的结果 |
| 比较结果 | 先保存「结果快照」，再执行第二次查询。顺序可能变化时，选择无重复且不含 NULL 的键列进行比对 |
| 跟踪传输 | 导入、导出和脚本开始执行后可转到后台。按 `⌥⌘T` 核对进度、失败记录和已确认的写入数。MySQL 脚本扫描结束后，确认执行时还需要连接当前可写 |

用 `⌘K` 或 `⇧⌘P` 搜索命令，用 `⇧⌘/` 按名称、键位或别名查快捷键。`⌘T` 用于新建 SQL 查询标签，在 Redis 键浏览器和 MongoDB 文档浏览器中不可用。 [完整命令与焦点条件](docs/product/ACTION-CATALOG-自动生成.md)

从命令面板切换只读时，先核对命令显示的连接名和开启或关闭方向。树中选中的连接与当前标签归属不一致时，先切到同一连接再操作。「新建数据库」仅适用于可写 MySQL 连接。

### 新建连接

**常规信息。** 填写连接名，选择数据库类型，核对主机和端口。带 `*` 的字段必填，用户名和密码随认证方式显示。先选认证方式和传输加密，再输入密码。更换认证目标后，按提示重新输入密码。

**记住凭据。** 创建连接时输入数据库密码及所需的 SSH 密码或私钥口令，点击「保存并连接」。默认由 macOS 系统加密，重开应用后可用原连接。选择「每次连接手动输入密码」只影响数据库密码。钥匙串拒绝访问时可取消并解锁后重试，临时补录不会覆盖已存密码。永久修改请用「编辑连接」。

**MySQL 建连超时。** 在「常规」的「组织与超时」中设置秒数，留空时业务连接和管理连接各有 20 秒。该设置不改变 SQL 执行、SSH 隧道或空闲超时。VPN 下可根据错误中显示的连接阶段、耗时和错误码，先核对目标路由、网络、端口和 TLS，再检查认证。应用不会更改系统路由。

**分组。** 直接选择已有分组或「未分组」。也可选「新建分组…」，输入名称或多级路径，如 `开发/订单`。保存连接时才会创建分组并展开对应路径。

**PostgreSQL。** 「默认数据库」留空时会尝试连接与用户名同名的库。也可填写有权连接的现有库，例如 `postgres`。

**Redis。** 手工新建时预选「仅密码」，使用服务端的 `default` 用户。服务端配置的是命名账号时，选「ACL 用户名与密码」并填写实际用户名。只在服务端确实配置了名为 `root` 的 ACL 用户时填写 `root`。确认服务端无需认证时，选「无认证」。

**传输加密。** PostgreSQL、Redis 和 MongoDB 可在「常规」页选择加密方式。确认可信本机 Docker 容器的映射端口未启用 TLS 时，PostgreSQL 选「关闭（disable）」，Redis 和 MongoDB 选「关闭 TLS（明文）」。配置完成后先点「测试连接」，核对结果再保存。

**测试已保存的连接。** 右键选择「测试连接」，已保存的凭据自动复用，成功后核对服务端版本和耗时。测试不会保存本次输入的凭据。表单里的连接设置改动后，请重新测试。 [认证与 TLS 排障](docs/product/PLAN-0.19.1-迭代清单.md#使用与排障)

**从备份恢复。** 导入使用 SSH 私钥认证的连接时，按提示为每条连接选择本机私钥。数据库密码、SSH 密码和私钥口令按实际认证方式在连接时补录。Redis 和 MongoDB 的连接副本创建时固定为只读，保存后可到连接设置调整。

### PostgreSQL 上手

新建连接时选择 PostgreSQL，填写主机和用户。新连接默认只读，TLS 默认使用 `verify-full` 校验证书链和主机名。需要手输密码时，勾选「每次连接手动输入密码（不落盘）」。

连接后按「数据库 → schema → 表」浏览。同一连接切库复用已保存的凭据，切换同库 schema 沿用现有会话。切库前先处理未提交的改动。SQL 编辑器中的基础表使用 `"schema"."table"` 限定，例如 `SELECT * FROM "public"."orders" LIMIT 100;`。可写连接在有可靠定位键的普通表中修改，按 `⌘S` 预演并确认。编辑已有行时，无法比较原值的列（例如数组列）只读。

PostgreSQL 首版的文件导出仅支持将已加载的表格或查询结果保存为 CSV。更多流程及候选包钥匙串记录见[0.17.0 迭代清单](docs/product/PLAN-0.17.0-迭代清单.md)和[开发验收记录](docs/product/PLAN-多引擎接入.md#96-阶段-1-验收记录)。

### Redis 上手

新建连接时选择 Redis，填写主机、端口和逻辑 DB，也可粘贴单主机 `redis://` 或 `rediss://` URI。默认端口 6379、DB 0，可显式选择无认证、仅密码或 ACL 用户名加密码。新连接默认只读，TLS 默认验证证书链和主机名。

正式连接时尝试一次固定的 `CONFIG GET databases`。左侧按编号列出包括空库在内的全部逻辑库，双击或按 Enter 打开。同一连接的同一个库复用标签。仅测试连接不会读取配置。

如果账号无权读取或服务端不支持，可在连接设置中填写「逻辑库总数」（1 至 1024）。清空后只列默认库和已访问的库。实际总数超过 1024 时会提示，仍可在键浏览器输入 DB 编号。下次重连能读到有效总数时优先使用服务端结果。命令面板不开放 `CONFIG`。

从对象树打开「键浏览器」，选择 DB，按前缀、通配模式或类型扫描。详情分批展示 String、Hash、List、Set、ZSet 和 Stream，附类型与 TTL。可写连接按 `⌘S` 预演单键修改，核对连接名、DB、键及命令参数后提交。若预演提示字符串原值已变化，先「回读当前值」并读完所有分片，再基于回读结果重新编辑。

焦点在「只读命令」区域时，用 `⌘Enter` 或 `⌘R` 执行受限命令。用 `⌘.` 停止在途读取。

首版范围限于单实例直连，Cluster、Sentinel、SSH、导入导出、脚本和订阅暂不支持。 [操作与能力边界](docs/product/PLAN-0.18.0-迭代清单.md#首版范围)

### MongoDB 上手

新建连接时选择 MongoDB，填写单个主机和端口（默认 27017），或粘贴单主机 `mongodb://` URI。密码认证可单独填写认证数据库。新连接默认只读。手工新建时默认开启 TLS，并校验证书链和主机名。粘贴 URI 时可用 `tls=true` 或 `ssl=true` 开启 TLS。当前支持直连单机或指定副本集主节点。

连接后在对象树打开集合或视图，浏览分页文档、BSON 类型、文档树和 Canonical Extended JSON。用 ↑、↓ 移动文档列表选中行，按 `⌘Enter` 或 `⌘R` 查询，按 `⌘.` 停止读取。普通查询最多显示 32 列，自动包含的 `_id` 占一列。投影和聚合结果只读。

在可写集合编辑已有标量叶子后，按 `⌘S` 核对单文档修改，再提交并回读。如果提交因唯一索引约束被拒绝，先点「回读源文档」，核对后选「采用回读值」，再修正草稿并重新预演。 [MongoDB 操作与能力边界](docs/product/PLAN-0.19.0-迭代清单.md)

## 版本变化

| 版本 | 适合解决的问题 | 迭代记录 |
|---|---|---|
| 0.20.0 | 跨启动复用凭据、PostgreSQL 跨库、连接诊断、Redis 空库目录、四种引擎图标 | [连接体验与多引擎优化](docs/product/plan-0.20.0-iteration.md) |
| 0.19.2 | 保护未修改的数据、脚本权限和写入目标，修复连接测试、SSH 备份导入、MongoDB 草稿恢复及快捷键搜索 | [四引擎可靠性与交互修复](docs/product/PLAN-0.19.2-迭代清单.md) |
| 0.19.1（随 0.19.2 分发） | 选择或创建多级连接分组，简化认证与加密设置，按提示排查连接失败 | [新建连接优化](docs/product/PLAN-0.19.1-迭代清单.md) |
| 0.19.0 | 直连 MongoDB，查找、筛选和浏览文档，预演单文档字段修改 | [MongoDB 首版](docs/product/PLAN-0.19.0-迭代清单.md) |
| 0.18.0 | 直连 Redis，按 DB 浏览键，查看类型与 TTL，预演一次最小修改 | [Redis 首版](docs/product/PLAN-0.18.0-迭代清单.md) |
| 0.17.0 | 连接 PostgreSQL，按 schema 浏览、执行查询、预演修改与导出 CSV 结果 | [PostgreSQL 首版](docs/product/PLAN-0.17.0-迭代清单.md) |
| 0.16.0 | 定位和预览表、复核修改、追踪 SQL 批次与导入失败 | [查改与执行反馈](docs/product/PLAN-0.16.0-迭代清单.md) |
| 0.15.0 | 慢查询先看预览，大文件分批传输，控制多标签结果缓存 | [大数据体验](docs/product/PLAN-0.15.0-迭代清单.md) |
| 0.14.0 | 从主记录追查引用数据，按键比较两次结果，复用筛选和列布局 | [数据探索](docs/product/PLAN-0.14.0-迭代清单.md) |
| 0.13.0 | 跨标签核对修改、快速定位列、调整工作区 | [工作区效率](docs/product/PLAN-0.13.0-迭代清单.md) |
| 0.12.1 | 修复切库、取消、关闭保护和导入导出保真问题，随 0.13.0 分发 | [可靠性修复](docs/product/PLAN-0.12.1-迭代清单.md) |

[下载正式版](https://github.com/canyuexiyang/db-studio/releases/latest) · [查看全部发布记录与校验信息](docs/RELEASES.md) · [从源码运行](#快速开始)

## 性能实测

0.16.0 源码构建的两种计时覆盖不同阶段。首行可见时间包含绘制，查询解码时间只计算到渲染层拿到可视区的值。

| 场景 | 测量结果 |
|---|---|
| 已连接窗口中双击 5,000 行表，首批 3,000 行 | 单次从双击到首行可见 30.7 ms，列式载荷 0.25 MiB |
| 约 993 万行表，首批 3,000 行 | 查询到可视区解码共测 5 次，中位数 7.4 ms |
| 全新用户目录、单个空窗口、空闲 5 分钟 | Electron 各进程工作集合计 335.5 MiB，超过 250 MB 目标。同期 macOS `top` 的 MEM 列合计约 202 MiB |

两种内存统计不能直接换算，单次采样也不足以判断版本趋势。详见[采样条件与 0.15.0 对照](docs/product/PLAN-0.16.0-迭代清单.md#性能采样)。原型阶段的冷启动、滚动和导出数据单列在[早期实测报告](docs/engineering/SPIKE-REPORT-v1.0.md)。

## 核心特性

以下包含 MySQL 的现有能力。其他引擎的首版范围见 [PostgreSQL 迭代清单](docs/product/PLAN-0.17.0-迭代清单.md)、[Redis 迭代清单](docs/product/PLAN-0.18.0-迭代清单.md)和 [MongoDB 迭代清单](docs/product/PLAN-0.19.0-迭代清单.md)。

<details>
<summary><b>数据网格（主战场）</b></summary>

- 纵横虚拟滚动、固定行号、冻结列、列显示方案与结果集转置
- 就地编辑单元格，**只提交被改动的单元格**（绝不整行覆盖），保存前逐条 SQL 原文预演
- 无主键/唯一键的表**自动只读**（写操作安全红线）
- 三态排序（服务端执行）+ Shift 多列；15 种操作符的参数化筛选构建器 + 已保存筛选方案
- 单元格 SQL 表达式模式（填 `NOW()`/`UUID()` 原样嵌入）、批量编辑条（多行同列 Apply/Discard）
- **撤销 / 重做**（⌘Z / ⇧⌘Z）：单元格、批量、新增行、复制行进同一撤销栈（上限 100 步），保存成功或放弃改动时整栈清空
- **ENUM 专用下拉**（选项只来自 DDL 定义值）+ **日期时间辅助控件**（原始字符串逐字可见，日期控件只改日期段，时间与 6 位微秒原样保留）
- 网格区分加载、空表、断开、出错和后台数据已释放等状态。状态栏标明行数是否为估算或已截断
- **表视图记忆**：每张表记住排序与筛选，重开即恢复（只记「怎么看」，不记数据）
- 外键值导航与下拉、鼠标拖选矩形选区、⌥↑ 递进选区、⌘F 结果集内查找、F12 列快速定位
- 复制 6 格式（TSV/CSV/JSON/Markdown/INSERT/UPDATE 带真实值）；**默认只复制值、不带列名表头**（需要列名走复制菜单的「含列名」，Markdown 永远带表头）
- **行检查器（0.10.0）**：右侧详情面板「行」页签按当前行纵读全部字段，支持按列名/值过滤、NULL/空串/二进制区分、JSON 美化、字段复制；编辑只标脏，仍走保存预演
- 选中区聚合统计；单元格完整值弹窗（JSON 高亮 / BLOB 预览与存盘）

</details>

<details>
<summary><b>SQL 编辑器（CodeMirror 6）</b></summary>

- **首屏 0 字节**：编辑器作为 lazy chunk 加载，不拖慢启动
- 多语句多结果标签页。`⌘⏎` 执行当前语句或选区，`⌘R` 执行全部，`⌘.` 取消查询
- **执行计划 2.0（0.10.0）**：树形节点 + 相对成本条 + 估行/过滤比 + `ALL` 全表扫与排序/临时表告警；仍只发 `EXPLAIN FORMAT=JSON`，不执行查询
- **外键感知 JOIN ON（0.10.0）**：已加载外键参与 `JOIN <table> ` 后的 ON 建议；无外键数据不按列名猜连接
- 实时错误检测下划线（纯前端静态推断，不打库）、内联显示每条语句耗时
- 基于 schema 缓存的补全（表名/库名/字段属性）、SQL 专属双主题高亮、自研轻量格式化
- 草稿自动保存恢复、片段收藏、查询历史（星标/删单条/按连接过滤）
- 「最近 SQL」可把当前连接的历史语句插到光标处。完整键位见[动作目录](docs/product/ACTION-CATALOG-自动生成.md)，应用内用 `⇧⌘/` 打开快捷键面板
- **SQL 文件三件套**（打开 / 另存为 / 保存）+ 结果标签固定/重命名
- 可识别的只读 SELECT 在原会话逐行读取。最多显示 20 万行，另设 64 MiB 估算预算。超限时提示截断，预览只展示已返回的前缀
- 「打开源表」可带**定位键**跳到对应行；按钮文案明确**不继承** WHERE/ORDER BY/LIMIT
- 查询结果只读。在源表中修改数据时，使用数据库返回的物理列定位。缺少复合键的一部分时不会用剩余列定位

</details>

<details>
<summary><b>连接与安全</b></summary>

- 连接 CRUD + 8 色标签 + 嵌套分组；SSH 隧道（密码/私钥）+ SSL/TLS
- **连接配置导入/导出**：导出走白名单，排除密码、私钥及证书路径。导入时整体校验，重名自动改名，使用 SSH 私钥的连接需重新选择本机文件
- **右键测试连接**：不用进编辑弹窗就能验证连通性（返回服务端版本与往返耗时）
- 更换认证目标前先关闭关联标签，并确认其他窗口和传输任务已释放连接。数据库密码、SSH 密码和私钥口令分别处理，认证目标变化后需重新提供相应凭据
- 记住的密码由 macOS `safeStorage` 加密。加密服务不可用时每次询问，传输任务按需单次询问
- 连接级只读模式：写语句被 **SQL AST 白名单**拦截（node-sql-parser，解析失败 fail-closed）
- 断线检测 + 自动重连横幅；三级危险操作确认（二次确认/输对象名/生产红标自动升级）

</details>

<details>
<summary><b>对象浏览 · 导入导出 · 应用壳</b></summary>

- 5 层库表树（6 类对象：表/视图/存储过程/函数/触发器/事件）、字段名反查搜索、树展开记忆
- **MySQL 对象生命周期**：在可写连接中通过连接右键、库列表尾部或命令面板 `:建库` 新建数据库，核对实时 SQL 预览。删除数据库须输入库名确认
- **5 类对象新建模板**（视图 / 存储过程 / 函数 / 触发器 / 事件；建表走可视化设计器，不在此列）+ 视图「改定义」；模板一律单条语句、DDL 执行后自动刷新树
- **表级三件套**：重命名（F2，⇧F2 进设计器）、复制表（仅结构 / 结构+数据）、维护（优化 / 分析 / 检查表，服务端回执）
- **分组管理**：新建/重命名/删除空分组，空分组也可见（不会「建完就消失」）
- 详情面板：**表 / 行**双页签；表页含表信息、数据/索引大小、schema 缓存年龄、字段（注释常驻）与建表语句 DDL；行页即行检查器
- **只读结构页（0.10.0）**：数据/结构切换，概览/字段/索引/外键；索引按需加载，编辑仍走设计器
- 可视化表设计器（字段/索引/外键三 Tab + 差异 ALTER + DDL 预览）
- 导入 4 格式（csv/tsv/xlsx/json）向导；**0.10.0** 增加 Rows/SQL 双预览、空字段 NULL/空串语义、逐列「解析为」（自动/文本/数字/日期/布尔），预览与 worker 执行同源
- 导出 5 格式（xlsx/csv/json/sql/markdown）。整库逐张重查基础表，不含视图，支持 SQL 和 Markdown，默认 SQL。
- **导出四范围**（选区 / 已加载 / 全部匹配 / 整库），每项标注是「快照」还是「重查」
- 导出 **MySQL 二进制值**时，CSV、Markdown 和 Excel 以 `0x` 加小写十六进制表示字节，空二进制写作 `0x`。Excel 每格最多保留 16,382 个完整字节。发生截断时，完成页和传输任务显示受影响的单元格总数和前三处坐标。要保留更长的二进制值，可选 CSV、Markdown、SQL（如 `X'00ff'`）或 JSON（如 `{"type":"Buffer","data":[0,255]}`）。
- CSV 和 TSV 最多读取开头 4 MiB 做预览，按确认的编码与分隔符分批写入。取消会停止后续批次，已提交的数据仍保留
- 文件内容变动后重新预检或扫描。失败明细不完整时无法自动重试，可在任务中心导出脱敏错误报告
- 脚本回执区分已执行、已提交、已回滚和结果未知。结果未知时先核对目标数据，避免重复写入
- **工具栏身份条**：连接 / 环境 / 库 / 对象四段常显，缺数据时如实写「未命名连接」而非拿 connId 顶替；按**可用宽度**在 full/compact 间切换（导出/导入/设计/粘贴收进「更多」菜单，保存与筛选永不折叠）
- **更新检查四态**：`unconfigured` / `failed` / `update` / `latest` —— 没配发布通道不会谎报「已是最新」
- **欢迎页 URL 粘贴（0.10.0）**：`mysql://` / `mariadb://` 解析后预填新建连接；**拖拽文件**：`.sql` 打开查询（不执行），`.csv/.tsv/.xlsx/.json` 进当前表导入向导
- macOS 原生菜单栏、原生交通灯、Liquid Glass 玻璃窗、三栏可拖拽布局、多标签、多窗口、会话恢复、三态主题、⌘K 命令面板
- **命令面板连接 scope（0.10.0）**：输入 `#` 按分组切连接；已连接定位到树，未连接走既有握手
- **状态栏结果透明度（0.10.0）**：行数 / 是否截断 / 列式字节 / 本次耗时集中显示；工具栏主题与行高下沉到偏好设置（⌘,）
- **标签右键 8 项**（关闭 / 固定标签 / 关闭其他 / **关闭左侧** / 关闭右侧 / **关闭全部** / 在树中定位 / 复制完整对象身份）、中间清单右键与 ↑↓ 巡行（单击选中、双击或 Enter 打开）

</details>

## 整体架构

**npm workspaces monorepo**，三层清晰分离：纯逻辑层（可离线单测）→ Electron 主进程 → React 渲染层。

```
┌──────────────────────────────────────────────────────────────┐
│  渲染层 (React 19)  apps/desktop/renderer/src                  │
│  ─ 三栏 UI：库表树 · 多标签工作区 · 详情面板                      │
│  ─ 虚拟滚动网格（行 DOM 池化 + 绝对定位）                         │
│  ─ CodeMirror 编辑器（lazy chunk，首屏 0 字节）                   │
│  ─ backend.ts：有 IPC 走真实现，纯浏览器 dev 自动降级 demo 后端    │
│  ─ 只解码可视区，从不 decodeAll/materialize                       │
└───────────────▲──────────────────────────────────────────────┘
                │  列式 ArrayBuffer IPC（transfer，只解可视区）
                │  通道定义：shared/ipc-channels.ts 与 .cjs
┌───────────────┴──────────────────────────────────────────────┐
│  主进程 (Electron 44)  apps/desktop/src/main                   │
│  ─ window（Liquid Glass）· menu · window-manager（多窗口）       │
│  ─ ipc-handlers · session-registry · connection-store          │
│  ─ tunnel-manager（SSH）· transfer-manager · object-meta        │
│  ─ workers/：export / import / sql-script（utilityProcess）      │
│  ─ preload.cjs（sandbox 开启，必须 CJS）                         │
└───────────────▲──────────────────────────────────────────────┘
                │  依赖注入（core 包不认识 Electron）
┌───────────────┴──────────────────────────────────────────────┐
│  纯逻辑层 (packages/core-*)  无 Electron/React，纯函数可离线单测  │
│                                                                │
│   连接与驱动           数据与网格            安全与 SQL           │
│   core-connection      core-grid-view       core-sql-guard ★    │
│   core-driver-mysql    core-ipc-codec       core-sql-ident ★    │
│   core-ssh-tunnel      core-mutation ★      core-sql-editor     │
│   core-secret          core-filter          core-table-designer │
│   core-schema-cache    core-clipboard                           │
│                        core-import/export                      │
│   交互辅助：core-tree-view · core-command-palette · core-history │
└──────────────────────────────────────────────────────────────┘
        ★ = 承载「红线」的关键包（见下方设计红线）
```

### 数据流

```
MySQL（mysql2）/ PostgreSQL（pg-cursor）──▶ 主进程拉取 ──列式编码──▶ ArrayBuffer(transfer)
                                                                       │
                                                                       ▼
                        渲染层只解码可视区 ──▶ 虚拟滚动网格（行 DOM 池化，key=全局行号）
```

- 查询预览按请求和语句隔离。在 128、512、2,048 行且累计估算不超过 1 MiB 时推送，最终回执替换预览。取消或报错后不会自动重发 SQL。
- 状态栏的「结果缓存」只统计窗口内表、结果和快照持有的列式缓冲区。超过 256 MiB 时优先释放最久未用的后台数据。当前、固定、编辑中及快照数据受保护，因此允许暂时超过预算。返回已释放的标签时手动刷新表格或核对 SQL 后重跑。
- **写操作**：网格脏单元格 → `core-mutation` 构造 INSERT/UPDATE/DELETE → `core-sql-guard` AST 校验 → **逐条 SQL 原文预演** → 用户确认 → 事务提交。**只提交被编辑的单元格**。
- **只读拦截**：两层，**只有第二层算数** —— UI 置灰只是体验，真正的安全层是主进程 `core-sql-guard` 的 AST 白名单（快捷键/粘贴/编辑器都能绕过 UI）。
- **取消**：MySQL 查询走 `KILL QUERY`，PostgreSQL 查询由独立管理连接发送取消请求，导入导出终止对应的 `utilityProcess`。

Redis 使用独立键浏览器和按页 IPC，保留键、字段和成员的原始字节。主进程在选定 DB 的会话内核对命令、权限和预演，停止在途读取时释放连接。 [Redis IPC](apps/desktop/README.md#redis-ipc)

MongoDB 使用独立文档浏览器。驱动按游标分批读取 BSON，列表使用列式载荷、类型码和缺失位图。详情按需获取。主进程限定查询结构并保管一次性写入预演。 [MongoDB IPC](apps/desktop/README.md#mongodb-ipc)

### 模块职责

| 包 | 职责 |
|---|---|
| `core-connection` | 连接配置模型 / 校验 / 生命周期状态机 |
| `core-driver-mysql` | mysql2 封装：流式 / KILL QUERY 取消 / 元数据 introspect（R10 参数规范直接决定数据正确性） |
| `core-driver-postgresql` | PostgreSQL 业务与管理连接、目录、游标读取及取消 |
| `core-driver-redis` | Redis 选库、按页读取、只读命令守卫及单键修改 |
| `core-driver-mongodb` | MongoDB 直连、BSON 保真、游标分页、受限查询及单文档字段修改 |
| `core-ipc-codec` | 列式 ArrayBuffer 编解码（只解可视区，内存有界） |
| `core-grid-view` | 网格视图模型：虚拟滚动可视区 / 选择模型 / 键盘导航 / 排序三态 |
| `core-mutation` ★ | 脏单元格 → SQL（头号红线的落地处；`isEditable()` 是可编辑判定的唯一权威） |
| `core-sql-guard` ★ | SQL 只读守卫 / 危险分级（AST 白名单，node-sql-parser，fail-closed） |
| `core-sql-ident` ★ | MySQL 和 PostgreSQL 标识符转义（零依赖，渲染层可引入） |
| `core-sql-editor` | 编辑器纯逻辑：语句拆分（字符串/注释感知）、补全、格式化、lint、EXPLAIN 判定 |
| `core-schema-cache` | schema 磁盘快照 + 行定位策略（主键/唯一键/none） |
| `core-secret` | safeStorage 凭据加密（替换已停止维护的 keytar） |
| `core-ssh-tunnel` | SSH direct-tcpip 转发（ssh2 可注入，单测不起真服务） |
| `core-filter` / `core-clipboard` | 筛选构建器 / 剪贴板序列化 |
| `core-import` / `core-export` | 导入导出（跑在 utilityProcess） |
| `core-tree-view` / `core-command-palette` / `core-history` | 树视图模型 / 命令面板 / 历史库（node:sqlite） |
| `core-table-designer` | 表设计器差异 DDL |

> 每个包的详细契约见 [`packages/README.md`](packages/README.md)；主进程安全基线见 [`apps/desktop/README.md`](apps/desktop/README.md)。

## 快速开始

### 下载与升级

从 [0.20.0 版本页](https://github.com/canyuexiyang/db-studio/releases/tag/v0.20.0) 下载 `DB-Studio-0.20.0-arm64.dmg` 和 `SHA256SUMS-0.20.0.txt`。面向 Apple Silicon 和 macOS 26+，使用 ad-hoc 签名，未经 Apple 公证。

把两份文件放在同一目录，在该目录执行以下命令，确认 DMG 文件名后显示 `OK`。文件缺失或校验失败时请停止安装。

```bash
grep '  DB-Studio-0\.20\.0-arm64\.dmg$' SHA256SUMS-0.20.0.txt | shasum -a 256 -c -
```

升级前先保存查询文件、处理待提交修改并等待后台任务结束。退出旧版，保留原应用副本，再把 DMG 内的 DB Studio 拖到「应用程序」。初次启动如遇系统拦截，请先确认下载来源及本机安全策略。

从 0.19.2 升级时保留原连接、加密凭据和偏好设置。正常解锁后可直接复用已保存的连接。首次使用系统加密或授权发生变化时，macOS 可能要求确认。 [本版改动](docs/product/plan-0.20.0-iteration.md) · [安装包与历史版本](docs/RELEASES.md)

### 环境要求

| 项 | 要求 |
|---|---|
| macOS | **26.0+**（Liquid Glass 需要；低版本自动降级为 CSS 毛玻璃，见[环境限制](#系统与环境限制)） |
| Node.js | 根项目要求 ≥ 22.13 |
| 数据库 | MySQL 8.0+、PostgreSQL 16、Redis 7.4 或 MongoDB 8.0。真库测试需准备相应的本地 fixture |

### 安装与运行

```bash
# 1. 安装依赖（npm workspaces）
npm install

# 2. 开发模式：起真实 Electron 应用（build + electron）
npm run start

# 3. 纯浏览器 dev（无需 Electron / 数据库，自动用 demo 后端调 UI）
npm run e2e:ui          # 起 vite dev server + 跑 UI 回归
#   或手动：cd apps/desktop/renderer && npm run dev
```

> **纯浏览器模式**：渲染层 `backend.ts` 检测不到 `window.dbStudio` 时自动降级为 demo 后端（内存假数据），无需数据库即可调 UI。这是 UI 开发/回归的默认方式。

### 本地 MySQL fixture（跑真库测试需要）

按 [S5 fixture 指南](spike/s5-fixture-ipc/README.md)启动专用 MySQL 容器并生成 `bench` 种子数据，宿主端口为 `13306`。已有 fixture 可以复用，初始化种子会重建基准表。

### 本地 PostgreSQL 16 fixture

阶段 1 的源码验收使用独立的 PostgreSQL fixture。宿主端口为 `127.0.0.1:15432`，TLS 证书由容器临时生成。常规 `npm run e2e:pg` 使用两个临时库和一个受限角色。启用 `DB_STUDIO_E2E_KEYCHAIN=1` 的独立专项时，还需将第三个临时库（后缀 `_c`）纳入本轮创建和清理授权。 [PostgreSQL fixture 指南](spike/postgresql-fixture/README.md)

### 本地 Redis 7.4 fixture

阶段 2 使用独立 Redis 实例，回环端口为 `16379` 和 `16380`。运行 `npm run e2e:redis` 前按指南核对本轮测试实例、DB 和键前缀。 [Redis fixture 指南](spike/redis-fixture/README.md)

### 本地 MongoDB 8.0 fixture

阶段 3 使用两个隔离的 MongoDB 8.0.40 TLS 实例，回环端口 `37017` 对应单机，`37018` 对应单节点副本集。运行 `npm run e2e:mongodb` 前核对本轮实例、库名和账号。 [fixture 指南](spike/mongodb-fixture/README.md) · [验收入口](docs/product/PLAN-0.19.0-迭代清单.md#mongodb-真库与回归)

## 打包与构建

### 构建（不打包）

```bash
npm run build           # 渲染层 + 主进程 + preload + 复制 workers
npm run build:renderer  # 仅渲染层（vite build）
npm run build:main      # 仅主进程
npm run build:preload   # 仅 preload
npm run clean           # 清理 dist（独立命令，构建链本身零删除）
```

### 打包成 macOS 应用

```bash
npm run dist            # 构建 arm64 .app 与 .dmg，未运行 dist:dir 的逐层重签流程
npm run dist:dir        # 构建 + 只打 .app 目录 + ad-hoc 重签 + 自检（本机验证用）
```

默认产物输出到 `apps/desktop/release/`。复现正式分发时，先用 `dist:dir` 完成逐层重签，再以签过名的应用作为 `--prepackaged` 输入制作 DMG。构建命令都显式禁止自动上传。

自 0.15.0 起，[资源核对脚本](scripts/package-resources.mjs)按当次 Vite 与 worker 清单选择文件，并在打包后核对 `app.asar`。源码目录中遗留的旧构建不会被带入安装包。

### 版本号

**唯一来源是根 `package.json` 的 `version`**（electron-builder 写入 `Info.plist`，子包版本不参与）。变更后同步根锁文件。发布记录见 [`docs/RELEASES.md`](docs/RELEASES.md)。

### 单独验收候选包

在仓库根目录运行。使用新目录存放候选包和测试配置，可以保留当前安装和工作区。执行涉及真库的测试前先核对测试库与授权范围。

```bash
mkdir -p .tmp
candidate="$(mktemp -d "$PWD/.tmp/verify-release.XXXXXX")"
DB_STUDIO_PACK_DIR="$candidate/app" npm run dist:dir
app="$candidate/app/mac-arm64/DB Studio.app"
codesign --verify --deep --strict "$app"
DB_STUDIO_INSTALLED_APP="$app" DB_STUDIO_VERIFY_PROFILE="$candidate/profile" npm run verify:installed
```

验收脚本包含 CDP 冷启动探活与重试。若启动失败，请先检查应用路径、版本、签名及启动日志。传输界面回归另按[验证说明](#验证)执行。

### 打包关键点（`electron-builder.yml`）

- **签名**：`pack-dir.mjs` 逐个重签内嵌框架和 Helper，保留原有标识和 entitlements，最后签外层。只读校验运行 `codesign --verify --deep --strict`。本地包使用 ad-hoc 签名。
- **隔离验收**：`DB_STUDIO_PACK_DIR` 可指定打包输出目录。验收时用 `DB_STUDIO_INSTALLED_APP` 指向复制后的应用，用 `DB_STUDIO_VERIFY_PROFILE` 隔离主进程数据和 Chromium 存储。
- **原生模块**：`electron-window-glass` 自带 arm64/x64 预编译 N-API 产物，**无需 rebuild**（`npmRebuild: false`）；`.node` 不能从 asar 加载 → `asarUnpack: **/*.node`。
- **workspaces 运行时依赖**：EB 只自动收集根 `dependencies` 闭包，对 workspace 提升有缺陷 → `mysql2` / `electron-window-glass` / `node-sql-parser` / `@dbstudio/core-import` 等用 `extraResources` 显式复制到 `Contents/Resources/node_modules/`（asar 外）。**新增运行时依赖要同步维护 `electron-builder.yml` 的 `extraResources`。**
- **更新通道**：`electron-builder.yml` 的 `publish:`（GitHub provider）**只在打 dmg 时才生成 `app-update.yml`**，`--dir` 产物不会有 → `pack-dir.mjs` 在 **ad-hoc 重签之前**补写 `Contents/Resources/app-update.yml`（重签后写会破坏签名）。`electron-updater` 及其 16 个运行时依赖闭包同样要走 `extraResources`。
- **发布**：有 `publish:` 段后打包必须显式 `--publish never`（EB 默认 `onTagOrDraft` 会尝试上传）。Release 资产**必须同时上传 `latest-mac.yml`**，否则应用内检查更新只能如实报 `failed`。

> 完整打包陷阱（宿主 brokered-fs shim、safe-delete 护栏、NODE_OPTIONS 清理等）见项目长期记忆与 `docs/devlog/`。

## 适配芯片

| 架构 | 支持 | 说明 |
|---|---|---|
| **Apple Silicon（arm64）** | ✅ 主要目标 | 默认打包架构（`electron-builder.yml` target = arm64）；开发与全部性能实测在 **Apple M5 Pro（15 核 / 48GB）** 上完成 |
| **Intel（x64）** | 未验收 | 原生玻璃依赖包含 `darwin-x64.node`。仓库的 `dist` 和 `dist:dir` 命令固定为 arm64，当前发行仅提供 Apple Silicon 安装包 |

- 架构判断与玻璃降级在 `apps/desktop/src/main/window.ts`；原生模块按 `process.arch` 自动选 `.node`。

## 支持的客户端

DB Studio 是**桌面客户端应用**，本身不是服务端。这里的「客户端」指 DB Studio 能作为客户端连接的目标数据库：

| 数据库 | 状态 | 驱动 |
|---|---|---|
| **MySQL 8.0+** | 持续支持 | `mysql2` |
| PostgreSQL 16 | 0.17.0 首次接入 | `pg`、`pg-cursor` |
| Redis 7.4 | 0.18.0 首次接入，单实例直连 | `@redis/client` |
| MongoDB 8.0 | 0.19.0 首次接入，单机和指定副本集主节点直连 | `mongodb` |

连接形态：
- **直连**：主机 / 端口 / 用户 / 密码 / 默认库
- **SSH 隧道**：MySQL 与 PostgreSQL 可通过密码或私钥认证的跳板机连接，无需监听本地端口
- **SSL/TLS**：支持 CA、客户端证书和私钥。PostgreSQL、Redis 和 MongoDB 手工创建连接时默认验证证书链与目标主机名

[PostgreSQL 上手](#postgresql-上手) · [Redis 上手](#redis-上手) · [MongoDB 上手](#mongodb-上手) · [多引擎方案](docs/product/PLAN-多引擎接入.md#阶段-3-实施状态)

**运行 DB Studio 的宿主客户端**：仅 **macOS 桌面**（不做 Windows / Linux / Web / 移动端，见[环境限制](#系统与环境限制)）。

## 系统与环境限制

### 硬性限制

| 限制 | 说明 |
|---|---|
| **仅 macOS** | 明确不做 Windows / Linux / Web / 移动端（PRD §三 非目标）。窗口用了 `transparent: true` + macOS 原生玻璃，跨平台无意义 |
| **macOS 26.0+ 才有原生玻璃** | 系统版本判断用 `os.release()`（Darwin 内核主版本 ≥ 26）。低于此版本 `applyGlass()` **自动降级为 CSS 毛玻璃**（`mode: 'css'`），功能不受影响，只是少了原生 Liquid Glass 质感 |
| **仅简体中文** | UI 文案只做简体中文，不做多语言（PRD §三 非目标） |
| **单机自用** | 不做登录 / 团队协作 / 云同步 / 账号体系 / License（PRD §三 非目标） |

### 玻璃窗口的四条降级路径（`applyGlass()` 永不抛异常）

| 情况 | mode | 结果 |
|---|---|---|
| 非 macOS | `none` | 平台不支持，普通窗口 |
| Darwin < 26 | `css` | 系统版本不足，CSS 毛玻璃降级 |
| 用户在设置中关闭 | `css` | 尊重用户选择 |
| 原生模块加载失败 | `css` | 异常兜底（截断到 120 字符） |

`onLowFps()` 提供低帧率降级判断，当前未接入网格滚动采样。

### 开发/构建环境注意

- **两套 tsconfig 互不包含**：根（packages + 主进程，pure Node lib）+ renderer（DOM + JSX），`npm run typecheck` 串联两者，**改动后必须全绿**。
- **`@dbstudio/*` 别名四处同步**：根 tsconfig `paths` / `vitest.config.ts` alias / renderer tsconfig / renderer vite.config.ts（main 进程另有一份子集），漏一处会「typecheck 过但测试 fallback 到 node_modules」。对象形式 alias 的**子入口必须排在主入口之前**，否则拼成 `.../index.ts/subpath` 解析失败。
- **preload 必须是 `.cjs`**：sandbox 开启时 ESM preload 会失败。
- **渲染层产物必须 `base: './'`**：`file://` 下绝对路径会解析到磁盘根 → 全白屏（而主进程 IPC 全通，调接口测不出来）。
- **e2e 复用本机 Chromium**：`~/Library/Caches/ms-playwright/`，缺失时设 `PLAYWRIGHT_CHROMIUM_EXECUTABLE`。

## 验证

```bash
npm run typecheck       # 两套 tsconfig，0 error
npm test                # vitest 全部单测
npm run check:bundle    # 构建渲染层，首屏 ≤ 1.5 MB，编辑器 ≤ 150 KiB gzip
npm run e2e:workspace   # 工作区生产构建回归，先运行 check:bundle
npm run e2e:query       # Chromium 查询与草稿回归，无需 MySQL
npm run build           # 生成当前桌面端及生产 worker
npm run e2e:script:data # 在本机 MySQL 回读生产脚本 worker 的执行结果
npm run e2e:transfer    # 流式导入导出和真库回读
npm run e2e:pg          # PostgreSQL 16 真库、Electron 操作和独立回读
npm run e2e:redis       # Redis 7.4 真库、Electron 操作和独立回读
npm run e2e:mongodb     # MongoDB 8.0 TLS 真库、Electron 操作和独立回读
DB_STUDIO_USE_DIST=1 npm run e2e:transfer:ui # 验证本次构建的传输与查询预览
npm run check:resources # 先运行 build，核对应用文件清单并报告未打包的构建残留
npm run verify          # 类型、动作目录、单测、体积、运行时构建、资源核对与端到端回归
npm run verify:installed # 已安装 .app 的真机验收（含版本一致性断言）
npm run verify:traffic-lights # 原生交通灯像素级门禁（6 项，渲染层之外验证）
```

日常 `verify` 使用替身或一次性测试凭据。真实加解密、退出重开与跨版本升级需单独运行[钥匙串专项](docs/product/plan-0.20.0-iteration.md#跨启动专项)。

`verify` 在本次桌面构建上运行 `e2e:transfer:ui`。独立验包时不设 `DB_STUDIO_USE_DIST`，用 `DB_STUDIO_INSTALLED_APP` 指定应用。`verify:installed` 和 `verify:traffic-lights` 仍须单独运行。原生菜单、真实输入法、系统剪贴板及完整焦点矩阵另行人工验收。各版本的实测结果与发版门禁基线见[版本总览](docs/RELEASES.md#版本总览)。

> 🔴 **不跑 `npm run verify` 不许宣告完成**（AGENTS.md §五）。
> 🔴 **门禁必须能证伪**（AGENTS.md 红线 14）：改 DDL/对象生命周期必跑 `e2e:ddl:real`——`e2e:ui` 那层的 demo 后端 `mutationApply` 恒返回 `committed:true`，**测不出 SQL 拼错**。

## 文档地图

完整索引见 **[`docs/README.md`](docs/README.md)**。

| 目录 | 内容 |
|---|---|
| [`docs/RELEASES.md`](docs/RELEASES.md) | **版本发布记录与门禁基线**（发版后追加；GitHub Release 说明从这里摘） |
| [`docs/product/`](docs/product/) | PRD v1.0 定稿 + v1.1/v1.2 增量 + REQ 需求文档（**改功能前先查**） |
| [`docs/engineering/`](docs/engineering/) | 技术评审 / Spike 实测报告 / 专项决策实测（代码注释按 §章节号引用） |
| [`docs/research/`](docs/research/) | 竞品调研与功能路线图（唯一维护版本） |
| [`docs/devlog/`](docs/devlog/) | 每日开发日志（真机踩坑都在这，只追加不改写） |
| [`docs/design/`](docs/design/) | **设计系统 + UI/前端开发规范**（视觉、组件、代码组织、命名、迁移与 PR 清单的唯一执行手册） |
| [`docs/design-mockups/`](docs/design-mockups/) | 设计稿 + 双主题真实截图 + 截图脚本 |
| [`docs/archive/`](docs/archive/) | 已被取代的历史文档（⚠️ 不要据此实现功能） |
| [`AGENTS.md`](AGENTS.md) | AI 编码代理工作规范：红线 / 禁止操作 / 命令速查（样式细则见 `docs/design/`） |

## 设计红线

这些是代码评审的**一票否决项**（完整清单见 [`AGENTS.md`](AGENTS.md) §四）：

1. **只提交被编辑的单元格**，绝不整行覆盖；任何写操作先给可逐条预览的 SQL 原文
2. **无主键/唯一键 → 网格只读**；可编辑判定只问 `isEditable()`，UI 不许自判
3. **密码绝不明文落盘**（经 safeStorage）；只读连接的写语句必须被 AST 白名单拦截
4. **数据保真三件套**：NULL ≠ 空串 / BIGINT > 2^53 不丢精度 / DATETIME(6) 微秒不丢
5. **虚拟滚动纪律**：只渲染可视区 + 缓冲，滚动路径禁止对象分配，绝不 `decodeAll()`
6. **CodeMirror 首屏 0 字节**，首屏 bundle ≤ 1.5MB（`check:bundle` 是门卫）
7. **取消 = 真取消**（KILL QUERY / kill utilityProcess）
8. ❌ 结果集改回 JSON / ❌ 手写 sheet XML 替代 exceljs（日期会退化成裸数字 = 数据损坏）

**明确不做**（PRD §三 非目标）：数据/结构同步、ER 图、BI 图表、定时任务、权限管理、服务器监控、存储过程调试器、团队协作/云同步、跨平台、多语言。

## License

[MIT](LICENSE) © DB Studio

---

<div align="center">

**为「快」而生。** 如果你也受够了「改两个字段要等三秒」，欢迎试用。

</div>
