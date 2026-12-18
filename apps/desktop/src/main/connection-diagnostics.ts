import type { ConnectionConfig } from '@dbstudio/core-connection';
import { DriverError } from '@dbstudio/core-driver-mysql';
import { describeMongoError, MongoWorkspaceError } from './mongo-errors.js';
import { describePgConnectionError } from './pg-workspace.js';
import { describeRedisError } from './redis-errors.js';

export type ConnectionStage = '连接设置' | 'SSH 隧道' | '业务连接';

const NETWORK: Record<string, string> = {
  ENOTFOUND: '域名解析失败，请核对主机名和 VPN 的 DNS 设置',
  EAI_AGAIN: '域名解析暂时失败，请确认 DNS 可用后重试',
  ECONNREFUSED: '目标拒绝连接，请检查服务是否启动、端口是否正确',
  EHOSTUNREACH: '目标主机不可达，请核对 VPN 和路由',
  ENETUNREACH: '目标网络不可达，请核对 VPN 和路由',
  ETIMEDOUT: '连接超时，请检查网络、VPN 和服务端响应',
  ECONNRESET: '连接被重置，请核对服务端口和 TLS 设置',
  PROTOCOL_CONNECTION_LOST: '连接中断，请检查服务端口和网络',
  EPIPE: '连接中断，请检查网络和服务状态',
};

const MYSQL: Record<string, string> = {
  ER_ACCESS_DENIED_ERROR: '认证失败（Access denied），请核对用户名、密码及登录来源限制',
  ER_DBACCESS_DENIED_ERROR: '无权访问目标数据库，请核对默认库和授权',
  ER_BAD_DB_ERROR: '目标数据库不存在，请核对默认库名',
  ER_CON_COUNT_ERROR: '服务端连接数已满，请释放不用的连接后重试',
  ER_HOST_NOT_PRIVILEGED: '服务端拒绝当前来源，请核对主机授权',
  HANDSHAKE_NO_SSL_SUPPORT: '服务端不支持 TLS，请检查提供 TLS 的端口',
  HANDSHAKE_SSL_ERROR: 'TLS 协商失败，请核对证书和服务端口',
  SSL_READ_FAILED: 'TLS 文件读取失败，请核对证书和私钥路径及访问权限',
};

/** 测试与正式连接共用。原生错误可能带 URI、账号和私钥路径，只输出已知错误码和脱敏原因。 */
export function connectionFailure(error: unknown, cfg: ConnectionConfig, started: number, stage: ConnectionStage) {
  const elapsedMs = Math.ceil(performance.now() - started);
  const raw = error as { code?: unknown; connectionStage?: string; cause?: Error } | null;
  const rawCode = typeof raw?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(raw.code) ? raw.code : '';
  const phase = raw?.connectionStage === '管理连接' || raw?.connectionStage === '会话初始化' ? raw.connectionStage : stage;
  const result = (step: string, code: string, reason: string, native?: string | number) => ({
    code, elapsedMs,
    message: `${step}（${code}${native == null || native === code ? '' : ' / ' + native}，耗时 ${elapsedMs} ms）${reason}`,
  });
  if (rawCode === 'SSH_PASSWORD_UNAVAILABLE' || rawCode === 'PASSPHRASE_UNAVAILABLE') {
    const field = rawCode === 'SSH_PASSWORD_UNAVAILABLE' ? 'SSH 密码' : '私钥口令';
    return result('SSH 认证', rawCode, `无法解密已保存的${field}，请解锁钥匙串或重新输入`);
  }
  if (stage === '连接设置' && (rawCode === 'VALIDATION' || rawCode === 'BUSY' || rawCode === 'SOURCE_CHANGED') && error instanceof Error) {
    return result(stage, rawCode, error.message);
  }
  if (rawCode === 'NOT_IMPLEMENTED' && cfg.ssh.enabled && (cfg.type === 'redis' || cfg.type === 'mongodb')) {
    return result('连接设置', rawCode, '此引擎仅支持直连，请检查 SSH 设置');
  }
  const keyError = cfg.ssh.enabled && error instanceof Error &&
    (error.name === 'SshKeyReadError' || rawCode === 'ENOENT' || rawCode === 'EACCES');
  if (rawCode.startsWith('SSH_') || stage === 'SSH 隧道' || keyError) {
    if (rawCode === 'SSH_CHANNEL_FAILED') return result(phase + ' · SSH 转发', rawCode, '无法建立转发，请检查跳板机至数据库的网络和转发权限');
    if (raw?.cause instanceof Error && raw.cause.message.startsWith('Cannot parse privateKey:')) {
      if (/passphrase/i.test(raw.cause.message)) return result('SSH 私钥', 'PASSPHRASE_UNAVAILABLE', '私钥无法解密，请核对私钥口令');
      return result('SSH 私钥', 'SSH_FAILED', '无法解析私钥，请核对私钥文件格式');
    }
    if (rawCode === 'SSH_AUTH_FAILED') return result('SSH 认证', rawCode, '跳板机认证失败，请检查 SSH 用户名和认证方式');
    if (rawCode === 'SSH_TIMEOUT') return result('SSH 隧道', rawCode, 'SSH 隧道建立超时，请检查跳板机网络和端口');
    if (keyError) return result('SSH 私钥', 'SSH_FAILED', '无法使用私钥，请核对路径和文件权限（0600）');
    return result('SSH 隧道', 'SSH_FAILED', '请核对跳板机地址、端口和网络');
  }

  const failure = cfg.type === 'postgresql' ? describePgConnectionError(error, cfg)
    : cfg.type === 'redis' ? describeRedisError(error)
    : cfg.type === 'mongodb' ? describeMongoError(error) : null;
  const code = failure?.code ?? (NETWORK[rawCode] || MYSQL[rawCode] || /^(ER_|HANDSHAKE_)/.test(rawCode) ? rawCode : 'CONNECT_FAILED');
  const native = failure instanceof MongoWorkspaceError ? failure.nativeCode : undefined;
  const detail = String(native ?? code);
  const handshake = error instanceof DriverError && error.handshakeStage;
  const step = handshake ? phase + ' · ' + handshake : phase;
  if (detail === 'ENOTFOUND' || detail === 'EAI_AGAIN') return result(phase + ' · DNS', code, NETWORK[detail], native);
  if (NETWORK[detail] && cfg.type !== 'redis') return result(step, code, NETWORK[detail], native);
  if (code === '28P01' || code === 'MONGO_AUTHENTICATION_FAILED') {
    return result(phase + ' · 认证', code, '认证失败，请核对用户名、密码和认证设置', native);
  }
  if (failure && (code === 'WRONGPASS' || code === 'NOAUTH')) return result(phase + ' · 认证', code, failure.message);
  if (cfg.type === 'postgresql' && error instanceof Error && error.message === 'timeout expired') {
    return result(phase, code, NETWORK.ETIMEDOUT);
  }
  if (cfg.type === 'mysql' && (code === 'ER_ACCESS_DENIED_ERROR' || (error instanceof Error && /^Access denied\b/.test(error.message)))) {
    return result(phase + ' · 认证', code, MYSQL.ER_ACCESS_DENIED_ERROR);
  }
  const tls = /SSL|TLS|CERT|SELF_SIGNED/.test(code) || (code === 'POSTGRES_ERROR' && failure?.message.includes('TLS'));
  const reason = failure?.message ?? MYSQL[code] ?? '请核对服务状态、连接配置和目标地址';
  return result(tls ? phase + ' · TLS' : step, code, reason, native);
}
