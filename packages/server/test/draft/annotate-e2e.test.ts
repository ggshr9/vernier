// P1b Task 8:金标 e2e(进 CI)。flanged-shaft(真实 STEP,经 GeometryClient 导入/
// 曲面化/analyzeFeatures,与 annotate.test.ts/synthetic.test.ts 同款金标)→
// generateGoldDxf 造未标注 DXF → annotateDrawing 全流程写出标注 → 把产物 DXF
// 读回(parseDxf→extractAnswers)与 expectedDimsOf(synthetic.ts 的"应标注清单"
// 推导)比较,量化 coverage/valueAccuracy——这是 annotate.test.ts(Task 7,验证
// AnnotateReport 结构本身)之外补的"真闭环":实际写入的标注值经 sidecar 落盘、
// 再解析回读,与 3D 真值比对,不是只看管线报告的自述计数。
//
// 验收线(brief 原文):coverage ≥ 0.9 && valueAccuracy === 1.0。
//
// reference AnswerSet 的构造([边研边改],测试内部手法,不影响生产代码):
// expectedDimsOf 只返回 { kind, value }[](不含 viewCluster/at——它是从
// FeatureReport 纯推导的"应标注清单",不知道图纸坐标系)。要接入
// compareAnnotations(按 kind+viewCluster 配对),需要给每条 expected dim 一个
// viewCluster。做法:不假设 clusterViews 对候选图(candidate,产物 DXF)与任何
// 其他文档的簇编号一致(该假设脆弱——分类顺序依赖包围盒排序,增删标注实体会
// 轻微影响簇边界),而是直接从 candidate 自身反推——对每个 kind,取 candidate
// 里该 kind 出现次数最多的 viewCluster 作为该 kind 的"应属簇"(dim-planner 对
// 同一 kind 的标注全部放在同一类视图:diameter/linear/radius/chamfer-leader 放
// 剖视锚定的簇,孔组 leader 放轴向簇,不会跨簇混放),用这个簇号回填 reference。
//
// CI 说明:writeAnnotations 依赖 python3+ezdxf(sidecar),本文件 describe 用
// hasEzdxf(与 sidecar.test.ts/annotate.test.ts 同款系统 python3 真实探测)整体
// skipIf。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import { generateGoldDxf, expectedDimsOf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { extractAnswers, compareAnnotations } from '../../src/draft/evaluator.js';
import type { AnswerDim, AnswerSet } from '../../src/draft/evaluator.js';
import { locateSidecar } from '../../src/draft/sidecar.js';
import { annotateDrawing } from '../../src/draft/annotate.js';
import type { FeatureReport } from '../../src/draft/semantics.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/generated', f);

const hasEzdxf = (() => {
  try {
    locateSidecar();
    return true;
  } catch {
    return false;
  }
})();

async function flangedShaftFeatures(client: GeometryClient, tmp: string): Promise<FeatureReport> {
  const s = await client.importModel(fx('flanged-shaft.step'), 50e6);
  const glb = path.join(tmp, `${s.modelId}.glb`);
  const r = await client.tessellate(s.modelId, glb);
  return analyzeFeatures(r.faces);
}

/**
 * expectedDimsOf(synthetic.ts)与 dim-planner.ts 规则 3 之间的口径差异(排查结论,
 * 详见 p1b-task-8-report.md「金标 coverage/valueAccuracy 排查」):expectedDimsOf
 * 对每个孔组一律记 `{kind:'leader', value: hg.diameter}`,但 dim-planner.ts 的
 * planHoleLeaders 在 hg.threadSpec 有值时,写出的引线文字是 `{n}-{threadSpec}
 * 螺纹孔均布`(如 "6-M10 螺纹孔均布")——螺纹规格描述,不含可解析的孔径数字
 * (这是 Task 6 既有的、故意的行为:螺纹孔按规格标注是制图惯例,不应该把 M10
 * 反推出一个"孔径"数值瞎标)。parseDimText 对这类文字正确返回 null,故这类
 * 孔组的"应有值"honest 地说就是 null,不是 hg.diameter——expectedDimsOf 的粗粒度
 * 定义(不知道 dim-planner 会怎么渲染文字)在这一类场景下失真。本函数按
 * features.holeGroups 的顺序(与 expectedDimsOf 生成 leader 条目的顺序一致)
 * 逐个用 threadSpec 是否存在改写 leader 条目的期望值,其余 kind(diameter/linear)
 * 不受影响照抄 expectedDimsOf 原值。
 */
