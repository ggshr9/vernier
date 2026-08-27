// 4 个公差动词的注册与最小行为 smoke(纯合成数据,零客户文件)。
// server/deps/调用 helper 照 test/mcp-e2e.test.ts 的搭建模式搬运(buildApp +
// StreamableHTTPClientTransport,而非直接摸 buildMcpServer——与本仓库既有
// e2e 用例保持同一套 helper,避免出现两套并行的 MCP 测试脚手架)。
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
import { locateSidecar, writeAnnotations, type AnnotationInstr } from '../src/draft/sidecar.js';
import { generateGoldDxf } from '../src/draft/synthetic.js';
import { parseDxf } from '../src/draft/dxf-read.js';
import type { FeatureReport } from '../src/draft/semantics.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);

// apply_tolerances 需要真实 ezdxf 生成(带匿名图形块引用等完整组码)的 DIMENSION
// handle 才能被 ezdxf 的 recover.readfile 正常载入(手造的裸组码 DIMENSION 缺
// 匿名块引用/owner 等结构性字段,recover 会静默丢弃,不计入 entitydb)——
// 因此照 test/draft/sidecar.test.ts 的手法,先用 writeAnnotations(真实 ezdxf
// 子进程)写一条标注拿到*真实*的 handle,再喂给 apply_tolerances。
const hasEzdxf = (() => {
  try {
    locateSidecar();
    return true;
  } catch {
    return false;
  }
})();

// mk 手法照 test/draft/dxf-fixtures.ts:组码行(3 字符右对齐)+ 值行交替拼接。
const mk = (pairs: [number, string][]) =>
  pairs.map(([c, v]) => `${String(c).padStart(3)}\n${v}`).join('\n') + '\n';

// 最小合法 DXF:parseDxf 的硬性要求只有 HEADER($ACADVER)+ ENTITIES 两段
// (dxf-read.ts parseDxf 末尾校验),TABLES/BLOCKS 均可省略。
// 一条线性 DIMENSION(dimType=flags&7=0),textOverride 用对称公差尾巴
// "50±0.1"(evaluator.ts SYM_RE/parseDimText 均能识别),nominal=50 落在
// GB/T 1800 尺寸段 (30,50] 内(gb.ts sizeSegment)。
const TOL_DXF = mk([
  [0, 'SECTION'], [2, 'HEADER'],
  [9, '$ACADVER'], [1, 'AC1015'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'ENTITIES'],
  [0, 'DIMENSION'], [5, 'D1'], [8, '0'], [3, 'GB-35'], [70, '0'],
  [10, '0'], [20, '-5'], [11, '5'], [21, '-5'], [42, '50'], [1, '50±0.1'],
  [0, 'ENDSEC'], [0, 'EOF'],
]);

// 产品口径对齐用例:dimType=0(线性 flags&7=0)但 textOverride 是 AutoCAD 堆叠
// 场码壳,%%c 藏在场码内部而非字符串开头(parseDimText 对这种结构文本返回
// null,nominal 落到 measurement=60;dimType 本身判 linear)——habits.ts 的
// resolveKind 认的是"raw 中任意位置出现 %%c",dimToAdvice 复用同一函数后应
// 与习惯提取同口径,把这条尺寸的 kind 修正为 diameter。
const STACK_DIAMETER_DXF = mk([
  [0, 'SECTION'], [2, 'HEADER'],
  [9, '$ACADVER'], [1, 'AC1015'],
  [0, 'ENDSEC'],
  [0, 'SECTION'], [2, 'ENTITIES'],
  [0, 'DIMENSION'], [5, 'D2'], [8, '0'], [3, 'GB-35'], [70, '0'],
  [10, '0'], [20, '-5'], [11, '5'], [21, '-5'], [42, '60'],
  [1, '{\\A1;%%c<>{\\H0.7x;\\C2;\\S+0.1^ -0.2;}}'],
  [0, 'ENDSEC'], [0, 'EOF'],
]);

