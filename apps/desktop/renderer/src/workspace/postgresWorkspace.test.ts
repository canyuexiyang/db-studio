import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { matchesWorkspaceTarget, pgWorkspaceTarget, pgWorkspaceTableKey } from './postgresWorkspace';

const pg = defaultConnectionConfig({ id: 'pg', type: 'postgresql', user: 'owner', defaultDatabase: 'work.db' });

describe('PostgreSQL 工作区身份', () => {
  it('保持库、schema、表名的原始分段', () => {
    expect(pgWorkspaceTableKey('pg', 'work.db', 'a.b', 'c')).not.toBe(pgWorkspaceTableKey('pg', 'work.db', 'a', 'b.c'));
  });

  it('恢复时只接受同一引擎和连接目标', () => {
    const saved = pgWorkspaceTarget(pg, 'Ads.Logging');
    expect(matchesWorkspaceTarget(pg, saved)).toBe(true);
    expect(matchesWorkspaceTarget(pg, undefined)).toBe(false);
    expect(matchesWorkspaceTarget({ ...pg, user: 'other' }, saved)).toBe(false);
    expect(matchesWorkspaceTarget({ ...pg, type: 'mysql' }, saved)).toBe(false);
    expect(matchesWorkspaceTarget({ ...pg, type: 'mysql' }, undefined)).toBe(true);
  });

  it('换 TLS 文件、SSH 认证方式或私钥路径后，拒绝恢复旧标签', () => {
    const secured = {
      ...pg,
      ssl: { ...pg.ssl, caPath: '/fixture/ca.pem', certPath: '/fixture/cert.pem', keyPath: '/fixture/tls-key.pem' },
      ssh: { ...pg.ssh, enabled: true, host: 'jump.example', authType: 'privateKey' as const, privateKeyPath: '/fixture/ssh-key' },
    };
    const saved = pgWorkspaceTarget(secured, 'Ads.Logging');
    for (const [name, value] of Object.entries({ caPath: '/fixture/new-ca.pem', certPath: null, keyPath: null })) {
      expect(matchesWorkspaceTarget({ ...secured, ssl: { ...secured.ssl, [name]: value } }, saved), name).toBe(false);
    }
    expect(matchesWorkspaceTarget({ ...secured, ssh: { ...secured.ssh, authType: 'password' } }, saved)).toBe(false);
    expect(matchesWorkspaceTarget({ ...secured, ssh: { ...secured.ssh, privateKeyPath: '/fixture/new-ssh-key' } }, saved)).toBe(false);
  });

  it('只存身份字段并拒绝无法识别的标签引擎或版本', () => {
    const saved = pgWorkspaceTarget(pg, 'Ads.Logging');
    const withCredentials = {
      ...pg, passwordEnc: 'fixture-db-password',
      ssh: { ...pg.ssh, passwordEnc: 'fixture-ssh-password', passphraseEnc: 'fixture-ssh-passphrase' },
    };
    expect(pgWorkspaceTarget(withCredentials, saved.schema)).toEqual(saved);
    expect(matchesWorkspaceTarget(pg, { ...saved, engine: 'future' } as unknown as typeof saved)).toBe(false);
    expect(matchesWorkspaceTarget(pg, { ...saved, version: 99 } as unknown as typeof saved)).toBe(false);
  });
});
