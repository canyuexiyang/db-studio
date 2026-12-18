import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { createClient, RESP_TYPES } from '@redis/client';
import { _electron as electron } from 'playwright-core';
import { defaultConnectionConfig } from '../packages/core-connection/src/index.ts';
import { RedisDriver } from '../packages/core-driver-redis/src/index.ts';
import { REDIS_EDIT_BYTES, REDIS_PAGE_BYTES, REDIS_PAGE_ITEMS, REDIS_STRING_CHUNK_BYTES } from '../packages/core-driver-redis/src/protocol.ts';
import { redisFaultProxy } from './e2e-redis-proxy.mjs';
import { detectSkip } from './verify-status.mjs';

const suffix = process.env.DB_STUDIO_E2E_SUFFIX;
const password = process.env.DB_STUDIO_REDIS_PASSWORD;
const caPath = process.env.DB_STUDIO_REDIS_CA;
const root = resolve(import.meta.dirname, '..');
const installedApp = process.env.DB_STUDIO_REDIS_INSTALLED_APP;
const appMain = join(root, 'apps/desktop/dist/main/main.cjs');
const executablePath = installedApp
  ? resolve(installedApp, 'Contents/MacOS/DB Studio')
  : join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
if (!suffix || !password || !caPath) skip('缺少本轮 Redis fixture 后缀、授权凭据或 CA');
if (!/^[a-f0-9]{10}$/.test(suffix)) throw new Error('DB_STUDIO_E2E_SUFFIX 必须是已核对的 10 位小写十六进制值');
if (!existsSync(executablePath) || (!installedApp && !existsSync(appMain))) {
  if (installedApp) throw new Error('指定的 Redis 验收候选应用缺少可执行文件');
  skip('缺少本轮桌面构建');
}

const ca = readFileSync(caPath);
const databases = [14, 15];
const endpoint = { host: '127.0.0.1', port: 16379 };
const tlsPort = 16380;
const credentials = { ...endpoint, user: 'dbstudio', password, redisDb: 14, redisAuth: 'acl', ssl: false };
const prefix = `dbs:${suffix}:`;
const key = (name) => Buffer.concat([Buffer.from(prefix), Buffer.from(name)]);
const decode = value => Buffer.from(value).toString();
const makeBytes = value => new Uint8Array(Buffer.from(value));
const owned = new Map(databases.map(db => [db, new Map()]));
const readers = new Set();
const drivers = new Set();
const proxies = new Set();
const commandsForSeed = new Set(['SET', 'HSET', 'SADD', 'ZADD', 'RPUSH', 'XADD']);
const runRoot = join(root, '.tmp/redis-stage2');
const screenshotDir = process.env.DB_STUDIO_SCREENSHOT_DIR ?? join(runRoot, `redis-screenshots-${suffix}`);
mkdirSync(runRoot, { recursive: true });
const profile = mkdtempSync(join(runRoot, 'e2e-'));
const wrongPassword = randomBytes(20).toString('hex');
const lease = key('e2e-owner');
const leaseValue = randomUUID();
let holdsLease = false;
let fixtureId;
let app;
let stage = '核对 Redis 回环测试实例';
let checks = 0;

function skip(reason) {
  const message = '⏭ 跳过 Redis 真库验证：' + reason;
  assert.ok(detectSkip(message), 'verify 必须识别跳过');
  console.log(message);
  process.exit(0);
}

function passed(label) {
  console.log('✅ ' + label);
  checks++;
}

function namespace(bytes) {
  assert.ok(Buffer.isBuffer(bytes) && bytes.subarray(0, prefix.length).equals(Buffer.from(prefix)), '键必须位于本轮精确前缀内');
}

async function until(check, timeout = 6000) {
  const deadline = performance.now() + timeout;
  do {
    if (await check()) return;
    await pause(40);
  } while (performance.now() < deadline);
  assert.fail('等待真实服务端前置条件超时');
}

async function rawClient(db, tls = false) {
  assert.ok(databases.includes(db));
  const socket = {
    ...endpoint, ...(tls ? { tls: true, port: tlsPort, ca } : {}),
    reconnectStrategy: false, connectTimeout: 3000,
  };
  const client = createClient({
    username: credentials.user, password, socket, RESP: 2, disableOfflineQueue: true,
    commandOptions: { timeout: 5000, rejectInFlight: true, typeMapping: { [RESP_TYPES.BLOB_STRING]: Buffer, [RESP_TYPES.NUMBER]: String } },
  });
  let failure;
  client.on('error', error => { failure = error; });
  readers.add(client);
  await client.connect();
  const info = decode(await client.sendCommand(['INFO', 'server']));
  assert.match(info, /^redis_version:7\.4\.12\r?$/m);
  assert.match(info, /^redis_mode:standalone\r?$/m);
  const id = /^run_id:([0-9a-f]{40})\r?$/m.exec(info)?.[1];
  assert.ok(id, 'Redis 测试实例缺少身份');
  if (fixtureId) assert.equal(id, fixtureId, '明文与 TLS 端口必须属于同一测试实例');
  else fixtureId = id;
  assert.equal(await client.sendCommand(['SELECT', String(db)]), 'OK');
  return (...args) => {
    if (failure || !client.isReady) throw failure ?? new Error('Redis 验收连接已断开');
    return client.sendCommand(args);
  };
}

async function driverFor(overrides = {}) {
  const driver = new RedisDriver({ ...credentials, commandTimeoutMs: 4500, ...overrides });
  drivers.add(driver);
  const handshake = await driver.connect();
  assert.equal(handshake.serverVersion, '7.4.12');
  assert.equal(handshake.redisDb, 14);
  return driver;
}

async function readAllKeys(run, pattern) {
  let cursor = '0';
  const keys = [];
  let pages = 0;
  do {
    const [next, result] = await run('SCAN', cursor, ...(pattern ? ['MATCH', pattern] : []), 'COUNT', '100');
    keys.push(...result);
    cursor = decode(next);
    assert.ok(++pages < 300, 'Redis 扫描必须能耗尽');
  } while (cursor !== '0');
  return keys;
}

function register(db, name) {
  owned.get(db).set(name.toString('hex'), name);
}

async function seed(run, db, name, command, ...args) {
  namespace(name);
  assert.ok(holdsLease && databases.includes(db) && commandsForSeed.has(command), 'Redis seed 超出本轮范围');
  assert.equal(await run('EXISTS', name), '0', '种子键已存在');
  const result = await run(command, name, ...args, ...(command === 'SET' ? ['NX'] : []));
  assert.ok(result && result !== '0', 'Redis 未确认创建种子键');
  register(db, name);
}

async function withProxy(fault, test) {
  const proxy = await redisFaultProxy(endpoint, fault);
  proxies.add(proxy);
  let driver;
  try {
    driver = await driverFor({ port: proxy.port });
    return await test(proxy, driver);
  } finally {
    try { await driver?.close(); } finally {
      proxies.delete(proxy);
      await proxy.close();
    }
  }
}

