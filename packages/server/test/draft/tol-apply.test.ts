// packages/server/test/draft/tol-apply.test.ts
// 人拍板写回:按 handle 定位 DIMENSION 改 textOverride 并重渲染图形块
// (dim.override().render(),已探针验证无 REGEN 依赖)。单条失配跳过不废整批。
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { updateDimensionTexts, writeAnnotations, locateSidecar } from '../../src/draft/sidecar.js';
import { buildDrawingDxf } from '../../src/draft/hlr/dxf-geom.js';
import { parseDxf } from '../../src/draft/dxf-read.js';

let hasSidecar = true;
try { locateSidecar(); } catch { hasSidecar = false; }

describe.skipIf(!hasSidecar)('draft/tol-apply: 按 handle 写回公差文字', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-tol-apply-'));
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('对称 %%p 与非对称 \\S 堆叠写回;坏 handle 逐条报错不废整批', async () => {
    // 底图:几何 DXF + 两条 linear 标注(经既有 writeAnnotations)
    const geom = path.join(tmp, 'g.dxf');
    fs.writeFileSync(geom, buildDrawingDxf({
      solid: [{ kind: 'polyline', pts: [0, 0, 50, 0], closed: false }],
      hidden: [], hatch: [], center: [] }));
    const base = path.join(tmp, 'base.dxf');
    await writeAnnotations(geom, base, [
      { type: 'linear', p1: [0, 0], p2: [50, 0], base: [25, 10], text: '50' },
      { type: 'linear', p1: [0, 0], p2: [30, 0], base: [15, 20], text: '30' },
    ], { layer: 'CALIPER_DIMS', dimStyle: 'ISO-25' });

    const baseEntities = parseDxf(fs.readFileSync(base)).entities;
    const dims = baseEntities
      .filter((e) => e.type === 'DIMENSION') as Array<{ handle: string }>;
    expect(dims.length).toBe(2);

    // 获取一个非 DIMENSION 的 handle(防线:非 DIMENSION handle 用例)
    const geomHandle = baseEntities.find((e) => e.type === 'LWPOLYLINE' || e.type === 'LINE')?.handle;
    expect(geomHandle).toBeTruthy();

    const out = path.join(tmp, 'out.dxf');
    const r = await updateDimensionTexts(base, out, [
      { handle: dims[0].handle, text: '50%%p0.5' },
      { handle: dims[1].handle, text: '30\\S+0.1^ -0.2;' },
      { handle: 'DEADBEEF', text: 'x' },          // 坏 handle
      { handle: geomHandle!, text: 'x' },         // 存在但非 DIMENSION
    ]);
    expect(r.updated).toBe(2);
    expect(r.errors).toHaveLength(2);
    expect(r.errors.some((e) => e.handle === 'DEADBEEF')).toBe(true);
    expect(r.errors.some((e) => e.handle === geomHandle)).toBe(true);
    expect(r.errors.every((e) => e.message.length > 0)).toBe(true);
    expect(r.auditErrors).toBe(0);

    // 防线:重渲染块名变化断言
    expect(r.renders).toHaveLength(2);
    for (const rr of r.renders) expect(rr.blockChanged).toBe(true);

    const outDims = parseDxf(fs.readFileSync(out)).entities
      .filter((e) => e.type === 'DIMENSION') as Array<{ textOverride: string }>;
    expect(outDims.some((d) => d.textOverride.includes('%%p0.5'))).toBe(true);
    expect(outDims.some((d) => d.textOverride.includes('\\S+0.1'))).toBe(true);
  });
});
