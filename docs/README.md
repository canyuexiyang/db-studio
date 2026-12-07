# 文档索引

DB Studio 的全部文档资产。**日常开发只需要看 `AGENTS.md` + 本索引指向的四类文档**：需求看 `product/`，设计/样式看 `design/`，技术决策看 `engineering/`，踩坑记录看 `devlog/`。

```
docs/
├── RELEASES.md     版本发布记录与门禁基线（发版后追加；GitHub Release 说明从这里摘）
├── product/       产品需求（PRD 与需求增量）—— 改功能前先查这里
├── engineering/   技术评审、Spike 实测报告、专项决策实测
├── research/      竞品调研与功能路线图（唯一维护版本）
├── devlog/        每日开发日志（按日期，只追加不改写）
├── design/        设计系统、样式与前端开发规范（唯一执行手册）
├── design-mockups/ 设计示意图、双主题真实截图、截图脚本
└── archive/       已被取代的历史文档（留档，不要据此实现）
```

---

## product/ — 产品需求

| 文档 | 说明 | 状态 |
|---|---|---|
| [`product/PRD-v1.0.md`](product/PRD-v1.0.md) | **PRD 定稿主文档**（1500 行）。问题定义、目标与成功标准、非目标清单、用户故事、Navicat 对标取舍、六大模块功能详述、性能预算硬约束、视觉与交互规范、快捷键体系、数据本地化、验收标准、验证方法论附录 | ✅ 唯一维护版本 |
| [`product/PRD-v1.1-功能增量.md`](product/PRD-v1.1-功能增量.md) | R1 竞品对齐轮的功能增量（按 §6.1~§6.7 模块组织） | ✅ 已交付 |
| [`product/PRD-v1.2-功能增量.md`](product/PRD-v1.2-功能增量.md) | v1.2 六大板块（P1-A/P1-B/P1-C/P2/S/W）+ 明确不做 + 红线复核清单 + 度量口径 | ✅ 已交付 |
| [`product/REQ-v1.2-SQL编辑器增强.md`](product/REQ-v1.2-SQL编辑器增强.md) | S0~S4 需求（EARS 表述）：格式化决策门、SQL 专属高亮、表名提示、字段属性提示 | ✅ 已交付 |
| [`product/REQ-v1.2-窗口原生控件.md`](product/REQ-v1.2-窗口原生控件.md) | W 板块需求：原生交通灯让位（含「明确不做自绘按钮」）。⚠️ **§一「灯已存在」的结论已被 v1.3 证伪**，见文首更正 | ⚠️ 部分作废 |
| [`product/REQ-v1.3-缺陷清理.md`](product/REQ-v1.3-缺陷清理.md) | 2026-09-29 用户真机反馈的 6 项缺陷：逐项根因、修复方案、验收口径与状态。含**推翻 v1.2 窗口结论的探针对照表** | ✅ 已交付（**v0.5.0 已发布**；剩 2 项人工终验） |
| [`product/REQ-0.7.0-研发任务清单.md`](product/REQ-0.7.0-研发任务清单.md) | **0.7.0 研发任务清单**：依据 2026-10-12 深度调研报告建立的 1 个版本大任务 + 52 个原子子任务。含任务总表、逐项详述（报告引用/问题点/任务内容与功能点/交付验收/依赖）、R01–R16 与 I01–I29 双向映射、P0 问题汇总、证据定位与待确认问题。⚠️ 按**软件版本号**命名（0.x），与 PRD 批次 v1.x 区分 | ✅ 52/52 已完成（v0.7.0 已出包安装） |
| [`product/AUDIT-0.7.1-产品与实现审计.md`](product/AUDIT-0.7.1-产品与实现审计.md) | **0.7.1 产品与实现审计**：文档盘点 + 四路代码级实审 + 真机截图视觉检查，得出 **22 条改进清单**（0.7.2 的全部输入）。每条都带「证据=文件:行号」，不采信 agent 转述 | ✅ 22/22 已落地（v0.7.2） |
| [`product/REQ-0.7.1-修复迭代.md`](product/REQ-0.7.1-修复迭代.md) | **0.7.1 修复迭代**：真机反馈 4 项（影响行数口径 / 工具栏按钮折行 / 清单单击语义 / 连接十几分钟失效）的根因（核到代码行）、对标口径、修法与非目标 | ✅ 已交付（**v0.7.1 已发布**） |
| [`product/REQ-0.7.2-审计落地迭代.md`](product/REQ-0.7.2-审计落地迭代.md) | **0.7.2 审计落地迭代**：审计 22 条拆 27 个子任务的逐项设计、关键取舍、门禁抓出的顺带修复（含「⌘R 执行全部只跑光标那条」的存量缺陷） | ✅ 27/27 已完成（**v0.7.2 已发布**） |
| [`product/AUDIT-0.7.2-交互完备性排查.md`](product/AUDIT-0.7.2-交互完备性排查.md) | **0.7.2 交互完备性排查**（右键与操作入口全量对照）：宿主分级菜单 + 树侧菜单逐项枚举 → 与 Navicat / TablePlus / Sequel Ace 对照，列出 11 项缺口 + 1 项自查补口。起因是一句「连接右键没有新建库」 | ✅ 12/12 已落地（v0.7.3） |
| [`product/REQ-0.7.3-交互完备性落地.md`](product/REQ-0.7.3-交互完备性落地.md) | **0.7.3 交互完备性落地**：12 项缺口的实现路径与 10 条关键取舍（DDL 唯一构造处 / 守卫层兜底边界 / toast 与定位时序 / 删库比删表更严 / 复制表两通道 / 分组派生 / F2 让位 / 模板单语句） | ✅ 11/11 子任务已完成（**v0.7.3 已发布**） |
| [`product/PLAN-版本迭代任务清单-2026-11-10.md`](product/PLAN-版本迭代任务清单-2026-11-10.md) | **0.7.4~0.8.0 三版的唯一范围依据**：2026-11-10 全项目只读审计（7 章）→ 缺陷优先级四象限 → 工单 #35–#59 与版本排期推理。⚠️ **文首「落地进展」一节已回填实际结果，订正了当时两处误判**（0.8.0 的"占用语义"多数已落地；#79 前提部分不成立），正文 §1–§3 保留当时推理 | ✅ 三版全部落地（0.7.4 / 0.7.5 / 0.8.0） |
| [`product/PLAN-0.10.0-迭代清单.md`](product/PLAN-0.10.0-迭代清单.md) | **0.10.0 唯一范围依据**：DBDelve 借鉴轮 P0/P1/P2 共 11 项（行检查器 / 计划可视化 2.0 / 导入 SQL+空值 / 结构页 / 连接面板 / 状态栏 / FK 补全 / URL 欢迎页 / 拖拽 / 表体积 / 工具栏减负）+ 边界、验收与门禁 | ✅ 已发布，verify 全链通过，未运行 verify:installed |
| [`product/PLAN-0.11.0-迭代清单.md`](product/PLAN-0.11.0-迭代清单.md) | **0.11.0 规划与实际交付**：表头列选择和整列复制、快捷键面板、最近 SQL、窄窗口状态栏及门禁修订。完成项和挂账见 §8 | ✅ 已发布 |
| [`product/PLAN-0.12.0-迭代清单.md`](product/PLAN-0.12.0-迭代清单.md) | **0.12.0 迭代纪要**：查询工具栏、历史与快照、关闭保护、传输完整性、宽表性能及 macOS 验收 | 已实现，发布见版本记录 |
| [`product/ACTION-CATALOG-自动生成.md`](product/ACTION-CATALOG-自动生成.md) | **动作目录（自动生成，勿手改）**：由 `npm run gen:actions` 从 `action-catalog.ts` 生成，`verify` 里有 `--check` 漂移门禁 | 🤖 自动生成 |

