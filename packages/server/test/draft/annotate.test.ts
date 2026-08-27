// annotate 管线编排(P1b Task 7)单测:金标 flanged-shaft(真实 STEP,经 GeometryClient
// 导入/曲面化/analyzeFeatures,与 synthetic.test.ts/semantics.test.ts 同款金标)→
// generateGoldDxf 造未标注 DXF → annotateDrawing 全流程(parseDxf→clusterViews→
// matchAxialView/anchorSectionView→planDimsDetailed→writeAnnotations)→ 断言
// AnnotateReport 结构:views 含 axial+section 两个 anchored 条目、planned 计数与
// expectedDimsOf(synthetic.ts,flanged-shaft 无 chamfers/fillets)一致、
// written===sum(planned)、auditErrors===0。
//
// CI 说明:writeAnnotations 依赖 python3+ezdxf(sidecar),本文件 describe 用
// hasEzdxf(与 sidecar.test.ts 同款系统 python3 真实探测)整体 skipIf。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import { generateGoldDxf } from '../../src/draft/synthetic.js';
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

describe.skipIf(!hasEzdxf)('draft/annotate: annotateDrawing 编排(需 python3+ezdxf,本机已装,实跑)', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-annotate-'));
  afterAll(() => {
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('金标 flanged-shaft:AnnotateReport 结构完整,轴向+剖视均 anchored,六类计数与 written 一致,auditErrors=0', async () => {
    const features = await flangedShaftFeatures(client, tmp);
    const scale = 0.5;
    const dxfPath = path.join(tmp, 'flanged-shaft-unannotated.dxf');
    fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale }));
    const outPath = path.join(tmp, 'flanged-shaft-annotated.dxf');

    const report = await annotateDrawing(features, dxfPath, outPath);

    expect(report.outPath).toBe(outPath);
    expect(fs.existsSync(outPath)).toBe(true);
    expect(report.auditErrors).toBe(0);

    // views:金标只有两簇(axial + section),均应配准/锚定成功。
    const axialView = report.views.find((v) => v.kind === 'axial');
    const sectionView = report.views.find((v) => v.kind === 'section');
    expect(axialView).toBeDefined();
    expect(sectionView).toBeDefined();
    expect(axialView!.status).toBe('anchored');
    expect(sectionView!.status).toBe('anchored');
    expect(axialView!.scale).toBeCloseTo(scale, 6);
    expect(sectionView!.scale).toBeCloseTo(scale, 6);
    expect(axialView!.confidence).toBeGreaterThan(0);
    expect(sectionView!.confidence).toBeGreaterThan(0);

    // planned:flanged-shaft 无 chamfers/fillets,产出直径/长度/引线/角度四类。
    // linear 随 P1c 收敛为单一链式(见 dim-planner.ts 规则 2、
    // 内部清理报告):4 边界 → 链式 3 段 + 总长 1 条 = 4 条
    // (此前 Task 3 多基准并联+链式近超集是 3n−6=6 条,现已去掉多基准冗余)。
    // diameter 随 P1c Task 4(孔组编码对齐,规则 3.5)新增:3 条剖视 cyl 段直径 +
    // 1 条孔组分布圆直径(flanged-shaft 恰 1 个孔组,M10×6)= 4。angular 随 P1c
    // Task 4(孔间距角,规则 3.5)新增:每孔组 1 条(360/n)= 1(此前恒为 0,规则
    // 6 只处理 cone 锥角缺口,与这里的孔间距角无关,见 dim-planner.ts 规则 3.5 注释)。
    const plannedByKind = Object.fromEntries(report.planned.map((p) => [p.kind, p.count]));
    expect(plannedByKind.diameter).toBe(4);
    expect(plannedByKind.linear).toBe(4);
    expect(plannedByKind.leader).toBe(1);
    expect(plannedByKind.radius).toBeUndefined();
    expect(plannedByKind.angular).toBe(1);

    // written 是 sidecar(ezdxf_write.py)实际写出的**实体**数,不是 PlannedDim 条数:
    // leader 指令在 ezdxf 侧渲染成 LEADER + MTEXT 两个实体(render_instr 对 'leader'
    // 返回 2,其余四类各返回 1),故 leader 类要按 ×2 折算才能与 planned 计数对上——
    // 这正是"诚实铁律"的落地:written 必须反映 sidecar 真实写入数,不能是
    // PlannedDim 数量的想当然折算。
    const expectedWritten = report.planned.reduce((s, p) => s + p.count * (p.kind === 'leader' ? 2 : 1), 0);
    expect(report.written).toBe(expectedWritten);
    expect(report.written).toBeGreaterThan(0);
  }, 30_000);

  it('view_hints 覆盖分类:强制把 axial 簇当作 axial(冗余 hint 不改变结果,验证 hint 通路生效不报错)', async () => {
    const features = await flangedShaftFeatures(client, tmp);
    const scale = 0.5;
    const dxfPath = path.join(tmp, 'flanged-shaft-unannotated-2.dxf');
    fs.writeFileSync(dxfPath, generateGoldDxf(features, { scale }));
    const outPath = path.join(tmp, 'flanged-shaft-annotated-2.dxf');

    // 先跑一遍拿到真实 axial viewId,再用该 id 造一个"冗余但一致"的 hint。
    const baseline = await annotateDrawing(features, dxfPath, path.join(tmp, 'flanged-shaft-annotated-2-baseline.dxf'));
    const axialViewId = baseline.views.find((v) => v.kind === 'axial')!.viewId;

    const report = await annotateDrawing(features, dxfPath, outPath, {
      viewHints: [{ viewId: axialViewId, kind: 'axial' }],
    });
    const axialView = report.views.find((v) => v.viewId === axialViewId)!;
    expect(axialView.status).toBe('anchored');
    expect(report.auditErrors).toBe(0);
  }, 30_000);
});

