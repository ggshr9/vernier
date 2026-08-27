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
import { analyzeFeatures } from '../src/draft/semantics.js';
import { generateGoldDxf } from '../src/draft/synthetic.js';
import { parseDxf } from '../src/draft/dxf-read.js';
import { injectEntities } from '../src/draft/dxf-inject.js';
import { diameterDimOnSection } from '../src/draft/dxf-dim.js';
import { locateSidecar } from '../src/draft/sidecar.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

const hasEzdxf = (() => {
  try {
    locateSidecar();
    return true;
  } catch {
    return false;
  }
})();

describe('MCP e2e', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-')) });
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

  it('列出全部 24 个工具', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'advise_tolerances', 'annotate_drawing', 'apply_tolerances', 'audit_drawing_consistency',
      'check_interference', 'create_study',
      'eval_drawing_annotation', 'export_audit_report', 'extract_tolerance_habits',
      'generate_drawing', 'get_face_stress', 'get_study_results', 'highlight_faces',
      'import_model', 'list_drawing_features', 'list_faces', 'list_materials', 'list_parts',
      'list_samples', 'mass_properties', 'measure', 'run_study', 'show_in_panel', 'show_overlay',
    ]);
  });

  it('list_samples: 返回样例绝对路径且文件真实存在,可直接喂 import_model', async () => {
    const r = text(await client.callTool({ name: 'list_samples', arguments: {} }));
    expect(r.samples.length).toBeGreaterThanOrEqual(2);
    const files = r.samples.map((s: { file: string }) => s.file);
    expect(files).toContain('stepped-shaft.step');
    expect(files).toContain('flange-two-hole-groups.step');
    for (const s of r.samples) expect(fs.existsSync(s.path)).toBe(true);
    // 端到端:样例路径直接喂 import_model
    const imp = text(await client.callTool({
      name: 'import_model',
      arguments: { path: r.samples.find((s: { file: string }) => s.file === 'stepped-shaft.step').path },
    }));
    expect(imp.modelId).toBeTruthy();
  });

  it('list_drawing_features: flanged-shaft 特征清单(faceId 保留,threadSpec 命中)', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    const report = text(await client.callTool({
      name: 'list_drawing_features', arguments: { model_id: imp.modelId } }));
    expect(report.revolution).not.toBeNull();
    expect(report.counts.holeGroups).toBe(1);
    expect(report.holeGroups[0].threadSpec).toBe('M10');
    expect(report.holeGroups[0].faceIds.length).toBeGreaterThan(0);
    expect(report.counts.steps).toBe(report.steps.length);
  });

  it('eval_drawing_annotation: 金标 DXF(含注入标注)自比 → coverage 1 / valueAccuracy 1', async () => {
    // 金标零件(Task 7)造参考图:import 后取 registry 面数据 → 特征 → 金标 DXF,
    // 注入 1 条已知直径标注使自比非空洞(reference 为空时 coverage 恒 1 无说服力)
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    const features = analyzeFeatures(registry.get(imp.modelId)!.faces);
    const doc = parseDxf(generateGoldDxf(features, { scale: 0.5 }));
    const maxR = Math.max(...features.steps.map((s) => s.rStart));
    const dimText = diameterDimOnSection({
      xLeft: -maxR * 0.5, xRight: maxR * 0.5, y: 0, dimLineY: -(maxR * 0.5 + 10),
      style: 'GB-35', text: `%%c${maxR * 2}`,
    });
    const { buf } = injectEntities(doc, [dimText], {
      layer: '标注', ensureLayer: true, ensureDimStyle: 'GB-35',
    });
    const goldPath = path.join(config.dataDir, 'gold-annotated.dxf');
    fs.writeFileSync(goldPath, buf);

    const r = text(await client.callTool({
      name: 'eval_drawing_annotation',
      arguments: { candidate_dxf: goldPath, reference_dxf: goldPath } }));
    expect(r.coverage).toBe(1);
    expect(r.valueAccuracy).toBe(1);
    expect(r.matched).toBeGreaterThanOrEqual(1);
    expect(r.missed).toHaveLength(0);
    expect(r.wrongValue).toHaveLength(0);
  });

  it.skipIf(!hasEzdxf)('annotate_drawing: flanged-shaft 全流程冒烟(import→annotate_drawing,需 python3+ezdxf 本机已装)', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    const features = analyzeFeatures(registry.get(imp.modelId)!.faces);
    const dxfPath = path.join(config.dataDir, 'flanged-shaft-unannotated.dxf');
    fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale: 0.5 }));
    const outPath = path.join(config.dataDir, 'flanged-shaft-annotated.dxf');

    const report = text(await client.callTool({
      name: 'annotate_drawing',
      arguments: { model_id: imp.modelId, dxf_path: dxfPath, out_path: outPath } }));

    expect(report.auditErrors).toBe(0);
    expect(report.written).toBeGreaterThan(0);
    expect(fs.existsSync(outPath)).toBe(true);
    const axialView = report.views.find((v: any) => v.kind === 'axial');
    expect(axialView).toBeDefined();
    expect(axialView.status).toBe('anchored');
  }, 30_000);

  it('eval_drawing_annotation: 不存在的路径 → isError + E_FILE_NOT_FOUND', async () => {
    const r: any = await client.callTool({
      name: 'eval_drawing_annotation',
      arguments: {
        candidate_dxf: path.join(config.dataDir, 'no-such-candidate.dxf'),
        reference_dxf: path.join(config.dataDir, 'no-such-reference.dxf'),
      } });
    expect(r.isError).toBe(true);
    const err = JSON.parse(r.content[0].text);
    expect(err.code).toBe('E_FILE_NOT_FOUND');
    expect(err.suggestion).toBeTruthy();
  });

  it('import_model → mass_properties → measure 闭环', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    expect(imp.parts).toHaveLength(1);
    expect(imp.meshUrl).toContain(`/models/${imp.modelId}/mesh.glb`);
    // mesh 路由可用
    const glb = await fetch(imp.meshUrl.replace(config.publicBaseUrl, baseUrl));
    expect(glb.status).toBe(200);

    const mass = text(await client.callTool({
      name: 'mass_properties', arguments: { model_id: imp.modelId, density: 2.7 } }));
    expect(mass.mass).toBeCloseTo(16.2, 2);

    const faces = text(await client.callTool({
      name: 'list_faces', arguments: { model_id: imp.modelId } }));
    const pair = faces.filter((f: any) => Math.round(f.area) === 600);
    const d = text(await client.callTool({
      name: 'measure',
      arguments: { model_id: imp.modelId, kind: 'distance',
        face_id_a: pair[0].faceId, face_id_b: pair[1].faceId } }));
    expect(d.value).toBeCloseTo(10, 3);
  });

  it('干涉检查(装配)', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('overlap-assembly.step') } }));
    const pairs = text(await client.callTool({
      name: 'check_interference', arguments: { model_id: imp.modelId } }));
    expect(pairs).toHaveLength(1);
  });

  it('损坏文件 → isError + 结构化错误 JSON', async () => {
    const r: any = await client.callTool({
      name: 'import_model', arguments: { path: fx('corrupt.step') } });
    expect(r.isError).toBe(true);
    const err = JSON.parse(r.content[0].text);
    expect(err.code).toBe('E_PARSE_FAILED');
    expect(err.suggestion).toBeTruthy();
  });

  it('list_materials 与 mass_properties 按材料名', async () => {
    const mats = text(await client.callTool({ name: 'list_materials', arguments: {} }));
    expect(mats.length).toBeGreaterThanOrEqual(20);
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    const mass = text(await client.callTool({
      name: 'mass_properties', arguments: { model_id: imp.modelId, material: '6061-T6' } }));
    expect(mass.mass).toBeCloseTo(16.2, 2);
    expect(mass.material).toBe('6061-T6');
  });

  it('hole_diameter 缺 face_id → isError + 提示需要 face_id', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    const r: any = await client.callTool({
      name: 'measure',
      arguments: { model_id: imp.modelId, kind: 'hole_diameter' } });
    expect(r.isError).toBe(true);
    const err = JSON.parse(r.content[0].text);
    expect(err.message).toContain('需要 face_id');
  });

  it('create_study 校验:未知材料 → E_INVALID_STUDY', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    const r: any = await client.callTool({ name: 'create_study', arguments: {
      model_id: imp.modelId, material: 'unobtainium',
      fixed_face_ids: [0], loads: [{ face_ids: [1], force: [0, 0, -1] }] } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_INVALID_STUDY');
  });

  it('get_study_results 未知作业 → E_STUDY_NOT_FOUND;jobs 路由 404', async () => {
    const r: any = await client.callTool({ name: 'get_study_results', arguments: { study_id: 'nope' } });
    expect(JSON.parse(r.content[0].text).code).toBe('E_STUDY_NOT_FOUND');
    const nf = await fetch(`${baseUrl}/jobs/nope/result.json`);
    expect(nf.status).toBe(404);
  });

  it('jobs 路由:路径穿越 id → 404,诱饵文件不被读到', async () => {
    // 在 jobs 目录外放一个诱饵 result.json,若穿越成功会被 200 读到
    const outside = path.join(config.dataDir, 'secret');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'result.json'), '{"leaked":true}');
    const r = await fetch(`${baseUrl}/jobs/%2e%2e%2fsecret/result.json`);
    expect(r.status).toBe(404);
    expect((await r.json()).code).toBe('E_STUDY_NOT_FOUND');
  });

  it('jobs 路由:已 create 未 run 的作业 → 404(无结果)', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    const faces = text(await client.callTool({
      name: 'list_faces', arguments: { model_id: imp.modelId } }));
    const created = text(await client.callTool({ name: 'create_study', arguments: {
      model_id: imp.modelId, material: '6061-T6',
      fixed_face_ids: [faces[0].faceId],
      loads: [{ face_ids: [faces[1].faceId], force: [0, 0, -1] }] } }));
    const r = await fetch(`${baseUrl}/jobs/${created.id}/result.json`);
    expect(r.status).toBe(404);
    const err = await r.json();
    expect(err.code).toBe('E_STUDY_NOT_FOUND');
    expect(err.message).toContain('无结果');
  });
});

