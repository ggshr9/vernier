// 无数据库:用户落 <dataDir>/auth/users.json(0600)。gen = 撤销代:
// verify 时懒重载(mtime 变了才重读),手工编辑文件 bump gen 即时踢掉存量令牌。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

interface UserRec { passwordHash: string; salt: string; gen: number; createdAt: string; }

const SCRYPT = { N: 16384, r: 8, p: 1 } as const;

function hashPassword(password: string, salt: string): string {
  return crypto.scryptSync(password, salt, 64, SCRYPT).toString('base64url');
}

export class UserStore {
  private file: string;
  private users: Record<string, UserRec> = {};
  private mtimeMs = -1;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'auth', 'users.json');
    this.reloadIfChanged();
  }

  private reloadIfChanged(): void {
    try {
      const st = fs.statSync(this.file);
      if (st.mtimeMs === this.mtimeMs) return;
      this.users = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.mtimeMs = st.mtimeMs;
    } catch {
      this.users = {};
      this.mtimeMs = -1;
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.users, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    try { this.mtimeMs = fs.statSync(this.file).mtimeMs; } catch { this.mtimeMs = -1; }
  }

  create(username: string, password: string): boolean {
    this.reloadIfChanged();
    if (this.users[username]) return false;
    const salt = crypto.randomBytes(16).toString('base64url');
    this.users[username] = {
      passwordHash: hashPassword(password, salt), salt, gen: 0, createdAt: new Date().toISOString(),
    };
    this.persist();
    return true;
  }

  verifyPassword(username: string, password: string): { username: string; gen: number } | null {
    this.reloadIfChanged();
    const rec = this.users[username];
    if (!rec) return null;
    const got = Buffer.from(hashPassword(password, rec.salt), 'base64url');
    const want = Buffer.from(rec.passwordHash, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    return { username, gen: rec.gen };
  }

  get(username: string): { username: string; gen: number } | null {
    this.reloadIfChanged();
    const rec = this.users[username];
    return rec ? { username, gen: rec.gen } : null;
  }
}
