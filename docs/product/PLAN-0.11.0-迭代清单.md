# DB Studio 0.11.0 迭代清单（列选择轮 + 审查清偿轮）

> **来源**：2026-12-05 两轮全项目审查（本文档作者）+ codex 同日审查（`codex://threads/01a2445c…`，改动已全部落盘、verify 全链通过）。
> **范围**：20 项。用户明确需求「表头列选择 + 整列复制 + 多列 + 保留排序」为 P0 核心；其余为审查遗留清偿与体验补齐。
> **纪律**：不新增写路径（列选择是**只读选区**，不进脏单元格链路）；不引入新依赖；不碰 PRD §三 非目标；PostgreSQL 驱动**本轮不接入**（用户 2026-12-05 明确暂缓）。
> **状态**：2026-12-05 研发完成 **并已打包安装 + 发版**。`verify` 全链通过（exit 0）：单测 **2611 / 102 文件**、bundle 9/9（首屏 618.9 KB）、`e2e:ui` **491**、`e2e:app` 72、`e2e:keys` 47、`e2e:perf` 性能预算达标（本轮新增纳链）。**发版期门禁**：`verify:installed` **22/22** · `verify:traffic-lights` **6/6（彩色）** · `e2e:transfer:ui` **35/35**（后两者修了两处过期门禁，见 §8.1）。
> **未做**：UX-04 结果快照 · UX-05 详情停靠 · UX-06 列虚拟化 · RF-01 App.tsx 拆分 · `beforeCloseTab` 的 confirm 迁移 —— 原因见 §8。

## 0. 基线（本轮起点，已实测）

| 项 | 值 |
|---|---|
| 版本 | 0.10.0（`package.json` 唯一来源） |
| 单测 | **2574 / 102 文件** |
| `check:bundle` | **9/9**，首屏 618.6 KB |
| `e2e:ui` / `e2e:app` / `e2e:keys` | 484 / 72 / 47（另有 4 项人工） |
| `verify` | ✅ 全链通过（含 MySQL fixture） |
| 未提交改动 | 26 个文件（codex 24 + 本轮 2）+ 新增 `StructureTab.test.ts` |

⚠️ **发版前必须先处理**：当前工作区有 26 个未提交文件。0.11.0 开工前应先把这批改动单独提交或审阅，避免与新改动混在一起。

---

## 1. 范围与优先级

### P0 — 用户明确需求（必须做）

| ID | 项 | 落点 | 复杂度 |
|---|---|---|---|
| **CS-01** | **表头列选择手柄**：表头右侧窄竖条热区，点击选中整列；`⌘`/`⇧` 多选 | `grid/DataGrid.tsx` 表头渲染（2640–2686）、`styles.css` `.grid-header-cell` | 中 |
| **CS-02** | **选区模型新增独立列选区**：`selectColumns(c0, c1, additive)` / `clearColumns()` / `get columnRanges()` | `packages/core-grid-view/src/index.ts` | 中 |
| **CS-03** | **复制侧新增列选择入口**：语义 = 列并集 × 全部行，产出规整矩形 | `packages/core-clipboard/src/index.ts` | 中 |
| **CS-04** | **列选中视觉反馈**：列头高亮 + 整列底色（复用现有 `.selected` 语言，不引入新配色） | `styles.css`、`DataGrid` 单元格 className | 低 |
| **CS-05** | **整列复制上限策略**：2 万格对 20 万行结果集只给 10%，需单独提上限或显式告知 | `core-clipboard`、`DataGrid` 复制回执 | 低 |

### P1 — 审查遗留清偿（明确缺陷，修复安全）