// show_in_panel:把模型 PUT 到外部 viewer 的 3D 面板。用一个 mock http
// 服务器扮演 viewer,验证 PUT 的 body(meshUrl 指向本 caliper 的 mesh 路由)与错误路径。
describe('show_in_panel', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  let viewer: import('node:http').Server;
  let received: any = null;
  let receivedSelection: any = null;
  let shownModelId: string | null = null;
  let config: ReturnType<typeof loadConfig>;
  let app: ReturnType<typeof buildApp>;
  let client: Client;

  beforeAll(async () => {
    const http = await import('node:http');
    // mock viewer:PUT /api/viewer3d/model → 记录 body 并回 200 {ok:true}
    viewer = http.createServer((req, res) => {
      if (req.method === 'PUT' && req.url === '/api/viewer3d/model') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          received = JSON.parse(raw);
          shownModelId = received.modelId ?? null;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      } else if (req.method === 'POST' && req.url === '/api/viewer3d/selection') {
        // 照宿主 viewer 路由的契约:{faceIds:number[]} → {ok:true}
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          receivedSelection = JSON.parse(raw);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      } else if (req.method === 'GET' && req.url === '/api/viewer3d') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: shownModelId ? { modelId: shownModelId } : null }));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => viewer.listen(0, '127.0.0.1', r));
    const vport = (viewer.address() as { port: number }).port;
    config = loadConfig({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-panel-')),
      viewerUrl: `http://127.0.0.1:${vport}`,
    });
    const studies = new StudyManager({ geo, registry, config });
    app = buildApp({ config, registry, geo, studies });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as { port: number }).port;
    client = new Client({ name: 'test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
  });
  afterAll(async () => {
    await client.close();
    await app.close();
    await geo.close();
    await new Promise<void>((r) => viewer.close(() => r()));
  });

  const text = (r: any) => JSON.parse(r.content[0].text);

  it('导入后 show_in_panel 把模型 PUT 给 viewer,meshUrl 指向本 caliper 的 mesh 路由', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    const out = text(await client.callTool({
      name: 'show_in_panel', arguments: { model_id: imp.modelId, title: '测试标题' } }));
    expect(out.ok).toBe(true);
    expect(out.meshUrl).toBe(`${config.publicBaseUrl}/models/${imp.modelId}/mesh.glb`);
    // mock viewer 收到的 body 正确
    expect(received).toMatchObject({
      meshUrl: `${config.publicBaseUrl}/models/${imp.modelId}/mesh.glb`,
      title: '测试标题',
      modelId: imp.modelId,
    });
  });

  it('模型不存在 → E_MODEL_NOT_FOUND', async () => {
    const r: any = await client.callTool({
      name: 'show_in_panel', arguments: { model_id: 'nope-does-not-exist' } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_MODEL_NOT_FOUND');
  });

  it('viewer 不可达 → E_VIEWER_UNREACHABLE', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    // 把 viewerUrl 指到一个没人监听的端口
    const saved = config.viewerUrl;
    config.viewerUrl = 'http://127.0.0.1:1';
    const r: any = await client.callTool({
      name: 'show_in_panel', arguments: { model_id: imp.modelId } });
    config.viewerUrl = saved;
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_VIEWER_UNREACHABLE');
  });

  it('highlight_faces: 孔组 faceIds → POST /api/viewer3d/selection,面板收到同一组 id', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    await client.callTool({ name: 'show_in_panel', arguments: { model_id: imp.modelId } });
    const report = text(await client.callTool({
      name: 'list_drawing_features', arguments: { model_id: imp.modelId } }));
    const faceIds = report.holeGroups[0].faceIds;
    expect(faceIds.length).toBeGreaterThan(0);

    const out = text(await client.callTool({
      name: 'highlight_faces', arguments: { model_id: imp.modelId, face_ids: faceIds } }));
    expect(out.ok).toBe(true);
    expect(out.highlighted).toBe(faceIds.length);
    expect(out.warning).toBeUndefined();
    expect(receivedSelection).toEqual({ faceIds });
  });

  it('highlight_faces: 空数组 = 清空高亮', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    await client.callTool({ name: 'show_in_panel', arguments: { model_id: imp.modelId } });
    const out = text(await client.callTool({
      name: 'highlight_faces', arguments: { model_id: imp.modelId, face_ids: [] } }));
    expect(out.ok).toBe(true);
    expect(receivedSelection).toEqual({ faceIds: [] });
  });

  it('highlight_faces: 面板显示的是别的模型 → 仍下发但带 warning', async () => {
    const a = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    const b = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    await client.callTool({ name: 'show_in_panel', arguments: { model_id: a.modelId } });
    const faces = text(await client.callTool({ name: 'list_faces', arguments: { model_id: b.modelId } }));
    const out = text(await client.callTool({
      name: 'highlight_faces', arguments: { model_id: b.modelId, face_ids: [faces[0].faceId] } }));
    expect(out.ok).toBe(true);
    expect(out.warning).toContain(a.modelId);
    expect(receivedSelection).toEqual({ faceIds: [faces[0].faceId] });
  });

  it('highlight_faces: 未知 faceId → E_FACE_NOT_FOUND,不下发半截高亮', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    await client.callTool({ name: 'show_in_panel', arguments: { model_id: imp.modelId } });
    receivedSelection = null;
    const r: any = await client.callTool({
      name: 'highlight_faces', arguments: { model_id: imp.modelId, face_ids: [0, 999999] } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_FACE_NOT_FOUND');
    expect(receivedSelection).toBeNull();
  });

  it('highlight_faces: viewer 不可达 → E_VIEWER_UNREACHABLE', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
    const saved = config.viewerUrl;
    config.viewerUrl = 'http://127.0.0.1:1';
    const r: any = await client.callTool({
      name: 'highlight_faces', arguments: { model_id: imp.modelId, face_ids: [0] } });
    config.viewerUrl = saved;
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_VIEWER_UNREACHABLE');
  });
});
