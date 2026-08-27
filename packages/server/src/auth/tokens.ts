// 手写 HS256 JWT 子集(仓库零新依赖惯例):只签/验本服务自己的令牌,
// 不支持其它 alg——header 里 alg 非 HS256 一律拒,天然免疫 alg 混淆攻击。
import crypto from 'node:crypto';

export interface TokenPrincipal { sub: string; name: string; gen: number; }

export const ACCESS_TTL_SEC = 7 * 24 * 3600;

const nowSec = () => Math.floor(Date.now() / 1000);

function hmac(secret: string, data: string): Buffer {
  return crypto.createHmac('sha256', secret).update(data).digest();
}

export function issueToken(
  secret: string,
  user: { username: string; gen: number },
  ttlSec = ACCESS_TTL_SEC,
  now = nowSec(),
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    sub: user.username, name: user.username, iat: now, exp: now + ttlSec, gen: user.gen,
  })).toString('base64url');
  const sig = hmac(secret, `${header}.${payload}`).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyToken(secret: string, jwt: string, now = nowSec()): TokenPrincipal | null {
  const parts = jwt.split('.');
  if (parts.length !== 3) return null;
  const [h, p, s] = parts;
  const expect = hmac(secret, `${h}.${p}`);
  const got = Buffer.from(s, 'base64url');
  if (got.length !== expect.length || !crypto.timingSafeEqual(got, expect)) return null;
  let header: unknown, payload: any;
  try {
    header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  } catch { return null; }
  if ((header as { alg?: string })?.alg !== 'HS256') return null;
  if (typeof payload?.sub !== 'string' || typeof payload?.exp !== 'number'
    || typeof payload?.gen !== 'number') return null;
  if (payload.exp <= now) return null;
  return { sub: payload.sub, name: typeof payload.name === 'string' ? payload.name : payload.sub, gen: payload.gen };
}
