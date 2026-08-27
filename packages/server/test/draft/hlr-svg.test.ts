import { describe, it, expect } from 'vitest';
import { viewToSvg, hatchLines } from '../../src/draft/hlr/svg.js';
import type { HlrViewResult } from '../../src/geometry/protocol.js';

const T0 = { cutMs: 0, meshMs: 0, hlrMs: 1, hideMs: 0, extractMs: 1, totalMs: 2 };

describe('draft/hlr/svg', () => {
  it('hatchLines: 10×10 方环,间距 2 → 4 条内部线,端点都在环内', () => {
    const square = [0, 0, 10, 0, 10, 10, 0, 10, 0, 0];
    const lines = hatchLines([square], 2);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    for (const [x0, y0, x1, y1] of lines) {
      for (const [x, y] of [[x0, y0], [x1, y1]] as const) {
        expect(x).toBeGreaterThanOrEqual(-1e-6); expect(x).toBeLessThanOrEqual(10 + 1e-6);
        expect(y).toBeGreaterThanOrEqual(-1e-6); expect(y).toBeLessThanOrEqual(10 + 1e-6);
      }
    }
  });

  it('hatchLines: 带孔区域(even-odd),剖面线不穿过孔', () => {
    const outer = [0, 0, 20, 0, 20, 20, 0, 20, 0, 0];
    const hole = [8, 8, 12, 8, 12, 12, 8, 12, 8, 8];
    const lines = hatchLines([outer, hole], 1);
    // 任何一条剖面线段的中点都不得落在孔内
    for (const [x0, y0, x1, y1] of lines) {
      const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
      const inHole = mx > 8 && mx < 12 && my > 8 && my < 12;
      expect(inHole).toBe(false);
    }
  });

  it('viewToSvg: 隐藏边出虚线,整圆出 <circle>,剖面线成组', () => {
    const view: HlrViewResult = {
      id: 't', warnings: [], timings: T0,
      edges: [
        { kind: 'polyline', cls: 'visible', pts: [0, 0, 40, 0, 40, 100] },
        { kind: 'polyline', cls: 'hidden', pts: [8, 0, 8, 100] },
        { kind: 'circle', cls: 'visible', c: [20, 50], r: 8, a0: 0, a1: Math.PI * 2, ccw: true },
      ],
      sectionLoops: [[0, 0, 10, 0, 10, 10, 0, 10, 0, 0]],
    };
    const svg = viewToSvg(view);
    expect(svg).toContain('<svg');
    expect(svg).toContain('stroke-dasharray');   // 隐藏线
    expect(svg).toContain('<circle');            // 整圆保真
    expect(svg).toContain('class="hatch"');      // 剖面线组
  });

  it('viewToSvg: 四分之一弧(绝对角语义)端点落在正确位置', () => {
    const view: HlrViewResult = {
      id: 'arc', warnings: [], timings: T0, sectionLoops: [],
      edges: [
        { kind: 'circle', cls: 'visible', c: [0, 0], r: 10, a0: 0, a1: Math.PI / 2, ccw: true },
        // 撑开 bounds,避免 viewBox 退化影响解析
        { kind: 'polyline', cls: 'visible', pts: [-12, -12, 12, 12] },
      ],
    };
    const svg = viewToSvg(view);
    const m = svg.match(/M ([\d.eE+-]+) ([\d.eE+-]+) A 10 10 0 (\d) (\d) ([\d.eE+-]+) ([\d.eE+-]+)/);
    expect(m).not.toBeNull();
    const [, sx, sy, large, sweep, ex, ey] = m!;
    expect(Number(sx)).toBeCloseTo(10, 6);   // 起点 (10, 0)
    expect(Number(sy)).toBeCloseTo(0, 6);
    expect(Number(ex)).toBeCloseTo(0, 6);    // 终点视觉正上方 → SVG (0, -10)
    expect(Number(ey)).toBeCloseTo(-10, 6);
    expect(large).toBe('0');
    expect(sweep).toBe('0');                  // ccw → sweep 0(y 取反)
  });
});
