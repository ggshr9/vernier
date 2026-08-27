import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { CaliperError } from '../errors.js';

export type SolverName = 'gmsh' | 'ccx';

const ENV_KEY: Record<SolverName, string> = {
  gmsh: 'CALIPER_GMSH_PATH',
  ccx: 'CALIPER_CCX_PATH',
};

const INSTALL_HINT: Record<SolverName, string> = {
  gmsh: '安装 Gmsh(https://gmsh.info 或 macOS: brew install gmsh),或将可执行文件放入数据目录 bin/ 下,或设置 CALIPER_GMSH_PATH',
  ccx: '安装 CalculiX ccx(http://www.calculix.de 或各发行版包),或将可执行文件放入数据目录 bin/ 下,或设置 CALIPER_CCX_PATH',
};

function isFile(p: string | undefined): p is string {
  return !!p && fs.existsSync(p) && fs.statSync(p).isFile();
}

export function locateSolver(name: SolverName, dataDir: string): string {
  const fromEnv = process.env[ENV_KEY[name]];
  if (isFile(fromEnv)) return fromEnv;
  const fromData = path.join(dataDir, 'bin', name);
  if (isFile(fromData)) return fromData;
  try {
    const fromPath = execSync(`which ${name}`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (isFile(fromPath)) return fromPath;
  } catch {
    /* which 未命中 */
  }
  throw new CaliperError('E_SOLVER_MISSING', `找不到 ${name} 可执行文件`, INSTALL_HINT[name]);
}

export function solversAvailable(dataDir: string): boolean {
  try {
    locateSolver('gmsh', dataDir);
    locateSolver('ccx', dataDir);
    return true;
  } catch {
    return false;
  }
}
