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

function makeApp() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-authz-'));
  const config = loadConfig({ dataDir, jwtSecret: 'authz-secret' });
  const registry = new ModelRegistry();
  const geo = new GeometryClient();
  const studies = new StudyManager({ geo, registry, config });
  return { app: buildApp({ config, registry, geo, studies }), geo, dataDir };
}

const CB = 'http://127.0.0.1:33418/callback';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM_CT = { 'content-type': 'application/x-www-form-urlencoded' };

describe('authorize + signup', () => {
  const { app, geo, dataDir } = makeApp();
  afterAll(async () => { await app.close(); await geo.close(); });
  let clientId: string;

  const authzQuery = () => `response_type=code&client_id=${clientId}&redirect_uri=${encodeURIComponent(CB)}` +
    `&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=xyz`;

  it('准备:注册客户端与用户', async () => {
    const reg = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CB] } });
    clientId = reg.json().client_id;
    new UserStore(dataDir).create('alice', 'pw123456');
    expect(clientId).toBeTruthy();
  });

  it('GET authorize:合法参数渲染登录页(中文);未知 client 400;method=plain 400', async () => {
    const ok = await app.inject({ method: 'GET', url: `/oauth/authorize?${authzQuery()}` });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toContain('text/html');
    expect(ok.body).toContain('登录');
    const badClient = await app.inject({ method: 'GET',
      url: `/oauth/authorize?${authzQuery().replace(clientId, 'nope')}` });
    expect(badClient.statusCode).toBe(400);
    const plain = await app.inject({ method: 'GET',
      url: `/oauth/authorize?${authzQuery().replace('S256', 'plain')}` });
    expect(plain.statusCode).toBe(400);
  });

  it('POST authorize:密码对 ⇒ 302 带 code+state;密码错 ⇒ 200 页内报错', async () => {
    const ok = await app.inject({ method: 'POST', url: '/oauth/authorize', headers: FORM_CT,
      payload: form({ username: 'alice', password: 'pw123456', client_id: clientId,
        redirect_uri: CB, code_challenge: CHALLENGE, state: 'xyz' }) });
    expect(ok.statusCode).toBe(302);
    const loc = new URL(ok.headers.location as string);
    expect(loc.origin + loc.pathname).toBe(CB);
    expect(loc.searchParams.get('code')).toBeTruthy();
    expect(loc.searchParams.get('state')).toBe('xyz');
    const bad = await app.inject({ method: 'POST', url: '/oauth/authorize', headers: FORM_CT,
      payload: form({ username: 'alice', password: 'wrong', client_id: clientId,
        redirect_uri: CB, code_challenge: CHALLENGE, state: 'xyz' }) });
    expect(bad.statusCode).toBe(200);
    expect(bad.body).toContain('用户名或密码错误');
  });

  it('POST authorize 用未注册 redirect_uri ⇒ 400(不回跳)', async () => {
    const res = await app.inject({ method: 'POST', url: '/oauth/authorize', headers: FORM_CT,
      payload: form({ username: 'alice', password: 'pw123456', client_id: clientId,
        redirect_uri: 'http://evil.com/cb', code_challenge: CHALLENGE, state: 'xyz' }) });
    expect(res.statusCode).toBe(400);
  });

  it('signup:GET 渲染注册页;POST 建号后 302 回 authorize;重名报错', async () => {
    const page = await app.inject({ method: 'GET', url: `/oauth/signup?return=${encodeURIComponent(authzQuery())}` });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('注册');
    const created = await app.inject({ method: 'POST', url: '/oauth/signup', headers: FORM_CT,
      payload: form({ username: 'bob', password: 'pw123456', return: authzQuery() }) });
    expect(created.statusCode).toBe(302);
    expect(created.headers.location).toBe(`/oauth/authorize?${authzQuery()}`);
    const dup = await app.inject({ method: 'POST', url: '/oauth/signup', headers: FORM_CT,
      payload: form({ username: 'bob', password: 'x', return: '' }) });
    expect(dup.statusCode).toBe(200);
    expect(dup.body).toContain('用户名已存在');
  });
});
