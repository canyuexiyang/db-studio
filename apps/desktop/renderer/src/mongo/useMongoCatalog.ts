import { useCallback, useRef, useState } from 'react';
import { mongoTreeKey, type MongoTreeCatalog } from '@dbstudio/core-tree-view';
import type { MongoBackend } from '../backend';

/** 从最新库列表恢复已打开分支，目录完整后一次替换，折叠库仍按需读取。 */
export async function fetchMongoCatalog(
  backend: Pick<MongoBackend, 'mongoListDatabases' | 'mongoListCollections'>,
  connId: string,
  expandedKeys: Iterable<string>,
): Promise<MongoTreeCatalog> {
  const expanded = new Set(expandedKeys);
  const databases = await backend.mongoListDatabases({ connId });
  const entries: [string, MongoTreeCatalog['collections'][string]][] = [];
  for (const database of databases) {
    if (expanded.has(mongoTreeKey(connId, database))) {
      entries.push([database, await backend.mongoListCollections({ connId, database })]);
    }
  }
  return { databases, collections: Object.fromEntries(entries) };
}

export function useMongoCatalog(backend: MongoBackend) {
  const [catalogs, setCatalogs] = useState<Record<string, MongoTreeCatalog>>({});
  const generations = useRef(new Map<string, number>());
  const pending = useRef(new Map<string, Promise<void>>());

  const invalidate = useCallback((connId: string) => {
    generations.current.set(connId, (generations.current.get(connId) ?? 0) + 1);
    setCatalogs((all) => Object.fromEntries(Object.entries(all).filter(([id]) => id !== connId)));
  }, []);

  const refresh = useCallback(async (connId: string, expanded: Iterable<string>) => {
    const generation = (generations.current.get(connId) ?? 0) + 1;
    generations.current.set(connId, generation);
    const catalog = await fetchMongoCatalog(backend, connId, expanded);
    if (generations.current.get(connId) !== generation) return;
    setCatalogs((all) => ({ ...all, [connId]: catalog }));
  }, [backend]);

  const loadCollections = useCallback((connId: string, database: string) => {
    const generation = generations.current.get(connId) ?? 0;
    const key = JSON.stringify([connId, database, generation]);
    const current = pending.current.get(key);
    if (current) return current;
    const request = backend.mongoListCollections({ connId, database }).then((collections) => {
      if ((generations.current.get(connId) ?? 0) !== generation) return;
      setCatalogs((all) => {
        const catalog = all[connId];
        if (!catalog) return all;
        return { ...all, [connId]: { ...catalog, collections: { ...catalog.collections, [database]: collections } } };
      });
    }).finally(() => pending.current.delete(key));
    pending.current.set(key, request);
    return request;
  }, [backend]);

  return { catalogs, refresh, loadCollections, invalidate };
}