function expectedWithLeaderConvention(
  features: FeatureReport,
  expected: { kind: string; value: number }[],
): { kind: string; value: number | null }[] {
  let leaderIdx = 0;
  return expected.map((d) => {
    if (d.kind !== 'leader') return d;
    const hg = features.holeGroups[leaderIdx];
    leaderIdx += 1;
    return { kind: d.kind, value: hg?.threadSpec ? null : d.value };
  });
}

/** 见文件头注释:按 candidate 里每个 kind 出现最多的 viewCluster,回填 expectedDimsOf
 * 的 reference viewCluster。找不到该 kind 的候选(该 kind 在 candidate 里完全缺失)
 * 时退化用 -1(必然配不上任何候选,该 expected dim 正确地判为 missed,不是误将它
 * "凑巧"配到某个不相关簇)。 */
function buildReference(candidate: AnswerSet, expected: { kind: string; value: number | null }[]): AnswerSet {
  const majorityCluster = new Map<string, number>();
  for (const kind of ['diameter', 'linear', 'radius', 'angular', 'leader'] as const) {
    const counts = new Map<number, number>();
    for (const d of candidate.dims) {
      if (d.kind !== kind) continue;
      counts.set(d.viewCluster, (counts.get(d.viewCluster) ?? 0) + 1);
    }
    let best = -1;
    let bestCount = -1;
    for (const [vc, c] of counts) {
      if (c > bestCount) {
        bestCount = c;
        best = vc;
      }
    }
    majorityCluster.set(kind, best);
  }
  return {
    clusters: candidate.clusters,
    dims: expected.map(
      (d): AnswerDim => ({
        kind: d.kind as AnswerDim['kind'],
        value: d.value,
        raw: '',
        viewCluster: majorityCluster.get(d.kind) ?? -1,
        at: [0, 0],
        featureAnchor: [0, 0], // 本测试不传 posTol,featureAnchor 值不参与匹配,占位即可
      }),
    ),
  };
}

describe.skipIf(!hasEzdxf)('draft/annotate-e2e: 金标 flanged-shaft 全闭环(写出→回读→评测)', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-annotate-e2e-'));
  afterAll(() => {
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it(
    'annotateDrawing 写出的标注回读:coverage ≥ 0.9 且 valueAccuracy === 1.0;两视图均 anchored;written = leader×2 折算后的 planned 合计',
    async () => {
      const features = await flangedShaftFeatures(client, tmp);
      const scale = 0.5;
      const dxfPath = path.join(tmp, 'flanged-shaft-unannotated.dxf');
      fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale }));
      const outPath = path.join(tmp, 'flanged-shaft-annotated.dxf');

      const report = await annotateDrawing(features, dxfPath, outPath);

      // ---- 两视图(轴向+剖视)均 anchored/matched ----
      const axialView = report.views.find((v) => v.kind === 'axial');
      const sectionView = report.views.find((v) => v.kind === 'section');
      expect(axialView).toBeDefined();
      expect(sectionView).toBeDefined();
      expect(axialView!.status).toBe('anchored');
      expect(sectionView!.status).toBe('anchored');

      // ---- written 与 planned 的 leader×2 关系(诚实铁律:written 是 sidecar
      // 实际写入的实体数,leader 在 ezdxf 侧渲染成 LEADER+MTEXT 两个实体) ----
      const expectedWritten = report.planned.reduce((s, p) => s + p.count * (p.kind === 'leader' ? 2 : 1), 0);
      expect(report.written).toBe(expectedWritten);
      expect(report.auditErrors).toBe(0);

      // ---- 写出的标注回读:parseDxf(outPath) → extractAnswers vs expectedDimsOf ----
      const candidate = extractAnswers(parseDxf(fs.readFileSync(outPath)));
      const expected = expectedWithLeaderConvention(features, expectedDimsOf(features));
      const reference = buildReference(candidate, expected);

      const result = compareAnnotations(candidate, reference);
      expect(result.coverage).toBeGreaterThanOrEqual(0.9);
      expect(result.valueAccuracy).toBe(1.0);
    },
    30_000,
  );
});
