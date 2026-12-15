import type { ConnectionConfig } from '@dbstudio/core-connection';
import { connectionTargetIdentity } from '../../../src/shared/connection-target';

const STORAGE_KEY = 'dbstudio.redis-databases.v1';
interface VisitEntry { target: string; dbs: number[] }
export type RedisVisits = Record<string, VisitEntry>;

export function loadRedisVisits(): RedisVisits {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {};
    return Object.fromEntries(Object.entries(entries).flatMap(([id, entry]: [string, Partial<VisitEntry> | null]) =>
      entry && typeof entry.target === 'string' && Array.isArray(entry.dbs)
        ? [[id, { target: entry.target, dbs: entry.dbs.filter((db) => Number.isSafeInteger(db) && db >= 0) }]] : []));
  } catch { return {}; }
}

export function saveRedisVisits(visits: RedisVisits): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(visits)); }
  catch { /* 访问记录只作界面偏好，存储不可用时仍可继续浏览。 */ }
}

export function redisDbsForConnections(connections: ConnectionConfig[], visits: RedisVisits): Record<string, readonly number[]> {
  return Object.fromEntries(connections.flatMap((connection) => {
    const entry = visits[connection.id];
    return connection.type === 'redis' && entry?.target === connectionTargetIdentity(connection) ? [[connection.id, entry.dbs]] : [];
  }));
}
