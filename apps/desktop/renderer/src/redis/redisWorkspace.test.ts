import { describe, expect, it } from 'vitest';
import { guardRedisCommand } from '../../../../../packages/core-driver-redis/src/command-guard';
import { mergeRedisKeys, parseRedisCommand, readRedisBytes, redisContainsBytes, showRedisBytes } from './redisWorkspace';

const utf8 = (text: string) => new TextEncoder().encode(text);

describe('Redis 工作区', () => {
  it('无损区分无效 UTF-8、控制字节和空值，十六进制输入拒绝半字节', () => {
    const bytes = Uint8Array.of(0xff, 0, 0x0d);
    expect(showRedisBytes(bytes)).toEqual({ encoding: 'hex', text: 'ff000d' });
    expect(readRedisBytes('ff 00 0d', 'hex')).toEqual(bytes);
    expect(showRedisBytes(new Uint8Array())).toEqual({ encoding: 'text', text: '' });
    expect(showRedisBytes(utf8('\ufeff已保留'))).toEqual({ encoding: 'text', text: '\ufeff已保留' });
    expect(() => readRedisBytes('f00', 'hex')).toThrow();
  });

  it('按原始字节去重，保留最新属性并区分与 hex 表示同形的文本键', () => {
    const binary = { key: Uint8Array.of(0xff), ttl: 100 };
    const literal = { key: utf8('ff'), ttl: -1 };
    const duplicate = { key: Uint8Array.of(0xff), ttl: 50 };
    expect(mergeRedisKeys([binary, literal], [duplicate])).toEqual([duplicate, literal]);
  });

  it('按参数边界解析一条命令，支持空值、空白和二进制字节', () => {
    expect(parseRedisCommand('  sismember "带 空格" hex:ff00')).toEqual({
      command: 'SISMEMBER', args: ['带 空格', Uint8Array.of(255, 0)],
    });
    expect(parseRedisCommand('TYPE ""').args).toEqual(['']);
    expect(parseRedisCommand('TYPE "hex:ff"').args).toEqual(['hex:ff']);
    expect(parseRedisCommand('PING')).toEqual({ command: 'PING', args: [] });
    expect(() => parseRedisCommand('PING\nTYPE key')).toThrow();
    expect(() => parseRedisCommand('TYPE "key"suffix')).toThrow();
    expect(() => parseRedisCommand('TYPE hex:GG')).toThrow();
  });

  it('渲染层命令参数在真实 Redis 守卫中保持文本与字节的边界', () => {
    const guard = (input: string) => {
      const { command, args } = parseRedisCommand(input);
      return guardRedisCommand([command, ...args]).args;
    };
    expect(guard('SCAN 0 MATCH order:* COUNT 80 TYPE hash')).toEqual(['SCAN', '0', 'MATCH', 'order:*', 'COUNT', '80', 'TYPE', 'hash']);
    expect(guard('GETRANGE "带 空格" 0 42')).toEqual(['GETRANGE', '带 空格', '0', '42']);
    expect(guard('HSCAN hex:ff00 0 NOVALUES')).toEqual(['HSCAN', Uint8Array.of(255, 0), '0', 'NOVALUES', 'COUNT', '100']);
    expect(() => guard('GETRANGE k 0 65536')).toThrow();
    expect(() => guard('BLPOP k 1')).toThrow();
  });

  it('已加载键局部筛选按字节匹配，不把非法 UTF-8 变成文字', () => {
    expect(redisContainsBytes(Uint8Array.of(255, ...utf8('订单:42')), utf8('订单'))).toBe(true);
    expect(redisContainsBytes(Uint8Array.of(255, 0), utf8('�'))).toBe(false);
  });
});
