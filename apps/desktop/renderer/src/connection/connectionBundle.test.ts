/**
 * P2-18j：连接配置导入/导出的纯逻辑测试。
 *
 * 这几条断言的价值都在"防事故"侧，不是防功能缺失：
 *  - 导出文件里**不许**出现任何密文字段（我把它命名为"泄密面"，这是唯一会
 *    把备份文件变成凭据文件的地方）；
 *  - 导入**不许**覆盖本地同名连接（覆盖会连带丢掉本地密码）；
 *  - 文件损坏要整体拒绝，不许"导入了一半"（批量操作少几条最难发现）。
 */

import { describe, it, expect } from 'vitest';
import {
  buildConnectionBundle,
  serializeConnectionBundle,
  parseConnectionBundle,
  planConnectionImport,
  uniqueConnectionName,
  CONNECTION_BUNDLE_FORMAT,
} from './connectionBundle.js';
import { emptySsh, validateConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';

function cfg(over: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return {
    id: 'c1',
    name: '本地',
    type: 'mysql',
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    passwordEnc: 'ZW5jcnlwdGVkLXNlY3JldA==',
    promptEveryTime: false,
    defaultDatabase: 'order_db',
    group: '开发/本地',
    colorTag: 'blue',
    note: '每日开发用',
    readOnly: false,
    ssh: { enabled: false, host: '', port: 22, user: '', authType: 'password', passwordEnc: null, privateKeyPath: null, passphraseEnc: null },
    ssl: { enabled: false, caPath: null, certPath: null, keyPath: null, rejectUnauthorized: true },
    idleTimeoutMs: 120 * 60 * 1000,
    ...over,
  } as ConnectionConfig;
}

describe('导出（P2-18j）', () => {
  it('Redis 仅备份手填总数，保留独立的默认 DB，拒绝无效总数', () => {
    const redis = cfg({ type: 'redis', defaultDatabase: null, user: '', redisDb: 14, redisAuth: 'password', redisDbCount: 8 });
    const bundle = buildConnectionBundle([Object.assign(redis, { redisCatalog: { count: 16 } })], 1000);
    const text = serializeConnectionBundle(bundle);
    expect(text).not.toContain('redisCatalog');
    expect(text).not.toContain(redis.passwordEnc);
    const result = parseConnectionBundle(text);
    if (!result.ok) throw new Error(result.reason);
    const [imported] = planConnectionImport(result.bundle, []).toCreate;
    expect(imported).toMatchObject({ redisDb: 14, redisDbCount: 8, readOnly: true, passwordEnc: null, promptEveryTime: true });
    for (const redisDbCount of [0, -1, 1.5, 1025, null, '8']) {
      const entry = { ...bundle.connections[0], redisDbCount };
      expect(parseConnectionBundle(JSON.stringify({ ...bundle, connections: [entry] })).ok).toBe(false);
    }
  });

  it('Redis 连接包保留 DB 和显式认证方式，导入从只读开始', () => {
    const original = cfg({ type: 'redis', defaultDatabase: null, user: '', redisDb: 14, redisAuth: 'none' });
    const bundle = buildConnectionBundle([original], 1000);
    const text = serializeConnectionBundle(bundle);
    expect(text).not.toContain(original.passwordEnc);
    expect(parseConnectionBundle(text)).toMatchObject({ ok: true });
    expect(planConnectionImport(bundle, []).toCreate[0]).toMatchObject({
      type: 'redis', redisDb: 14, redisAuth: 'none', readOnly: true, passwordEnc: null, promptEveryTime: false,
    });
    const missingAuth = { ...bundle.connections[0], redisAuth: undefined };
    expect(parseConnectionBundle(JSON.stringify({ ...bundle, connections: [missingAuth] }))).toMatchObject({ ok: false });
    const missingSsl = { ...bundle.connections[0], ssl: undefined };
    const result = parseConnectionBundle(JSON.stringify({ ...bundle, connections: [missingSsl] }));
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.reason);
    expect(planConnectionImport(result.bundle, []).toCreate[0].ssl).toMatchObject({ enabled: true, rejectUnauthorized: true });
  });

  it('保留 PG schema 和模式，导入时从只读开始且丢弃嵌套凭据', () => {
    const pg = cfg({ type: 'postgresql', postgres: { schema: 'Case.Schema', sslMode: 'verify-ca' } });
    const bundle = buildConnectionBundle([pg], 1000);
    expect(bundle.connections[0].postgres).toEqual(pg.postgres);
    Object.assign(bundle.connections[0].ssh, { passwordEnc: 'test', privateKeyPath: '/ssh' });
    Object.assign(bundle.connections[0].ssl, { keyPath: '/ssl' });
    Object.assign(bundle.connections[0].postgres!, { secret: 'hidden' });
    expect(planConnectionImport(bundle, []).toCreate[0]).toMatchObject({
      readOnly: true, postgres: pg.postgres, ssh: { passwordEnc: null, privateKeyPath: null },
      ssl: { keyPath: null },
    });
    expect(planConnectionImport(bundle, []).toCreate[0].postgres).toEqual(pg.postgres);
  });

  it('🔴 导出文本里不含密码密文（密文是机器绑定的，落进文件就是泄密面）', () => {
    const b = buildConnectionBundle([cfg()], 1000);
    const text = serializeConnectionBundle(b);
    expect(text).not.toContain('ZW5jcnlwdGVkLXNlY3JldA==');
    // 顶层连 `passwordEnc` 这个键都不该存在 —— 判"键"而不是判"值"，
    // 是因为有人可能把它写成 null 却仍留着字段语义（导入侧会误以为支持带密码）
    expect(b.connections[0]).not.toHaveProperty('passwordEnc');
  });

  it('🔴 也不含私钥路径与任何私钥口令字段', () => {
    const withKey = cfg({
      ssh: {
        enabled: true,
        host: 'jump.example.com',
        port: 22,
        user: 'deploy',
        authType: 'privateKey',
        passwordEnc: 'c2VjcmV0LXNzaA==',
        privateKeyPath: '/Users/me/.ssh/id_ed25519',
        passphraseEnc: 'c2VjcmV0LXBhc3M=',
      },
      ssl: {
        enabled: true,
        caPath: '/Users/me/ca.pem',
        certPath: '/Users/me/client.pem',
        keyPath: '/Users/me/client-key.pem',
        rejectUnauthorized: true,
      },
    } as Partial<ConnectionConfig>);
    const text = serializeConnectionBundle(buildConnectionBundle([withKey], 1000));
    // 私钥**路径**本身不是秘密（换机后路径也会变），但口径要清楚：
    // 这里连路径一起不带，避免导入后指向一个不存在的文件而"看起来配了"
    expect(text).not.toContain('id_ed25519');
    expect(text).not.toContain('c2VjcmV0LXBhc3M=');
    expect(text).not.toContain('c2VjcmV0LXNzaA==');
    // 🔴 嵌套子对象也要过白名单：ssl.keyPath 是私钥文件路径，同样不带
    expect(text).not.toContain('client-key.pem');
    expect(text).not.toContain('client.pem');
    expect(text).not.toContain('ca.pem');
  });

  it('嵌套配置保留"重建要填的骨架"（别把 SSH/SSL 开关也一起丢了）', () => {
    const c = buildConnectionBundle(
      [
        cfg({
          ssh: {
            enabled: true,
            host: 'jump.example.com',
            port: 2200,
            user: 'deploy',
            authType: 'privateKey',
            passwordEnc: 'x',
            privateKeyPath: '/Users/me/.ssh/id_ed25519',
            passphraseEnc: 'y',
          },
          ssl: { enabled: true, caPath: '/a', certPath: '/b', keyPath: '/c', rejectUnauthorized: false },
        } as Partial<ConnectionConfig>),
      ],
      1000,
    ).connections[0];
    expect(c.ssh).toEqual({
      enabled: true,
      host: 'jump.example.com',
      port: 2200,
      user: 'deploy',
      authType: 'privateKey',
      passwordEnc: null,
      privateKeyPath: null,
      passphraseEnc: null,
    });
    // 关闭证书校验是"不安全但有意为之"的口径，必须原样保留（否则导入后悄悄变严格）
    expect(c.ssl.rejectUnauthorized).toBe(false);
    expect(c.ssl.keyPath).toBeNull();
  });

  it('保留重建所需字段，且强制成"每次手输密码"', () => {
    const b = buildConnectionBundle([cfg({ passwordEnc: 'abc', promptEveryTime: false })], 1000);
    expect(b.format).toBe(CONNECTION_BUNDLE_FORMAT);
    expect(b.count).toBe(1);
    const c = b.connections[0];
    expect(c.name).toBe('本地');
    expect(c.host).toBe('127.0.0.1');
    expect(c.port).toBe(3306);
    expect(c.user).toBe('root');
    expect(c.defaultDatabase).toBe('order_db');
    expect(c.group).toBe('开发/本地');
    expect(c.colorTag).toBe('blue');
    expect(c.note).toBe('每日开发用');
    expect(c.idleTimeoutMs).toBe(120 * 60 * 1000);
    // 🔴 没有密文可带 → 必须要求重输，否则导入后"以为有密码"却连不上
    expect(c.promptEveryTime).toBe(true);
  });

  it('空列表也能导出（备份一个空环境是合法动作）', () => {
    const b = buildConnectionBundle([], 1000);
    expect(b.connections).toEqual([]);
    expect(b.count).toBe(0);
    expect(parseConnectionBundle(serializeConnectionBundle(b)).ok).toBe(true);
  });
});

