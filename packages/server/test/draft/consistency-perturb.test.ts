// 扰动注入 CI:方案A管线产"自洽已标注图"→审计应零漂移;再用 updateDimensionTexts
// (公差期交付的写回工具)把指定 handle 改错——审计必须精确抓到那个 handle。
// 自吃狗粮:写回工具当测试武器。skipIf 无 ezdxf(与 annotate-e2e 同款)。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
import { annotateDrawing } from '../../src/draft/annotate.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers } from '../../src/draft/evaluator.js';
import { auditConsistency } from '../../src/draft/consistency.js';
import { updateDimensionTexts, locateSidecar } from '../../src/draft/sidecar.js';

const FIXTURE = path.join(process.cwd(), 'test/fixtures/generated/flanged-shaft.step');
let hasSidecar = true;
try { locateSidecar(); } catch { hasSidecar = false; }

describe.skipIf(!hasSidecar || !fs.existsSync(FIXTURE))('draft/consistency: 扰动注入(CI 狗粮)', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-consistency-'));
  afterAll(async () => { await client.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

  it('自洽图零漂移;定点扰动被精确抓获(小改→drifted,大改→orphan)', async () => {
    const s = await client.importModel(FIXTURE, 50e6);
    const r = await client.tessellate(s.modelId, path.join(tmp, 'm.glb'));
    const features = analyzeFeatures(r.faces);
    const gold = path.join(tmp, 'gold.dxf');
    fs.writeFileSync(gold, generateGoldDxf(features, { scale: 1 }));  // scale=1:值即真值
    const annotated = path.join(tmp, 'annotated.dxf');
    await annotateDrawing(features, gold, annotated);

    // ── 基线:自洽图应零漂移零无着落 ──
    const answers0 = extractAnswers(parseDxf(fs.readFileSync(annotated)));
    const base = auditConsistency(features, answers0);
    expect(base.drifted).toHaveLength(0);
    expect(base.orphans).toHaveLength(0);
    expect(base.matched.length).toBeGreaterThan(0);

    // ── 扰动:挑一条有 handle 的 matched 直径尺寸,小改+0.3(松容差内) ──
    const victim = base.matched.find((m) => m.dim.handle && m.dim.kind === 'diameter')!;
    expect(victim).toBeDefined();
    const smallPath = path.join(tmp, 'perturb-small.dxf');
    await updateDimensionTexts(annotated, smallPath, [
      { handle: victim.dim.handle!, text: `%%c${(victim.dim.value + 0.3).toFixed(1)}` }]);
    const rep1 = auditConsistency(features, extractAnswers(parseDxf(fs.readFileSync(smallPath))));
    expect(rep1.drifted.map((d) => d.dim.handle)).toContain(victim.dim.handle);
    expect(rep1.drifted).toHaveLength(1);                       // 只多这一条
    expect(rep1.matched.length).toBe(base.matched.length - 1);  // 其余不受牵连

    // ── 大改 ×3(超松容差)→ orphan ──
    const bigPath = path.join(tmp, 'perturb-big.dxf');
    await updateDimensionTexts(annotated, bigPath, [
      { handle: victim.dim.handle!, text: `%%c${(victim.dim.value * 3).toFixed(1)}` }]);
    const rep2 = auditConsistency(features, extractAnswers(parseDxf(fs.readFileSync(bigPath))));
    expect(rep2.orphans.map((o) => o.dim.handle)).toContain(victim.dim.handle);
    expect(rep2.drifted).toHaveLength(0);
  }, 240_000);
});
