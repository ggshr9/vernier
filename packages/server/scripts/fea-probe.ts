// FEA 可行性探针:对给定 STEP 跑一次线性静力(固定面=最大平面,加载面=离它最远的平面,
// 5000N 轴向),报告耗时/网格规模/结果。用来在演示或评估前快速判断"这个件跑不跑得动、
// mesh_size 该给多少"——默认网格尺寸(包围盒对角线/15)在带孔件上常翻转单元。
//
// 实测结论:samples/flange 默认网格必失败、mesh_size=6 通过(4s);大型铸件默认翻转、
// 放大网格则 gmsh 直接划分失败 —— 大铸件不跑 FEA。
//
// 用法: npx tsx scripts/fea-probe.ts <step路径> [材料] [mesh_size]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GeometryClient } from '../src/geometry/client.js';
import { ModelRegistry } from '../src/registry.js';
import { loadConfig } from '../src/config.js';
import { StudyManager } from '../src/sim/study-manager.js';
import { solversAvailable } from '../src/sim/solver-locator.js';

const SERVER_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
process.chdir(SERVER_DIR);

const stepPath = process.argv[2];
const material = process.argv[3] ?? 'HT200';
const meshSize = process.argv[4] ? Number(process.argv[4]) : undefined;

const config = loadConfig({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-fea-probe-')) });
console.log('solvers available:', solversAvailable(config.dataDir));

const geo = new GeometryClient();
const registry = new ModelRegistry();
const mgr = new StudyManager({ geo, registry, config });

const t0 = Date.now();
const s = await geo.importModel(stepPath, 50e6);
const glb = path.join(config.dataDir, 'models', s.modelId, 'mesh.glb');
fs.mkdirSync(path.dirname(glb), { recursive: true });
const t = await geo.tessellate(s.modelId, glb);
registry.set(s.modelId, {
  summary: s, faces: t.faces, glbPath: glb,
  meta: { modelId: s.modelId, sourcePath: stepPath, sourceFingerprint: { size: 0, mtimeMs: 0 }, summary: s, faces: t.faces } as any,
});
console.log(`导入+曲面化 ${((Date.now() - t0) / 1000).toFixed(1)}s,面 ${t.faces.length}`);

const planes = t.faces.filter((f) => f.surface === 'plane').sort((a, b) => b.area - a.area);
if (planes.length < 2) { console.log('平面不足,放弃'); await geo.close(); process.exit(1); }
const fixed = planes[0];
const dist = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const loaded = planes.slice(1).sort((a, b) => dist(b.center, fixed.center) - dist(a.center, fixed.center))[0];
console.log(`固定面 #${fixed.faceId}(area ${fixed.area.toFixed(0)}),加载面 #${loaded.faceId}(area ${loaded.area.toFixed(0)},距离 ${dist(loaded.center, fixed.center).toFixed(0)}mm)`);

const rec = mgr.create({
  model_id: s.modelId, material,
  fixed_face_ids: [fixed.faceId],
  loads: [{ face_ids: [loaded.faceId], force: [0, 0, -5000] }],
  ...(meshSize ? { mesh_size: meshSize } : {}),
});
const t1 = Date.now();
mgr.run(rec.id);
let cur = mgr.get(rec.id);
let last = '';
for (let i = 0; i < 900 && cur.status !== 'done' && cur.status !== 'failed'; i++) {
  await new Promise((r) => setTimeout(r, 2000));
  cur = mgr.get(rec.id);
  if (cur.status !== last) { last = cur.status; console.log(`  [${((Date.now() - t1) / 1000).toFixed(0)}s] ${cur.status}`); }
}
console.log(`状态 ${cur.status},耗时 ${((Date.now() - t1) / 1000).toFixed(1)}s`);
if (cur.status === 'failed') console.log('错误:', JSON.stringify(cur.error));
if (cur.result) {
  const r = cur.result;
  console.log(`节点 ${r.nodeCount} 单元 ${r.elementCount};最大 von Mises ${r.maxVonMises.toFixed(1)} MPa;最大位移 ${r.maxDisplacement.toFixed(3)} mm;安全系数 ${r.safetyFactor.toFixed(2)}`);
}
await geo.close();
process.exit(0);
