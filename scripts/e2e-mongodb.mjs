import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { BSON, Binary, Decimal128, Long, MongoClient, ObjectId } from 'mongodb';
import { _electron as electron } from 'playwright-core';
import { defaultConnectionConfig } from '../packages/core-connection/src/index.ts';
import { ColumnarReader } from '../packages/core-ipc-codec/src/index.ts';
import { MongoDriver } from '../packages/core-driver-mongodb/src/index.ts';
import { MONGO_BSON_TYPES, MONGO_PAGE_DOCUMENTS } from '../packages/core-driver-mongodb/src/protocol.ts';
import { detectSkip } from './verify-status.mjs';

const suffix = process.env.DB_STUDIO_E2E_SUFFIX;
const adminPassword = process.env.DB_STUDIO_MONGO_PASSWORD;
const caFile = process.env.DB_STUDIO_MONGO_CA;
const root = resolve(import.meta.dirname, '..');
const installedApp = process.env.DB_STUDIO_MONGO_INSTALLED_APP;
const appMain = join(root, 'apps/desktop/dist/main/main.cjs');
const executablePath = installedApp
  ? resolve(installedApp, 'Contents/MacOS/DB Studio')
  : join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');

if (suffix && !/^[a-f0-9]{10}$/.test(suffix)) {
  console.error('DB_STUDIO_E2E_SUFFIX 必须是已核对的 10 位小写十六进制值');
  process.exit(1);
}
if (!suffix || !adminPassword || !caFile) skip('缺少本轮 fixture 后缀、授权凭据或 CA');
if (!existsSync(executablePath) || (!installedApp && !existsSync(appMain))) {
  if (!installedApp) skip('缺少本轮桌面构建');
  console.error('指定的 MongoDB 验收候选应用缺少可执行文件');
  process.exit(1);
}

const host = '127.0.0.1';
const database = `dbs_mongo_${suffix}`;
const alternateDatabase = `${database}_b`;
const databases = [database, alternateDatabase];
const user = `${database}_role`;
const password = randomBytes(24).toString('hex');
const wrongPassword = randomBytes(20).toString('hex');
const owner = randomUUID();
const marker = '__dbstudio_e2e_owner';
const records = 'records';
const uiCollection = 'ui_documents';
const idText = '64b000000000000000000042';
const id = new ObjectId(idText);
const longText = '9007199254740997';
const decimalText = '12345678901234567890.12345678901234';
const timestamp = new Date('2026-12-15T02:03:04.567Z');
const samples = MONGO_PAGE_DOCUMENTS * 2 + 5;
const clients = [];
const drivers = [];
const fixtures = [
  { port: 37017, role: 'standalone', owned: new Set(), userCreated: false },
  { port: 37018, role: 'primary', owned: new Set(), userCreated: false },
];
const runRoot = join(root, '.tmp/mongo-stage3/e2e');
const screenshotDir = resolve(process.env.DB_STUDIO_SCREENSHOT_DIR ?? join(runRoot, `screenshots-${suffix}`));
let profile;
let caPath;
let ca;
let app;
let stage = '核对 MongoDB 本地测试实例';
let checks = 0;

function skip(reason) {
  const message = '⏭ 跳过 MongoDB 真库验证：' + reason;
  assert.ok(detectSkip(message));
  console.log(message);
  process.exit(0);
}

function pass(label) {
  checks++;
  console.log('✅ ' + label);
}

function target(db, collection = records, kind = 'collection') {
  assert.ok(databases.includes(db), 'MongoDB 业务请求超出授权库');
  return { database: db, collection, kind };
}

function clientFor(fixture, auth, { tls = true } = {}) {
  assert.ok(fixtures.includes(fixture), 'MongoDB 目标超出授权端口');
  const client = new MongoClient(`mongodb://${host}:${fixture.port}/`, {
    ...auth, ...(tls ? { tls: true, ca } : {}),
    directConnection: true, retryReads: false, retryWrites: false, maxPoolSize: 2,
    connectTimeoutMS: 3000, serverSelectionTimeoutMS: 3000, socketTimeoutMS: 5000, promoteValues: false,
  });
  clients.push(client);
  return client;
}

function fixtureCollection(client, db, name = records) {
  assert.ok(databases.includes(db), 'MongoDB fixture 数据超出授权库');
  return client.db(db).collection(name);
}

function canonical(document) {
  return BSON.EJSON.serialize(document, { relaxed: false });
}

async function preflight(fixture) {
  const auth = { auth: { username: 'dbstudio_admin', password: adminPassword }, authSource: 'admin' };
  fixture.admin = clientFor(fixture, auth);
  const admin = fixture.admin.db('admin');
  const hello = await admin.command({ hello: 1 });
  assert.equal(hello.isWritablePrimary, true, 'MongoDB 目标须可写');
  assert.equal(hello.msg, undefined, '测试目标不可为 mongos');
  assert.equal(hello.setName, fixture.role === 'primary' ? 'dbstudio' : undefined, 'MongoDB 测试拓扑不匹配');
  assert.equal((await admin.command({ buildInfo: 1 })).version, '8.0.40', 'MongoDB 测试版本不匹配');
  const listed = await admin.command({ listDatabases: 1, nameOnly: true, filter: { name: { $in: databases } } });
  assert.deepEqual(listed.databases, [], '测试库与既有数据库重名');
  fixture.topologyId = hello.topologyVersion.processId;
  const accountCheck = await fixture.admin.db(database).command({ usersInfo: { user, db: database } });
  assert.equal(accountCheck.users.length, 0, '测试账号已存在');
}

async function reserve(fixture) {
  for (const name of databases) {
    const db = fixture.admin.db(name);
    assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), [], '测试库已经被占用');
    await db.createCollection(marker);
    fixture.owned.add(name);
    await db.collection(marker).insertOne({ _id: owner });
    assert.ok(await db.collection(marker).findOne({ _id: owner }), '缺少测试库所有权标记');
  }
  await fixture.admin.db(database).command({
    createUser: user, pwd: password, customData: { owner },
    roles: databases.map(db => ({ role: 'readWrite', db })),
  });
  fixture.userCreated = true;
  fixture.reader = clientFor(fixture, { auth: { username: user, password }, authSource: database });
  await fixture.reader.connect();
}

