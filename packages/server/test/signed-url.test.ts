import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { signSubject, verifySubject, withSignedQuery } from '../src/auth/sign-url.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ModelRegistry } from '../src/registry.js';
import { GeometryClient } from '../src/geometry/client.js';
import { StudyManager } from '../src/sim/study-manager.js';

const SECRET = 'sign-secret';

describe('signSubject/verifySubject 纯函数', () => {
  it('往返通过;主体不符拒;过期拒;篡改拒;畸形拒', () => {
    const t = signSubject(SECRET, 'model-1', 3600, 1000);
    expect(verifySubject(SECRET, 'model-1', t, 2000)).toBe(true);
    expect(verifySubject(SECRET, 'model-2', t, 2000)).toBe(false);
    expect(verifySubject(SECRET, 'model-1', t, 1000 + 3600)).toBe(false);
    expect(verifySubject(SECRET, 'model-1', `x${t}`, 2000)).toBe(false);
    for (const bad of [undefined, '', 'nodot', 'a.b.c', 'mac.NaN']) {
      expect(verifySubject(SECRET, 'model-1', bad, 2000)).toBe(false);
    }
  });

  it('withSignedQuery:有密钥附加 ?t=,无密钥原样返回', () => {
    expect(withSignedQuery('http://h/models/m/mesh.glb', 'm')).toBe('http://h/models/m/mesh.glb');
    const signed = withSignedQuery('http://h/models/m/mesh.glb', 'm', SECRET);
    const u = new URL(signed);
    expect(verifySubject(SECRET, 'm', u.searchParams.get('t') ?? undefined)).toBe(true);
  });
});

describe('路由验签', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-sign-'));
  const config = loadConfig({ dataDir, jwtSecret: SECRET });
  const registry = new ModelRegistry();
  const geo = new GeometryClient();
  const studies = new StudyManager({ geo, registry, config });
  const app = buildApp({ config, registry, geo, studies });
  afterAll(async () => { await app.close(); await geo.close(); });

  it('无签名 ⇒ 403 E_URL_EXPIRED(先于 404——不泄露资源存在性)', async () => {
    for (const url of ['/models/m1/mesh.glb', '/models/m1/features', '/jobs/j1/result.json']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('E_URL_EXPIRED');
    }
  });

  it('签名合法但资源不存在 ⇒ 走到原有 404', async () => {
    const t = signSubject(SECRET, 'm1');
    const res = await app.inject({ method: 'GET', url: `/models/m1/mesh.glb?t=${encodeURIComponent(t)}` });
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('E_MODEL_NOT_FOUND');
  });

  it('auth 关闭:无签名照常(404 而非 403)', async () => {
    const config2 = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-nosign-')) });
    const registry2 = new ModelRegistry();
    const geo2 = new GeometryClient();
    const studies2 = new StudyManager({ geo: geo2, registry: registry2, config: config2 });
    const app2 = buildApp({ config: config2, registry: registry2, geo: geo2, studies: studies2 });
    const res = await app2.inject({ method: 'GET', url: '/models/m1/mesh.glb' });
    expect(res.statusCode).toBe(404);
    await app2.close(); await geo2.close();
  });
});
