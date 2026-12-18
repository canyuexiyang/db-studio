import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RedisDriver, type RedisDriverOptions } from './index';
import { REDIS_EDIT_BYTES, REDIS_PAGE_BYTES, REDIS_STRING_CHUNK_BYTES } from './protocol';

const { createClient } = vi.hoisted(() => ({ createClient: vi.fn() }));
vi.mock('@redis/client', () => ({ createClient, RESP_TYPES: { BLOB_STRING: 36, NUMBER: 58 } }));

type Handler = (args: ReadonlyArray<string | Buffer>) => unknown;
const bytes = (value: string) => Buffer.from(value);

class RedisPeer extends EventEmitter {
  isReady = false;
  isOpen = false;
  readonly calls: (string | Buffer)[][] = [];

  constructor(private readonly respond: Handler) { super(); }

  async connect() {
    this.isOpen = true;
    this.isReady = true;
  }

  destroy() {
    this.isOpen = false;
    this.isReady = false;
    this.emit('destroy');
  }

  async sendCommand(args: ReadonlyArray<string | Buffer>) {
    this.calls.push([...args]);
    if (args[0] === 'INFO') return bytes('# Server\r\nredis_version:7.4.12\r\nredis_mode:standalone\r\n');
    if (args[0] === 'SELECT') {
      if (args[1] === '20') throw new Error('ERR DB index is out of range');
      return 'OK';
    }
    return this.respond(args);
  }
}

const options: RedisDriverOptions = {
  host: 'redis.example.invalid', port: 6379, user: '', password: null, redisDb: 14, redisAuth: 'none', ssl: false,
};

async function session(respond: Handler) {
  const peer = new RedisPeer(respond);
  createClient.mockReturnValueOnce(peer);
  const driver = new RedisDriver(options);
  await expect(driver.connect()).resolves.toMatchObject({ serverVersion: '7.4.12', redisDb: 14 });
  return { driver, peer };
}

function unexpected(args: ReadonlyArray<string | Buffer>): never {
  throw new Error(`Unexpected command ${String(args[0])}`);
}

beforeEach(() => createClient.mockReset());

