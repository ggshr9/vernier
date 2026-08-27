// OAuth 2.1 授权服务器(最小实现):元数据(RFC 8414/9728)、
// 动态注册(RFC 7591,公开客户端无 secret)、授权码+PKCE S256、token、注册页。
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CaliperConfig } from '../config.js';
import type { UserStore } from '../auth/users.js';
import { OAuthStore, redirectUriAllowed, verifyPkceS256 } from '../auth/oauth-store.js';
import { issueToken, ACCESS_TTL_SEC } from '../auth/tokens.js';
import { resolveBaseUrl } from '../auth/base-url.js';

export interface OAuthDeps { config: CaliperConfig; users: UserStore; oauth: OAuthStore; }

export function registerOAuthRoutes(app: FastifyInstance, deps: OAuthDeps): void {
  const base = (req: FastifyRequest) => resolveBaseUrl(req.headers, deps.config);

  // 登录/注册页要收 form POST;fastify 原生不解析 urlencoded,挂一个极简 parser。
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' },
    (_req, body, done) => { done(null, Object.fromEntries(new URLSearchParams(body as string))); });

  app.get('/.well-known/oauth-authorization-server', async (req, reply) => {
    const b = base(req);
    return reply.send({
      issuer: b,
      authorization_endpoint: `${b}/oauth/authorize`,
      token_endpoint: `${b}/oauth/token`,
      registration_endpoint: `${b}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
    });
  });

  app.get('/.well-known/oauth-protected-resource', async (req, reply) => {
    const b = base(req);
    return reply.send({ resource: b, authorization_servers: [b] });
  });

  app.post('/oauth/register', async (req, reply) => {
    const body = (req.body ?? {}) as { redirect_uris?: unknown };
    const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter(
      (u): u is string => typeof u === 'string' && (() => { try { new URL(u); return true; } catch { return false; } })(),
    ) : [];
    if (uris.length === 0) {
      return reply.code(400).send({ error: 'invalid_client_metadata', error_description: 'redirect_uris 必须是非空合法 URL 数组' });
    }
    const clientId = deps.oauth.registerClient(uris);
    return reply.code(201).send({
      client_id: clientId,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
  });

  // 参数校验共用:GET 渲染前与 POST 落码前都必须过——hidden 字段不可信。
  function validateAuthz(q: Partial<AuthzParams> & { response_type?: string }):
    { ok: true; p: AuthzParams } | { ok: false; msg: string } {
    if (!q.client_id || !deps.oauth.getClient(q.client_id)) return { ok: false, msg: 'client_id 未注册' };
    const client = deps.oauth.getClient(q.client_id)!;
    if (!q.redirect_uri || !redirectUriAllowed(client.redirectUris, q.redirect_uri)) {
      return { ok: false, msg: 'redirect_uri 与注册不符' };
    }
    if (!q.code_challenge) return { ok: false, msg: '缺少 code_challenge(必须 PKCE)' };
    if (q.code_challenge_method !== undefined && q.code_challenge_method !== 'S256') {
      return { ok: false, msg: 'code_challenge_method 仅支持 S256' };
    }
    return { ok: true, p: { client_id: q.client_id, redirect_uri: q.redirect_uri,
      code_challenge: q.code_challenge, state: q.state } };
  }

  const signupHref = (req: FastifyRequest) =>
    `/oauth/signup?return=${encodeURIComponent((req.raw.url ?? '').split('?')[1] ?? '')}`;

  app.get('/oauth/authorize', async (req, reply) => {
    const v = validateAuthz(req.query as never);
    if (!v.ok) return reply.code(400).type('text/html').send(page('参数错误', `<h1>请求无效</h1><p class="sub">${esc(v.msg)}</p>`));
    return reply.type('text/html').send(loginPage(v.p, signupHref(req)));
  });

  app.post('/oauth/authorize', async (req, reply) => {
    const body = req.body as Record<string, string>;
    // POST 侧 method 不再回传(GET 已验),但 client/redirect/challenge 必须重验
    const v = validateAuthz({ ...body, code_challenge_method: 'S256' });
    if (!v.ok) return reply.code(400).type('text/html').send(page('参数错误', `<h1>请求无效</h1><p class="sub">${esc(v.msg)}</p>`));
    const user = deps.users.verifyPassword(body.username ?? '', body.password ?? '');
    if (!user) {
      return reply.type('text/html').send(loginPage(v.p, signupHref(req), '用户名或密码错误'));
    }
    const code = deps.oauth.issueCode({ clientId: v.p.client_id, redirectUri: v.p.redirect_uri,
      codeChallenge: v.p.code_challenge, sub: user.username });
    const dest = new URL(v.p.redirect_uri);
    dest.searchParams.set('code', code);
    if (v.p.state) dest.searchParams.set('state', v.p.state);
    return reply.code(302).header('location', dest.toString()).send();
  });

  app.get('/oauth/signup', async (req, reply) => {
    const ret = (req.query as { return?: string }).return ?? '';
    return reply.type('text/html').send(signupPage(ret));
  });

  app.post('/oauth/signup', async (req, reply) => {
    const body = req.body as Record<string, string>;
    const ret = body.return ?? '';
    if (!body.username) {
      return reply.type('text/html').send(signupPage(ret, '用户名必填,密码至少 8 位'));
    }
    // 重名检测要先于密码格式校验:哪怕新密码不合规,已存在的用户名也该先报重名
    // (而不是被密码长度错误掩盖)——见 oauth-authorize.test.ts 的 dup 用例。
    if (deps.users.get(body.username)) {
      return reply.type('text/html').send(signupPage(ret, '用户名已存在'));
    }
    if (!body.password || body.password.length < 8) {
      return reply.type('text/html').send(signupPage(ret, '用户名必填,密码至少 8 位'));
    }
    if (!deps.users.create(body.username, body.password)) {
      return reply.type('text/html').send(signupPage(ret, '用户名已存在'));
    }
    return ret
      ? reply.code(302).header('location', `/oauth/authorize?${ret}`).send()
      : reply.type('text/html').send(page('完成', '<h1>注册成功</h1><p class="sub">请回到客户端重新发起授权。</p>'));
  });

  app.post('/oauth/token', async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const err = (error: string, desc: string) =>
      reply.code(400).send({ error, error_description: desc });

    if (body.grant_type === 'authorization_code') {
      if (!body.code || !body.code_verifier || !body.client_id || !body.redirect_uri) {
        return err('invalid_request', '缺少 code/code_verifier/client_id/redirect_uri');
      }
      const rec = deps.oauth.consumeCode(body.code);
      if (!rec || rec.clientId !== body.client_id || rec.redirectUri !== body.redirect_uri
        || !verifyPkceS256(body.code_verifier, rec.codeChallenge)) {
        return err('invalid_grant', '授权码无效、过期、已用或 PKCE 校验失败');
      }
      const user = deps.users.get(rec.sub);
      if (!user) return err('invalid_grant', '用户不存在或已删除');
      return reply.header('cache-control', 'no-store').header('pragma', 'no-cache').send({
        access_token: issueToken(deps.config.jwtSecret!, user),
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_SEC,
        refresh_token: deps.oauth.issueRefresh(user.username),
      });
    }

    if (body.grant_type === 'refresh_token') {
      if (!body.refresh_token) return err('invalid_request', '缺少 refresh_token');
      const rotated = deps.oauth.rotateRefresh(body.refresh_token);
      if (rotated === 'reused' || rotated === null) {
        return err('invalid_grant', 'refresh token 无效、过期或检测到复用(已整族撤销)');
      }
      const user = deps.users.get(rotated.sub);
      if (!user) return err('invalid_grant', '用户不存在或已删除');
      return reply.header('cache-control', 'no-store').header('pragma', 'no-cache').send({
        access_token: issueToken(deps.config.jwtSecret!, user),
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_SEC,
        refresh_token: rotated.token,
      });
    }

    return err('unsupported_grant_type', '仅支持 authorization_code 与 refresh_token');
  });
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

function page(title: string, body: string): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Caliper</title>
<style>body{font-family:system-ui,sans-serif;background:#f5f5f4;display:flex;justify-content:center;padding-top:8vh}
.card{background:#fff;border:1px solid #e7e5e4;border-radius:12px;padding:32px;width:340px;box-shadow:0 1px 3px rgba(0,0,0,.06)}
h1{font-size:18px;margin:0 0 6px}p.sub{color:#78716c;font-size:13px;margin:0 0 20px}
label{display:block;font-size:13px;margin:12px 0 4px;color:#44403c}
input{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #d6d3d1;border-radius:8px;font-size:14px}
button{width:100%;margin-top:20px;padding:9px;border:0;border-radius:8px;background:#1c1917;color:#fff;font-size:14px;cursor:pointer}
.err{color:#dc2626;font-size:13px;margin-top:12px}a{color:#57534e;font-size:13px}</style></head>
<body><div class="card">${body}</div></body></html>`;
}

interface AuthzParams {
  client_id: string; redirect_uri: string; code_challenge: string;
  code_challenge_method?: string; state?: string;
}

function hidden(p: AuthzParams): string {
  return ['client_id', 'redirect_uri', 'code_challenge', 'state']
    .map((k) => `<input type="hidden" name="${k}" value="${esc((p as any)[k] ?? '')}">`).join('');
}

function loginPage(p: AuthzParams, signupHref: string, err?: string): string {
  return page('登录', `<h1>Caliper 授权</h1>
<p class="sub">客户端请求访问你的 Caliper 工程能力(几何/仿真/出图工具)。登录即表示同意授权。</p>
<form method="post" action="/oauth/authorize">${hidden(p)}
<label>用户名</label><input name="username" required autofocus>
<label>密码</label><input name="password" type="password" required>
${err ? `<div class="err">${esc(err)}</div>` : ''}
<button type="submit">登录并授权</button></form>
<p style="margin-top:16px"><a href="${esc(signupHref)}">没有账号?注册</a></p>`);
}

function signupPage(ret: string, err?: string): string {
  return page('注册', `<h1>注册 Caliper 账号</h1>
<p class="sub">创建账号后将返回授权页。</p>
<form method="post" action="/oauth/signup">
<input type="hidden" name="return" value="${esc(ret)}">
<label>用户名</label><input name="username" required autofocus>
<label>密码</label><input name="password" type="password" required minlength="8">
${err ? `<div class="err">${esc(err)}</div>` : ''}
<button type="submit">注册</button></form>`);
}