async function seed(fixture) {
  const a = fixture.admin.db(database);
  const b = fixture.admin.db(alternateDatabase);
  await a.collection(records).insertMany([
    {
      _id: id, state: 'open', keep: 'preserve', delivery: { city: '杭州', zip: '310000' },
      big: Long.fromString(longText), price: Decimal128.fromString(decimalText), when: timestamp,
      bytes: new Binary(Uint8Array.of(0, 255, 1), 0x80), emptyBytes: new Binary(new Uint8Array(), 0x80),
      mixed: null, blank: '', emptyObject: {}, emptyArray: [],
      items: [{ code: 'a', qty: 3 }, { code: 'b', qty: 3 }],
    },
    { _id: idText, state: 'same-shape-string', mixed: '' },
  ]);
  await b.collection(records).insertOne({ _id: id, state: 'other-database' });
  await a.collection(records).createIndex({ state: 1 }, { name: 'state_1' });
  await a.createCollection('empty');
  await a.createCollection('active_view', { viewOn: records, pipeline: [{ $match: { state: 'open' } }] });
  await a.collection('pages').insertMany(Array.from({ length: samples }, (_, seq) => ({ _id: seq, group: seq % 2, seq })));
  await a.collection(uiCollection).insertMany([
    { _id: id, state: 'open', keep: 'preserve', big: Long.fromString(longText) },
    { _id: 'unique-state-control', state: 'duplicate' },
  ]);
  await a.collection(uiCollection).createIndex({ state: 1 }, { unique: true });
  await b.collection(uiCollection).insertOne({ _id: id, state: 'other-database', keep: 'alternate' });
}

function driverFor(fixture, overrides = {}) {
  const driver = new MongoDriver({
    host, port: fixture.port, user, password, authSource: database, database,
    mongoAuth: 'password', ssl: { ca }, connectTimeoutMs: 4000, commandTimeoutMs: 5000, ...overrides,
  });
  drivers.push(driver);
  return driver;
}

async function testConnections(fixture) {
  stage = `认证与 TLS（${fixture.role}）`;
  const driver = driverFor(fixture);
  const handshake = await driver.connect();
  assert.equal(handshake.mongoRole, fixture.role);
  assert.equal(handshake.serverVersion, '8.0.40');
  assert.deepEqual(new Set(await driver.listDatabases()), new Set(databases));
  const wrong = driverFor(fixture, { password: wrongPassword });
  await assert.rejects(() => wrong.connect(), { code: 'MONGO_AUTHENTICATION_FAILED' });
  const wrongAuthSource = driverFor(fixture, { authSource: alternateDatabase });
  await assert.rejects(() => wrongAuthSource.connect(), { code: 'MONGO_AUTHENTICATION_FAILED' });
  const noTrust = driverFor(fixture, { ssl: {} });
  await assert.rejects(() => noTrust.connect(), { code: 'MONGO_TLS_CERTIFICATE' });
  assert.ok(!wrong.connected && !wrongAuthSource.connected && !noTrust.connected);
  const plaintext = driverFor(fixture, { ssl: false });
  assert.equal((await plaintext.connect()).mongoRole, fixture.role);
  await plaintext.close();
  pass(`${fixture.role} 受限账号仅列出两个授权库，明文与校验 CA 的 TLS 均接入，错误凭据、认证库及未受信证书均拒绝`);
  return driver;
}

async function selected(driver, ref, filter, options = {}) {
  const page = await driver.query(ref, { filter: JSON.stringify(filter), ...options });
  assert.equal(page.rows.length, 1, '指定过滤器须精确匹配一条文档');
  assert.ok(page.rows[0].token, '缺少文档令牌');
  return { page, row: page.rows[0].token, detail: await driver.readDocument(ref, page.rows[0].token) };
}

