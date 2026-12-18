import type { RedisAuthMode } from '@dbstudio/core-connection';

export class RedisDriverError extends Error {
  constructor(readonly code: string, message: string, readonly reusable = true) {
    super(message);
    this.name = 'RedisDriverError';
  }
}

const SERVER_ERRORS = new Map([
  ['ASK', '暂不支持 Redis Cluster'],
  ['CLUSTERDOWN', '暂不支持 Redis Cluster'],
  ['MOVED', '暂不支持 Redis Cluster'],
  ['NOPERM', 'Redis 账号无权执行此操作'],
  ['NOAUTH', 'Redis 要求认证，请检查连接设置'],
  ['WRONGPASS', 'Redis 认证失败，请核对凭据'],
  ['WRONGTYPE', 'Redis 键类型已变化，请重新读取'],
  ['READONLY', 'Redis 服务端当前禁止写入'],
  ['EXECABORT', 'Redis 事务未能执行'],
  ['BUSY', 'Redis 正在处理其他操作'],
  ['OOM', 'Redis 服务端内存不足'],
  ['ERR', 'Redis 服务端拒绝此操作'],
]);

const SOCKET_ERRORS = new Map([
  ['ECONNREFUSED', 'Redis 拒绝连接，请检查主机和端口'],
  ['ENOTFOUND', '找不到 Redis 主机，请检查连接地址'],
  ['EAI_AGAIN', 'Redis 域名解析暂时失败，请检查 DNS'],
  ['ENETUNREACH', 'Redis 网络不可达，请核对 VPN 和路由'],
  ['EHOSTUNREACH', 'Redis 主机不可达，请核对 VPN 和路由'],
  ['ECONNRESET', 'Redis 连接已重置'],
  ['CERT_HAS_EXPIRED', 'Redis TLS 证书已过期'],
  ['DEPTH_ZERO_SELF_SIGNED_CERT', 'Redis TLS 证书不受信任'],
  ['SELF_SIGNED_CERT_IN_CHAIN', 'Redis TLS 证书链不受信任'],
  ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', '无法验证 Redis TLS 证书链'],
  ['UNABLE_TO_GET_ISSUER_CERT_LOCALLY', '无法验证 Redis TLS 证书链'],
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'Redis TLS 证书与目标主机名不匹配'],
]);

export function redisError(error: unknown, connected: boolean): RedisDriverError {
  if (error instanceof RedisDriverError) return error;
  if (error instanceof Error) {
    const serverCode = /^(\w+)(?: |$)/.exec(error.message)?.[1];
    const serverMessage = serverCode && SERVER_ERRORS.get(serverCode);
    if (serverCode && serverMessage) return new RedisDriverError(serverCode, serverMessage, connected);
    const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
    const socketMessage = SOCKET_ERRORS.get(code);
    if (socketMessage) return new RedisDriverError(code, socketMessage, false);
    if (code === 'ETIMEDOUT' || error.name.includes('Timeout')) {
      return new RedisDriverError('REDIS_TIMEOUT', 'Redis 操作超时，连接已断开', false);
    }
  }
  return connected
    ? new RedisDriverError('REDIS_ERROR', 'Redis 操作失败')
    : new RedisDriverError('REDIS_DISCONNECTED', 'Redis 连接已断开', false);
}

export function redisConnectError(error: unknown, connected: boolean, auth: RedisAuthMode, tls: boolean): RedisDriverError {
  const failure = redisError(error, connected);
  if (failure.code === 'WRONGPASS') {
    if (auth === 'password') {
      return new RedisDriverError(failure.code, 'Redis 认证失败。「仅密码」使用 default 用户。请核对密码，如使用其他 ACL 用户请选择「ACL 用户名与密码」。', failure.reusable);
    }
    if (auth === 'acl') {
      return new RedisDriverError(failure.code, 'Redis ACL 认证失败。请核对用户名、密码及该用户是否已启用。若服务端只设了密码，请选择「仅密码」。', failure.reusable);
    }
  }
  if (failure.code === 'NOAUTH' && auth === 'none') {
    return new RedisDriverError(failure.code, 'Redis 要求认证。请按服务端配置选择「仅密码」或「ACL 用户名与密码」。', failure.reusable);
  }
  if (failure.code === 'ERR' && auth === 'password' && error instanceof Error &&
      error.message === 'ERR AUTH <password> called without any password configured for the default user. Are you sure your configuration is correct?') {
    return new RedisDriverError(failure.code, 'Redis 的 default 用户未配置密码。若实例无需认证，请选择「无认证」。若使用其他 ACL 用户，请选择「ACL 用户名与密码」。', failure.reusable);
  }
  if (error instanceof Error && !connected) {
    const code = 'code' in error ? error.code : undefined;
    if (tls && code === 'ERR_SSL_WRONG_VERSION_NUMBER') {
      return new RedisDriverError(code, 'Redis TLS 握手失败。请核对目标端口是否提供 TLS。若确认是可信本地实例的明文端口，可将「传输加密」设为「关闭 TLS（明文）」。', false);
    }
    const tlsHint = tls ? '。也请确认目标端口支持 TLS' : '';
    // node-redis 的 ConnectionTimeoutError 未设置 name 或 code。
    if (code === 'ETIMEDOUT' || error.message === 'Connection timeout') {
      return new RedisDriverError(code === 'ETIMEDOUT' ? code : 'REDIS_TIMEOUT', `Redis 连接超时，请检查网络和端口${tlsHint}`, false);
    }
    if (tls && (code === 'ECONNRESET' || error.message === 'Socket closed unexpectedly')) {
      return new RedisDriverError(failure.code, `${failure.message}。请检查网络和端口${tlsHint}`, false);
    }
  }
  return failure;
}
