import type { ConnectionConfig } from '@dbstudio/core-connection';

type ConnectionTarget = Pick<ConnectionConfig, 'type' | 'host' | 'port' | 'user' | 'defaultDatabase' | 'ssh' | 'ssl'>;

function sshRoute(config: ConnectionTarget) {
  return config.ssh.enabled ? [config.ssh.host, config.ssh.port, config.ssh.user] : null;
}

function sshAuthTarget(config: ConnectionTarget) {
  const route = sshRoute(config);
  return route ? [...route, config.ssh.authType, config.ssh.authType === 'privateKey' ? config.ssh.privateKeyPath : null] : null;
}

/** 同一数据库地址经不同跳板访问，可能落到不同实例。 */
export function databaseAuthTargetChanged(before: ConnectionTarget, after: ConnectionTarget): boolean {
  return before.type !== after.type || before.host !== after.host || before.port !== after.port ||
    before.user !== after.user || JSON.stringify(sshRoute(before)) !== JSON.stringify(sshRoute(after));
}

export function sshAuthTargetChanged(before: ConnectionTarget, after: ConnectionTarget): boolean {
  return JSON.stringify(sshAuthTarget(before)) !== JSON.stringify(sshAuthTarget(after));
}

/** 改变实际建连参数后，旧驱动和元数据不再属于这份配置。 */
export function connectionTargetChanged(before: ConnectionTarget, after: ConnectionTarget): boolean {
  const tls = (c: ConnectionTarget) => c.ssl.enabled ? [c.ssl.caPath, c.ssl.certPath, c.ssl.keyPath, c.ssl.rejectUnauthorized] : null;
  return databaseAuthTargetChanged(before, after) || sshAuthTargetChanged(before, after) ||
    (before.defaultDatabase || null) !== (after.defaultDatabase || null) ||
    JSON.stringify(tls(before)) !== JSON.stringify(tls(after));
}