async function testReads(driver, fixture) {
  stage = `元数据、BSON、受限查询与游标（${fixture.role}）`;
  const ref = target(database);
  const refs = await driver.listCollections(database);
  assert.ok(refs.some(x => x.collection === 'active_view' && x.kind === 'view'));
  assert.ok(refs.some(x => x.collection === 'empty' && x.kind === 'collection'));
  assert.ok((await driver.listIndexes(ref)).some(x => x.name === 'state_1' && x.key[0].path === 'state'));
  const empty = await driver.query(target(database, 'empty'));
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.cursor, null);
  assert.equal((await driver.query(target(database, 'active_view', 'view'))).editable, false);

  const objectFilter = { _id: { $oid: idText } };
  const { detail } = await selected(driver, ref, objectFilter);
  const original = await fixtureCollection(fixture.reader, database).findOne({ _id: id });
  assert.deepEqual(JSON.parse(detail.canonical), canonical(original));
  const bson = JSON.parse(detail.canonical);
  assert.deepEqual(bson._id, { $oid: idText });
  assert.deepEqual(bson.big, { $numberLong: longText });
  assert.deepEqual(bson.price, { $numberDecimal: decimalText });
  assert.deepEqual(bson.when, { $date: { $numberLong: String(timestamp.getTime()) } });
  assert.deepEqual(bson.bytes, { $binary: { base64: 'AP8B', subType: '80' } });
  assert.deepEqual(bson.emptyBytes, { $binary: { base64: '', subType: '80' } });
  assert.deepEqual([bson.mixed, bson.blank, bson.emptyObject, bson.emptyArray], [null, '', {}, []]);
  assert.equal(JSON.parse((await selected(driver, ref, { _id: idText })).detail.canonical).state, 'same-shape-string');
  assert.equal(JSON.parse((await selected(driver, target(alternateDatabase), objectFilter)).detail.canonical).state, 'other-database');

  const mixed = await driver.query(ref, { paths: ['mixed', 'blank'], sort: '{"_id":1}' });
  const mixedColumn = mixed.payload.columns.findIndex(col => col.name === 'mixed');
  const blankColumn = mixed.payload.columns.findIndex(col => col.name === 'blank');
  assert.ok(mixedColumn >= 0 && blankColumn >= 0);
  assert.deepEqual([...mixed.types[mixedColumn]].map(code => MONGO_BSON_TYPES[code]), ['string', 'null']);
  assert.equal(mixed.missing[blankColumn][0], 1, '首条的缺失字段不能与次条空串混淆');

  const projection = await selected(driver, ref, objectFilter, { projection: '{"_id":0,"state":1}' });
  assert.equal(projection.page.editable, false);
  assert.deepEqual(JSON.parse(projection.detail.canonical), { state: 'open' });
  const aggregate = await driver.query(ref, { pipeline: '[{"$match":{"state":"open"}},{"$group":{"_id":null,"count":{"$sum":1}}}]' });
  assert.equal(aggregate.rows.length, 1);
  assert.equal(aggregate.editable, false);
  const aggregateDetail = await driver.readDocument(ref, aggregate.rows[0].token);
  assert.deepEqual(JSON.parse(aggregateDetail.canonical), { _id: null, count: { $numberInt: '1' } });
  for (const invalid of [
    { filter: '{"$where":"return true"}' }, { filter: 'ObjectId("64b000000000000000000042")' },
    { filter: '{"state":{"$eq":{"$function":{"body":"bad"}}}}' }, { sort: '{"state":2}' },
    { pipeline: '[{"$out":"forbidden"}]' }, { pipeline: '[{"$merge":"forbidden"}]' },
    { pipeline: '[{"$facet":{"x":[{"$out":"forbidden"}]}}]' },
  ]) await assert.rejects(() => driver.query(ref, invalid), { code: 'MONGO_INVALID_INPUT' });
  assert.equal(await fixtureCollection(fixture.reader, database, 'forbidden').countDocuments({}), 0);
  assert.equal((await driver.query(ref, { filter: '{"state":"open"}' })).rows.length, 1);

  const pagesRef = target(database, 'pages');
  const fields = Array.from({ length: 33 }, (_, index) => `f${index + 1}`);
  const allowed = fields.slice(0, 31);
  for (const [paths, expected] of [[allowed, ['_id', ...allowed]], [[...allowed, '_id'], [...allowed, '_id']],
    [[...allowed, allowed[0]], ['_id', ...allowed]]]) {
    const result = await driver.query(pagesRef, { filter: '{"_id":0}', paths });
    assert.deepEqual(result.payload.columns.map(({ name }) => name), expected);
  }
  for (const paths of [fields.slice(0, 32), fields]) {
    await assert.rejects(() => driver.query(pagesRef, { paths }), { code: 'MONGO_INVALID_INPUT' });
  }
  const seen = [];
  let page = await driver.query(pagesRef, { sort: '{"group":1}', paths: ['seq'] });
  assert.equal(page.sampleSize, MONGO_PAGE_DOCUMENTS);
  assert.equal(page.rows.length, MONGO_PAGE_DOCUMENTS);
  for (let pageNumber = 0; pageNumber < 3; pageNumber++) {
    const reader = new ColumnarReader(page.payload);
    const seqColumn = page.payload.columns.findIndex(col => col.name === 'seq');
    assert.ok(seqColumn >= 0);
    for (let row = 0; row < reader.rowCount; row++) seen.push(Number(reader.decodeCell(row, seqColumn)));
    if (page.cursor === null) break;
    page = await driver.nextPage(page.cursor);
  }
  const ascending = Array.from({ length: samples }, (_, index) => index);
  assert.deepEqual(seen, [...ascending.filter(seq => seq % 2 === 0), ...ascending.filter(seq => seq % 2 === 1)]);
  assert.equal(page.cursor, null);
  const opened = await driver.query(pagesRef, {});
  assert.ok(opened.cursor);
  await driver.closeCursor(opened.cursor);
  await assert.rejects(() => driver.nextPage(opened.cursor), { code: 'MONGO_STALE_CURSOR' });
  pass(`${fixture.role} 同名集合、视图、空集、BSON 保真、稳定多页、游标关闭、只读投影与聚合及 MQL 反例通过`);
}

async function testWrites(driver, fixture) {
  stage = `最小写入及并发冲突（${fixture.role}）`;
  const ref = target(database);
  const reader = fixtureCollection(fixture.reader, database);
  const objectFilter = { _id: { $oid: idText } };
  const before = canonical(await reader.findOne({ _id: id }));
  const prepare = async (path, value) => {
    const { row, detail } = await selected(driver, ref, objectFilter);
    assert.equal(detail.editable, true);
    return driver.prepareMutation(ref, row, [{ path, value }], detail.token);
  };
  const plan = await prepare(['delivery', 'city'], '"上海"');
  assert.equal(plan.preview.operation, 'updateOne');
  assert.deepEqual(JSON.parse(plan.preview.update), { $set: { 'delivery.city': '上海' } });
  assert.equal(JSON.parse(plan.preview.options).upsert, false);
  assert.deepEqual(canonical(await reader.findOne({ _id: id })), before, '预演不应写库');
  const result = await driver.applyMutation(plan);
  assert.deepEqual([result.status, result.acknowledged, result.matchedCount, result.modifiedCount], ['applied', true, 1, 1]);
  const after = canonical(await reader.findOne({ _id: id }));
  assert.deepEqual(after, { ...before, delivery: { ...before.delivery, city: '上海' } });
  assert.deepEqual(JSON.parse(result.document.canonical), after);
  assert.equal((await fixtureCollection(fixture.reader, alternateDatabase).findOne({ _id: id })).state, 'other-database');
  await assert.rejects(() => driver.applyMutation(plan), { code: 'MONGO_STALE_PLAN' });
  const unchanged = await driver.applyMutation(await prepare(['delivery', 'city'], '"上海"'));
  assert.deepEqual([unchanged.status, unchanged.matchedCount, unchanged.modifiedCount], ['applied', 1, 0]);

  const concurrent = await prepare(['state'], '"stale-write"');
  assert.equal((await reader.updateOne({ _id: id }, { $set: { state: 'concurrent' } }, { promoteValues: true })).modifiedCount, 1);
  assert.equal((await driver.applyMutation(concurrent)).status, 'conflict');
  assert.equal((await reader.findOne({ _id: id })).state, 'concurrent');
  const shape = await prepare(['items', '0', 'qty'], '{"$numberInt":"4"}');
  const { items } = await reader.findOne({ _id: id });
  const moved = [...items].reverse();
  assert.equal((await reader.updateOne({ _id: id }, { $set: { items: moved } }, { promoteValues: true })).modifiedCount, 1);
  assert.equal((await driver.applyMutation(shape)).status, 'conflict');
  assert.deepEqual(canonical((await reader.findOne({ _id: id })).items), canonical(moved));
  pass(`${fixture.role} 预演无副作用，最小 updateOne 与回读、重复确认、零修改、字段并发及数组移动通过`);
}

