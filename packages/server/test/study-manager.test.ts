import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../src/geometry/client.js';
import { ModelRegistry } from '../src/registry.js';
import { loadConfig } from '../src/config.js';
import { StudyManager } from '../src/sim/study-manager.js';
import { solversAvailable } from '../src/sim/solver-locator.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/generated', f);
const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-sm-')) });
const geo = new GeometryClient();
const registry = new ModelRegistry();
const mgr = new StudyManager({ geo, registry, config });
afterAll(() => geo.close());

// 测试用假 meta:本任务只关心 registry/StudyManager 校验层,不落盘真实指纹
const fakeMeta = (s: any, faces: any[]) =>
  ({ modelId: s.modelId, sourcePath: '', sourceFingerprint: { size: 0, mtimeMs: 0 }, summary: s, faces } as any);

async function importBox() {
  const s = await geo.importModel(fx('box-10x20x30.step'), 50e6);
  const glb = path.join(config.dataDir, 'models', s.modelId, 'mesh.glb');
  const t = await geo.tessellate(s.modelId, glb);
  registry.set(s.modelId, { summary: s, faces: t.faces, glbPath: glb, meta: fakeMeta(s, t.faces) });
  return { s, t };
}

describe('StudyManager 校验层(无需求解器)', () => {
  it('未知模型 → E_MODEL_NOT_FOUND;未知材料/坏 faceId → E_INVALID_STUDY', async () => {
    const { s, t } = await importBox();
    const base = { model_id: s.modelId, material: '6061-T6',
      fixed_face_ids: [t.faces[0].faceId], loads: [{ face_ids: [t.faces[1].faceId], force: [0, 0, -100] }] };
    expect(() => mgr.create({ ...base, model_id: 'nope' })).toThrowError(
      expect.objectContaining({ code: 'E_MODEL_NOT_FOUND' }));
    expect(() => mgr.create({ ...base, material: 'unobtainium' })).toThrowError(
      expect.objectContaining({ code: 'E_INVALID_STUDY' }));
    expect(() => mgr.create({ ...base, fixed_face_ids: [999] })).toThrowError(
      expect.objectContaining({ code: 'E_INVALID_STUDY' }));
    expect(() => mgr.get('nope')).toThrowError(
      expect.objectContaining({ code: 'E_STUDY_NOT_FOUND' }));
  });

  it('create 落盘 status.json 且状态 queued', async () => {
    const { s, t } = await importBox();
    const rec = mgr.create({ model_id: s.modelId, material: 'Q235',
      fixed_face_ids: [t.faces[0].faceId],
      loads: [{ face_ids: [t.faces[1].faceId], force: [0, 0, -10] }] });
    expect(rec.status).toBe('queued');
    expect(fs.existsSync(path.join(mgr.jobDir(rec.id), 'status.json'))).toBe(true);
  });

  it('多零件装配(parts.length>1)→ E_INVALID_STUDY, 早拒不进队列', async () => {
    const s = await geo.importModel(fx('overlap-assembly.step'), 50e6);
    const glb = path.join(config.dataDir, 'models', s.modelId, 'mesh.glb');
    const t = await geo.tessellate(s.modelId, glb);
    registry.set(s.modelId, { summary: s, faces: t.faces, glbPath: glb, meta: fakeMeta(s, t.faces) });
    expect(s.parts.length).toBeGreaterThan(1);
    expect(() => mgr.create({
      model_id: s.modelId, material: 'Q235',
      fixed_face_ids: [0], loads: [{ face_ids: [0], force: [0, 0, -10] }],
    })).toThrowError(expect.objectContaining({
      code: 'E_INVALID_STUDY', message: expect.stringContaining('装配'),
    }));
  });

  it('STL 网格模型(kind=mesh)→ E_INVALID_STUDY, 早拒不进队列', async () => {
    const s = await geo.importModel(fx('box.stl'), 50e6);
    const glb = path.join(config.dataDir, 'models', s.modelId, 'mesh.glb');
    const t = await geo.tessellate(s.modelId, glb);
    registry.set(s.modelId, { summary: s, faces: t.faces, glbPath: glb, meta: fakeMeta(s, t.faces) });
    expect(s.kind).toBe('mesh');
    expect(() => mgr.create({
      model_id: s.modelId, material: 'Q235',
      fixed_face_ids: [0], loads: [{ face_ids: [0], force: [0, 0, -10] }],
    })).toThrowError(expect.objectContaining({
      code: 'E_INVALID_STUDY', message: expect.stringContaining('STL'),
    }));
  });
});

