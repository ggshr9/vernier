// 普适性对决(路线B第三步,spec: 2026-07-08-caliper-hlr-generality-showdown-design.md):
// 8 个合成回转件上,方案B(生成)满分硬断言 + 方案A(注入)当次同跑对照。
// 靶心 gen-degenerate-single:方案A 因轴向视图同心圆<3(AXIAL_MIN_CONCENTRIC=3)
// 抛 E_VIEW_MATCH 零产物;方案B 无配准环节,应满分——"生成严格占优"的决定性证据,
// 同时把"简单圆件 view-floor"变成 CI 永久回归门。
// 诚实限制(已档):audit 查不出"上游数值算错但两边自洽"(generality-report.md:150-169);
// cone 直径两案同排除,该件无区分度;非回转体两案都不支持,不进表。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import { composeDrawing } from '../../src/draft/hlr/compose.js';
import { annotateDrawing } from '../../src/draft/annotate.js';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers } from '../../src/draft/evaluator.js';
import { auditDimensioning } from '../../src/draft/feature-audit.js';
import { locateSidecar } from '../../src/draft/sidecar.js';
import { CaliperError } from '../../src/errors.js';
import type { FeatureReport } from '../../src/draft/semantics.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/generated', f);
let hasSidecar = true;
try { locateSidecar(); } catch { hasSidecar = false; }

const PARTS = [
  { file: 'gen-multistep-shaft.step', label: '7段台阶轴' },
  { file: 'gen-cone-part.step', label: '含真锥面' },
  { file: 'gen-multi-holegroup.step', label: '双孔组法兰' },
  { file: 'gen-bored-part.step', label: '内孔镗孔件' },
  { file: 'gen-chamfer-angles.step', label: '3角度倒角' },
  { file: 'gen-fillet-radii.step', label: '多半径圆角' },
  { file: 'gen-degenerate.step', label: '退化(等径邻段+极短段)' },
  { file: 'gen-degenerate-single.step', label: '单段光轴(A的死穴)' },
] as const;

interface Row {
  label: string;
  a: string;   // 'c=1.000 x=1.000' 或 'E_VIEW_MATCH'
  b: string;
}
const rows: Row[] = [];

async function load(client: GeometryClient, tmp: string, file: string) {
  const s = await client.importModel(fx(file), 50e6);
  const r = await client.tessellate(s.modelId, path.join(tmp, `${file}.glb`));
  const features = analyzeFeatures(r.faces);
  return { modelId: s.modelId, features, faces: r.faces };
}

/** 方案A 全管线(test-local 复刻 generality.test.ts 的 runFullPipeline,不改既有文件) */
async function runPlanA(tmp: string, file: string, features: FeatureReport) {
  const dxfPath = path.join(tmp, `${file}.gold.dxf`);
  fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale: 0.5 }));
  const outPath = path.join(tmp, `${file}.a.dxf`);
  await annotateDrawing(features, dxfPath, outPath);
  return auditDimensioning(features, extractAnswers(parseDxf(fs.readFileSync(outPath))));
}

async function runPlanB(client: GeometryClient, tmp: string, file: string,
  modelId: string, features: FeatureReport, faces: Parameters<typeof composeDrawing>[0]['faces']) {
  const outPath = path.join(tmp, `${file}.b.dxf`);
  const report = await composeDrawing({ client, modelId, features, faces, outPath });
  expect(report.auditErrors).toBe(0);
  return auditDimensioning(features, extractAnswers(parseDxf(fs.readFileSync(outPath))));
}

const fmtA = (r: { completeness: number; correctness: number }) =>
  `c=${r.completeness.toFixed(3)} x=${r.correctness.toFixed(3)}`;

describe.skipIf(!hasSidecar)('draft/hlr-generality: 普适性对决(8 合成件,方案A vs 方案B)', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-hlr-generality-'));
  afterAll(async () => {
    // eslint-disable-next-line no-console
    console.log([
      '', '[普适性对决] 方案A(注入) vs 方案B(生成)',
      '| 件 | 方案A | 方案B |', '|---|---|---|',
      ...rows.map((r) => `| ${r.label} | ${r.a} | ${r.b} |`),
    ].join('\n'));
    await client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  for (const part of PARTS.slice(0, 7)) {
    it(`${part.label}: 双方案同跑,方案B 满分`, async () => {
      const { modelId, features, faces } = await load(client, tmp, part.file);
      const a = await runPlanA(tmp, part.file, features);
      const b = await runPlanB(client, tmp, part.file, modelId, features, faces);
      rows.push({ label: part.label, a: fmtA(a), b: fmtA(b) });
      expect(b.completeness).toBe(1);
      expect(b.correctness).toBe(1);
    }, 120_000);
  }

  it('单段光轴(A的死穴): 方案A 抛 E_VIEW_MATCH,方案B 满分', async () => {
    const part = PARTS[7];
    const { modelId, features, faces } = await load(client, tmp, part.file);
    let aResult = 'no-throw?!';
    try {
      await runPlanA(tmp, part.file, features);
    } catch (err) {
      expect(err).toBeInstanceOf(CaliperError);
      aResult = (err as CaliperError).code;
    }
    expect(aResult).toBe('E_VIEW_MATCH');   // A 在分类阶段就出局,零产物

    const b = await runPlanB(client, tmp, part.file, modelId, features, faces);
    rows.push({ label: part.label, a: aResult, b: fmtA(b) });
    expect(b.completeness).toBe(1);          // B 无配准环节,照常满分
    expect(b.correctness).toBe(1);
  }, 120_000);
});