// 仅对本轮回环 MongoDB fixture 暂扣一份已到达的 getMore 回执，用真实服务端游标验证取消。
async function holdGetMore(fixture) {
  const sockets = new Set();
  const getMore = [];
  const kills = [];
  let armed = false;
  let held;
  let failure;
  let delivered;
  const intercepted = new Promise(resolve => { delivered = resolve; });

  function frames(socket, read) {
    let pending = Buffer.alloc(0);
    socket.on('data', chunk => {
      pending = Buffer.concat([pending, chunk]);
      try {
        while (pending.length >= 16) {
          const size = pending.readInt32LE(0);
          assert.ok(size >= 16 && size <= 48 * 1024 * 1024);
          if (pending.length < size) break;
          const message = pending.subarray(0, size);
          pending = pending.subarray(size);
          read(message);
        }
      } catch (error) {
        failure ??= error;
        socket.destroy();
      }
    });
  }

  assert.ok(fixtures.includes(fixture));
  const server = createServer(peer => {
    const upstream = createConnection({ host, port: fixture.port });
    const pair = [peer, upstream];
    for (const socket of pair) {
      const other = socket === peer ? upstream : peer;
      sockets.add(socket);
      socket.on('error', () => other.destroy());
      socket.once('close', () => {
        sockets.delete(socket);
        other.destroy();
      });
    }
    let heldRequestId;
    frames(peer, message => {
      // OP_MSG 首段为 BSON 命令体。初始 OP_QUERY 握手仅转发，不读取其中的认证材料。
      if (message.readInt32LE(12) === 2013 && message[20] === 0) {
        const document = message.subarray(21, 21 + message.readInt32LE(21));
        const command = document.subarray(5, document.indexOf(0, 5)).toString('ascii');
        if (command === 'getMore' || command === 'killCursors') {
          const data = BSON.deserialize(document, { promoteValues: false });
          if (data.$db === database && (data.collection === 'pages' || data.killCursors === 'pages')) {
            if (command === 'killCursors') kills.push(...data.cursors.map(cursor => cursor.toString()));
            if (command === 'getMore') {
              getMore.push(data.getMore.toString());
              if (armed && !held) {
                held = data.getMore.toString();
                heldRequestId = message.readInt32LE(4);
              }
            }
          }
        }
      }
      if (!upstream.destroyed) upstream.write(message);
    });
    frames(upstream, message => {
      if (heldRequestId === message.readInt32LE(8)) delivered();
      else if (!peer.destroyed) peer.write(message);
    });
  });
  server.listen(0, host);
  await once(server, 'listening');
  return {
    port: server.address().port, getMore, kills,
    arm() { armed = true; },
    async waitForResponse() {
      await Promise.race([intercepted, pause(4000, undefined, { ref: false }).then(() => {
        throw new Error('未拦截到已到达的真实 getMore 回执');
      })]);
      return held;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (failure) throw failure;
    },
  };
}

async function testCancellation(fixture) {
  stage = `在途读取消与真实服务端游标收尾（${fixture.role}）`;
  const proxy = await holdGetMore(fixture);
  const driver = driverFor(fixture, { port: proxy.port, ssl: false });
  try {
    await driver.connect();
    const ref = target(database, 'pages');
    const first = await driver.query(ref);
    assert.ok(first.cursor, '必须取得可继续读取的真实游标');
    proxy.arm();
    const next = driver.nextPage(first.cursor);
    const rejected = assert.rejects(next, { code: 'MONGO_CANCELLED' });
    const serverCursor = await Promise.race([
      proxy.waitForResponse(),
      rejected.then(() => { throw new Error('取消前读取已提前结束'); }),
    ]);
    const commandCount = proxy.getMore.length;
    assert.equal(await driver.cancel(), true);
    await rejected;
    await assert.rejects(() => driver.nextPage(first.cursor), { code: 'MONGO_STALE_CURSOR' });
    assert.equal(proxy.getMore.length, commandCount, '停止后不应继续读取或自动重试');
    assert.ok(proxy.kills.includes(serverCursor), '驱动需真正关闭已中止的服务端游标');
    const remaining = await fixture.admin.db('admin').aggregate([
      { $currentOp: { allUsers: true, idleCursors: true, idleConnections: false } },
      { $match: { ns: `${database}.pages`, 'cursor.cursorId': Long.fromString(serverCursor) } },
    ], { maxTimeMS: 2500 }).toArray();
    assert.deepEqual(remaining, []);
    assert.equal((await driver.query(ref, { filter: '{"seq":1}' })).rows.length, 1);
  } finally {
    try { await driver.close(); } finally { await proxy.close(); }
  }
  pass(`${fixture.role} 取消截住真实 getMore，服务端游标关闭，停止后无后续批次，原连接仍可读取`);
}

function ipc(page, method, ...args) {
  return page.evaluate(async ([name, params]) => {
    const result = await window.dbStudio[name](...params);
    if (result?.ok && result.data?.payload?.buffers) {
      // Playwright 的求值序列化不保留 ArrayBuffer。通过实际预加载桥后在渲染器内核对类型。
      const payload = result.data.payload;
      result.data = {
        ...result.data,
        payload: {
          rowCount: payload.rowCount,
          columns: payload.columns,
          bufferCounts: payload.bufferCounts,
          binary: payload.buffers.every(buffer => buffer instanceof ArrayBuffer),
        },
      };
    }
    return result;
  }, [method, args]);
}

function checked(result) {
  assert.ok(result?.ok, `MongoDB IPC 请求失败（${safeCode(result?.error?.code)}）`);
  return result.data;
}

function denied(result, expected) {
  assert.equal(result?.ok, false, 'MongoDB IPC 应拒绝该请求');
  assert.equal(result.error.code, expected);
}

