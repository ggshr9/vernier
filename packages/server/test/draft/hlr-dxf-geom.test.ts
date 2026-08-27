import { describe, it, expect } from 'vitest';
import { buildDrawingDxf } from '../../src/draft/hlr/dxf-geom.js';
import { parseDxf } from '../../src/draft/dxf-read.js';
import type { DrawingPrimitives } from '../../src/draft/hlr/layout.js';

const prims: DrawingPrimitives = {
  solid: [
    { kind: 'circle', c: [10, 20], r: 5 },
    { kind: 'arc', c: [0, 0], r: 7, a0Deg: 0, a1Deg: 90 },
    { kind: 'polyline', pts: [0, 0, 10, 0, 10, 10], closed: false },
  ],
  hidden: [{ kind: 'line', p0: [1, 1], p1: [2, 2] }],
  hatch: [{ kind: 'line', p0: [3, 3], p1: [4, 4] }],
  center: [{ kind: 'circle', c: [10, 20], r: 30 }, { kind: 'line', p0: [-1, 0], p1: [21, 0] }],
};

describe('draft/hlr/dxf-geom', () => {
  const buf = buildDrawingDxf(prims);
  const text = buf.toString('ascii');

  it('parseDxf 可回读且实体归对图层', () => {
    const doc = parseDxf(buf);
    const byLayer = new Map<string, number>();
    for (const e of doc.entities) byLayer.set(e.layer, (byLayer.get(e.layer) ?? 0) + 1);
    expect(byLayer.get('CALIPER_GEOM')).toBe(3);
    expect(byLayer.get('CALIPER_HIDDEN')).toBe(1);
    expect(byLayer.get('CALIPER_HATCH')).toBe(1);
    expect(byLayer.get('CALIPER_CENTER')).toBe(2);
  });

  it('LTYPE/LAYER/DIMSTYLE 表齐全(DASHED/CENTER 线型经图层生效,ISO-25 供 sidecar)', () => {
    expect(text).toContain('DASHED');
    expect(text).toContain('CENTER');
    expect(text).toContain('ISO-25');
    // CALIPER_HIDDEN 图层定义行内 6 组码指向 DASHED
    expect(text).toMatch(/CALIPER_HIDDEN[\s\S]{0,80}DASHED/);
    expect(text).toMatch(/CALIPER_CENTER[\s\S]{0,80}CENTER/);
  });

  it('ARC 端点角为度数、逆时针', () => {
    expect(text).toMatch(/\bARC\b/);
    expect(text).toMatch(/ 51\n90\b/); // 终角 90°
  });
});
