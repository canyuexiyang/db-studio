# DB Studio v0.20.0 迭代清单

**连接体验与多引擎优化 · 27/28 项完成，UniVPN 现场登录待验**

> 需求标识 `dbstudio-0.20.0-connections` · 修订 2 · 基线 v0.19.2
>
> 2026-12-18 14:58 创建，16:02 更新（+08:00） · [需求文档（修订 2）](req-0.20.0-connections.md) · [上一迭代](PLAN-0.19.2-迭代清单.md)

## 交付摘要

P0、P1 五项改动均已实现。开发阶段自动回归 29/29，隔离配置下的安装验收 22/22。发布阶段沿用开发记录，按要求跳过单元测试。[版本说明及下载](../RELEASES.md#v0200-连接体验与多引擎优化) · [GitHub Release](https://github.com/canyuexiyang/db-studio/releases/tag/v0.20.0)

| 范围 | 验收结论 |
|---|---|
| R2 凭据 | 数据库密码、SSH 密码、私钥口令同版重开和升级复连通过。电脑重启与钥匙串异常恢复经用户确认通过 |
| R4 PostgreSQL | 同一连接在三库间往返无需再次提供密码，切换 schema 保持物理会话 |
| R5 连接诊断 | 慢连接、失败诊断、本机断线恢复通过。用户确认断线恢复通过。T51 仍缺 UniVPN 现场登录与只读回读结果 |
| R1 Redis | 8、16、32 库自动发现、空库打开和权限受限时手填通过。目录最多列出 1024 个库 |
| R3 连接树 | 浅深主题、窄侧栏和四种连接状态下的引擎图标及行内操作通过 |

**安装与人工验收**　2026-12-18 从 v0.19.2 覆盖安装至本机，旧版已留作回滚。安装前后连接文件、偏好设置、本地状态和查询历史库校验值一致。T24a 和 T55 的人工结果来自用户反馈。系统异常恢复未提供逐步弹窗计数，键盘专项的 4 项人工检查仍单列。

## 本轮验证记录

2026-12-18，macOS，基线 v0.19.2，目标 v0.20.0。以下区分开发验证、候选包和用户人工验收。

**基线与目标**　改动前体积 9/9，界面 516/516，键盘 53/53，另 4 项需人工。起始差异仅为本版规划文档和索引。测试限回环，MySQL 13306、PostgreSQL 15432、Redis 16379 与 16380、MongoDB 37017 与 37018，使用本轮授权后缀 `5dd8f0cdba`。应用数据与 Chromium 配置分开隔离。

**AC-21、AC-23、AC-24**　改前存储 6 条反例失败，包含并发解密、拒绝后重试、目标变化和迟到结果。修复后存储与加解密 71/71。主进程缓存仅限已存密文，按连接、类型、密文和认证目标失效。编辑器直接传本次输入，失败时仅提示对应字段，不自动改写旧密码。日常脚本创建连接从探测一次降至零次。P0 首轮定向 18 个文件 550 项通过，类型、体积通过，应用 96/96、SSH 18/18。

**AC-22 跨启动复用**　[独立加密专项](../../scripts/e2e-keychain.mjs)覆盖 MySQL 直连、SSH 密码和带口令的 SSH 私钥。每组均完全退出后重开，沿用各自原连接 ID，第二次不提供凭据。两次均实际登录并回读库名，应用密码框均为 0 次。下表按上述顺序记录测试 ID 前 8 位。

| 对照 | 主进程 PID | 测试连接 ID 前缀 |
|---|---|---|
| Electron 44.4.3 开发态 | 3862 → 3871 | `6e63fd47`、`fa62d167`、`eb5fce24` |
| v0.20.0 同版重开 | 9134 → 9230 | `2ebe87c3`、`b9d60f54`、`774525b5` |
| v0.19.2 → v0.20.0 同位置升级 | 9248 → 9319 | `95f3c53c`、`db06c18c`、`f6e6d0cf` |

用户确认开发态 MySQL 与 PG 未见系统授权框。候选包两组仅在首次保存时出现系统授权框，同版重开和升级复连均为 0 次。未单独统计各组首次保存的次数。电脑重启和钥匙串异常恢复经用户确认通过。真实加解密和 R14 异步返回结构通过，未触发真实密钥轮换，轮换和拒绝分支用替身验证。

`codesign -d -r-` 对照显示，开发态标识为 `Electron`，两版应用均为 `com.dbstudio.desktop`。三者均为 ad-hoc 签名，无 TeamIdentifier，身份规则绑定 cdhash，前缀依次为 `2b352658`、`63aeeff9`、`f24b4c43`。本次升级未复现重复授权，保留现有签名方式。结论仅适用于本机本次对照。

**AC-41 至 AC-43**　原跨库 Hook 与 IPC 反例合计 16 项失败。改后 `npm run e2e:pg` 常规 21 项通过，`DB_STUDIO_E2E_KEYCHAIN=1 npm run e2e:pg` 22 项通过。A → B → C → A 不再传密码，回读 `current_database()`、业务及管理连接 PID、两个 schema 的同名表。明确手输缺密、旧目标、只读写入均被拒绝，断开回收到零。另用定向测试覆盖慢释放与新会话重叠、忙状态、草稿、密码补录及取消。

**AC-51 至 AC-53**　改前慢连接并发开表在模拟时间 15,000 ms 提前失败。改后同连接合并请求，22 秒成功、失败与取消均按实际结果返回。空闲重连 16/16、保活及断线恢复 17/17。现场路由与首包见需求文档，未使用现场账号，未判定现场根因。

| 每条物理连接的回环延迟 | 10 秒档 | 20 秒档 |
|---|---|---|
| 拒绝连接 | 4 ms | 5 ms |
| 各 5.44 秒 | 总计 10,893 ms 成功 | 总计 10,893 ms 成功 |
| 各 11 秒 | 10,002 ms 业务超时 | 总计 22,010 ms 成功 |
| 各 21.5 秒 | 10,002 ms 业务超时 | 20,004 ms 业务超时 |
| 业务 100 ms，管理 21.5 秒 | 10,116 ms 管理超时 | 20,116 ms 管理超时 |

以上用真实 MySQL 驱动和受控回环服务测得，每组结束后残留套接字均为 0。不可达路由用受控错误注入验证。按结果选择每条连接默认 20 秒，不限制两条合计为 20 秒。

候选包通过回环代理连接真实 MySQL，业务和管理连接各延迟 8.5 秒。建连中双击已展开的表，15.2 秒时仍等待，17,528 ms 后成功显示 5 行。共 2 条物理连接、1 个表标签，无二次索密。自定义 31 秒重开后仍为 31,000 ms，非法值被拒绝。

本地断线用例覆盖业务与管理连接、SSH 隧道释放和过期心跳隔离。8 类认证或凭据错误停止自动重试，等待手动处理。断线恢复另经用户确认通过。T51 仍需在相同目标和 TLS 配置下记录 UniVPN 现场登录的失败阶段或两条物理连接耗时及只读回读结果。

**AC-11 至 AC-13**　改前 8 库空实例的正式回执无总数。改后[独立目录专项](../../scripts/e2e-redis-catalog.mjs)在 8、16、32 库真实实例均通过，默认 DB 3，手填 5。核对首尾空库、顺序、复用标签、每次握手只选一次默认库、展开不扫描。受限 TLS 账号的加密专项 10 项通过，覆盖禁止 `CONFIG`、手填 8、清空、DB 14 和 15 同名键及清理。用户确认上限为 1024 个，超量保留手输编号。

**AC-31、AC-32**　改前 10 项新增检查中 8 项失败，另复现行内按钮按 Enter 时操作错误连接。修改后 180 px 和 240 px 各 11 项通过，浅深主题已目视核对。检查 4 种引擎轮廓、4 种连接状态、长名、省略、生产标记、键盘及右键操作归属。

**候选包**　隔离运行 `npm run dist:dir`，核对 Info.plist 版本 0.20.0，`codesign --verify --deep --strict` 通过。`npm run verify:installed` 22/22。候选包单独启用真实加密，PostgreSQL 23 项、Redis 10 项、MongoDB 14 项真库场景通过。Redis 和 MongoDB 加密保存后，测试连接及两次正式连接均未再提供密码。常规验证与真实钥匙串专项分开计数。

### 开发阶段全量回归

**全量验证**　`npm run verify` 最终通过 29 项，失败 0 项、跳过 0 项、待运行 0 项。两套类型检查、动作目录、运行时构建、资源清单均通过。151 个测试文件的 3,205 项单测全部通过。日常验证固定关闭真实钥匙串专项，数据库测试使用仅本轮有效的手输模式。

| 范围 | 结果 |
|---|---|
| 构建预算 | 9/9。首屏 842.2 KB，编辑器 gzip 147.1 KB，功能弹窗合计 gzip 67.4 KB，SQL 守卫 gzip 427.4 KB。首屏未引入编辑器 |
| 交互 | UI 534/534，应用 96/96，键盘 53/53，脚本界面 25/25，传输界面 43/43。设计样例脚本通过，实图已核对浅深主题、长名称与窄窗 |
| 四引擎 | MySQL 真库冒烟、SSH、空闲、保活、传输、冲突、DDL 与性能检查通过。常规 PostgreSQL 21 项、Redis 9 项、MongoDB 13 项通过 |
| 人工项 | T24a、T55 人工通过，T51 待验。键盘脚本另列 4 项，涉及原生菜单快捷键、真实中文输入法、系统剪贴板及编辑快捷键优先级、完整焦点矩阵，不计入自动回归 |

**首轮失败与复测**　首轮通过 23 项、失败 1 项、跳过 0 项、待运行 5 项。应用 V23 只收到一次菜单事件，任务窗口标签数却从 1 变为 3。原脚本未等待初始表标签挂载。改为确认指定窗口和初始表后再计数，额外检查唯一活动查询。定向和全量均通过，主窗口 1 → 1，任务窗口 1 → 2。

**隔离与清理**　本轮后缀对应的 MySQL 测试库残留为 0，原容器保持运行。已回收本轮 PostgreSQL、Redis、MongoDB 临时容器及网络，清理临时证书、隔离配置、测试日志与候选包副本。开发验证期间未使用现场账号。后续本机覆盖安装记录见交付摘要。

## 开发顺序

| 工作项 | 依赖与并行安排 | 验收编号 |
|---|---|---|
| P0 · [R2 凭据复用](#r2-凭据复用) | 最先建立跨启动和签名对照，供 R4、R5 复用 | AC-21、AC-22、AC-23、AC-24 |
| P0 · [R4 PostgreSQL 切库](#r4-postgresql-切库) | 先锁定手输反例，接入 R2 的取用路径 | AC-41、AC-42、AC-43 |
| P0 · [R5 VPN 连接](#r5-vpn-连接) | 诊断可与 R2 并行，重连需复核 R2 | AC-51、AC-52、AC-53 |
| P1 · [R1 Redis 逻辑库](#r1-redis-逻辑库) | 驱动独立开发，连接表单与 R2、R5 合并验证 | AC-11、AC-12、AC-13 |
| P1 · [R3 引擎图标](#r3-引擎图标) | 可独立开发，与 R1 联合验收树交互 | AC-31、AC-32 |

## 开始前

- [x] **T01** 核对 [实施前检查](req-0.20.0-connections.md#实施前检查) 和工作区差异。为每项缺陷建立调用真实实现的反例，记录改前结果。新能力先验证旧实现无法满足对应验收条件。
- [x] **T02** 全局状态改动前运行 `npm run check:bundle`、`npm run e2e:ui` 和 `npm run e2e:keys`，保留体积、焦点、快捷键和失败基线。桌面构建过期时按项目要求先构建。截图输出到本轮 `.tmp/` 子目录。
- [x] **T03** 按[项目验证约束](../../AGENTS.md)核对实际测试目标。任何真库写入前另行确认主机、端口、库、账号权限、测试对象及清理范围。隔离 Electron 的 `--user-data-dir` 和 `DB_STUDIO_E2E_USER_DATA`。现场 VPN 目标不得充当写入测试库。

## R2 凭据复用

**P0**　[需求与判定](req-0.20.0-connections.md#r2-凭据复用) · [存储](../../apps/desktop/src/main/connection-store.ts) · [加解密](../../packages/core-secret/src/index.ts) · [凭据弹窗](../../apps/desktop/renderer/src/credentialPrompt.tsx)

- [x] **T21 · AC-21、AC-23** 逐项跟踪创建、保存并连接、测试、空闲重连、脚本和传输的取凭据路径。只统计调用和提示次数。区分用户选择手输、未初始化、密钥服务拒绝、密文缺失和无认证。
- [x] **T22 · AC-21、AC-23** 在主进程按连接 ID、凭据类型及认证目标复用解密结果，合并并发读取。让 [IPC](../../apps/desktop/src/main/ipc-handlers.ts)、自动重连和[传输管理器](../../apps/desktop/src/main/transfer-manager.ts)复用同一判断。等待后重新核对目标，防止旧结果覆盖新凭据。修改密码、删除连接、变更目标或退出时释放对应内存引用。
- [x] **T23 · AC-21、AC-23** 调整[连接编辑器](../../apps/desktop/renderer/src/connection/ConnectionEditor.tsx)及保存反馈。已输入的凭据供同次连接使用，明确告知加密失败和手输降级。保留旧密文、原有明文拒存规则和脱敏备份白名单。传输仍按任务传递必要凭据，不跨窗口转交手输内容。
- [x] **T24 · AC-22 构建对照** 对照同一安装包重开、不同构建升级和开发态 Electron。核对[打包配置](../../electron-builder.yml#L160)与[逐层重签](../../scripts/pack-dir.mjs#L115)。比较应用标识、签名身份、系统识别应用的规则（`codesign -d -r-`）和授权次数。若证据指向身份变化，评估长期一致的签名，单独确认实施条件后再改两处打包入口并复测。
- [x] **T24a · AC-22、AC-23 系统状态** 用户在安装后确认电脑重启和钥匙串异常恢复通过。
- [x] **T25 · AC-24** 梳理 [e2e:app](../../scripts/e2e-app.mjs#L357)、[脚本界面](../../scripts/e2e-script-ui.mjs)、[传输界面](../../scripts/e2e-transfer-ui.mjs)及安装包测试。日常流程使用替身或一次性测试凭据。将真实钥匙串契约作为独立必验项，保留 [R14](PRD-v1.0.md#L1194) 的真实异步返回值和密文往返检查，避免把跳过记为成功。

### 跨启动专项

[专项脚本](../../scripts/e2e-keychain.mjs)需显式启用，仅在获准的本机回环测试环境使用。日常 `verify` 强制关闭该开关。开发态先构建。候选与基线变量指向已核对版本的应用目录，升级仅替换临时副本。

```bash
DB_STUDIO_USE_DIST=1 DB_STUDIO_E2E_KEYCHAIN=1 node scripts/e2e-keychain.mjs
DB_STUDIO_INSTALLED_APP="$candidate" DB_STUDIO_E2E_KEYCHAIN=1 node scripts/e2e-keychain.mjs
DB_STUDIO_INSTALLED_APP="$candidate" DB_STUDIO_KEYCHAIN_BASELINE_APP="$baseline" DB_STUDIO_E2E_KEYCHAIN=1 node scripts/e2e-keychain.mjs
```

使用独立测试账号和隔离配置。应用数据目录隔离不保证系统钥匙串隔离。只用专用测试凭据，不改变用户钥匙串授权策略。

| 阶段 | 操作与记录 |
|---|---|
| 首次保存 | 同版重开用候选包新建连接，升级对照用基线包新建连接。记录连接 ID、认证类型、初始授权次数和脱敏登录结果。检查配置中的凭据字段仅为密文，不记录字段值。 |
| 同版重开 | 确认主进程已退出，沿用原配置重新启动。不得新建连接、重填表单、注入密码或复用旧进程。用原 ID 建连并回读目标。 |
| 系统重启 | 在安排好的人工验收环境重启并正常解锁，复查原连接。独立记录应用密码框和系统授权框次数。 |
| 跨版升级 | 在隔离环境从 v0.19.2 升至候选版，沿用同一应用位置和配置，复查原 ID、登录和授权次数。单独测试授权拒绝与恢复。 |

[现有安装包验收](../../scripts/verify-installed.mjs#L217)会删除同名测试连接后重新创建。独立专项保留原 ID 分两阶段运行。签名校验通过也不能替代实际复连。

## R4 PostgreSQL 切库

**P0**　[需求与判定](req-0.20.0-connections.md#r4-postgresql-切库) · [切库入口](../../apps/desktop/renderer/src/workspace/usePgCatalogs.ts) · [主进程校验](../../apps/desktop/src/main/pg-ipc.ts) · [会话切换](../../apps/desktop/src/main/session-registry.ts#L1803)

- [x] **T41 · AC-41、AC-43** 用保存密码和每次手输两组配置重现非默认库行为。同步修正界面强制询问、主进程拒绝读取已存密码、会话强制标记手输三处逻辑。只对同一连接内的运行时切库放宽复用条件，保留[编辑与测试目标比较](../../apps/desktop/src/shared/connection-target.ts)。
- [x] **T42 · AC-41、AC-42** 核对连接恢复、旧标签打开、跨库往返、同库跨 schema 和空闲重连。切库结束后以实际活动库刷新目录，核对业务和管理连接。切 schema 比较前后后端进程 ID 和同名表来源。
- [x] **T43 · AC-43** 覆盖无活动会话、并发切库、等待期间改目标、未提交修改和占用。区分密码错误 `28P01`、授权拒绝、权限不足 `42501`、库不存在 `3D000` 与网络中断。切库前被拦截时保留原会话和草稿。原会话已释放而新建失败时，清理新资源，显示实际状态，禁止回退执行。
- [x] **T44 · AC-41、AC-42、AC-43** 保留 [PG 真库用例](../../scripts/e2e-pg.mjs#L985)中明确手输却未提供密码的反例。真实加密专项增加正例，先保存密码，再不传密码切库，回读 `current_database()`，验证旧请求拒绝、只读限制和断开后两条物理连接释放。

## R5 VPN 连接

**P0**　[现场证据与判定](req-0.20.0-connections.md#r5-vpn-连接) · [MySQL 驱动](../../packages/core-driver-mysql/src/index.ts#L479) · [连接测试](../../apps/desktop/src/main/ipc-handlers.ts#L303) · [会话错误处理](../../apps/desktop/src/main/session-registry.ts#L353)

- [ ] **T51 · AC-51、AC-52** 在获准环境中用同一台 Mac、同一目标、相同 TLS 和直连或 SSH 参数复现。记录 VPN 接通前后及恢复后的路由归属、应用报错、两条物理连接耗时与只读查询结果。SSH 分开检查跳板和转发。仅取得首包时，完整登录仍标为待验。
- [x] **T52 · AC-51** 使用受控回环服务复现拒绝、慢首包、半途关闭、TLS、认证和管理连接失败。统一四引擎在编辑器、右键测试和正式连接中的阶段、耗时、错误码与脱敏提示。按复现结果修复客户端缺陷并原样复测。外部路由或服务端问题给出核对建议，日志不写原始连接参数。
- [x] **T53 · AC-52** 对 MySQL 每条物理连接比较 10 秒基线与 20 秒候选。分别测试低于两档、介于两档、超过两档的握手延迟及不可达目标，记录总体等待时间和失败后的资源释放。根据结果确定默认值，「常规 → 组织与超时」允许覆盖，空值使用默认，拒绝非正数和非法输入。
- [x] **T54 · AC-52、AC-53** 核对[其他请求等待建连](../../apps/desktop/renderer/src/App.tsx#L1702)约 15 秒即失败的路径。用两条串行连接总耗时超过 15 秒的场景验证并发开表。若复现提前失败，让同一连接的等待者接收实际握手结果，保留取消与超时。
- [x] **T55 · AC-53** 分开测试首次失败后手动重试、已连接后中断及 VPN 恢复。复用现有重连策略，重置过期会话与游标。验证旧回调不能复活已断开的连接，网络错误不清除已存密码，不重放查询或未知结果的写入。

## R1 Redis 逻辑库

**P1**　[需求与判定](req-0.20.0-connections.md#r1-redis-逻辑库) · [Redis 驱动](../../packages/core-driver-redis/src/index.ts#L328) · [访问记录](../../apps/desktop/renderer/src/redis/redisVisits.ts) · [树模型](../../packages/core-tree-view/src/index.ts#L195)

- [x] **T11 · AC-11、AC-12** 在驱动内部固定读取 `databases`，解析 RESP2 键值对和字节串，校验正整数。只返回有效总数或不可用原因。区分权限拒绝、命令不支持、异常回复和连接失效。避免异常大数引起无界分配。
- [x] **T12 · AC-11、AC-12** 在正式连接和重连回执中携带目录信息，覆盖[已连接复用分支](../../apps/desktop/src/main/session-registry.ts#L958)。与首次扫描串行协调，避免争用会话。手填总数在连接配置中独立于默认 DB 保存，旧记录缺省仍可打开。
- [x] **T13 · AC-11、AC-13** 在 [App](../../apps/desktop/renderer/src/App.tsx#L600) 中优先使用本次总数，其次使用手填值，均不可用时列出默认和已访问的 DB。沿用[现有标签复用规则](../../apps/desktop/renderer/src/workspace/useWorkspaceTabs.ts#L285)和手动输入入口。禁止循环调用 `redisSelectDb` 构建目录，该调用会使游标与预演失效。
- [x] **T14 · AC-12、AC-13** 保留[受限测试账号](../../spike/redis-fixture/README.md)验证降级和 DB 14、15 的同名键隔离。另用已授权的隔离实例验证自动发现和非 16 库配置。通过命令面板与 IPC 验证 `CONFIG GET databases`、`CONFIG GET *` 和 `CONFIG SET` 仍被拒绝。

## R3 引擎图标

**P1**　[需求与判定](req-0.20.0-connections.md#r3-引擎图标) · [图标定义](../../apps/desktop/renderer/src/ui/icons.tsx) · [连接树](../../apps/desktop/renderer/src/tree/TreeView.tsx#L818)

- [x] **T31 · AC-31** 在现有图标文件增加四个单色轮廓，按引擎映射到连接行前缀。提供引擎名称提示及可访问名称，保留连接状态和独立操作按钮。
- [x] **T32 · AC-31、AC-32** 在 [UI 验收](../../scripts/e2e-ui.mjs)中构造四种引擎，按 `data-node-key` 精确选中连接行，检查实际 SVG 轮廓不同且切换状态时保持不变。用长名称、生产标记、窄侧栏验证遮挡、焦点和操作归属。

## 验证与交付

### 开发阶段验证

所有命令均从仓库根目录执行。新增或变更共享接口时核对 [IPC 类型](../../apps/desktop/src/shared/ipc-channels.ts)、[通道常量](../../apps/desktop/src/shared/ipc-channels.cjs)、[预加载桥接](../../apps/desktop/src/preload/preload.cjs)及[真实与演示后端](../../apps/desktop/renderer/src/backend.ts)。演示回执只验证界面行为。

| 范围 | 应执行的验证 |
|---|---|
| R2 | `npm test -- packages/core-secret apps/desktop/src/main/connection-store.test.ts apps/desktop/src/main/ipc-handlers.test.ts`。运行 `npm run e2e:app`、`npm run e2e:ssh`、`npm run e2e:script:ui`、`npm run e2e:transfer:ui` 和跨启动专项。 |
| R4 | `npm test -- apps/desktop/src/main/session-registry.test.ts apps/desktop/src/main/pg-workspace.test.ts`、`npm run e2e:pg`、`npm run e2e:query`。 |
| R5 | `npm test -- packages/core-driver-mysql apps/desktop/src/main/ipc-handlers.test.ts`、`npm run e2e:idle`、`npm run e2e:keepalive`，另记录回环故障对照与现场复验。 |
| R1 | `npm test -- packages/core-driver-redis packages/core-tree-view apps/desktop/src/main/redis-workspace.test.ts`、`npm run e2e:redis`。 |
| R3 和连接表单 | `npm run e2e:ui`、`npm run e2e:keys`、`node docs/design-mockups/verify.mjs`。用 `DB_STUDIO_SCREENSHOT_DIR` 指向本轮临时目录，亲自核对浅深主题、常规窗口与窄窗实图。 |

### 完成条件

- [x] **T91** 按需同步现行使用说明、凭据和 Redis 目录约定。核对 `npm run typecheck`、`npm run gen:actions -- --check`、`npm test`、`npm run check:bundle`。保留原体积预算与编辑器首屏隔离。
- [x] **T92** 由于共用连接流程影响四个引擎，执行完整 [`npm run verify`](../../scripts/verify.mjs)，覆盖 MySQL、PostgreSQL、Redis 和 MongoDB。分别登记通过、失败、跳过、待运行和人工项。验证流程内的传输界面使用当次构建，独立运行时明确指定候选包。
- [x] **T93** 在具备条件时，用 `DB_STUDIO_PACK_DIR` 隔离 `npm run dist:dir` 产物，核对包版本和签名。使用 `DB_STUDIO_INSTALLED_APP`、`DB_STUDIO_VERIFY_PROFILE` 指定候选包和独立目录运行 `npm run verify:installed`，另做真实加密与跨启动专项。未经验证不得宣称升级免授权。
- [x] **T94** 按验收编号回填改前反例、改后结果、使用的版本与环境、可复查证据和未通过原因。R2 签名结论、R5 失败阶段及超时默认值与[实施前检查](req-0.20.0-connections.md#实施前检查)同步。所有对应断言和人工检查通过后再勾选任务。

**回退边界**　如遇凭据不可读、串库或错误重放，暂停相关操作，先核对实际数据与连接目标。退出应用后可用保留的 v0.19.2 副本复查。回退应用不清除配置或旧密文，也不会撤销已经提交的数据库写入。
