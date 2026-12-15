import { describe, expect, it } from 'vitest';
import { mongoError } from './errors';

describe('MongoDB 错误脱敏', () => {
  it.each([
    ['SELF_SIGNED_CERT_IN_CHAIN', 'MONGO_TLS_CERTIFICATE'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'MONGO_TLS_HOSTNAME'],
    ['ERR_SSL_WRONG_VERSION_NUMBER', 'MONGO_TLS_NEGOTIATION'],
  ])('从 MongoServerSelectionError 的原因链保留 %s', (nativeCode, code) => {
    const cause = Object.assign(new Error('raw-with-sensitive-context'), { code: nativeCode });
    const network = Object.assign(new Error('raw-with-sensitive-context', { cause }), { name: 'MongoNetworkError' });
    const error = Object.assign(new Error('raw-with-sensitive-context', { cause: network }), { name: 'MongoServerSelectionError' });
    const result = mongoError(error);
    expect(result).toMatchObject({ code, reusable: false, nativeCode });
    expect(result.message).not.toContain('raw-with-sensitive-context');
  });

  it('将用户名密码和认证库失败按服务端认证码分类', () => {
    expect(mongoError({ name: 'MongoServerError', code: 18, message: 'raw-with-sensitive-context' }))
      .toMatchObject({ code: 'MONGO_AUTHENTICATION_FAILED', nativeCode: 18 });
  });
});
