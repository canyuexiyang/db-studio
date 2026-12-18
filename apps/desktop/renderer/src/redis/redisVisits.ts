import { isRedisDbCount, MAX_REDIS_DB_COUNT, type ConnectionConfig, type RedisCatalog } from '@dbstudio/core-connection';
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

interface RedisState { state: string; redisCatalog?: RedisCatalog }

export function redisCatalogCount(session?: RedisState): number | undefined {
  if (session?.state !== 'connected' && session?.state !== 'busy') return;
  const catalog = session.redisCatalog;
  return catalog && 'count' in catalog && isRedisDbCount(catalog.count) ? catalog.count : undefined;
}

export function redisDbsForConnections(
  connections: ConnectionConfig[], visits: RedisVisits, states: Record<string, RedisState>,
): Record<string, readonly number[]> {
  return Object.fromEntries(connections.filter(c => c.type === 'redis').map((connection) => {
    const count = redisCatalogCount(states[connection.id]) ?? connection.redisDbCount;
    if (isRedisDbCount(count)) return [connection.id, Array.from({ length: count }, (_, db) => db)];
    const entry = visits[connection.id];
    const history = entry?.target === connectionTargetIdentity(connection) ? entry.dbs : [];
    return [connection.id, [connection.redisDb ?? 0, ...history]];
  }));
}

export function redisCatalogNotice(catalog?: RedisCatalog, manualCount?: number): string {
  if (!catalog || !('reason' in catalog)) return '';
  const reason = {
    denied: '无权读取 DB 总数',
    unsupported: '服务端不支持读取 DB 总数',
    invalid: '服务端返回的 DB 总数无效',
    oversized: `DB 总数超过目录上限 ${MAX_REDIS_DB_COUNT}`,
  }[catalog.reason];
  const shown = isRedisDbCount(manualCount) ? `按手填总数显示 ${manualCount} 个库` : '仅显示默认和已访问的库';
  return `${reason}，${shown}。可在键浏览器输入 DB 编号。`;
}
