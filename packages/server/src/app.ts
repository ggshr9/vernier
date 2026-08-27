import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import type { CaliperConfig } from './config.js';
import { registerHealthRoute } from './routes/health.js';
import type { ModelRegistry } from './registry.js';
import { registerMeshRoute } from './routes/mesh.js';
import { registerFeaturesRoute } from './routes/features.js';
import { registerJobsRoute } from './routes/jobs.js';
import type { GeometryClient } from './geometry/client.js';
import { registerMcpEndpoint } from './mcp/endpoint.js';
import type { StudyManager } from './sim/study-manager.js';
import { CaliperError } from './errors.js';
import { UserStore } from './auth/users.js';
import { OAuthStore } from './auth/oauth-store.js';
import { verifyToken } from './auth/tokens.js';
import { resolveBaseUrl } from './auth/base-url.js';
import { registerOAuthRoutes } from './routes/oauth.js';

export interface Principal { sub: string; name: string; }

export interface AppDeps {
  config: CaliperConfig;
  registry: ModelRegistry;
  geo: GeometryClient;
  studies: StudyManager;
  auth?: { users: UserStore; oauth: OAuthStore };
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({ logger: false });
  // 默认仅放行本机回环源(信任边界见 README);远程部署时页面源经 CALIPER_CORS_ORIGINS 追加。
  // buildApp 是同步函数,不 await 这个异步 register 调用——这是有意为之而非疏漏:
  // fastify 保证 register 挂的钩子会在 ready/inject/listen 之前跑完(官方 register 语义,
  // 内部维护一个 avvio 启动队列),所以 app.inject(...) / app.listen(...) 调用时 CORS
  // 插件必定已经生效,无需把 buildApp 及其所有调用点(index.ts/runtime.ts/各测试)改成 async。
  void app.register(cors, {
    origin: [
      /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/,
      ...deps.config.corsOrigins,
    ],
  });
  registerHealthRoute(app);
  registerMeshRoute(app, deps.registry, deps.config);
  registerFeaturesRoute(app, deps.registry, deps.config);
  registerJobsRoute(app, deps.studies, deps.config);

  const secret = deps.config.jwtSecret;
  if (secret) {
    const auth = deps.auth ?? {
      users: new UserStore(deps.config.dataDir),
      oauth: new OAuthStore(deps.config.dataDir),
    };
    deps.auth = auth;
    app.addHook('onRequest', async (req, reply) => {
      if (req.routeOptions?.url !== '/mcp') return;
      if (req.method !== 'POST') return; // GET/DELETE 由路由自身回 405
      const challenge =
        `Bearer resource_metadata="${resolveBaseUrl(req.headers, deps.config)}/.well-known/oauth-protected-resource"`;
      const authz = req.headers.authorization ?? '';
      if (!authz.toLowerCase().startsWith('bearer ')) {
        return reply.code(401).header('www-authenticate', challenge).send(new CaliperError(
          'E_AUTH_REQUIRED', '缺少 Bearer 令牌', '请完成 OAuth 授权后在 Authorization 头携带令牌').toJSON());
      }
      const p = verifyToken(secret, authz.slice(7).trim());
      const user = p ? auth.users.get(p.sub) : null;
      if (!p || !user || p.gen < user.gen) {
        return reply.code(401).header('www-authenticate', challenge).send(new CaliperError(
          'E_AUTH_INVALID', '令牌无效、过期或已撤销', '请重新走 OAuth 授权获取新令牌').toJSON());
      }
      (req as { principal?: Principal }).principal = { sub: p.sub, name: p.name };
    });
    registerOAuthRoutes(app, { config: deps.config, users: auth.users, oauth: auth.oauth });
  }

  registerMcpEndpoint(app, deps);
  return app;
}