describe('mcp: 公差动词注册与 smoke', () => {
  const geo = new GeometryClient();
  const registry = new ModelRegistry();
  const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-tol-')) });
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

  const text = (r: any) => JSON.parse(r.content[0].text);

  it('4 个工具已注册', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['extract_tolerance_habits', 'get_face_stress', 'advise_tolerances', 'apply_tolerances']) {
      expect(names).toContain(n);
    }
  });

  it('extract_tolerance_habits 在手造 DXF 上返回桶摘要', async () => {
    const dxfPath = path.join(config.dataDir, 'tol-habits.dxf');
    fs.writeFileSync(dxfPath, TOL_DXF);
    const r = text(await client.callTool({
      name: 'extract_tolerance_habits', arguments: { dxf_paths: [dxfPath] } }));
    expect(r.totalObservations).toBeGreaterThan(0);
    expect(r.buckets.length).toBeGreaterThan(0);
    expect(r.buckets[0].kind).toBe('linear');
    expect(r.buckets[0].segMin).toBe(30);
    expect(r.buckets[0].segMax).toBe(50);
    expect(r.profile.totalObservations).toBe(r.totalObservations);
    expect(r.files).toBe(1);
  });

  it('extract_tolerance_habits: 两张历史图合并学习 → totalObservations 为两文件之和,files=2', async () => {
    const dxfPathA = path.join(config.dataDir, 'tol-habits-a.dxf');
    const dxfPathB = path.join(config.dataDir, 'tol-habits-b.dxf');
    fs.writeFileSync(dxfPathA, TOL_DXF);
    fs.writeFileSync(dxfPathB, TOL_DXF);
    const rOne = text(await client.callTool({
      name: 'extract_tolerance_habits', arguments: { dxf_paths: [dxfPathA] } }));
    const rTwo = text(await client.callTool({
      name: 'extract_tolerance_habits', arguments: { dxf_paths: [dxfPathA, dxfPathB] } }));
    expect(rTwo.files).toBe(2);
    expect(rTwo.totalObservations).toBe(rOne.totalObservations * 2);
    expect(rTwo.suspects).toBe(rOne.suspects * 2);
  });

  it('get_face_stress: 未知 study_id → E_STUDY_NOT_FOUND', async () => {
    const r: any = await client.callTool({
      name: 'get_face_stress', arguments: { study_id: 'nope' } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_STUDY_NOT_FOUND');
  });

  it('advise_tolerances: 未知模型 → E_MODEL_NOT_FOUND', async () => {
    const dxfPath = path.join(config.dataDir, 'tol-drawing.dxf');
    fs.writeFileSync(dxfPath, TOL_DXF);
    const r: any = await client.callTool({
      name: 'advise_tolerances',
      arguments: { model_id: 'nope-does-not-exist', drawing_dxf_path: dxfPath } });
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0].text).code).toBe('E_MODEL_NOT_FOUND');
  });

  it('advise_tolerances: 有效模型+drawing + 失效 study_id → 不报错、warnings 含 study_id、cards 非空', async () => {
    // 导入一个真实的测试模型
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('gen-multistep-shaft.step') } }));
    const modelId = imp.modelId;

    const dxfPath = path.join(config.dataDir, 'tol-drawing-bogus.dxf');
    fs.writeFileSync(dxfPath, TOL_DXF);
    const r: any = await client.callTool({
      name: 'advise_tolerances',
      arguments: { model_id: modelId, drawing_dxf_path: dxfPath, study_id: 'bogus-study' } });
    // 成功的调用不会有 isError 字段
    expect(r.isError !== true).toBe(true);
    const result = text(r);
    expect(result.warnings).toBeDefined();
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.warnings.some((w: string) => w.includes('bogus-study'))).toBe(true);
    expect(result.cards).toBeDefined();
    expect(Array.isArray(result.cards)).toBe(true);
  });

  it('advise_tolerances: 场码壳内 %%c(dimType=linear)经 dimToAdvice→resolveKind 归 diameter,与习惯提取同口径', async () => {
    const imp = text(await client.callTool({
      name: 'import_model', arguments: { path: fx('gen-multistep-shaft.step') } }));
    const modelId = imp.modelId;

    const dxfPath = path.join(config.dataDir, 'tol-drawing-stack-diameter.dxf');
    fs.writeFileSync(dxfPath, STACK_DIAMETER_DXF);
    const r: any = await client.callTool({
      name: 'advise_tolerances',
      arguments: { model_id: modelId, drawing_dxf_path: dxfPath } });
    expect(r.isError !== true).toBe(true);
    const result = text(r);
    const card = result.cards.find((c: any) => c.dim.handle === 'D2');
    expect(card).toBeDefined();
    expect(card.dim.kind).toBe('diameter');
  });

  it('apply_tolerances: 未知 handle → errors 非空、updated=0(单条失配不废整批)', async () => {
    const dxfPath = path.join(config.dataDir, 'tol-apply-src.dxf');
    const outPath = path.join(config.dataDir, 'tol-apply-out.dxf');
    fs.writeFileSync(dxfPath, TOL_DXF);
    const r: any = await client.callTool({
      name: 'apply_tolerances',
      arguments: {
        dxf_path: dxfPath, out_path: outPath,
        decisions: [{ dim_handle: 'NO_SUCH_HANDLE', tol_text: '50±0.05' }],
      } });
    if (r.isError) {
      // 无 python3+ezdxf 的机器上 sidecar 缺失属预期跳过,而非断言失败
      expect(JSON.parse(r.content[0].text).code).toBe('E_SIDECAR_MISSING');
      return;
    }
    const out = text(r);
    expect(out.updated).toBe(0);
    expect(out.errors.length).toBeGreaterThan(0);
  });

  const ONE_STEP: FeatureReport = {
    revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
    steps: [{ kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 50, faceId: 0 }],
    bores: [], holeGroups: [], chamfers: [], fillets: [],
  };

  it.skipIf(!hasEzdxf)('apply_tolerances: 真实 ezdxf 生成的 DIMENSION handle 上成功写回', async () => {
    const srcPath = path.join(config.dataDir, 'apply-gold.dxf');
    fs.writeFileSync(srcPath, generateGoldDxf(ONE_STEP, { scale: 1 }));
    const annotatedPath = path.join(config.dataDir, 'apply-annotated.dxf');
    const instrs: AnnotationInstr[] = [
      { type: 'linear', p1: [0, 0], p2: [100, 0], base: [0, 30], text: '100' },
    ];
    await writeAnnotations(srcPath, annotatedPath, instrs, { layer: 'CALIPER_ANNOT', dimStyle: 'GB-35' });
    const doc = parseDxf(fs.readFileSync(annotatedPath));
    const dim = doc.entities.find((e) => e.type === 'DIMENSION');
    expect(dim).toBeDefined();

    const outPath = path.join(config.dataDir, 'apply-out.dxf');
    const r = text(await client.callTool({
      name: 'apply_tolerances',
      arguments: {
        dxf_path: annotatedPath, out_path: outPath,
        decisions: [{ dim_handle: (dim as any).handle, tol_text: '100±0.1' }],
      } }));
    expect(r.updated).toBe(1);
    expect(r.errors).toHaveLength(0);
    expect(fs.existsSync(outPath)).toBe(true);
  }, 20_000);
});
