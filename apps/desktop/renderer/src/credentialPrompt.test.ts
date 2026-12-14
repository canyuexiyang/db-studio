import { expect, it } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { credentialFields } from './credentialPrompt';

it('按连接与认证方式独立询问一次性凭据', () => {
  const config = defaultConnectionConfig({ promptEveryTime: true });
  expect(credentialFields(config)).toEqual(['password']);
  config.ssh = { ...config.ssh, enabled: true, authType: 'password', promptEveryTime: true };
  expect(credentialFields(config)).toEqual(['password', 'sshPassword']);
  config.promptEveryTime = false;
  expect(credentialFields(config)).toEqual(['sshPassword']);
  config.ssh.promptEveryTime = false;
  config.ssh.passwordEnc = '';
  expect(credentialFields(config)).toEqual([]);
  config.ssh.promptEveryTime = true;
  config.ssh.authType = 'privateKey';
  expect(credentialFields(config)).toEqual(['passphrase']);
  config.ssh.promptEveryTime = false;
  expect(credentialFields(config)).toEqual([]);
});