async function change(driver, name, edit, expectedCommand) {
  const prepared = await driver.prepareMutation(14, name, edit);
  assert.equal(prepared.preview.command, expectedCommand);
  assert.deepEqual(prepared.preview.key, makeBytes(name));
  assert.equal(prepared.preview.db, 14);
  const result = await driver.commitMutation(prepared);
  assert.equal(result.status, 'applied');
  assert.equal(result.refreshError, undefined);
  await assert.rejects(() => driver.commitMutation(prepared), { code: 'REDIS_STALE_PLAN' });
  return result;
}

async function testConnections() {
  stage = 'ACL、仅密码、证书与禁止访问范围';
  const verified = await driverFor({ port: tlsPort, ssl: { ca } });
  assert.equal((await verified.command(14, ['PING'])).value, 'PONG');
  const passwordOnly = await driverFor({ redisAuth: 'password', user: '' });
  assert.equal((await passwordOnly.command(15, ['PING'])).value, 'PONG');
  const rejected = new RedisDriver({ ...credentials, port: tlsPort, ssl: { ca }, password: wrongPassword });
  const untrusted = new RedisDriver({ ...credentials, port: tlsPort, ssl: {} });
  const withoutAuth = new RedisDriver({ ...credentials, redisAuth: 'none', user: '', password: null });
  try {
    await assert.rejects(() => rejected.connect(), { code: 'WRONGPASS' });
    await assert.rejects(() => untrusted.connect(), error => /^CERT_|^DEPTH_|^SELF_SIGNED_|^UNABLE_TO_/.test(error.code));
    await assert.rejects(() => withoutAuth.connect(), { code: 'NOAUTH' });
    assert.ok(!rejected.connected && !untrusted.connected && !withoutAuth.connected);
    assert.equal((await verified.command(15, ['PING'])).value, 'PONG');
  } finally {
    await rejected.close();
    await untrusted.close();
    await withoutAuth.close();
    await verified.close();
    await passwordOnly.close();
  }
  passed('ACL/TLS 与仅密码认证连通，错误凭据、未受信证书及未认证请求均被拒绝');
}

async function testPages(a, b) {
  stage = '大页、二进制、64 位游标和 4 MiB 可见预算';
  const compact = key('compact');
  const binaryKey = key([0xff, 0, 1, 2]);
  const oversized = key('peak');
  const field = Buffer.from('binary');
  const entries = Array.from({ length: 150 }, (_, index) => [`field${index}`, index ? 'v' : '']).flat();
  await seed(a, 14, compact, 'HSET', ...entries);
  await seed(a, 14, binaryKey, 'SET', Buffer.alloc(REDIS_EDIT_BYTES + 1, 0xf0));
  await seed(b, 15, binaryKey, 'SET', 'other');
  await seed(a, 14, oversized, 'HSET', field, Buffer.alloc(12 * 1024 * 1024, 0xff));
  await seed(a, 14, key('glob?[a]'), 'SET', '');
  await seed(a, 14, key('globXa'), 'SET', 'near');

  const total = 1000;
  const seeded = Array.from({ length: total }, (_, i) => key(`page:${i}`));
  for (let i = 0; i < seeded.length; i += REDIS_PAGE_ITEMS) {
    const batch = seeded.slice(i, i + REDIS_PAGE_ITEMS);
    const replies = await Promise.allSettled(batch.map(name => a('SET', name, 'v', 'NX')));
    replies.forEach((reply, index) => {
      if (reply.status === 'fulfilled' && reply.value === 'OK') register(14, batch[index]);
    });
    for (const reply of replies) assert.ok(reply.status === 'fulfilled' && reply.value === 'OK', '有预期创建的键未成功');
  }

  await withProxy(null, async (proxy, driver) => {
    let cursor = '0';
    let pageCount = 0;
    const found = new Set();
    do {
      const page = await driver.scan(14, { pattern: key('page:'), cursor });
      assert.match(page.cursor, /^\d+$/);
      assert.equal(page.truncated, false);
      for (const entry of page.keys) {
        assert.equal(entry.type, 'string');
        assert.equal(entry.ttlMs, -1);
        found.add(decode(entry.key));
      }
      cursor = page.cursor;
      assert.ok(++pageCount < 200);
    } while (cursor !== '0');
    assert.deepEqual(found, new Set(seeded.map(decode)));
    const compactPage = await driver.read(14, compact);
    assert.equal(compactPage.length, 150);
    assert.equal(compactPage.entries.length, 150);
    assert.equal(compactPage.truncated, false);
    assert.equal(compactPage.entries.find(entry => decode(entry.field) === 'field0').value.byteLength, 0);
    assert.equal((await driver.read(14, key('absent'))).type, 'none');

    let prefixCursor = '0';
    const matches = [];
    do {
      const page = await driver.scan(14, { pattern: key('glob?[a]'), cursor: prefixCursor });
      prefixCursor = page.cursor;
      matches.push(...page.keys.map(entry => decode(entry.key)));
    } while (prefixCursor !== '0');
    assert.deepEqual([...new Set(matches)], [decode(key('glob?[a]'))]);

    const rss = process.memoryUsage().rss;
    const maxRss = process.resourceUsage().maxRSS;
    const peak = await driver.read(14, oversized);
    const observedBytes = peak.entries.reduce((sum, entry) => sum + entry.field.byteLength + entry.value.byteLength, 0);
    assert.equal(peak.truncated, true);
    assert.ok(observedBytes <= REDIS_PAGE_BYTES);
    console.log(`Redis 12 MiB 单回复实测，可见 ${observedBytes} 字节，RSS 增量 ${process.memoryUsage().rss - rss} 字节，进程峰值增量 ${process.resourceUsage().maxRSS - maxRss} KiB`);
    await assert.rejects(() => driver.prepareMutation(14, oversized, { kind: 'set-hash-field', field, value: makeBytes('x') }), { code: 'REDIS_EDIT_LIMIT' });

    const string = await driver.read(14, binaryKey);
    assert.deepEqual(string.key, makeBytes(binaryKey));
    assert.equal(string.length, REDIS_EDIT_BYTES + 1);
    assert.equal(string.entries[0].value.byteLength, REDIS_STRING_CHUNK_BYTES);
    assert.equal(string.entries[0].value[0], 0xf0);
    assert.equal(string.nextOffset, REDIS_STRING_CHUNK_BYTES);
    await assert.rejects(() => driver.prepareMutation(14, binaryKey, { kind: 'set-string', before: makeBytes(''), value: makeBytes('x') }), { code: 'REDIS_EDIT_LIMIT' });
    assert.equal(decode((await driver.read(15, binaryKey)).entries[0].value), 'other');
    assert.equal(await a('STRLEN', binaryKey), String(REDIS_EDIT_BYTES + 1));
    assert.equal(await a('HSTRLEN', oversized, field), String(12 * 1024 * 1024));

    const prohibited = [
      ['KEYS', '*'], ['HGETALL', compact], ['SMEMBERS', key('any')], ['SELECT', '0'], ['MULTI'],
      ['AUTH', 'hidden'], ['SET', binaryKey, 'x'], ['EVAL', 'return 1', '0'], ['FUNCTION', 'LIST'],
      ['SUBSCRIBE', key('channel')], ['MONITOR'], ['XREAD', 'BLOCK', '0'], ['BLPOP', key('block'), '0'],
      ['LRANGE', key('list'), '0', '-1'], ['ZRANGE', key('rank'), '0', '100'], ['GETRANGE', binaryKey, '0', '65536'],
      ['SCAN', '0', 'COUNT', '101'], ['SCAN', '18446744073709551616'], ['PING\nPING'],
    ];
    for (const vector of prohibited) {
      const before = proxy.trace.length;
      await assert.rejects(() => driver.command(14, vector), { code: 'REDIS_INVALID_COMMAND' });
      assert.equal(proxy.trace.length, before, '拒绝的命令不得送达 Redis');
    }
    for (const request of proxy.trace) {
      assert.ok(!['KEYS', 'HGETALL', 'SMEMBERS', 'GET'].includes(request.command));
      if (request.count !== undefined) assert.ok(request.count >= 1 && request.count <= REDIS_PAGE_ITEMS);
      if (request.range !== undefined) {
        assert.ok(request.range > 0 && request.range <= (request.command === 'GETRANGE' ? REDIS_STRING_CHUNK_BYTES : REDIS_PAGE_ITEMS));
      }
    }
  });
  passed('1000 键和 150 个紧凑 Hash 字段全读，二进制键、前缀转义、跨库隔离、超大回复截断及受限命令通过');
}

