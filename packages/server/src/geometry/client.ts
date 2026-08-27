import { Worker } from 'node:worker_threads';
import { CaliperError } from '../errors.js';
import type {
  RpcRequest, RpcResponse, ModelSummary, TessellateResult, MassProps, InterferencePair,
  HlrProjectParams, HlrProjectResult,
} from './protocol.js';

interface Pending { resolve: (v: any) => void; reject: (e: Error) => void }

export class GeometryClient {
  private worker: Worker | null = null;
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private closed = false;

  constructor(private onRestart?: () => void) {}

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    // 开发/测试经 tsx 跑 .ts;构建产物是 .js,无需 loader
    const isTs = import.meta.url.endsWith('.ts');
    const url = new URL(isTs ? './worker.ts' : './worker.js', import.meta.url);
    const worker = new Worker(url, isTs ? { execArgv: ['--import', 'tsx'] } : undefined);
    worker.on('message', (res: RpcResponse) => {
      const p = this.pending.get(res.id);
      if (!p) return;
      this.pending.delete(res.id);
      if (res.ok) p.resolve(res.result);
      else p.reject(new CaliperError(res.error.code as any, res.error.message, res.error.suggestion));
    });
    worker.on('exit', (code) => {
      // 实例身份守卫:超时分支已同步将 this.worker 置空并另起新 worker,
      // 此处的 exit 可能是旧 worker 迟到的事件,不应误伤新 worker 或清空其 pending。
      const isCurrent = this.worker === worker;
      if (isCurrent) this.worker = null;
      if (this.closed) return;
      if (isCurrent) {
        const lost = new CaliperError(
          'E_SESSION_LOST',
          '几何内核异常退出,内存中的模型会话已丢失',
          '请重新 import_model 后再继续',
        );
        for (const p of this.pending.values()) p.reject(lost);
        this.pending.clear();
      }
      if (code !== 0) this.onRestart?.();
    });
    this.worker = worker;
    return worker;
  }

  private call<T>(method: string, params?: unknown): Promise<T> {
    if (this.closed) {
      return Promise.reject(new CaliperError(
        'E_SESSION_LOST',
        'GeometryClient 已关闭',
        '请勿在关闭后继续调用',
      ));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ensureWorker().postMessage({ id, method, params } satisfies RpcRequest);
    });
  }

  // HLR 等长操作的保险丝:超时同步失效 worker 引用(this.worker = null),
  // 使下一次调用立即 ensureWorker 新建,不必等待异步 exit 事件;
  // 本次在途的 pending 主动以 E_SESSION_LOST 结清,本请求以 E_WORKER_TIMEOUT 拒绝。
  private callWithTimeout<T>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const p = this.call<T>(method, params);
    if (!timeoutMs || timeoutMs <= 0) return p;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const w = this.worker;
        this.worker = null;   // 同步失效:下次调用立即 ensureWorker 新建
        // 此刻所有 pending 都在旧 worker 上,主动结清,不等异步 exit
        const lost = new CaliperError('E_SESSION_LOST',
          '几何内核因超时被终止,内存中的模型会话已丢失', '请重新 import_model 后再继续');
        for (const pend of this.pending.values()) pend.reject(lost);
        this.pending.clear();
        void w?.terminate().catch(() => { /* 已在终止路径,忽略 */ });
        reject(new CaliperError('E_WORKER_TIMEOUT',
          `几何操作 ${method} 超过 ${timeoutMs}ms 未完成,已终止内核`,
          'HLR 对复杂模型可能极慢;可增大超时、换 poly 算法,或将此结果记为基准"红"'));
      }, timeoutMs);
      p.then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); },
      );
    });
  }

  ping() { return this.call<'pong'>('ping'); }
  importModel(filePath: string, maxBytes: number, modelId?: string, maxSessions?: number) {
    return this.call<ModelSummary>('importModel', { filePath, maxBytes, modelId, maxSessions });
  }
  hasSession(modelId: string) {
    return this.call<boolean>('hasSession', { modelId });
  }
  tessellate(modelId: string, glbOutPath: string) {
    return this.call<TessellateResult>('tessellate', { modelId, glbOutPath });
  }
  measureDistance(modelId: string, faceIdA: number, faceIdB: number) {
    return this.call<number>('measureDistance', { modelId, faceIdA, faceIdB });
  }
  massProperties(modelId: string, density?: number) {
    return this.call<MassProps>('massProperties', { modelId, density });
  }
  checkInterference(modelId: string) {
    return this.call<InterferencePair[]>('checkInterference', { modelId });
  }
  exportStep(modelId: string, outPath: string) {
    return this.call<{ path: string }>('exportStep', { modelId, outPath });
  }
  hlrProject(params: HlrProjectParams, timeoutMs?: number) {
    return this.callWithTimeout<HlrProjectResult>('hlrProject', params, timeoutMs);
  }

  sleepForTest(ms: number, timeoutMs?: number) {
    return this.callWithTimeout<'slept'>('__sleep', { ms }, timeoutMs);
  }

  crashForTest() { return this.call<never>('__crash'); }

  async close() {
    this.closed = true;
    const lost = new CaliperError(
      'E_SESSION_LOST',
      'GeometryClient 已关闭,在途请求被取消',
      '请勿在关闭后继续调用',
    );
    for (const p of this.pending.values()) p.reject(lost);
    this.pending.clear();
    await this.worker?.terminate();
    this.worker = null;
  }
}