function safeCode(code) {
  if (typeof code === 'number') return String(code);
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) && code.length <= 60 ? code : '无错误码';
}

function waitForPreload(page) {
  page.setDefaultTimeout(10_000);
  return page.waitForFunction(() => window.dbStudioRuntime?.hasIpc === true &&
    typeof window.dbStudio?.mongoQuery === 'function', undefined, { timeout: 10_000 });
}

function testConfig(fixture, name) {
  const { ssl } = defaultConnectionConfig();
  return defaultConnectionConfig({
    id: randomUUID(), name, type: 'mongodb', host, port: fixture.port, user, mongoAuth: 'password',
    mongoAuthSource: database, defaultDatabase: database, promptEveryTime: true,
    ssl: { ...ssl, enabled: true, rejectUnauthorized: true, caPath }, readOnly: false,
  });
}

async function loadedModules() {
  return app.evaluate(({ app }) => {
    const { basename, sep } = process.getBuiltinModule('path');
    const archive = app.getAppPath();
    const { _cache } = process.getBuiltinModule('module');
    const mongo = Object.keys(_cache).filter(path => path.includes(`${sep}node_modules${sep}mongodb${sep}`));
    return {
      packaged: basename(archive) === 'app.asar',
      loaded: mongo.length > 0,
      packedOnly: mongo.length > 0 && mongo.every(path => path.startsWith(archive + sep)),
    };
  });
}

async function testIpc(page, secondary, fixture, config) {
  const req = { connId: config.id, workspaceId: randomUUID(), target: target(database) };
  assert.deepEqual(new Set(checked(await ipc(page, 'mongoListDatabases', { connId: config.id }))), new Set(databases));
  denied(await ipc(page, 'mongoQuery', { ...req, options: {}, command: 'dropDatabase' }), 'VALIDATION');
  const pageResult = checked(await ipc(page, 'mongoQuery', {
    ...req, options: { filter: JSON.stringify({ _id: { $oid: idText } }) },
  }));
  assert.equal(pageResult.payload.binary, true);
  assert.equal(pageResult.payload.rowCount, 1);
  assert.equal(pageResult.editable, true);
  const row = { ...req, rowToken: pageResult.rows[0].token };
  const detail = checked(await ipc(page, 'mongoReadDocument', row));
  denied(await ipc(secondary, 'mongoReadDocument', row), 'SOURCE_CHANGED');
  denied(await ipc(page, 'mongoReadDocument', { ...row, target: target(alternateDatabase) }), 'SOURCE_CHANGED');

  const reader = fixtureCollection(fixture.reader, database);
  const original = canonical(await reader.findOne({ _id: id }));
  const prepared = checked(await ipc(page, 'mongoPrepareMutation', {
    ...row, detailToken: detail.token, edits: [{ path: ['keep'], value: '"ipc-confirmed"' }],
  }));
  assert.deepEqual(JSON.parse(prepared.preview.update), { $set: { keep: 'ipc-confirmed' } });
  const confirmation = { ...req, planId: prepared.planId };
  denied(await ipc(secondary, 'mongoConfirmMutation', confirmation), 'SOURCE_CHANGED');
  denied(await ipc(page, 'mongoConfirmMutation', { ...confirmation, target: target(alternateDatabase) }), 'SOURCE_CHANGED');
  assert.deepEqual(canonical(await reader.findOne({ _id: id })), original);
  const reply = checked(await ipc(page, 'mongoConfirmMutation', confirmation));
  assert.deepEqual([reply.status, reply.matchedCount, reply.modifiedCount], ['applied', 1, 1]);
  assert.deepEqual(canonical(await reader.findOne({ _id: id })), { ...original, keep: 'ipc-confirmed' });
  denied(await ipc(page, 'mongoConfirmMutation', confirmation), 'SOURCE_CHANGED');

  const blocked = checked(await ipc(page, 'mongoPrepareMutation', {
    ...row, detailToken: reply.document.token, edits: [{ path: ['keep'], value: '"blocked"' }],
  }));
  checked(await ipc(page, 'connUpdate', { config: { ...config, readOnly: true }, promptEveryTime: true }));
  denied(await ipc(page, 'mongoConfirmMutation', { ...req, planId: blocked.planId }), 'READ_ONLY');
  checked(await ipc(page, 'connUpdate', { config, promptEveryTime: true }));
  denied(await ipc(page, 'mongoConfirmMutation', { ...req, planId: blocked.planId }), 'SOURCE_CHANGED');
  assert.equal((await reader.findOne({ _id: id })).keep, 'ipc-confirmed');

  const uniqueReq = { ...req, workspaceId: randomUUID(), target: target(database, uiCollection) };
  const uniquePage = checked(await ipc(page, 'mongoQuery', { ...uniqueReq, options: { filter: JSON.stringify({ _id: { $oid: idText } }) } }));
  const uniqueRow = { ...uniqueReq, rowToken: uniquePage.rows[0].token };
  const uniqueDetail = checked(await ipc(page, 'mongoReadDocument', uniqueRow));
  const duplicate = checked(await ipc(page, 'mongoPrepareMutation', {
    ...uniqueRow, detailToken: uniqueDetail.token, edits: [{ path: ['state'], value: '"duplicate"' }],
  }));
  const duplicateConfirm = { ...uniqueReq, planId: duplicate.planId };
  denied(await ipc(page, 'mongoConfirmMutation', duplicateConfirm), 'MONGO_DUPLICATE_KEY');
  denied(await ipc(page, 'mongoConfirmMutation', duplicateConfirm), 'SOURCE_CHANGED');
  assert.equal((await fixtureCollection(fixture.reader, database, uiCollection).findOne({ _id: id })).state, 'open');
  checked(await ipc(page, 'mongoReleaseWorkspace', { connId: req.connId, workspaceId: uniqueReq.workspaceId }));

  const cursorReq = { ...req, workspaceId: randomUUID(), target: target(database, 'pages') };
  const first = checked(await ipc(page, 'mongoQuery', { ...cursorReq, options: {} }));
  assert.equal(first.payload.rowCount, MONGO_PAGE_DOCUMENTS);
  assert.ok(first.cursor);
  denied(await ipc(secondary, 'mongoNextPage', { ...cursorReq, cursor: first.cursor }), 'SOURCE_CHANGED');
  const next = checked(await ipc(page, 'mongoNextPage', { ...cursorReq, cursor: first.cursor }));
  assert.equal(next.payload.rowCount, MONGO_PAGE_DOCUMENTS);
  denied(await ipc(page, 'mongoNextPage', { ...cursorReq, cursor: first.cursor }), 'SOURCE_CHANGED');
  assert.equal(checked(await ipc(page, 'mongoReleaseWorkspace', { connId: req.connId, workspaceId: cursorReq.workspaceId })), true);
  denied(await ipc(page, 'mongoNextPage', { ...cursorReq, cursor: next.cursor }), 'SOURCE_CHANGED');
  assert.equal(checked(await ipc(page, 'mongoReleaseWorkspace', { connId: req.connId, workspaceId: req.workspaceId })), true);
  pass('真实 Electron IPC 传输列式二进制；跨窗口、跨目标、陈旧游标、重复预演与在线切只读均无法绕过');
}

