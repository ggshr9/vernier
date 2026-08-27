import { describe, it, expect } from 'vitest';
import { isValidInspectData } from '../src/Viewer.js';
import { buildOverview, buildFaceFeatureIndex, type InspectData } from '../src/inspect.js';

const validData: InspectData = {
  faces: [{ faceId: 1, surface: 'cylinder', area: 100, center: [0, 0, 0], diameter: 40 }],
  features: {
    revolution: { axisDir: [0, 0, 1], coaxialFraction: 0.9 },
    steps: [{ kind: 'cyl', rStart: 20, faceId: 1 }],
    bores: [],
    holeGroups: [],
    chamfers: [],
    fillets: [],
  },
};

describe('isValidInspectData', () => {
  it('合法 InspectData → true', () => {
    expect(isValidInspectData(validData)).toBe(true);
  });

  it('null / 标量 / 数组 → false', () => {
    expect(isValidInspectData(null)).toBe(false);
    expect(isValidInspectData(42)).toBe(false);
    expect(isValidInspectData('x')).toBe(false);
    expect(isValidInspectData([])).toBe(false);
  });

  it('faces 非数组 → false', () => {
    expect(isValidInspectData({ ...validData, faces: 'nope' })).toBe(false);
  });

  it('features 非对象 → false', () => {
    expect(isValidInspectData({ faces: [], features: null })).toBe(false);
    expect(isValidInspectData({ faces: [], features: 'x' })).toBe(false);
  });

  it('features 缺子数组(如 {faces:[],features:{}})→ false(非 caliper 端点的畸形载荷)', () => {
    // 关键回归: 空 features 对象若被判有效, Inspector 展开时 [...features.steps] spread undefined → 崩渲染树
    expect(isValidInspectData({ faces: [], features: {} })).toBe(false);
  });

  it('features 任一子字段非数组 → false', () => {
    const base = validData.features;
    for (const key of ['steps', 'bores', 'holeGroups', 'chamfers', 'fillets'] as const) {
      expect(isValidInspectData({ faces: [], features: { ...base, [key]: undefined } })).toBe(false);
      expect(isValidInspectData({ faces: [], features: { ...base, [key]: {} } })).toBe(false);
    }
  });

  it('faces 元素非法(null / 缺 faceId) → false', () => {
    // 回归: {faces:[null],...} 若判有效, faceDetail 里 faces.find(f=>f.faceId===...) 对 null 求值直接 TypeError 崩渲染树
    expect(isValidInspectData({ ...validData, faces: [null] })).toBe(false);
    expect(isValidInspectData({ ...validData, faces: [{}] })).toBe(false); // 缺 faceId/surface
    expect(isValidInspectData({ ...validData, faces: [{ faceId: 1 }] })).toBe(false); // 缺 surface
    expect(isValidInspectData({ ...validData, faces: [{ faceId: '1', surface: 'plane' }] })).toBe(false); // faceId 非 number
  });

  it('通过校验的载荷喂给 buildOverview/buildFaceFeatureIndex 不抛(守卫的意义)', () => {
    expect(isValidInspectData(validData)).toBe(true);
    expect(() => buildOverview(validData.features)).not.toThrow();
    expect(() => buildFaceFeatureIndex(validData.features)).not.toThrow();
  });
});
