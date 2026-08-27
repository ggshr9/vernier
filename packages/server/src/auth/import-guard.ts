import fs from 'node:fs';
import path from 'node:path';
import { CaliperError } from '../errors.js';

// import_model 读取"服务器主机上的任意绝对路径"——单机可信场景无碍,但一旦开鉴权/多用户
// (登录用户都能调 import_model),这等于把主机任意文件读取权交给了任何登录者。
// CALIPER_IMPORT_ROOTS 配置后,只允许导入这些根目录(含子目录)下的文件;未配 = 保持历史
// 行为(任意路径),与 CALIPER_JWT_SECRET 的 off-by-default 一致。建议远程/多用户部署时
// 与鉴权一并开启,把根限定为宿主应用的项目文件夹。

/** 把 dir 规范化为 realpath(解析符号链接);目录不存在则返回 null(跳过该根)。 */
function realDir(dir: string): string | null {
  try {
    return fs.realpathSync(dir);
  } catch {
    return null;
  }
}

/** p 是否在 root 之内(root 自身或其子路径)。两者都应已是 realpath。 */
function isInside(root: string, p: string): boolean {
  if (p === root) return true;
  const withSep = root.endsWith(path.sep) ? root : root + path.sep;
  return p.startsWith(withSep);
}

/**
 * 校验 filePath 是否落在允许的导入根之内,**返回后续实际读取应使用的路径**。
 * importRoots 为空 = 不限制(历史行为),原样返回 filePath。
 * 限制模式下用 realpathSync 解析,`../` 穿越与符号链接逃逸都被真实路径比对挡下,
 * 并**返回解析后的真实路径**——调用方必须拿它去读文件,否则"校验解析一次、读取再解析一次"
 * 之间存在符号链接换靶的 TOCTOU 窗口(校验时软链指根内、读取前改指根外=越权读)。一次解析、直接用。
 * 文件不存在时抛 E_FILE_NOT_FOUND(与 import_model 后续行为一致,不泄露"是否越界")。
 */
export function assertImportAllowed(filePath: string, importRoots: string[]): string {
  if (importRoots.length === 0) return filePath;
  let real: string;
  try {
    real = fs.realpathSync(filePath);
  } catch {
    throw new CaliperError('E_FILE_NOT_FOUND', `找不到文件:${filePath}`, '请确认路径是否正确');
  }
  const roots = importRoots.map(realDir).filter((r): r is string => r !== null);
  if (roots.some((root) => isInside(root, real))) return real;
  throw new CaliperError(
    'E_IMPORT_FORBIDDEN',
    `路径不在允许的导入目录内:${filePath}`,
    '只能导入 CALIPER_IMPORT_ROOTS 配置的目录下的文件;请把模型放进项目文件夹后再导入',
  );
}
