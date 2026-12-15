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
