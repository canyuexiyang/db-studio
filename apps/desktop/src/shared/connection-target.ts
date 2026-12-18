import { mongoAuthDatabase, type ConnectionConfig } from '@dbstudio/core-connection';

type ConnectionTarget = Pick<ConnectionConfig, 'type' | 'host' | 'port' | 'user' | 'defaultDatabase' | 'ssh' | 'ssl' |
  'postgres' | 'redisDb' | 'redisAuth' | 'mongoAuth' | 'mongoAuthSource'>;

export function usesNoDatabaseAuth(config: Pick<ConnectionTarget, 'type' | 'redisAuth' | 'mongoAuth'>): boolean {
  return (config.type === 'redis' && config.redisAuth === 'none') || (config.type === 'mongodb' && config.mongoAuth === 'none');
}

function sshRoute(config: ConnectionTarget) {
  return config.ssh.enabled ? [config.ssh.host, config.ssh.port, config.ssh.user] : null;
}

function sshAuthTarget(config: ConnectionTarget) {
  const route = sshRoute(config);
  return route ? [...route, config.ssh.authType, config.ssh.authType === 'privateKey' ? config.ssh.privateKeyPath : null] : null;
}

function tlsTarget(config: ConnectionTarget) {
  if (config.type === 'postgresql') {
    const mode = config.postgres?.sslMode ?? 'verify-full';
    return mode === 'disable' ? [mode] : [mode, config.ssl.caPath, config.ssl.certPath, config.ssl.keyPath];
  }
  return config.ssl.enabled ? [config.ssl.caPath, config.ssl.certPath, config.ssl.keyPath, config.ssl.rejectUnauthorized] : null;
}

/** 同一数据库地址经不同跳板访问，可能落到不同实例。 */
export function databaseAuthTargetChanged(before: ConnectionTarget, after: ConnectionTarget): boolean {
  return before.type !== after.type || before.host !== after.host || before.port !== after.port ||
    before.user !== after.user || sshAuthTargetChanged(before, after) ||
    JSON.stringify(tlsTarget(before)) !== JSON.stringify(tlsTarget(after)) ||
    (before.type === 'postgresql' && after.type === 'postgresql' && (
      (before.defaultDatabase || before.user) !== (after.defaultDatabase || after.user)
    )) || (before.type === 'redis' && after.type === 'redis' && (
      before.redisAuth !== after.redisAuth
    )) || (before.type === 'mongodb' && after.type === 'mongodb' && (
      before.mongoAuth !== after.mongoAuth || mongoAuthDatabase(before) !== mongoAuthDatabase(after)
    ));
}

export function sshAuthTargetChanged(before: ConnectionTarget, after: ConnectionTarget): boolean {
  return JSON.stringify(sshAuthTarget(before)) !== JSON.stringify(sshAuthTarget(after));
}

/** 改变实际建连参数后，旧驱动和元数据不再属于这份配置。 */
export function connectionTargetChanged(before: ConnectionTarget, after: ConnectionTarget): boolean {
  return connectionTargetIdentity(before) !== connectionTargetIdentity(after);
}

export function connectionCredentialsChanged(before: ConnectionConfig, after: ConnectionConfig): boolean {
  return before.id !== after.id || connectionTargetChanged(before, after) ||
    before.passwordEnc !== after.passwordEnc || before.promptEveryTime !== after.promptEveryTime ||
    before.ssh.passwordEnc !== after.ssh.passwordEnc || before.ssh.passphraseEnc !== after.ssh.passphraseEnc ||
    before.ssh.promptEveryTime !== after.ssh.promptEveryTime;
}

export function connectionTargetIdentity(config: ConnectionTarget): string {
  return JSON.stringify([
    config.type, config.host, config.port, config.user, config.defaultDatabase || null,
    sshAuthTarget(config), tlsTarget(config), config.type === 'postgresql' ? config.postgres?.schema || null : null,
    ...(config.type === 'redis' ? [config.redisDb ?? 0, config.redisAuth] : []),
    ...(config.type === 'mongodb' ? [config.mongoAuth, mongoAuthDatabase(config)] : []),
  ]);
}