## 发布记录

| 文档 | 说明 |
|---|---|
| [`RELEASES.md`](RELEASES.md) | **版本发布记录**：每版主题、门禁基线、分发方式（Release 资产名与校验、本机安装结果）、遗留项。**打包发版后追加一条**，GitHub Release 的说明从这里摘 |
| [`DEV-2026-11-11-三版收尾.md`](DEV-2026-11-11-三版收尾.md) | **0.7.4 / 0.7.5 / 0.8.0 三版研发合并纪要**：总览表、22 项改动的定位与取舍、6 处证伪验证记录、遗留清单。三版未各自单开 REQ（内容已在 `RELEASES.md` 逐版详述），此文档做横向汇总与索引 |


## engineering/ — 技术决策与实测

| 文档 | 说明 |
|---|---|
| [`engineering/AUDIT-0.11.0-项目审查与下一版建议.md`](engineering/AUDIT-0.11.0-项目审查与下一版建议.md) | **0.11.0 项目审查**：查询工具栏修复、导出与会话风险、验证证据及下一版候选 |
| [`engineering/TECH-REVIEW-v1.0.md`](engineering/TECH-REVIEW-v1.0.md) | **技术评审报告**。依赖与版本核验、进程与边界架构、IPC 数据传输、原生玻璃三形态、核心机制工程方案（网格编辑红线 / 只读 AST 白名单 / 长查询取消 / mysql2 参数规范 / Schema 缓存 / SSH 隧道）、性能预算复核、工期评估。**代码注释里被大量按 §章节号引用** |
| [`engineering/SPIKE-REPORT-v1.0.md`](engineering/SPIKE-REPORT-v1.0.md) | **Spike 验证报告**。S1 玻璃窗 × 虚拟网格 FPS、S5 千万行 fixture + 列式 IPC、S2 冷启动、S3 百万行 xlsx 导出、S4 打包与签名。含推翻上游论证的两处更正 |
| [`engineering/S0-格式化体积实测-2026-09-29.md`](engineering/S0-格式化体积实测-2026-09-29.md) | S0 决策门实测报告：为什么拒绝 `sql-formatter` 而走自研轻量格式化（含判定规则、可复现口径、能力对照诚实清单） |
| [`engineering/T13-键盘矩阵验收清单.md`](engineering/T13-键盘矩阵验收清单.md) | **0.7.0 T13**：五焦点（连接树/网格/SQL 编辑器/命令面板/模态）键盘矩阵验收口径，脚本 `e2e:keys`。含「未就绪即跳过 ≠ 通过」判定规则 |
| [`engineering/T48-视觉与可用性核验清单.md`](engineering/T48-视觉与可用性核验清单.md) | **0.7.0 T48**：8 行场景的视觉/可用性核验清单（视觉微调而非换皮） |
| [`engineering/T50-文档事实校正.md`](engineering/T50-文档事实校正.md) | **0.7.0 T50**：6 条文档事实校正记录（旧结论与新实现冲突处的定稿口径） |

