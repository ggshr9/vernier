// layout 纯函数单测:用手工构造的迷你视图/特征验证排图数学,不碰 OCCT。
import { describe, it, expect } from 'vitest';
import { layoutDrawing } from '../../src/draft/hlr/layout.js';
import type { HlrViewResult } from '../../src/geometry/protocol.js';
import type { FeatureReport } from '../../src/draft/semantics.js';
import type { FaceInfo } from '../../src/geometry/protocol.js';

const T0 = { cutMs: 0, meshMs: 0, hlrMs: 1, hideMs: 0, extractMs: 1, totalMs: 2 };
const mkView = (edges: HlrViewResult['edges'], loops: number[][] = []): HlrViewResult =>
  ({ id: 'v', edges, sectionLoops: loops, warnings: [], timings: T0 });

// 场景:轴=+Z 过点 (500,300,0);n=[1,0,0](与台阶轴 fixture 同构)。
// 全剖视图帧:zdir=n=[1,0,0], xdir=norm(cross(axis,zdir))=[0,1,0] → u=y, v=z。
// 轴线 u=300(=axisPoint·xdir), zA=0。
// 俯视帧:zdir=axis, xdir=norm(cross(n,axis))=[0,-1,0] → u=-y, v=x(ydir=n ✓)。
// 轴心投影 center_view=[-300, 500]。
const AXIS: [number, number, number] = [0, 0, 1];
const APT: [number, number, number] = [500, 300, 0];
const N: [number, number, number] = [1, 0, 0];

// 全剖:两条竖边 u=260/340(Ø80 台阶),v∈[0,100];剖面轮廓一个方环
const sectionView = mkView(
  [
    { kind: 'polyline', cls: 'visible', pts: [260, 0, 260, 100] },
    { kind: 'polyline', cls: 'visible', pts: [340, 0, 340, 100] },
    { kind: 'polyline', cls: 'hidden', pts: [292, 0, 292, 100] },
  ],
  [[308, 0, 340, 0, 340, 100, 308, 100, 308, 0]],
);
// 俯视:外圆 r40 + 孔圆 r8(中心即轴心投影)
const topView = mkView([
  { kind: 'circle', cls: 'visible', c: [-300, 500], r: 40, a0: 0, a1: Math.PI * 2, ccw: true },
  { kind: 'circle', cls: 'visible', c: [-300, 500], r: 8, a0: 0, a1: Math.PI * 2, ccw: true },
]);

const features = {
  revolution: { axisDir: AXIS, axisPoint: APT, coaxialFraction: 1 },
  steps: [
    { kind: 'cyl', rStart: 40, rEnd: 40, zStart: 0, zEnd: 40, faceId: 0 },
    { kind: 'cyl', rStart: 20, rEnd: 20, zStart: 40, zEnd: 100, faceId: 1 },
  ],
  bores: [{ kind: 'cyl', rStart: 8, rEnd: 8, zStart: 0, zEnd: 100, faceId: 2 }],
  holeGroups: [{
    count: 4, diameter: 10, boltCircleDiameter: 60,
    center: [500, 300, 40], axisDir: AXIS, threadSpec: null, faceIds: [7, 8, 9, 10],
  }],
  chamfers: [], fillets: [],
} as unknown as FeatureReport;

// 孔面心刻意偏离轴对齐(u≠0 且 v≠0),让 rotationDeg 的 atan2 相位对"漏归一化 n"
// 等错误敏感(若只有 v 分量,atan2 的符号在非单位 n 下也不变,测不出问题)。
// hu = dot(center, xdirT)+dxT,xdirT=[0,-1,0] → u 分量来自 -y;faces y=285 →
// u_view=-285,cT u_view=-300 → Δu=15;hv=dot(center,n)=526,cT v=500 → Δv=26。
const faces = [{ faceId: 7, partIndex: 0, surface: 'cylinder', area: 1,
  center: [526, 285, 40] }] as unknown as FaceInfo[];
const EXPECTED_ROT_DEG = (Math.atan2(26, 15) * 180) / Math.PI;

