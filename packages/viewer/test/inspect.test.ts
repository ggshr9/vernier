import { describe, it, expect } from 'vitest';
import {
  buildFaceFeatureIndex,
  buildOverview,
  faceDetail,
  deriveFeaturesUrl,
  type InspectFeatures,
  type InspectFace,
} from '../src/inspect.js';

const feats: InspectFeatures = {
  revolution: { axisDir: [0, 0, 1], coaxialFraction: 0.9 },
  steps: [{ kind: 'cyl', rStart: 20, faceId: 1 }, { kind: 'cone', rStart: 15, faceId: 2 }],
  bores: [{ kind: 'cyl', rStart: 10, faceId: 3 }],
  holeGroups: [{ count: 6, diameter: 8.5, boltCircleDiameter: 95, threadSpec: 'M10', faceIds: [4, 5, 6] }],
  chamfers: [{ faceId: 7, size: 3, angleDeg: 45 }],
  fillets: [{ faceId: 8, radius: 5 }],
};

describe('inspect', () => {
  it('buildFaceFeatureIndex 覆盖各类 + 孔组每面同映射', () => {
    const idx = buildFaceFeatureIndex(feats);
    expect(idx.get(1)).toMatchObject({ kind: 'diameter', label: 'Ø40 台阶' });
    expect(idx.get(2)).toMatchObject({ kind: 'cone', label: '锥面' });
    expect(idx.get(4)).toMatchObject({ kind: 'holeGroup', label: '6×M10 @BCD95' });
    expect(idx.get(6)).toEqual(idx.get(4)); // 同组三面同映射
    expect(idx.get(7)).toMatchObject({ kind: 'chamfer', label: '3×45°' });
    expect(idx.get(8)).toMatchObject({ kind: 'fillet', label: 'R5' });
  });
  it('buildOverview 分组', () => {
    const ov = buildOverview(feats);
    expect(ov.find((o) => o.group === '孔组')?.label).toBe('6×M10 @BCD95');
    expect(ov.filter((o) => o.group === '台阶')).toHaveLength(1);
    expect(ov.find((o) => o.group === '台阶')?.faceIds).toEqual([1]);
  });
  it('index 与 overview 对同一特征 label 一致(锁死 desync)', () => {
    const idx = buildFaceFeatureIndex(feats);
    const ov = buildOverview(feats);
    for (const item of ov) {
      // 内孔在概览用"内孔"后缀、详情沿用"台阶",故意不同措辞 —— 其余共享 helper 必须逐字一致
      if (item.group === '内孔') continue;
      for (const fid of item.faceIds) {
        expect(idx.get(fid)?.label).toBe(item.label);
      }
    }
  });
  it('faceDetail 归属 + 未归入', () => {
    const idx = buildFaceFeatureIndex(feats);
    const faces: InspectFace[] = [
      { faceId: 1, surface: 'cylinder', area: 100, center: [0, 0, 0], diameter: 40 },
      { faceId: 99, surface: 'plane', area: 50, center: [0, 0, 0] },
    ];
    expect(faceDetail(1, faces, idx)?.feature?.label).toBe('Ø40 台阶');
    expect(faceDetail(99, faces, idx)?.feature).toBeNull(); // 未归入检测特征
    expect(faceDetail(1234, faces, idx)).toBeNull(); // faces 里无此 id
  });
  it('deriveFeaturesUrl: mesh.glb → features, 不匹配/空串 → null', () => {
    expect(deriveFeaturesUrl('http://h:9601/models/x/mesh.glb')).toBe('http://h:9601/models/x/features');
    expect(deriveFeaturesUrl('http://foo/bar')).toBeNull();
    expect(deriveFeaturesUrl('')).toBeNull();
  });
  it('deriveFeaturesUrl: 保留 query/fragment', () => {
    expect(deriveFeaturesUrl('http://h/models/x/mesh.glb?v=2')).toBe('http://h/models/x/features?v=2');
    expect(deriveFeaturesUrl('http://h/models/x/mesh.glb#frag')).toBe('http://h/models/x/features#frag');
  });
  it('deriveFeaturesUrl: 相对/畸形 URL 不抛, 返 null', () => {
    expect(deriveFeaturesUrl('/models/x/mesh.glb')).toBeNull();
    expect(deriveFeaturesUrl('not a url')).toBeNull();
  });
});
