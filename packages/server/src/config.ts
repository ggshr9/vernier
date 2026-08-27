import os from 'node:os';
import path from 'node:path';

export interface CaliperConfig {
  port: number;
  /** 监听地址。默认 127.0.0.1(MCP 无鉴权,仅本机);部署给浏览器/远程取 mesh 时
   * 用 CALIPER_HOST=0.0.0.0 放开,并同时设 CALIPER_PUBLIC_BASE_URL 为外部可达地址。
   * 设 CALIPER_JWT_SECRET 开鉴权后放开绑定是安全的。 */
  host: string;
  dataDir: string;
  maxImportBytes: number;
  publicBaseUrl: string;
  /** 额外放行的 CORS 源(mesh/overlay 由浏览器跨源 fetch)。默认只放行本机回环;
   * 远程部署要把 宿主前端页面源加进来,如 CALIPER_CORS_ORIGINS=http://192.0.2.10:5174(逗号分隔)。 */
  corsOrigins: string[];
  /** 宿主 viewer 的 base URL,show_in_panel 把模型 PUT 到 `${viewerUrl}/api/viewer3d/model`。 */
  viewerUrl: string;
  /** 允许 import_model 读取的根目录白名单(含子目录)。为空(默认)= 不限制,可读主机任意绝对
   * 路径(历史行为,单机可信)。远程/多用户部署应配 CALIPER_IMPORT_ROOTS(逗号分隔绝对路径,
   * 通常是宿主应用的项目文件夹),并与 CALIPER_JWT_SECRET 一并开启,否则任何登录者可读主机任意文件。 */
  importRoots: string[];
  solverTimeoutMs: number;
  maxSessions: number;
  maxModelsOnDisk: number;
  maxJobsOnDisk: number;
  /** 设置即开启鉴权:/mcp 强制 Bearer JWT,mesh/features/jobs 强制签名 URL,
   * 并启用 /oauth/* 授权服务器。未设(默认)= 本地单机模式,行为与历史版本一致。 */
  jwtSecret?: string;
}

function parsePort(raw: string | undefined): number {
  const n = Number(raw ?? 9601);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : 9601;
}

function parsePositiveInt(raw: string | undefined, def: number): number {
  const n = Number(raw ?? def);
  return Number.isInteger(n) && n > 0 ? n : def;
}

export function loadConfig(overrides: Partial<CaliperConfig> = {}): CaliperConfig {
  const port = overrides.port ?? parsePort(process.env.CALIPER_PORT);
  return {
    port,
    host: overrides.host ?? process.env.CALIPER_HOST ?? '127.0.0.1',
    dataDir:
      overrides.dataDir ??
      process.env.CALIPER_DATA_DIR ??
      path.join(os.homedir(), '.caliper'),
    maxImportBytes: overrides.maxImportBytes ?? 50 * 1024 * 1024,
    // publicBaseUrl 是写进 meshUrl/overlayUrl 里、由【浏览器】去取的地址——
    // 远程部署必须配成客户端可达的主机名/IP,localhost 只在同机浏览时成立。
    publicBaseUrl:
      overrides.publicBaseUrl ?? process.env.CALIPER_PUBLIC_BASE_URL ?? `http://localhost:${port}`,
    corsOrigins:
      overrides.corsOrigins ??
      (process.env.CALIPER_CORS_ORIGINS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    viewerUrl: overrides.viewerUrl ?? process.env.CALIPER_VIEWER_URL ?? 'http://localhost:5174',
    importRoots:
      overrides.importRoots ??
      (process.env.CALIPER_IMPORT_ROOTS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    jwtSecret: overrides.jwtSecret ?? process.env.CALIPER_JWT_SECRET ?? undefined,
    solverTimeoutMs: overrides.solverTimeoutMs ?? 600_000,
    maxSessions: overrides.maxSessions ?? parsePositiveInt(process.env.CALIPER_MAX_SESSIONS, 8),
    maxModelsOnDisk:
      overrides.maxModelsOnDisk ?? parsePositiveInt(process.env.CALIPER_MAX_MODELS_ON_DISK, 64),
    maxJobsOnDisk:
      overrides.maxJobsOnDisk ?? parsePositiveInt(process.env.CALIPER_MAX_JOBS_ON_DISK, 128),
  };
}
