import { describe, it, expect } from 'vitest';
import { getOc } from '../src/geometry/occt-init.js';

describe('opencascade.js 冒烟', () => {
  it('初始化并计算 MakeBox 体积', async () => {
    const oc = await getOc();
    const box = new oc.BRepPrimAPI_MakeBox_2(10, 20, 30).Shape();
    const props = new oc.GProp_GProps_1();
    oc.BRepGProp.VolumeProperties_1(box, props, false, false, false);
    expect(props.Mass()).toBeCloseTo(6000, 3);
  });
});