describe('Redis 逻辑库发现', () => {
  const config = ['CONFIG', 'GET', 'databases'];

  it.each([8, 16, 32, 1024])('正式握手读取一次 %i 个 DB，面板仍拒绝 CONFIG', async count => {
    const peer = new RedisPeer(() => [bytes('databases'), bytes(String(count))]);
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver({ ...options, redisDb: 3 });
    await expect(driver.connect({ discoverCatalog: true })).resolves.toMatchObject({ redisDb: 3, redisCatalog: { count } });
    await expect(driver.command(6, config)).rejects.toMatchObject({ code: 'REDIS_INVALID_COMMAND' });
    expect(peer.calls).toEqual([['INFO', 'server'], ['SELECT', '3'], config]);
    await driver.close();
  });

  it('普通测试连接与选库失败都不探测', async () => {
    const { driver, peer } = await session(unexpected);
    expect(peer.calls).toEqual([['INFO', 'server'], ['SELECT', '14']]);
    await driver.close();
    const refused = new RedisPeer(unexpected);
    createClient.mockReturnValueOnce(refused);
    await expect(new RedisDriver({ ...options, redisDb: 20 }).connect({ discoverCatalog: true }))
      .rejects.toMatchObject({ code: 'REDIS_INVALID_DB' });
    expect(refused.calls).toEqual([['INFO', 'server'], ['SELECT', '20']]);
  });

  it.each([
    { reply: new Error('NOPERM denied'), reason: 'denied' },
    { reply: new Error('ERR unknown command CONFIG'), reason: 'unsupported' },
    { reply: ['databases', '1025'], reason: 'oversized' },
    { reply: ['databases', '9'.repeat(200)], reason: 'oversized' },
    ...[[], null, {}, ['other', '16'], ['databases', '16', 'db'], ['databases', 16],
      ['databases', '0'], ['databases', '-1'], ['databases', '1.5'], ['databases', ' 16'], ['databases', '16\n']]
      .map(reply => ({ reply, reason: 'invalid' })),
  ])('按 $reason 降级，原会话仍可使用', async ({ reply, reason }) => {
    const peer = new RedisPeer(([command]) => {
      if (command === 'PING') return 'PONG';
      if (reply instanceof Error) throw reply;
      return reply;
    });
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver(options);
    const handshake = await driver.connect({ discoverCatalog: true });
    expect(handshake.redisCatalog).toEqual({ reason });
    await driver.ping();
    expect(peer.calls).toEqual([['INFO', 'server'], ['SELECT', '14'], config, ['PING']]);
    await driver.close();
  });

  it.each([
    [new Error('NOAUTH authentication required'), 'NOAUTH'],
    [new Error('WRONGPASS denied'), 'WRONGPASS'],
    [new Error('MOVED 0 elsewhere'), 'MOVED'],
    [Object.assign(new Error('disconnected'), { code: 'ECONNRESET' }), 'ECONNRESET'],
  ])('不把 %s 当成可用连接', async (error, code) => {
    const peer = new RedisPeer(() => { throw error; });
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver(options);
    await expect(driver.connect({ discoverCatalog: true })).rejects.toMatchObject({ code });
    expect(driver.connected).toBe(false);
    expect(peer.isOpen).toBe(false);
  });

  it('探测未返回时不允许扫描，主动断开后不能用迟到结果恢复连接', async () => {
    let finish!: (reply: string[]) => void;
    const slow = new Promise<string[]>(resolve => { finish = resolve; });
    const peer = new RedisPeer(() => slow);
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver(options);
    const connecting = driver.connect({ discoverCatalog: true });
    await vi.waitFor(() => expect(peer.calls).toContainEqual(config), { timeout: 300 });
    await expect(driver.scan(2, {})).rejects.toMatchObject({ code: 'REDIS_DISCONNECTED' });
    await driver.close();
    finish(['databases', '16']);
    await expect(connecting).rejects.toMatchObject({ code: 'REDIS_DISCONNECTED' });
    expect(driver.serverVersion).toBeNull();
    expect(peer.calls).toEqual([['INFO', 'server'], ['SELECT', '14'], config]);
  });

  it('探测超时释放连接，不冒充权限受限', async () => {
    const peer = new RedisPeer(() => new Promise(() => {}));
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver({ ...options, commandTimeoutMs: 20 });
    await expect(driver.connect({ discoverCatalog: true })).rejects.toMatchObject({ code: 'REDIS_TIMEOUT' });
    expect(peer.isOpen).toBe(false);
  });
});

describe('Redis 建连错误指引', () => {
  it.each([
    [new Error('Connection timeout'), 'REDIS_TIMEOUT', /连接超时.*检查网络和端口.*确认目标端口支持 TLS/],
    [Object.assign(new Error('socket details'), { code: 'EAI_AGAIN' }), 'EAI_AGAIN', /域名解析/],
    [Object.assign(new Error('socket details'), { code: 'ENETUNREACH' }), 'ENETUNREACH', /网络不可达/],
    [Object.assign(new Error('socket details'), { code: 'EHOSTUNREACH' }), 'EHOSTUNREACH', /主机不可达/],
    [Object.assign(new Error('socket details'), { code: 'ETIMEDOUT' }), 'ETIMEDOUT', /连接超时.*检查网络和端口.*确认目标端口支持 TLS/],
    [Object.assign(new Error('socket details'), { code: 'ECONNRESET' }), 'ECONNRESET', /连接已重置.*检查网络和端口.*确认目标端口支持 TLS/],
    [Object.assign(new Error('socket details'), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }), 'ERR_TLS_CERT_ALTNAME_INVALID', /^Redis TLS 证书与目标主机名不匹配$/],
    [new Error('WRONGPASS socket details'), 'WRONGPASS', /^Redis ACL 认证失败。请核对用户名、密码及该用户是否已启用。若服务端只设了密码，请选择「仅密码」。$/],
  ])('按握手信号提示并脱敏：%s', async (error, code, message) => {
    const peer = new RedisPeer(unexpected);
    vi.spyOn(peer, 'connect').mockRejectedValueOnce(error);
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver({ ...options, ssl: { rejectUnauthorized: true }, redisAuth: 'acl', user: 'root', password: 'fixture-only' });
    await expect(driver.connect()).rejects.toMatchObject({ code, message: expect.stringMatching(message) });
    expect(createClient).toHaveBeenCalledOnce();
  });

  it('默认用户明确不需要密码时保留 ERR，指引选择认证方式', async () => {
    const peer = new RedisPeer(unexpected);
    vi.spyOn(peer, 'connect').mockRejectedValueOnce(new Error(
      'ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?',
    ));
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver({ ...options, redisAuth: 'password', password: 'fixture-only' });
    await expect(driver.connect()).rejects.toMatchObject({ code: 'ERR', message: expect.stringMatching(/default 用户未配置密码.*无认证.*ACL/) });
  });

  it('无认证的客户端在读取服务信息时收到 NOAUTH 也能提示所需认证', async () => {
    const peer = new RedisPeer(unexpected);
    vi.spyOn(peer, 'sendCommand').mockRejectedValueOnce(new Error('NOAUTH fixture-only'));
    createClient.mockReturnValueOnce(peer);
    const driver = new RedisDriver(options);
    await expect(driver.connect()).rejects.toMatchObject({
      code: 'NOAUTH', message: 'Redis 要求认证。请按服务端配置选择「仅密码」或「ACL 用户名与密码」。',
    });
  });
});