async function testMutations(a, b) {
  stage = '六类型最小修改、独立回读与 TTL 保真';
  const hash = key('hash');
  const string = key('string');
  const list = key('list');
  const set = key('set');
  const ranked = key('rank');
  const stream = key('stream');
  const largeExpiry = '9007199254740995';
  const streamId = '9007199254740993-100';
  await seed(a, 14, hash, 'HSET', 'f', 'original', 'g', 'keep');
  await seed(b, 15, hash, 'HSET', 'f', 'other');
  const originalString = Buffer.alloc(REDIS_STRING_CHUNK_BYTES + 1, 0x40);
  const externalString = Buffer.alloc(originalString.length, 0x42);
  await seed(a, 14, string, 'SET', originalString);
  await seed(b, 15, string, 'SET', 'other-db');
  await seed(a, 14, list, 'RPUSH', 'a', 'b', 'c');
  await seed(a, 14, set, 'SADD', 'a');
  await seed(a, 14, ranked, 'ZADD', '1', 'a', '2', 'b');
  await seed(a, 14, stream, 'XADD', streamId, 'f', 'old');
  assert.equal(await a('PEXPIREAT', hash, largeExpiry), '1');

  const driver = await driverFor({ port: tlsPort, ssl: { ca } });
  const hashEdit = { kind: 'set-hash-field', field: makeBytes('f'), value: makeBytes([0, 255]) };
  const update = await change(driver, hash, hashEdit, 'HSET');
  assert.equal(update.reply, 0);
  assert.deepEqual(await a('HGET', hash, 'f'), Buffer.from([0, 255]));
  assert.equal(decode(await a('HGET', hash, 'g')), 'keep');
  assert.equal(await a('PEXPIRETIME', hash), largeExpiry);
  assert.equal(decode(await b('HGET', hash, 'f')), 'other');
  const sameValuePlan = await driver.prepareMutation(14, hash, { ...hashEdit, value: makeBytes('later') });
  assert.equal(sameValuePlan.preview.expiresAtMs, largeExpiry);
  assert.equal(await a('PEXPIREAT', hash, '9007199254740996'), '1');
  assert.equal((await driver.commitMutation(sameValuePlan)).status, 'conflict');
  assert.deepEqual(await a('HGET', hash, 'f'), Buffer.from([0, 255]));
  assert.deepEqual(await a('HPEXPIRE', hash, '60000', 'FIELDS', '1', 'f'), ['1']);
  await assert.rejects(() => driver.prepareMutation(14, hash, hashEdit), { code: 'REDIS_HASH_TTL' });
  assert.ok(Number((await a('HPTTL', hash, 'FIELDS', '1', 'f'))[0]) > 0);

  assert.equal(await a('PEXPIREAT', string, largeExpiry), '1');
  const prepareString = (before, value) => driver.prepareMutation(14, string, { kind: 'set-string', before: makeBytes(before), value: makeBytes(value) });
  const writeExternal = (value) => a('SET', string, value, 'XX', 'KEEPTTL');
  for (const betweenChunks of [true, false]) {
    assert.equal(await writeExternal(originalString), 'OK');
    const first = await driver.read(14, string);
    assert.equal(first.entries[0].value.length, REDIS_STRING_CHUNK_BYTES);
    assert.equal(first.nextOffset, REDIS_STRING_CHUNK_BYTES);
    if (betweenChunks) assert.equal(await writeExternal(externalString), 'OK');
    const second = await driver.read(14, string, { offset: first.nextOffset });
    assert.deepEqual(second.entries[0].value, makeBytes([betweenChunks ? 0x42 : 0x40]));
    assert.equal(second.nextOffset, null);
    if (!betweenChunks) assert.equal(await writeExternal(externalString), 'OK');
    const before = Buffer.concat([first.entries[0].value, second.entries[0].value]);
    const next = Buffer.from(before);
    next[next.length - 1] = 0x43;
    await assert.rejects(() => prepareString(before, next), { code: 'REDIS_MUTATION_CHANGED' });
    assert.deepEqual(await a('GET', string), externalString);
  }
  const nextString = Buffer.from(originalString);
  nextString[nextString.length - 1] = 0x43;
  assert.equal(await writeExternal(originalString), 'OK');
  const stalePlan = await prepareString(originalString, nextString);
  assert.equal(await writeExternal(externalString), 'OK');
  assert.equal((await driver.commitMutation(stalePlan)).status, 'conflict');
  assert.deepEqual(await a('GET', string), externalString);
  assert.equal(await writeExternal(originalString), 'OK');
  const stablePlan = await prepareString(originalString, nextString);
  assert.equal((await driver.commitMutation(stablePlan)).status, 'applied');
  assert.deepEqual(await a('GET', string), nextString);
  assert.equal(await a('PEXPIRETIME', string), largeExpiry);
  assert.equal(decode(await b('GET', string)), 'other-db');
  const stringPlan = await prepareString(nextString, '');
  assert.equal(stringPlan.preview.before.byteLength, REDIS_STRING_CHUNK_BYTES + 1);
  assert.deepEqual(stringPlan.preview.args.slice(2), ['XX', 'KEEPTTL']);
  assert.equal((await driver.commitMutation(stringPlan)).status, 'applied');
  assert.deepEqual(await a('GET', string), Buffer.alloc(0));

  const listEdit = { kind: 'set-list-item', index: 1, value: makeBytes('next') };
  await change(driver, list, listEdit, 'LSET');
  assert.deepEqual((await a('LRANGE', list, '0', '2')).map(decode), ['a', 'next', 'c']);
  const listPlan = await driver.prepareMutation(14, list, { ...listEdit, value: makeBytes('late') });
  assert.equal(await a('RPUSH', list, 'd'), '4');
  assert.equal((await driver.commitMutation(listPlan)).status, 'conflict');
  assert.equal(decode(await a('LINDEX', list, '1')), 'next');

  await change(driver, set, { kind: 'add-set-member', member: makeBytes('b') }, 'SADD');
  await change(driver, set, { kind: 'remove-set-member', member: makeBytes('a') }, 'SREM');
  assert.equal(await a('SCARD', set), '1');
  assert.equal(await a('SISMEMBER', set, 'a'), '0');
  assert.equal(await a('SISMEMBER', set, 'b'), '1');
  const last = await driver.prepareMutation(14, set, { kind: 'remove-set-member', member: makeBytes('b') });
  assert.equal(last.preview.removesKey, true);
  assert.equal(await a('EXISTS', set), '1');

  await change(driver, ranked, { kind: 'set-zset-score', member: makeBytes('b'), score: '3.375' }, 'ZADD');
  assert.deepEqual((await a('ZRANGE', ranked, '0', '1', 'WITHSCORES')).map(decode), ['a', '1', 'b', '3.375']);
  const append = await change(driver, stream, {
    kind: 'append-stream', fields: [{ field: makeBytes('new'), value: makeBytes('v') }],
  }, 'XADD');
  const streamEntries = await a('XRANGE', stream, '-', '+', 'COUNT', '4');
  assert.deepEqual(streamEntries, [
    [Buffer.from(streamId), [Buffer.from('f'), Buffer.from('old')]],
    [Buffer.from(append.reply), [Buffer.from('new'), Buffer.from('v')]],
  ]);
  assert.equal((await driver.read(14, stream)).entries[0].id, streamId);

  await assert.rejects(() => driver.prepareMutation(14, ranked, { kind: 'expire', ttlMs: 0 }), { code: 'REDIS_INVALID_EDIT' });
  assert.equal(await a('PTTL', ranked), '-1');
  await change(driver, ranked, { kind: 'expire', ttlMs: 60_000 }, 'PEXPIRE');
  const ttl = Number(await a('PTTL', ranked));
  assert.ok(ttl > 0 && ttl <= 60_000);
  await change(driver, ranked, { kind: 'persist' }, 'PERSIST');
  assert.equal(await a('PTTL', ranked), '-1');
  assert.equal(decode(await a('ZSCORE', ranked, 'b')), '3.375');

  const revoked = await prepareString('', 'blocked');
  let writeChecks = 0;
  await assert.rejects(() => driver.commitMutation(revoked, () => {
    if (++writeChecks === 2) throw new Error('test policy changed');
  }), /test policy changed/);
  assert.equal(writeChecks, 2);
  assert.equal(await a('STRLEN', string), '0');
  assert.equal((await driver.command(14, ['PING'])).value, 'PONG');
  await driver.close();
  passed('六类型与独立 TTL 操作按单项提交并回读，超 2^53 毫秒保真，更新返回 0、字段 TTL 与权限变更均覆盖');
}

