# 动作 / 菜单 / 快捷键 事实表（自动生成）

> ⚠️ **本文件由 `npm run gen:actions` 从 `apps/desktop/src/shared/action-catalog.ts` 生成，请勿手改。**
> 改键位请改目录源文件，然后重跑生成脚本。手改本文件会在校验时被判为过期。

## 冲突自检

- 同层键位冲突：**无**
- 跨层键位冲突（局部键被原生菜单抢先拦截）：**无**

## 全局（scope: `global`）

| 动作 | 键位 | 目标对象 | 入口 | 可用条件 | 只改草稿 | 需确认 SQL |
| --- | --- | --- | --- | --- | :---: | :---: |
| 新建连接…<br><sub>`new-connection`</sub> | `⌘N` | 连接 | 原生菜单、命令面板、树右键 | 始终可用 | 否 | 否 |
| 新建查询标签<br><sub>`new-query`</sub> | `⌘T` | 标签 | 原生菜单、命令面板、顶部工具栏、树右键 | 当前不是 Redis 键浏览器或 MongoDB 文档浏览器 | 是 | 否 |
| 关闭标签<br><sub>`close-tab`</sub> | `⌘W` | 标签 | 原生菜单、标签右键 | 有激活标签；有未保存改动时先确认 | 否 | 否 |
| 命令面板…<br><sub>`open-palette`</sub> | `⌘K` 或 `⇧⌘P` | 应用本身 | 原生菜单、顶部工具栏、命令面板 | 始终可用 | 是 | 否 |
| 保存修改…<br><sub>`save`</sub> | `⌘S` | 表 | 原生菜单、命令面板、顶部工具栏 | 表、Redis 和 MongoDB 标签预演待提交改动，查询标签保存 SQL 文件 | 否 | 是 |
| 筛选…<br><sub>`filter`</sub> | `⇧⌘F` 或 `⇧⌘L` | 表 | 原生菜单、命令面板、顶部工具栏、列头右键 | 表标签 | 否 | 否 |
| 导出数据…<br><sub>`export`</sub> | `⇧⌘E` | 表 | 原生菜单、命令面板、顶部工具栏、树右键、SQL 工具栏 | 表标签 / 查询结果 | 否 | 否 |
| 导入数据…<br><sub>`import`</sub> | `⇧⌘I` | 表 | 原生菜单、命令面板、顶部工具栏、树右键 | 表标签；只读连接禁用 | 否 | 是 |
| 设计表…<br><sub>`design-table`</sub> | `⇧⌘D` | 表 | 原生菜单、命令面板、顶部工具栏、树右键 | 表标签 / 树表对象；只读连接禁用 | 否 | 是 |
| 刷新表结构<br><sub>`refresh-schema`</sub> | `⇧⌘R` | 连接 | 原生菜单、命令面板、树右键 | 已连接 | 否 | 否 |
| 字体放大<br><sub>`font-zoom-in`</sub> | `⌘=` | 应用本身 | 原生菜单、命令面板 | 始终可用 | 是 | 否 |
| 字体缩小<br><sub>`font-zoom-out`</sub> | `⌘-` | 应用本身 | 原生菜单、命令面板 | 始终可用 | 是 | 否 |
| 重置字体<br><sub>`font-zoom-reset`</sub> | `⌘0` | 应用本身 | 原生菜单、命令面板 | 始终可用 | 是 | 否 |
| 切换主题<br><sub>`toggle-theme`</sub> | — | 应用本身 | 原生菜单、命令面板 | 始终可用 | 是 | 否 |
| 偏好设置…<br><sub>`open-preferences`</sub> | `⌘,` | 应用本身 | 原生菜单、命令面板 | 始终可用 | 是 | 否 |
| 快捷键一览…<br><sub>`open-shortcuts`</sub> | `⇧⌘/` | 应用本身 | 原生菜单、命令面板 | 始终可用 | 是 | 否 |
| 检查更新…<br><sub>`check-update`</sub> | — | 应用本身 | 原生菜单、命令面板 | 始终可用 | 是 | 否 |
| 查询历史…<br><sub>`open-history`</sub> | `⇧⌘H` | SQL 编辑器 | 命令面板、SQL 工具栏 | 始终可用 | 是 | 否 |
| 查看传输任务<br><sub>`transfer-tasks`</sub> | `⌥⌘T` | 窗口 | 命令面板、顶部工具栏 | 本窗口的导入、导出与脚本任务 | 是 | 否 |
| 后退到上一个数据视图<br><sub>`data-back`</sub> | `⌘[` | 表 | 命令面板、顶部工具栏 | 表标签有可用的浏览记录 | 是 | 否 |
| 前进到下一个数据视图<br><sub>`data-forward`</sub> | `⌘]` | 表 | 命令面板、顶部工具栏 | 表标签有可用的浏览记录 | 是 | 否 |
| 快速打开对象<br><sub>`open-object`</sub> | `⌘P` | 窗口 | 命令面板、顶部工具栏 | 搜索对象，空输入优先显示最近打开 | 是 | 否 |
| 显示或隐藏对象树<br><sub>`toggle-sidebar`</sub> | `⌘B` | 窗口 | 命令面板、顶部工具栏 | 工作区 | 是 | 否 |
| 显示或隐藏详情<br><sub>`toggle-detail`</sub> | `⌥⌘B` 或 `⌘J` | 窗口 | 命令面板 | 工作区 | 是 | 否 |
| 最大化或还原工作区<br><sub>`maximize-workspace`</sub> | `⌘\` | 窗口 | 命令面板、顶部工具栏 | 保留此前的侧栏与详情状态 | 是 | 否 |
| 下一个工作区域<br><sub>`cycle-focus`</sub> | `F6` | 窗口 | 命令面板 | 跳过当前不可见区域 | 是 | 否 |
| 上一个工作区域<br><sub>`cycle-focus-back`</sub> | `⇧F6` | 窗口 | 命令面板 | 跳过当前不可见区域 | 是 | 否 |
| 待提交修改<br><sub>`pending-changes`</sub> | `⇧⌘M` | 表 | 命令面板、顶部工具栏 | 按表预演和撤销 | 是 | 否 |
| 下一处修改<br><sub>`next-change`</sub> | `F4` | 单元格 | 命令面板 | 工作区有待提交修改 | 是 | 否 |
| 上一处修改<br><sub>`prev-change`</sub> | `⇧F4` | 单元格 | 命令面板 | 工作区有待提交修改 | 是 | 否 |
| 刷新当前表数据<br><sub>`refresh-data`</sub> | `⌥⌘R` | 表 | 命令面板、顶部工具栏 | 表标签，保留已应用的筛选和排序 | 是 | 否 |
| 打开 SQL 文件…<br><sub>`open-sql-file`</sub> | `⌘O` | SQL 编辑器 | 命令面板、SQL 工具栏 | 查询标签 | 否 | 否 |
| SQL 文件另存为…<br><sub>`save-sql-as`</sub> | `⇧⌘S` | SQL 编辑器 | 命令面板、SQL 工具栏 | 查询标签 | 否 | 否 |
| 聚焦对象树<br><sub>`focus-tree`</sub> | `⌥⇧⌘1` | 窗口 | 命令面板 | 对象树可见 | 是 | 否 |
| 聚焦 SQL 编辑器<br><sub>`focus-sql`</sub> | `⌥⇧⌘2` | 窗口 | 命令面板 | 查询标签 | 是 | 否 |
| 聚焦数据或查询结果<br><sub>`focus-grid`</sub> | `⌥⇧⌘3` | 窗口 | 命令面板 | 表或查询结果 | 是 | 否 |
| 聚焦详情面板<br><sub>`focus-detail`</sub> | `⌥⇧⌘4` | 窗口 | 命令面板 | 详情面板可见 | 是 | 否 |
| 在新窗口打开当前表<br><sub>`open-in-new-window`</sub> | `⇧⌘N` | 表 | 原生菜单、命令面板、标签右键 | 表标签 | 是 | 否 |
| 下一个标签<br><sub>`next-tab`</sub> | `⌃Tab` | 标签 | 原生菜单 | 有多个标签 | 是 | 否 |
| 上一个标签<br><sub>`prev-tab`</sub> | `⌃⇧Tab` | 标签 | 原生菜单 | 有多个标签 | 是 | 否 |
| 新增空白行<br><sub>`grid-add-row`</sub> | `⌥⌘N` | 行 | 原生菜单、命令面板、网格工具栏、网格右键、单元格右键 | 表标签且表可编辑；只读连接禁用 | 是 | 否 |
| 列快速定位<br><sub>`grid-column-finder`</sub> | `F12` | 表 | 网格工具栏、命令面板 | 表或查询结果网格 | 是 | 否 |

## 网格（scope: `grid`）

| 动作 | 键位 | 目标对象 | 入口 | 可用条件 | 只改草稿 | 需确认 SQL |
| --- | --- | --- | --- | --- | :---: | :---: |
| 设为 NULL<br><sub>`grid-set-null`</sub> | `⌥0` | 单元格 | 单元格右键、网格右键 | 单元格可写且非只读连接 | 是 | 否 |
| 删除选中行<br><sub>`grid-delete-rows`</sub> | `⌘⌫` | 行 | 网格右键、单元格右键 | 有主键/唯一键且非只读连接 | 否 | 是 |
| 复制行<br><sub>`grid-duplicate-row`</sub> | `⌘D` | 行 | 单元格右键、网格右键 | 表可编辑；追加行无需定位键 | 是 | 否 |
| 切换 SQL 表达式模式<br><sub>`grid-expr-mode`</sub> | `⌘E` | 单元格 | 单元格右键 | 仅单元格编辑态 | 是 | 否 |
| 下一个匹配<br><sub>`grid-find-next`</sub> | `⌘G` | 表 | 网格工具栏 | 网格内已查找 | 是 | 否 |
| 上一个匹配<br><sub>`grid-find-previous`</sub> | `⇧⌘G` | 表 | 网格工具栏 | 网格内已查找 | 是 | 否 |
| 查看引用行<br><sub>`grid-find-referencing-rows`</sub> | `⇧⌘J` | 行 | 网格右键、单元格右键 | 已有记录且有可查的引用关系 | 是 | 否 |
| 查找本页（本地）<br><sub>`grid-search`</sub> | `⌘F` | 表 | 网格工具栏 | 表标签 | 是 | 否 |

## SQL 编辑器（scope: `sql`）

| 动作 | 键位 | 目标对象 | 入口 | 可用条件 | 只改草稿 | 需确认 SQL |
| --- | --- | --- | --- | --- | :---: | :---: |
| 执行全部<br><sub>`sql-run-all`</sub> | `⌘R` | SQL 编辑器 | SQL 工具栏、SQL 右键 | SQL 标签且已连库且非空 | 否 | 是 |
| 执行选中（无选区 = 当前语句）<br><sub>`sql-run-selection`</sub> | `⌘⏎` | SQL 编辑器 | SQL 工具栏、SQL 右键 | SQL 标签且已连库 | 否 | 是 |
| 执行计划（EXPLAIN）<br><sub>`sql-explain`</sub> | `⇧⌘X` | SQL 编辑器 | SQL 工具栏、SQL 右键 | SQL 标签且已连库 | 否 | 否 |
| 取消执行<br><sub>`sql-cancel`</sub> | `⌘.` | SQL 编辑器 | SQL 工具栏 | 有正在执行的查询 | 否 | 否 |
| 格式化 SQL<br><sub>`sql-format`</sub> | `⌘I` | SQL 编辑器 | SQL 右键、SQL 工具栏 | SQL 标签且非空 | 是 | 否 |
| 注释 / 取消注释<br><sub>`sql-comment`</sub> | `⌘/` | SQL 编辑器 | SQL 右键 | SQL 标签且有选区或光标 | 是 | 否 |
| 保存为片段…<br><sub>`sql-save-snippet`</sub> | — | SQL 编辑器 | SQL 工具栏、SQL 右键 | SQL 标签且非空 | 是 | 否 |

## Redis 键浏览器（scope: `redis`）

| 动作 | 键位 | 目标对象 | 入口 | 可用条件 | 只改草稿 | 需确认 SQL |
| --- | --- | --- | --- | --- | :---: | :---: |
| 打开键浏览器<br><sub>`redis-open-browser`</sub> | — | 连接 | 树右键、命令面板 | 选中 Redis 连接或逻辑 DB | 否 | 否 |
| 查找 Redis 键<br><sub>`redis-search`</sub> | `⌘F` | 标签 | Redis 工具栏、命令面板 | Redis 标签 | 是 | 否 |
| 执行 Redis 只读命令<br><sub>`redis-command`</sub> | `⌘⏎` 或 `⌘R` | 标签 | Redis 工具栏 | 焦点在 Redis 只读命令区域 | 否 | 否 |
| 停止 Redis 读取<br><sub>`redis-stop`</sub> | `⌘.` | 标签 | Redis 工具栏 | Redis 读取正在处理 | 否 | 否 |

## MongoDB 文档浏览器（scope: `mongo`）

| 动作 | 键位 | 目标对象 | 入口 | 可用条件 | 只改草稿 | 需确认 SQL |
| --- | --- | --- | --- | --- | :---: | :---: |
| 打开文档浏览器<br><sub>`mongo-open-browser`</sub> | — | 标签 | 树右键、命令面板 | 选中 MongoDB 集合或视图 | 否 | 否 |
| 编辑 MongoDB 筛选<br><sub>`mongo-filter`</sub> | `⌘F` | 标签 | MongoDB 工具栏、命令面板 | MongoDB 文档标签 | 是 | 否 |
| 执行 MongoDB 查询<br><sub>`mongo-query`</sub> | `⌘⏎` 或 `⌘R` | 标签 | MongoDB 工具栏 | MongoDB 文档标签 | 否 | 否 |
| 停止 MongoDB 读取<br><sub>`mongo-stop`</sub> | `⌘.` | 标签 | MongoDB 工具栏 | MongoDB 正在读取 | 否 | 否 |

## 对象树（scope: `tree`）

| 动作 | 键位 | 目标对象 | 入口 | 可用条件 | 只改草稿 | 需确认 SQL |
| --- | --- | --- | --- | --- | :---: | :---: |
| 临时预览表<br><sub>`tree-preview`</sub> | `Space` | 表 | 对象树键盘 | 对象树选中表，首次编辑转为固定标签 | 是 | 否 |
| 打开或展开对象<br><sub>`tree-open`</sub> | `⏎` | 标签 | 对象树键盘 | 对象树选中节点，打开表时固定标签 | 是 | 否 |
| 设计表…<br><sub>`tree-design-table`</sub> | `⇧F2` | 表 | 树右键 | 树中选中表对象；只读连接禁用 | 否 | 是 |
| 重命名表…<br><sub>`tree-rename-table`</sub> | `F2` | 表 | 树右键 | 树中选中表对象；只读连接禁用 | 否 | 是 |
| 删除表…<br><sub>`tree-delete-object`</sub> | `⌫` | 表 | 树右键 | 树中选中表对象；只读连接禁用 | 否 | 是 |

## 键位裁定记录（报告 §4.2 的落点）

### 命令面板…（`open-palette`）

- 键位：`⌘K` 或 `⇧⌘P`
- 0.11.0 UX-02：补 ⌘⇧P 别名（VS Code / JetBrains 肌肉记忆）。别名不进原生菜单（Electron 菜单项只认一个 accelerator），只在页面 keydown 生效，与 ⌘K 并存无冲突

### 保存修改…（`save`）

- 键位：`⌘S`
- 未绑定文件时另存为。保存片段仍有独立入口

### 导出数据…（`export`）

- 键位：`⇧⌘E`
- 裁定：⇧⌘E 唯归导出。SQL 的 EXPLAIN 与网格的表达式模式必须让位

### 刷新表结构（`refresh-schema`）

- 键位：`⇧⌘R`
- 🔴 裁定：原为 ⌘R，与 SQL「执行全部」同键，而菜单层会先拦截 ⇒ SQL 侧永远收不到。刷新结构是低频动作，让位给 SQL 执行并改用 macOS「重新加载」惯例键 ⇧⌘R

### 重置字体（`font-zoom-reset`）

- 键位：`⌘0`
- 🔴 裁定：⌘0 唯归「重置字体」。网格「设为 NULL」让位到 ⌥0（数据动作不该被外观动作吃掉）

### 执行全部（`sql-run-all`）

- 键位：`⌘R`
- 🔴 裁定：⌘R 归 SQL 执行全部（会话内最高频）；刷新表结构让位到 ⇧⌘R。原方案是「菜单刷新结构 + 局部执行全部」，菜单层先拦截 ⇒ SQL 侧实际按不动

### 执行选中（无选区 = 当前语句）（`sql-run-selection`）

- 键位：`⌘⏎`
- 裁定：原 ⇧⌘R 让位给刷新结构；改用行业惯例 ⌘⏎（DataGrip / VS Code 同键）

### 执行计划（EXPLAIN）（`sql-explain`）

- 键位：`⇧⌘X`
- 裁定：⇧⌘E 已被「导出数据」占用，EXPLAIN 改用 ⇧⌘X（X = eXplain）

### 格式化 SQL（`sql-format`）

- 键位：`⌘I`
- 报告 §4.2：当前实现就是 ⌘I，不是 ⇧⌘F —— 以代码事实为准，不按印象列冲突

### 设为 NULL（`grid-set-null`）

- 键位：`⌥0`
- 🔴 裁定：原 ⌘0 与「重置字体」同键且被菜单层吃掉 ⇒ 改为 ⌥0

### 切换 SQL 表达式模式（`grid-expr-mode`）

- 键位：`⌘E`
- 🔴 裁定：原 ⇧⌘E 与「导出数据」同键且被菜单吃掉 ⇒ 编辑态改 ⌘E

### 查找本页（本地）（`grid-search`）

- 键位：`⌘F`
- 范围明确为「本页已加载行」，不是服务端检索

### 列快速定位（`grid-column-finder`）

- 键位：`F12`
- 实现在 App 全局 keydown（无原生菜单 accelerator，不抢键）；scope 标 global 以对齐实现位置 —— 标 grid 会让「目录说网格内、实际全局生效」长期漂移

### 设计表…（`tree-design-table`）

- 键位：`⇧F2`
- 报告 §4.2：F2 旧文案写「重命名」，实际行为是**进入表设计器**。0.7.3 已把 F2 还给「重命名表…」，设计器移到 ⇧F2（另有 ⇧⌘D 与右键入口）

### 重命名表…（`tree-rename-table`）

- 键位：`F2`
- 0.7.3（P1-22）：RENAME TABLE 走 DDL 白名单通道；成功后关旧标签、刷新结构

---

共 70 条动作。