| ID | 项 | 落点 | 复杂度 |
|---|---|---|---|
| **FX-01** | **窄窗口（900px）布局**：工具栏右侧按钮被裁切、状态栏文字挤出底边 | `styles.css` `.toolbar`(255) / `.statusbar`(508)、`window.ts` `minWidth:900` | 中 |
| **FX-02** | **CSS 重复定义合并**：`.ob-conn`/`.ob-db`/`.ob-kind` 在 5677–5694 与 7867–7883 各定义一次，后块只覆盖部分属性 | `styles.css` | 低 |
| **FX-03** | **`window.confirm` 存量 3 处迁到项目对话框** | `App.tsx:2061`/`3240`、`ConnectionEditor.tsx:324`、TableDesigner 兜底 | 低 |
| **FX-04** | **文档事实订正 2 处**：`UI-STYLE-GUIDE.md:105`（详情宽已 320，非 280）；`action-catalog.ts:203` F12 scope 标注（实现在 App 全局层） | 两文件 | 低 |
| **FX-05** | **补「CSS 选择器重复定义」门禁**：加进 `designTokens.test.ts` 同族断言 | `apps/desktop/renderer/src/**/designTokens.test.ts` | 低 |

### P2 — 体验补齐（对标同类工具）

| ID | 项 | 落点 | 复杂度 |
|---|---|---|---|
| **UX-01** | **快捷键面板**（`⌘/` 列出全部）：27 个键位散在 action-catalog / 文档 / 菜单三处，用户无从查全 | action-catalog 已是唯一事实源，加 UI 即可 | 低 |
| **UX-02** | **`⌘⇧P` 命令面板别名**：VS Code / JetBrains 肌肉记忆，与 `⌘K` 并存无冲突 | `action-catalog.ts`、`menu.ts` | 低 |
| **UX-03** | **查询工具栏「最近 SQL」下拉**：高频重复查询目前要翻历史面板 | `editor/SqlEditorPanel.tsx` `.sql-toolbar` | 低 |
| **UX-04** | **结果快照 / 多版本对比**：反复改 WHERE 重跑后无法对比两次结果 | 新增 workspace 纯函数 + UI | 中 |
| **UX-05** | **详情面板可停靠/浮出**：320px 固定栏在窄窗口挤压主区（`clampLayoutJoint` 只能收窄不能重排） | `workspace/layoutClamp.ts`、`DetailPanel` | 中 |
| **UX-06** | **列虚拟化**：宽表（100+ 列）横向滚动仍为每列建 DOM，与「反应最快」定位冲突 | `DataGrid`（先测 200/500 列再定） | 中 |

### P3 — 门禁与挂账清偿

| ID | 项 | 落点 | 复杂度 |
|---|---|---|---|
| **QA-01** | **`e2e:perf` / `e2e:transfer:ui` 纳 verify 链**（0.8.0 挂账至今） | `package.json` `verify` | 低（有 flaky 风险需先稳） |
| **QA-02** | **`verify:installed` 复跑**（0.10.0 未跑，0.9.0 为 22/22） | 需先打包安装 | 低 |
| **QA-03** | **`verify:traffic-lights` 复跑**（0.9.0/0.10.0 均未跑，0.8.0 基线 6/6；窗口参数未改） | 需屏幕录制权限 | 低 |
| **QA-04** | **连接数上限与连接池视图**（#78 另一半，挂账两版）：需先定产品口径（上限值 / 超限如何告知） | `session-registry.ts` | 中 |

### P4 — 结构性优化（不阻塞发版，可并行）

| ID | 项 | 落点 | 复杂度 |
|---|---|---|---|
| **RF-01** | **`App.tsx` 按域拆 custom hook**：当前 6561 行 / 66 个 useState / 126 个 useMemo+useCallback，已成维护瓶颈。拆连接管理 / 表数据 / SQL 执行 / 模态编排四域，纯逻辑继续下沉 `workspace/` 纯函数 | `App.tsx` → `workspace/*.ts` | 高 |
| **RF-02** | **`styles.css` 按域加分区锚点索引**：8033 行单文件，降低「同名选择器散落两处」概率（FX-02 就是这么暴露的） | `styles.css` | 低 |

---

## 2. P0 详细设计：表头列选择 + 排序兼容

### 2.1 交互形态（方案 A：排序与选择分层）

