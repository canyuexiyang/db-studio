export class MongoWorkspaceError extends Error {
  constructor(readonly code: string, message: string, readonly nativeCode?: string | number) {
    super(message);
    this.name = 'MongoWorkspaceError';
  }
}

export function describeMongoError(error: unknown): MongoWorkspaceError {
  if (error instanceof MongoWorkspaceError) return error;
  // 原生驱动错误可能含连接 URI、查询或文档。仅接受驱动包装后的脱敏错误。
  if (error instanceof Error && error.name === 'MongoDriverError' && 'code' in error && typeof error.code === 'string') {
    const nativeCode = 'nativeCode' in error && (typeof error.nativeCode === 'string' || typeof error.nativeCode === 'number')
      ? error.nativeCode : undefined;
    return new MongoWorkspaceError(error.code, error.message, nativeCode);
  }
  return new MongoWorkspaceError('INTERNAL', 'MongoDB 操作失败');
}