async function testFailures(a) {
  stage = 'WATCH 后真实并发、键过期、EXEC 回执丢失与读取消';
  const watched = key('watch-conflict');
  const expiring = key('watch-expire');
  const stream = key('abort-stream');
  await seed(a, 14, watched, 'HSET', 'f', 'original', 'g', 'before');
  await seed(a, 14, expiring, 'SET', 'original');
  await seed(a, 14, stream, 'XADD', '*', 'v', 'before');

  await withProxy({
    command: 'WATCH',
    async afterReply() {
      assert.equal(await a('HSET', watched, 'g', 'concurrent'), '0');
    },
  }, async (proxy, driver) => {
    const plan = await driver.prepareMutation(14, watched, { kind: 'set-hash-field', field: makeBytes('f'), value: makeBytes('overwritten') });
    const result = await driver.commitMutation(plan);
    await proxy.waitForFault();
    assert.equal(result.status, 'conflict');
    assert.equal(proxy.trace.filter(entry => entry.command === 'EXEC').length, 1);
    assert.equal(decode(await a('HGET', watched, 'f')), 'original');
    assert.equal(decode(await a('HGET', watched, 'g')), 'concurrent');
    assert.equal((await driver.command(14, ['PING'])).value, 'PONG');
  });

  await withProxy({
    command: 'EXEC',
    beforeSend: () => until(async () => (await a('PTTL', expiring)) === '-2'),
  }, async (proxy, driver) => {
    assert.equal(await a('PEXPIRE', expiring, '1800'), '1');
    const plan = await driver.prepareMutation(14, expiring, { kind: 'set-string', before: makeBytes(await a('GET', expiring)), value: makeBytes('cannot revive') });
    assert.equal((await driver.commitMutation(plan)).status, 'conflict');
    await proxy.waitForFault();
    assert.equal(proxy.trace.filter(entry => entry.command === 'EXEC').length, 1);
    assert.equal(await a('EXISTS', expiring), '0');
  });

  await withProxy({ command: 'EXEC', dropReply: true }, async (proxy, driver) => {
    const plan = await driver.prepareMutation(14, stream, {
      kind: 'append-stream', fields: [{ field: makeBytes('v'), value: makeBytes('new') }],
    });
    assert.equal((await driver.commitMutation(plan)).status, 'unknown');
    await proxy.waitForFault();
    assert.equal(await a('XLEN', stream), '2');
    assert.equal(proxy.trace.filter(entry => entry.command === 'EXEC').length, 1);
    assert.equal(proxy.trace.filter(entry => entry.command === 'XADD').length, 1);
    await assert.rejects(() => driver.commitMutation(plan), { code: 'REDIS_STALE_PLAN' });
  });

  await withProxy({ command: 'XRANGE', holdReply: true }, async (proxy, driver) => {
    const reading = driver.read(14, stream);
    const verifiesStop = assert.rejects(reading, { code: 'REDIS_CANCELLED' });
    await proxy.waitForFault();
    const stopAt = performance.now();
    assert.equal(await driver.cancel(), true);
    await verifiesStop;
    assert.ok(performance.now() - stopAt < 2000);
    await until(() => proxy.openSockets() === 0);
    assert.equal(proxy.trace.filter(entry => entry.command === 'XRANGE').length, 1);
    await driver.connect();
    assert.equal((await driver.read(15, stream)).type, 'none');
    assert.equal((await driver.read(14, stream)).entries.length, 2);
  });
  passed('真实 WATCH 冲突和过期拒绝写入，丢 EXEC 回执只执行一次，取消销毁 socket 后按 DB 重新连接');
}

function checked(response) {
  assert.ok(response?.ok, response?.error ? `${response.error.code} ${response.error.message}` : '缺少 Redis IPC 回执');
  return response.data;
}

function ipc(page, method, ...args) {
  const encode = value => {
    if (value instanceof Uint8Array) return { e2eRedisBytes: [...value] };
    if (Array.isArray(value)) return value.map(encode);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
    return value;
  };
  return page.evaluate(async ([name, packed]) => {
    const unpack = value => {
      if (Array.isArray(value)) return value.map(unpack);
      if (value && typeof value === 'object') {
        if ('e2eRedisBytes' in value) return new Uint8Array(value.e2eRedisBytes);
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unpack(item)]));
      }
      return value;
    };
    const plain = value => {
      if (value instanceof Uint8Array) return [...value];
      if (Array.isArray(value)) return value.map(plain);
      if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
      return value;
    };
    return plain(await window.dbStudio[name](...unpack(packed)));
  }, [method, encode(args)]);
}