describe.skipIf(!solversAvailable(loadConfig().dataDir))('StudyManager 全管线(需要 gmsh+ccx)', () => {
  it('box 简单研究跑到 done,产物齐全', async () => {
    const { s, t } = await importBox();
    const top = t.faces.find((f) => Math.round(f.area) === 200 && f.center[2] > 25)!;  // z=30 顶面
    const bottom = t.faces.find((f) => Math.round(f.area) === 200 && f.center[2] < 5)!; // z=0 底面
    const rec = mgr.create({ model_id: s.modelId, material: '6061-T6',
      fixed_face_ids: [bottom.faceId],
      loads: [{ face_ids: [top.faceId], force: [0, 0, -1000] }] });
    mgr.run(rec.id);
    let cur = mgr.get(rec.id);
    for (let i = 0; i < 600 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      cur = mgr.get(rec.id);
    }
    expect(cur.status).toBe('done');
    expect(cur.result!.maxVonMises).toBeGreaterThan(0);
    expect(cur.result!.maxDisplacement).toBeGreaterThan(0);
    expect(cur.result!.safetyFactor).toBeGreaterThan(1);   // 1000N 压 200mm² 铝块, 应力 ~5MPa 级
    expect(cur.result!.assumptions.length).toBeGreaterThanOrEqual(4);
    const dir = mgr.jobDir(rec.id);
    for (const f of ['model.step', 'mesh.inp', 'solve.inp', 'solve.frd', 'result.json', 'status.json']) {
      expect(fs.existsSync(path.join(dir, f)), f).toBe(true);
    }
  }, 600_000);

  it('约束不足 → 翻译为刚体运动人话', async () => {
    const { s, t } = await importBox();
    const rec = mgr.create({ model_id: s.modelId, material: 'Q235',
      fixed_face_ids: [t.faces[0].faceId],
      loads: [{ face_ids: [t.faces[1].faceId], force: [0, 0, -10] }] });
    // 直接篡改内部 def 制造无约束(公开 schema 不允许空 fixed, 这里测的是 ccx 错误翻译层)
    (rec.def as any).fixed_face_ids = [];
    mgr.run(rec.id);
    let cur = mgr.get(rec.id);
    for (let i = 0; i < 300 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      cur = mgr.get(rec.id);
    }
    expect(cur.status).toBe('failed');
    expect(cur.error!.message).toContain('刚体');
  }, 300_000);

  it('固定面与载荷面共享棱边节点时, 合力守恒: LOAD1 与 FIX 的 nset 节点无交集', async () => {
    const { s, t } = await importBox();
    const bottom = t.faces.find((f) => Math.round(f.area) === 200 && f.center[2] < 5)!;  // z=0 底面
    const side = t.faces.find((f) => Math.round(f.area) === 600 && f.center[0] < 5)!;    // x=0 侧面, 与底面共享棱边
    const rec = mgr.create({ model_id: s.modelId, material: '6061-T6',
      fixed_face_ids: [bottom.faceId],
      loads: [{ face_ids: [side.faceId], force: [0, 1000, 0] }] });
    mgr.run(rec.id);
    let cur = mgr.get(rec.id);
    for (let i = 0; i < 600 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      cur = mgr.get(rec.id);
    }
    expect(cur.status, JSON.stringify(cur.error)).toBe('done');
    const inp = fs.readFileSync(path.join(mgr.jobDir(rec.id), 'solve.inp'), 'utf8');
    const fixIds = readNset(inp, 'FIX');
    const loadIds = readNset(inp, 'LOAD1');
    expect(fixIds.size).toBeGreaterThan(0);
    expect(loadIds.size).toBeGreaterThan(0);
    const overlap = [...loadIds].filter((n) => fixIds.has(n));
    expect(overlap).toEqual([]);
  }, 600_000);

  it('载荷面与固定面完全重合(过滤后节点为空)→ E_INVALID_STUDY 人话', async () => {
    const { s, t } = await importBox();
    const bottom = t.faces.find((f) => Math.round(f.area) === 200 && f.center[2] < 5)!;
    const rec = mgr.create({ model_id: s.modelId, material: 'Q235',
      fixed_face_ids: [bottom.faceId],
      loads: [{ face_ids: [bottom.faceId], force: [0, 0, -10] }] });   // 载荷面 = 固定面
    mgr.run(rec.id);
    let cur = mgr.get(rec.id);
    for (let i = 0; i < 600 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      cur = mgr.get(rec.id);
    }
    expect(cur.status, JSON.stringify(cur.error)).toBe('failed');
    expect(cur.error!.code).toBe('E_INVALID_STUDY');
    expect(cur.error!.message).toContain('全部位于固定面上');
  }, 600_000);
});