## research/ — 竞品调研

| 文档 | 说明 |
|---|---|
| [`research/竞品调研与功能路线图.md`](research/竞品调研与功能路线图.md) | **竞品路线图唯一维护入口**。顶部为 2026-10-12 最新结论与建议顺序；下文保留历史 8 款竞品对比、V1~V28 和附录编号。旧主观评分不再作为当前排名，最新 11 款竞品细节见下一行证据附件 |
| [`research/项目全景与竞品深度调研-2026-10-12.md`](research/项目全景与竞品深度调研-2026-10-12.md) | 0.6.0 工作区本轮证据附件：功能/菜单/交互盘点，11 款竞品官方资料，16 项发现和 29 项候选；附 DEMO 截图、文件指纹、实际验证日志。建议尚未批准实现，路线图仍以上一行主文档为唯一入口 |
| [`research/T51-竞品同机任务试验方案.md`](research/T51-竞品同机任务试验方案.md) | **0.7.0 T51**：四款工具同机同 fixture 的对照试验方案与场景表。**只交方案、不含实测数字**，也不给「谁更快」的结论 |
| [`research/DBDelve-深度分析与迭代清单-2026-11-23.md`](research/DBDelve-深度分析与迭代清单-2026-11-23.md) | **DBDelve 专项证据附件**（Rust/GPUI 原生多引擎客户端）：源码结构、界面分区、快捷键、计划/行检查器/结构页等可视化拆解，以及与 DB Studio 的对照和 P0-P3 迭代候选。**只提候选、不改路线图**；GPL-3.0，仅供设计参考，禁止复制代码 |

## devlog/ — 每日开发日志

按日期只追加，不改写。记录当日交付清单、**真机/真库抓到的 bug（单测全绿也照样漏的那类）**、决策取舍、门禁结果、遗留项。

