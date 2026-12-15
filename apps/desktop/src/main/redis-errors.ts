export class RedisWorkspaceError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'RedisWorkspaceError';
  }
}

export function describeRedisError(error: unknown): RedisWorkspaceError {
  if (error instanceof RedisWorkspaceError) return error;
  // 驱动已经脱敏，来自 Node 或 IPC 数据的任意对象不能进入主进程日志。
  if (error instanceof Error && error.name === 'RedisDriverError' && 'code' in error && typeof error.code === 'string') {
    return new RedisWorkspaceError(error.code, error.message);
  }
  return new RedisWorkspaceError('INTERNAL', 'Redis 操作失败');
}
