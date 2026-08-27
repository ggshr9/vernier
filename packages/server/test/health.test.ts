import { describe, it, expect, afterAll } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ModelRegistry } from '../src/registry.js';
import { GeometryClient } from '../src/geometry/client.js';
import { StudyManager } from '../src/sim/study-manager.js';

describe('health', () => {
  const geo = new GeometryClient();
  afterAll(() => geo.close());

  it('GET /health 返回 ok 与版本', async () => {
    const config = loadConfig();
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok', service: 'caliper', version: '0.1.0' });
    await app.close();
  });

  it('CORS: localhost 源放行,响应带 access-control-allow-origin', async () => {
    const config = loadConfig();
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://localhost:5173' },
    });
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    await app.close();
  });

  it('CORS: IPv6 回环源([::1])放行,响应带 access-control-allow-origin', async () => {
    const config = loadConfig();
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://[::1]:5173' },
    });
    expect(res.headers['access-control-allow-origin']).toBe('http://[::1]:5173');
    await app.close();
  });

  it('CORS: corsOrigins 追加的远程源放行,未列入的仍拒绝', async () => {
    const config = loadConfig({ corsOrigins: ['http://192.0.2.10:5174'] });
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    const allowed = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://192.0.2.10:5174' },
    });
    expect(allowed.headers['access-control-allow-origin']).toBe('http://192.0.2.10:5174');
    const denied = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'http://192.0.2.10:9999' },
    });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });

  it('CORS: 非本机源不放行,响应无 access-control-allow-origin', async () => {
    const config = loadConfig();
    const registry = new ModelRegistry();
    const studies = new StudyManager({ geo, registry, config });
    const app = buildApp({ config, registry, geo, studies });
    const res = await app.inject({
      method: 'GET',
      url: '/health',
      headers: { origin: 'https://evil.example.com' },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    await app.close();
  });
});
