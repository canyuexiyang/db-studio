import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { defaultConnectionConfig, type ConnectionConfig } from '@dbstudio/core-connection';
import type { Backend } from '../backend';
import { credentialFields } from '../credentialPrompt';
import { usePgCatalogs } from './usePgCatalogs';

function setup() {
  const config = defaultConnectionConfig({
    id: 'pg', type: 'postgresql', user: 'tester', defaultDatabase: 'a', passwordEnc: '',
  });
  let activeDatabase = 'a';
  const pgSwitchDatabase = vi.fn<Backend['pgSwitchDatabase']>(async (_id, database) => {
    activeDatabase = database;
    return { currentDatabase: database, state: 'connected', elapsedMs: 0, serverVersion: '16' };
  });
  const pgCatalog: Backend['pgCatalog'] = async () => ({
    activeDatabase, databases: ['a', 'b', 'c'], fromCache: false, capturedAt: 1, database: null,
  });
  let catalogs!: ReturnType<typeof usePgCatalogs>;
  function CaptureCatalogs() {
    catalogs = usePgCatalogs({ pgCatalog, pgSwitchDatabase });
    return null;
  }
  renderToStaticMarkup(createElement(CaptureCatalogs));
  const fields: string[][] = [];
  const prompt = vi.fn(async (cfg: ConnectionConfig) => {
    const needed = credentialFields(cfg);
    if (needed.length) fields.push(needed);
    return Object.fromEntries(needed.map(field => [field, 'fixture']));
  });
  const open = (database: string, isDirty = () => false) =>
    catalogs.switchDatabase(config, database, async () => true, isDirty, prompt);
  return { catalogs, config, fields, prompt, open, pgSwitchDatabase };
}

describe('PostgreSQL 运行时切库', () => {
  it('已保存的连接跨库不询问凭据，同库切 schema 不发切库请求', async () => {
    const { open, fields, config, pgSwitchDatabase, catalogs } = setup();
    for (const database of ['a', 'b', 'c', 'a']) {
      expect(await open(database)).toBe(true);
      expect(catalogs.latest.current.pg.activeDatabase).toBe(database);
      config.postgres = { sslMode: 'verify-full', schema: 'audit' };
      expect(await open(database)).toBe(true);
    }
    expect(fields).toEqual([]);
    expect(pgSwitchDatabase.mock.calls).toEqual([['pg', 'b', {}], ['pg', 'c', {}], ['pg', 'a', {}]]);
    expect(config.defaultDatabase).toBe('a');
  });

  it('明确手输时仍索取凭据，等待期间有新修改时保留原库', async () => {
    const { open, fields, config, pgSwitchDatabase } = setup();
    config.promptEveryTime = true;
    config.passwordEnc = null;
    const dirty = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    await expect(open('b', dirty)).rejects.toThrow(/新改动/);
    expect(fields).toEqual([['password']]);
    expect(pgSwitchDatabase).not.toHaveBeenCalled();
  });

  it('切库期间再次切库被拦截，认证目标失效后不转交刚输入的密码', async () => {
    const { open, prompt, config, catalogs, pgSwitchDatabase } = setup();
    config.promptEveryTime = true;
    prompt.mockImplementationOnce(async () => {
      await expect(open('c')).rejects.toThrow(/正在切换/);
      catalogs.invalidate(config.id);
      return { password: 'fixture' };
    });
    await expect(open('b')).rejects.toThrow(/变更|变化/);
    expect(pgSwitchDatabase).not.toHaveBeenCalled();
  });

  it('仅密码失效允许补输一次，补输后重新核对未提交修改', async () => {
    const { open, fields, pgSwitchDatabase } = setup();
    pgSwitchDatabase.mockRejectedValueOnce(Object.assign(new Error(), { code: '28P01' }));
    await expect(open('b', () => fields.length > 0)).rejects.toThrow(/新改动/);
    expect(fields).toEqual([['password']]);
    expect(pgSwitchDatabase).toHaveBeenCalledTimes(1);
  });

  it('密码错误仅补输一次，目标仍为原请求库', async () => {
    const { open, fields, pgSwitchDatabase } = setup();
    pgSwitchDatabase.mockRejectedValueOnce(Object.assign(new Error(), { code: '28P01' }));
    await expect(open('b')).resolves.toBe(true);
    expect(fields).toEqual([['password']]);
    expect(pgSwitchDatabase.mock.calls).toEqual([['pg', 'b', {}], ['pg', 'b', { password: 'fixture' }]]);
  });

  it.each(['28000', '42501', '3D000', 'ECONNRESET'])('%s 失败不索密、不重放', async code => {
    const { open, fields, pgSwitchDatabase } = setup();
    pgSwitchDatabase.mockRejectedValueOnce(Object.assign(new Error(), { code }));
    await expect(open('b')).rejects.toMatchObject({ code });
    expect(fields).toEqual([]);
    expect(pgSwitchDatabase).toHaveBeenCalledTimes(1);
  });
});
