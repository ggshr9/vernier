import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ModelRegistry } from '../src/registry.js';
import { GeometryClient } from '../src/geometry/client.js';
import { StudyManager } from '../src/sim/study-manager.js';
import { UserStore } from '../src/auth/users.js';
import { issueToken } from '../src/auth/tokens.js';

const SECRET = 'guard-secret';

function makeApp(jwtSecret?: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-guard-'));
  const config = loadConfig({ dataDir, ...(jwtSecret ? { jwtSecret } : {}) });
  const registry = new ModelRegistry();
  const geo = new GeometryClient();
  const studies = new StudyManager({ geo, registry, config });
  const app = buildApp({ config, registry, geo, studies });
  return { app, geo, dataDir };
}

// 无状态 initialize 请求——不需要真正的 MCP 会话,只看 HTTP 层放行/拦截
const MCP_BODY = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } },
};
const MCP_HEADERS = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

describe('/mcp 守卫', () => {
  const closers: Array<() => Promise<unknown>> = [];
  afterAll(async () => { for (const c of closers) await c(); });

  it('auth 关闭(无 jwtSecret):裸请求照常放行', async () => {
    const { app, geo } = makeApp();
    closers.push(() => app.close(), () => geo.close());
    const res = await app.inject({ method: 'POST', url: '/mcp', headers: MCP_HEADERS, payload: MCP_BODY });
    expect(res.statusCode).toBe(200);
  });

  it('auth 开启:无 Bearer ⇒ 401 + RFC9728 challenge 头 + E_AUTH_REQUIRED', async () => {
    const { app, geo } = makeApp(SECRET);
    closers.push(() => app.close(), () => geo.close());
    const res = await app.inject({ method: 'POST', url: '/mcp', headers: MCP_HEADERS, payload: MCP_BODY });
    expect(res.statusCode).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(
      /^Bearer resource_metadata="http:\/\/localhost:\d+\/\.well-known\/oauth-protected-resource"$/);
    expect(res.json().code).toBe('E_AUTH_REQUIRED');
  });

  it('auth 开启:百分号编码路径 /%6dcp(解码后即 /mcp)无 Bearer ⇒ 401,不得绕过守卫', async () => {
    const { app, geo } = makeApp(SECRET);
    closers.push(() => app.close(), () => geo.close());
    const res = await app.inject({ method: 'POST', url: '/%6dcp', headers: MCP_HEADERS, payload: MCP_BODY });
    expect(res.statusCode).toBe(401);
  });

  it('伪造/过期令牌 ⇒ 401 E_AUTH_INVALID;合法令牌 ⇒ 200', async () => {
    const { app, geo, dataDir } = makeApp(SECRET);
    closers.push(() => app.close(), () => geo.close());
    const users = new UserStore(dataDir);
    users.create('alice', 'pw123456');
    const bad = await app.inject({ method: 'POST', url: '/mcp',
      headers: { ...MCP_HEADERS, authorization: 'Bearer garbage' }, payload: MCP_BODY });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().code).toBe('E_AUTH_INVALID');
    const jwt = issueToken(SECRET, { username: 'alice', gen: 0 });
    const good = await app.inject({ method: 'POST', url: '/mcp',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${jwt}` }, payload: MCP_BODY });
    expect(good.statusCode).toBe(200);
  });

  it('gen 落后(已撤销)⇒ 401;不存在的用户 ⇒ 401', async () => {
    const { app, geo, dataDir } = makeApp(SECRET);
    closers.push(() => app.close(), () => geo.close());
    const users = new UserStore(dataDir);
    users.create('alice', 'pw123456');
    const file = path.join(dataDir, 'auth', 'users.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.alice.gen = 2;
    fs.writeFileSync(file, JSON.stringify(raw));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    const stale = issueToken(SECRET, { username: 'alice', gen: 1 });
    const r1 = await app.inject({ method: 'POST', url: '/mcp',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${stale}` }, payload: MCP_BODY });
    expect(r1.statusCode).toBe(401);
    const ghost = issueToken(SECRET, { username: 'ghost', gen: 0 });
    const r2 = await app.inject({ method: 'POST', url: '/mcp',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${ghost}` }, payload: MCP_BODY });
    expect(r2.statusCode).toBe(401);
  });

  it('auth 开启不影响 /health', async () => {
    const { app, geo } = makeApp(SECRET);
    closers.push(() => app.close(), () => geo.close());
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });
});