```
┌──────────────────────────┬──┐
│ username             ▲   │▌ │  ← 左：列名 + 排序箭头 = 排序（行为完全不变）
└──────────────────────────┴──┘
   ↑ 点击 = 排序（保持现状）    ↑ 右侧 16px 竖条 = 列选择手柄（新增）
```

**为什么是 A 而不是 B/C**：

- B（`⌘`+点击表头选列）改动最小但**发现性差**，用户不知道要按 `⌘`
- C（单击选列、双击排序）**破坏现有单击排序**——Navicat / TablePlus / DBeaver 都是单击排序
- A 排序肌肉记忆零变化，竖条 hover 时才显形，不占常态视觉

**手柄交互**：

| 操作 | 行为 |
|---|---|
| 单击竖条 | 选中该列（清空其它列选择） |
| `⌘` + 单击 | 追加/取消该列（非连续多列，如 username + email + uuid） |
| `⇧` + 单击 | 范围选（从上次列到本次列） |
| 键盘 `⌥↑` | 已存在单列整列选择（`expandSelection` level 1），需补 `⌘⌥↑` 做多列 |
| `Esc` | 清空列选择 |

### 2.2 已有的基础设施（不要重复造）

- `core-grid-view` 的 **`ExpandLevel 1 = 整列`** 早已存在（`expandSelection` → `ranges = [{r0:0, c0:col, r1:rowCount-1, c1:col}]`），只是**只有 `⌥↑` 键盘入口、只能单列**
- 复制链路 `rowsFromSelection` 完全从 `selection.ranges` 派生 → **选区模型一旦支持列多选，复制自动可用**
- SQL 结果集与表标签**复用同一个 `DataGrid`**（`SqlEditorPanel.tsx:2066`）→ 改一处两处都生效

### 2.3 两个必须先解决的前置约束

**约束 1：`rowsFromSelection` 只取 `ranges` 最后一块**（`core-clipboard:417`）

```ts
const last = input.ranges[input.ranges.length - 1];
```

这是**有意设计**（注释写明「Excel 复制最后一块」直觉，避免跨块拼出无法回贴的表格）。所以**非连续多列不能靠往 `ranges` push 多块实现**——会被丢掉。

→ **CS-02 必须新增独立 `_colRanges`，不能复用 `ranges`**。理由：既避免被「取最后一块」吞掉，也让「单元格选区」与「列选区」两种语义共存不互相污染。

**约束 2：2 万格上限对整列复制不够**

- 表标签：`TABLE_PAGE_LIMIT = 3000` → 单列 3000 格，**安全**
- SQL 结果集：可达 **20 万行** → 单列就超上限 10 倍，会静默截断到 2 万格

→ **CS-05 二选一**（建议都做）：
1. 列复制单独走 `RESULT_ROW_BUDGET`（20 万）量级上限
2. 截断时**显式回执**：「已复制前 2 万行，共 20 万行」——同步写剪贴板用户不易察觉截断，必须有 toast

### 2.4 复制产出语义

列选择复制 = **列并集 × 全部行**，产出仍是**规整矩形**：

- 连续列合并成一段
- 非连续列按**列序**拼接（保持 TSV 可回贴 Excel）
- `columnIndexes` 用原始数据列下标（行号列不参与，与现有约定一致）

---

## 3. 关键边界（实现时守住）

### P0

- **CS-01**：手柄热区**不得**吃掉排序点击区。参照红线「加 `app-region:drag` 必查同坐标带的旧交互」——`gd-col-resize` 已在表头右边缘占 4px 热区，新手柄必须与之错开（建议手柄在 resize 热区左侧，16px 宽）。
- **CS-02**：`_colRanges` 与 `ranges` **互不覆盖**。`selectCell` / `selectAll` / `removeRows` 现有动作会清零 `_expandLevel`——列选区是否随之清空需明确（建议：单元格选区变更**不清**列选区，反之亦然，两者独立）。
- **CS-03**：列复制**不写脏单元格**、不进撤销栈。列选择是纯只读选区，不得触发 `core-mutation` 任何路径。
- **CS-04**：只用现有 token。禁止引入新配色 / 紫色系（设计红线）；列选中底色复用 `--row-selected` 一族。
- **CS-05**：截断必须可见。禁止静默截断——`truncated` 标记已有，但复制是同步写剪贴板，用户看不到，必须补 toast。

