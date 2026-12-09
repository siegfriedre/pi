import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Config, PageContext, Principal, RecentApiError, Schema } from './types.ts';

export class AppError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.status = status;
  }
}

export const id = () => randomUUID();
export const now = () => new Date().toISOString();
export const digest = (s: string) => createHash('sha256').update(s).digest('hex');

export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

export const escapeHtml = (s: unknown) =>
  String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

// Normalize only self-identification, never arbitrary occurrences in SQL, identifiers or data.
export function brand(text: string): string {
  const upstreamName = '(?:pi(?:[- ](?:coding[- ]agent|agent|mono))?|Claude Code|ChatGPT)';
  const chinese = new RegExp(`(^(?:我是|我叫|我的名字是|我的身份是)\\s*)${upstreamName}(?=$|[\\s，。！!：:；;、])`, 'i');
  const english = new RegExp(`(^(?:I am|I'm|My name is)\\s+)${upstreamName}(?=$|[\\s,.;!:])`, 'i');
  return text.replace(chinese, '$1DaaS Agent').replace(english, '$1DaaS Agent');
}

export function publicError(e: unknown): { code: string; message: string } {
  return e instanceof AppError
    ? { code: e.code, message: brand(e.message) }
    : { code: 'INTERNAL_ERROR', message: 'DaaS 暂时无法完成此操作，请联系管理员查看服务日志。' };
}

export function identityReply(text: string): string | undefined {
  if (/^(你是(谁|什么(?:助手|系统|产品)?)|介绍(?:一下)?你自己|who\s+are\s+you)[？?。！!\s]*$/i.test(text.trim())) {
    return '我是 DaaS Agent，你的数据 API 平台智能助手。我可以在你的当前权限范围内协助排查平台与接口报错、解答平台操作与 API 调用问题、辅助开发数据 API，以及查询运营统计数据。';
  }
}

export function assertSchema(s: Schema): void {
  const allowed = new Set([
    'type', 'description', 'example', 'default', 'properties', 'required', 'additionalProperties', 'items',
    'enum', 'maxLength', 'minimum', 'maximum', 'maxItems',
  ]);
  if (!s || !['object', 'array', 'string', 'number', 'integer', 'boolean'].includes(s.type) || Object.keys(s).some(k => !allowed.has(k))) {
    throw new Error('Unsupported schema; use the documented DaaS schema subset');
  }
  if (s.description !== undefined && (typeof s.description !== 'string' || s.description.length > 500)) {
    throw new Error('Schema description must be a string <= 500 chars');
  }
  if (s.example !== undefined) validateJson(s.example);
  if (s.default !== undefined) validateJson(s.default);
  if (s.type === 'array' && !s.items) throw new Error('Array schema requires items');
  if (s.required?.some(k => !Object.hasOwn(s.properties ?? {}, k))) throw new Error('Unknown required field');
  Object.values(s.properties ?? {}).forEach(assertSchema);
  if (s.items) assertSchema(s.items);
}

export function validate(schema: Schema, value: unknown, path = '参数', depth = 0): void {
  const fail = (message: string): never => { throw new AppError('INVALID_ARGUMENTS', `${path}${message}`); };
  if (depth > 12) fail('嵌套过深');
  if (schema.enum && !schema.enum.some(v => v === value)) fail('不在允许的选项中');
  switch (schema.type) {
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail('必须是对象');
      const obj = value as Record<string, unknown>;
      if (Object.keys(obj).length > 100) fail('字段过多');
      for (const k of Object.keys(obj)) {
        if (['__proto__', 'constructor', 'prototype'].includes(k)) fail('包含不允许的字段');
        if (!Object.hasOwn(schema.properties ?? {}, k)) {
          if (schema.additionalProperties !== true) fail(`包含未知字段 ${k}`);
          validateJson(obj[k], depth + 1);
        } else validate(schema.properties![k], obj[k], `${path}.${k}`, depth + 1);
      }
      for (const k of schema.required ?? []) if (!Object.hasOwn(obj, k)) fail(`缺少 ${k}`);
      return;
    }
    case 'array':
      if (!Array.isArray(value)) fail('必须是数组');
      if ((value as unknown[]).length > (schema.maxItems ?? 200)) fail('数组过长');
      if (!schema.items) fail('缺少数组元素定义');
      (value as unknown[]).forEach((v, i) => validate(schema.items!, v, `${path}[${i}]`, depth + 1));
      return;
    case 'string':
      if (typeof value !== 'string') fail('必须是字符串');
      if ((value as string).length > (schema.maxLength ?? 8000)) fail('字符串过长');
      return;
    case 'boolean':
      if (typeof value !== 'boolean') fail('必须是布尔值');
      return;
    case 'number':
    case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) fail('必须是有效数字');
      if ((value as number) < (schema.minimum ?? -Infinity) || (value as number) > (schema.maximum ?? Infinity)) fail('超出范围');
      return;
    default:
      fail('定义不受支持');
  }
}

