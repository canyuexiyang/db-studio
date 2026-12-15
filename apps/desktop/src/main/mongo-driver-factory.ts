import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createSecureContext, type ConnectionOptions } from 'node:tls';
import { mongoAuthDatabase, validateConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';
import { MongoWorkspaceError } from './mongo-errors.js';

export async function readMongoTlsOptions(config: ConnectionConfig): Promise<false | ConnectionOptions> {
  if (config.ssl.enabled === false) return false;
  if (config.ssl.enabled !== true || config.ssl.rejectUnauthorized !== true) {
    throw new MongoWorkspaceError('VALIDATION', 'MongoDB TLS 必须校验证书和主机名');
  }
  const options: ConnectionOptions = { rejectUnauthorized: true };
  for (const [field, path] of [['ca', config.ssl.caPath], ['cert', config.ssl.certPath], ['key', config.ssl.keyPath]] as const) {
    if (!path) continue;
    try {
      const pem = (await readFile(path, 'utf8')).trim();
      if (!pem) throw new Error('TLS 文件为空');
      if (field === 'ca') {
        const block = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
        const certificates = pem.match(block);
        if (!certificates?.length || pem.replace(block, '').trim()) throw new Error('无效的 CA 文件');
        for (const certificate of certificates) new X509Certificate(certificate);
      }
      options[field] = pem;
    } catch {
      throw new MongoWorkspaceError('VALIDATION', `无法读取或解析 MongoDB TLS 文件（${field}）`);
    }
  }
  if (Boolean(options.cert) !== Boolean(options.key)) {
    throw new MongoWorkspaceError('VALIDATION', 'MongoDB 客户端证书和私钥须一起提供');
  }
  if (options.cert) {
    try {
      createSecureContext(options);
    } catch {
      throw new MongoWorkspaceError('VALIDATION', 'MongoDB TLS 客户端证书或私钥无法解析');
    }
  }
  return options;
}

export async function createMongoDriver(config: ConnectionConfig, password: string | null) {
  const { host, port, user, mongoAuth, defaultDatabase } = config;
  if (mongoAuth === 'none' && password !== null) {
    throw new MongoWorkspaceError('VALIDATION', '无认证 MongoDB 连接不能传入密码');
  }
  if (mongoAuth === 'password' && (typeof password !== 'string' || password.includes('\0'))) {
    throw new MongoWorkspaceError('VALIDATION', '请输入有效的 MongoDB 密码');
  }
  const problems = validateConnectionConfig({ ...config, name: config.name || 'MongoDB', passwordEnc: null,
    promptEveryTime: mongoAuth === 'password' && Boolean(password) }).filter(issue => issue.level === 'error');
  if (!mongoAuth || problems.length) {
    throw new MongoWorkspaceError('VALIDATION', problems.map(issue => issue.message).join('；') || '请选择 MongoDB 认证方式');
  }
  const ssl = await readMongoTlsOptions(config);
  const { MongoDriver } = await import('@dbstudio/core-driver-mongodb');
  return new MongoDriver({ host: host.replace(/^\[|\]$/g, ''), port, user, password, mongoAuth,
    authSource: mongoAuthDatabase(config) ?? undefined, database: defaultDatabase || undefined, ssl });
}