describe('draft/annotate: 错误判据(不依赖 sidecar,构造前置条件即抛错)', () => {
  const ONE_STEP: FeatureReport = {
    revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
    steps: [{ kind: 'cyl', rStart: 20, rEnd: 20, zStart: 0, zEnd: 50, faceId: 0 }],
    bores: [],
    holeGroups: [],
    chamfers: [],
    fillets: [],
  };

  it('DXF 与 3D 特征完全不相关(整图无可配准视图)→ E_VIEW_MATCH', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-annotate-errs-'));
    try {
      // 用一个跟 ONE_STEP 毫无关系的空白 DXF(无实体聚类结果)。
      const dxfPath = path.join(tmp, 'blank.dxf');
      fs.writeFileSync(
        dxfPath,
        [
          '0', 'SECTION', '2', 'HEADER', '9', '$ACADVER', '1', 'AC1015', '0', 'ENDSEC',
          '0', 'SECTION', '2', 'ENTITIES', '0', 'ENDSEC', '0', 'EOF',
        ].join('\n') + '\n',
      );
      await expect(annotateDrawing(ONE_STEP, dxfPath, path.join(tmp, 'out.dxf'))).rejects.toMatchObject({
        code: 'E_VIEW_MATCH',
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('轴向区域存在(≥3 同心圆,view-cluster 判 axial)但与 3D 特征命中率 <30% → E_MODEL_MISMATCH', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-annotate-errs-'));
    try {
      // 金标 DXF 按 3 段同轴台阶(r=20/40/60,与 view-match.test.ts 的
      // THREE_STEP_SHAFT 同构)生成,轴向簇必得 3 个同心圆、view-cluster 判定为
      // 'axial'(与传入的 FeatureReport 无关,分类只看图上几何)。但配准时传入
      // 完全不相干的 FeatureReport(单一半径 999,candidates 只有一个),RANSAC
      // 最多命中 1 个 R(< MIN_HITS_ABS=2)→ matchAxialView 必然返回 null,轴向
      // 区域存在但全部配准失败,判定"该 STEP 与 DXF 可能不是同一零件"。
      const THREE_STEP: FeatureReport = {
        revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
        steps: [
          { kind: 'cyl', rStart: 60, rEnd: 60, zStart: 0, zEnd: 30, faceId: 0 },
          { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 30, zEnd: 60, faceId: 1 },
          { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 60, zEnd: 90, faceId: 2 },
        ],
        bores: [],
        holeGroups: [],
        chamfers: [],
        fillets: [],
      };
      const dxfPath = path.join(tmp, 'three-step.dxf');
      fs.writeFileSync(dxfPath, generateGoldDxf(THREE_STEP, { scale: 1 }));

      const UNRELATED: FeatureReport = {
        revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
        steps: [{ kind: 'cyl', rStart: 999, rEnd: 999, zStart: 0, zEnd: 1, faceId: 0 }],
        bores: [],
        holeGroups: [],
        chamfers: [],
        fillets: [],
      };
      await expect(annotateDrawing(UNRELATED, dxfPath, path.join(tmp, 'out.dxf'))).rejects.toMatchObject({
        code: 'E_MODEL_MISMATCH',
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