describe('Redis 浏览与只读命令', () => {
  it('保留非零空页、重复键及超 COUNT 的键，随后原样发送 64 位游标', async () => {
    const cursor = '18446744073709551615';
    const key = Buffer.from([0xff, 0, 0x3a]);
    const keys = Array.from({ length: 125 }, (_, i) => bytes(`prefix:${i}`));
    const { driver, peer } = await session(args => {
      if (args[0] === 'SCAN') return args[1] === '0' ? [bytes(cursor), []] : [bytes('0'), [key, key, ...keys]];
      if (args[0] === 'TYPE') return 'string';
      if (args[0] === 'PTTL') return '9007199254740993';
      return unexpected(args);
    });

    await expect(driver.scan(14, { pattern: bytes('prefix?') })).resolves.toEqual({ cursor, keys: [], truncated: false });
    const page = await driver.scan(14, { cursor, pattern: bytes('prefix?') });
    expect(page.keys).toHaveLength(keys.length + 1);
    expect(page.keys[0]).toEqual({ key: new Uint8Array(key), type: 'string', ttlMs: '9007199254740993' });
    expect(page.truncated).toBe(false);
    expect(peer.calls.filter(args => args[0] === 'SCAN')).toEqual([
      ['SCAN', '0', 'MATCH', bytes('prefix\\?*'), 'COUNT', '100'],
      ['SCAN', cursor, 'MATCH', bytes('prefix\\?*'), 'COUNT', '100'],
    ]);
    expect(peer.calls.filter(args => args[0] === 'TYPE')).toHaveLength(126);
  });

  it('紧凑 Hash 单次返回超过 COUNT 时保留完整字段和空值，预算溢出才截断', async () => {
    const large = Buffer.alloc(REDIS_PAGE_BYTES);
    const fields = Array.from({ length: 150 }, (_, i) => [bytes(String(i)), bytes('')]).flat();
    const { driver } = await session(([command, key]) => {
      switch (command) {
        case 'TYPE': return 'hash';
        case 'PTTL': return '-1';
        case 'HLEN': return '150';
        case 'HSCAN': return [bytes('0'), String(key) === 'large' ? [bytes('large'), large] : fields];
        default: return unexpected([command]);
      }
    });
    const detail = await driver.read(14, bytes('normal'));
    expect(detail.entries).toHaveLength(150);
    expect(detail.entries[149]).toEqual({ type: 'hash', field: new Uint8Array(bytes('149')), value: new Uint8Array() });
    expect(detail.truncated).toBe(false);
    await expect(driver.read(14, bytes('large'))).resolves.toMatchObject({ entries: [], truncated: true });
  });

  it('命令游标保持二维回复，非法命令在发送 SELECT 之前被拒绝', async () => {
    const cursor = '18446744073709551615';
    const key = bytes('visible');
    const { driver, peer } = await session(args => args[0] === 'SCAN' ? [bytes(cursor), [key]] : unexpected(args));
    await expect(driver.command(15, ['SCAN', '0'])).resolves.toEqual({
      value: [cursor, [new Uint8Array(key)]], cursor, truncated: false,
    });
    const calls = peer.calls.length;
    await expect(driver.command(14, ['SET', key, 'secret'])).rejects.toMatchObject({ code: 'REDIS_INVALID_COMMAND' });
    expect(peer.calls).toHaveLength(calls);
  });

  it('串行切换逻辑 DB，拒绝服务端不可用编号且不回落', async () => {
    const { driver, peer } = await session(args => args[0] === 'PING' ? 'PONG' : unexpected(args));
    await Promise.all([driver.command(15, ['PING']), driver.command(14, ['PING'])]);
    await expect(driver.command(20, ['PING'])).rejects.toMatchObject({ code: 'REDIS_INVALID_DB' });
    await driver.command(14, ['PING']);
    expect(peer.calls.slice(2)).toEqual([
      ['SELECT', '15'], ['PING'], ['SELECT', '14'], ['PING'], ['SELECT', '20'], ['PING'],
    ]);
  });

  it('取消时销毁等待回复的连接，不续发读取，重连后重新选库', async () => {
    let scanning!: () => void;
    const entered = new Promise<void>(resolve => { scanning = resolve; });
    const { driver, peer } = await session(args => {
      if (args[0] !== 'SCAN') return unexpected(args);
      scanning();
      return new Promise((_, reject) => {
        peer.once('destroy', () => reject(new Error('ECONNRESET')));
      });
    });
    const oldScan = driver.scan(15, {});
    const rejection = expect(oldScan).rejects.toMatchObject({ code: 'REDIS_CANCELLED', reusable: false });
    await entered;
    const queued = driver.command(14, ['PING']);
    const queuedRejection = expect(queued).rejects.toMatchObject({ code: 'REDIS_DISCONNECTED' });
    await expect(driver.cancel()).resolves.toBe(true);
    await rejection;
    await queuedRejection;
    expect(peer.calls.map(args => args[0])).toEqual(['INFO', 'SELECT', 'SELECT', 'SCAN']);
    expect(driver.connected).toBe(false);

    const fresh = new RedisPeer(([command]) => command === 'PING' ? 'PONG' : unexpected([command]));
    createClient.mockReturnValueOnce(fresh);
    await driver.connect();
    await driver.command(15, ['PING']);
    expect(fresh.calls.slice(1)).toEqual([['SELECT', '14'], ['SELECT', '15'], ['PING']]);
  });
});