const waitForPreload = page => page.waitForFunction(
  () => window.dbStudioRuntime?.hasIpc === true && typeof window.dbStudio?.redisScan === 'function',
  undefined,
  { polling: 50, timeout: 6000 },
);
const denied = (result, code) => {
  assert.equal(result.ok, false);
  if (code) assert.equal(result.error?.code, code);
};

function testConfig(id, overrides = {}) {
  const defaults = defaultConnectionConfig();
  return defaultConnectionConfig({
    id, name: id, type: 'redis', ...endpoint, port: tlsPort, redisDb: 14, user: credentials.user, redisAuth: 'acl',
    promptEveryTime: true, readOnly: true, ssl: { ...defaults.ssl, enabled: true, caPath: resolve(caPath) }, ...overrides,
  });
}

async function installedModules() {
  return app.evaluate(({ app }) => {
    const { basename, sep } = process.getBuiltinModule('path');
    const modules = process.getBuiltinModule('module');
    const archive = app.getAppPath();
    const loaded = Object.keys(modules._cache).filter(file => file.includes(
      `${sep}node_modules${sep}@redis${sep}client${sep}`,
    ));
    return {
      packaged: basename(archive) === 'app.asar',
      loaded: loaded.length > 0,
      packedOnly: loaded.length > 0 && loaded.every(file => file.startsWith(archive + sep)),
    };
  });
}

async function openIndependentWindow() {
  const preload = join(installedApp ? resolve(installedApp, 'Contents/Resources/app.asar') : root,
    'apps/desktop/dist/preload/preload.cjs');
  const [window, id] = await Promise.all([
    app.waitForEvent('window'),
    app.evaluate(async ({ BrowserWindow }, preloadPath) => {
      const [main] = BrowserWindow.getAllWindows();
      const secondary = new BrowserWindow({
        show: false,
        webPreferences: {
          preload: preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
        },
      });
      await secondary.loadURL(main.webContents.getURL());
      return secondary.id;
    }, preload),
  ]);
  await waitForPreload(window);
  return { id, window };
}

const blockedCommands = [['CONFIG', 'GET', 'databases'], ['CONFIG', 'GET', '*'], ['CONFIG', 'SET']];

async function testIpc(page, independent, a, b, config, hash, set, textKey, stream) {
  stage = '真实 Electron IPC、一次性预演、跨窗口和只读权限';
  const save = () => ipc(page, 'connUpdate', { config, promptEveryTime: true }).then(checked);
  const target = { connId: config.id, db: 14 };
  for (const args of blockedCommands) {
    denied(await ipc(page, 'redisRunCommand', { ...target, args }), 'REDIS_INVALID_COMMAND');
  }
  const edit = { kind: 'set-hash-field', field: makeBytes('f'), value: makeBytes([0, 255, 0x3a]) };
  const scanOptions = { ...target, pattern: key('page:'), count: 1 };
  const scan = checked(await ipc(page, 'redisScan', scanOptions));
  assert.ok(scan.cursor && !/^\d+$/.test(scan.cursor));
  denied(await ipc(independent, 'redisScan', { ...scanOptions, cursor: scan.cursor }), 'SOURCE_CHANGED');
  denied(await ipc(page, 'redisScan', { ...scanOptions, db: 15, cursor: scan.cursor }), 'SOURCE_CHANGED');
  checked(await ipc(page, 'redisScan', { ...scanOptions, cursor: scan.cursor }));
  denied(await ipc(page, 'redisScan', { ...scanOptions, cursor: scan.cursor }), 'SOURCE_CHANGED');

  const firstString = checked(await ipc(page, 'redisRead', { ...target, key: textKey }));
  assert.ok(firstString.cursor && firstString.entries[0].value.length === REDIS_STRING_CHUNK_BYTES);
  denied(await ipc(independent, 'redisRead', { ...target, key: textKey, cursor: firstString.cursor }), 'SOURCE_CHANGED');
  const lastString = checked(await ipc(page, 'redisRead', { ...target, key: textKey, cursor: firstString.cursor }));
  assert.deepEqual(lastString.entries[0].value, [0xff]);
  const commands = ['SCAN', '0', 'MATCH', `${prefix}page:*`, 'COUNT', '1'];
  const command = checked(await ipc(page, 'redisRunCommand', { ...target, args: commands }));
  assert.equal(command.value[0], command.cursor);
  assert.ok(command.cursor && !/^\d+$/.test(command.cursor));
  const follow = [...commands];
  follow[1] = command.cursor;
  denied(await ipc(independent, 'redisRunCommand', { ...target, args: follow }), 'SOURCE_CHANGED');
  checked(await ipc(page, 'redisRunCommand', { ...target, args: follow }));
  denied(await ipc(page, 'redisRunCommand', { ...target, args: ['SET', hash, 'blocked'] }), 'REDIS_INVALID_COMMAND');
  denied(await ipc(page, 'redisPrepareMutation', { ...target, key: hash, edit }), 'READ_ONLY');
  assert.equal(decode(await a('HGET', hash, 'f')), 'ipc-before');

  config.readOnly = false;
  await save();
  const prepare = () => ipc(page, 'redisPrepareMutation', { ...target, key: hash, edit }).then(checked);
  const confirm = (page, preview, overrides) => ipc(page, 'redisConfirmMutation', { ...target, planId: preview.planId, ...overrides });
  const revoked = await prepare();
  config.readOnly = true;
  await save();
  denied(await confirm(page, revoked), 'READ_ONLY');
  config.readOnly = false;
  await save();
  denied(await confirm(page, revoked), 'SOURCE_CHANGED');
  assert.equal(decode(await a('HGET', hash, 'f')), 'ipc-before');

  const pending = await prepare();
  assert.equal(pending.environment.name, config.name);
  assert.deepEqual(pending.preview.before, [...makeBytes('ipc-before')]);
  assert.deepEqual(pending.preview.args, [[...hash], [102], [0, 255, 0x3a]]);
  assert.equal(pending.preview.expiresAtMs, Number(await a('PEXPIRETIME', hash)));
  denied(await confirm(independent, pending), 'SOURCE_CHANGED');
  denied(await confirm(page, pending, { db: 15 }), 'SOURCE_CHANGED');
  assert.deepEqual(checked(await confirm(page, pending)), { status: 'applied', reply: 0 });
  denied(await confirm(page, pending), 'SOURCE_CHANGED');
  assert.deepEqual(await a('HGET', hash, 'f'), Buffer.from([0, 255, 0x3a]));
  assert.equal(decode(await a('HGET', hash, 'g')), 'keep');
  assert.equal(decode(await b('HGET', hash, 'f')), 'other');
  assert.equal(await a('PEXPIRETIME', hash), String(pending.preview.expiresAtMs));

  const erase = checked(await ipc(page, 'redisPrepareMutation', {
    ...target, key: set, edit: { kind: 'remove-set-member', member: makeBytes('last') },
  }));
  assert.equal(erase.preview.removesKey, true);
  denied(await confirm(page, erase), 'VALIDATION');
  assert.equal(await a('EXISTS', set), '1');
  assert.equal(checked(await confirm(page, erase, { acknowledgeKeyRemoval: true })).status, 'applied');
  assert.equal(await a('EXISTS', set), '0');

  config.colorTag = 'red';
  await save();
  const production = checked(await ipc(page, 'redisPrepareMutation', {
    ...target, key: hash, edit: { ...edit, value: makeBytes('production-checked') },
  }));
  assert.equal(production.environment.production, true);
  denied(await confirm(page, production), 'VALIDATION');
  assert.deepEqual(await a('HGET', hash, 'f'), Buffer.from([0, 255, 0x3a]));
  assert.equal(checked(await confirm(page, production, { acknowledgeProduction: true })).status, 'applied');
  assert.equal(decode(await a('HGET', hash, 'f')), 'production-checked');

  const proxy = await redisFaultProxy(endpoint, { command: 'XRANGE', holdReply: true });
  proxies.add(proxy);
  try {
    const stoppable = testConfig('Redis cancellation fixture', {
      port: proxy.port, ssl: { ...config.ssl, enabled: false, caPath: null },
    });
    checked(await ipc(page, 'connCreate', { config: stoppable, promptEveryTime: true }));
    checked(await ipc(page, 'connConnect', stoppable.id, password));
    const operationId = randomUUID();
    const operation = { connId: stoppable.id, db: 14, operationId };
    const reading = ipc(page, 'redisRead', { ...operation, key: stream }).then(
      response => ({ response }),
      error => ({ error }),
    );
    await proxy.waitForFault();
    assert.equal(checked(await ipc(independent, 'redisCancel', { connId: operation.connId, operationId })), false);
    assert.equal(checked(await ipc(page, 'redisCancel', { connId: operation.connId, operationId: randomUUID() })), false);
    assert.equal(checked(await ipc(page, 'redisCancel', { connId: operation.connId, operationId })), true);
    const stopped = await reading;
    if (stopped.error) throw stopped.error;
    denied(stopped.response, 'REDIS_CANCELLED');
    assert.equal(proxy.trace.filter(entry => entry.command === 'XRANGE').length, 1);
    await until(() => proxy.openSockets() === 0);
    checked(await ipc(page, 'connConnect', stoppable.id, password));
    assert.equal(checked(await ipc(page, 'redisRead', { ...operation, db: 15, key: stream })).type, 'none');
    assert.equal(checked(await ipc(page, 'redisRead', { ...operation, key: stream })).entries.length, 1);
    checked(await ipc(page, 'connDisconnect', stoppable.id));
  } finally {
    proxies.delete(proxy);
    await proxy.close();
  }
  passed('真实 Electron IPC 的键与命令游标、预演和取消句柄绑定窗口与 DB，只读切换和最后成员确认均有独立回读');
}