| 日志 | 主题 |
|---|---|
| [`devlog/DEV-PROGRESS-2026-09-21.md`](devlog/DEV-PROGRESS-2026-09-21.md) | 打通「连接→定位表→查改数据」闭环 |
| [`devlog/DEV-PROGRESS-2026-09-22.md`](devlog/DEV-PROGRESS-2026-09-22.md) | 网格交互层与可视化骨架、IPC 接线、方法论沉淀 |
| [`devlog/DEV-PROGRESS-2026-09-24.md`](devlog/DEV-PROGRESS-2026-09-24.md) | SSH 隧道（ssh2）落地 |
| [`devlog/DEV-PROGRESS-2026-09-26.md`](devlog/DEV-PROGRESS-2026-09-26.md) | v1.0 收尾冲刺收官 + 三轮追加（安装后缺陷修复 / 右键菜单 / 自动握手） |
| [`devlog/DEV-PROGRESS-2026-09-26-r1.md`](devlog/DEV-PROGRESS-2026-09-26-r1.md) | R1 竞品对齐轮（40 项） |
| [`devlog/DEV-PROGRESS-2026-09-27.md`](devlog/DEV-PROGRESS-2026-09-27.md) | 连接编辑器布局重排 + 库/表级 SQL 脚本导入 |
| [`devlog/DEV-PROGRESS-2026-09-27-grid-row-gutter.md`](devlog/DEV-PROGRESS-2026-09-27-grid-row-gutter.md) | 网格 C 轮：行号列与整行操作（A19~A22） |
| [`devlog/DEV-PROGRESS-2026-09-29.md`](devlog/DEV-PROGRESS-2026-09-29.md) | v1.2 P1-A：补断层 V1~V7、构建链环境适配 |
| [`devlog/DEV-PROGRESS-2026-09-29-p1b.md`](devlog/DEV-PROGRESS-2026-09-29-p1b.md) | v1.2 P1-B：网格编辑深度 V8~V13 |
| [`devlog/DEV-PROGRESS-2026-09-29-v1.3-defects.md`](devlog/DEV-PROGRESS-2026-09-29-v1.3-defects.md) | **v1.3 缺陷清理**（6 项真机反馈）。含「系统 API 静默无效」的探针定位过程、假绿断言自查、门禁脚本自身写错的教训；收尾轮把缺陷 1 的「真机等 10 分钟」压成秒级自动化，并修掉「陈旧会话快照恢复出指向已删连接的标签」（跨运行污染现场）。**§九为 v0.5.0 打包全流程与 CDP 冷启动窗口** |
| [`devlog/DEV-PROGRESS-2026-10-13.md`](devlog/DEV-PROGRESS-2026-10-13.md) | **0.7.0 开工**：52 条任务规划 + 首条 P0 交付（T01/R01 重载前保护未提交改动）。含「脏格 Map 按位置索引 → payload 一变全丢」的根因、守卫长在 `loadTable` 内部的选择理由、乐观写入回滚。🔴 **教训：既有 e2e 断言对 R01 无证伪能力**（它们是在「脏格已被静默丢掉」的状态下写的，改完立刻变红）。另记环境事实：沙箱内 `.git` 写入不生效 |
| [`devlog/DEV-PROGRESS-2026-10-29-0.7.3.md`](devlog/DEV-PROGRESS-2026-10-29-0.7.3.md) | **0.7.3 交互完备性落地**：e2e 抓出的 4 个既有真缺陷（回执被刷新 toast 盖掉 / 设计器是唯一退不出的模态 / 建库后树不定位 / demo 后端恒返回同一份结构导致假绿）、`node-sql-parser` 不认 `DROP DATABASE` 与四类维护命令的守卫层缺口（兜底边界怎么收窄）、三个「看着像测试问题其实是设计问题」的坑（行内入口位置、树断言要按 key、菜单项要精确等值） |
| [`devlog/DEV-PROGRESS-2026-11-23-0.10.0.md`](devlog/DEV-PROGRESS-2026-11-23-0.10.0.md) | **0.10.0 DBDelve 借鉴轮**：11 项 P0/P1/P2 一次落地（行检查器/计划 2.0/导入 SQL+空值/结构页/连接面板/状态栏/FK 补全/URL 欢迎页/拖拽/表体积/工具栏减负）；记录「不新增写路径」「计划不执行查询」「导入预览与执行同源」等取舍与 `verify exit 0` 门禁 |
| [`devlog/DEV-PROGRESS-2026-11-11.md`](devlog/DEV-PROGRESS-2026-11-11.md) | **0.7.4 / 0.7.5 / 0.8.0 三版连发**：`e2e:ddl:real` 为什么是最大的一件事（demo 恒真导致 12 个 DDL 入口只有假绿验收）、6 个自己造成又被门禁抓到的坑（`var(--radius-sm)` 不存在致 CSS 静默失效 / 交通灯第二次环境假红 / 维护命令对坏表不抛异常 / 脏守卫单槽位致重载静默消失 / React 依赖数组漏 state / 结果预算采样外推）、`dist --publish never` 仍因缺 token 返回 exit 1（产物正常） |

