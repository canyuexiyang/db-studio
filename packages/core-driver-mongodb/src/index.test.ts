import { describe, expect, it, vi } from 'vitest';
import { BSON } from 'mongodb';
import { MongoDriver } from './index';

const observed = vi.hoisted(() => ({
  readOptions: [] as Record<string, unknown>[],
  updateOne: vi.fn(),
  hello: { isWritablePrimary: true } as Record<string, unknown>,
  publishRole: undefined as ((type: string) => void) | undefined,
}));
const collectionUuid = '10293847aabbccddff99000000112233';

vi.mock('mongodb', async importOriginal => {
  const native = await importOriginal<typeof import('mongodb')>();
  const document = native.BSON.serialize({ _id: new native.BSON.ObjectId('64b000000000000000000042'), note: 'before' });
  function cursor<T>(items: T[]) {
    return {
      next: async () => items.shift() ?? null,
      close: async () => {},
      bufferedCount: () => items.length,
      get closed() { return items.length === 0; },
    };
  }
  return {
    ...native,
    MongoClient: class {
      on(_event: string, handler: (event: { newDescription: { type: string } }) => void) {
        observed.publishRole = type => handler({ newDescription: { type } });
      }
      async connect() {}
      async close() {}
      db() {
        return {
          command: async (query: Record<string, number>) => query.hello ? observed.hello : { version: '8.0.40' },
          listCollections: () => cursor([{
            type: 'collection', info: { uuid: new native.BSON.Binary(Buffer.from(collectionUuid, 'hex'), 4) },
          }]),
          collection: () => ({
            find: (_query: unknown, options: Record<string, unknown>) => {
              observed.readOptions.push(options);
              return cursor([document]);
            },
            updateOne: observed.updateOne,
          }),
        };
      }
    },
  };
});

describe('MongoDriver 原生文档详情', () => {
  it('原生读和写后回读携带已核对的 UUID，投影详情省略', async () => {
    observed.updateOne.mockResolvedValue({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
    const driver = new MongoDriver({
      host: 'localhost', port: 27017, user: '', password: null, mongoAuth: 'none', ssl: false, commandTimeoutMs: 9500,
    });
    await driver.connect();
    const ref = { database: 'sample', collection: 'docs', kind: 'collection' } as const;
    try {
      const page = await driver.query(ref);
      const rowToken = page.rows[0].token!;
      const detail = await driver.readDocument(ref, rowToken);
      expect(detail.collectionIdentity).toBe(collectionUuid);
      expect(BSON.EJSON.parse(detail.canonical).note).toBe('before');
      const plan = await driver.prepareMutation(ref, rowToken, [{ path: ['note'], value: '"after"' }], detail.token!);
      expect(await driver.applyMutation(plan)).toMatchObject({
        status: 'applied', document: { collectionIdentity: collectionUuid },
      });

      const projectedPage = await driver.query(ref, { projection: '{"note":1}' });
      const projected = await driver.readDocument(ref, projectedPage.rows[0].token!);
      expect(projected.editable).toBe(false);
      expect(projected).not.toHaveProperty('collectionIdentity');
    } finally {
      await driver.close();
    }
  });

  it('只给游标传有效的服务端时限和可中断信号', async () => {
    const driver = new MongoDriver({
      host: 'localhost', port: 27017, user: '', password: null, mongoAuth: 'none', ssl: false, commandTimeoutMs: 9500,
    });
    await driver.connect();
    try {
      await driver.query({ database: 'sample', collection: 'docs', kind: 'collection' });
      expect(observed.readOptions.at(-1)).toMatchObject({ maxTimeMS: 9500, signal: expect.any(AbortSignal) });
      expect(observed.readOptions.at(-1)).not.toHaveProperty('timeoutMS');
      expect(observed.readOptions.at(-1)).not.toHaveProperty('timeoutMode');
    } finally {
      await driver.close();
    }
  });

  it('只上报真实角色变化，拒绝降级节点的业务读且忽略断开后的监控回调', async () => {
    const driver = new MongoDriver({
      host: 'localhost', port: 27017, user: '', password: null, mongoAuth: 'none', ssl: false,
    });
    await driver.connect();
    const changed = vi.fn(() => driver.role);
    const emit = observed.publishRole!;
    try {
      driver.setOnRoleChange(changed);
      emit('Standalone');
      expect(changed).not.toHaveBeenCalled();

      observed.hello = { setName: 'replica', secondary: true, isWritablePrimary: false };
      const reads = observed.readOptions.length;
      await expect(driver.query({ database: 'sample', collection: 'docs', kind: 'collection' }))
        .rejects.toMatchObject({ code: 'MONGO_NOT_PRIMARY' });
      expect(observed.readOptions).toHaveLength(reads);
      expect(changed.mock.results.map(result => result.value)).toEqual(['secondary']);

      emit('RSSecondary');
      emit('Unknown');
      expect(changed.mock.results.map(result => result.value)).toEqual(['secondary', 'unknown']);
    } finally {
      observed.hello = { isWritablePrimary: true };
      driver.setOnRoleChange(null);
      await driver.close();
    }
    emit('RSPrimary');
    expect(driver.role).toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
