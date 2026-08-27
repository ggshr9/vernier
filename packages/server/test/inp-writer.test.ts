import { describe, it, expect } from 'vitest';
import { buildCcxInp } from '../src/sim/inp-writer.js';

const model = {
  nodes: { ids: new Int32Array([1, 2, 3, 4]), coords: new Float64Array([0,0,0, 1,0,0, 0,1,0, 0,0,1]) },
  elements: { ids: new Int32Array([1]), conn: new Int32Array([1,2,3,4,1,2,3,4,1,2]) },
  fixedNodeIds: [1, 2],
  loads: [{ nodeIds: [3, 4], force: [0, 0, -100] }],
  material: { E: 68900, nu: 0.33 },
};

describe('buildCcxInp', () => {
  it('生成关键卡片且载荷均分', () => {
    const inp = buildCcxInp(model);
    expect(inp).toContain('*NODE');
    expect(inp).toContain('*ELEMENT, TYPE=C3D10, ELSET=EALL');
    expect(inp).toContain('*NSET, NSET=FIX');
    expect(inp).toContain('*ELASTIC');
    expect(inp).toContain('68900, 0.33');
    expect(inp).toContain('*BOUNDARY');
    expect(inp).toContain('FIX, 1, 3, 0');
    // -100N 均分到 2 节点 → 每节点 dof3 = -50
    expect(inp).toContain('*CLOAD');
    expect(inp).toMatch(/LOAD1, 3, -50\b/);
    expect(inp).toContain('*NODE FILE');
    expect(inp).toContain('*EL FILE');
    expect(inp.trim().endsWith('*END STEP')).toBe(true);
  });

  it('零分量不写 CLOAD 行', () => {
    const inp = buildCcxInp(model);
    expect(inp).not.toMatch(/LOAD1, 1, /);   // fx=0
  });

  it('空网格 → E_INVALID_STUDY', () => {
    expect(() => buildCcxInp({ ...model, nodes: { ids: new Int32Array(0), coords: new Float64Array(0) } }))
      .toThrowError(expect.objectContaining({ code: 'E_INVALID_STUDY' }));
  });
});
