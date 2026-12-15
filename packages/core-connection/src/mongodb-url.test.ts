import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig, parseConnectionUrl, validateConnectionConfig } from './index.js';

describe('MongoDB 连接配置', () => {
  it('新建默认只读并验证 TLS，必须选择认证方式', () => {
    const config = defaultConnectionConfig({ type: 'mongodb', name: '临时连接' });
    expect(config).toMatchObject({ port: 27017, readOnly: true, ssl: { enabled: true, rejectUnauthorized: true } });
    expect(validateConnectionConfig(config).some(issue => issue.field === 'mongoAuth' && issue.level === 'error')).toBe(true);
    const noAuth = { ...config, mongoAuth: 'none' as const };
    expect(validateConnectionConfig(noAuth).filter(issue => issue.level === 'error')).toEqual([]);
  });

  it('逐字段解码一次，区分默认浏览库与认证库', () => {
    expect(parseConnectionUrl('mongodb://ops%20one:p%2540@[::1]:27018/shop?authSource=accounts&tls=true')).toEqual({
      type: 'mongodb', host: '::1', port: 27018, user: 'ops one', password: 'p%40',
      database: 'shop', mongoAuth: 'password', mongoAuthSource: 'accounts', sslEnabled: true,
    });
  });

  it('无凭据 URI 保留协议默认端口和明文模式', () => {
    expect(parseConnectionUrl('mongodb://localhost/')).toMatchObject({
      type: 'mongodb', host: 'localhost', port: 27017, user: '', password: null,
      database: null, mongoAuth: 'none', sslEnabled: false,
    });
  });

  it.each([
    'mongodb+srv://host', 'mongodb://host,other/db', 'mongodb://host%2Cother/db',
    'mongodb://host:/db', 'mongodb://host:0/db', 'mongodb://host/db?', 'mongodb://host/db#other',
    'mongodb://host/db/other', 'mongodb://host/..', 'mongodb://host/%2e%2e', 'mongodb://host/db%2Fother',
    'mongodb://user@host/db', 'mongodb://:password@host/db', 'mongodb://a@b:c@host/db',
    'mongodb://user:password@host/db?authMechanism=MONGODB-X509', 'mongodb://host/db?authSource=admin',
    'mongodb://host/db?tls=false&tls=true', 'mongodb://host/db?tls=false&ssl=true',
    'mongodb://host/db?tlsAllowInvalidCertificates=true', 'mongodb://host/db?tls=%',
  ])('拒绝含歧义或不支持的 MongoDB URI %s', (uri) => {
    expect(parseConnectionUrl(uri)).toBeNull();
  });
});
