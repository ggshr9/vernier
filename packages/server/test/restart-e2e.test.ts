import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { loadConfig } from '../src/config.js';
import { createRuntime } from '../src/runtime.js';
import { solversAvailable } from '../src/sim/solver-locator.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

/** 起一世代 runtime:随机端口 listen,连一个 MCP client;close() 彻底关停(client/app/geo)。 */
async function bootGeneration(dataDir: string) {
  const config = loadConfig({ dataDir });
  const { app, geo } = createRuntime(config, () => {});
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
  return {
    config, app, geo, client, baseUrl,
    close: async () => { await client.close(); await app.close(); await geo.close(); },
  };
}

const text = (r: any) => JSON.parse(r.content[0].text);

describe('重启场景 e2e(P0 验收):同一 dataDir 两世代 runtime', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-restart-e2e-'));

  // 世代 1 产出、跨世代带入世代 2 的状态
  let modelId: string;
  let meshUrl: string;
  let gen1PublicBaseUrl: string;
  let facePair: { faceId: number; area: number }[];
  let studyId: string | undefined;

  describe('世代 1:MCP 导入 box + 跑一个 study 到 done', () => {
    let gen1: Awaited<ReturnType<typeof bootGeneration>>;

    beforeAll(async () => {
      gen1 = await bootGeneration(dataDir);
      gen1PublicBaseUrl = gen1.config.publicBaseUrl;
    });
    afterAll(async () => {
      // 彻底关停世代 1:MCP client、fastify app、geometry worker 均关闭。
      await gen1.close();
    });

    it('导入 box,mesh 路由可用,取 600mm² 对面一对 faceId', async () => {
      const imp = text(await gen1.client.callTool({
        name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
      modelId = imp.modelId;
      meshUrl = imp.meshUrl;
      const glb = await fetch(meshUrl.replace(gen1PublicBaseUrl, gen1.baseUrl));
      expect(glb.status).toBe(200);

      const faces = text(await gen1.client.callTool({
        name: 'list_faces', arguments: { model_id: modelId } }));
      facePair = faces.filter((f: any) => Math.round(f.area) === 600);
      expect(facePair).toHaveLength(2);
    });

    describe.skipIf(!solversAvailable(loadConfig().dataDir))('study(需要 gmsh+ccx,本机已装,实跑)', () => {
      it('create_study → run_study → 轮询至 done', async () => {
        const faces = text(await gen1.client.callTool({
          name: 'list_faces', arguments: { model_id: modelId } }));
        const top = faces.find((f: any) => Math.round(f.area) === 200 && f.center[2] > 25);
        const bottom = faces.find((f: any) => Math.round(f.area) === 200 && f.center[2] < 5);
        expect(top).toBeDefined();
        expect(bottom).toBeDefined();

        const created = text(await gen1.client.callTool({
          name: 'create_study', arguments: {
            model_id: modelId, material: '6061-T6',
            fixed_face_ids: [bottom.faceId],
            loads: [{ face_ids: [top.faceId], force: [0, 0, -1000] }],
          } }));
        studyId = created.id;

        const ran = text(await gen1.client.callTool({
          name: 'run_study', arguments: { study_id: studyId } }));
        expect(ran.id).toBe(studyId);

        let cur: any;
        for (let i = 0; i < 600; i++) {
          cur = text(await gen1.client.callTool({
            name: 'get_study_results', arguments: { study_id: studyId } }));
          if (cur.status === 'done' || cur.status === 'failed') break;
          await new Promise((r) => setTimeout(r, 1000));
        }
        expect(cur.status).toBe('done');
      }, 600_000);
    });
  });

  describe('世代 2:同 dataDir 起新 runtime,断言重启后可用性', () => {
    let gen2: Awaited<ReturnType<typeof bootGeneration>>;

    beforeAll(async () => { gen2 = await bootGeneration(dataDir); });
    afterAll(async () => { await gen2.close(); });

    it('GET /models/{id}/mesh.glb → 200(registry 恢复)', async () => {
      const res = await fetch(meshUrl.replace(gen1PublicBaseUrl, gen2.baseUrl));
      expect(res.status).toBe(200);
    });

    describe.skipIf(!solversAvailable(loadConfig().dataDir))('study(需要 gmsh+ccx,本机已装,实跑)', () => {
      it('GET /jobs/{id}/result.json → 200(studies 恢复)', async () => {
        const res = await fetch(`${gen2.baseUrl}/jobs/${studyId}/result.json`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(Array.isArray(body.nodes)).toBe(true);
      });
    });

    it('MCP measure(世代 1 拿到的 faceId)→ 值正确(懒恢复)', async () => {
      const d = text(await gen2.client.callTool({
        name: 'measure',
        arguments: {
          model_id: modelId, kind: 'distance',
          face_id_a: facePair[0].faceId, face_id_b: facePair[1].faceId,
        } }));
      expect(d.value).toBeCloseTo(10, 3);
    });

    it('mass_properties → 正确', async () => {
      const mass = text(await gen2.client.callTool({
        name: 'mass_properties', arguments: { model_id: modelId, density: 2.7 } }));
      expect(mass.mass).toBeCloseTo(16.2, 2);
    });
  });
});
