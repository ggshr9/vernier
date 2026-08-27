import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures } from '../../src/draft/semantics.js';
import { generateGoldDxf, expectedDimsOf } from '../../src/draft/synthetic.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import { injectEntities } from '../../src/draft/dxf-inject.js';
import { linearDim, diameterDimOnSection, leaderNote, splitLeaderNote } from '../../src/draft/dxf-dim.js';
import { extractAnswers, compareAnnotations } from '../../src/draft/evaluator.js';
import type { DxfEntity } from '../../src/draft/dxf-model.js';
import type { FeatureReport } from '../../src/draft/semantics.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/generated', f);

type Circle = Extract<DxfEntity, { type: 'CIRCLE' }>;
type Poly = Extract<DxfEntity, { type: 'LWPOLYLINE' }>;

async function flangedShaftFeatures(client: GeometryClient, tmp: string): Promise<FeatureReport> {
  const s = await client.importModel(fx('flanged-shaft.step'), 50e6);
  const glb = path.join(tmp, `${s.modelId}.glb`);
  const r = await client.tessellate(s.modelId, glb);
  return analyzeFeatures(r.faces);
}

describe('draft/synthetic: 合成金标生成器 + 底座闭环验证', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-synthetic-'));
  afterAll(() => client.close());

  it('expectedDimsOf: flanged-shaft 应标注清单 = 3 直径 + 4 长度(总长+3段) + 1 孔组引线', async () => {
    const features = await flangedShaftFeatures(client, tmp);
    const dims = expectedDimsOf(features);

    const diameters = dims.filter((d) => d.kind === 'diameter');
    const linears = dims.filter((d) => d.kind === 'linear');
    const leaders = dims.filter((d) => d.kind === 'leader');
    expect(diameters).toHaveLength(3);
    expect(linears).toHaveLength(4);
    expect(leaders).toHaveLength(1);

    expect(diameters.map((d) => Math.round(d.value)).sort((a, b) => a - b)).toEqual([40, 60, 120]);
    // 长度清单逐条:各段长 15(法兰)/30(Ø60 段)/50(Ø40 段)+ 总长 95(0→95)
    expect(linears.map((d) => Math.round(d.value)).sort((a, b) => a - b)).toEqual([15, 30, 50, 95]);
    expect(leaders[0].value).toBeCloseTo(8.5, 1);
  });

  it('闭环 1/3(读):STEP → analyzeFeatures → generateGoldDxf → parseDxf 回读实体数与几何吻合', async () => {
    const features = await flangedShaftFeatures(client, tmp);
    const scale = 0.5;
    const buf = generateGoldDxf(features, { scale });
    const doc = parseDxf(buf);

    const circles = doc.entities.filter((e): e is Circle => e.type === 'CIRCLE');
    const polys = doc.entities.filter((e): e is Poly => e.type === 'LWPOLYLINE');

    const holeCount = features.holeGroups.reduce((s, h) => s + h.count, 0);
    expect(circles).toHaveLength(features.steps.length + features.bores.length + holeCount);
    expect(polys).toHaveLength(1); // flanged-shaft 无内孔,只有外轮廓一条剖视闭合折线
    expect(polys[0].closed).toBe(true);
    expect(polys[0].pts.length).toBe(features.steps.length * 4); // 每段 2 顶点,镜像后 ×2

    // 同心圆(轴向视图,圆心在原点)直径序列 ÷ scale 应与 steps 的直径一一对应
    const axialCircles = circles.filter((c) => Math.abs(c.cx) < 1e-6 && Math.abs(c.cy) < 1e-6);
    expect(axialCircles).toHaveLength(features.steps.length);
    const gotDiams = axialCircles.map((c) => Math.round((c.r * 2) / scale)).sort((a, b) => a - b);
    const wantDiams = features.steps.map((s) => Math.round(s.rStart * 2)).sort((a, b) => a - b);
    expect(gotDiams).toEqual(wantDiams);

    // 孔阵圆:count 与分布圆半径/孔径吻合
    const holeCircles = circles.filter((c) => !(Math.abs(c.cx) < 1e-6 && Math.abs(c.cy) < 1e-6));
    expect(holeCircles).toHaveLength(holeCount);
    const hg = features.holeGroups[0];
    for (const c of holeCircles) {
      const dist = Math.hypot(c.cx, c.cy) / scale;
      expect(dist).toBeCloseTo(hg.boltCircleDiameter / 2, 0);
      expect((c.r * 2) / scale).toBeCloseTo(hg.diameter, 1);
    }

    // 剖视图轮廓 bbox 的 x 跨度 ÷ scale 应等于总长(zMax-zMin)
    const xs = polys[0].pts.map((p) => p[0]);
    const spanReal = (Math.max(...xs) - Math.min(...xs)) / scale;
    const zMin = Math.min(...features.steps.map((s) => s.zStart));
    const zMax = Math.max(...features.steps.map((s) => s.zEnd));
    expect(spanReal).toBeCloseTo(zMax - zMin, 0);

    // 两簇几何相距足够远(轴向视图 vs 剖视图)且真跑评测器聚类得到恰好 2 簇
    const axialMaxX = Math.max(...circles.map((c) => c.cx + c.r));
    const sectionMinX = Math.min(...xs);
    expect(sectionMinX - axialMaxX).toBeGreaterThan(0);
    expect(extractAnswers(doc).clusters).toHaveLength(2);
  });

  it('细长件(maxR=5, 长 1000):簇间距挂钩全图对角线,评测器仍聚成 2 簇', () => {
    // 手工 FeatureReport(纯 TS,不过 OCCT):固定倍数间距(旧实现 4×maxR)在
    // 这种形状下(细长 → 对角线由长度主导,3% 阈值 ≈ 30 ≫ 4×5−5=15)必并簇。
    const slender: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 5, rEnd: 5, zStart: 0, zEnd: 1000, faceId: 0 }],
      bores: [],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    const doc = parseDxf(generateGoldDxf(slender, { scale: 1 }));
    const ans = extractAnswers(doc);
    expect(ans.clusters).toHaveLength(2);
    // 间距 ≥ 10% 全图对角线(3 倍余量于 evaluator 的 3% 并簇阈值)
    const [a, b] = ans.clusters.map((c) => c.bbox);
    const gap = b[0] - a[2];
    const globalW = b[2] - a[0];
    const globalH = Math.max(a[3], b[3]) - Math.min(a[1], b[1]);
    expect(gap).toBeGreaterThanOrEqual(0.1 * Math.hypot(globalW, globalH) - 1e-6);
  });

  it('bores 分支:剖视含第二条闭合内轮廓折线,expectedDimsOf 含 bore 直径', () => {
    // 手工 FeatureReport(纯 TS):外轮廓 r=30 通长 + 内孔 r=10 通长
    const withBore: FeatureReport = {
      revolution: { axisDir: [0, 0, 1], axisPoint: [0, 0, 0], coaxialFraction: 1 },
      steps: [{ kind: 'cyl', rStart: 30, rEnd: 30, zStart: 0, zEnd: 100, faceId: 0 }],
      bores: [{ kind: 'cyl', rStart: 10, rEnd: 10, zStart: 0, zEnd: 100, faceId: 1 }],
      holeGroups: [],
      chamfers: [],
      fillets: [],
    };
    const doc = parseDxf(generateGoldDxf(withBore, { scale: 1 }));

    const circles = doc.entities.filter((e): e is Circle => e.type === 'CIRCLE');
    expect(circles.map((c) => c.r).sort((a, b) => a - b)).toEqual([10, 30]); // 轴向视图两个同心圆

    const polys = doc.entities.filter((e): e is Poly => e.type === 'LWPOLYLINE');
    expect(polys).toHaveLength(2); // 外轮廓 + 内孔轮廓
    for (const p of polys) expect(p.closed).toBe(true);
    // 内孔轮廓:顶点 r(y 坐标)对应 bore 的 ±10
    const borePoly = polys.find((p) => Math.max(...p.pts.map((pt) => Math.abs(pt[1]))) < 15)!;
    expect(borePoly).toBeDefined();
    expect(new Set(borePoly.pts.map((pt) => pt[1]))).toEqual(new Set([10, -10]));
    // 内外轮廓 x 区间一致(同一 zMin 基准平移)
    const outerPoly = polys.find((p) => p !== borePoly)!;
    const xsOf = (p: Poly) => p.pts.map((pt) => pt[0]);
    expect(Math.min(...xsOf(borePoly))).toBeCloseTo(Math.min(...xsOf(outerPoly)), 6);
    expect(Math.max(...xsOf(borePoly))).toBeCloseTo(Math.max(...xsOf(outerPoly)), 6);

    const dims = expectedDimsOf(withBore);
    expect(dims).toContainEqual({ kind: 'diameter', value: 20 }); // bore Ø20
    expect(dims).toContainEqual({ kind: 'diameter', value: 60 }); // 外轮廓 Ø60
  });

  it('闭环 2/3(注+提):dxf-dim 构造 3 条已知标注注入金标 DXF → extractAnswers 提出 3 条且 kind/value 全对', async () => {
    const features = await flangedShaftFeatures(client, tmp);
    const scale = 0.5;
    const buf = generateGoldDxf(features, { scale });
    const doc = parseDxf(buf);

    const maxR = Math.max(...features.steps.map((s) => s.rStart));
    const maxDiam = maxR * 2; // 120: 法兰外径真值
    const hg = features.holeGroups[0];
    const totalLen = (() => {
      const zMin = Math.min(...features.steps.map((s) => s.zStart));
      const zMax = Math.max(...features.steps.map((s) => s.zEnd));
      return zMax - zMin;
    })();

    // 1) 轴向视图: 最大同心圆的直径标注(横穿圆心的水平线,%%c 前缀,真值写死)
    const rMaxScaled = maxR * scale;
    const diamText = diameterDimOnSection({
      xLeft: -rMaxScaled, xRight: rMaxScaled, y: 0, dimLineY: -(rMaxScaled + 10),
      style: 'GB-35', text: `%%c${maxDiam}`,
    });

    // 2) 剖视图: 总长线性标注(轮廓 bbox 两端)
    const polyPts = (doc.entities.find((e) => e.type === 'LWPOLYLINE') as Poly).pts;
    const xs = polyPts.map((p) => p[0]);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const linearText = linearDim({
      x1: minX, y1: 0, x2: maxX, y2: 0, angle: 0, dimLineY: -(rMaxScaled + 20),
      style: 'GB-35', textOverride: String(totalLen),
    });

    // 3) 孔组引线(靠近孔阵、值 = 孔径真值)
    const leaderCombined = leaderNote({
      x: (hg.boltCircleDiameter / 2) * scale, y: 0, tx: rMaxScaled + 15, ty: 15,
      text: String(Math.round(hg.diameter * 10) / 10), style: 'GB-35',
    });
    const [leaderText, mtextText] = splitLeaderNote(leaderCombined);

    const { buf: injectedBuf } = injectEntities(
      doc,
      [diamText, linearText, leaderText, mtextText],
      { layer: '标注', ensureLayer: true, ensureDimStyle: 'GB-35' },
    );
    const injectedDoc = parseDxf(injectedBuf);
    const answers = extractAnswers(injectedDoc);

    expect(answers.dims).toHaveLength(3);
    const diamAns = answers.dims.find((d) => d.kind === 'diameter')!;
    const linearAns = answers.dims.find((d) => d.kind === 'linear')!;
    const leaderAns = answers.dims.find((d) => d.kind === 'leader')!;
    expect(diamAns).toBeDefined();
    expect(diamAns.value).toBeCloseTo(maxDiam, 6);
    expect(linearAns).toBeDefined();
    expect(linearAns.value).toBeCloseTo(totalLen, 6);
    expect(leaderAns).toBeDefined();
    expect(leaderAns.value).toBeCloseTo(8.5, 6);
  });

  it('闭环 3/3(评):compareAnnotations 自身 vs 自身 = coverage 1 / valueAccuracy 1;错值注入被 wrongValue 抓到', async () => {
    const features = await flangedShaftFeatures(client, tmp);
    const scale = 0.25;
    const buf = generateGoldDxf(features, { scale });
    const doc = parseDxf(buf);

    const maxR = Math.max(...features.steps.map((s) => s.rStart));
    const maxDiam = maxR * 2;
    const rMaxScaled = maxR * scale;
    const hg = features.holeGroups[0];

    const buildDimTexts = (diamValueText: string) => {
      const diamText = diameterDimOnSection({
        xLeft: -rMaxScaled, xRight: rMaxScaled, y: 0, dimLineY: -(rMaxScaled + 10),
        style: 'GB-35', text: diamValueText,
      });
      const polyPts = (doc.entities.find((e) => e.type === 'LWPOLYLINE') as Poly).pts;
      const xs = polyPts.map((p) => p[0]);
      const linearText = linearDim({
        x1: Math.min(...xs), y1: 0, x2: Math.max(...xs), y2: 0, angle: 0,
        dimLineY: -(rMaxScaled + 20), style: 'GB-35', textOverride: '95',
      });
      const leaderCombined = leaderNote({
        x: (hg.boltCircleDiameter / 2) * scale, y: 0, tx: rMaxScaled + 15, ty: 15,
        text: '8.5', style: 'GB-35',
      });
      const [leaderText, mtextText] = splitLeaderNote(leaderCombined);
      return [diamText, linearText, leaderText, mtextText];
    };

    const { buf: refBuf } = injectEntities(doc, buildDimTexts(`%%c${maxDiam}`), {
      layer: '标注', ensureLayer: true, ensureDimStyle: 'GB-35',
    });
    const reference = extractAnswers(parseDxf(refBuf));

    // 自身 vs 自身
    const selfResult = compareAnnotations(reference, reference);
    expect(selfResult.coverage).toBe(1);
    expect(selfResult.valueAccuracy).toBe(1);
    expect(selfResult.missed).toHaveLength(0);
    expect(selfResult.wrongValue).toHaveLength(0);

    // 错值注入:直径写错(130 而非真值 120)
    const { buf: wrongBuf } = injectEntities(doc, buildDimTexts('%%c130'), {
      layer: '标注', ensureLayer: true, ensureDimStyle: 'GB-35',
    });
    const wrongCandidate = extractAnswers(parseDxf(wrongBuf));
    const wrongResult = compareAnnotations(wrongCandidate, reference);
    expect(wrongResult.coverage).toBe(1); // 位置都找到了
    expect(wrongResult.valueAccuracy).toBeCloseTo(2 / 3, 6); // 3 条里 1 条值错
    expect(wrongResult.wrongValue).toHaveLength(1);
    expect(wrongResult.wrongValue[0].ref.kind).toBe('diameter');
    expect(wrongResult.wrongValue[0].ref.value).toBeCloseTo(maxDiam, 6);
    expect(wrongResult.wrongValue[0].got.value).toBeCloseTo(130, 6);
  });
});