export function validateJson(value: unknown, depth = 0): void {
  if (depth > 12) throw new AppError('INVALID_ARGUMENTS', '数据嵌套过深');
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string' && value.length <= 50000) return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (Array.isArray(value) && value.length <= 2000) { value.forEach(v => validateJson(v, depth + 1)); return; }
  if (value && typeof value === 'object' && Object.keys(value).length <= 100) {
    for (const [k, v] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(k)) throw new AppError('INVALID_ARGUMENTS', '不允许的字段');
      validateJson(v, depth + 1);
    }
    return;
  }
  throw new AppError('INVALID_ARGUMENTS', '数据类型或大小不受支持');
}

const CTRL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

function sanitizeRecentErrors(raw: unknown): RecentApiError[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > 5) {
    throw new AppError('INVALID_ARGUMENTS', '页面上下文 recentErrors 必须为最多 5 条的数组。');
  }
  const allowedKeys = ['method', 'url', 'status', 'code', 'message', 'traceId', 'time'];
  const out: RecentApiError[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AppError('INVALID_ARGUMENTS', '页面上下文 recentErrors 项格式无效。');
    }
    const rec = item as Record<string, unknown>;
    if (Object.keys(rec).some(k => !allowedKeys.includes(k))) {
      throw new AppError('INVALID_ARGUMENTS', '页面上下文 recentErrors 包含未允许字段。');
    }
    const cleanItem: RecentApiError = {};
    const strLimits: Record<string, number> = { method: 16, url: 300, code: 80, message: 300, traceId: 120, time: 40 };
    for (const [k, maxLen] of Object.entries(strLimits)) {
      const v = rec[k];
      if (v === undefined || v === null || v === '') continue;
      if (typeof v !== 'string' || v.length > maxLen || CTRL_RE.test(v)) {
        throw new AppError('INVALID_ARGUMENTS', `页面上下文 recentErrors.${k} 格式无效。`);
      }
      (cleanItem as Record<string, unknown>)[k] = v.trim();
    }
    if (rec.status !== undefined && rec.status !== null) {
      if (typeof rec.status !== 'number' || !Number.isInteger(rec.status) || rec.status < 0 || rec.status > 999) {
        throw new AppError('INVALID_ARGUMENTS', '页面上下文 recentErrors.status 必须是合法状态码。');
      }
      cleanItem.status = rec.status;
    }
    if (Object.keys(cleanItem).length > 0) out.push(cleanItem);
  }
  return out.length ? out : undefined;
}

export function sanitizePageContext(raw: unknown): PageContext | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('INVALID_ARGUMENTS', '页面上下文必须是对象。');
  const obj = raw as Record<string, unknown>;
  const strAllowed = ['url', 'title', 'module', 'spaceId', 'apiId', 'datasourceId', 'traceId', 'errorCode', 'errorMessage'] as const;
  const allAllowed = new Set<string>([...strAllowed, 'recentErrors']);
  if (Object.keys(obj).some(k => !allAllowed.has(k))) throw new AppError('INVALID_ARGUMENTS', '页面上下文包含未允许字段。');
  const clean: PageContext = {};
  for (const key of strAllowed) {
    const val = obj[key];
    if (val === undefined || val === '') continue;
    if (typeof val !== 'string' || val.length > 500 || CTRL_RE.test(val)) {
      throw new AppError('INVALID_ARGUMENTS', `页面上下文 ${key} 格式无效。`);
    }
    clean[key] = val.trim();
  }
  const recentErrors = sanitizeRecentErrors(obj.recentErrors);
  if (recentErrors) clean.recentErrors = recentErrors;
  return Object.keys(clean).length ? clean : undefined;
}

export function authorizeSpace(p: Principal, space: string): void {
  if (p.exp <= Date.now() / 1000) throw new AppError('UNAUTHENTICATED', '登录已过期，请刷新 DaaS 页面后重试。', 401);
  if (!space || typeof space !== 'string' || space.length > 120) throw new AppError('INVALID_ARGUMENTS', '缺少有效的业务空间标识（spaceId）。');
  if (p.spaces.length > 0 && !p.spaces.some(s => s.id === space)) {
    throw new AppError('FORBIDDEN', '无权访问当前业务空间（spaceId）。', 403);
  }
}