describe.skipIf(!solversAvailable(loadConfig().dataDir))('StudyManager 超时(1ms, 需要 gmsh+ccx)', () => {
  it('solverTimeoutMs=1 → 网格划分阶段先超时, 响亮失败而非静默挂起', async () => {
    // 实测: 1ms 下 gmsh 划分永远先超时(比 ccx 求解更早启动), 因此本用例断言落在
    // runGmsh 的 killed 分支——E_MESH_FAILED,专属"终止"文案。
    const tconfig = loadConfig({ solverTimeoutMs: 1, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-sm-timeout-')) });
    const tgeo = new GeometryClient();
    const tregistry = new ModelRegistry();
    const tmgr = new StudyManager({ geo: tgeo, registry: tregistry, config: tconfig });
    try {
      const s = await tgeo.importModel(fx('box-10x20x30.step'), 50e6);
      const glb = path.join(tconfig.dataDir, 'models', s.modelId, 'mesh.glb');
      const t = await tgeo.tessellate(s.modelId, glb);
      tregistry.set(s.modelId, { summary: s, faces: t.faces, glbPath: glb, meta: fakeMeta(s, t.faces) });
      const rec = tmgr.create({ model_id: s.modelId, material: 'Q235',
        fixed_face_ids: [t.faces[0].faceId],
        loads: [{ face_ids: [t.faces[1].faceId], force: [0, 0, -10] }] });
      tmgr.run(rec.id);
      let cur = tmgr.get(rec.id);
      for (let i = 0; i < 60 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
        await new Promise((r) => setTimeout(r, 500));
        cur = tmgr.get(rec.id);
      }
      expect(cur.status).toBe('failed');
      expect(['E_MESH_FAILED', 'E_SOLVE_FAILED']).toContain(cur.error!.code);
      expect(cur.error!.message).toContain('终止');
    } finally {
      tgeo.close();
    }
  }, 60_000);
});

// 从 solve.inp 文本中解析 *NSET, NSET=<name> 块下的全部节点 id(逗号分隔, 直到下一个 * 行)
function readNset(inp: string, name: string): Set<number> {
  const lines = inp.split(/\r?\n/);
  const ids = new Set<number>();
  let inBlock = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('*')) {
      inBlock = new RegExp(`^\\*NSET\\s*,\\s*NSET=${name}\\b`, 'i').test(line);
      continue;
    }
    if (inBlock && line) {
      line.split(',').map((s) => s.trim()).filter(Boolean).forEach((s) => ids.add(Number(s)));
    }
  }
  return ids;
}
