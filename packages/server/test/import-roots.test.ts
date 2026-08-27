import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ModelRegistry } from '../src/registry.js';
import { GeometryClient } from '../src/geometry/client.js';
import { StudyManager } from '../src/sim/study-manager.js';

// 仓库根 samples/ 的绝对路径(与 tools.ts 的 SAMPLES_DIR 同源:本文件在 test/,上溯一级到 server 包根再进 ../../samples)
const REPO_SAMPLES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../samples');
const FIXTURE = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe('import_model × CALIPER_IMPORT_ROOTS 白名单', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  // 白名单只放行一个空临时目录——samples/ 与 fixtures/ 都【不在】其中
  const config = loadConfig({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-ir-')),
    importRoots: [fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-root-'))],
  });
  const studies = new StudyManager({ geo, registry, config });
  const app = buildApp({ config, registry, geo, studies });
  let client: Client;

  beforeAll(async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${addr.port}/mcp`)));
  });
  afterAll(async () => { await client.close(); await app.close(); await geo.close(); });

  const call = async (name: string, args: unknown) => {
    const r = await client.callTool({ name, arguments: args as Record<string, unknown> });
    return { isError: !!(r as { isError?: boolean }).isError,
      data: JSON.parse((r as { content: { text: string }[] }).content[0].text) };
  };

  it('样例目录是隐式允许根:开了白名单也能导入 samples/ 下的模型', async () => {
    const sample = path.join(REPO_SAMPLES, 'stepped-shaft.step');
    expect(fs.existsSync(sample)).toBe(true);
    const r = await call('import_model', { path: sample });
    expect(r.isError).toBe(false);
    expect(r.data.modelId).toBeTruthy();
  });

  it('白名单与样例目录之外的路径 → E_IMPORT_FORBIDDEN', async () => {
    const r = await call('import_model', { path: FIXTURE('box-10x20x30.step') });
    expect(r.isError).toBe(true);
    expect(r.data.code).toBe('E_IMPORT_FORBIDDEN');
  });
});
