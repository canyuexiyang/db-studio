import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { checkServerIdentity, createSecureContext, type ConnectionOptions } from 'node:tls';
import { validateConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';
import { RedisWorkspaceError } from './redis-errors.js';

export async function readRedisTlsOptions(config: ConnectionConfig): Promise<false | ConnectionOptions> {
  if (config.ssl.enabled === false) return false;
  if (config.ssl.enabled !== true || config.ssl.rejectUnauthorized !== true) {
    throw new RedisWorkspaceError('VALIDATION', 'Redis TLS 必须校验证书和主机名');
  }
  const material: { ca?: string; cert?: string; key?: string } = {};
  for (const [field, path] of [['ca', config.ssl.caPath], ['cert', config.ssl.certPath], ['key', config.ssl.keyPath]] as const) {
    if (!path) continue;
    try {
      material[field] = (await readFile(path, 'utf8')).trim();
      if (!material[field]) throw new Error('TLS 文件为空');
    } catch {
      throw new RedisWorkspaceError('VALIDATION', `无法读取 Redis TLS 文件（${field}）`);
    }
  }
  if (material.cert || material.key || material.ca) {
    if (Boolean(material.cert) !== Boolean(material.key)) {
      throw new RedisWorkspaceError('VALIDATION', 'Redis 客户端证书和私钥必须配对');
    }
    try {
      if (material.ca) {
        const pem = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
        const certificates = material.ca.match(pem);
        if (!certificates?.length || material.ca.replace(pem, '').trim()) throw new Error('无效的 CA 文件');
        for (const certificate of certificates) new X509Certificate(certificate);
      }
      createSecureContext(material);
    } catch {
      throw new RedisWorkspaceError('VALIDATION', 'Redis TLS 证书、私钥或 CA 无法解析');
    }
  }
  const host = config.host.replace(/^\[|\]$/g, '');
  return {
    ...material,
    ...(isIP(host) ? {} : { servername: host }),
    rejectUnauthorized: true,
    checkServerIdentity: (_name, certificate) => checkServerIdentity(host, certificate),
  };
}

export async function createRedisDriver(config: ConnectionConfig, password: string | null) {
  const { host, port, user, redisDb, redisAuth } = config;
  // 测试与正式连接复用同一校验，不假定提供的临时密码已经保存。
  const problems = validateConnectionConfig({ ...config, name: config.name || 'Redis', passwordEnc: null, promptEveryTime: Boolean(password) })
    .filter(issue => issue.level === 'error');
  if (!redisAuth || problems.length) {
    throw new RedisWorkspaceError('VALIDATION', problems.map(issue => issue.message).join('；') || '请选择 Redis 认证方式');
  }
  if (redisAuth === 'none' && password !== null) throw new RedisWorkspaceError('VALIDATION', '无认证 Redis 连接不能传入密码');
  const ssl = await readRedisTlsOptions(config);
  const { RedisDriver } = await import('@dbstudio/core-driver-redis');
  return new RedisDriver({ host: host.replace(/^\[|\]$/g, ''), port, user, password, redisDb, redisAuth, ssl });
}
