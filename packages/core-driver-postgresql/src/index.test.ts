import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { PgDriver, pgTlsOptions, pgTypeParser } from './index.js';

const driverMocks = vi.hoisted(() => {
  const clients: Client[] = [];
  const cursorReads: { rows: unknown[][]; command: string; rowCount: number | null; fields: object[] }[] = [];
  const readHook: { current?: (callback: (error: Error) => void) => void } = {};
  class Client {
    constructor(readonly options: { stream?: () => import('node:stream').Duplex }) {
      clients.push(this);
    }
    on = vi.fn();
    connect = vi.fn(async () => undefined);
    end = vi.fn(async () => undefined);
    query = vi.fn((config: string | {
      text?: string;
      values?: unknown[];
      read?: unknown;
    }, _values?: unknown[]) => {
      if (typeof config === 'string') {
        return Promise.resolve({ rows: config.includes('pg_cancel_backend') ? [{ cancelled: true }] : [{ database: 'test_db' }] });
      }
      if (config.read) return config;
      const rows = config.text?.includes('current_database')
        ? [['test_db', '16.3', '63', 111, '2000']]
        : config.text?.includes('pg_cancel_backend') ? [[true]] : [];
      return Promise.resolve({ rows, fields: [], command: '', rowCount: null });
    });
  }
  class Cursor {
    static close = vi.fn(async () => undefined);
    read = vi.fn((_size, callback) => {
      if (readHook.current) return readHook.current(callback);
      const result = cursorReads.shift();
      callback(undefined, result?.rows ?? [], result);
    });
    close = Cursor.close;
  }
  return { Client, Cursor, clients, cursorReads, readHook };
});

vi.mock('pg', () => ({ default: { Client: driverMocks.Client } }));
vi.mock('pg-cursor', () => ({ default: driverMocks.Cursor }));

function makeDriver(options: Partial<ConstructorParameters<typeof PgDriver>[0]> = {}) {
  driverMocks.clients.length = 0;
  driverMocks.cursorReads.length = 0;
  driverMocks.readHook.current = undefined;
  return new PgDriver({
    host: 'database.example.test', port: 5432, user: 'test_user',
    password: null, database: 'test_db', ssl: false, ...options,
  });
}

describe('PostgreSQL 驱动', () => {
  it('区分四种 TLS 模式并以原始目标核对主机名', () => {
    expect(pgTlsOptions('disable', 'database.example.test', {})).toBe(false);
    expect(pgTlsOptions('require', 'database.example.test', {})).toMatchObject({ rejectUnauthorized: false });
    expect(pgTlsOptions('verify-ca', 'database.example.test', { ca: 'CA' })).toMatchObject({ rejectUnauthorized: true, ca: 'CA' });
    const full = pgTlsOptions('verify-full', 'database.example.test', {});
    expect(full && full.checkServerIdentity?.('wrong.example.test', {
      subject: { CN: 'database.example.test' }, subjectaltname: 'DNS:database.example.test',
    } as import('node:tls').PeerCertificate)).toBeUndefined();
    expect(full && full.checkServerIdentity?.('database.example.test', {
      subject: { CN: 'wrong.example.test' }, subjectaltname: 'DNS:wrong.example.test',
    } as import('node:tls').PeerCertificate)).toBeInstanceOf(Error);
  });

  it('管理连接的第二条 SSH 通道失败时先清理业务连接和隧道', async () => {
    const close = vi.fn(async () => undefined);
    const channel = new PassThrough();
    const streamFactory = vi.fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(channel)
      .mockRejectedValueOnce(new Error('第二条通道失败'));
    const driver = makeDriver({ streamFactory, tunnel: { close } });
    await expect(driver.connect()).rejects.toThrow('第二条通道失败');
    expect(driverMocks.clients).toHaveLength(1);
    expect(driverMocks.clients[0].end).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(channel.destroyed).toBe(true);
  });

  it('零行结果仍输出重名列描述，游标套在只读事务里', async () => {
    const driver = makeDriver();
    await driver.connect();
    const fields = [
      { name: 'same', dataTypeID: 20, tableID: 3, columnID: 1 },
      { name: 'same', dataTypeID: 1184, tableID: 3, columnID: 2 },
    ];
    driverMocks.cursorReads.push({ rows: [], command: 'SELECT', rowCount: 0, fields });
    const onFields = vi.fn();
    const onRow = vi.fn();
    await expect(driver.queryRows('SELECT id, ts FROM public.test', [], { onFields, onRow }))
      .resolves.toMatchObject({ command: 'SELECT', rowCount: 0 });
    expect(onFields).toHaveBeenCalledWith(fields);
    expect(onRow).not.toHaveBeenCalled();
    expect(driverMocks.clients[0].query.mock.calls.map(([q]) => typeof q === 'string' ? q : q.text))
      .toEqual(expect.arrayContaining(['BEGIN READ ONLY', 'ROLLBACK']));
    await driver.close();
  });

  it('在建连得到的 PID 上发管理连接取消，等业务回滚后才收尾', async () => {
    const driver = makeDriver();
    await driver.connect();
    let stopRead: (error: Error) => void = () => { throw new Error('游标尚未读取'); };
    let started: () => void = () => undefined;
    const reading = new Promise<void>(resolve => { started = resolve; });
    driverMocks.readHook.current = callback => { stopRead = callback; started(); };
    const pending = driver.queryRows('SELECT id FROM public.items', [], { onFields: vi.fn(), onRow: vi.fn() });
    const result = expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await reading;
    expect(await driver.cancel()).toBe(true);
    expect(driverMocks.clients[1].query).toHaveBeenCalledWith(
      'SELECT pg_catalog.pg_cancel_backend($1) AS cancelled', [111],
    );
    expect(driverMocks.clients[0].query).not.toHaveBeenCalledWith(expect.objectContaining({ text: 'ROLLBACK' }));
    stopRead(Object.assign(new Error('server cancelled'), { code: '57014' }));
    await result;
    expect(driverMocks.clients[0].query).toHaveBeenCalledWith(expect.objectContaining({ text: 'ROLLBACK' }));
    await driver.close();
  });

  it('会话解析器独立保留服务器返回的数字、时间、JSON 和字节值', () => {
    expect(pgTypeParser(20)('9007199254740993')).toBe('9007199254740993');
    expect(pgTypeParser(1700)('1.0000000000000000001')).toBe('1.0000000000000000001');
    expect(pgTypeParser(1184)('2026-12-14 12:30:45.123456+08')).toBe('2026-12-14 12:30:45.123456+08');
    expect(pgTypeParser(3802)('{"v": 9007199254740993}')).toBe('{"v": 9007199254740993}');
    expect(pgTypeParser(17)('\\x00ff')).toEqual(Buffer.of(0, 255));
    expect(pgTypeParser(17)('\\x')).toEqual(Buffer.alloc(0));
    expect(pgTypeParser(23)('42')).toBe(42);
    expect(pgTypeParser(16)('f')).toBe(false);
  });
});
