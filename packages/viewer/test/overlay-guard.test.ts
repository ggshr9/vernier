import { describe, it, expect } from 'vitest';
import { isValidOverlay } from '../src/Viewer.js';
import type { OverlayJson } from '../src/overlay-types.js';

const validOverlay: OverlayJson = {
  vertexCount: 3,
  fields: {
    vonMises: { values: [0, 50, 100], min: 0, max: 100, unit: 'MPa' },
    displacement: { values: [0, 0.1, 0.2], min: 0, max: 0.2, unit: 'mm' },
  },
  displacementVectors: [0, 0, 0, 0, 0, 0.1, 0, 0, 0.2],
  parts: [{ start: 0, count: 3 }],
};

describe('isValidOverlay', () => {
  it('合法 overlay → true', () => {
    expect(isValidOverlay(validOverlay)).toBe(true);
  });

  it('result.json(StudyResult 形状)→ false', () => {
    // 浏览器验收踩到的实际场景: overlayUrl 误指 result.json
    const studyResult = {
      maxVonMises: 123.4,
      maxDisplacement: 0.05,
      safetyFactor: 2.1,
      material: 'steel',
      yield: 250,
      nodeCount: 1000,
      elementCount: 4000,
      assumptions: ['linear elastic'],
      resultUrl: '/jobs/x/result.json',
      overlayUrl: '/jobs/x/overlay.json',
    };
    expect(isValidOverlay(studyResult)).toBe(false);
  });

  it('null / undefined / 标量 → false', () => {
    expect(isValidOverlay(null)).toBe(false);
    expect(isValidOverlay(undefined)).toBe(false);
    expect(isValidOverlay(42)).toBe(false);
    expect(isValidOverlay('overlay')).toBe(false);
    expect(isValidOverlay([])).toBe(false);
  });

  it('缺 fields.displacement → false', () => {
    const { fields, ...rest } = validOverlay;
    expect(isValidOverlay({ ...rest, fields: { vonMises: fields.vonMises } })).toBe(false);
  });

  it('fields.vonMises.values 非数组 → false', () => {
    expect(
      isValidOverlay({
        ...validOverlay,
        fields: {
          ...validOverlay.fields,
          vonMises: { ...validOverlay.fields.vonMises, values: 'not-array' },
        },
      }),
    ).toBe(false);
  });

  it('vertexCount 非 number / displacementVectors 非数组 → false', () => {
    expect(isValidOverlay({ ...validOverlay, vertexCount: '3' })).toBe(false);
    expect(isValidOverlay({ ...validOverlay, displacementVectors: null })).toBe(false);
  });

  it('values.length 与 vertexCount 不符 → false', () => {
    // 截断的 field values: 结构检查能过, 但会在渲染时越界 → NaN 顶点
    expect(
      isValidOverlay({
        ...validOverlay,
        fields: {
          ...validOverlay.fields,
          vonMises: { ...validOverlay.fields.vonMises, values: [0, 50] }, // 2 !== vertexCount(3)
        },
      }),
    ).toBe(false);
    expect(
      isValidOverlay({
        ...validOverlay,
        fields: {
          ...validOverlay.fields,
          displacement: { ...validOverlay.fields.displacement, values: [0, 0.1] }, // 2 !== vertexCount(3)
        },
      }),
    ).toBe(false);
  });

  it('displacementVectors.length ≠ 3×vertexCount → false', () => {
    expect(
      isValidOverlay({ ...validOverlay, displacementVectors: [0, 0, 0, 0, 0, 0.1] }), // 6 !== 3*3
    ).toBe(false);
  });
});
