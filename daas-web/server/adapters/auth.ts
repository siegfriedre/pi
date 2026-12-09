import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { AppError, authenticateGatewayHmac, digest, parseCookieHeader } from '../safety.ts';
import type { Config, Principal, SpaceInfo } from '../types.ts';
import type { AuthCache } from '../storage/types.ts';

/**
 * Built-in mock accounts used ONLY when `config.demo` or `config.mockPlatform` is explicitly enabled.
 * Allows end-to-end local browser testing with `/mock-daas` without connecting to real company SSO.
 */
const MOCK_ACCOUNTS: Record<string, Omit<Principal, 'exp' | 'idToken' | 'spaceId'>> = {
  'mock.jwt.zhangsan': {
    sub: 'u_zhangsan',
    tenant: 'daas-corp',
    name: '张三（数据开发）',
    spaces: [
      { id: '101', name: '订单业务空间 (101)' },
      { id: '102', name: '用户增长空间 (102)' },
    ],
  },
  'mock.jwt.lisi': {
    sub: 'u_lisi',
    tenant: 'daas-corp',
    name: '李四（仅订单空间只读）',
    spaces: [
      { id: '101', name: '订单业务空间 (101)' },
    ],
  },
};

/**
 * Replicates the DaaS frontend axios request interceptor header contract:
 *   id_token: <cookie id_token value>
 *   spaceId: <current spaceId>
 */
export function buildDaasRequestHeaders(principal: Principal, spaceId?: string): Record<string, string> {
  if (!principal.idToken) throw new AppError('UNAUTHENTICATED', '缺少用户登录凭证（id_token）。', 401);
  const headers: Record<string, string> = {
    id_token: principal.idToken,
    Accept: 'application/json',
  };
  const effectiveSpace = spaceId ?? principal.spaceId;
  if (effectiveSpace) headers.spaceId = effectiveSpace;
  return headers;
}

/**
 * Optional local HS256 JWT verification helper.
 * TODO(company-java-jwt): If your Java backend signs `id_token` with HS256/RS256 and you prefer
 * local verification instead of calling `DAAS_AUTH_VERIFY_URL`, adapt the algorithm/claim mapping here.
 */
