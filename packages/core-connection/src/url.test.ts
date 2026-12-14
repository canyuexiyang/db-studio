import { describe, expect, it } from 'vitest';
import * as connections from './index.js';
import { parseMysqlUrl } from './index.js';

describe('parseMysqlUrl（0.10.0 P2-08）', () => {
  it('拆出 host/port/user/password/database', () => {
    expect(parseMysqlUrl('mysql://dev:p%40ss@127.0.0.1:3307/shop')).toEqual({
      host: '127.0.0.1', port: 3307, user: 'dev', password: 'p@ss', database: 'shop',
    });
  });
  it('默认端口 3306，无密码/无库为 null', () => {
    expect(parseMysqlUrl('mysql://root@localhost')).toEqual({
      host: 'localhost', port: 3306, user: 'root', password: null, database: null,
    });
  });
  it('mariadb:// 也接受；非 MySQL 协议拒绝', () => {
    expect(parseMysqlUrl('mariadb://u:p@h:3306/d')?.host).toBe('h');
    expect(parseMysqlUrl('postgres://u:p@h/d')).toBeNull();
    expect(parseMysqlUrl('not a url')).toBeNull();
  });
  it.each(['mysql://%zz@h', 'mysql://u:%@h', 'mysql://h/%E0%A4'])('非法编码返回 null：%s', (url) => {
    expect(parseMysqlUrl(url)).toBeNull();
  });
  it('IPv6 方括号剥掉', () => {
    expect(parseMysqlUrl('mysql://u:p@[::1]:3306/d')?.host).toBe('::1');
  });
});

describe('PostgreSQL URI', () => {
  it.each(['postgres', 'postgresql'])('识别 %s 、逐字段解码一次并保留 SSL 模式', (protocol) => {
    expect(connections.parseConnectionUrl(`${protocol}://dev:p%2540@[::1]/Case%2Edb?sslmode=verify-ca`)).toMatchObject({
      type: 'postgresql', host: '::1', port: 5432, user: 'dev', password: 'p%40',
      database: 'Case.db', postgres: { sslMode: 'verify-ca' },
    });
  });

  it('TLS 缺省验证主机名', () => {
    expect(connections.parseConnectionUrl('postgres://dev@localhost')).toMatchObject({
      database: null, password: null, postgres: { sslMode: 'verify-full' },
    });
  });

  it.each([
    'postgres://dev@host,other/db',
    'postgres://dev@host%2Cother/db',
    'postgres://host/db',
    'postgres://dev@host/db?sslmode=prefer',
    'postgres://dev@host/db?sslmode=disable&sslmode=require',
    'postgres://dev@host/db?user=other',
    'postgres://dev@host/db#other',
  ])('拒绝不支持或含歧义的连接选项 %s', (url) => {
    expect(connections.parseConnectionUrl(url)).toBeNull();
  });
});
