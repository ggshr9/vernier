import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { buildViewerMeshes, pickFaceId, setSelection, applyOverlay, applyDeformation } from '../src/scene.js';
import type { ParsedPart } from '../src/glb.js';
import type { OverlayJson } from '../src/overlay-types.js';

// 两个面: faceId 0 = z=0 平面正方形(2 三角), faceId 1 = z=5 平面正方形(2 三角)
function quad(z: number): number[] {
  return [0, 0, z, 1, 0, z, 1, 1, z, 0, 0, z, 1, 1, z, 0, 1, z];
}
const part: ParsedPart = {
  name: 'p',
  positions: new Float32Array([...quad(0), ...quad(5)]),
  normals: new Float32Array(36).map((_, i) => (i % 3 === 2 ? 1 : 0)),
  faceMap: [{ faceId: 0, start: 0, count: 2 }, { faceId: 1, start: 2, count: 2 }],
};
const overlay: OverlayJson = {
  vertexCount: 12,
  fields: {
    vonMises: { values: [...Array(6).fill(0), ...Array(6).fill(100)], min: 0, max: 100, unit: 'MPa' },
    displacement: { values: Array(12).fill(0), min: 0, max: 0, unit: 'mm' },
  },
  displacementVectors: [...Array(18).fill(0), ...Array(6).fill(0).flatMap(() => [0, 0, 2])],
  parts: [{ start: 0, count: 12 }],
};

function rayDown(x: number, y: number) {
  const rc = new THREE.Raycaster();
  rc.set(new THREE.Vector3(x, y, 10), new THREE.Vector3(0, 0, -1));
  return rc;
}

describe('scene', () => {
  it('拾取:自上而下命中 z=5 的 faceId 1', () => {
    const m = buildViewerMeshes([part]);
    expect(pickFaceId(m, rayDown(0.5, 0.5))).toEqual({ faceId: 1, partIndex: 0 });
    expect(pickFaceId(m, rayDown(9, 9))).toBeNull();
  });

  it('选中高亮与恢复', () => {
    const m = buildViewerMeshes([part]);
    const colors = m.meshes[0].geometry.getAttribute('color');
    setSelection(m, [1]);
    expect(colors.getX(6)).toBeCloseTo(1, 5);      // faceId1 首顶点 → 橙 r=1
    expect(colors.getY(6)).toBeCloseTo(0.5, 5);
    expect(colors.getX(0)).toBeCloseTo(0.75, 2);   // faceId0 保持基色
    setSelection(m, []);
    expect(colors.getX(6)).toBeCloseTo(0.75, 2);   // 恢复
  });

  it('云图着色 + 选中覆盖', () => {
    const m = buildViewerMeshes([part]);
    applyOverlay(m, overlay, 'vonMises');
    const colors = m.meshes[0].geometry.getAttribute('color');
    expect(colors.getZ(0)).toBeCloseTo(1, 5);      // 值 0 → 蓝
    expect(colors.getX(6)).toBeCloseTo(1, 5);      // 值 100 → 红
    expect(colors.getY(6)).toBeCloseTo(0, 5);
    setSelection(m, [0]);
    expect(colors.getX(0)).toBeCloseTo(1, 5);      // 选中橙覆盖蓝
    setSelection(m, []);
    expect(colors.getZ(0)).toBeCloseTo(1, 5);      // 撤选恢复云图色
  });

  it('变形位移与还原', () => {
    const m = buildViewerMeshes([part]);
    const pos = m.meshes[0].geometry.getAttribute('position');
    applyDeformation(m, overlay, 10);
    expect(pos.getZ(6)).toBeCloseTo(5 + 2 * 10, 5);
    expect(pos.getZ(0)).toBeCloseTo(0, 5);
    applyDeformation(m, null, 0);
    expect(pos.getZ(6)).toBeCloseTo(5, 5);
  });

  it('overlay 顶点数不符抛错', () => {
    const m = buildViewerMeshes([part]);
    expect(() => applyOverlay(m, { ...overlay, vertexCount: 5 }, 'vonMises')).toThrow(/顶点数/);
  });
});