export function verifyJwtHs256(token: string, secret: string): Principal {
  const parts = token.split('.');
  if (parts.length !== 3) throw new AppError('UNAUTHENTICATED', 'id_token JWT 格式无效。', 401);
  const [headerB64, payloadB64, sigB64] = parts;
  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    throw new AppError('UNAUTHENTICATED', 'id_token JWT 解析失败。', 401);
  }
  if (header.alg !== 'HS256') throw new AppError('UNAUTHENTICATED', '不支持的 JWT 签名算法。', 401);
  const expected = createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest();
  const actual = Buffer.from(sigB64, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new AppError('UNAUTHENTICATED', 'id_token 签名校验失败。', 401);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = typeof payload.exp === 'number' ? payload.exp : nowSec + 300;
  if (exp <= nowSec) throw new AppError('UNAUTHENTICATED', '登录已过期，请刷新 DaaS 页面。', 401);
  const sub = String(payload.sub ?? payload.userId ?? payload.uid ?? '').trim();
  if (!sub) throw new AppError('UNAUTHENTICATED', 'id_token 缺少用户标识字段。', 401);
  const tenant = String(payload.tenant ?? payload.tenantId ?? 'default').trim();
  const name = String(payload.name ?? payload.username ?? sub).trim();
  const spaces: SpaceInfo[] = Array.isArray(payload.spaces)
    ? payload.spaces
        .filter((s: unknown): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
        .map(s => ({ id: String(s.id ?? s.spaceId ?? ''), name: String(s.name ?? s.spaceName ?? s.id ?? '') }))
        .filter(s => Boolean(s.id))
    : [];
  return { sub, tenant, name, exp, spaces };
}

/**
 * Calls the DaaS Java backend auth/current-user endpoint with `id_token` + `spaceId` headers.
 * TODO(company-java-jwt): Adjust field names (`userId`, `username`, `tenantId`, `spaces`) below
 * to match your Java user-info response DTO if needed.
 */
async function verifyWithJavaBackend(config: Config, idToken: string, spaceId?: string): Promise<Principal> {
  if (!config.authVerifyUrl) {
    throw new AppError('AUTH_NOT_CONFIGURED', '尚未配置 DAAS_AUTH_VERIFY_URL 或本地 JWT 密钥。', 503);
  }
  const headers: Record<string, string> = { id_token: idToken, Accept: 'application/json' };
  if (spaceId) headers.spaceId = spaceId;
  let res: Response;
  try {
    res = await fetch(config.authVerifyUrl, {
      method: 'GET',
      redirect: 'error',
      headers,
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new AppError('AUTH_UNAVAILABLE', '无法连接 DaaS 认证服务，请稍后重试。', 502);
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    throw new AppError('UNAUTHENTICATED', '登录已过期或凭证无效，请刷新 DaaS 页面后重试。', 401);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new AppError('AUTH_UNAVAILABLE', 'DaaS 认证服务返回异常。', 502);
  }
  let raw: Record<string, unknown>;
  try {
    raw = (await res.json()) as Record<string, unknown>;
  } catch {
    throw new AppError('AUTH_FORMAT', 'DaaS 认证接口未返回有效 JSON。', 502);
  }
  // Unwrap optional Java `{ code, msg, data }` envelope if present
  const body = (raw && typeof raw.data === 'object' && raw.data !== null && !Array.isArray(raw.data))
    ? (raw.data as Record<string, unknown>)
    : raw;
  if (typeof raw.code === 'number' && raw.code !== 0 && raw.code !== 200) {
    throw new AppError('UNAUTHENTICATED', '登录态校验未通过，请刷新 DaaS 页面。', 401);
  }
  const sub = String(body.userId ?? body.sub ?? body.id ?? body.account ?? '').trim();
  if (!sub) throw new AppError('AUTH_FORMAT', 'DaaS 认证响应缺少用户 ID。', 502);
  const tenant = String(body.tenantId ?? body.tenant ?? 'default').trim();
  const name = String(body.username ?? body.nickName ?? body.name ?? sub).trim();
  const rawSpaces = Array.isArray(body.spaces) ? body.spaces : [];
  const spaces: SpaceInfo[] = rawSpaces
    .filter((s: unknown): s is Record<string, unknown> => Boolean(s && typeof s === 'object'))
    .map(s => ({ id: String(s.id ?? s.spaceId ?? ''), name: String(s.name ?? s.spaceName ?? s.id ?? '') }))
    .filter(s => Boolean(s.id));
  const exp = Math.floor(Date.now() / 1000) + Math.max(30, Math.floor(config.authCacheTtlMs / 1000));
  return { sub, tenant, name, exp, spaces };
}

function readSpaceId(req: IncomingMessage, config: Config): string | undefined {
  const rawHeader = req.headers[config.spaceHeaderName.toLowerCase()];
  const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const cookieVal = parseCookieHeader(req.headers.cookie, config.spaceHeaderName);
  const value = headerVal || cookieVal;
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || /[\r\n\0]/.test(trimmed)) {
    throw new AppError('INVALID_ARGUMENTS', '空间标识 spaceId 格式无效。', 400);
  }
  return trimmed;
}

export async function authenticateRequest(
  req: IncomingMessage,
  config: Config,
  authCache: AuthCache,
): Promise<Principal> {
  const spaceId = readSpaceId(req, config);

  if (config.authMode === 'gateway-hmac') {
    if (config.demo && !req.headers['x-daas-context']) {
      return {
        sub: 'demo-user',
        tenant: 'demo',
        name: '演示用户',
        exp: Math.floor(Date.now() / 1000) + 3600,
        spaces: [
          { id: '101', name: '订单业务空间 (101)' },
          { id: '102', name: '用户增长空间 (102)' },
        ],
        idToken: 'mock.jwt.zhangsan',
        spaceId: spaceId ?? '101',
      };
    }
    return authenticateGatewayHmac(req, config);
  }

  // Extract `id_token` from Cookie (or fallback explicit `id_token` header for API testing)
  const cookieToken = parseCookieHeader(req.headers.cookie, config.cookieName);
  const headerToken = typeof req.headers[config.cookieName.toLowerCase()] === 'string'
    ? String(req.headers[config.cookieName.toLowerCase()]).trim()
    : undefined;
  const idToken = cookieToken || headerToken;

  if (config.authMode === 'mock-platform' || config.demo) {
    const effectiveToken = idToken || (config.demo ? 'mock.jwt.zhangsan' : '');
    const account = MOCK_ACCOUNTS[effectiveToken];
    if (!account) {
      throw new AppError('UNAUTHENTICATED', '模拟登录凭证无效或已过期，请在模拟平台顶部重新选择有效账号。', 401);
    }
    return {
      ...structuredClone(account),
      exp: Math.floor(Date.now() / 1000) + 3600,
      idToken: effectiveToken,
      spaceId: spaceId ?? account.spaces[0]?.id,
    };
  }

  if (!idToken) {
    throw new AppError('UNAUTHENTICATED', `未检测到登录凭证（Cookie ${config.cookieName}），请先登录 DaaS 平台。`, 401);
  }

  const cacheKey = digest(idToken);
  const cached = await authCache.getAuth(cacheKey);
  if (cached && cached.exp > Date.now() / 1000) {
    return { ...cached, idToken, spaceId: spaceId ?? cached.spaces[0]?.id };
  }

  const verified = config.jwtHs256Secret
    ? verifyJwtHs256(idToken, config.jwtHs256Secret)
    : await verifyWithJavaBackend(config, idToken, spaceId);

  await authCache.setAuth(cacheKey, verified, config.authCacheTtlMs);
  return { ...verified, idToken, spaceId: spaceId ?? verified.spaces[0]?.id };
}

export async function invalidatePrincipalAuth(principal: Principal, authCache: AuthCache): Promise<void> {
  if (principal.idToken) {
    await authCache.deleteAuth(digest(principal.idToken));
  }
}
