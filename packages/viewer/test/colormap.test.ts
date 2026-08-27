import { describe, it, expect } from 'vitest';
import { rampColor, mapValuesToColors } from '../src/colormap.js';

describe('colormap', () => {
  it('五锚点端值', () => {
    expect(rampColor(0)).toEqual([0, 0, 1]);
    expect(rampColor(0.25)).toEqual([0, 1, 1]);
    expect(rampColor(0.5)).toEqual([0, 1, 0]);
    expect(rampColor(0.75)).toEqual([1, 1, 0]);
    expect(rampColor(1)).toEqual([1, 0, 0]);
  });
  it('段内插值与越界钳位', () => {
    expect(rampColor(0.125)).toEqual([0, 0.5, 1]);
    expect(rampColor(-1)).toEqual([0, 0, 1]);
    expect(rampColor(2)).toEqual([1, 0, 0]);
  });
  it('mapValuesToColors: min=max 全蓝', () => {
    const c = mapValuesToColors([5, 5], 5, 5);
    expect(Array.from(c)).toEqual([0, 0, 1, 0, 0, 1]);
  });
});