### P1

- **FX-01**：`.toolbar` 已有 `overflow-x: auto`（按钮永不收缩），所以「裁切」需先复现确认是**滚动可达但视觉裁切**还是**真丢按钮**。`.statusbar` **无** overflow 处理，文字挤出底边需独立修。改布局后必跑 `verify:toolbar-fit`（22/22，覆盖的是 `.sql-toolbar`，主 `.toolbar` 可能不在其内——**先扩门禁再改**）。
- **FX-02**：**不是纯冗余**。后块只覆盖 `color`/`font-size`/`radius`/`min-width`，前块的 `flex:0 0 auto`、`max-width:90px`、`overflow:ellipsis`、`tabular-nums` 仍在生效。**直接删前块会丢省略号与防压缩** → 必须人工合并成一块，不是删除。
- **FX-03**：`window.confirm` 换项目对话框属交互变更。换之前先确认对话框组件的**单槽位安全**（红线 16：查有没有批量循环调用点）。
- **FX-05**：新断言必须**先在错误输入上确认会红**（红线 14）。做法：临时复制一份选择器 → 断言报红 → 删除 → 转绿。

### P2 / P3

- **UX-01**：快捷键面板从 `action-catalog.ts` 单一事实源导出，**不要另建一份清单**（否则又是三处漂移）。改完跑 `npm run gen:actions -- --check` 确认零漂移。
- **UX-06**：列虚拟化**先测再生效**——200 / 500 列宽表实测 DOM 数量与滚动帧率，不达标不做。
- **QA-01**：`e2e:perf` / `e2e:transfer:ui` 纳链前先各跑 3 次确认稳定。⚠️ 参照 0.7.5 教训「断言全绿 ≠ 门禁跑完」——后台 `setInterval` 未 `unref()` 会让进程不退出、verify 静默挂死。
- **QA-04**：产品口径未定前**不擅自定上限值**（0.10.0 已因此挂账）。先出「上限值 / 超限行为 / 告知方式」三问给用户。

---

## 4. 验收与门禁

| 门禁 | 目标 |
|---|---|
| `npm run typecheck` | ✅ 根 + renderer，0 error |
| `npm test` | ≥ **2574**（新增断言只增不减） |
| `npm run check:bundle` | ✅ 9/9；首屏 ≤ 618.6 KB（**列选择不得把新代码打进首屏**） |
| `npm run e2e:ui` | ≥ 484 + 列选择专项断言 |
| `npm run e2e:keys` | ≥ 47 + `⌘⌥↑` 多列 / `Esc` 清空断言 |
| `npm run verify:toolbar-fit` | ✅ 22/22（**建议先扩到主 `.toolbar`**） |
| `npm run gen:actions -- --check` | 零漂移（UX-01/UX-02 改 action-catalog 后必跑） |
| `npm run verify` | ✅ 全链通过 |

### 必须新增的断言（含证伪要求）

| 位置 | 断言 | 证伪方法 |
|---|---|---|
| `core-grid-view` | `selectColumns` 单列/追加/范围/清空；与 `ranges` 互不覆盖 | 把 `_colRanges` 写进 `ranges` → 断言红 |
| `core-clipboard` | 非连续列复制按列序拼接；连续列合并；截断标记 | 改成「取最后一块」→ 断言红 |
| `core-clipboard` | 列复制上限与截断回执 | 上限设 1 → 断言红 |
| `designTokens.test.ts` | 同名选择器跨区块重复定义计数 | 临时复制一份 `.ob-kind` → 断言红 |
| `e2e:ui` | 表头手柄点击选列；**点击列名仍是排序**（回归保护） | 把手柄热区盖住列名 → 排序断言红 |
| `e2e:keys` | `⌥↑` 单列仍可用；`⌘⌥↑` 多列；`Esc` 清空 | 去掉 `⌘` 分支 → 多列断言红 |

---