describe('解析（P2-18j）', () => {
  const good = () => serializeConnectionBundle(buildConnectionBundle([cfg()], 1000));

  it('往返：导出 → 解析 → 字段一致（不含密文）', () => {
    const r = parseConnectionBundle(good());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.bundle.connections).toHaveLength(1);
    expect(r.bundle.connections[0].name).toBe('本地');
  });

  it('非法 JSON / 别家格式 / 更高版本 / 缺数组 都要给中文原因', () => {
    expect(parseConnectionBundle('{oops')).toEqual({ ok: false, reason: expect.stringContaining('JSON') });
    expect(parseConnectionBundle('[]')).toEqual({ ok: false, reason: expect.stringContaining('顶层') });
    expect(parseConnectionBundle('{"format":"other","version":1,"connections":[]}').ok).toBe(false);
    const higher = parseConnectionBundle(
      JSON.stringify({ format: CONNECTION_BUNDLE_FORMAT, version: 99, connections: [] }),
    );
    expect(higher.ok).toBe(false);
    if (!higher.ok) expect(higher.reason).toContain('版本');
    const noList = parseConnectionBundle(
      JSON.stringify({ format: CONNECTION_BUNDLE_FORMAT, version: 1 }),
    );
    expect(noList.ok).toBe(false);
  });

  it('🔴 有一条不合法就整体拒绝（不许"导入了一半"）', () => {
    const bad = JSON.stringify({
      format: CONNECTION_BUNDLE_FORMAT,
      version: 1,
      connections: [
        { name: '好的', host: 'h', user: 'u', port: 3306 },
        { name: '坏的', host: 'h' }, // 缺 user / port
      ],
    });
    const r = parseConnectionBundle(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('第 2 条');
  });
});