async function captureWorkspace(page, pane) {
  mkdirSync(screenshotDir, { recursive: true });
  for (const [theme, background] of [['light', 'rgb(255, 255, 255)'], ['dark', 'rgb(21, 21, 23)']]) {
    await page.keyboard.press('Meta+,');
    const prefs = page.getByTestId('prefs-panel');
    await prefs.getByTestId(`prefs-theme-${theme}`).click();
    await page.keyboard.press('Escape');
    await prefs.waitFor({ state: 'hidden' });
    await page.mouse.move(1, 1);
    await page.waitForFunction(({ theme, background }) => document.documentElement.dataset.theme === theme &&
      getComputedStyle(document.body).backgroundColor === background, { theme, background });
    await pane.waitFor();
    assert.equal(await page.locator('input[type="password"]').count(), 0);
    await page.screenshot({ animations: 'disabled', path: join(screenshotDir, `redis-${theme}.png`) });
  }
}

async function testUi(page, a, b, config, hash, string) {
  stage = 'Redis 界面前缀搜索、草稿保护、命令预演和主题截图';
  await page.reload();
  await waitForPreload(page);
  const row = page.getByTestId(`tree-conn-${config.name}`);
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: '打开键浏览器', exact: true }).click();
  const pane = page.locator('[data-testid="pane-redis"]:visible');
  await pane.waitFor();
  const passwordPrompt = page.locator('input[type="password"]:visible');
  await passwordPrompt.waitFor();
  await passwordPrompt.fill(password);
  await passwordPrompt.press('Enter');
  await passwordPrompt.waitFor({ state: 'hidden' });
  const readyToScan = pane.locator('[data-testid="btn-redis-search"]:enabled');
  await readyToScan.waitFor();
  async function openKey(key, type) {
    await pane.getByTestId('input-redis-search').fill(decode(key));
    await pane.getByTestId('select-redis-type').selectOption(type);
    await readyToScan.click();
    const matching = pane.locator(`[data-testid="redis-key-row"][data-redis-key="${decode(key)}"]`);
    for (let pageIndex = 0; pageIndex < 200; pageIndex++) {
      await readyToScan.waitFor();
      if (await matching.isVisible()) break;
      const next = pane.getByTestId('btn-redis-next');
      assert.ok(await next.isEnabled(), 'Redis UI 扫描耗尽前必须找到授权前缀的键');
      await next.click();
    }
    await matching.click();
  }
  await openKey(hash, 'hash');
  const field = pane.locator('.redis-value-row').filter({ hasText: 'status' });
  await field.getByTestId('btn-redis-edit').click();
  const value = pane.getByTestId('input-redis-value');
  await value.fill('paid');
  await pane.getByTestId('btn-redis-search').click();
  const guard = page.getByTestId('confirm-dialog').filter({ hasText: '放弃 Redis 修改' });
  await guard.waitFor();
  await guard.getByTestId('confirm-cancel-btn').click();
  await guard.waitFor({ state: 'hidden' });
  assert.equal(await value.inputValue(), 'paid');
  assert.equal(decode(await a('HGET', hash, 'status')), 'open');

  await value.press('Meta+s');
  const preview = page.getByTestId('dialog-redis-preview');
  await preview.waitFor();
  const summary = await preview.innerText();
  for (const expected of ['HSET', 'DB 14', 'status', 'open', 'paid']) assert.ok(summary.includes(expected));
  const previewConnection = preview.getByTestId('redis-preview-connection');
  assert.equal(await previewConnection.textContent(), `连接 ${config.name}`);
  assert.equal(await previewConnection.getAttribute('title'), config.name);
  assert.equal(decode(await a('HGET', hash, 'status')), 'open');
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ animations: 'disabled', path: join(screenshotDir, 'redis-preview.png') });
  await preview.getByTestId('btn-redis-confirm').click();
  await preview.waitFor({ state: 'hidden' });
  await page.getByTestId('status-redis-result').filter({ hasText: /^已提交 HSET$/ }).waitFor();
  assert.equal(decode(await a('HGET', hash, 'status')), 'paid');
  assert.equal(decode(await a('HGET', hash, 'other')), 'keep');
  assert.equal(decode(await b('HGET', hash, 'status')), 'other-db');
  assert.equal(await a('PEXPIRETIME', hash), '9007199254740995');
  await captureWorkspace(page, pane);
  passed('真实 Electron 打开前缀 Hash，草稿取消保留，⌘S 展示预演，确认后跨库独立回读并保存浅深主题实际画面');

  stage = '真实 Redis String 编辑器拒绝分片混合原值，回读后可新建草稿';
  await openKey(string, 'string');
  const nextChunk = pane.getByTestId('btn-redis-next-value');
  await nextChunk.waitFor();
  const external = 'B'.repeat(REDIS_STRING_CHUNK_BYTES + 1);
  const mixed = 'A'.repeat(REDIS_STRING_CHUNK_BYTES) + 'B';
  const corrected = 'B'.repeat(REDIS_STRING_CHUNK_BYTES) + 'C';
  assert.equal(await a('SET', string, external, 'XX', 'KEEPTTL'), 'OK');
  await nextChunk.click();
  const editString = pane.getByTestId('btn-redis-edit').filter({ hasText: '编辑字符串' });
  await editString.click();
  assert.ok(await value.inputValue() === mixed, '测试必须先形成跨版本值');
  await value.fill(mixed.slice(0, -1) + 'C');
  await pane.getByTestId('btn-redis-preview').click();
  await pane.getByTestId('status-redis-error').filter({ hasText: '字符串原值已变化' }).waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await value.isDisabled(), true);
  assert.ok(decode(await a('GET', string)) === external, 'Redis 实库应保留外部修改的完整值');
  await pane.getByTestId('btn-redis-readback').click();
  await nextChunk.click();
  await pane.getByTestId('btn-redis-preview').click();
  await pane.getByTestId('status-redis-error').filter({ hasText: '字符串原值已变化' }).waitFor();
  assert.equal(await preview.count(), 0);
  await pane.getByTestId('btn-redis-readback').click();
  await nextChunk.click();
  await pane.getByRole('button', { name: '取消编辑', exact: true }).click();
  await editString.click();
  assert.ok(await value.inputValue() === external, '新草稿必须从完整回读结果开始');
  await value.fill(corrected);
  await pane.getByTestId('btn-redis-preview').click();
  await preview.getByTestId('btn-redis-confirm').click();
  await pane.getByTestId('status-redis-result').filter({ hasText: /^已提交 SET$/ }).waitFor();
  assert.ok(decode(await a('GET', string)) === corrected, '稳定读后只应改最后一个字节');
  assert.equal(await a('PEXPIRETIME', string), '9007199254740995');
  assert.equal(decode(await b('GET', string)), 'other-db');
  passed('真实界面拒绝 65,537 字节的混合草稿，回读不替换旧草稿基线，稳定回读可提交且保持 TTL 与另一 DB');
}