## 5. 明确不在本轮

- **PostgreSQL 驱动接入** —— 用户 2026-12-05 明确「暂时不急着接入」。`core-connection` 已预留类型位，路线图顺序仍是 MySQL 打样 → PG，但不在 0.11.0。
- **结果集服务端分页 / mysql2 流式改造**（#47 峰值内存）—— 需触碰驱动抽象层，风险高于本轮其它项；峰值风险仍在，继续挂账。
- **可重绑定快捷键** —— UX-01 只做「面板只读展示」，不做重绑定（成本高、单用户收益低，0.10.0 已判过）。
- **ER 图 / 数据同步 / 定时任务 / 权限管理 / 服务器监控 / BI 图表 / 团队协作 / 存储过程调试器** —— PRD §三 非目标，不实现。
- **不抄 DBDelve**：GPL-3.0，仅供设计参考，禁止复制代码。

---

## 6. 建议排期

| 批次 | 内容 | 理由 |
|---|---|---|
| **第 1 批** | CS-01 ~ CS-05（P0 全部） | 用户明确需求，基础设施已有一半；先做完再动其它，避免选区模型改动与布局改动互相干扰 |
| **第 2 批** | FX-01 ~ FX-05（P1 全部） | 明确缺陷、修复安全；FX-05 门禁先落地才能防 FX-02 复发 |
| **第 3 批** | UX-01 ~ UX-03（低复杂度体验项） | 都是「已有事实源 + 加 UI」，可快速交付 |
| **第 4 批** | QA-01 ~ QA-03 + UX-04/UX-05 | 门禁清偿与中等复杂度体验项 |
| **并行** | RF-01 / RF-02 | 结构性优化，不阻塞发版；RF-02 建议随 FX-02 一起做（同文件） |

**发版前必做**：QA-02（`verify:installed`）+ QA-03（`verify:traffic-lights`）+ `cat app-update.yml` 核 owner（历史踩坑：`publish.owner` 曾拼成 `canyuexiang` 导致应用内更新永远 failed）。

---

## 7. 待用户确认的产品口径

1. **QA-04 连接数上限**：上限值定多少？超限时如何告知（toast / 拒绝连接 / 排队）？
2. **CS-05 整列复制上限**：提到 20 万行，还是保持 2 万 + 显式提示？（建议两者都做）
3. **FX-01 窄窗口**：是把 `minWidth` 从 900 提到 1024（简单但牺牲小屏），还是让工具栏在窄窗口下折叠次要按钮（复杂但体验好）？
4. **UX-04 结果快照**：保留几次？是否需要持久化到磁盘（跨会话）？

---

## 8. 实施结果（2026-12-05）

### 已完成

