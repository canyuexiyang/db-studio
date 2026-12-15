/**
 * 连接持久化测试 —— 重点是两条红线：
 *  1. **绝不明文落盘密码**
 *  2. safeStorage 不可用时 → 强制每次手输，且不落任何密文
 *
 * 用真的临时目录读写磁盘（不是 mock fs），因为"文件里到底写了什么"
 * 才是这个模块存在的意义 —— mock 掉 fs 就测不到真正的泄漏。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionStore, PlaintextSecretError } from './connection-store.js';
import { SecretStore, type SafeStorageLike } from '@dbstudio/core-secret';
import { defaultConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';
import { buildConnectionBundle, parseConnectionBundle, planConnectionImport, serializeConnectionBundle } from '../../renderer/src/connection/connectionBundle';

/**
 * 可逆的假加密：加个盐前缀，够验证「磁盘上没有原文」。
 *
 * 注意：SecretStore 会对 encryptString 的返回值再做一次 base64，
 * 所以最终 passwordEnc 是合法 base64 —— 正好也满足 core-connection 的
 * `looksLikePlaintextLeak()` 检查（非 base64 会被判为明文误存）。
 *
 * 🔴 盐是可变的（`bumpKey()`）：真实 safeStorage 在密钥轮换后，
 * 同一明文会产出【不同】密文。早期版本用固定盐时，
 * 「轮换后密文变了」这件事根本测不出来 —— 密文替换的断言会静默退化成恒等。
 */
class FakeSafeStorage implements SafeStorageLike {
  private keyVersion = 1;
  constructor(private readonly available = true) {}
  isEncryptionAvailable(): boolean {
    return this.available;
  }
  /** 模拟密钥轮换：之后加密出的密文会带新版本号 */
  bumpKey(): void {
    this.keyVersion++;
  }
  encryptString(plain: string): Buffer {
    return Buffer.from(`s4lt:v${this.keyVersion}:${plain}`, 'utf8');
  }
  decryptString(enc: Buffer): string {
    return Buffer.from(enc).toString('utf8').replace(/^s4lt:v\d+:/, '');
  }
  async encryptStringAsync(plain: string): Promise<Buffer> {
    return this.encryptString(plain);
  }
  async decryptStringAsync(enc: Buffer): Promise<string> {
    return this.decryptString(enc);
  }
}

function unavailableStorage(): SafeStorageLike {
  return new FakeSafeStorage(false);
}

let dir: string;
let store: ConnectionStore;
let secrets: SecretStore;

function rawFile(): string {
  return readFileSync(join(dir, 'connections.json'), 'utf8');
}

