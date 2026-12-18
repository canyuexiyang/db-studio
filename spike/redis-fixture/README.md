# Redis 7.4 真库测试环境

该环境供 DB Studio 第 2 期验收，镜像固定到 Redis 7.4.12 的摘要。明文入口为 `127.0.0.1:16379`，TLS 入口为 `127.0.0.1:16380`。验证仅使用 DB 14 和 15，键限定在 `dbs:${DB_STUDIO_E2E_SUFFIX}:` 命名空间。

实例仅放本轮测试数据。ACL 的 `dbstudio` 用户用于用户名加密码认证，`default` 用户用于仅密码认证。两者使用同一份测试秘密，并限制有键参数的命令只能访问本轮前缀。`SCAN` 本身按 DB 遍历，因此不得与其他用途共用实例。ACL 不授予 `KEYS`、`FLUSHDB`、`FLUSHALL` 和管理命令。服务端关闭持久化，数据和生成的 ACL 放在 tmpfs。

## 启动与核对

先核对回环端口、容器归属、账号权限、DB 编号、键前缀和清理范围，取得当次写入授权。从仓库根目录执行。后缀使用当次核对的 10 位小写十六进制值。通过本机秘密管理工具注入 `DB_STUDIO_REDIS_PASSWORD`，或在本地终端执行隐藏输入。使用 Bash 时可运行下面的命令。

```bash
read -r DB_STUDIO_E2E_SUFFIX
read -rs DB_STUDIO_REDIS_PASSWORD
export DB_STUDIO_E2E_SUFFIX DB_STUDIO_REDIS_PASSWORD
export DB_STUDIO_REDIS_USER=dbstudio
export DB_STUDIO_REDIS_CA="$PWD/.tmp/redis-stage2/fixture-$DB_STUDIO_E2E_SUFFIX/server.pem"
export DB_STUDIO_REDIS_KEY="${DB_STUDIO_REDIS_CA%.pem}.key"
mkdir -p "$(dirname "$DB_STUDIO_REDIS_CA")"
(umask 077 && openssl req -new -x509 -nodes -newkey rsa:2048 -days 2 \
  -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -keyout "$DB_STUDIO_REDIS_KEY" -out "$DB_STUDIO_REDIS_CA")
docker compose -f spike/redis-fixture/compose.yml -p "dbstudio-redis-$DB_STUDIO_E2E_SUFFIX" up -d
docker compose -f spike/redis-fixture/compose.yml -p "dbstudio-redis-$DB_STUDIO_E2E_SUFFIX" ps
```

宿主机生成 TLS 文件，容器只读挂载。`DB_STUDIO_REDIS_CA` 同时供客户端验证证书链和 `127.0.0.1` 的身份。私钥仅存在于本轮忽略目录和容器 tmpfs。连接秘密由 Compose 以文件注入，Redis 的 ACL 文件只存密码摘要。

## 逻辑库目录专项

本指南的受限账号保留禁止 `CONFIG` 的权限，用于验证无法自动发现时的手填总数、清空和手动切换。命令面板和通用 IPC 仍拒绝管理命令。

自动发现另用仅监听回环的独立无认证空实例。按本轮授权分别配置 8、16、32 个库。构建桌面端后，按实际端口和总数执行 `node_modules/.bin/tsx scripts/e2e-redis-catalog.mjs <回环端口> <库总数>`。脚本核对默认 DB 3、空库顺序、标签复用与重连探测次数。验收后回收该临时实例，不调整受限账号权限。

## 验证与清理

按本轮核对的目标和后缀运行 `npm run e2e:redis`。脚本用独立回读验证跨 DB、值类型、TTL 与最小写入，仅清理本轮实际创建的键。发现同前缀记录时停止，先核对记录的归属。验证脚本不会操作 Docker 容器。

核对脚本的清理结果后，按本轮授权回收对应的 Compose 项目。`docker compose -f spike/redis-fixture/compose.yml -p "dbstudio-redis-$DB_STUDIO_E2E_SUFFIX" down` 会清除该实例的临时数据。私钥文件按本轮授权随本轮临时目录一起清理。
