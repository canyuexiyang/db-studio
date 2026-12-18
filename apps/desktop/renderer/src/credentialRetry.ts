import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { ConnectionCredentials } from '../../src/shared/ipc-channels';
import { usesNoDatabaseAuth } from '../../src/shared/connection-target';

export type CredentialRequest = ConnectionConfig & { credentialReason?: string };

/** 只在建连阶段为每种凭据补录一次，绝不重放查询或写入。 */
export async function withCredentialRetry<T>(
  cfg: ConnectionConfig, input: ConnectionCredentials,
  prompt: (request: CredentialRequest) => Promise<ConnectionCredentials | null>,
  run: (credentials: ConnectionCredentials) => Promise<T>,
  purpose: 'connect' | 'task' = 'connect',
): Promise<T | null> {
  const prompted = new Set<keyof ConnectionCredentials>();
  let credentials = input;
  for (;;) {
    try {
      return await run(credentials);
    } catch (error) {
      const code = (error as { code?: string })?.code ?? '';
      // 传输只处理创建 worker 前的解密错误。后续任务的状态或写入结果可能未知。
      if (purpose === 'task' && !code.endsWith('_UNAVAILABLE')) throw error;
      const field = failedField(cfg, code);
      if (!field || prompted.has(field)) throw error;
      prompted.add(field);
      const answer = await prompt({
        ...cfg, promptEveryTime: field === 'password',
        ssh: { ...cfg.ssh, enabled: field !== 'password', promptEveryTime: field !== 'password' },
        credentialReason: code.endsWith('_UNAVAILABLE')
          ? '凭据不可用，请检查钥匙串授权或口令。也可取消后重试。'
          : '认证失败，请核对凭据。',
      });
      if (!answer) return null;
      credentials = { ...credentials, [field]: answer[field] };
    }
  }
}

function failedField(cfg: ConnectionConfig, code: string): keyof ConnectionCredentials | undefined {
  if (['CREDENTIAL_UNAVAILABLE', '28P01', 'ER_ACCESS_DENIED_ERROR', 'WRONGPASS', 'MONGO_AUTHENTICATION_FAILED'].includes(code)) {
    return usesNoDatabaseAuth(cfg) ? undefined : 'password';
  }
  if (!cfg.ssh.enabled) return;
  if (cfg.ssh.authType === 'privateKey') return code === 'PASSPHRASE_UNAVAILABLE' ? 'passphrase' : undefined;
  if (code === 'SSH_PASSWORD_UNAVAILABLE' || code === 'SSH_AUTH_FAILED') return 'sshPassword';
}