async function testRestrictedCatalog(page, config) {
  stage = 'Redis 受限账号目录、手填总数、手输编号与 CONFIG 拦截';
  const pane = page.locator('[data-testid="pane-redis"]:visible');
  await pane.getByTestId('status-redis-catalog').waitFor();
  const titleLines = await pane.locator('.native-data-title strong').evaluate(title => {
    const range = document.createRange();
    range.selectNodeContents(title);
    return range.getClientRects().length;
  });
  assert.equal(titleLines, 1, '长连接名应截断，键浏览器标题不得换行');
  const closeToast = page.getByTestId('toast').locator('.toast-close');
  if (await closeToast.isVisible()) await closeToast.click();
  await pane.locator('.redis-command summary').click();
  for (const args of blockedCommands) {
    await pane.getByTestId('input-redis-command').fill(args.join(' '));
    await pane.getByTestId('btn-redis-command').click();
    await pane.getByTestId('status-redis-error').filter({ hasText: '只读面板允许范围' }).waitFor();
    await closeToast.click();
    // 用一条合法命令清掉上一轮结果，避免连续拒绝时复用旧提示。
    await pane.getByTestId('input-redis-command').fill('PING');
    await pane.getByTestId('btn-redis-command').click();
    await pane.getByTestId('status-redis-command').filter({ hasText: 'PONG' }).waitFor();
    await pane.getByTestId('status-redis-error').waitFor({ state: 'detached' });
  }
  const nodes = page.locator('[data-node-key^="redis:Redis%20UI%20fixture:"]');
  const dbs = () => nodes.evaluateAll(items => items.map(el => Number(el.dataset.redisDb)));
  const form = page.locator('.connection-editor');
  const count = form.locator('[data-field="redisDbCount"] input');
  const save = form.getByRole('button', { name: '保存', exact: true });
  await pane.getByTestId('btn-redis-edit-count').click();
  for (const invalid of ['0', '-1', '1.5', '1025']) {
    await count.fill(invalid);
    assert.ok(await save.isDisabled(), '错误总数不能保存');
  }
  await count.fill('8');
  await save.click();
  await form.waitFor({ state: 'detached' });
  const current = async () => checked(await ipc(page, 'connList')).connections.find(c => c.id === config.id);
  assert.equal((await current()).redisDbCount, 8);
  await nodes.nth(7).waitFor({ state: 'attached' });
  const visible = await dbs();
  assert.deepEqual(visible, [0, 1, 2, 3, 4, 5, 6, 7]);
  await pane.getByTestId('btn-redis-edit-count').click();
  assert.equal(await count.inputValue(), '8');
  await count.fill('');
  await save.click();
  await form.waitFor({ state: 'detached' });
  assert.equal((await current()).redisDbCount, undefined);
  await nodes.nth(1).waitFor({ state: 'detached' });
  assert.deepEqual(await dbs(), [14]);
  await pane.getByTestId('input-redis-db').fill('15');
  await pane.getByTestId('btn-redis-open-db').click();
  await pane.locator('.native-data-identity').filter({ hasText: 'DB 15' }).waitFor();
  await nodes.nth(1).waitFor({ state: 'attached' });
  assert.deepEqual(await dbs(), [14, 15]);
  passed('受限账号拒绝 CONFIG，手填 8、清空和手输 DB 15 有效，面板与 IPC 禁止管理命令');
}

