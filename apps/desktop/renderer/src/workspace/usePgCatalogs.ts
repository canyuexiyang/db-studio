import { useCallback, useRef, useState } from 'react';
import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { PgCatalogResult } from '@dbstudio/shared-ipc';
import type { Backend } from '../backend';
import type { ConnectionCredentials } from '../../../src/shared/ipc-channels';

export function usePgCatalogs(backend: Backend) {
  const [catalogs, setCatalogs] = useState<Record<string, PgCatalogResult>>({});
  const latest = useRef(catalogs);
  const revisions = useRef(new Map<string, number>());
  const switching = useRef(new Set<string>());

  const replace = useCallback((connId: string, result: PgCatalogResult | null) => {
    const next = { ...latest.current };
    if (result) next[connId] = result;
    else delete next[connId];
    latest.current = next;
    setCatalogs(next);
  }, []);

  const refresh = useCallback(async (connId: string, live = false) => {
    const revision = (revisions.current.get(connId) ?? 0) + 1;
    revisions.current.set(connId, revision);
    const result = await backend.pgCatalog(connId, live ? { refresh: true } : undefined);
    if (revisions.current.get(connId) === revision) replace(connId, result);
    return result;
  }, [backend, replace]);

  const invalidate = useCallback((connId: string) => {
    revisions.current.set(connId, (revisions.current.get(connId) ?? 0) + 1);
    replace(connId, null);
  }, [replace]);

  const switchDatabase = useCallback(async (
    config: ConnectionConfig,
    database: string,
    ensure: () => Promise<boolean>,
    isDirty: () => boolean,
    prompt: (config: ConnectionConfig) => Promise<ConnectionCredentials | null>,
  ) => {
    if (switching.current.has(config.id)) throw new Error('正在切换 PostgreSQL 数据库，请稍后重试');
    switching.current.add(config.id);
    try {
      if (!await ensure()) return false;
      const catalog = latest.current[config.id] ?? await refresh(config.id);
      if (catalog.activeDatabase === database) return true;
      if (isDirty()) throw new Error('请先保存或撤销此连接中未提交的改动，再切换数据库');
      const initialDatabase = config.defaultDatabase || config.user;
      const credentials = await prompt({ ...config, promptEveryTime: config.promptEveryTime || initialDatabase !== database });
      if (!credentials) return false;
      if (isDirty()) throw new Error('等待期间出现了新改动，请先保存或撤销');
      await backend.pgSwitchDatabase(config.id, database, credentials);
      await refresh(config.id);
      return true;
    } catch (error) {
      // 主进程可能已释放之前的会话，保留错误并以真实目录为准。
      try {
        await refresh(config.id);
      } catch {
        invalidate(config.id);
      }
      throw error;
    } finally {
      switching.current.delete(config.id);
    }
  }, [backend, refresh, invalidate]);

  return { catalogs, latest, refresh, invalidate, switchDatabase };
}
