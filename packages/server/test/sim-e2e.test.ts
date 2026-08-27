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
import { solversAvailable } from '../src/sim/solver-locator.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

describe.skipIf(!solversAvailable(loadConfig().dataDir))('sim e2e(经 MCP,需要 gmsh+ccx)', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-sim-e2e-')) });
  const studies = new StudyManager({ geo, registry, config });
  const app = buildApp({ config, registry, geo, studies });
  let client: Client;
  let baseUrl: string;

  beforeAll(async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
  });
  afterAll(async () => { await client.close(); await app.close(); await geo.close(); });

  const text = (r: any) => JSON.parse(r.content[0].text);

  it('import → list_faces → create_study → run_study → 轮询至 done,结果与 resultUrl 可拉', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    const faces = text(await client.callTool({
      name: 'list_faces', arguments: { model_id: imp.modelId } }));
    const top = faces.find((f: any) => Math.round(f.area) === 200 && f.center[2] > 25); // z=30 顶面
    const bottom = faces.find((f: any) => Math.round(f.area) === 200 && f.center[2] < 5); // z=0 底面
    expect(top).toBeDefined();
    expect(bottom).toBeDefined();

    const created = text(await client.callTool({
      name: 'create_study', arguments: {
        model_id: imp.modelId, material: '6061-T6',
        fixed_face_ids: [bottom.faceId],
        loads: [{ face_ids: [top.faceId], force: [0, 0, -1000] }],
      } }));
    expect(created.status).toBe('queued');

    const ran = text(await client.callTool({
      name: 'run_study', arguments: { study_id: created.id } }));
    expect(ran.id).toBe(created.id);

    let cur: any;
    for (let i = 0; i < 600; i++) {
      cur = text(await client.callTool({
        name: 'get_study_results', arguments: { study_id: created.id } }));
      if (cur.status === 'done' || cur.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(cur.status).toBe('done');
    expect(cur.result.maxVonMises).toBeGreaterThan(0);
    expect(cur.result.safetyFactor).toBeGreaterThan(1);

    const resultUrl = cur.result.resultUrl.replace(config.publicBaseUrl, baseUrl);
    const res = await fetch(resultUrl);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.nodes)).toBe(true);

    expect(cur.result!.overlayUrl).toContain(`/jobs/`);
    const ov = await fetch(cur.result!.overlayUrl.replace(config.publicBaseUrl, baseUrl));
    expect(ov.status).toBe(200);
    const overlay = await ov.json();
    expect(overlay.fields.vonMises.values.length).toBe(overlay.vertexCount);
    expect(overlay.fields.vonMises.max).toBeCloseTo(cur.result!.maxVonMises, 3);
    // GLB 顶点数交叉校验
    const glbRes = await fetch(imp.meshUrl.replace(config.publicBaseUrl, baseUrl));
    const glbBuf = Buffer.from(await glbRes.arrayBuffer());
    const { decodeGlb } = await import('../src/geometry/glb.js');
    const totalVerts = decodeGlb(glbBuf).reduce((s, p) => s + p.positions.length / 3, 0);
    expect(overlay.vertexCount).toBe(totalVerts);
  }, 600_000);
});
