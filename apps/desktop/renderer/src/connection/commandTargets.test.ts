import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { buildTree, mongoTreeKey, redisTreeKey } from '@dbstudio/core-tree-view';
import { createDatabaseCommandTarget, readOnlyCommandTarget, supportsDatabaseCreation, treeCommandConnectionId } from './commandTargets';

const mysql = defaultConnectionConfig({ id: 'mysql' });
const redis = defaultConnectionConfig({ id: 'redis', type: 'redis' });
const mongo = defaultConnectionConfig({ id: 'mongo:docs', type: 'mongodb' });
const connections = [mysql, redis, mongo];

describe('连接级命令目标', () => {
  it('只读命令只处理同一个明确目标，树选中 Redis 时不回退到 MySQL', () => {
    expect(readOnlyCommandTarget(connections, 'redis', null)).toBe(redis);
    expect(readOnlyCommandTarget(connections, null, 'mysql')).toBe(mysql);
    expect(readOnlyCommandTarget(connections, 'redis', 'redis')).toBe(redis);
    expect(readOnlyCommandTarget(connections, 'redis', 'mysql')).toBeUndefined();
    expect(readOnlyCommandTarget(connections, null, null)).toBeUndefined();
    expect(readOnlyCommandTarget(connections, 'removed', null)).toBeUndefined();
    expect(readOnlyCommandTarget(connections, undefined, 'mysql')).toBeUndefined();
  });

  it('建库能力只授权 MySQL，连接权限由调用者另外确认', () => {
    for (const type of ['mysql', 'postgresql', 'redis', 'mongodb'] as const) {
      expect(supportsDatabaseCreation(defaultConnectionConfig({ type }))).toBe(type === 'mysql');
    }
    expect(supportsDatabaseCreation(undefined)).toBe(false);
  });

  it('真实 Redis 库和 MongoDB 集合节点不回退到活动 MySQL 标签，过期选择同样阻断', () => {
    const target = { database: 'shop', collection: 'orders', kind: 'collection' as const };
    const roots = buildTree({ connections, redisDatabases: { [redis.id]: [14] },
      mongoCatalogs: { [mongo.id]: { databases: [target.database], collections: { [target.database]: [target] } } },
    });
    for (const [key, conn] of [[redisTreeKey(redis.id, 14), redis], [mongoTreeKey(mongo.id, target.database, target), mongo]] as const) {
      const connId = treeCommandConnectionId(roots, key);
      expect(connId).toBe(conn.id);
      expect(readOnlyCommandTarget(connections, connId, null)).toBe(conn);
      expect(readOnlyCommandTarget(connections, connId, mysql.id)).toBeUndefined();
      expect(createDatabaseCommandTarget(connections, connId, mysql.id, mysql.id)).toBeUndefined();
    }
    const missing = treeCommandConnectionId(roots, redisTreeKey(redis.id, 15));
    expect(missing).toBeUndefined();
    expect(createDatabaseCommandTarget(connections, missing, mysql.id, mysql.id)).toBeUndefined();
    expect(createDatabaseCommandTarget(connections, treeCommandConnectionId(roots, null), mysql.id, mysql.id)).toBe(mysql);
  });
});
