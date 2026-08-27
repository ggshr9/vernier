import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { OAuthStore, verifyPkceS256, redirectUriAllowed } from '../src/auth/oauth-store.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-oauth-'));

describe('PKCE / redirect_uri 纯函数', () => {
  it('S256 verifier↔challenge 匹配', () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    expect(verifyPkceS256(verifier, challenge)).toBe(true);
    expect(verifyPkceS256('wrong', challenge)).toBe(false);
    expect(verifyPkceS256('', '')).toBe(false);
  });

  it('redirect:精确匹配通过;loopback 端口浮动通过;其余拒', () => {
    const reg = ['http://127.0.0.1:33418/callback', 'https://app.example.com/cb'];
    expect(redirectUriAllowed(reg, 'https://app.example.com/cb')).toBe(true);
    expect(redirectUriAllowed(reg, 'http://127.0.0.1:5555/callback')).toBe(true);
    expect(redirectUriAllowed(reg, 'https://app.example.com/other')).toBe(false);
    expect(redirectUriAllowed(reg, 'http://evil.com/callback')).toBe(false);
    expect(redirectUriAllowed(reg, 'not a url')).toBe(false);
  });
});

describe('OAuthStore', () => {
  it('客户端注册落盘,新实例可读', () => {
    const dir = tmp();
    const id = new OAuthStore(dir).registerClient(['http://127.0.0.1:1/cb']);
    expect(new OAuthStore(dir).getClient(id)).toEqual({ redirectUris: ['http://127.0.0.1:1/cb'] });
    expect(new OAuthStore(dir).getClient('nope')).toBeNull();
  });

  it('授权码:单次消费;过期拒;二次消费拒', () => {
    const store = new OAuthStore(tmp());
    const rec = { clientId: 'c', redirectUri: 'u', codeChallenge: 'ch', sub: 'alice' };
    const code = store.issueCode(rec, 1000);
    expect(store.consumeCode(code, 1100)).toMatchObject(rec);
    expect(store.consumeCode(code, 1100)).toBeNull();
    const code2 = store.issueCode(rec, 1000);
    expect(store.consumeCode(code2, 1000 + 301)).toBeNull();
  });

  it('refresh:轮换换新;旧 token 复用 ⇒ 全族撤销', () => {
    const store = new OAuthStore(tmp());
    const t1 = store.issueRefresh('alice');
    const r1 = store.rotateRefresh(t1);
    expect(r1).toMatchObject({ sub: 'alice' });
    const t2 = (r1 as { token: string }).token;
    expect(store.rotateRefresh(t1)).toBe('reused'); // 复用旧 token
    expect(store.rotateRefresh(t2)).toBeNull();     // 全族已撤,t2 也死
    expect(store.rotateRefresh('unknown')).toBeNull();
  });

  it('refresh sha256 落盘,不存明文', () => {
    const dir = tmp();
    const t = new OAuthStore(dir).issueRefresh('alice');
    const raw = fs.readFileSync(path.join(dir, 'auth', 'refresh.json'), 'utf8');
    expect(raw).not.toContain(t);
    expect(raw).toContain(crypto.createHash('sha256').update(t).digest('hex'));
  });
});
