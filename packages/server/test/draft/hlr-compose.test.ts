// CI 全管线(台阶轴 fixture,零客户数据):STEP → hlrProject → 排图 → 几何DXF
// → 自动标注 → 回读 → feature-audit。台阶轴全是简单特征,生成路线应满分:
// completeness===1 && correctness===1 && auditErrors===0,达不到即管线 bug。
// 需要 python3+ezdxf(sidecar);缺失时跳过(与 sidecar 既有测试同款纪律)。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import { composeDrawing } from '../../src/draft/hlr/compose.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers } from '../../src/draft/evaluator.js';
import { auditDimensioning } from '../../src/draft/feature-audit.js';
import { locateSidecar } from '../../src/draft/sidecar.js';

const FIXTURE = path.join(process.cwd(), 'test/fixtures/hlr-stepped-shaft.step');
let hasSidecar = true;
try { locateSidecar(); } catch { hasSidecar = false; }

describe.skipIf(!hasSidecar)('draft/hlr/compose: 台阶轴全管线满分', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-hlr-compose-'));
  afterAll(async () => { await client.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('STEP→生成视图→全图→audit 满分', async () => {
    const s = await client.importModel(FIXTURE, 50e6);
    const r = await client.tessellate(s.modelId, path.join(tmp, 'm.glb'));
    const features = analyzeFeatures(r.faces);
    expect(features.revolution).not.toBeNull();

    const out = path.join(tmp, 'full.dxf');
    const report = await composeDrawing({
      client, modelId: s.modelId, features, faces: r.faces, outPath: out,
    });
    expect(report.auditErrors).toBe(0);
    expect(report.written).toBeGreaterThan(0);
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.existsSync(report.geomDxfPath)).toBe(true);

    const answers = extractAnswers(parseDxf(fs.readFileSync(out)));
    const audit = auditDimensioning(features, answers);
    // eslint-disable-next-line no-console
    console.log(`[CI全管线] completeness=${audit.completeness.toFixed(3)} ` +
      `correctness=${audit.correctness.toFixed(3)} over=${audit.overDimensionRatio.toFixed(2)} ` +
      `missing=${audit.missing.map((m) => m.label).join(',') || '-'}`);
    expect(audit.completeness).toBe(1);
    expect(audit.correctness).toBe(1);
  }, 240_000);
});
