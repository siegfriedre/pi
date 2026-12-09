import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import register from '../.daas/index.ts';
import { authenticateRequest } from './adapters/auth.ts';
import { EsLogger } from './es-logger.ts';
import { KnowledgeBase } from './knowledge.ts';
import { handleMockDaasApi } from './mock-daas.ts';
import { confirmStatelessApproval, Registry } from './registry.ts';
import { runStatelessChatTurn } from './runtime.ts';
import { AppError, authorizeSpace, escapeHtml, now, publicError, sanitizePageContext, validateCsrf } from './safety.ts';
import { LocalAuthCache } from './store.ts';
import type { AuthCache } from './storage/types.ts';
import type { Config, HistoryMessage } from './types.ts';

const WIDGET_STATIC: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

function setSecurityHeaders(res: ServerResponse, config: Config): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (config.embedOrigins.length === 0) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const frameAncestors = config.embedOrigins.length > 0
    ? `'self' ${config.embedOrigins.join(' ')}`
    : "'self'";
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors ${frameAncestors}`,
  );
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new AppError('CONTENT_TYPE', '请求需要 application/json 内容。', 415);
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new AppError('BODY_TOO_LARGE', '请求上下文体积过大，请新建对话或缩小内容。', 413);
    chunks.push(chunk);
  }
  let value: unknown;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError('INVALID_JSON', '请求 JSON 格式无效。');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('INVALID_JSON', '请求体必须是 JSON 对象。');
  }
  return value as Record<string, unknown>;
}

function exactKeys(input: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(input).some(k => !keys.includes(k))) {
    throw new AppError('INVALID_ARGUMENTS', '请求包含未允许的额外字段。');
  }
}

function sanitizeHistory(raw: unknown): HistoryMessage[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 200) throw new AppError('INVALID_ARGUMENTS', '历史消息列表格式无效或超出条数限制。');
  return raw.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new AppError('INVALID_ARGUMENTS', '历史消息项无效。');
    const obj = item as Record<string, unknown>;
    if (obj.role !== 'user' && obj.role !== 'assistant') throw new AppError('INVALID_ARGUMENTS', '历史消息 role 仅支持 user/assistant。');
    if (typeof obj.text !== 'string' || obj.text.length > 50000) throw new AppError('INVALID_ARGUMENTS', '历史消息内容无效或过长。');
    return {
      role: obj.role,
      text: obj.text,
      ...(typeof obj.time === 'string' ? { time: obj.time.slice(0, 40) } : {}),
    };
  });
}

function stripBasePath(pathname: string, basePath: string): string {
  if (!basePath) return pathname;
  if (pathname === basePath) return '/';
  if (pathname.startsWith(`${basePath}/`)) return pathname.slice(basePath.length);
  return pathname;
}

export interface ApplicationDeps {
  authCache?: AuthCache;
}

export async function createApplication(config: Config, deps?: ApplicationDeps) {
  const registry = new Registry();
  register(registry);
  registry.seal();

  const kb = new KnowledgeBase(config.root);
  await kb.load();

  const authCache: AuthCache = deps?.authCache ?? new LocalAuthCache();
  const esLogger = new EsLogger(config.esLog);
  const activeControllers = new Set<AbortController>();

  const server = createServer(async (req, res) => {
    setSecurityHeaders(res, config);
    try {
      const url = new URL(req.url ?? '/', config.origin);
      const rawPath = url.pathname;

      if (config.demo || config.mockPlatform) {
        if (req.method === 'GET' && (rawPath === '/mock-daas' || rawPath === '/mock-daas/')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(await readFile(resolve(config.root, 'public', 'mock-daas.html')));
          return;
        }
        if (req.method === 'GET' && rawPath === '/mock-daas.js') {
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          res.end(await readFile(resolve(config.root, 'public', 'mock-daas.js')));
          return;
        }
        if (req.method === 'GET' && rawPath === '/mock-daas.css') {
          res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
          res.end(await readFile(resolve(config.root, 'public', 'mock-daas.css')));
          return;
        }
        if (rawPath.startsWith('/mock-daas/api/')) {
          const subPath = rawPath.slice('/mock-daas'.length);
          const bodyObj = req.method === 'POST' ? await readJsonBody(req, 64000) : undefined;
          const mockOut = handleMockDaasApi(req.method ?? 'GET', subPath, url.searchParams, bodyObj, req.headers as Record<string, string | undefined>);
          json(res, mockOut.status, mockOut.body);
          return;
        }
      }

      const path = stripBasePath(rawPath, config.basePath);

      if (req.method === 'GET' && path === '/healthz') {
        json(res, 200, {
          status: 'ok',
          product: 'DaaS Agent',
          stateless: true,
          demo: config.demo,
          widgetEnabled: config.widgetEnabled,
          docsLoaded: kb.docs.size,
          apisLoaded: kb.apis.size,
        });
        return;
      }

      if (req.method === 'GET' && path === '/loader.js') {
        if (!config.widgetEnabled) {
          res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
          res.end('/* DaaS Agent widget is disabled by administrator configuration (DAAS_WIDGET_ENABLED=0). */\n');
          return;
        }
        const rawLoader = await readFile(resolve(config.root, 'public', 'loader.js'), 'utf8');
        const runtimeCfg = JSON.stringify({
          agentOrigin: config.origin,
          basePath: config.basePath || '',
          enablePageContext: config.enablePageContext,
          cookieName: config.cookieName,
          spaceHeaderName: config.spaceHeaderName,
        });
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(`const __DAAS_LOADER_CONFIG__ = ${runtimeCfg};\n${rawLoader}`);
        return;
      }

      if (req.method === 'GET' && Object.hasOwn(WIDGET_STATIC, path)) {
        const [file, contentType] = WIDGET_STATIC[path];
        res.writeHead(200, { 'Content-Type': contentType });
        if (path === '/') {
          const rawHtml = await readFile(resolve(config.root, 'public', file), 'utf8');
          const metaPayload = escapeHtml(JSON.stringify({
            embedOrigins: config.embedOrigins,
            cookieName: config.cookieName,
            spaceHeaderName: config.spaceHeaderName,
          }));
          const metaTag = `<meta name="daas-runtime-config" content="${metaPayload}">`;
          const injected = rawHtml.includes('</head>')
            ? rawHtml.replace('</head>', `  ${metaTag}\n</head>`)
            : `${metaTag}\n${rawHtml}`;
          res.end(injected);
          return;
        }
        res.end(await readFile(resolve(config.root, 'public', file)));
        return;
      }

      if (!path.startsWith('/api/')) throw new AppError('NOT_FOUND', '资源不存在。', 404);

      const principal = await authenticateRequest(req, config, authCache);
      const quotaKey = `${principal.tenant}:${principal.sub}`;
      if (!(await authCache.checkRateLimit(quotaKey, 240))) {
        throw new AppError('RATE_LIMIT', '请求过于频繁，请稍后重试。', 429);
      }

      if (req.method !== 'GET') {
        if (req.method !== 'POST') throw new AppError('METHOD_NOT_ALLOWED', '此接口不支持该请求方法。', 405);
        validateCsrf(req, config);
      }

      // 1. Auth & Widget Bootstrap
      if (req.method === 'GET' && path === '/api/bootstrap') {
        json(res, 200, {
          product: 'DaaS Agent',
          stateless: true,
          demo: config.demo,
          mockPlatform: config.mockPlatform,
          enablePageContext: config.enablePageContext,
          compaction: config.compaction,
          user: {
            name: principal.name,
            currentSpaceId: principal.spaceId ?? principal.spaces[0]?.id ?? '',
            spaces: principal.spaces,
          },
          knowledge: { docs: kb.docs.size, apis: kb.apis.size },
        });
        return;
      }

      // 2. Single-Request Stateless Streaming Chat (`POST /api/chat/stream`)
      if (req.method === 'POST' && path === '/api/chat/stream') {
        const input = await readJsonBody(req, Math.max(2 * 1024 * 1024, config.compaction.triggerBytes * 2));
        exactKeys(input, ['prompt', 'space', 'sessionId', 'history', 'summary', 'pageContext']);
        if (typeof input.prompt !== 'string') throw new AppError('INVALID_ARGUMENTS', '消息内容 prompt 必须是字符串。');
        const space = String(input.space ?? principal.spaceId ?? '').trim();
        authorizeSpace(principal, space);
        const sessionId = input.sessionId !== undefined && input.sessionId !== null ? String(input.sessionId).trim() : '';
        if (sessionId.length > 120 || /[\r\n\0]/.test(sessionId)) {
          throw new AppError('INVALID_ARGUMENTS', 'sessionId 格式无效。');
        }
        const history = sanitizeHistory(input.history);
        const summary = input.summary !== undefined && input.summary !== null ? String(input.summary).slice(0, 12000) : undefined;
        const pageContext = sanitizePageContext(input.pageContext);

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });

        const controller = new AbortController();
        activeControllers.add(controller);
        // Client disconnecting (`fetchController.abort()`) immediately aborts Pi on THIS exact Pod!
        res.on('close', () => {
          if (!res.writableEnded) controller.abort();
        });

        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(': ping\n\n');
        }, 15000);

        const emit = (event: unknown) => {
          if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
        };

        try {
          await runStatelessChatTurn(
            registry,
            kb,
            config,
            authCache,
            principal,
            { space, sessionId: sessionId || undefined, prompt: input.prompt, history, summary, pageContext },
            controller.signal,
            emit,
            esLogger,
          );
        } finally {
          clearInterval(heartbeat);
          activeControllers.delete(controller);
          if (!res.writableEnded) res.end();
        }
        return;
      }

      // 3. Stateless HMAC-Verified Write Approval Execution
      if (req.method === 'POST' && path === '/api/approvals/confirm') {
        const input = await readJsonBody(req, 64000);
        exactKeys(input, ['token', 'accept']);
        if (typeof input.token !== 'string' || typeof input.accept !== 'boolean') {
          throw new AppError('INVALID_ARGUMENTS', '确认参数 token/accept 无效。');
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 60000);
        try {
          const result = await confirmStatelessApproval(kb, config, principal, authCache, input.token, input.accept, controller.signal);
          esLogger.recordApprovalConfirm({
            approvalId: result.id,
            apiId: result.apiId,
            userId: principal.sub,
            userName: principal.name,
            spaceId: result.space,
            accept: input.accept,
            state: result.state,
          });
          json(res, 200, result);
        } finally {
          clearTimeout(timer);
        }
        return;
      }

      // 4. Stateless Feedback Audit Event (stdout JSON + optional async ES Bulk log correlated via sessionId/turnId)
      if (req.method === 'POST' && path === '/api/feedback') {
        const input = await readJsonBody(req, 16000);
        exactKeys(input, ['space', 'rating', 'comment', 'turnId', 'sessionId']);
        if (input.rating !== 'up' && input.rating !== 'down') {
          throw new AppError('INVALID_ARGUMENTS', 'rating 必须为 up 或 down。');
        }
        const turnId = input.turnId !== undefined && input.turnId !== null ? String(input.turnId).trim() : '';
        if (turnId.length > 120 || /[\r\n\0]/.test(turnId)) {
          throw new AppError('INVALID_ARGUMENTS', 'turnId 格式无效。');
        }
        const sessionId = input.sessionId !== undefined && input.sessionId !== null ? String(input.sessionId).trim() : '';
        if (sessionId.length > 120 || /[\r\n\0]/.test(sessionId)) {
          throw new AppError('INVALID_ARGUMENTS', 'sessionId 格式无效。');
        }
        const space = String(input.space ?? principal.spaceId ?? '').trim();
        authorizeSpace(principal, space);
        const comment = input.comment ? String(input.comment).slice(0, 500) : undefined;
        console.log(JSON.stringify({
          event: 'daas_agent_feedback',
          sessionId: sessionId || undefined,
          turnId: turnId || undefined,
          user: principal.sub,
          space,
          rating: input.rating,
          comment,
          time: now(),
        }));
        esLogger.recordFeedback({
          sessionId: sessionId || undefined,
          turnId: turnId || undefined,
          userId: principal.sub,
          userName: principal.name,
          spaceId: space,
          rating: input.rating,
          comment,
        });
        json(res, 200, { status: 'recorded', rating: input.rating });
        return;
      }

      throw new AppError('NOT_FOUND', '接口不存在。', 404);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      json(res, error instanceof AppError ? error.status : 500, { error: publicError(error) });
    }
  });

  server.requestTimeout = 0; // Allow long streaming SSE responses; per-turn timeout is enforced by taskTimeoutMs
  server.headersTimeout = 15000;
  server.keepAliveTimeout = 5000;
  server.maxHeadersCount = 64;

  const shutdown = () => {
    for (const c of activeControllers) c.abort();
    activeControllers.clear();
    void esLogger.close(2000);
  };
  server.on('close', shutdown);

  return { server, authCache, registry, kb, esLogger, runtime: { shutdown } };
}