| ID | 项 | 实际落点 |
|---|---|---|
| CS-01 | 表头列选择手柄 | `DataGrid.tsx` 表头 `.gd-col-select`（14px 命中区 / 3px 可见条，`right:4px` 让开 resize 热区）+ `⌘⌥↑` 键盘入口 + `Esc` 清空 |
| CS-02 | 独立列选区 | `core-grid-view` 新增 `_cols` Set + `selectColumn/toggleColumn/clearColumns/selectedColumns/columnRanges/isColumnSelected` + `toColumnRanges` |
| CS-03 | 列复制入口 | `core-clipboard` 的 `SelectionRowsInput.selectedColumns`（优先级最高）+ `columnMode`/`omittedRows` 返回字段 |
| CS-04 | 视觉反馈 | `.gd-col-select` / `.grid-header-cell.gd-col-selected` / `.grid-cell.gd-col-selected`（只用 token + color-mix） |
| CS-05 | 整列上限 | `COPY_COLUMN_CELL_LIMIT = 2_000_000`（矩形选区仍是 2 万）+ 截断**显式 toast** |
| FX-01 | 窄窗口状态栏 | `.statusbar` 加 `overflow-x:auto` + `> span { flex:0 0 auto; white-space:nowrap }`；实测修复前 `clientH 27 / scrollH 53` → 修复后 27/27 |
| FX-02 | `.ob-*` 重复定义 | 合并：结构性属性留基础块、颜色/字号/边框留覆盖块，两处不再各写一半 |
| FX-03 | `window.confirm` | 新增 `ui/ConfirmDialog.tsx` + `useConfirm`；迁移删除连接 / 删除筛选方案 / 关闭未保存表单 3 处 |
| FX-04 | 文档订正 | `UI-STYLE-GUIDE.md:105`（详情宽已 320）、`action-catalog.ts` F12 scope 标 `global`（对齐实现位置） |
| FX-05 | 选择器重复门禁 | `designTokens.test.ts` 新增棘轮（基线 213 处 / 103 选择器）+ `.ob-*` 专项断言 |
| UX-01 | 快捷键面板 | `ui/ShortcutPanel.tsx`（46 项 / 4 分组 / 可搜索），键位 `⇧⌘/`（`⌘/` 已被 `sql-comment` 占用） |
| UX-02 | `⌘⇧P` 别名 | `ActionEntry.aliases` 新字段（参与冲突检测）+ `open-palette` 登记别名 |
| UX-03 | 最近 SQL | `SqlEditorPanel` 工具栏下拉 + `SqlEditorHandle.insertAtCursor`（局部插入，不替换全文） |
| RF-02 | CSS 分区索引 | `styles.css` 顶部 21 个行号区间索引（104 个分区） |
| QA-01 | 门禁纳链 | `e2e:perf` 纳入 `verify`（3/3 稳定，0.67s，exit 0）。`e2e:transfer:ui` **改为发版期门禁，不进 `verify`** —— 见 §8.1 |
| QA-02 | `verify:installed` 复跑 | **22/22**（打包 + `ditto` 安装后跑；修了一处过期门禁，见 §8.1） |
| QA-03 | `verify:traffic-lights` 复跑 | **6/6，彩色**（屏幕未锁 + 录制权限正常；0.9.0/0.10.0 遗留的 skipped 本轮解除） |
| QA-04 | 连接数上限 | `MAX_LIVE_SESSIONS = 20`，超限抛 `TOO_MANY_CONNECTIONS`；只数存活会话，同 id 复用不占名额 |

### 未做及原因（如实登记）

| ID | 项 | 原因 |
|---|---|---|
| **FX-03（部分）** | `App.tsx:2062` `beforeCloseTab` 的 `window.confirm` | **数据丢失防线 + 3s 超时**：该函数被窗口级关闭（`app:beforeCloseAsk`）复用，主进程等答复超过 3s 会**强制关闭**；异步弹窗会让用户来不及回答就被强关。且 `WorkspaceTabsBar` 有 3 处同步 `onBeforeClose` 调用点 + 一个 `for (const t of ws.tabs)` 循环 —— 正中红线 16「单槽位 ref 遇批量循环」。需独立改造（`SingleModalGate` + 延长主进程超时），不能与本轮其它改动混做 |
| **UX-04** | 结果快照 / 多版本对比 | 需新增 workspace 纯函数 + 存储策略（保留几次 / 是否持久化），产品口径未定 |
| **UX-05** | 详情面板可停靠/浮出 | 涉及 `clampLayoutJoint` 与三栏联合约束，属全局布局改造 |
| **UX-06** | 列虚拟化 | **按计划先测再生效**：40 列实测 2,952 个网格 DOM 节点（34 可视行 × 41 格 + 40 表头），成本随列数**线性**增长 → 外推 200 列 ≈ 7,034、500 列 ≈ 17,534（5.9×）。但**帧率无法在 headless 下测**（项目方法论明确：headless 走虚拟 vsync，数字无意义，需有头模式）。且横向虚拟化要与冻结列 / 列宽拖拽 / 本轮新加的列选择三者协同，风险高于收益 —— 留专门迭代 |
| **QA-02/03** | ~~`verify:installed` / `verify:traffic-lights`~~ | **已完成**（22/22 · 6/6），见上表 |
| **QA-01（部分）** | `e2e:transfer:ui` **不进 `verify` 链** | 打包后实跑 **35/35**，但**刻意不纳链**：它测的是 `/Applications` 里的已装应用 —— 没装就 `exit 0` 静默跳过、装的是旧版就测旧版，放进开发门禁即「悄悄跳过 ≠ 通过」的假绿。改与 `verify:installed` / `verify:traffic-lights` 并列做**发版期门禁** |
| **RF-01** | `App.tsx` 按域拆 hook | 6561 行 / 66 useState 的重构风险高于本轮任何一项，且与本轮所有改动都落在同一文件。单独迭代 |