describe('导入计划（P2-18j）', () => {
  it('🔴 同名不覆盖：本地那条保持原样，导入的那条自动改名', () => {
    const local = [cfg({ id: 'local-1', name: '本地', passwordEnc: 'keep-me' })];
    const bundle = buildConnectionBundle([cfg({ name: '本地' })], 1000);
    const plan = planConnectionImport(bundle, local);
    expect(plan.toCreate).toHaveLength(1);
    expect(plan.toCreate[0].name).toBe('本地 (2)');
    expect(plan.renamed).toEqual([{ from: '本地', to: '本地 (2)' }]);
    // 本地那条完全没被改（覆盖会连带丢掉它的密码）
    expect(local[0].passwordEnc).toBe('keep-me');
    expect(local[0].name).toBe('本地');
  });

  it('新建项 id 为空串（主进程按 id 有无决定 create/update）', () => {
    const plan = planConnectionImport(buildConnectionBundle([cfg()], 1000), []);
    expect(plan.toCreate[0].id).toBe('');
  });

  it('🔴 导入后必须重输密码（passwordEnc=null 且 promptEveryTime=true）', () => {
    // 即使文件被手工改出 passwordEnc，也不许带进内存模型
    const bundle = buildConnectionBundle([cfg()], 1000);
    (bundle.connections[0] as unknown as Record<string, unknown>).passwordEnc = 'sneaky';
    const plan = planConnectionImport(bundle, []);
    expect(plan.toCreate[0].passwordEnc).toBeNull();
    expect(plan.toCreate[0].promptEveryTime).toBe(true);
  });

  it('同一文件里的重名依次递增（不会导入出两条同名）', () => {
    const bundle = buildConnectionBundle([cfg({ name: 'A' }), cfg({ name: 'A' })], 1000);
    const plan = planConnectionImport(bundle, []);
    expect(plan.toCreate.map((c) => c.name)).toEqual(['A', 'A (2)']);
    expect(plan.renamed).toEqual([{ from: 'A', to: 'A (2)' }]);
  });

  it('名字大小写不同视为重名（MySQL 侧连接名不做大小写区分更安全）', () => {
    const plan = planConnectionImport(buildConnectionBundle([cfg({ name: 'prod' })], 1000), [cfg({ name: 'PROD' })]);
    expect(plan.toCreate[0].name).toBe('prod (2)');
  });

  it('uniqueConnectionName 遇到一串占用时取最小可用后缀', () => {
    expect(uniqueConnectionName('X', [])).toBe('X');
    expect(uniqueConnectionName('X', ['X'])).toBe('X (2)');
    expect(uniqueConnectionName('X', ['X', 'X (2)'])).toBe('X (3)');
    // 名字中间的空格不该影响判重
    expect(uniqueConnectionName('  X  ', ['x'])).toBe('X (2)');
  });
});