async function captureWorkspace(page, pane) {
  mkdirSync(screenshotDir, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.keyboard.press('Meta+,');
    const preferences = page.getByTestId('prefs-panel');
    await preferences.getByTestId(`prefs-theme-${theme}`).click();
    await page.keyboard.press('Escape');
    await preferences.waitFor({ state: 'hidden' });
    await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
    await pane.waitFor();
    assert.equal(await page.locator('input[type="password"]').count(), 0);
    await page.mouse.move(1, 1);
    await page.screenshot({ animations: 'disabled', path: join(screenshotDir, `mongodb-${theme}.png`) });
  }
}

async function testUi(page, fixture, config) {
  stage = '真实 MongoDB 文档界面、修改预演与浅深主题';
  await page.reload();
  await waitForPreload(page);
  await page.getByTestId(`tree-conn-${config.name}`).click();
  const prompt = page.locator('input[type="password"]:visible');
  await prompt.fill(password);
  await prompt.press('Enter');
  await prompt.waitFor({ state: 'hidden' });
  const collection = page.locator(
    `[data-testid="mongo-collection-node"][data-mongo-database="${database}"][data-mongo-collection="${uiCollection}"]`,
  );
  const db = page.locator(`[data-testid="mongo-database-node"][data-mongo-database="${database}"]`);
  await db.waitFor();
  if (!(await collection.isVisible())) await db.click();
  await collection.dblclick();
  const pane = page.locator('[data-testid="mongo-workspace"]:visible');
  await pane.getByTestId('mongo-document-row').filter({ hasText: idText }).click();
  await pane.getByTestId('mongo-canonical').click();
  const canonicalValue = pane.getByTestId('mongo-canonical-value');
  assert.equal(JSON.parse(await canonicalValue.innerText()).state, 'open');
  await pane.getByTestId('mongo-tree').click();
  await pane.getByTestId('mongo-edit-leaf').and(pane.locator(`[data-mongo-path='["state"]']`)).click();
  await pane.getByTestId('mongo-leaf-input').fill('"paid"');
  await pane.getByTestId('mongo-preview').click();
  const preview = page.getByTestId('mongo-mutation-preview');
  await preview.waitFor();
  const summary = await preview.innerText();
  for (const expected of ['updateOne', database, uiCollection, idText]) {
    assert.ok(summary.includes(expected), '可视预演缺少操作或目标文档');
  }
  const changes = preview.getByTestId('mongo-preview-changes');
  assert.deepEqual(await changes.locator('li strong').allInnerTexts(), ['state']);
  assert.deepEqual(await changes.locator('li pre').allInnerTexts(), ['"open"', '"paid"']);
  const patch = preview.locator('details').filter({
    has: page.locator('summary').filter({ hasText: /^查看补丁$/ }),
  });
  await patch.locator('summary').click();
  assert.deepEqual(JSON.parse(await patch.locator('pre').innerText()), { $set: { state: 'paid' } });
  const reader = fixtureCollection(fixture.reader, database, uiCollection);
  const before = canonical(await reader.findOne({ _id: id }));
  assert.equal(before.state, 'open');
  mkdirSync(screenshotDir, { recursive: true });
  await page.screenshot({ animations: 'disabled', path: join(screenshotDir, 'mongodb-preview.png') });
  await preview.getByTestId('mongo-confirm').click();
  await preview.waitFor({ state: 'hidden' });
  await pane.getByTestId('mongo-canonical').click();
  await canonicalValue.filter({ hasText: /"state":\s*"paid"/ }).waitFor();
  assert.deepEqual(canonical(await reader.findOne({ _id: id })), { ...before, state: 'paid' });
  assert.equal((await fixtureCollection(fixture.reader, alternateDatabase, uiCollection).findOne({ _id: id })).state, 'other-database');
  await captureWorkspace(page, pane);
  pass('真实界面打开集合、切换文档树与 Canonical EJSON，预演后最小写入经独立连接回读，保存浅深主题和预演截图');

  stage = '唯一索引拒绝后原地回读、保留草稿并重新预演';
  await pane.getByTestId('mongo-tree').click();
  const editState = pane.getByTestId('mongo-edit-leaf').and(pane.locator(`[data-mongo-path='["state"]']`));
  const draft = pane.getByTestId('mongo-leaf-input');
  await editState.click();
  await draft.fill('"duplicate"');
  await pane.getByTestId('mongo-preview').click();
  await preview.getByTestId('mongo-confirm').click();
  await pane.getByRole('alert').filter({ hasText: '违反唯一索引约束' }).waitFor();
  assert.deepEqual(canonical(await reader.findOne({ _id: id })), { ...before, state: 'paid' });
  assert.equal(await pane.getByTestId('mongo-preview').count(), 0);
  await pane.getByTestId('mongo-reread').click();
  const readback = pane.getByTestId('mongo-readback');
  await readback.locator('pre').filter({ hasText: /"state":\s*"paid"/ }).waitFor();
  await pane.getByTestId('mongo-accept-readback').click();
  await draft.waitFor();
  assert.equal(await draft.inputValue(), '"duplicate"');
  assert.deepEqual(canonical(await reader.findOne({ _id: id })), { ...before, state: 'paid' });
  await draft.fill('"corrected"');
  await pane.getByTestId('mongo-preview').click();
  await changes.waitFor();
  assert.deepEqual(await changes.locator('li pre').allInnerTexts(), ['"paid"', '"corrected"']);
  await preview.getByTestId('mongo-confirm').click();
  await pane.getByTestId('mongo-canonical').click();
  await canonicalValue.filter({ hasText: /"state":\s*"corrected"/ }).waitFor();
  assert.deepEqual(canonical(await reader.findOne({ _id: id })), { ...before, state: 'corrected' });
  assert.equal((await reader.findOne({ _id: 'unique-state-control' })).state, 'duplicate');
  assert.equal((await fixtureCollection(fixture.reader, alternateDatabase, uiCollection).findOne({ _id: id })).state, 'other-database');
  pass('唯一索引拒绝后旧预演不可复用，回读保留草稿；修正后新预演只改目标叶子，独立回读通过');
}

