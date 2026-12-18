import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { expect, it, vi } from 'vitest';
import { credentialFields } from './credentialPrompt';
import { withCredentialRetry } from './credentialRetry';

const cfg = defaultConnectionConfig({ type: 'postgresql', promptEveryTime: true });
cfg.ssh = { ...cfg.ssh, enabled: true, authType: 'password', promptEveryTime: true };

it.each([
  ['28P01', 'password'], ['ER_ACCESS_DENIED_ERROR', 'password'], ['WRONGPASS', 'password'],
  ['MONGO_AUTHENTICATION_FAILED', 'password'], ['CREDENTIAL_UNAVAILABLE', 'password'],
  ['SSH_AUTH_FAILED', 'sshPassword'], ['SSH_PASSWORD_UNAVAILABLE', 'sshPassword'], ['PASSPHRASE_UNAVAILABLE', 'passphrase'],
])('%s 仅提示受影响的字段，另一个字段沿用本次输入', async (code, field) => {
  const source = field === 'passphrase' ? { ...cfg, ssh: { ...cfg.ssh, authType: 'privateKey' as const } } : cfg;
  const run = vi.fn().mockRejectedValueOnce({ code }).mockResolvedValueOnce(true);
  const input = { password: 'a', sshPassword: 'b' };
  const prompt = vi.fn(async (request: typeof cfg) => {
    expect(credentialFields(request)).toEqual([field]);
    return { [field]: 'c' };
  });
  expect(await withCredentialRetry(source, input, prompt, run)).toBe(true);
  expect(run).toHaveBeenLastCalledWith({ ...input, [field]: 'c' });
  expect(prompt).toHaveBeenCalledTimes(1);
});

it.each(['42501', '3D000', 'ETIMEDOUT', 'TLS', 'SOURCE_CHANGED'])('%s 不引导重输密码', async code => {
  const prompt = vi.fn();
  await expect(withCredentialRetry(cfg, {}, prompt, vi.fn().mockRejectedValue({ code }))).rejects.toEqual({ code });
  expect(prompt).not.toHaveBeenCalled();
});

it('取消后不重试，密码再次出错也不循环索密', async () => {
  const run = vi.fn().mockRejectedValue({ code: '28P01' });
  expect(await withCredentialRetry(cfg, {}, async () => null, run)).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
  await expect(withCredentialRetry(cfg, {}, async () => ({ password: 'c' }), run)).rejects.toMatchObject({ code: '28P01' });
  expect(run).toHaveBeenCalledTimes(3);
});

it.each([
  ['CREDENTIAL_UNAVAILABLE', 'SSH_PASSWORD_UNAVAILABLE', 'password', 'sshPassword'],
  ['SSH_AUTH_FAILED', '28P01', 'sshPassword', 'password'],
])('两套凭据先后失败（%s、%s）分别允许一次补录', async (one, two, field1, field2) => {
  const run = vi.fn().mockRejectedValueOnce({ code: one }).mockRejectedValueOnce({ code: two }).mockResolvedValueOnce(true);
  const prompt = vi.fn(async (request: typeof cfg) => {
    const [field] = credentialFields(request);
    return { [field]: field };
  });
  expect(await withCredentialRetry(cfg, {}, prompt, run)).toBe(true);
  expect(prompt).toHaveBeenCalledTimes(2);
  expect(run.mock.calls).toEqual([[{}], [{ [field1]: field1 }], [{ [field1]: field1, [field2]: field2 }]]);
});

it('传输只允许在工作进程启动前解密失败时补录，不在数据库拒绝认证后重发任务', async () => {
  const run = vi.fn().mockRejectedValueOnce({ code: 'CREDENTIAL_UNAVAILABLE' })
    .mockRejectedValueOnce({ code: 'SSH_AUTH_FAILED' });
  const prompt = vi.fn(async () => ({ password: 'a' }));
  await expect(withCredentialRetry(cfg, {}, prompt, run, 'task')).rejects.toMatchObject({ code: 'SSH_AUTH_FAILED' });
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(run).toHaveBeenCalledTimes(2);
  const auth = vi.fn().mockRejectedValue({ code: 'ER_ACCESS_DENIED_ERROR' });
  await expect(withCredentialRetry(cfg, {}, prompt, auth, 'task')).rejects.toMatchObject({ code: 'ER_ACCESS_DENIED_ERROR' });
  expect(auth).toHaveBeenCalledTimes(1);
});
