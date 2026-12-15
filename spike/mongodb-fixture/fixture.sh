#!/bin/bash
set -e -o pipefail
umask 077

root="$(cd "$(dirname "$0")/../.." && pwd)"
action="${1:-}"
suffix="${2:-}"
image='mirror.gcr.io/library/mongo@sha256:a41c17abd625b1417858c7c316906cf295f219a8d2fa19340b96be04b3233908'

if [[ ! "$suffix" =~ ^[a-f0-9]{10}$ || ( "$action" != start && "$action" != stop ) ]]; then
  printf '%s\n' '用法：bash spike/mongodb-fixture/fixture.sh start|stop <10 位小写十六进制后缀>' >&2
  exit 2
fi

state="$root/.tmp/mongo-stage3/fixture-$suffix"
network="dbstudio-mongo-$suffix"
standalone="dbstudio-mongo-$suffix"
replica="dbstudio-mongo-rs-$suffix"
label="dbstudio.owner=$suffix"

check_container() {
  local name="$1" idfile="$2"
  test -s "$idfile"
  test "$(docker inspect --type container --format '{{.Id}}' "$name")" = "$(cat "$idfile")"
  test "$(docker inspect --type container --format '{{index .Config.Labels "dbstudio.owner"}}' "$name")" = "$suffix"
}

check_network() {
  test -s "$state/network.id"
  test "$(docker network inspect --format '{{.Id}}' "$network")" = "$(cat "$state/network.id")"
  test "$(docker network inspect --format '{{index .Labels "dbstudio.owner"}}' "$network")" = "$suffix"
}

if [[ "$action" == stop ]]; then
  check_network
  container_ids=()
  for mode in standalone replica; do
    name="$standalone"
    if [[ "$mode" == replica ]]; then name="$replica"; fi
    if docker inspect --type container "$name" >/dev/null 2>&1; then
      check_container "$name" "$state/$mode.id"
      container_ids+=("$(cat "$state/$mode.id")")
    fi
  done
  for id in "${container_ids[@]}"; do docker rm --force "$id" >/dev/null; done
  docker network rm "$(cat "$state/network.id")" >/dev/null
  printf '%s\n' '本轮容器及网络已清理。宿主机 CA 和所有权记录保留在原目录。'
  exit 0
fi

test ! -e "$state"
docker image inspect "$image" >/dev/null
for name in "$standalone" "$replica"; do
  if docker inspect --type container "$name" >/dev/null 2>&1; then
    printf '%s\n' '测试容器名称已被占用，请核对归属。' >&2
    exit 1
  fi
done
if docker network inspect "$network" >/dev/null 2>&1; then
  printf '%s\n' '测试网络名称已被占用，请核对归属。' >&2
  exit 1
fi

mkdir -p "$(dirname "$state")"
mkdir "$state"
cd "$state"
openssl req -new -x509 -nodes -newkey rsa:2048 -days 2 -subj /CN=DBStudio-Mongo-Fixture \
  -addext 'basicConstraints=critical,CA:TRUE' -keyout ca.key -out ca.pem 2>/dev/null
openssl req -new -nodes -newkey rsa:2048 -subj /CN=localhost -keyout server.key -out server.csr 2>/dev/null
printf '%s\n' 'subjectAltName=DNS:localhost,IP:127.0.0.1' 'basicConstraints=CA:FALSE' \
  'extendedKeyUsage=serverAuth,clientAuth' > ext.cnf
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 \
  -extfile ext.cnf -out server.crt 2>/dev/null
cat server.key server.crt > server.pem

docker network create --label "$label" "$network" > network.id
fixture_password="$(openssl rand -hex 28)"
for mode in standalone replica; do
  if [[ "$mode" == replica ]]; then name="$replica"; port=37018; else name="$standalone"; port=37017; fi
  docker run --pull never --detach --name "$name" --network "$network" --label "$label" \
    --publish "127.0.0.1:$port:27017" \
    --tmpfs /data/db:rw,nosuid,size=1g --tmpfs /data/configdb:rw,nosuid,size=128m \
    --tmpfs /run/dbstudio:rw,nosuid,size=8m \
    --mount "type=bind,source=$state/ca.pem,target=/run/mongo-ca.pem,readonly" \
    --mount "type=bind,source=$state/server.pem,target=/run/mongo-server.pem,readonly" \
    --entrypoint /bin/bash "$image" -ec '
      umask 077
      cp /run/mongo-ca.pem /run/dbstudio/ca.pem
      cp /run/mongo-server.pem /run/dbstudio/server.pem
      if [[ "$1" == replica ]]; then
        head -c 512 /dev/urandom | base64 > /run/dbstudio/key
        set -- --replSet dbstudio --keyFile /run/dbstudio/key
      else
        set --
      fi
      chown -R mongodb:mongodb /run/dbstudio /data/db /data/configdb
      exec gosu mongodb mongod --auth --bind_ip_all --wiredTigerCacheSizeGB 0.25 \
        --tlsMode allowTLS --tlsCertificateKeyFile /run/dbstudio/server.pem \
        --tlsCAFile /run/dbstudio/ca.pem --tlsAllowConnectionsWithoutCertificates "$@"
    ' boot "$mode" > "$mode.id"
  check_container "$name" "$state/$mode.id"
  test "$(docker port "$name" 27017)" = "127.0.0.1:$port"
  printf '%s' "$fixture_password" | docker exec -i "$name" sh -ec 'umask 077; cat > /run/dbstudio/admin-pw'
done
unset fixture_password

mongo_shell() {
  local name="$1"
  shift
  docker exec "$name" mongosh --quiet \
    'mongodb://localhost:27017/admin?directConnection=true&serverSelectionTimeoutMS=1000' "$@"
}

wait_for() {
  local name="$1" script="$2"
  for ((attempt=0; attempt<30; attempt++)); do
    if mongo_shell "$name" --eval "$script" >/dev/null 2>&1; then return; fi
    sleep 1
  done
  printf '%s\n' 'MongoDB fixture 未在预期时间内就绪。' >&2
  return 1
}

for name in "$standalone" "$replica"; do
  wait_for "$name" 'if (db.hello().ok !== 1) quit(1)'
done
mongo_shell "$replica" --eval '
  const reply = rs.initiate({_id:"dbstudio",members:[{_id:0,host:"localhost:27017"}]})
  if (reply.ok !== 1) quit(1)
' >/dev/null
for name in "$standalone" "$replica"; do
  wait_for "$name" 'if (db.hello().isWritablePrimary !== true) quit(1)'
  mongo_shell "$name" --eval '
    const pwd = require("node:fs").readFileSync("/run/dbstudio/admin-pw", "utf8")
    db.createUser({user:"dbstudio_admin", pwd, roles:[{role:"root",db:"admin"}]})
  ' >/dev/null 2>&1 || {
    printf '%s\n' '无法在已就绪的 fixture 中创建管理员，请核对本轮容器。' >&2
    exit 1
  }
done
printf 'MongoDB 8.0.40 已就绪，单机 127.0.0.1:37017，副本集主节点 127.0.0.1:37018。\nCA %s/ca.pem\n' "$state"