function baseCfg(over: Partial<ConnectionConfig> = {}): ConnectionConfig {
  return defaultConnectionConfig({
    id: 'c1',
    name: 'prod',
    host: '127.0.0.1',
    port: 3306,
    user: 'root',
    ...over,
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dbstudio-conn-'));
  secrets = new SecretStore(new FakeSafeStorage());
  await secrets.init();
  store = new ConnectionStore(dir, secrets);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('连接配置持久化', () => {
  it.each(['mysql', 'postgresql'] as const)('脱敏导入恢复 %s 直连及两种 SSH 认证', async (type) => {
    const direct = baseCfg({ type, postgres: type === 'postgresql' ? { sslMode: 'disable' } : undefined });
    const jump = { ...direct.ssh, enabled: true, host: 'jump.example.test', user: 'dbuser' };
    const originals: ConnectionConfig[] = [direct, {
      ...direct, name: 'SSH 密码', ssh: { ...jump, authType: 'password', promptEveryTime: true, passwordEnc: 'c3No' },
    }, {
      ...direct, name: 'SSH 私钥', ssh: { ...jump, authType: 'privateKey', privateKeyPath: '/another/mac/key', passphraseEnc: 'cGFzcw==' },
    }];
    const packed = serializeConnectionBundle(buildConnectionBundle(originals, 0));
    for (const secret of ['c3No', 'cGFzcw==', '/another/mac/key']) expect(packed).not.toContain(secret);
    const parsed = parseConnectionBundle(packed);
    if (!parsed.ok) throw new Error(parsed.reason);
    const { toCreate } = planConnectionImport(parsed.bundle, []);
    const localKey = join(dir, 'local-key');
    const restored = [];
    for (const [index, entry] of toCreate.entries()) {
      // 模拟只返回路径的系统文件选择框。
      const ssh = index === 2 ? { ...entry.ssh, privateKeyPath: localKey } : entry.ssh;
      restored.push(await store.save({ config: { ...entry, id: `import-${index}`, ssh }, promptEveryTime: entry.promptEveryTime }, 'create'));
    }
    expect(restored[0]).toMatchObject({ promptEveryTime: true, passwordEnc: null, ssh: { enabled: false } });
    expect(restored[1].ssh).toMatchObject({ enabled: true, authType: 'password', promptEveryTime: true, passwordEnc: null });
    expect(restored[2].ssh).toMatchObject({ enabled: true, authType: 'privateKey', promptEveryTime: true, privateKeyPath: localKey, passphraseEnc: null });
  });

  it('MongoDB 认证库和 TLS 绑定密码，保持浏览库独立并剔除原始连接地址', async () => {
    const config = baseCfg({ type: 'mongodb', port: 27017, mongoAuth: 'password', defaultDatabase: 'shop', mongoAuthSource: 'accounts' });
    const form = { ...config, uri: 'mongodb://root:fixture-mongo@localhost/shop?authSource=accounts' };
    const saved = await store.save({ config: form, password: 'fixture-mongo' });
    expect(rawFile()).not.toContain('fixture-mongo');
    expect(rawFile()).not.toContain('mongodb://');
    expect(await store.passwordFor(saved.id)).toBe('fixture-mongo');
    const browse = await store.save({ config: { ...saved, defaultDatabase: 'catalogue' } });
    expect(browse.passwordEnc).toBe(saved.passwordEnc);
    const changed = await store.save({ config: { ...browse, mongoAuthSource: 'other' } });
    expect(changed).toMatchObject({ passwordEnc: null, promptEveryTime: true });
    await expect(store.save({ config: changed, sshPassword: 'ignored' })).rejects.toThrow('仅支持直连');
    const none = await store.save({ config: { ...changed, user: '', mongoAuth: 'none', mongoAuthSource: undefined } });
    expect(none).toMatchObject({ passwordEnc: null, promptEveryTime: false });
    expect(await store.passwordFor(none.id)).toBeNull();
  });

  it('Redis 改认证方式不会复用原密码，无认证的连接不接触钥匙串', async () => {
    const config = baseCfg({ type: 'redis', user: 'test-acl-user', redisAuth: 'acl', redisDb: 3 });
    const first = await store.save({ config, password: 'fixture-redis-acl' });
    const dbOnly = await store.save({ config: { ...first, redisDb: 4 } });
    expect(dbOnly.passwordEnc).toBe(first.passwordEnc);
    const passwordOnly = await store.save({ config: { ...dbOnly, redisAuth: 'password', user: '' } });
    expect(passwordOnly).toMatchObject({ passwordEnc: null, promptEveryTime: true, redisDb: 4 });
    await expect(store.save({
      config: { ...passwordOnly, redisAuth: 'none' }, password: 'fixture-redis-ignored', promptEveryTime: true,
    })).rejects.toThrow('无认证 Redis 连接不能传入密码');
    const none = await store.save({ config: { ...passwordOnly, redisAuth: 'none' }, promptEveryTime: true });
    expect(none).toMatchObject({ passwordEnc: null, promptEveryTime: false, redisAuth: 'none' });
    expect(await store.passwordFor(none.id)).toBeNull();
    expect(JSON.parse(rawFile()).connections[0]).toMatchObject({ passwordEnc: null, promptEveryTime: false, redisDb: 4 });
    expect(rawFile()).not.toContain('fixture-redis');
  });

  it('Redis TLS 信任目标改变后，旧密文不用于新目标', async () => {
    const config = baseCfg({ type: 'redis', user: '', redisAuth: 'password' });
    const first = await store.save({ config, password: 'fixture-redis-tls' });
    const saved = await store.save({ config: { ...first, ssl: { ...first.ssl, enabled: false } } });
    expect(saved).toMatchObject({ passwordEnc: null, promptEveryTime: true });
  });

  it('数据库账号切换时丢弃旧数据库密码，保留同一跳板机凭据', async () => {
    const config = baseCfg();
    config.ssh = { ...config.ssh, enabled: true, host: 'jump', user: 'ssh-user', authType: 'password' };
    const saved = await store.save({ config, password: 'old-db', sshPassword: 'same-jump' });
    const changed = await store.save({ config: { ...saved, user: 'new-user' }, promptEveryTime: false });
    expect(changed).toMatchObject({ passwordEnc: null, promptEveryTime: true });
    expect(await store.passwordFor(saved.id)).toBeNull();
    expect((await store.sshCredentialsFor(changed)).password).toBe('same-jump');
  });

  it('跳板地址改动时丢弃旧隧道认证和经旧隧道访问的数据库密码', async () => {
    const config = baseCfg();
    config.ssh = { ...config.ssh, enabled: true, host: 'old-jump', user: 'ssh-user', authType: 'password' };
    const original = await store.save({ config, password: 'old-db', sshPassword: 'old-ssh' });
    const changedConfig = { ...original, ssh: { ...original.ssh, host: 'new-jump' } };
    const changed = await store.save({ config: changedConfig });
    expect(changed).toMatchObject({ passwordEnc: null, promptEveryTime: true,
      ssh: { passwordEnc: null, passphraseEnc: null, promptEveryTime: true } });
    expect(await store.sshCredentialsFor(changed)).toEqual({ password: null, passphrase: null });

    const reentered = await store.save({ config: changed, password: 'new-db', sshPassword: 'new-ssh' });
    expect(await store.passwordFor(reentered.id)).toBe('new-db');
    expect((await store.sshCredentialsFor(reentered)).password).toBe('new-ssh');
  });

  it('连接目标写盘失败时保留正在使用的配置', async () => {
    const first = await store.save({ config: baseCfg(), password: 'pwd' });
    mkdirSync(join(dir, 'connections.json.tmp'));
    await expect(store.save({ config: { ...first, host: 'other-host' } })).rejects.toThrow();
    expect(store.get(first.id)?.host).toBe(first.host);
    expect(JSON.parse(rawFile()).connections[0].host).toBe(first.host);
  });

  it.each([true, false])('SSH 密码与数据库密码独立处理（加密可用 %s）', async (available) => {
    if (!available) store = new ConnectionStore(dir, new SecretStore(unavailableStorage()));
    const config = baseCfg();
    config.ssh = { ...config.ssh, enabled: true, host: 'jump', user: 'ssh-user', authType: 'password' };
    const saved = await store.save({ config, password: 'db-secret', sshPassword: 'jump-secret' });
    expect(await store.passwordFor(saved.id)).toBe(available ? 'db-secret' : null);
    expect(await store.sshCredentialsFor(saved)).toEqual({ password: available ? 'jump-secret' : null, passphrase: null });
    expect(saved.promptEveryTime).toBe(!available);
    expect(Boolean(saved.ssh.promptEveryTime)).toBe(!available);
    expect(rawFile()).not.toMatch(/db-secret|jump-secret/);
    if (available) {
      const edited = await store.save({ config: { ...saved, name: '新名字' }, promptEveryTime: true });
      expect(await store.passwordFor(edited.id)).toBeNull();
      expect((await store.sshCredentialsFor(edited)).password).toBe('jump-secret');
    }
  });

  it('新目录没有连接，不该报错也不该造文件', () => {
    expect(store.listConnections()).toEqual([]);
    expect(existsSync(join(dir, 'connections.json'))).toBe(false);
  });

  it('保存后密码以密文落盘，磁盘上搜不到明文', async () => {
    await store.save({
      config: baseCfg(),
      password: 'super_secret_pwd',
    });
    const raw = rawFile();
    expect(raw).not.toContain('super_secret_pwd');
    // 落盘的是密文：① 不含原文 ② 是合法 base64 ③ 能解回原文。
    // ⚠️ 不要断言密文的【字面值】—— 那会把测试钉死在替身的实现细节上，
    //    密钥轮换一改盐格式就全红，而产品行为其实完全正确。
    const enc = store.get('c1')?.passwordEnc ?? '';
    expect(enc).not.toContain('super_secret_pwd');
    expect(() => Buffer.from(enc, 'base64').toString('base64')).not.toThrow();
    expect(Buffer.from(enc, 'base64').toString('utf8')).toContain('super_secret_pwd');
    expect(await store.passwordFor('c1')).toBe('super_secret_pwd');
  });

  it('能取回明文密码用于建连', async () => {
    await store.save({ config: baseCfg(), password: 'p@ss' });
    expect(await store.passwordFor('c1')).toBe('p@ss');
  });

  it('promptEveryTime 连接不落任何密文，取密码返回 null', async () => {
    await store.save({ config: baseCfg(), password: 'x', promptEveryTime: true });
    expect(store.get('c1')?.passwordEnc).toBeNull();
    expect(store.get('c1')?.promptEveryTime).toBe(true);
    expect(rawFile()).not.toContain('ENC:x');
    expect(await store.passwordFor('c1')).toBeNull();
  });

  it.each(['mysql', 'postgresql'] as const)('新建 %s 手输连接没有新凭据时，不探测钥匙串', async (type) => {
    const storage = new FakeSafeStorage();
    const probe = vi.spyOn(storage, 'isEncryptionAvailable');
    const cold = new ConnectionStore(dir, new SecretStore(storage));
    const config = baseCfg({ type, postgres: type === 'postgresql' ? { sslMode: 'disable' } : undefined });

    const saved = await cold.save({ config, promptEveryTime: true }, 'create');

    expect(saved).toMatchObject({ promptEveryTime: true, passwordEnc: null });
    expect(JSON.parse(rawFile()).connections[0]).toMatchObject({ id: config.id, promptEveryTime: true, passwordEnc: null });
    expect(await cold.passwordFor(config.id)).toBeNull();
    expect(await cold.sshCredentialsFor(saved)).toEqual({ password: null, passphrase: null });
    expect(probe).not.toHaveBeenCalled();
  });

  it('无新凭据的普通编辑保留旧的数据库和 SSH 密文，不探测钥匙串', async () => {
    const config = baseCfg();
    config.ssh = { ...config.ssh, enabled: true, host: 'jump', user: 'ssh-user', authType: 'password' };
    const original = await store.save({ config, password: 'old-db', sshPassword: 'old-ssh' });
    const storage = unavailableStorage();
    const probe = vi.spyOn(storage, 'isEncryptionAvailable');
    const cold = new ConnectionStore(dir, new SecretStore(storage));

    const saved = await cold.save({ config: { ...original, name: 'renamed' } });

    expect(probe).not.toHaveBeenCalled();
    expect(saved.passwordEnc).toBe(original.passwordEnc);
    expect(saved.ssh.passwordEnc).toBe(original.ssh.passwordEnc);
    expect(saved.promptEveryTime).toBe(false);
    expect(JSON.parse(rawFile()).connections[0]).toMatchObject({
      name: 'renamed', passwordEnc: original.passwordEnc, ssh: { passwordEnc: original.ssh.passwordEnc },
    });
  });

  it('🔴 safeStorage 不可用时：不落密文且强制每次手输（绝不明文兜底）', async () => {
    const s = new SecretStore(unavailableStorage());
    await s.init();
    const st = new ConnectionStore(dir, s);
    const saved = await st.save({ config: baseCfg(), password: 'plaintext_risk' });

    expect(saved.passwordEnc).toBeNull();
    expect(saved.promptEveryTime).toBe(true);
    // 磁盘上既不该有明文，也不该有密文
    expect(rawFile()).not.toContain('plaintext_risk');
    expect(rawFile()).not.toContain('s4lt');
  });

  it('更新时未传密码 → 保留原密文（不该把密码悄悄清空）', async () => {
    await store.save({ config: baseCfg(), password: 'keep_me' });
    await store.save({ config: baseCfg({ name: 'prod-renamed' }) });
    expect(store.get('c1')?.name).toBe('prod-renamed');
    expect(await store.passwordFor('c1')).toBe('keep_me');
  });

  it('配置校验不通过时拒绝保存（如主机名为空）', async () => {
    await expect(store.save({ config: baseCfg({ host: '' }) })).rejects.toThrow(/校验未通过/);
  });

  it('删除连接', async () => {
    await store.save({ config: baseCfg(), password: 'x' });
    expect(store.remove('c1')).toBe(true);
    expect(store.remove('c1')).toBe(false);
    expect(store.get('c1')).toBeNull();
  });

  it('auditPlaintext 自检：正常保存后无告警', async () => {
    await store.save({ config: baseCfg(), password: 'abc' });
    expect(store.auditPlaintext()).toEqual([]);
  });

  it('🔴 强行塞入明文密码字段 → 落盘时抛错，文件不被污染', async () => {
    // 直接绕过 save() 往内存列表里塞一条带明文 password 的记录，
    // 模拟"有人在别处引入了未加密字段"的事故场景
    const cfg = baseCfg() as any;
    cfg.password = 'leaked_plain';
    (store as any).list = [cfg];

    expect(() => (store as any).writeToDisk()).toThrow(PlaintextSecretError);
    expect(existsSync(join(dir, 'connections.json'))).toBe(false);
  });

  it('配置文件损坏时当作空列表，不让应用起不来', () => {
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(join(dir, 'connections.json'), '{ 这不是合法 JSON', 'utf8');
    const s = new ConnectionStore(dir, secrets);
    expect(s.listConnections()).toEqual([]);
  });

  // ---------- 0.8.0（P1-8）：损坏/版本不符不再静默清空 ----------

  it('🔴 配置文件损坏时：原文件被备份、留痕，且不覆盖原文件', () => {
    const { writeFileSync, readdirSync } = require('node:fs') as typeof import('node:fs');
    const corrupt = '{ 这不是合法 JSON';
    writeFileSync(join(dir, 'connections.json'), corrupt, 'utf8');
    const s = new ConnectionStore(dir, secrets);

    // 降级为空（应用仍能起）
    expect(s.listConnections()).toEqual([]);
    // 留痕：kind=corrupt，带备份路径
    const problem = s.takeLoadProblem();
    expect(problem).not.toBeNull();
    expect(problem?.kind).toBe('corrupt');
    expect(problem?.backupPath).toBeTruthy();
    // 原文件仍在、内容一字未改（备份是 copy 不是 rename）
    expect(readFileSync(join(dir, 'connections.json'), 'utf8')).toBe(corrupt);
    // 备份文件确实生成了（connections.json.bak.<时间戳>）
    const baks = readdirSync(dir).filter((f: string) => f.startsWith('connections.json.bak.'));
    expect(baks.length).toBe(1);
    expect(readFileSync(join(dir, baks[0]), 'utf8')).toBe(corrupt);
  });

  it('takeLoadProblem 读后清除：只告知一次，不反复打扰', () => {
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(join(dir, 'connections.json'), '坏文件', 'utf8');
    const s = new ConnectionStore(dir, secrets);
    expect(s.takeLoadProblem()).not.toBeNull();
    // 第二次读取应为 null（已经告知过，不再重复）
    expect(s.takeLoadProblem()).toBeNull();
  });

  it('🔴 版本不兼容：留痕 kind=version，不做猜测性迁移', () => {
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(
      join(dir, 'connections.json'),
      JSON.stringify({ version: 999, connections: [{ id: 'old' }] }),
      'utf8',
    );
    const s = new ConnectionStore(dir, secrets);
    expect(s.listConnections()).toEqual([]);
    const problem = s.takeLoadProblem();
    expect(problem?.kind).toBe('version');
    expect(problem?.backupPath).toBeTruthy();
  });

  it('对照：正常文件不留痕（否则每次启动都弹假告警）', async () => {
    await store.save({ config: baseCfg(), password: 'ok' });
    const reopened = new ConnectionStore(dir, secrets);
    expect(reopened.listConnections()).toHaveLength(1);
    expect(reopened.takeLoadProblem()).toBeNull();
  });

  it('对照：全新目录（无配置文件）不留痕、也不备份', () => {
    const s = new ConnectionStore(dir, secrets);
    expect(s.takeLoadProblem()).toBeNull();
    const { readdirSync } = require('node:fs') as typeof import('node:fs');
    expect(readdirSync(dir).filter((f: string) => f.includes('.bak.')).length).toBe(0);
  });

  it('版本不兼容的旧文件当作空列表，不做猜测性迁移', () => {
    const { writeFileSync } = require('node:fs') as typeof import('node:fs');
    writeFileSync(
      join(dir, 'connections.json'),
      JSON.stringify({ version: 999, connections: [{ id: 'old' }] }),
      'utf8',
    );
    const s = new ConnectionStore(dir, secrets);
    expect(s.listConnections()).toEqual([]);
  });

  it('重新打开目录能读回连接（持久化真的生效）', async () => {
    await store.save({ config: baseCfg(), password: 'persisted' });
    const reopened = new ConnectionStore(dir, secrets);
    expect(reopened.get('c1')?.name).toBe('prod');
    expect(await reopened.passwordFor('c1')).toBe('persisted');
  });

  // ---------- 密钥轮换（Electron 44 safeStorage 语义）----------

  it('🔴 密钥轮换后：密文真的变了，替换后仍能解出同一明文', async () => {
    const saved = await store.save({ config: baseCfg(), password: 'rotate-pw' });
    const oldCipher = saved.passwordEnc!;

    // 密钥轮换：同一明文产出不同密文 —— 真实 safeStorage 就是这个行为
    (secrets as any).safeStorage.bumpKey();
    const newCipher = await secrets.encrypt('rotate-pw');
    expect(newCipher).not.toBe(oldCipher); // 否则这条测试恒等，等于没测

    const hits = await store.replaceCipher(oldCipher, newCipher);

    expect(hits).toBe(1);
    expect(store.get('c1')?.passwordEnc).toBe(newCipher);
    expect(await store.passwordFor('c1')).toBe('rotate-pw');
    // 明文始终没进过磁盘
    expect(rawFile()).not.toContain('rotate-pw');
  });

  it('同一密文出现在 SSH passphrase 上时也一并替换', async () => {
    const cfg = baseCfg() as any;
    cfg.ssh = { ...cfg.ssh, passphraseEnc: 'SHARED-CIPHER' };
    (store as any).list = [{ ...cfg, passwordEnc: 'SHARED-CIPHER' }];

    const hits = await store.replaceCipher('SHARED-CIPHER', 'NEW-CIPHER');
    expect(hits).toBe(2);
    expect(store.get('c1')?.passwordEnc).toBe('NEW-CIPHER');
    expect(store.get('c1')?.ssh?.passphraseEnc).toBe('NEW-CIPHER');
  });

  it('密文相同 / 空值 → 不写盘、返回 0（幂等且不做无谓 IO）', async () => {
    const saved = await store.save({ config: baseCfg(), password: 'x' });
    expect(await store.replaceCipher(saved.passwordEnc!, saved.passwordEnc!)).toBe(0);
    expect(await store.replaceCipher('', 'NEW')).toBe(0);
    expect(await store.replaceCipher('OLD', '')).toBe(0);
  });

  it('没有命中任何连接时返回 0 且不抛异常', async () => {
    await store.save({ config: baseCfg(), password: 'x' });
    expect(await store.replaceCipher('NOT-EXISTING-CIPHER', 'NEW')).toBe(0);
    expect(store.get('c1')?.passwordEnc).toBeTruthy();
  });
});

/**
 * P1-8 创建副本。
 *
 * 这一组的核心不是"能存下第二条连接"，而是**密文的来路**：渲染层拿到的
 * `passwordEnc` 只是 '' 占位符，副本想沿用密码只能由主进程按字节复制。
 * 复制错了（复制成 '' / 复制成别的连接的密文）都不会报错，
 * 只会得到一条"看着正常、一连就 Access denied"的连接 —— 只能用测试钉住。
 */
describe('创建副本（copySecretsFrom）', () => {
  it('副本沿用源连接已存密码，且源连接的密码不受影响', async () => {
    await store.save({ config: baseCfg(), password: 'p@ss' });
    const dup = await store.save({
      config: baseCfg({ id: 'c2', name: 'prod 副本' }),
      copySecretsFrom: 'c1',
    });

    expect(await store.passwordFor('c2')).toBe('p@ss');
    expect(await store.passwordFor('c1')).toBe('p@ss');
    // 拿到的必须是**真密文**，不是空串占位符（空串会让这条连接永远连不上）
    expect(dup.passwordEnc).toBeTruthy();
    expect(dup.passwordEnc).not.toBe('');
  });

  it('副本不覆盖源连接：两条都在，名字各自独立', async () => {
    await store.save({ config: baseCfg(), password: 'pw' });
    await store.save({ config: baseCfg({ id: 'c2', name: 'prod 副本' }), copySecretsFrom: 'c1' });

    expect(store.listConnections().map((c) => c.id).sort()).toEqual(['c1', 'c2']);
    expect(store.get('c1')?.name).toBe('prod');
    expect(store.get('c2')?.name).toBe('prod 副本');
  });

  it('副本给了新密码 → 用新密码，源连接不动', async () => {
    await store.save({ config: baseCfg(), password: 'old' });
    await store.save({
      config: baseCfg({ id: 'c2', name: 'prod 副本' }),
      password: 'brand-new',
      copySecretsFrom: 'c1',
    });

    expect(await store.passwordFor('c2')).toBe('brand-new');
    expect(await store.passwordFor('c1')).toBe('old');
  });

  it('源连接是「每次手输」→ 副本也手输，且不落任何密文', async () => {
    await store.save({ config: baseCfg(), password: 'x', promptEveryTime: true });
    const dup = await store.save({
      config: baseCfg({ id: 'c2', name: 'prod 副本', promptEveryTime: true }),
      copySecretsFrom: 'c1',
      promptEveryTime: true,
    });

    expect(dup.passwordEnc).toBeNull();
    expect(dup.promptEveryTime).toBe(true);
    expect(await store.passwordFor('c2')).toBeNull();
  });

  it('🔴 源连接不存在 → 显式报错，不静默产出没密码的连接', async () => {
    await expect(
      store.save({ config: baseCfg({ id: 'c2' }), copySecretsFrom: 'ghost' }),
    ).rejects.toThrow(/源连接不存在/);
    expect(store.get('c2')).toBeNull();
    // 报错不该把列表写坏
    expect(store.listConnections()).toEqual([]);
  });

  it('🔴 更新既有连接时忽略 copySecretsFrom（不能悄悄换掉密码来路）', async () => {
    await store.save({ config: baseCfg(), password: 'mine' });
    await store.save({ config: baseCfg({ id: 'c2', name: 'other' }), password: 'theirs' });

    await store.save({ config: baseCfg({ name: 'renamed' }), copySecretsFrom: 'c2' });

    expect(await store.passwordFor('c1')).toBe('mine');
  });

  it('副本的密文同样不落明文', async () => {
    await store.save({ config: baseCfg(), password: 'dup_secret_plain' });
    await store.save({ config: baseCfg({ id: 'c2', name: 'prod 副本' }), copySecretsFrom: 'c1' });

    expect(rawFile()).not.toContain('dup_secret_plain');
    expect(store.auditPlaintext()).toEqual([]);
  });
});
