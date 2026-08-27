import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ModelRegistry } from '../src/registry.js';
import { GeometryClient } from '../src/geometry/client.js';
import { StudyManager } from '../src/sim/study-manager.js';

function makeApp() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-oauthmeta-'));
  const config = loadConfig({ dataDir, jwtSecret: 'meta-secret' });
  const registry = new ModelRegistry();
  const geo = new GeometryClient();
  const studies = new StudyManager({ geo, registry, config });
  return { app: buildApp({ config, registry, geo, studies }), geo };
}

describe('OAuth 元数据与注册', () => {
  const { app, geo } = makeApp();
  afterAll(async () => { await app.close(); await geo.close(); });

  it('AS 元数据:端点齐全,S256 only,公开客户端', async () => {
    const res = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' });
    expect(res.statusCode).toBe(200);
    const meta = res.json();
    expect(meta.authorization_endpoint).toMatch(/\/oauth\/authorize$/);
    expect(meta.token_endpoint).toMatch(/\/oauth\/token$/);
    expect(meta.registration_endpoint).toMatch(/\/oauth\/register$/);
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
    expect(meta.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(meta.token_endpoint_auth_methods_supported).toEqual(['none']);
  });

  it('保护资源元数据指向本机 AS', async () => {
    const res = await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource' });
    expect(res.statusCode).toBe(200);
    expect(res.json().authorization_servers).toHaveLength(1);
  });

  it('X-Forwarded-* 改写元数据 base', async () => {
    const res = await app.inject({
      method: 'GET', url: '/.well-known/oauth-authorization-server',
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'caliper.example.com' },
    });
    expect(res.json().issuer).toBe('https://caliper.example.com');
  });

  it('动态注册:合法 redirect_uris ⇒ 201 返回 client_id 无 secret;非法 ⇒ 400', async () => {
    const ok = await app.inject({ method: 'POST', url: '/oauth/register',
      payload: { redirect_uris: ['http://127.0.0.1:33418/callback'] } });
    expect(ok.statusCode).toBe(201);
    const body = ok.json();
    expect(typeof body.client_id).toBe('string');
    expect(body.client_secret).toBeUndefined();
    expect(body.token_endpoint_auth_method).toBe('none');
    const bad = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [] } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('invalid_client_metadata');
  });

  it('auth 关闭时 well-known 不注册(404)', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-noauth-'));
    const config = loadConfig({ dataDir });
    const registry = new ModelRegistry();
    const geo2 = new GeometryClient();
    const studies = new StudyManager({ geo: geo2, registry, config });
    const app2 = buildApp({ config, registry, geo: geo2, studies });
    const res = await app2.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' });
    expect(res.statusCode).toBe(404);
    await app2.close(); await geo2.close();
  });
});
