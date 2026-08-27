import { describe, it, expect, afterAll } from 'vitest';
import { GeometryClient } from '../src/geometry/client.js';
import { CaliperError } from '../src/errors.js';

describe('GeometryClient RPC', () => {
  let restarts = 0;
  const client = new GeometryClient(() => restarts++);
  afterAll(() => client.close());

  it('ping 往返', async () => {
    expect(await client.ping()).toBe('pong');
  });

  it('worker 崩溃:挂起请求收到 E_SESSION_LOST,随后自动重启可用', async () => {
    await expect(client.crashForTest()).rejects.toMatchObject({
      code: 'E_SESSION_LOST',
    });
    expect(await client.ping()).toBe('pong'); // 重启后恢复
    expect(restarts).toBe(1);
  });

  it('未知方法返回 E_INTERNAL', async () => {
    await expect((client as any).call('nope', {})).rejects.toMatchObject({
      code: 'E_INTERNAL',
    });
  });
});

describe('GeometryClient close() 生命周期', () => {
  it('close() 结清在途请求:挂起的慢请求 reject E_SESSION_LOST', { timeout: 2000 }, async () => {
    const client = new GeometryClient();
    const slow = (client as any).call('__sleep', { ms: 5000 }) as Promise<unknown>;
    const closed = client.close();
    await expect(slow).rejects.toMatchObject({ code: 'E_SESSION_LOST' });
    await closed;
  });

  it('close() 后调用 ping() 直接 reject E_SESSION_LOST,不再重生 worker', async () => {
    let restarts = 0;
    const client = new GeometryClient(() => restarts++);
    expect(await client.ping()).toBe('pong');
    await client.close();
    await expect(client.ping()).rejects.toMatchObject({ code: 'E_SESSION_LOST' });
    expect(restarts).toBe(0);
  });
});
