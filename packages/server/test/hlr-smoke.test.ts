// HLR 原型 CI 冒烟:合成台阶轴(入库 fixture,不依赖 example_files)。
// 台阶轴名义尺寸:Ø80×40 + Ø40×60 同轴(轴=+Z,轴线过 (500,300,z),故意偏离世界原点),
// Ø16 通孔(见 scripts/make-hlr-fixture.ts)。
import { describe, it, expect, afterAll } from 'vitest';
import path from 'node:path';
import { GeometryClient } from '../src/geometry/client.js';
import type { HlrEdge, HlrViewResult } from '../src/geometry/protocol.js';

const FIXTURE = path.join(process.cwd(), 'test/fixtures/hlr-stepped-shaft.step');

/** 全部边(折线点 + 圆包围盒)的图面坐标范围 */
function bounds(view: HlrViewResult) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const eat = (x: number, y: number) => {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  };
  for (const e of view.edges) {
    if (e.kind === 'circle') { eat(e.c[0] - e.r, e.c[1] - e.r); eat(e.c[0] + e.r, e.c[1] + e.r); }
    else for (let i = 0; i < e.pts.length; i += 2) eat(e.pts[i], e.pts[i + 1]);
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}
const circles = (v: HlrViewResult) => v.edges.filter((e): e is Extract<HlrEdge, { kind: 'circle' }> => e.kind === 'circle');

describe('hlr-smoke: 台阶轴 hlrProject(exact)', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('主视(垂直轴向看):可见+隐藏边非空,轮廓范围=Ø80×长100', async () => {
    const s = await client.importModel(FIXTURE, 50e6);
    const res = await client.hlrProject({
      modelId: s.modelId, algo: 'exact',
      views: [{ id: 'front', dir: [-1, 0, 0], up: [0, 0, 1] }],
    });
    const v = res.views[0];
    expect(v.edges.filter((e) => e.cls === 'visible').length).toBeGreaterThan(0);
    // Ø16 通孔在主视里只能是隐藏线
    expect(v.edges.filter((e) => e.cls === 'hidden').length).toBeGreaterThan(0);
    const b = bounds(v);
    expect(b.w).toBeCloseTo(80, 0);   // 最大直径
    expect(b.h).toBeCloseTo(100, 0);  // 总长
    expect(v.timings.hlrMs).toBeGreaterThan(0);
    expect(v.timings.totalMs).toBeLessThan(10_000);
  });

  it('俯视(沿轴向看):台阶圆与孔圆按解析圆输出', async () => {
    const s = await client.importModel(FIXTURE, 50e6);
    const res = await client.hlrProject({
      modelId: s.modelId, algo: 'exact',
      views: [{ id: 'top', dir: [0, 0, -1], up: [0, 1, 0] }],
    });
    const rs = circles(res.views[0]).map((c) => c.r).sort((a, b) => a - b);
    // 至少能看到 Ø80 外圆(r40)与 Ø16 孔(r8);Ø40(r20)通常也在
    expect(rs.some((r) => Math.abs(r - 40) < 0.01)).toBe(true);
    expect(rs.some((r) => Math.abs(r - 8) < 0.01)).toBe(true);
  });

  it('主视全剖:剖面轮廓为 2 个闭合环(孔两侧),含剖切耗时', async () => {
    const s = await client.importModel(FIXTURE, 50e6);
    const res = await client.hlrProject({
      modelId: s.modelId, algo: 'exact',
      views: [{
        id: 'front-section', dir: [-1, 0, 0], up: [0, 0, 1],
        section: { origin: [500, 300, 0], normal: [1, 0, 0] },
      }],
    });
    const v = res.views[0];
    expect(v.warnings).toEqual([]);
    // 过轴全剖截面被 Ø16 通孔分成左右两块 → 恰好 2 个闭合环
    expect(v.sectionLoops).toHaveLength(2);
    for (const l of v.sectionLoops) {
      expect([l[0], l[1]]).toEqual([l[l.length - 2], l[l.length - 1]]);
    }
    expect(v.timings.cutMs).toBeGreaterThan(0);
    expect(v.edges.filter((e) => e.cls === 'visible').length).toBeGreaterThan(0);

    // 帧一致性:剖面轮廓必须落在边界范围内(HLR 边与剖面轮廓同一坐标帧)
    const eb = bounds(v);
    for (const l of v.sectionLoops) {
      for (let i = 0; i < l.length; i += 2) {
        expect(l[i]).toBeGreaterThanOrEqual(eb.minX - 1e-6);
        expect(l[i]).toBeLessThanOrEqual(eb.maxX + 1e-6);
        expect(l[i + 1]).toBeGreaterThanOrEqual(eb.minY - 1e-6);
        expect(l[i + 1]).toBeLessThanOrEqual(eb.maxY + 1e-6);
      }
    }
  });
});

describe('hlr-smoke: 台阶轴 hlrProject(poly)', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('poly 算法:主视边非空、范围与 exact 一致(±1mm)、meshMs 有值', async () => {
    const s = await client.importModel(FIXTURE, 50e6);
    const res = await client.hlrProject({
      modelId: s.modelId, algo: 'poly',
      views: [{ id: 'front', dir: [-1, 0, 0], up: [0, 0, 1] }],
    });
    const v = res.views[0];
    expect(v.edges.filter((e) => e.cls === 'visible').length).toBeGreaterThan(0);
    const b = bounds(v);
    expect(Math.abs(b.w - 80)).toBeLessThan(1);   // 三角化近似,容差放宽到 1mm
    expect(Math.abs(b.h - 100)).toBeLessThan(1);
    expect(v.timings.meshMs).toBeGreaterThan(0);
  });
});
