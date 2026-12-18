# PostgreSQL 16 真库测试环境

该环境供 DB Studio 阶段 1 验收。固定使用 PostgreSQL 16 Debian 镜像摘要，管理入口为 `127.0.0.1:15432` 的 `postgres` 用户和 `postgres` 库。容器的数据库数据目录是 512 MiB tmpfs，重启会清除临时数据。

Compose 从调用环境读取 `DB_STUDIO_PG_PASSWORD`，以文件形式交给官方镜像。首次启动时在容器的 `/dev/shm` 内生成有效期为两天的自签名证书，包含 `localhost` 和 `127.0.0.1`。私钥留在容器中。 [Compose secrets](https://docs.docker.com/reference/compose-file/secrets/) · [PostgreSQL 16 TLS 配置](https://www.postgresql.org/docs/16/ssl-tcp.html)

## 手动启动与核对

从仓库根目录运行。先核对 `127.0.0.1:15432` 上的服务归属与端口占用，经本轮授权后选择本次专用的 Compose 项目名。将管理密码通过本机秘密管理工具注入 `DB_STUDIO_PG_PASSWORD`，或在本地终端用隐藏输入设置。配置和命令均不包含固定口令。

```bash
read -rs DB_STUDIO_PG_PASSWORD
export DB_STUDIO_PG_PASSWORD
docker compose -f spike/postgresql-fixture/compose.yml -p dbstudio-pg-fixture up -d
docker compose -f spike/postgresql-fixture/compose.yml -p dbstudio-pg-fixture \
  exec -T postgres pg_isready -U postgres -d postgres
mkdir -p .tmp/pg-stage1
export DB_STUDIO_PG_CA="$PWD/.tmp/pg-stage1/fixture-ca.pem"
docker compose -f spike/postgresql-fixture/compose.yml -p dbstudio-pg-fixture \
  exec -T postgres cat /dev/shm/dbstudio-pg-ca.pem > "$DB_STUDIO_PG_CA"
```

已有单独授权的 PostgreSQL 16 fixture 时，直接核对同一宿主端口、管理账号、数据库与证书，并使用它的密码和 CA 文件。每次容器重启后重新导出证书。

## 运行与清理

写库前核对实际主机、端口、容器归属、管理账号与权限范围，并按本次模式列明下表中涉及的对象全名和清理范围。创建和清理须获得本轮单独授权。用本轮获准的 10 位小写十六进制值设置 `DB_STUDIO_E2E_SUFFIX`。发现任何一个同名对象时，脚本会在写入前停止。

| 用途 | 名称 |
|---|---|
| 主验证库 | `dbs_pg_${DB_STUDIO_E2E_SUFFIX}` |
| 跨库隔离对照 | `dbs_pg_${DB_STUDIO_E2E_SUFFIX}_b` |
| 仅限真实钥匙串专项的第三库 | `dbs_pg_${DB_STUDIO_E2E_SUFFIX}_c` |
| 临时受限角色 | `dbs_pg_${DB_STUDIO_E2E_SUFFIX}_role` |

用当次核对的后缀启动校验。完整验收需要可读的 `DB_STUDIO_PG_CA`，用于实际 `verify-full` 握手和错误主机名反例。验证候选包时可另设 `DB_STUDIO_PG_INSTALLED_APP` 为候选 `.app` 的绝对路径。

```bash
read -r DB_STUDIO_E2E_SUFFIX
export DB_STUDIO_E2E_SUFFIX
npm run build
npm run e2e:pg
```

常规验证使用两个库和一个角色。独立运行 `DB_STUDIO_E2E_KEYCHAIN=1 npm run e2e:pg` 前，另行核对第三库和系统钥匙串授权。专项覆盖加密保存后在三个库之间往返，可能触发 macOS 授权。

脚本关闭隔离窗口和测试连接后，从管理库清理本次成功创建的库和角色。清理失败会报告错误，需先核对对象归属，再按本轮授权处理残留。脚本不会操作 Docker 容器。测试结束需要回收容器时，先确认当前 Compose 项目属本轮且无待核对的残留，随后手动执行对应项目的 `docker compose down`，这会清除容器内的临时数据。
