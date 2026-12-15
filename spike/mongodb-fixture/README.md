# MongoDB 8.0 真库验收

本 fixture 同时启动 MongoDB 8.0.40 单机和单节点副本集，供 `npm run e2e:mongodb` 验证真实驱动、Electron IPC 和文档工作区。库数据、集群密钥和管理员密码放在容器 tmpfs 中。自签测试 CA 有效期为 2 天，证书 SAN 包含 `localhost` 和 `127.0.0.1`。

| 模式 | 容器 | 回环端口 |
| --- | --- | --- |
| 单机 | `dbstudio-mongo-<后缀>` | `127.0.0.1:37017 → 27017` |
| 单节点副本集 `dbstudio` | `dbstudio-mongo-rs-<后缀>` | `127.0.0.1:37018 → 27017` |

## 启动前核对

从仓库根目录操作。使用已经拉取的固定摘要镜像 `mirror.gcr.io/library/mongo@sha256:a41c17abd625b1417858c7c316906cf295f219a8d2fa19340b96be04b3233908`，依赖 Docker 和支持 `-addext` 的 OpenSSL。首次拉取按本轮授权单独执行。

先生成并固定 10 位小写十六进制后缀，例如 `openssl rand -hex 5`。运行前核对两处回环端口、容器、测试网络，以及每台实例会创建和清理的对象。发生同名冲突时先核对归属。

- 库 `dbs_mongo_<后缀>`、`dbs_mongo_<后缀>_b`。
- 业务账号 `dbs_mongo_<后缀>_role`，认证库为第一个临时库，仅在两个临时库持有 `readWrite`。
- fixture 管理员 `admin.dbstudio_admin`，供本轮建立和清理隔离数据。业务读取、修改和独立回读使用临时业务账号。

将以上目标、操作和清理影响纳入本轮授权。脚本只接受固定回环端口。启动命令自身也会占用两个端口并创建隔离网络。

## 启动与运行

令 `DB_STUDIO_E2E_SUFFIX` 为已核对的后缀。关闭 shell 命令追踪，避免临时凭据出现在终端输出。

```bash
bash spike/mongodb-fixture/fixture.sh start "$DB_STUDIO_E2E_SUFFIX"
export DB_STUDIO_E2E_SUFFIX
export DB_STUDIO_MONGO_CA="$PWD/.tmp/mongo-stage3/fixture-$DB_STUDIO_E2E_SUFFIX/ca.pem"
export DB_STUDIO_SCREENSHOT_DIR="$PWD/.tmp/mongo-stage3/e2e/screenshots-$DB_STUDIO_E2E_SUFFIX"
DB_STUDIO_MONGO_PASSWORD="$(docker exec "dbstudio-mongo-$DB_STUDIO_E2E_SUFFIX" cat /run/dbstudio/admin-pw)" \
  npm run e2e:mongodb
```

源码验证使用当次构建的 Electron 产物。验收已打包的候选应用时，另设 `DB_STUDIO_MONGO_INSTALLED_APP` 为候选 `.app` 的绝对路径并指定独立截图目录。Electron 的 Chromium 配置和主进程数据各用单独的临时目录，测试后移除。缺少本轮凭据、CA、后缀或源码桌面构建时，验证链会记为跳过。

## 清理与复跑

E2E 脚本先检查重名，再由管理员创建独占标记，清理时核对标记、账号归属及实例身份。清理失败时会标明受影响的实例，遇到归属不明的对象需要人工核对。查明原因前保留当前隔离现场。

确认两个容器和测试网络均为本轮创建后，运行以下命令。它会核对容器 ID、网络 ID 和归属标签，移除容器和网络。移除容器会清空其临时存储。宿主机 CA、私钥、所有权记录和截图仍保留在本轮 `.tmp/` 目录，可按需单独清理。

```bash
bash spike/mongodb-fixture/fixture.sh stop "$DB_STUDIO_E2E_SUFFIX"
```
