import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig, type RedisCatalog } from '@dbstudio/core-connection';
import { buildTree } from '@dbstudio/core-tree-view';
import { connectionTargetIdentity } from '../../../src/shared/connection-target';
import { redisDemo } from './demoRedis';
import { redisCatalogNotice, redisDbsForConnections } from './redisVisits';

const config = defaultConnectionConfig({ id: 'cache:dev', name: '缓存', type: 'redis', redisAuth: 'none', redisDb: 3 });
const visits = { [config.id]: { target: connectionTargetIdentity(config), dbs: [14, 3, 1, 3] } };

function nodes(redisCatalog?: RedisCatalog, redisDbCount?: number, state = 'connected') {
  const connections = [{ ...config, redisDbCount }];
  const redisDatabases = redisDbsForConnections(connections, visits, { [config.id]: { state, redisCatalog } });
  return buildTree({ connections, redisDatabases })[0].children![0].children!;
}

describe('Redis 逻辑库目录', () => {
  it.each([1, 8, 16, 32, 1024])('服务端总数 %i 优先，包含空库，数字升序，忽略历史和手填范围', (count) => {
    const rows = nodes({ count }, 12);
    expect(rows.map(row => row.redis?.db)).toEqual(Array.from({ length: count }, (_, db) => db));
    expect(rows.at(-1)?.key).toBe(`redis:cache%3Adev:${count - 1}`);
  });

  it('重连先丢弃旧目录，再接受当前结果，忙碌期间不丢失', () => {
    for (const state of ['idle', 'closed', 'disconnected', 'failed', 'connecting']) {
      expect(nodes({ count: 16 }, 2, state).map(row => row.redis?.db)).toEqual([0, 1]);
    }
    expect(nodes({ count: 8 }, 2, 'busy')).toHaveLength(8);
    expect(nodes({ count: 32 }, 2)).toHaveLength(32);
  });

  it.each(['denied', 'unsupported', 'invalid', 'oversized'] as const)('%s 时采用手填范围，清空后恢复默认及已访问的 DB', (reason) => {
    expect(nodes({ reason }, 8).map(row => row.redis?.db)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(nodes({ reason }).map(row => row.redis?.db)).toEqual([1, 3, 14]);
    const edited = { ...config, redisDbCount: 8 };
    expect(connectionTargetIdentity(edited)).toBe(visits[config.id].target);
  });

  it('降级提示区分权限、协议和总数上限，明确手填来源与按编号打开入口', () => {
    expect(redisCatalogNotice({ count: 8 }, 2)).toBe('');
    expect(redisCatalogNotice({ reason: 'denied' })).toMatch(/无权.*默认.*已访问.*输入 DB 编号/);
    expect(redisCatalogNotice({ reason: 'unsupported' })).toContain('不支持');
    expect(redisCatalogNotice({ reason: 'invalid' })).toContain('无效');
    expect(redisCatalogNotice({ reason: 'oversized' }, 8)).toMatch(/1024.*手填.*8.*输入 DB 编号/);
  });

  it('新目标只显示自己的默认 DB，库总数上限不限制手动指定的 DB 编号', () => {
    const changed = { ...config, host: 'other', redisDb: 2048 };
    const other = defaultConnectionConfig({ id: 'other', type: 'redis' });
    const mysql = defaultConnectionConfig({ id: 'sql' });
    expect(redisDbsForConnections([changed, other, mysql], visits, {})).toEqual({ [config.id]: [2048], other: [0] });
  });

  it('演示后端公布的总数与手动选库边界一致', () => {
    const demo = redisDemo(() => config);
    expect(demo.connect(config.id)).toMatchObject({ redisDb: 3, redisCatalog: { count: 16 } });
    expect(() => redisDemo(() => ({ ...config, redisDb: 16 })).connect(config.id)).toThrow();
  });
});
