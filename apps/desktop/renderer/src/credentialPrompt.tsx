import { useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionConfig } from '@dbstudio/core-connection';
import { connectionTargetChanged, usesNoDatabaseAuth } from '../../src/shared/connection-target';
import type { ConnectionCredentials } from '../../src/shared/ipc-channels';
import { withCredentialRetry, type CredentialRequest } from './credentialRetry';
import { SingleModalGate } from './workspace/singleModalGate';
import { isImeComposing } from './ui/imeGuard';

export type Credentials = { password?: string; sshPassword?: string; passphrase?: string };

export function credentialFields(config: ConnectionConfig): (keyof Credentials)[] {
  const fields: (keyof Credentials)[] = [];
  if (config.promptEveryTime && !usesNoDatabaseAuth(config)) fields.push('password');
  const ssh = config.ssh;
  if (ssh.enabled) {
    if (ssh.authType === 'password' && (ssh.promptEveryTime || ssh.passwordEnc == null)) fields.push('sshPassword');
    if (ssh.authType === 'privateKey' && ssh.promptEveryTime) fields.push('passphrase');
  }
  return fields;
}

type Purpose = 'connect' | 'task' | 'test';
type Request = { cfg: CredentialRequest; purpose: Purpose; fields: (keyof Credentials)[] };
type StartTask = (credentials: ConnectionCredentials) => Promise<{ jobId: string }>;
let ask: ((id: string, start: StartTask) => ReturnType<StartTask>) | undefined;

// 每个窗口有自己独立的 renderer。worker 使用一次性凭据，不能复用其它窗口的授权。
export async function startWithCredentials(id: string, start: StartTask) {
  if (!ask) throw new Error('窗口已关闭，无法启动传输');
  return ask(id, start);
}

const labels = { password: '数据库密码', sshPassword: 'SSH 密码', passphrase: '私钥口令' };
export function useCredentialPrompt(connections: ConnectionConfig[]) {
  const [request, setRequest] = useState<Request | null>(null);
  const gate = useRef(new SingleModalGate<Credentials | null>());
  const prompt = useRef((cfg: CredentialRequest, purpose: Purpose = 'connect', input: Credentials = {}): Promise<Credentials | null> => {
    const fields = credentialFields(cfg).filter(field => input[field] === undefined);
    if (!fields.length) return Promise.resolve(input);
    return new Promise(resolve => {
      if (!gate.current.tryAcquire(answer => resolve(answer && { ...input, ...answer }))) return resolve(null);
      setRequest({ cfg, fields, purpose });
    });
  }).current;
  const latest = useRef(connections);
  latest.current = connections;
  useLayoutEffect(() => {
    ask = async (id, start) => {
      const cfg = latest.current.find(c => c.id === id);
      if (!cfg) throw new Error('连接已删除，请重新选择');
      const credentials = await prompt(cfg, 'task');
      const result = credentials && await withCredentialRetry(cfg, credentials, request => prompt(request, 'task'), input => {
        const current = latest.current.find(c => c.id === id);
        if (!current || connectionTargetChanged(cfg, current)) throw new Error('连接目标已改变，请重新发起传输');
        return start(input);
      }, 'task');
      if (!result) throw new Error('未提供本次任务的凭据，传输未启动');
      return result;
    };
    return () => {
      ask = undefined;
      gate.current.release()?.(null);
    };
  }, [prompt]);

  const finish = (answer: Credentials | null) => {
    setRequest(null);
    gate.current.release()?.(answer);
  };
  const dialog = request && (
    <div className="modal-mask credentials-mask" onClick={() => finish(null)} onKeyDown={e => {
      e.stopPropagation();
      if (isImeComposing(e.nativeEvent)) return;
      if (e.key === 'Escape') finish(null);
    }}>
      <form className="modal password-modal" role="dialog" aria-modal="true" aria-labelledby="password-title"
        onClick={e => e.stopPropagation()} onSubmit={e => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          const result: Credentials = {};
          for (const name of request.fields) result[name] = String(data.get(name) ?? '');
          e.currentTarget.reset();
          finish(result);
        }}>
        <header id="password-title">输入密码 — {request.cfg.name}</header>
        <div className="body">
          {request.cfg.credentialReason && <p>{request.cfg.credentialReason} 本次输入不覆盖已存凭据。</p>}
          {!request.cfg.credentialReason && request.purpose !== 'connect' && <p>仅用于本次{request.purpose === 'task' ? '传输' : '测试'}，不保存到连接。</p>}
          {request.fields.map((name, index) => (
            <label key={name} className="ce-field" data-field={name === 'password' ? 'connect-password' : name}>
              <span className="ce-label">{labels[name]}</span>
              <div className="ce-input">
                <input name={name} type="password" required={name !== 'passphrase'} autoFocus={index === 0}
                  autoComplete="off" placeholder={name === 'password' && !request.cfg.credentialReason ? '该连接要求每次手动输入密码' : labels[name]} />
              </div>
            </label>
          ))}
        </div>
        <footer>
          <button type="button" onClick={() => finish(null)}>取消</button>
          <button className="primary" type="submit">{request.purpose === 'task' ? '继续' : request.purpose === 'test' ? '测试连接' : '连接'}</button>
        </footer>
      </form>
    </div>
  );
  return { prompt, dialog };
}