async function testKeyboardRows(page) {
  stage = '默认与窄窗口的 MongoDB 列表上下键、粘性表头及详情同步';
  await page.locator(`[data-testid="mongo-collection-node"][data-mongo-database="${database}"][data-mongo-collection="pages"]`).dblclick();
  const pane = page.locator('[data-testid="mongo-workspace"]:visible');
  const list = pane.getByRole('listbox', { name: '已加载的文档' });
  const selected = list.getByRole('option', { selected: true });
  const canonicalValue = pane.getByTestId('mongo-canonical-value');
  const expectRow = async (index) => {
    await canonicalValue.filter({ hasText: new RegExp(`"_id":\\s*\\{\\s*"\\$numberInt":\\s*"${index}"`) }).waitFor();
    const bounds = await selected.evaluate((row) => {
      const viewport = row.closest('[role="listbox"]');
      const head = viewport.querySelector('.mongo-document-head').getBoundingClientRect();
      const view = viewport.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, headerBottom: head.bottom, viewportBottom: view.top + viewport.clientHeight,
        active: viewport.getAttribute('aria-activedescendant') === row.id };
    });
    assert.ok(bounds.active && bounds.top >= bounds.headerBottom - 0.5 && bounds.bottom <= bounds.viewportBottom + 0.5,
      `MongoDB 第 ${index} 行未完整可见：${JSON.stringify(bounds)}`);
  };
  await list.press('ArrowDown');
  await pane.getByTestId('mongo-canonical').click();
  await expectRow(0);
  for (const [width, height, theme] of [[1280, 800, 'light'], [900, 600, 'dark']]) {
    await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size), [width, height]);
    await page.waitForFunction(([width, height]) => window.innerWidth === width && window.innerHeight === height, [width, height]);
    await page.keyboard.press('Meta+,');
    const preferences = page.getByTestId('prefs-panel');
    await preferences.getByTestId(`prefs-theme-${theme}`).click();
    await page.keyboard.press('Escape');
    await preferences.waitFor({ state: 'hidden' });
    await page.waitForFunction(value => document.documentElement.dataset.theme === value, theme);
    const end = await list.evaluate((viewport) => Math.ceil(viewport.clientHeight / 32) + 3);
    for (let index = 1; index <= end; index++) {
      await list.press('ArrowDown');
      await expectRow(index);
    }
    const screenshot = await app.evaluate(async ({ BrowserWindow }) => {
      const image = await BrowserWindow.getAllWindows()[0].webContents.capturePage();
      return image.toPNG().toString('base64');
    });
    writeFileSync(join(screenshotDir, `mongodb-keys-${theme}-${width}.png`), Buffer.from(screenshot, 'base64'));
    for (let index = end - 1; index >= 0; index--) {
      await list.press('ArrowUp');
      await expectRow(index);
    }
    await list.press('ArrowUp');
    await expectRow(0);
  }
  const finalIndex = MONGO_PAGE_DOCUMENTS - 1;
  await list.evaluate((viewport) => { viewport.scrollTop = viewport.scrollHeight; });
  await list.getByRole('option').filter({ has: page.getByText(String(finalIndex), { exact: true }) }).click();
  await expectRow(finalIndex);
  await list.press('ArrowDown');
  await expectRow(finalIndex);
  pass('默认与窄窗方向键双向跨过粘性表头，首尾行完整可见且详情 _id 一致');
}

