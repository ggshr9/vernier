import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ModelRegistry } from '../src/registry.js';
import { GeometryClient } from '../src/geometry/client.js';
import { StudyManager } from '../src/sim/study-manager.js';
import { UserStore } from '../src/auth/users.js';

const CB = 'http://127.0.0.1:33418/callback';
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
const FORM_CT = { 'content-type': 'application/x-www-form-urlencoded' };

describe('token 端点 + 机器人全流程', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-token-'));
  const config = loadConfig({ dataDir, jwtSecret: 'e2e-secret' });
  const registry = new ModelRegistry();
  const geo = new GeometryClient();
  const studies = new StudyManager({ geo, registry, config });
  const app = buildApp({ config, registry, geo, studies });
  let clientId: string;
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');

  beforeAll(async () => {
    new UserStore(dataDir).create('alice', 'pw123456');
    const reg = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [CB] } });
    clientId = reg.json().client_id;
  });
  afterAll(async () => { await app.close(); await geo.close(); });

  async function getCode(): Promise<string> {
    const res = await app.inject({ method: 'POST', url: '/oauth/authorize', headers: FORM_CT,
      payload: form({ username: 'alice', password: 'pw123456', client_id: clientId,
        redirect_uri: CB, code_challenge: challenge, state: 's' }) });
    return new URL(res.headers.location as string).searchParams.get('code')!;
  }

  it('code+verifier 换 token;verifier 错拒;code 复用拒', async () => {
    const code = await getCode();
    const bad = await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'authorization_code', code, redirect_uri: CB,
        client_id: clientId, code_verifier: 'wrong-verifier-wrong-verifier-wrong-1234567' }) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('invalid_grant');
    // verifier 错的那次已消费掉 code——再取新 code 走正路
    const code2 = await getCode();
    const ok = await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'authorization_code', code: code2, redirect_uri: CB,
        client_id: clientId, code_verifier: verifier }) });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    const body = ok.json();
    expect(body.token_type).toBe('Bearer');
    expect(body.expires_in).toBe(7 * 24 * 3600);
    expect(typeof body.access_token).toBe('string');
    expect(typeof body.refresh_token).toBe('string');
    const replay = await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'authorization_code', code: code2, redirect_uri: CB,
        client_id: clientId, code_verifier: verifier }) });
    expect(replay.json().error).toBe('invalid_grant');
  });

  it('refresh 轮换;旧 refresh 复用 ⇒ invalid_grant 且全族死', async () => {
    const code = await getCode();
    const t = (await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'authorization_code', code, redirect_uri: CB,
        client_id: clientId, code_verifier: verifier }) })).json();
    const r1 = await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'refresh_token', refresh_token: t.refresh_token }) });
    expect(r1.statusCode).toBe(200);
    const t2 = r1.json();
    expect(t2.refresh_token).not.toBe(t.refresh_token);
    const reuse = await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'refresh_token', refresh_token: t.refresh_token }) });
    expect(reuse.json().error).toBe('invalid_grant');
    const dead = await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'refresh_token', refresh_token: t2.refresh_token }) });
    expect(dead.json().error).toBe('invalid_grant');
  });

  it('未知 grant_type ⇒ unsupported_grant_type', async () => {
    const res = await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'password' }) });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('unsupported_grant_type');
  });

  it('端到端:换来的 access_token 能真连 MCP 并列出工具', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    const code = await getCode();
    const t = (await app.inject({ method: 'POST', url: '/oauth/token', headers: FORM_CT,
      payload: form({ grant_type: 'authorization_code', code, redirect_uri: CB,
        client_id: clientId, code_verifier: verifier }) })).json();
    const client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${addr.port}/mcp`),
      { requestInit: { headers: { authorization: `Bearer ${t.access_token}` } } }));
    const { tools } = await client.listTools();
    expect(tools.length).toBeGreaterThan(10);
    await client.close();
  });
});