describe('Redis 写入预演与提交', () => {
  it.each([['两次分片之间', true], ['完整读取后', false]])('拒绝%s被等长覆盖的旧 String 草稿', async (_label, betweenChunks) => {
    const original = Buffer.alloc(REDIS_STRING_CHUNK_BYTES + 1, 65);
    const external = Buffer.alloc(original.length, 66);
    let current = original;
    const { driver, peer } = await session(([command, key, from, to]) => {
      switch (command) {
        case 'TYPE': return 'string';
        case 'PTTL': return '-1';
        case 'PEXPIRETIME': return '-1';
        case 'STRLEN': return String(current.length);
        case 'GETRANGE': return current.subarray(Number(from), Number(to) + 1);
        default: return unexpected([command, key]);
      }
    });
    const key = bytes('concurrent');
    const first = await driver.read(14, key);
    if (betweenChunks) current = external;
    const second = await driver.read(14, key, { offset: first.nextOffset! });
    if (!betweenChunks) current = external;
    const before = Buffer.concat([first, second].map(({ entries }) => {
      const entry = entries[0];
      if (entry.type !== 'string') throw new Error('需要两批 String');
      return entry.value;
    }));
    const value = Buffer.from(before);
    value[value.length - 1] = 67;
    const edit = { kind: 'set-string', before, value } as const;
    const outcome = await driver.prepareMutation(14, key, edit).then(() => 'prepared', (error: { code?: string }) => error.code);
    expect(outcome).toBe('REDIS_MUTATION_CHANGED');
    expect(peer.calls.map(args => args[0])).not.toContain('SET');
    expect(current).toEqual(external);
  });

  it('完整预演分片 String，内部命令独立于可见预演，并回读 SET XX KEEPTTL', async () => {
    const original = Buffer.alloc(REDIS_STRING_CHUNK_BYTES + 1, 7);
    const target = bytes('next');
    let current = original;
    const { driver, peer } = await session(([command, key, from, to]) => {
      switch (command) {
        case 'TYPE': return 'string';
        case 'PEXPIRETIME': return '9007199254740993';
        case 'STRLEN': return String(current.length);
        case 'GETRANGE': return current.subarray(Number(from), Number(to) + 1);
        case 'WATCH':
        case 'MULTI': return 'OK';
        case 'SET': return 'QUEUED';
        case 'EXEC': current = target; return ['OK'];
        default: return unexpected([command, key]);
      }
    });
    const key = bytes('binary');
    const plan = await driver.prepareMutation(14, key, { kind: 'set-string', before: original, value: target });
    expect(plan.preview.before).toEqual(new Uint8Array(original));
    expect(plan.preview.expiresAtMs).toBe('9007199254740993');
    plan.preview.args[1] = bytes('render-side change');
    await expect(driver.commitMutation(plan)).resolves.toEqual({ status: 'applied', reply: 'OK' });
    expect(peer.calls.find(args => args[0] === 'SET')).toEqual(['SET', key, target, 'XX', 'KEEPTTL']);
    expect(peer.calls.filter(args => args[0] === 'GETRANGE').map(args => args.slice(2))).toEqual(
      Array.from({ length: 3 }, () => ['0', String(REDIS_EDIT_BYTES)]),
    );
    await expect(driver.commitMutation(plan)).rejects.toMatchObject({ code: 'REDIS_STALE_PLAN' });
  });

  it('String 超过完整编辑预算时停止读取', async () => {
    const { driver, peer } = await session(([command]) => {
      if (command === 'TYPE') return 'string';
      if (command === 'PEXPIRETIME') return '-1';
      if (command === 'STRLEN') return String(REDIS_EDIT_BYTES + 1);
      return unexpected([command]);
    });
    await expect(driver.prepareMutation(14, bytes('large'), { kind: 'set-string', before: bytes(''), value: bytes('new') }))
      .rejects.toMatchObject({ code: 'REDIS_EDIT_LIMIT' });
    expect(peer.calls.map(args => args[0])).not.toContain('GETRANGE');
  });

  it('String 在长度检查后增长时只读取上限加一字节，拒绝旧草稿', async () => {
    const { driver, peer } = await session(([command, key, from, to]) => {
      if (command === 'TYPE') return 'string';
      if (command === 'PEXPIRETIME') return '-1';
      if (command === 'STRLEN') return '1';
      if (command === 'GETRANGE') return Buffer.alloc(Number(to) - Number(from) + 1, 65);
      return unexpected([command, key]);
    });
    await expect(driver.prepareMutation(14, bytes('growing'), { kind: 'set-string', before: bytes('A'), value: bytes('B') }))
      .rejects.toMatchObject({ code: 'REDIS_EDIT_LIMIT' });
    expect(peer.calls.filter(args => args[0] === 'GETRANGE').map(args => args.slice(2))).toEqual([['0', String(REDIS_EDIT_BYTES)]]);
  });

  it('Hash 字段 TTL 变化导致冲突；绝对过期时刻相差 1 毫秒也不发送 MULTI', async () => {
    let expires = '9007199254740993';
    let fieldTtl: string | null = '-1';
    const { driver, peer } = await session(([command]) => {
      switch (command) {
        case 'TYPE': return 'hash';
        case 'PEXPIRETIME': return expires;
        case 'HPTTL': return fieldTtl === null ? null : [fieldTtl];
        case 'HSTRLEN': return '3';
        case 'HGET': return bytes('old');
        case 'WATCH':
        case 'UNWATCH': return 'OK';
        default: return unexpected([command]);
      }
    });
    const key = bytes('hash');
    const edit = { kind: 'set-hash-field', field: bytes('field'), value: bytes('new') } as const;
    const plan = await driver.prepareMutation(14, key, edit);
    expires = '9007199254740992';
    await expect(driver.commitMutation(plan)).resolves.toMatchObject({ status: 'conflict' });
    const second = await driver.prepareMutation(14, key, edit);
    fieldTtl = '100';
    await expect(driver.commitMutation(second)).resolves.toMatchObject({ status: 'conflict' });
    expect(peer.calls.map(args => args[0])).not.toContain('MULTI');
    expect(peer.calls.filter(args => args[0] === 'UNWATCH')).toHaveLength(2);
    await expect(driver.prepareMutation(14, key, edit)).rejects.toMatchObject({ code: 'REDIS_HASH_TTL' });
    fieldTtl = '-1';
    const expired = await driver.prepareMutation(14, key, edit);
    fieldTtl = null;
    await expect(driver.commitMutation(expired)).resolves.toMatchObject({ status: 'conflict' });
  });

  it('HSET 对已有字段返回 0 时识别提交且真实回读；EXEC 回执丢失时禁止重发', async () => {
    let current = bytes('old');
    let lost = false;
    const { driver, peer } = await session(([command]) => {
      switch (command) {
        case 'TYPE': return 'hash';
        case 'PEXPIRETIME': return '-1';
        case 'HPTTL': return ['-1'];
        case 'HSTRLEN': return '3';
        case 'HGET': return current;
        case 'WATCH':
        case 'MULTI': return 'OK';
        case 'HSET': return 'QUEUED';
        case 'EXEC':
          if (lost) {
            peer.destroy();
            throw new Error('socket closed before reply');
          }
          current = bytes('new');
          return ['0'];
        default: return unexpected([command]);
      }
    });
    const key = bytes('hash');
    const edit = { kind: 'set-hash-field', field: bytes('field'), value: bytes('new') } as const;
    const plan = await driver.prepareMutation(14, key, edit);
    await expect(driver.commitMutation(plan)).resolves.toEqual({ status: 'applied', reply: 0 });
    expect(peer.calls.at(-1)).toEqual(['HGET', key, edit.field]);
    lost = true;
    const second = await driver.prepareMutation(14, key, edit);
    await expect(driver.commitMutation(second)).resolves.toMatchObject({ status: 'unknown' });
    expect(peer.calls.filter(args => args[0] === 'EXEC')).toHaveLength(2);
    expect(driver.connected).toBe(false);
  });

  it('在 MULTI 后重新检查写权限并 DISCARD，同一驱动重连后拒绝旧预演', async () => {
    const responder: Handler = ([command]) => {
      switch (command) {
        case 'TYPE': return 'set';
        case 'PEXPIRETIME': return '-1';
        case 'SISMEMBER':
        case 'SCARD': return '1';
        case 'WATCH':
        case 'MULTI':
        case 'DISCARD': return 'OK';
        default: return unexpected([command]);
      }
    };
    const { driver, peer } = await session(responder);
    const edit = { kind: 'remove-set-member', member: bytes('last') } as const;
    const key = bytes('set');
    const plan = await driver.prepareMutation(14, key, edit);
    expect(plan.preview.removesKey).toBe(true);
    const permission = vi.fn()
      .mockImplementationOnce(() => undefined)
      .mockImplementation(() => { throw new Error('readonly'); });
    await expect(driver.commitMutation(plan, permission)).rejects.toThrow('readonly');
    expect(peer.calls.at(-1)).toEqual(['DISCARD']);
    expect(peer.calls.some(args => args[0] === 'SREM' || args[0] === 'EXEC')).toBe(false);
    const stale = await driver.prepareMutation(14, key, edit);
    await driver.close();
    createClient.mockReturnValueOnce(new RedisPeer(responder));
    await driver.connect();
    await expect(driver.commitMutation(stale)).rejects.toMatchObject({ code: 'REDIS_STALE_PLAN' });
  });
});