async function testElectron(fixture, replica) {
  stage = '隔离 Electron 桌面与 TLS 连接';
  const chromium = join(profile, 'chromium');
  const appData = join(profile, 'app-data');
  mkdirSync(chromium);
  mkdirSync(appData);
  const env = { ...process.env, DB_STUDIO_E2E_USER_DATA: appData, DB_STUDIO_NO_SINGLE_LOCK: '1', NODE_ENV: 'production' };
  for (const name of [
    'DB_STUDIO_MONGO_PASSWORD', 'DB_STUDIO_DEV_URL', 'ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH', 'NODE_DEBUG',
    'DEBUG', 'NODE_TLS_REJECT_UNAUTHORIZED',
  ]) delete env[name];
  app = await electron.launch({
    executablePath, args: ['--no-sandbox', `--user-data-dir=${chromium}`, ...(installedApp ? [] : [appMain])],
    cwd: profile, env, timeout: 20_000,
  });
  const page = await app.firstWindow();
  await waitForPreload(page);
  const before = await loadedModules();
  assert.equal(before.loaded, false, '首屏不可载入 MongoDB 客户端');
  if (installedApp) assert.equal(before.packaged, true);
  const config = testConfig(fixture, 'MongoDB IPC fixture');
  const uiConfig = testConfig(replica, 'MongoDB UI fixture');
  for (const [testFixture, connection] of [[fixture, config], [replica, uiConfig]]) {
    const tested = checked(await ipc(page, 'connTest', { config: connection, password, promptEveryTime: true }));
    assert.equal(tested.ok, true, 'Electron 应使用受限账号与 CA 连接 MongoDB');
    assert.equal(tested.serverVersion, '8.0.40');
    assert.equal(tested.mongoRole, testFixture.role);
    const saved = checked(await ipc(page, 'connCreate', { config: connection, promptEveryTime: true }));
    assert.ok(!saved.passwordEnc && saved.promptEveryTime, '每次询问的 MongoDB 凭据不得落盘');
  }
  const file = readFileSync(join(appData, 'connections.json'), 'utf8');
  assert.ok(!file.includes(password) && !file.includes(adminPassword), '隔离连接文件含有明文凭据');
  if (process.env.DB_STUDIO_E2E_KEYCHAIN === '1') {
    const id = 'mongo-saved';
    const stored = checked(await ipc(page, 'connCreate', { config: { ...config, id, name: id, promptEveryTime: false }, password }));
    assert.ok(stored.passwordEnc === '' && !stored.promptEveryTime);
    assert.ok(checked(await ipc(page, 'connTest', { config: stored })).ok);
    for (let i = 0; i < 2; i++) {
      assert.equal(checked(await ipc(page, 'connConnect', id)).mongoRole, fixture.role);
      checked(await ipc(page, 'connDisconnect', id));
    }
    checked(await ipc(page, 'connDelete', id));
    pass('加密保存后测试及两次连接均不再传入 MongoDB 密码');
  }
  const connected = checked(await ipc(page, 'connConnect', config.id, password));
  assert.equal(connected.mongoRole, fixture.role);
  const after = await loadedModules();
  assert.equal(after.loaded, true);
  if (installedApp) assert.equal(after.packedOnly, true, '候选包 MongoDB 客户端应从自身 app.asar 载入');
  pass(installedApp ? '隔离候选包从自身归档按需载入 MongoDB，单机与副本集 TLS 实连' : '真实 Electron 首屏未载入 MongoDB，按需载入并连接两类 TLS 实例');

  stage = '真实 Electron IPC 与窗口隔离';
  const preload = installedApp
    ? resolve(installedApp, 'Contents/Resources/app.asar/apps/desktop/dist/preload/preload.cjs')
    : join(root, 'apps/desktop/dist/preload/preload.cjs');
  const [secondary, windowId] = await Promise.all([
    app.waitForEvent('window', { timeout: 10_000 }),
    app.evaluate(async ({ BrowserWindow }, preloadPath) => {
      const [primary] = BrowserWindow.getAllWindows();
      const other = new BrowserWindow({
        show: false,
        webPreferences: { preload: preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false },
      });
      await other.loadURL(primary.webContents.getURL());
      return other.id;
    }, preload),
  ]);
  try {
    await waitForPreload(secondary);
    await testIpc(page, secondary, fixture, config);
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), windowId);
  }
  await page.bringToFront();
  await testUi(page, replica, uiConfig);
  await testKeyboardRows(page);
}

async function cleanupFixture(fixture) {
  if (fixture.owned.size === 0 && !fixture.userCreated) return;
  const hello = await fixture.admin.db('admin').command({ hello: 1 });
  assert.ok(hello.topologyVersion.processId.equals(fixture.topologyId), 'fixture 进程已经变更，保留残留以便人工核对');
  for (const name of fixture.owned) {
    const markerDocument = await fixtureCollection(fixture.admin, name, marker).findOne({ _id: owner });
    assert.ok(markerDocument, '无法确认测试库所有权，保留残留以便人工核对');
  }
  if (fixture.userCreated) {
    const authDb = fixture.admin.db(database);
    const info = await authDb.command({ usersInfo: { user, db: database } });
    assert.equal(info.users[0]?.customData?.owner, owner, '无法确认测试账号所有权，保留残留以便人工核对');
    await authDb.command({ dropUser: user });
    assert.equal((await authDb.command({ usersInfo: { user, db: database } })).users.length, 0);
  }
  for (const name of fixture.owned) {
    assert.equal(await fixture.admin.db(name).dropDatabase(), true);
  }
  const listed = await fixture.admin.db('admin').command({
    listDatabases: 1, nameOnly: true, filter: { name: { $in: [...fixture.owned] } },
  });
  assert.deepEqual(listed.databases, [], '本轮测试库仍存在');
}

const cleanup = [];
let failure;
async function finish(label, action) {
  try {
    await action();
  } catch (error) {
    cleanup.push([label, error]);
  }
}

try {
  caPath = resolve(caFile);
  ca = readFileSync(caPath);
  mkdirSync(runRoot, { recursive: true });
  profile = mkdtempSync(join(runRoot, 'profile-'));
  for (const fixture of fixtures) await preflight(fixture);
  assert.ok(!fixtures[0].topologyId.equals(fixtures[1].topologyId), '两个 fixture 必须是独立 MongoDB 实例');
  for (const fixture of fixtures) {
    stage = `创建授权库与受限用户（${fixture.role}）`;
    await reserve(fixture);
    await seed(fixture);
    const driver = await testConnections(fixture);
    await testReads(driver, fixture);
    await testWrites(driver, fixture);
    await driver.close();
    await testCancellation(fixture);
  }
  await testElectron(...fixtures);
} catch (error) {
  failure = error;
} finally {
  if (app) {
    await finish('关闭 Electron 窗口', () => app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.destroy();
    }));
    await finish('关闭 Electron 进程', () => app.close());
  }
  for (const driver of drivers) await finish('关闭 MongoDB 驱动', () => driver.close());
  for (const fixture of fixtures) {
    await finish(`清理数据库和账号（${fixture.role}）`, () => cleanupFixture(fixture));
  }
  for (const client of clients) await finish('关闭独立 MongoDB 客户端', () => client.close());
  if (profile) await finish('删除本轮隔离配置', () => rmSync(profile, { recursive: true, force: true }));
}
function report(label, error) {
  const where = String(error?.stack ?? '').match(/e2e-mongodb\.mjs:\d+:\d+/)?.[0];
  // 仅输出脚本位置和结构化错误码，避免游标结果、TLS 路径和账号参数进入日志。
  console.error(`❌ ${label} ${where ?? ''}（${safeCode(error?.code)}）`);
}
if (failure || cleanup.length) {
  if (failure) report(stage, failure);
  for (const [label, error] of cleanup) report(label, error);
  process.exitCode = 1;
} else {
  console.log(`通过 ${checks} 项 MongoDB 真库场景，隔离会话、账号与数据库已清理`);
}