it('MongoDB 连接包只保留认证方式和认证库，剥离密码和 TLS 路径，导入默认只读', () => {
  const mongo = cfg({ type: 'mongodb', mongoAuth: 'password', mongoAuthSource: 'admin',
    defaultDatabase: 'orders', ssl: { enabled: true, rejectUnauthorized: true, caPath: '/ca.pem', certPath: '/cert.pem', keyPath: '/private.pem' } });
  const bundle = buildConnectionBundle([mongo], 1000);
  const text = serializeConnectionBundle(bundle);
  expect(text).not.toContain(mongo.passwordEnc);
  expect(text).not.toContain('/private.pem');
  const parsed = parseConnectionBundle(text);
  if (!parsed.ok) throw new Error(parsed.reason);
  expect(planConnectionImport(parsed.bundle, []).toCreate[0]).toMatchObject({
    type: 'mongodb', mongoAuth: 'password', mongoAuthSource: 'admin', defaultDatabase: 'orders',
    passwordEnc: null, promptEveryTime: true, readOnly: true, ssl: { enabled: true, rejectUnauthorized: true, caPath: null },
  });
  expect(parseConnectionBundle(JSON.stringify({ ...bundle, connections: [{ ...bundle.connections[0], mongoAuth: 'none' }] })).ok).toBe(false);
});

it('MySQL 自定义握手超时随脱敏备份恢复，非法值直接拒绝', () => {
  const bundle = buildConnectionBundle([cfg({ mysqlConnectTimeoutMs: 34567 })], 0);
  const parsed = parseConnectionBundle(serializeConnectionBundle(bundle));
  if (!parsed.ok) throw new Error(parsed.reason);
  expect(planConnectionImport(parsed.bundle, []).toCreate[0].mysqlConnectTimeoutMs).toBe(34567);
  bundle.connections[0].mysqlConnectTimeoutMs = -1;
  expect(parseConnectionBundle(serializeConnectionBundle(bundle)).ok).toBe(false);
});

