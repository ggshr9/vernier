// MCP smoke:audit_drawing_consistency + show_overlay(两工具均在 mcp/tools.ts,
// 照 mcp-e2e.test.ts 的 client/server/helper 手法搬运)。
//
// audit 用合成金标图(generateGoldDxf + annotateDrawing,与 consistency-perturb.test.ts
// 同一条"方案A自洽产图"链路)自比,验证工具确实把 features/answers 接到了
// auditConsistency 上并五桶自洽。
//
// show_overlay 的 study 记录:没有真的跑 gmsh/ccx(本机虽然装了,但 show_overlay
// 的实现只转发 study.result.overlayUrl 这一个字符串给 viewer,完全不读 overlay
// 文件内容/不校验 study 是如何产生的——走一遍真实求解链路对这条工具逻辑不增加
// 任何验证力度,只多花~1分钟)。改用 session-restore.test.ts 里 StudyManager
// 启动重建用的同一条路径:直接写 jobs/{id}/status.json 再调 restoreFromDisk(),
// 这与 server 重启后恢复已完成作业走的是同一段生产代码,足够"真实"。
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
import { StudyManager, type StudyRecord } from '../src/sim/study-manager.js';
import { analyzeFeatures } from '../src/draft/semantics.js';
import { generateGoldDxf } from '../src/draft/synthetic.js';
import { annotateDrawing } from '../src/draft/annotate.js';
import { locateSidecar } from '../src/draft/sidecar.js';
import { parseDxf } from '../src/draft/dxf-read.js';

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

