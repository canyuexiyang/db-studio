import { expect, it, vi } from 'vitest';
import { mongoTreeKey } from '@dbstudio/core-tree-view';
import { fetchMongoCatalog } from './useMongoCatalog';

it('刷新 MongoDB 目录时串行回读已展开的仍存在库，保持折叠库懒加载', async () => {
  const connId = 'mongo';
  const expanded = ['open', 'empty', 'deleted'].map((database) => mongoTreeKey(connId, database));
  const mongoListDatabases = vi.fn(async () => ['closed', 'open', 'empty']);
  let running = false;
  const mongoListCollections = vi.fn(async ({ database }: { database: string }) => {
    expect(running).toBe(false);
    running = true;
    await Promise.resolve();
    running = false;
    return database === 'open' ? [{ database, collection: 'orders', kind: 'collection' as const }] : [];
  });
  const catalog = await fetchMongoCatalog({ mongoListDatabases, mongoListCollections }, connId, expanded);
  expect(mongoListCollections.mock.calls.map(([req]) => req.database)).toEqual(['open', 'empty']);
  expect(catalog).toEqual({ databases: ['closed', 'open', 'empty'],
    collections: { open: [{ database: 'open', collection: 'orders', kind: 'collection' }], empty: [] } });
});