describe('导入前按整包校验连接', () => {
  const legacy = { name: '旧连接', host: 'local.test', user: 'user', port: 3306 };
  const jump = { enabled: true, host: 'jump.test', user: 'jump', port: 22, authType: 'privateKey' };
  const file = (connections: unknown[], metadata = {}) =>
    JSON.stringify({ format: CONNECTION_BUNDLE_FORMAT, version: 1, connections, ...metadata });

  it.each([
    ['host', { host: ' ' }], ['user', { user: '' }], ['port', { port: 0 }],
    ['port', { port: 65536 }], ['port', { port: 2.5 }], ['idleTimeoutMs', { idleTimeoutMs: -1 }],
    ['idleTimeoutMs', { idleTimeoutMs: '0' }], ['readOnly', { readOnly: 'false' }],
    ['promptEveryTime', { promptEveryTime: 0 }], ['group', { group: 5 }],
    ['group', { group: '开发:测试' }], ['group', { group: '///' }], ['note', { note: {} }],
    ['colorTag', { colorTag: 'invalid' }], ['defaultDatabase', { defaultDatabase: [] }],
    ['ssh', { ssh: [] }], ['ssh.enabled', { ssh: { enabled: 'false' } }],
    ['ssh.host', { ssh: { enabled: true, authType: 'password' } }],
    ['ssh.user', { ssh: { ...jump, user: [] } }], ['ssh.port', { ssh: { ...jump, port: -1 } }],
    ['ssh.authType', { ssh: { ...jump, authType: 'other' } }],
    ['ssh.promptEveryTime', { ssh: { ...jump, promptEveryTime: 'true' } }],
    ['ssl', { ssl: null }], ['ssl', { ssl: [] }], ['ssl.enabled', { ssl: { enabled: 1 } }],
    ['ssl.rejectUnauthorized', { ssl: { enabled: true, rejectUnauthorized: 'false' } }],
    ['postgres', { type: 'postgresql', postgres: [] }],
    ['postgres.schema', { type: 'postgresql', postgres: { schema: '名'.repeat(22) } }],
    ['host', { type: 'redis', redisAuth: 'acl', host: 'a,b' }],
    ['redisDb', { type: 'redis', redisAuth: 'acl', redisDb: null }],
    ['ssl.rejectUnauthorized', { type: 'redis', redisAuth: 'acl', ssl: { enabled: true } }],
    ['host', { type: 'mongodb', mongoAuth: 'password', host: 'a/b' }],
    ['mongoAuthSource', { type: 'mongodb', mongoAuth: 'password', mongoAuthSource: '' }],
  ] as const)('第 2 条含无效 %s，整包拒绝并隐藏记录内容（%#）', (field, patch) => {
    const result = parseConnectionBundle(file([legacy, { ...legacy, name: 'SENSITIVE', ...patch }]));
    expect(result).toEqual({ ok: false, reason: expect.stringContaining('第 2 条') });
    if (!result.ok) {
      expect(result.reason).toContain(field);
      expect(result.reason).not.toContain('SENSITIVE');
    }
  });

  it('关闭 SSH 后保留已清空的端口，重新启用时必须校验范围', () => {
    const entry = cfg({ ssh: { ...emptySsh(), enabled: false, port: 0 } });
    expect(validateConnectionConfig(entry)).toEqual([]);
    const result = parseConnectionBundle(serializeConnectionBundle(buildConnectionBundle([entry], 0)));
    if (!result.ok) throw new Error(result.reason);
    expect(planConnectionImport(result.bundle, []).toCreate[0].ssh).toMatchObject({ enabled: false, port: 0 });
    for (const port of [0, 65536, 2.5]) {
      const invalid = parseConnectionBundle(file([{ ...legacy, ssh: { ...jump, port } }]));
      expect(invalid).toEqual({ ok: false, reason: expect.stringContaining('ssh.port') });
    }
    expect(parseConnectionBundle(file([{ ...legacy, ssh: { enabled: false, port: '0' } }])).ok).toBe(false);
  });

  it('扫描后续记录并分别报告字段和位置', () => {
    const result = parseConnectionBundle(file([[], legacy, { ...legacy, port: -5 }]));
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(/第 1 条.*第 3 条.*port/) });
  });

  it.each([{ count: 2 }, { count: '1' }, { version: 0 }, { version: { toString: false } }])(
    '拒绝无效文件头 %j', (header) => {
      expect(parseConnectionBundle(file([legacy], header)).ok).toBe(false);
    },
  );

  it('旧包补默认值，保留显式 0 和 false，混合引擎沿用安全默认值', () => {
    const result = parseConnectionBundle(file([
      legacy,
      { ...legacy, idleTimeoutMs: 0, readOnly: false, ssl: { enabled: true, rejectUnauthorized: false } },
      { ...legacy, type: 'postgresql', readOnly: false },
      { ...legacy, type: 'redis', redisAuth: 'none', user: '' },
      { ...legacy, type: 'mongodb', mongoAuth: 'none', user: '' },
    ]));
    if (!result.ok) throw new Error(result.reason);
    const plan = planConnectionImport(result.bundle, []);
    expect(plan.toCreate).toMatchObject([
      { type: 'mysql', idleTimeoutMs: 7_200_000, readOnly: false, defaultDatabase: null,
        promptEveryTime: true, ssl: { enabled: false }, ssh: { enabled: false } },
      { idleTimeoutMs: 0, readOnly: false, ssl: { enabled: true, rejectUnauthorized: false } },
      { readOnly: true, postgres: { sslMode: 'verify-full' }, ssl: { enabled: true } },
      { readOnly: true, promptEveryTime: false, redisDb: 0, ssl: { enabled: true, rejectUnauthorized: true } },
      { readOnly: true, promptEveryTime: false, ssl: { enabled: true, rejectUnauthorized: true } },
    ]);
  });

  it('解析即丢弃附带的敏感字段，私钥留给本机重选，密码认证强制手输', () => {
    const result = parseConnectionBundle(file([
      { ...legacy, ssh: { ...jump, privateKeyPath: 'SENSITIVE' }, passwordEnc: 'SENSITIVE' },
      { ...legacy, ssh: { ...jump, authType: 'password', passwordEnc: 'SENSITIVE' }, uri: 'SENSITIVE' },
    ]));
    if (!result.ok) throw new Error(result.reason);
    expect(JSON.stringify(result.bundle)).not.toContain('SENSITIVE');
    expect(planConnectionImport(result.bundle, []).toCreate).toMatchObject([
      { ssh: { privateKeyPath: null, authType: 'privateKey', promptEveryTime: true } },
      { ssh: { passwordEnc: null, authType: 'password', promptEveryTime: true } },
    ]);
  });
});
