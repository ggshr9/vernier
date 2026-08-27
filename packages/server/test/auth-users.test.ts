import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UserStore } from '../src/auth/users.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-users-'));

describe('auth/users', () => {
  it('注册→密码校验;错密码/未知用户返回 null', () => {
    const store = new UserStore(tmp());
    expect(store.create('alice', 'pw123456')).toBe(true);
    expect(store.verifyPassword('alice', 'pw123456')).toEqual({ username: 'alice', gen: 0 });
    expect(store.verifyPassword('alice', 'wrong')).toBeNull();
    expect(store.verifyPassword('nobody', 'pw123456')).toBeNull();
  });

  it('重名注册拒绝', () => {
    const store = new UserStore(tmp());
    store.create('alice', 'pw123456');
    expect(store.create('alice', 'other')).toBe(false);
  });

  it('落盘持久化,新实例可读;文件 0600', () => {
    const dir = tmp();
    new UserStore(dir).create('alice', 'pw123456');
    const file = path.join(dir, 'auth', 'users.json');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(new UserStore(dir).get('alice')).toEqual({ username: 'alice', gen: 0 });
  });

  it('外部改文件 bump gen,get() 懒重载即时可见(撤销语义)', () => {
    const dir = tmp();
    const store = new UserStore(dir);
    store.create('alice', 'pw123456');
    const file = path.join(dir, 'auth', 'users.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.alice.gen = 5;
    fs.writeFileSync(file, JSON.stringify(raw));
    // 同一毫秒内 rename+write 可能同 mtime——把 mtime 拨到未来确保变化可见
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    expect(store.get('alice')).toEqual({ username: 'alice', gen: 5 });
  });
});
