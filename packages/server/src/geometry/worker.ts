import { parentPort } from 'node:worker_threads';
import type { RpcRequest, RpcResponse } from './protocol.js';
import { CaliperError } from '../errors.js';
import { registerOcctOps } from './occt-ops.js';
import { registerHlrOp } from './hlr-op.js';

type Handler = (params: any) => Promise<unknown>;

// Task 5 起在 occt-ops.ts 中实现并挂载到这张表
const handlers: Record<string, Handler> = {
  ping: async () => 'pong',
  __crash: async () => process.exit(1),
  // 测试钩子:模拟慢请求,用于验证 close() 结清在途请求
  __sleep: async ({ ms }: { ms: number }) =>
    new Promise((resolve) => setTimeout(() => resolve('slept'), ms)),
};
registerOcctOps(handlers);
registerHlrOp(handlers);

parentPort!.on('message', async (req: RpcRequest) => {
  let res: RpcResponse;
  try {
    const handler = handlers[req.method];
    if (!handler) {
      throw new CaliperError('E_INTERNAL', `未知方法 ${req.method}`, '这是程序缺陷,请报告');
    }
    res = { id: req.id, ok: true, result: await handler(req.params) };
  } catch (err) {
    const e = err instanceof CaliperError
      ? err
      : new CaliperError('E_INTERNAL', `几何内核内部错误:${String(err)}`, '请重试;若持续出现请报告');
    res = { id: req.id, ok: false, error: e.toJSON() };
  }
  parentPort!.postMessage(res);
});

export { handlers }; // 供 occt-ops.ts 注册