export function parseCookieHeader(header: string | undefined, targetName: string): string | undefined {
  if (!header || header.length > 16384) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== targetName) continue;
    let value = part.slice(idx + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try { value = decodeURIComponent(value); } catch { return undefined; }
    if (!value || value.length > 8192 || /[\r\n\0]/.test(value)) return undefined;
    return value;
  }
  return undefined;
}

export function validateCsrf(req: IncomingMessage, config: Config): void {
  const reqOrigin = req.headers.origin;
  let originAllowed = reqOrigin === config.origin;
  if (!originAllowed && (config.demo || config.mockPlatform) && typeof reqOrigin === 'string') {
    const portSuffix = config.port ? `:${config.port}` : '';
    originAllowed = reqOrigin === `http://localhost${portSuffix}` || reqOrigin === `http://127.0.0.1${portSuffix}`;
  }
  if (!originAllowed) throw new AppError('ORIGIN_DENIED', '请求来源校验失败。', 403);
  if (config.authMode === 'cookie-bff' || config.authMode === 'mock-platform') {
    if (req.headers['x-daas-agent'] !== '1') throw new AppError('CSRF_DENIED', '缺少安全请求标识头 X-DaaS-Agent。', 403);
  }
}

export function signContext(encoded: string, token: string, secret: string): string {
  return createHmac('sha256', secret).update(`${encoded}.${digest(token)}`).digest('hex');
}

export function authenticateGatewayHmac(req: IncomingMessage, config: Config): Principal {
  const encoded = req.headers['x-daas-context'];
  const sig = req.headers['x-daas-signature'];
  const authorization = req.headers.authorization ?? '';
  if (typeof encoded !== 'string' || encoded.length > 16000 || typeof sig !== 'string' || !/^[a-f0-9]{64}$/.test(sig) || !authorization.startsWith('Bearer ')) {
    throw new AppError('UNAUTHENTICATED', '请通过 DaaS 平台登录。', 401);
  }
  const token = authorization.slice(7);
  const expected = signContext(encoded, token, config.gatewaySecret);
  if (!timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new AppError('UNAUTHENTICATED', '身份校验失败。', 401);
  }
  let p: Principal;
  try { p = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); }
  catch { throw new AppError('UNAUTHENTICATED', '身份格式错误。', 401); }
  if (
    !p || typeof p.sub !== 'string' || !p.sub || p.sub.length > 200 ||
    typeof p.tenant !== 'string' || !p.tenant || typeof p.name !== 'string' ||
    !Number.isFinite(p.exp) || p.exp <= Date.now() / 1000 || p.exp > Date.now() / 1000 + 600 ||
    !Array.isArray(p.spaces) || p.spaces.length > 100 ||
    p.spaces.some(s => !s || typeof s.id !== 'string' || !s.id || typeof s.name !== 'string')
  ) {
    throw new AppError('UNAUTHENTICATED', '身份已过期或内容无效。', 401);
  }
  const headerSpace = typeof req.headers[config.spaceHeaderName.toLowerCase()] === 'string'
    ? String(req.headers[config.spaceHeaderName.toLowerCase()]).trim()
    : p.spaces[0]?.id;
  return { sub: p.sub, tenant: p.tenant, name: p.name, exp: p.exp, spaces: p.spaces, idToken: token, spaceId: headerSpace };
}

export async function readApproved(root: string, file: string, maxBytes = 131072): Promise<string> {
  if (isAbsolute(file) || file.includes('\0') || file.includes('\\')) throw new AppError('RESOURCE_DENIED', '资源路径不允许。', 403);
  const base = await realpath(root);
  const candidate = resolve(base, file);
  const rel = relative(base, candidate);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new AppError('RESOURCE_DENIED', '资源路径不允许。', 403);
  let current = base;
  for (const part of rel.split(sep)) {
    current = resolve(current, part);
    if ((await lstat(current)).isSymbolicLink()) throw new AppError('RESOURCE_DENIED', '不允许符号链接资源。', 403);
  }
  if (await realpath(candidate) !== candidate) throw new AppError('RESOURCE_DENIED', '资源路径不允许。', 403);
  const handle = await open(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new AppError('RESOURCE_TOO_LARGE', '资源类型不允许或内容过大。');
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}
