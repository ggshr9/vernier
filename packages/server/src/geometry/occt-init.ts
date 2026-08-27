// Node 入口在 opencascade.js 各 beta 版间有变动。若此导入报错,
// 查 node_modules/opencascade.js/package.json 的 "exports"/"main" 选正确路径。
// 本版本(2.0.0-beta.b5ff984)的 dist/node.js 与 dist/node.d.ts 类型入口一致,
// 无需 @ts-expect-error。
import initOpenCascade from 'opencascade.js/dist/node.js';

export type OpenCascadeInstance = Awaited<ReturnType<typeof initOpenCascade>>;

let instance: Promise<OpenCascadeInstance> | null = null;

export function getOc(): Promise<OpenCascadeInstance> {
  instance ??= initOpenCascade();
  return instance;
}