describe('mcp: audit_drawing_consistency', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-audit-mcp-')) });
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

  it('两工具已注册', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toContain('audit_drawing_consistency');
    expect(names).toContain('show_overlay');
  });

  it.skipIf(!hasEzdxf)(
    'audit 在合成金标图(flanged-shaft)上返回五桶 summary,自洽零漂移零无着落',
    async () => {
      const imp = text(await client.callTool({
        name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
      const features = analyzeFeatures(registry.get(imp.modelId)!.faces);
      const goldPath = path.join(config.dataDir, 'audit-gold.dxf');
      fs.writeFileSync(goldPath, generateGoldDxf(features, { scale: 1 })); // scale=1:标注值即真值
      const annotatedPath = path.join(config.dataDir, 'audit-annotated.dxf');
      await annotateDrawing(features, goldPath, annotatedPath);

      const report = text(await client.callTool({
        name: 'audit_drawing_consistency',
        arguments: { model_id: imp.modelId, dxf_path: annotatedPath } }));

      expect(report.summary.dims).toBeGreaterThan(0);
      // 五桶自洽:matched+drifted+orphans 必落在 verifiable 内,verifiable+unverifiable=dims
      expect(report.summary.matched + report.summary.drifted + report.summary.orphans)
        .toBe(report.summary.verifiable);
      expect(report.summary.verifiable + report.summary.unverifiable).toBe(report.summary.dims);
      // 自洽产图(annotateDrawing 直接读 3D 真值出标注)应零漂移零无着落
      expect(report.summary.drifted).toBe(0);
      expect(report.summary.orphans).toBe(0);
      expect(report.summary.matched).toBeGreaterThan(0);
    },
    30_000,
  );

  it.skipIf(!hasEzdxf)(
    'audit 带 colorize_out_path/svg_out_path → 落盘上色 DXF 与 SVG,返回体带路径',
    async () => {
      const imp = text(await client.callTool({
        name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
      const features = analyzeFeatures(registry.get(imp.modelId)!.faces);
      const goldPath = path.join(config.dataDir, 'audit-gold-viz.dxf');
      fs.writeFileSync(goldPath, generateGoldDxf(features, { scale: 1 }));
      const annotatedPath = path.join(config.dataDir, 'audit-annotated-viz.dxf');
      await annotateDrawing(features, goldPath, annotatedPath);

      const colorizedPath = path.join(config.dataDir, 'audit-colorized.dxf');
      const svgPath = path.join(config.dataDir, 'audit-report.svg');
      const report = text(await client.callTool({
        name: 'audit_drawing_consistency',
        arguments: {
          model_id: imp.modelId, dxf_path: annotatedPath,
          colorize_out_path: colorizedPath, svg_out_path: svgPath,
        } }));

      expect(report.colorizedPath).toBe(colorizedPath);
      expect(report.svgPath).toBe(svgPath);
      expect(report.colorizeErrors).toBeUndefined();

      expect(fs.existsSync(colorizedPath)).toBe(true);
      expect(fs.statSync(colorizedPath).size).toBeGreaterThan(0);
      expect(fs.existsSync(svgPath)).toBe(true);
      expect(fs.statSync(svgPath).size).toBeGreaterThan(0);
    },
    30_000,
  );

  it.skipIf(!hasEzdxf)(
    'export_audit_report: 一次调用产出 docx/png/svg/上色 DXF,summary 与 audit 工具一致',
    async () => {
      const imp = text(await client.callTool({
        name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
      const features = analyzeFeatures(registry.get(imp.modelId)!.faces);
      const goldPath = path.join(config.dataDir, 'report-gold.dxf');
      fs.writeFileSync(goldPath, generateGoldDxf(features, { scale: 1 }));
      const annotatedPath = path.join(config.dataDir, 'report-annotated.dxf');
      await annotateDrawing(features, goldPath, annotatedPath);

      const outDir = path.join(config.dataDir, 'report-out');
      fs.mkdirSync(outDir, { recursive: true });
      const out = text(await client.callTool({
        name: 'export_audit_report',
        arguments: { model_id: imp.modelId, dxf_path: annotatedPath, out_dir: outDir, basename: 'JK-TEST', dpi: 72 },
      }));

      // 报告自带审计,数字应与 audit 工具在同一图上的结论一致
      const audited = text(await client.callTool({
        name: 'audit_drawing_consistency',
        arguments: { model_id: imp.modelId, dxf_path: annotatedPath } }));
      expect(out.summary).toEqual(audited.summary);

      expect(out.files.svg).toBe(path.join(outDir, 'JK-TEST_审计报告.svg'));
      expect(out.files.colorizedDxf).toBe(path.join(outDir, 'JK-TEST_审计上色.dxf'));
      for (const f of [out.files.svg, out.files.colorizedDxf]) {
        expect(fs.existsSync(f)).toBe(true);
        expect(fs.statSync(f).size).toBeGreaterThan(0);
      }
      // png/docx 是可选依赖(matplotlib / python-docx):装了就必须真落盘,没装必须给 warning
      // ——诚实纪律:不允许"路径给了但文件不在"。
      for (const [key, hint] of [['png', 'matplotlib'], ['docx', 'python-docx']] as const) {
        const p = out.files[key];
        if (p === null) {
          expect(out.warnings.join(' ')).toContain(hint);
        } else {
          expect(fs.existsSync(p)).toBe(true);
          expect(fs.statSync(p).size).toBeGreaterThan(0);
        }
      }
    },
    120_000,
  );

  it.skipIf(!hasEzdxf)(
    'export_audit_report: inline_preview → 返回体第二段是 image 内容块(对话内预览)',
    async () => {
      const imp = text(await client.callTool({
        name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
      const features = analyzeFeatures(registry.get(imp.modelId)!.faces);
      const goldPath = path.join(config.dataDir, 'report-gold-inline.dxf');
      fs.writeFileSync(goldPath, generateGoldDxf(features, { scale: 1 }));
      const annotatedPath = path.join(config.dataDir, 'report-annotated-inline.dxf');
      await annotateDrawing(features, goldPath, annotatedPath);
      const outDir = path.join(config.dataDir, 'report-out-inline');
      fs.mkdirSync(outDir, { recursive: true });

      const raw: any = await client.callTool({
        name: 'export_audit_report',
        arguments: {
          model_id: imp.modelId, dxf_path: annotatedPath, out_dir: outDir,
          basename: 'INLINE', dpi: 72, inline_preview: true,
        },
      });
      const parsed = JSON.parse(raw.content[0].text);
      if (parsed.files.png === null) return;   // 无 matplotlib 环境:上一个用例已断言 warning
      expect(raw.content).toHaveLength(2);
      expect(raw.content[1].type).toBe('image');
      expect(raw.content[1].mimeType).toBe('image/png');
      // base64 解出来必须与落盘 PNG 完全一致(不是占位图)
      expect(Buffer.from(raw.content[1].data, 'base64').equals(fs.readFileSync(parsed.files.png))).toBe(true);
      // 图片不进 JSON 文本段
      expect(raw.content[0].text).not.toContain('__inlineImage');
    },
    120_000,
  );

  it.skipIf(!hasEzdxf)(
    'generate_drawing: 不要底图,从 3D 直接出整张图(几何中间产物 + 标注图都落盘)',
    async () => {
      const imp = text(await client.callTool({
        name: 'import_model', arguments: { path: fx('flanged-shaft.step') } }));
      const outPath = path.join(config.dataDir, 'generated', 'flanged-shaft.dxf');
      const out = text(await client.callTool({
        name: 'generate_drawing', arguments: { model_id: imp.modelId, out_path: outPath } }));

      expect(out.outPath).toBe(outPath);
      expect(out.geomDxfPath).toBe(path.join(config.dataDir, 'generated', 'flanged-shaft.geom.dxf'));
      expect(out.auditErrors).toBe(0);
      expect(out.written).toBeGreaterThan(0);
      for (const f of [out.outPath, out.geomDxfPath]) {
        expect(fs.existsSync(f)).toBe(true);
        expect(fs.statSync(f).size).toBeGreaterThan(0);
      }
      // 产物能被自家 DXF 读回,且标注确实落在 CALIPER_DIMS 图层
      const doc = parseDxf(fs.readFileSync(out.outPath));
      const dims = doc.entities.filter((e) => e.type === 'DIMENSION');
      expect(dims.length).toBeGreaterThan(0);
      expect(dims.every((d) => d.layer === 'CALIPER_DIMS')).toBe(true);
    },
    600_000,
  );

  it('generate_drawing: 非回转体(方块)→ E_UNSUPPORTED_GEOMETRY,不白跑 HLR', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('box-10x20x30.step') } }));
    const r: any = await client.callTool({
      name: 'generate_drawing',
      arguments: { model_id: imp.modelId, out_path: path.join(config.dataDir, 'box.dxf') } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_UNSUPPORTED_GEOMETRY');
    expect(fs.existsSync(path.join(config.dataDir, 'box.dxf'))).toBe(false);
  }, 60_000);

  it('export_audit_report: 输出目录不存在 → E_FILE_NOT_FOUND', async () => {
    const r: any = await client.callTool({
      name: 'export_audit_report',
      arguments: { model_id: 'x', dxf_path: fx('flanged-shaft.step'), out_dir: '/nope/definitely/missing' } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_FILE_NOT_FOUND');
  });

  it('audit_drawing_consistency: 模型不存在 → E_MODEL_NOT_FOUND', async () => {
    const r: any = await client.callTool({
      name: 'audit_drawing_consistency',
      arguments: { model_id: 'nope-does-not-exist', dxf_path: fx('flanged-shaft.step') } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_MODEL_NOT_FOUND');
  });
});

// show_overlay:把已完成 study 的 overlayUrl PUT 给外部 viewer。用一个
// mock http 服务器扮演 viewer,已完成 study 记录用 StudyManager 的磁盘重建路径
// (restoreFromDisk)注入——见文件头注释,这与真实场景(server 重启后恢复作业)
// 走同一段生产代码,比另跑一次真实 gmsh/ccx cantilever study 更省事且同样真实。
describe('mcp: show_overlay', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  let viewer: import('node:http').Server;
  let received: any = null;
  let receivedUrl = '';
  let config: ReturnType<typeof loadConfig>;
  let app: ReturnType<typeof buildApp>;
  let studies: StudyManager;
  let client: Client;

  beforeAll(async () => {
    const http = await import('node:http');
    // mock viewer:PUT /api/viewer3d/overlay → 记录 body 并回 200 {ok:true}
    viewer = http.createServer((req, res) => {
      receivedUrl = req.url ?? '';
      if (req.method === 'PUT' && req.url === '/api/viewer3d/overlay') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          received = JSON.parse(raw);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise<void>((r) => viewer.listen(0, '127.0.0.1', r));
    const vport = (viewer.address() as { port: number }).port;
    config = loadConfig({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-overlay-mcp-')),
      viewerUrl: `http://127.0.0.1:${vport}`,
    });
    studies = new StudyManager({ geo, registry, config });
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

  // 照 test/session-restore.test.ts 的 fakeStudyRecord 手法:直接写 status.json
  // 再 restoreFromDisk(),把一条"已完成"的作业注入 StudyManager 内存 Map。
  function seedDoneStudy(overlayUrl: string): string {
    const id = `seed-${Math.random().toString(36).slice(2)}`;
    const jobDir = path.join(config.dataDir, 'jobs', id);
    fs.mkdirSync(jobDir, { recursive: true });
    const rec: StudyRecord = {
      id,
      def: {
        model_id: 'm1', material: 'Q235',
        fixed_face_ids: [0], loads: [{ face_ids: [1], force: [0, 0, -10] }],
      },
      status: 'done',
      createdAt: new Date().toISOString(),
      result: {
        maxVonMises: 12.3, maxDisplacement: 0.05, safetyFactor: 16.3,
        material: 'Q235', yield: 200, nodeCount: 100, elementCount: 50,
        assumptions: [], resultUrl: `${config.publicBaseUrl}/jobs/${id}/result.json`,
        overlayUrl,
      },
    };
    fs.writeFileSync(path.join(jobDir, 'status.json'), JSON.stringify(rec, null, 2));
    studies.restoreFromDisk();
    return id;
  }

  it('show_overlay: 本地 http 替身收到 PUT /api/viewer3d/overlay 且 body.overlayUrl 正确', async () => {
    const overlayUrl = `${config.publicBaseUrl}/jobs/seed-1/overlay.json`;
    const studyId = seedDoneStudy(overlayUrl);
    const out = text(await client.callTool({
      name: 'show_overlay', arguments: { study_id: studyId } }));
    expect(out.ok).toBe(true);
    expect(out.overlayUrl).toBe(overlayUrl);
    expect(out.viewerUrl).toBe(config.viewerUrl);
    expect(receivedUrl).toBe('/api/viewer3d/overlay');
    expect(received).toEqual({ overlayUrl });
  });

  it('show_overlay: study 不存在 → E_STUDY_NOT_FOUND', async () => {
    // deps.studies.get() 对完全不存在的 id 自己就抛 E_STUDY_NOT_FOUND(建议"请先
    // create_study",不是 show_overlay 自己那句"请先 run_study"——那句是给"存在但
    // 未完成"的 study 用的,见下一个用例)。
    const r: any = await client.callTool({
      name: 'show_overlay', arguments: { study_id: 'nope-does-not-exist' } });
    expect(r.isError).toBe(true);
    const err = JSON.parse(r.content[0].text);
    expect(err.code).toBe('E_STUDY_NOT_FOUND');
    expect(err.suggestion).toBeTruthy();
  });

  it('show_overlay: study 存在但未完成(status=failed,无 result)→ E_STUDY_NOT_FOUND 附"请先 run_study"', async () => {
    // 直接写 status=failed(而非 queued/meshing/solving——restoreFromDisk 会把那几个
    // 中间态一律改判 failed,写 queued 反而绕远路,不如直接落地 restoreFromDisk 真正
    // 原样透传的终态 failed 更贴近其实际语义)。
    const id = 'seed-failed';
    const jobDir = path.join(config.dataDir, 'jobs', id);
    fs.mkdirSync(jobDir, { recursive: true });
    const rec: StudyRecord = {
      id,
      def: { model_id: 'm1', material: 'Q235', fixed_face_ids: [0], loads: [{ face_ids: [1], force: [0, 0, -10] }] },
      status: 'failed',
      error: { code: 'E_SOLVE_FAILED', message: '求解失败', suggestion: '请重试' },
      createdAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(jobDir, 'status.json'), JSON.stringify(rec, null, 2));
    studies.restoreFromDisk();

    const r: any = await client.callTool({ name: 'show_overlay', arguments: { study_id: id } });
    expect(r.isError).toBe(true);
    const err = JSON.parse(r.content[0].text);
    expect(err.code).toBe('E_STUDY_NOT_FOUND');
    expect(err.suggestion).toContain('已失败');
  });

  it('show_overlay: viewer 不可达 → E_VIEWER_UNREACHABLE', async () => {
    const overlayUrl = `${config.publicBaseUrl}/jobs/seed-2/overlay.json`;
    const studyId = seedDoneStudy(overlayUrl);
    const saved = config.viewerUrl;
    config.viewerUrl = 'http://127.0.0.1:1';
    const r: any = await client.callTool({
      name: 'show_overlay', arguments: { study_id: studyId } });
    config.viewerUrl = saved;
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_VIEWER_UNREACHABLE');
  });
});
