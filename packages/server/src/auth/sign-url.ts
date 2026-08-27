// 浏览器路由的能力令牌:viewer 裸 fetch 无法带 header,URL 均由服务端出口 mint,
// 故用 ?t=HMAC(subject|exp) 签名。subject=modelId/jobId——deriveFeaturesUrl 改写
// mesh.glb→features 时保留 query,mesh/features 一签两用正依赖这一点。
import crypto from 'node:crypto';

const nowSec = () => Math.floor(Date.now() / 1000);
export const SIGN_TTL_SEC = 24 * 3600;

function mac(secret: string, subject: string, exp: number): Buffer {
  return crypto.createHmac('sha256', secret).update(`${subject}|${exp}`).digest();
}

export function signSubject(secret: string, subject: string, ttlSec = SIGN_TTL_SEC, now = nowSec()): string {
  const exp = now + ttlSec;
  return `${mac(secret, subject, exp).toString('base64url')}.${exp}`;
}

export function verifySubject(secret: string, subject: string, t: string | undefined, now = nowSec()): boolean {
  if (!t) return false;
  const dot = t.lastIndexOf('.');
  if (dot < 0) return false;
  const exp = Number(t.slice(dot + 1));
  if (!Number.isInteger(exp) || exp <= now) return false;
  const expect = mac(secret, subject, exp);
  const got = Buffer.from(t.slice(0, dot), 'base64url');
  return got.length === expect.length && crypto.timingSafeEqual(got, expect);
}

export function withSignedQuery(url: string, subject: string, secret?: string): string {
  if (!secret) return url;
  return `${url}?t=${encodeURIComponent(signSubject(secret, subject))}`;
}
