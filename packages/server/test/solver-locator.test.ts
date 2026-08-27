import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateSolver } from '../src/sim/solver-locator.js';

describe('locateSolver', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'caliper-sol-'));

  it('env 优先', () => {
    const fake = path.join(tmp, 'fake-gmsh');
    fs.writeFileSync(fake, '#!/bin/sh\n', { mode: 0o755 });
    const old = process.env.CALIPER_GMSH_PATH;
    process.env.CALIPER_GMSH_PATH = fake;
    try {
      expect(locateSolver('gmsh', tmp)).toBe(fake);
    } finally {
      if (old === undefined) delete process.env.CALIPER_GMSH_PATH;
      else process.env.CALIPER_GMSH_PATH = old;
    }
  });

  it('dataDir/bin 次之', () => {
    fs.mkdirSync(path.join(tmp, 'bin'), { recursive: true });
    const fake = path.join(tmp, 'bin', 'ccx');
    fs.writeFileSync(fake, '#!/bin/sh\n', { mode: 0o755 });
    expect(locateSolver('ccx', tmp)).toBe(fake);
  });

  it('全部未中 → E_SOLVER_MISSING(用不存在的 dataDir 且清掉 env;PATH 上假定无 nonexistent-solver)', () => {
    const oldPath = process.env.PATH;
    const oldEnv = process.env.CALIPER_GMSH_PATH;
    delete process.env.CALIPER_GMSH_PATH;
    process.env.PATH = '';
    try {
      expect(() => locateSolver('gmsh', path.join(tmp, 'nope'))).toThrowError(
        expect.objectContaining({ code: 'E_SOLVER_MISSING' }),
      );
    } finally {
      process.env.PATH = oldPath;
      if (oldEnv !== undefined) process.env.CALIPER_GMSH_PATH = oldEnv;
    }
  });
});
