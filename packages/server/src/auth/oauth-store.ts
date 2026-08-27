// OAuth 存储:授权码=内存(5min 单次消费,重启即失效无害);refresh/clients 落盘
// <dataDir>/auth/,refresh 只存 sha256(轮换 + 复用撤全族)。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface CodeRecord {
  clientId: string; redirectUri: string; codeChallenge: string; sub: string; exp: number;
}
interface RefreshRecord { familyId: string; sub: string; exp: number; consumed: boolean; }
interface ClientRecord { redirectUris: string[]; createdAt: string; }

const CODE_TTL_SEC = 300;
const REFRESH_TTL_SEC = 180 * 24 * 3600;
const nowSec = () => Math.floor(Date.now() / 1000);
const sha256hex = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  const digest = crypto.createHash('sha256').update(verifier).digest('base64url');
  const a = Buffer.from(digest); const b = Buffer.from(challenge);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function redirectUriAllowed(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (!LOOPBACK.has(u.hostname)) return false;  // 端口浮动仅限 loopback(RFC 8252 §7.3)
  return registered.some((r) => {
    try {
      const ru = new URL(r);
      return LOOPBACK.has(ru.hostname) && ru.protocol === u.protocol && ru.pathname === u.pathname;
    } catch { return false; }
  });
}

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

export class OAuthStore {
  private authDir: string;
  private clients: Record<string, ClientRecord>;
  private refresh: Record<string, RefreshRecord>;
  private codes = new Map<string, CodeRecord>();

  constructor(dataDir: string) {
    this.authDir = path.join(dataDir, 'auth');
    this.clients = readJson(path.join(this.authDir, 'clients.json')) ?? {};
    this.refresh = readJson(path.join(this.authDir, 'refresh.json')) ?? {};
  }

  private persist(name: 'clients.json' | 'refresh.json', data: unknown): void {
    fs.mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.authDir, name);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  registerClient(redirectUris: string[]): string {
    const clientId = crypto.randomBytes(16).toString('base64url');
    this.clients[clientId] = { redirectUris, createdAt: new Date().toISOString() };
    this.persist('clients.json', this.clients);
    return clientId;
  }

  getClient(clientId: string): { redirectUris: string[] } | null {
    const rec = this.clients[clientId];
    return rec ? { redirectUris: rec.redirectUris } : null;
  }

  issueCode(rec: Omit<CodeRecord, 'exp'>, now = nowSec()): string {
    const code = crypto.randomBytes(32).toString('base64url');
    this.codes.set(code, { ...rec, exp: now + CODE_TTL_SEC });
    return code;
  }

  consumeCode(code: string, now = nowSec()): CodeRecord | null {
    const rec = this.codes.get(code);
    this.codes.delete(code);  // 无论成败先删——原子单次消费
    return rec && rec.exp > now ? rec : null;
  }

  issueRefresh(sub: string, familyId: string = crypto.randomUUID(), now = nowSec()): string {
    const token = crypto.randomBytes(48).toString('base64url');
    this.refresh[sha256hex(token)] = { familyId, sub, exp: now + REFRESH_TTL_SEC, consumed: false };
    this.persist('refresh.json', this.refresh);
    return token;
  }

  rotateRefresh(token: string, now = nowSec()): { sub: string; token: string } | 'reused' | null {
    const rec = this.refresh[sha256hex(token)];
    if (!rec || rec.exp <= now) return null;
    if (rec.consumed) {
      // 复用检测:整族撤销(旧 token 泄露/重放的信号)
      for (const [k, r] of Object.entries(this.refresh)) {
        if (r.familyId === rec.familyId) delete this.refresh[k];
      }
      this.persist('refresh.json', this.refresh);
      return 'reused';
    }
    rec.consumed = true;
    const next = this.issueRefresh(rec.sub, rec.familyId, now); // 内部已 persist
    return { sub: rec.sub, token: next };
  }
}
