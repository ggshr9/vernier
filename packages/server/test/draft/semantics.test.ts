import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { GeometryClient } from '../../src/geometry/client.js';
import { analyzeFeatures, TAP_DRILL_TO_THREAD } from '../../src/draft/semantics.js';
import type { FaceInfo } from '../../src/geometry/protocol.js';

const fx = (f: string) =>
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/generated', f);

describe('draft/semantics: 特征深化', () => {
  const client = new GeometryClient();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-semantics-'));
  afterAll(() => client.close());

  it('TAP_DRILL_TO_THREAD: 底孔=公称−螺距(GB 粗牙),抽查锚点值', () => {
    // 公式抽查值(与公式互为印证)
    expect(TAP_DRILL_TO_THREAD['8.5']).toBe('M10');
    expect(TAP_DRILL_TO_THREAD['10.2']).toBe('M12');
    expect(TAP_DRILL_TO_THREAD['21.0']).toBe('M24');
    expect(TAP_DRILL_TO_THREAD['26.5']).toBe('M30');
    // 公称−螺距:M36×4→32.0、M48×5→43.0、M64×6→58.0
    expect(TAP_DRILL_TO_THREAD['32.0']).toBe('M36');
    expect(TAP_DRILL_TO_THREAD['43.0']).toBe('M48');
    expect(TAP_DRILL_TO_THREAD['58.0']).toBe('M64');
  });

  it('flanged-shaft: 回转轴≈Z、台阶序列含 r=20/30/60、法兰孔组判定为 M10×6', async () => {
    const s = await client.importModel(fx('flanged-shaft.step'), 50e6);
    const glb = path.join(tmp, 'flanged-shaft.glb');
    const r = await client.tessellate(s.modelId, glb);
    const report = analyzeFeatures(r.faces);

    expect(report.revolution).not.toBeNull();
    const { axisDir, coaxialFraction } = report.revolution!;
    expect(Math.abs(axisDir[2])).toBeCloseTo(1, 3);
    expect(Math.abs(axisDir[0])).toBeLessThan(0.01);
    expect(Math.abs(axisDir[1])).toBeLessThan(0.01);
    expect(coaxialFraction).toBeGreaterThan(0.8);

    const stepRadii = report.steps.map((st) => Math.round(st.rStart)).sort((a, b) => a - b);
    expect(stepRadii).toEqual([20, 30, 60]);
    // 台阶沿轴排序:z 依次递增
    const zs = report.steps.map((st) => st.zStart).sort((a, b) => a - b);
    expect(zs).toEqual(report.steps.map((st) => st.zStart));
    expect(report.bores).toHaveLength(0);

    expect(report.holeGroups).toHaveLength(1);
    const hg = report.holeGroups[0];
    expect(hg.count).toBe(6);
    expect(hg.diameter).toBeCloseTo(8.5, 1);
    expect(hg.boltCircleDiameter).toBeCloseTo(95, 1);
    expect(hg.threadSpec).toBe('M10');
    expect(hg.faceIds).toHaveLength(6);
  });

  it('box: 无回转特征 → revolution null(无圆柱面)', async () => {
    const s = await client.importModel(fx('box-10x20x30.step'), 50e6);
    const glb = path.join(tmp, 'box.glb');
    const r = await client.tessellate(s.modelId, glb);
    const report = analyzeFeatures(r.faces);
    expect(report.revolution).toBeNull();
    expect(report.steps).toHaveLength(0);
    expect(report.holeGroups).toHaveLength(0);
  });

  it('带孔板:唯一圆柱面被当作回转轴自身(与轴共轴,不计入孔组;孔组要求非共轴且≥2 孔)', async () => {
    const s = await client.importModel(fx('plate-with-hole.step'), 50e6);
    const glb = path.join(tmp, 'plate.glb');
    const r = await client.tessellate(s.modelId, glb);
    const report = analyzeFeatures(r.faces);
    expect(report.holeGroups).toHaveLength(0);
  });

  it('boltCircleDiameter 取组内各孔到轴垂距的均值(非首孔值):手工 FaceInfo 半径微扰', () => {
    // 纯 TS 函数,直接拼 FaceInfo[],不过 OCCT:主轴 = 1 个大面积 Z 向圆柱面,
    // 6 孔均布 60° 但到轴垂距在 ±0.5mm 聚类容差内微扰(47.4~47.6,均值恰 47.5)
    const perturbedR = [47.4, 47.55, 47.6, 47.45, 47.5, 47.5];
    const faces: FaceInfo[] = [
      {
        faceId: 0, partIndex: 0, surface: 'cylinder', area: 6000,
        center: [0, 0, 25], diameter: 40, axis: [0, 0, 1],
      },
      ...perturbedR.map((rr, i): FaceInfo => {
        const theta = (i * 60 * Math.PI) / 180;
        return {
          faceId: i + 1, partIndex: 0, surface: 'cylinder', area: 400,
          center: [rr * Math.cos(theta), rr * Math.sin(theta), 87.5],
          diameter: 8.5, axis: [0, 0, 1],
        };
      }),
    ];
    const report = analyzeFeatures(faces);
    expect(report.holeGroups).toHaveLength(1);
    const hg = report.holeGroups[0];
    expect(hg.count).toBe(6);
    // 均值 47.5×2=95.0;若误取首孔(47.4)则为 94.8
    expect(hg.boltCircleDiameter).toBeCloseTo(95.0, 6);
    expect(Math.abs(hg.boltCircleDiameter - 94.8)).toBeGreaterThan(0.1);
  });

  // P1c fix:倒角角度过滤(CHAMFER_ANGLE_MIN_DEG/MAX_DEG = 15°-75°,见
  // semantics.ts buildStepsAndChamfers)。手工 FaceInfo:两个共轴圆柱面(r=20@z0-10、
  // r=23@z13-30 或 r=30@z10.05-30)夹一个窄锥面,不过 OCCT(同上一测试同款手法)。
  it('倒角角度过滤:窄锥面 span=3/半径差 3(45°,在 15°-75° 范围内)判 chamfer', () => {
    const faces: FaceInfo[] = [
      {
        faceId: 0, partIndex: 0, surface: 'cylinder', area: 1000,
        center: [0, 0, 5], diameter: 40, axis: [0, 0, 1],
        extent: { min: [-20, -20, 0], max: [20, 20, 10] },
      },
      {
        faceId: 1, partIndex: 0, surface: 'cone', area: 50,
        center: [0, 0, 11.5],
        extent: { min: [-23, -23, 10], max: [23, 23, 13] },
      },
      {
        faceId: 2, partIndex: 0, surface: 'cylinder', area: 1000,
        center: [0, 0, 21.5], diameter: 46, axis: [0, 0, 1],
        extent: { min: [-23, -23, 13], max: [23, 23, 30] },
      },
    ];
    const report = analyzeFeatures(faces);
    expect(report.chamfers).toHaveLength(1);
    expect(report.chamfers[0].faceId).toBe(1);
    expect(report.chamfers[0].angleDeg).toBeCloseTo(45, 0);
    // before/after 邻接候选双侧齐全 → 精确源,不置 approx(方案甲,照 fillets[].approxRadius 先例)
    expect(report.chamfers[0].approx).toBeUndefined();
  });

  // 方案甲(approx 标记):序列端点的倒角——只有一侧邻接候选(缺 after),
  // rEnd 借不到邻接边界,回退用该窄锥面自身的粗糙 radialExtentApprox,
  // angleDeg 精度低于两侧邻接齐全的情形,应置 approx: true。
  it('倒角 approx 标记:序列端点(缺 after 邻接)回退自身近似,approx=true', () => {
    const faces: FaceInfo[] = [
      {
        faceId: 0, partIndex: 0, surface: 'cylinder', area: 1000,
        center: [0, 0, 5], diameter: 40, axis: [0, 0, 1],
        extent: { min: [-20, -20, 0], max: [20, 20, 10] },
      },
      {
        // 序列末端的窄锥面:无第三个面与其 zEnd(13)邻接,after 缺失
        faceId: 1, partIndex: 0, surface: 'cone', area: 50,
        center: [0, 0, 11.5],
        extent: { min: [-23, -23, 10], max: [23, 23, 13] },
      },
    ];
    const report = analyzeFeatures(faces);
    expect(report.chamfers).toHaveLength(1);
    expect(report.chamfers[0].faceId).toBe(1);
    expect(report.chamfers[0].angleDeg).toBeCloseTo(45, 0);
    expect(report.chamfers[0].approx).toBe(true);
  });

  it('倒角角度过滤:窄锥面 span=0.05/半径差 10(≈89.7°,平肩面/网格伪影)不判 chamfer,已知 bug(真件 4 个误判面同款根因)', () => {
    const faces: FaceInfo[] = [
      {
        faceId: 0, partIndex: 0, surface: 'cylinder', area: 1000,
        center: [0, 0, 5], diameter: 40, axis: [0, 0, 1],
        extent: { min: [-20, -20, 0], max: [20, 20, 10] },
      },
      {
        faceId: 1, partIndex: 0, surface: 'cone', area: 5,
        center: [0, 0, 10.025],
        extent: { min: [-30, -30, 10], max: [30, 30, 10.05] },
      },
      {
        faceId: 2, partIndex: 0, surface: 'cylinder', area: 1000,
        center: [0, 0, 20.025], diameter: 60, axis: [0, 0, 1],
        extent: { min: [-30, -30, 10.05], max: [30, 30, 30] },
      },
    ];
    const report = analyzeFeatures(faces);
    expect(report.chamfers).toHaveLength(0);
    // 不进 chamfers 但仍在 steps/bores 里作为 cone 段出现(真值缺口,由
    // feature-audit.ts 的 cone 排除逻辑处理,不污染简单特征分母)。
    const coneSeg = [...report.steps, ...report.bores].find((s) => s.faceId === 1);
    expect(coneSeg).toBeDefined();
    expect(coneSeg!.kind).toBe('cone');
    // r 用相邻 cyl 候选反推出的精确值(20/30),不是该面自身 AABB 角点近似值
    // (radialExtentApprox 对满周向环面会系统性高估,约 30×√2≈42.4)——见
    // semantics.ts buildStepsAndChamfers 的写回注释,这是 view-match 回归排查
    // 发现的连带修复(不写回会让 Rmax 等下游计算被虚高半径污染)。
    expect(coneSeg!.rStart).toBeCloseTo(20, 6);
    expect(coneSeg!.rEnd).toBeCloseTo(30, 6);
  });
});
