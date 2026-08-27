import { describe, it, expect, afterAll } from 'vitest';
import { GeometryClient } from '../src/geometry/client.js';

describe('geometry/client: worker 调用超时', () => {
  const client = new GeometryClient();
  afterAll(() => client.close());

  it('超时以 E_WORKER_TIMEOUT 拒绝,超时后立即重调用即可恢复', async () => {
    await expect(client.sleepForTest(5_000, 200)).rejects.toMatchObject({
      code: 'E_WORKER_TIMEOUT',
    });
    // worker 引用已在超时分支同步失效,无需等待异步 exit 即可立即重调用
    await expect(client.ping()).resolves.toBe('pong');
  });

  it('不传 timeoutMs 则不设限', async () => {
    await expect(client.sleepForTest(50)).resolves.toBe('slept');
  });
});
