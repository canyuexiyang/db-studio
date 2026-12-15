export class MongoDriverError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly reusable = true,
    readonly nativeCode?: string | number,
  ) {
    super(message);
    this.name = 'MongoDriverError';
  }
}

export function badInput(message: string): never {
  throw new MongoDriverError('MONGO_INVALID_INPUT', `MongoDB ${message}`);
}

const CERTIFICATE_ERRORS = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID',
  'CERT_REVOKED', 'INVALID_CA',
]);
const TLS_ERRORS = new Set([
  'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_UNKNOWN_PROTOCOL', 'ERR_SSL_UNSUPPORTED_PROTOCOL',
  'ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION', 'ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE',
]);

export function mongoError(error: unknown): MongoDriverError {
  if (error instanceof MongoDriverError) return error;
  type NativeError = { name?: string; code?: unknown; cause?: NativeError; reason?: { error?: NativeError } };
  const native = error as NativeError | null;
  let code: string | number | undefined;
  let cause: NativeError | null | undefined = native;
  for (let depth = 0; cause && depth < 6; depth++) {
    const raw = cause.code;
    if (typeof raw === 'number' || (typeof raw === 'string' && /^[A-Z0-9_]{1,64}$/.test(raw))) code ??= raw;
    if (raw === 'ERR_TLS_CERT_ALTNAME_INVALID') {
      return new MongoDriverError('MONGO_TLS_HOSTNAME', 'MongoDB TLS 证书与连接主机名不匹配', false, raw);
    }
    if (typeof raw === 'string' && CERTIFICATE_ERRORS.has(raw)) {
      return new MongoDriverError('MONGO_TLS_CERTIFICATE', 'MongoDB TLS 证书链校验失败，请核对可信 CA 及证书有效期', false, raw);
    }
    if (typeof raw === 'string' && TLS_ERRORS.has(raw)) {
      return new MongoDriverError('MONGO_TLS_NEGOTIATION', 'MongoDB TLS 协商失败，请核对 TLS 模式和端口', false, raw);
    }
    cause = cause.cause ?? cause.reason?.error;
  }
  const name = native?.name ?? '';
  if (code === 13) return new MongoDriverError('MONGO_PERMISSION', '没有执行此 MongoDB 操作的权限', true, code);
  if (code === 18) return new MongoDriverError('MONGO_AUTHENTICATION_FAILED', 'MongoDB 用户名、密码或认证库不匹配', false, code);
  if (code === 26) return new MongoDriverError('MONGO_MISSING_COLLECTION', 'MongoDB 集合不存在', true, code);
  if (code === 50 || code === 262 || name === 'MongoOperationTimeoutError' || name === 'MongoNetworkTimeoutError') {
    return new MongoDriverError('MONGO_TIMEOUT', 'MongoDB 操作超时', name !== 'MongoNetworkTimeoutError', code);
  }
  if (code === 11601) return new MongoDriverError('MONGO_INTERRUPTED', 'MongoDB 操作被服务端中断', true, code);
  if (code === 10107 || code === 13435 || code === 11602 || code === 189 || code === 91) {
    return new MongoDriverError('MONGO_NOT_PRIMARY', '直连的 MongoDB 节点当前不可用，请检查节点角色', true, code);
  }
  if (name === 'MongoServerSelectionError' || name === 'MongoTopologyClosedError' ||
      name === 'MongoNotConnectedError' || name === 'MongoNetworkError' || name === 'PoolClearedError' ||
      code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ENOTFOUND') {
    return new MongoDriverError('MONGO_DISCONNECTED', 'MongoDB 连接已断开或无法建立', false, code);
  }
  if (code === 11000) return new MongoDriverError('MONGO_DUPLICATE_KEY', 'MongoDB 修改违反唯一索引约束', true, code);
  if (code === 121) return new MongoDriverError('MONGO_DOCUMENT_VALIDATION', 'MongoDB 修改未通过集合的文档验证', true, code);
  return new MongoDriverError('MONGO_OPERATION_FAILED', 'MongoDB 操作失败', true, code);
}