## design/ — 设计系统与前端规范

| 文档 | 说明 | 状态 |
|---|---|---|
| [`design/UI-STYLE-GUIDE.md`](design/UI-STYLE-GUIDE.md) | **UI 与前端开发唯一执行手册**：设计原则、token（颜色/字体/间距/圆角/阴影）、字体排版、布局断点、组件与页面样式、交互与状态、代码组织、命名、格式、文档要求、迁移与 PR 清单。区分 🔴 强制 / 🟡 建议 / ⚪ 参考。视觉基线是 `design-mockups/dsh-ui-case/` | ✅ 生效（v1.0） |

## design-mockups/ — 设计资产

- `style-*.png` / `style-preview.html`：历史视觉风格探索稿（Apple / Cream / Mist / WeChat / Dark-Tech 五方案）。**现行基线见 `design/UI-STYLE-GUIDE.md` 与 `dsh-ui-case/`**
- `verify-*.png`：浅/深双主题真实截图（主界面、连接编辑器、SQL 脚本、网格行号列/右键菜单/横向滚动/行选中）
- `verify.mjs` / `verify-darktech.mjs` / `shot.mjs`：截图脚本（改样式后跑，人工比对双主题）
- `dsh-ui-case/`：DSH 风格四界面案例（工作台 / SQL 查询 / 命令面板 / 写入预演），含 `README.md`、可交互 `index.html` 与 8 张双主题截图。**是视觉基线，不是生产代码**
- `shots-installed/`：安装后真机截图（由 `scripts/capture-installed.mjs` 生成）

## archive/ — 历史留档（⚠️ 不要据此实现功能）

| 文档 | 被谁取代 | 保留原因 |
|---|---|---|
| `archive/REQUIREMENTS-v0.1.md` | `product/PRD-v1.0.md` | 最初的需求基线与技术选型论证；Redis/PG/Mongo 后续阶段能力矩阵设想 |
| `archive/PRD-v0.4.md` | `product/PRD-v1.0.md` | R1~R12 修订并入前的原始论证过程 |
| `archive/PRD-v0.5-修订增量.md` | `product/PRD-v1.0.md` | IPC 接线期原始增量、验证方法论最初表述 |
| `archive/R1-并行研发契约-2026-09-26.md` | `AGENTS.md` | 多代理并行协作的「文件所有权 + 预写共享管线」范式，可作模板 |
| `archive/竞品对比与功能迭代清单-2026-09-26.md` | `research/竞品调研与功能路线图.md` | 其他文档按 A19/B8/E4 编号引用时需要原始上下文 |
| `archive/概览-2026-09-28竞品调研.md` | `research/竞品调研与功能路线图.md` | 一页摘要的汇报样本 |

---

## 阅读顺序建议

**新人上手**：根目录 [`README.md`](../README.md)（架构与构建）→ [`AGENTS.md`](../AGENTS.md)（红线与规范）→ [`design/UI-STYLE-GUIDE.md`](design/UI-STYLE-GUIDE.md)（UI/前端执行手册）→ `product/PRD-v1.0.md` §一~§三（定位与非目标）。

**改界面/样式前**：`design/UI-STYLE-GUIDE.md` + `design-mockups/dsh-ui-case/`，再查 `product/PRD-v1.0.md` 对应 §6.x 小节 → `research/竞品调研与功能路线图.md` §3.5（确认不在「明确不抄」清单里）→ 相关 `devlog/`。

**做技术决策前**：`engineering/TECH-REVIEW-v1.0.md` + `engineering/SPIKE-REPORT-v1.0.md` —— 大量决策（E1~E4、D1~D7、R 系）有实测依据，**推翻决策要给实测数据**。

**遇到诡异问题时**：先翻 `devlog/`，真机踩坑基本都记在里面（尤其是「单测全绿但线上出错」的那类）。
