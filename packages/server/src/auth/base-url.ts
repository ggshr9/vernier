// packages/server/src/auth/base-url.ts
// challenge 头与 OAuth 元数据里的 URL 基:优先信 X-Forwarded-*(代理部署),
// 否则回落 publicBaseUrl(与 meshUrl 同一"浏览器可达"语义)。
import type { IncomingHttpHeaders } from 'node:http';
import type { CaliperConfig } from '../config.js';

export function resolveBaseUrl(headers: IncomingHttpHeaders, config: CaliperConfig): string {
  const pub = new URL(config.publicBaseUrl);
  const fwdProto = (headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const fwdHost = (headers['x-forwarded-host'] as string | undefined)?.split(',')[0]?.trim();
  const proto = fwdProto || pub.protocol.replace(/:$/, '');
  const host = fwdHost || pub.host;
  return `${proto}://${host}`;
}