describe('draft/hlr/layout', () => {
  const L = layoutDrawing({ sectionView, topView, axisDir: AXIS, axisPoint: APT, n: N, features, faces });

  it('anchor:vertical、scale=1、origin=(轴线u, zA+zMin)、zPos=+1', () => {
    expect(L.anchor.axisDir).toBe('vertical');
    expect(L.anchor.scale).toBe(1);
    expect(L.anchor.zPos).toBe(1);
    expect(L.anchor.rSign).toBe(1);
    expect(L.anchor.origin[0]).toBeCloseTo(300, 9); // 全剖不平移(translate=[0,0])
    expect(L.anchor.origin[1]).toBeCloseTo(0, 9);   // zA(=0)+zMin(=0)
    expect(L.zMin).toBe(0);
  });

  it('axial:center 与全剖轴线 x 对齐,且位于全剖下方(留簇间距)', () => {
    expect(L.axial.scale).toBe(1);
    expect(L.axial.center[0]).toBeCloseTo(300, 9); // 对齐 anchor.origin[0]
    // 俯视整体在全剖 vMin(=0) 之下至少一个正间距
    expect(L.axial.center[1]).toBeLessThan(0);
  });

  it('rotationDeg 来自第一孔面心的图面相位(atan2(26,15)≈60.018°)', () => {
    expect(L.axial.rotationDeg).toBeCloseTo(EXPECTED_ROT_DEG, 6);
  });

  it('图元:剖面线非空且全在剖面轮廓 bbox 内;中心线含轴线/十字/分布圆', () => {
    expect(L.primitives.hatch.length).toBeGreaterThan(0);
    for (const h of L.primitives.hatch) {
      if (h.kind !== 'line') throw new Error('hatch 必须是 line');
      for (const [x, y] of [h.p0, h.p1]) {
        expect(x).toBeGreaterThanOrEqual(308 - 1e-6);
        expect(x).toBeLessThanOrEqual(340 + 1e-6);
        expect(y).toBeGreaterThanOrEqual(0 - 1e-6);
        expect(y).toBeLessThanOrEqual(100 + 1e-6);
      }
    }
    const centerCircles = L.primitives.center.filter((p) => p.kind === 'circle');
    expect(centerCircles).toHaveLength(1); // 孔组分布圆
    expect((centerCircles[0] as { r: number }).r).toBeCloseTo(30, 9); // BCD/2×scale
    const centerLines = L.primitives.center.filter((p) => p.kind === 'line');
    expect(centerLines.length).toBeGreaterThanOrEqual(3); // 全剖轴线 + 俯视十字两条
  });

  it('隐藏边归 hidden、可见边归 solid,且俯视图元已整体平移到全剖下方', () => {
    expect(L.primitives.hidden.length).toBe(1);
    const topCircle = L.primitives.solid.find((p) => p.kind === 'circle' && Math.abs(p.r - 40) < 1e-9);
    expect(topCircle).toBeDefined();
    expect((topCircle as { c: [number, number] }).c[0]).toBeCloseTo(300, 9); // x 对齐轴线
    expect((topCircle as { c: [number, number] }).c[1]).toBeLessThan(0);     // 在下方
  });

  it('部分弧:角度归一 [0,360),cw 端点对调后恒逆时针', () => {
    const arcView = mkView([
      { kind: 'circle', cls: 'visible', c: [-300, 500], r: 12, a0: -Math.PI / 2, a1: 0, ccw: true },
      // cw 弧按协议约定 a1 = a0 - span(此处从 90° 顺时针扫到 0°)
      { kind: 'circle', cls: 'visible', c: [-300, 500], r: 15, a0: Math.PI / 2, a1: 0, ccw: false },
    ]);
    const L2 = layoutDrawing({ sectionView, topView: arcView, axisDir: AXIS, axisPoint: APT, n: N, features, faces });
    const arcs = L2.primitives.solid.filter((p) => p.kind === 'arc');
    expect(arcs).toHaveLength(2);
    const a12 = arcs.find((a) => a.kind === 'arc' && Math.abs(a.r - 12) < 1e-9)! as Extract<typeof arcs[number], { kind: 'arc' }>;
    expect(a12.a0Deg).toBeCloseTo(270, 9);
    expect(a12.a1Deg).toBeCloseTo(0, 9);
    const a15 = arcs.find((a) => a.kind === 'arc' && Math.abs(a.r - 15) < 1e-9)! as Extract<typeof arcs[number], { kind: 'arc' }>;
    expect(a15.a0Deg).toBeCloseTo(0, 9);   // cw:端点对调 [a1,a0]
    expect(a15.a1Deg).toBeCloseTo(90, 9);
  });

  it('非单位长度的 n 不影响 rotationDeg(内部归一)', () => {
    const L3 = layoutDrawing({ sectionView, topView, axisDir: AXIS, axisPoint: APT,
      n: [2, 0, 0], features, faces });
    expect(L3.axial.rotationDeg).toBeCloseTo(EXPECTED_ROT_DEG, 6);
  });

  it('axisPoint 轴向分量非零时 origin[1]=zA+zMin(护栏:漏加 zA 必挂)', () => {
    const L4 = layoutDrawing({ sectionView, topView, axisDir: AXIS,
      axisPoint: [500, 300, 70], n: N, features, faces });
    expect(L4.anchor.origin[1]).toBeCloseTo(70, 9); // zA(70)+zMin(0)
    expect(L4.anchor.origin[0]).toBeCloseTo(300, 9); // 轴线 u 不受轴向平移影响
  });
});
