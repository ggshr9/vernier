import { describe, it, expect } from 'vitest';
import { issueToken, verifyToken } from '../src/auth/tokens.js';

const SECRET = 'unit-secret';

describe('auth/tokens', () => {
  it('签发→校验往返,claims 正确', () => {
    const jwt = issueToken(SECRET, { username: 'alice', gen: 3 });
    const p = verifyToken(SECRET, jwt);
    expect(p).toEqual({ sub: 'alice', name: 'alice', gen: 3 });
  });

  it('过期令牌拒绝', () => {
    const jwt = issueToken(SECRET, { username: 'a', gen: 0 }, 100, 1000);
    expect(verifyToken(SECRET, jwt, 1099)).not.toBeNull();
    expect(verifyToken(SECRET, jwt, 1100)).toBeNull();
  });

  it('篡改 payload 拒绝', () => {
    const jwt = issueToken(SECRET, { username: 'a', gen: 0 });
    const [h, , s] = jwt.split('.');
    const fake = Buffer.from(JSON.stringify({ sub: 'b', name: 'b', iat: 0, exp: 9e9, gen: 0 })).toString('base64url');
    expect(verifyToken(SECRET, `${h}.${fake}.${s}`)).toBeNull();
  });

  it('错误密钥拒绝', () => {
    expect(verifyToken('other', issueToken(SECRET, { username: 'a', gen: 0 }))).toBeNull();
  });

  it('畸形输入不抛异常只返回 null', () => {
    for (const bad of ['', 'a', 'a.b', 'a.b.c', '..', 'x.y.z.w']) {
      expect(verifyToken(SECRET, bad)).toBeNull();
    }
  });
});