async function testElectron(a, b) {
  stage = '隔离 Electron 和 Redis 驱动按需加载检查';
  const ipcHash = key('workflow:ipc');
  const uiHash = key('workflow:ui');
  const uiString = key('workflow:string');
  const set = key('workflow:set');
  const textKey = key('workflow:binary');
  const stream = key('workflow:stream');
  await seed(a, 14, ipcHash, 'HSET', 'f', 'ipc-before', 'g', 'keep');
  await seed(b, 15, ipcHash, 'HSET', 'f', 'other');
  await seed(a, 14, uiHash, 'HSET', 'status', 'open', 'other', 'keep');
  await seed(b, 15, uiHash, 'HSET', 'status', 'other-db');
  await seed(a, 14, uiString, 'SET', 'A'.repeat(REDIS_STRING_CHUNK_BYTES + 1));
  await seed(b, 15, uiString, 'SET', 'other-db');
  await seed(a, 14, set, 'SADD', 'last');
  await seed(a, 14, textKey, 'SET', Buffer.alloc(REDIS_STRING_CHUNK_BYTES + 1, 0xff));
  await seed(a, 14, stream, 'XADD', '*', 'v', 'value');
  assert.equal(await a('PEXPIREAT', ipcHash, String(Date.now() + 180_000)), '1');
  assert.equal(await a('PEXPIREAT', uiHash, '9007199254740995'), '1');
  assert.equal(await a('PEXPIREAT', uiString, '9007199254740995'), '1');

  const chromium = join(profile, 'chromium');
  const appData = join(profile, 'app-data');
  mkdirSync(chromium);
  mkdirSync(appData);
  const env = { ...process.env, DB_STUDIO_E2E_USER_DATA: appData, DB_STUDIO_NO_SINGLE_LOCK: '1', NODE_ENV: 'production' };
  for (const name of ['DB_STUDIO_REDIS_PASSWORD', 'DB_STUDIO_DEV_URL', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_DEBUG']) {
    delete env[name];
  }
  app = await electron.launch({
    executablePath, args: ['--no-sandbox', `--user-data-dir=${chromium}`, ...(installedApp ? [] : [appMain])],
    env, timeout: 20_000,
  });
  const page = await app.firstWindow();
  page.setDefaultTimeout(10_000);
  await waitForPreload(page);
  const before = await installedModules();
  assert.equal(before.loaded, false, 'Redis 客户端不可随 Electron 首屏加载');
  if (installedApp) assert.equal(before.packaged, true);

  const config = testConfig('Redis IPC fixture');
  const uiConfig = testConfig('Redis UI fixture', { name: `Redis 界面测试连接 ${'长名'.repeat(32)}`, readOnly: false });
  const result = checked(await ipc(page, 'connTest', { config, password, promptEveryTime: true }));
  assert.equal(result.ok, true, result.message ?? 'Redis TLS 测试连接失败');
  assert.equal(result.serverVersion, '7.4.12');
  const saved = checked(await ipc(page, 'connCreate', { config, promptEveryTime: true }));
  assert.ok(!saved.passwordEnc && saved.promptEveryTime, '每次询问的 Redis 凭据不得落盘');
  checked(await ipc(page, 'connCreate', { config: uiConfig, promptEveryTime: true }));
  const connection = checked(await ipc(page, 'connConnect', config.id, password));
  assert.equal(connection.redisDb, 14);
  assert.deepEqual(connection.redisCatalog, { reason: 'denied' });
  assert.deepEqual(checked(await ipc(page, 'connConnect', config.id, password)).redisCatalog, connection.redisCatalog);
  if (process.env.DB_STUDIO_E2E_KEYCHAIN === '1') {
    const id = 'redis-saved';
    const stored = checked(await ipc(page, 'connCreate', { config: { ...config, id, name: id, promptEveryTime: false }, password }));
    assert.ok(stored.passwordEnc === '' && !stored.promptEveryTime);
    assert.ok(checked(await ipc(page, 'connTest', { config: stored })).ok);
    for (let i = 0; i < 2; i++) {
      assert.equal(checked(await ipc(page, 'connConnect', id)).redisDb, 14);
      checked(await ipc(page, 'connDisconnect', id));
    }
    checked(await ipc(page, 'connDelete', id));
    passed('加密保存后测试及两次连接均不再传入 Redis 密码');
  }
  const after = await installedModules();
  assert.equal(after.loaded, true);
  if (installedApp) assert.equal(after.packedOnly, true, '安装包 Redis 客户端需从本应用归档加载');
  passed(installedApp ? '隔离应用首屏未载入 Redis 客户端，TLS 实连按需从本应用归档加载' : '源码 Electron 首屏未载入 Redis 客户端，真实 TLS 建连后按需加载');

  const other = await openIndependentWindow();
  try {
    await testIpc(page, other.window, a, b, config, ipcHash, set, textKey, stream);
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), other.id);
  }
  await page.bringToFront();
  await testUi(page, a, b, uiConfig, uiHash, uiString);
  await testRestrictedCatalog(page, uiConfig);
}

async function releaseKeys() {
  if (!holdsLease) return;
  const a = await rawClient(14);
  const b = await rawClient(15);
  const owner = await a('GET', lease);
  assert.ok(owner && decode(owner) === leaseValue, '无法确认 Redis fixture 所有权，未触及数据');
  const errors = [];
  for (const [db, run] of [[15, b], [14, a]]) {
    const names = [...owned.get(db).values()].filter(name => !name.equals(lease));
    for (let offset = 0; offset < names.length; offset += REDIS_PAGE_ITEMS) {
      const batch = names.slice(offset, offset + REDIS_PAGE_ITEMS);
      const outcomes = await Promise.allSettled(batch.map(name => {
        namespace(name);
        return run('DEL', name);
      }));
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') errors.push(outcome.reason);
        else if (outcome.value !== '0' && outcome.value !== '1') errors.push(new Error('精确删除回执无效'));
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Redis 精确清理失败，保留所有权标记');
  assert.deepEqual(await readAllKeys(b, `${prefix}*`), []);
  assert.deepEqual(await readAllKeys(a, `${prefix}*`), [lease], '发现未登记的同前缀数据，保留所有权标记');
  assert.equal(await a('DEL', lease), '1');
  assert.deepEqual(await readAllKeys(a, `${prefix}*`), []);
  console.log(`Redis DB 14 登记 ${owned.get(14).size} 个键、DB 15 登记 ${owned.get(15).size} 个键，精确清理后均无本轮残留`);
}

let failure;
const cleanup = [];
try {
  const a = await rawClient(14);
  const b = await rawClient(15, true);
  for (const [db, run] of [[14, a], [15, b]]) {
    assert.deepEqual(await readAllKeys(run, `${prefix}*`), [], `DB ${db} 已存在同前缀键，请人工核对归属`);
  }
  assert.equal(await a('SET', lease, leaseValue, 'NX'), 'OK', 'Redis 测试前缀已被占用');
  holdsLease = true;
  register(14, lease);
  await testConnections();
  await testPages(a, b);
  await testMutations(a, b);
  await testFailures(a);
  await testElectron(a, b);
} catch (error) {
  failure = error;
} finally {
  if (app) {
    try { await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(window => window.destroy())); }
    catch (error) { cleanup.push(error); }
    try { await app.close(); } catch (error) { cleanup.push(error); }
  }
  for (const driver of drivers) {
    try { await driver.close(); } catch (error) { cleanup.push(error); }
  }
  for (const proxy of proxies) {
    try { await proxy.close(); } catch (error) { cleanup.push(error); }
  }
  try { await releaseKeys(); } catch (error) { cleanup.push(error); }
  for (const client of readers) {
    try { if (client.isOpen) client.destroy(); } catch (error) { cleanup.push(error); }
  }
  try { rmSync(profile, { recursive: true, force: true }); } catch (error) { cleanup.push(error); }
}
if (failure || cleanup.length) {
  const errors = [failure, ...cleanup].filter(Boolean).map(error => {
    const message = String(error?.message ?? error).replaceAll(password, '[隐藏凭据]').replaceAll(wrongPassword, '[隐藏凭据]');
    const location = String(error?.stack ?? '').match(/e2e-redis(?:-proxy)?\.mjs:\d+:\d+/)?.[0];
    return location ? `${location} ${message}` : message;
  });
  console.error(`❌ Redis 真库验收失败（${stage}）`, errors.join(' / '));
  process.exitCode = 1;
} else {
  console.log(`通过 ${checks} 项 Redis 真库场景，清理完成`);
}
