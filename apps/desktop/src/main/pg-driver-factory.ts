import { readFile } from 'node:fs/promises';
import type { ConnectionConfig, TunnelHandle } from '@dbstudio/core-connection';
import type { PgDriver } from '@dbstudio/core-driver-postgresql';

export async function readPgTlsOptions(config: ConnectionConfig) {
  const [{ pgTlsOptions, PgDriverError }, { createSecureContext }, { X509Certificate }] = await Promise.all([
    import('@dbstudio/core-driver-postgresql'), import('node:tls'), import('node:crypto'),
  ]);
  const mode = config.postgres?.sslMode ?? 'verify-full';
  if (mode === 'disable') return false;
  if (mode !== 'verify-full' && mode !== 'verify-ca' && mode !== 'require') {
    throw new PgDriverError('VALIDATION', 'PostgreSQL TLS 模式不受支持');
  }
  const files = [
    ['ca', config.ssl.caPath],
    ['cert', config.ssl.certPath],
    ['key', config.ssl.keyPath],
  ] as const;
  const material: { ca?: string; cert?: string; key?: string } = {};
  for (const [field, path] of files) {
    if (!path) continue;
    try {
      material[field] = await readFile(path, 'utf8');
      if (!material[field]?.trim()) throw new Error('证书内容为空');
    } catch {
      throw new PgDriverError('VALIDATION', `无法读取 PostgreSQL TLS 文件（${field}）`);
    }
  }
  if (material.cert !== undefined || material.key !== undefined || material.ca !== undefined) {
    if (Boolean(material.cert) !== Boolean(material.key)) throw new PgDriverError('VALIDATION', 'PostgreSQL 客户端证书和私钥必须配对');
    try {
      if (material.ca) {
        const pem = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;
        const certificates = material.ca.match(pem);
        if (!certificates?.length || material.ca.replace(pem, '').trim()) throw new Error('无效的 CA 文件');
        for (const certificate of certificates) new X509Certificate(certificate);
      }
      createSecureContext(material);
    } catch {
      throw new PgDriverError('VALIDATION', 'PostgreSQL TLS 证书、私钥或 CA 无法解析');
    }
  }
  return pgTlsOptions(mode, config.host, material);
}

export async function createPgDriver(
  config: ConnectionConfig,
  password: string | null,
  context?: { streamFactory: (() => Promise<unknown>) | null; tunnel: TunnelHandle | null },
): Promise<PgDriver> {
  const { PgDriver, PgDriverError } = await import('@dbstudio/core-driver-postgresql');
  const { host, port, user } = config;
  if (!host || host.startsWith('/') || !user || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PgDriverError('VALIDATION', 'PostgreSQL 主机、端口或用户名无效');
  }
  if (config.ssh.enabled && !context?.streamFactory) {
    throw new PgDriverError('SSH_FAILED', '配置要求 SSH 隧道，无法直连 PostgreSQL');
  }
  const database = config.defaultDatabase || user;
  if (database.includes('\0') || Buffer.byteLength(database, 'utf8') > 63) {
    throw new PgDriverError('VALIDATION', 'PostgreSQL 初始库名无效');
  }
  const ssl = await readPgTlsOptions(config);
  return new PgDriver({ host, port, user, database, password, ssl, ...context });
}