### 本轮新增的证伪验证

| 断言 | 证伪方式 | 结果 |
|---|---|---|
| 列选区与 `ranges` 独立 | 把 `_cols` 写进 `ranges` | 12 条断言报红 |
| 非连续多列按列序拼接 | 改回「取最后一块」 | 3 条报红 |
| 点击列名仍是排序 | 手柄热区盖住整个表头 | `sort-mark 0 → 0` 报红 |
| 状态栏不折行溢出 | 去掉 `overflow-x` 与 `nowrap` | `clientH 27 / scrollH 53` 报红 |
| CSS 选择器重复棘轮 | 追加 `.ob-kind { min-width: 99px }` | 棘轮 + `.ob-*` 专项双红 |

### 8.1 发版期补跑暴露的两处**过期门禁**（2026-12-05 打包后）

打包安装后按计划补跑三道发版期门禁，**两道红**。两处都不是 0.11.0 的产品回归，而是门禁脚本没跟上 0.9.0 / 0.10.0 的既有功能 —— 它们从来没进过 `verify` 链，所以一直没人发现。

| 门禁 | 现象 | 真因 | 修法 |
|---|---|---|---|
| `verify:installed` | 收尾删除连接时 `TimeoutError` 报在 `newConnRow.hover()` 上 | 脚本只处理原生 `window.confirm`（`page.on('dialog')` 自动 accept），而 **FX-03 已把删除连接改成 DOM 弹窗**（`ui/ConfirmDialog`）。弹窗留着 → `modal-mask` 拦截 pointer events → 后续 hover 全被挡 | 补 `confirm-ok-btn` 点击 + 等 `confirm-dialog` 卸载；**「清残留」与「收尾删除」两处都改**。原生 dialog 处理器保留（`beforeCloseTab` 仍在用） |
| `e2e:transfer:ui` | ① `btn-export` 30s 超时；② 「映射原样保留」把 4 行算成 8 判红；③ 异常后仍打印「通过 2/2」**假绿** | ① 0.9.0 工具栏密度：可用宽度 < 820px 时导出收进 `更多 ▾ → more-export`，`btn-export` **不在 DOM 里**（脚本不设窗口尺寸，跑真实 userData 的持久化布局 → 环境相关偶发）；② 0.10.0 起每行有「导入到表列」+「解析为」**两个** select，后者默认 `auto` 永不为空；③ `failed` 计数在异常中断时必然为空 | ① 新增 `openExportModal()` 两条路径都走；② 计数口径改为「有映射目标的行数」（`td:nth-child(2) select`）；③ 新增 `aborted` 标记，异常中断单独判死 |

**证伪**：`aborted` 判死 —— 临时注入 `throw new Error('证伪测试：故意早抛')`，实测输出「❌ 异常中断：只执行到第 0 项断言就抛错，后续断言一条未跑 —— 不能算通过」且 **exit 1**（修复前此处输出「通过 2/2」）。撤销注入后复跑 **35/35 / exit 0**。

> 教训（与 0.7.5「断言全绿 ≠ 门禁跑完」同族）：**门禁不进链 = 门禁会烂**。`e2e:transfer:ui` 与 `verify:installed` 都是「只在发版时跑」的脚本，两轮迭代的产品改动（0.9.0 工具栏密度、0.10.0 逐列解析、0.11.0 确认框）各自让它们过期一截，而没有任何一道日常门禁能发现。发版期门禁也应**定期在研发期跑一次**（哪怕不纳链），否则修门禁的成本全部堆到发版当天。
