import { describe, expect, it } from 'vitest';
import { guardRedisCommand, prefixPattern } from './command-guard';

describe('Redis 只读命令守卫', () => {
  it.each([
    ['KEYS', '*'],
    ['GET', 'key'],
    ['HGETALL', 'key'],
    ['EVAL', 'return 1', '0'],
    ['SELECT', '0'],
    ['MULTI'],
    ['XREAD', 'BLOCK', '1000', 'STREAMS', 'key', '0'],
    ['PING', 'one', 'extra'],
    ['SCAN', '0', 'COUNT', '101'],
    ['SCAN', '0', 'MATCH', '*', 'MATCH', 'other'],
    ['SCAN', '18446744073709551616'],
    ['HSCAN', 'key', '0', 'TYPE', 'hash'],
    ['ZRANGE', 'key', '0', '100', 'WITHSCORES'],
    ['ZRANGE', 'key', '0', '5', 'REV'],
    ['LRANGE', 'key', '0', '-1'],
    ['XRANGE', 'key', '-', '+'],
    ['XRANGE', 'key', '(0-0', '+', 'COUNT', '101'],
    ['GETRANGE', 'key', '0', '65536'],
    ['PING\nSET key x'],
  ])('拒绝越权、无界或参数非法的向量 %j', (...args) => {
    expect(() => guardRedisCommand(args)).toThrow();
  });

  it('保留二进制键、空字段和完整游标，规范化有界选项', () => {
    const key = new Uint8Array([0xff, 0, 10]);
    expect(guardRedisCommand(['exists', key]).args[1]).toEqual(key);
    expect(guardRedisCommand(['SISMEMBER', key, '']).args[2]).toBe('');
    expect(guardRedisCommand(['scan', '18446744073709551615', 'count', '2', 'type', 'hash']))
      .toEqual({ args: ['SCAN', '18446744073709551615', 'COUNT', '2', 'TYPE', 'hash'], cursor: true, entryWidth: 1 });
    expect(guardRedisCommand(['HSCAN', key, '0']).args)
      .toEqual(['HSCAN', key, '0', 'COUNT', '100']);
    expect(guardRedisCommand(['xrange', key, '(0-0', '+', 'count', '100']).args)
      .toEqual(['XRANGE', key, '(0-0', '+', 'COUNT', '100']);
  });

  it('按字节转义 Redis glob，随后添加唯一通配符', () => {
    expect([...prefixPattern(new Uint8Array([0xff, 0, 42, 63, 91, 93, 92]))])
      .toEqual([255, 0, 92, 42, 92, 63, 92, 91, 92, 93, 92, 92, 42]);
  });
});
