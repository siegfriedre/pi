import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { AppError } from './safety.ts';
import type { AuthMode, CompactionConfig, Config, EsIndexMode, EsLogConfig } from './types.ts';
import { loadModelProfiles, readConfigObject } from './models.ts';
import { loadSystemPrompt } from './prompts.ts';

export const APP_ROOT = fileURLToPath(new URL('../', import.meta.url));

function normalizeBasePath(raw: unknown): string {
  const input = typeof raw === 'string' && raw.trim() ? raw.trim() : '/agent';
  if (input === '/') return '';
  if (!/^\/[A-Za-z0-9/_-]+$/.test(input) || input.includes('//')) {
    throw new AppError('CONFIG_ERROR', '挂载路径前缀 DAAS_BASE_PATH 格式无效。');
  }
  return input.replace(/\/$/, '');
}

function parseEmbedOrigins(local: Record<string, unknown>, env: NodeJS.ProcessEnv): string[] {
  const rawEnv = env.DAAS_EMBED_ORIGINS ?? env.DAAS_EMBED_ORIGIN;
  const items: string[] = [];
  if (typeof rawEnv === 'string') {
    for (const part of rawEnv.split(',')) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  } else if (Array.isArray(local.embedOrigins)) {
    for (const item of local.embedOrigins) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new AppError('CONFIG_ERROR', '跨源嵌入白名单 settings.embedOrigins 必须为非空地址数组。');
      }
      items.push(item.trim());
    }
  } else if (typeof local.embedOrigins === 'string') {
    for (const part of local.embedOrigins.split(',')) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  if (items.length > 20) {
    throw new AppError('CONFIG_ERROR', '跨源嵌入白名单 DAAS_EMBED_ORIGINS 最多允许 20 个地址。');
  }
  const out = new Set<string>();
  for (const item of items) {
    try {
      const url = new URL(item);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
        throw new Error('invalid');
      }
      out.add(url.origin);
    } catch {
      throw new AppError('CONFIG_ERROR', '跨源嵌入白名单 DAAS_EMBED_ORIGINS 必须为不含路径、凭据或通配符的 HTTP(S) Origin。');
    }
  }
  return [...out];
}

function parseCompactionConfig(local: Record<string, unknown>, env: NodeJS.ProcessEnv): CompactionConfig {
  const raw = (local.compaction && typeof local.compaction === 'object' && !Array.isArray(local.compaction))
    ? (local.compaction as Record<string, unknown>)
    : {};
  const enabled = (env.DAAS_COMPACTION_ENABLED ?? String(raw.enabled ?? '1')) !== '0';
  const triggerBytes = Number(env.DAAS_COMPACTION_TRIGGER_BYTES ?? raw.triggerBytes ?? 512000); // default 500KB
  const triggerTokens = Number(env.DAAS_COMPACTION_TRIGGER_TOKENS ?? raw.triggerTokens ?? 64000);
  const keepRecentMessages = Number(env.DAAS_COMPACTION_KEEP_RECENT ?? raw.keepRecentMessages ?? 6);
  if (!Number.isSafeInteger(triggerBytes) || triggerBytes < 1024 || triggerBytes > 50 * 1024 * 1024) {
    throw new AppError('CONFIG_ERROR', '上下文压缩字节阈值 compaction.triggerBytes 配置无效。');
  }
  if (!Number.isSafeInteger(triggerTokens) || triggerTokens < 256 || triggerTokens > 1000000) {
    throw new AppError('CONFIG_ERROR', '上下文压缩 Token 阈值 compaction.triggerTokens 配置无效。');
  }
  if (!Number.isSafeInteger(keepRecentMessages) || keepRecentMessages < 2 || keepRecentMessages > 40) {
    throw new AppError('CONFIG_ERROR', '上下文压缩保留条数 compaction.keepRecentMessages 必须位于 2—40。');
  }
  return { enabled, triggerBytes, triggerTokens, keepRecentMessages };
}

function parseEsLogConfig(local: Record<string, unknown>, env: NodeJS.ProcessEnv): EsLogConfig | undefined {
  const raw = (local.esLog && typeof local.esLog === 'object' && !Array.isArray(local.esLog))
    ? (local.esLog as Record<string, unknown>)
    : {};

  if (raw.password !== undefined || raw.apiKey !== undefined) {
    throw new AppError('CONFIG_ERROR', 'ES 密码或 API Key 禁止写入 settings.json，请通过环境变量 DAAS_ES_PASSWORD / DAAS_ES_API_KEY 注入。');
  }

  const enabledRaw = env.DAAS_ES_ENABLED ?? (raw.enabled !== undefined ? String(raw.enabled) : undefined);
  const url = String(env.DAAS_ES_URL ?? raw.url ?? '').trim().replace(/\/$/, '');
  const enabled = enabledRaw !== undefined
    ? !['0', 'false', 'off', 'no'].includes(enabledRaw.trim().toLowerCase())
    : Boolean(url);

  if (!enabled) return undefined;
  if (!url) {
    throw new AppError('CONFIG_ERROR', '已启用 ES 日志（esLog.enabled / DAAS_ES_ENABLED），但未配置 ES 地址（esLog.url 或 DAAS_ES_URL）。');
  }
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('invalid');
    }
  } catch {
    throw new AppError('CONFIG_ERROR', 'ES 地址 esLog.url / DAAS_ES_URL 必须是不含凭据、查询或片段的 HTTP(S) 地址。');
  }

  const indexPrefix = String(env.DAAS_ES_INDEX ?? raw.indexPrefix ?? 'daas-agent-chat').trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,120}$/.test(indexPrefix)) {
    throw new AppError('CONFIG_ERROR', 'ES 索引名 indexPrefix / DAAS_ES_INDEX 必须符合小写字母/数字/._- 规范。');
  }

  const indexMode = String(env.DAAS_ES_INDEX_MODE ?? raw.indexMode ?? 'static').trim() as EsIndexMode;
  if (!['static', 'monthly', 'daily'].includes(indexMode)) {
    throw new AppError('CONFIG_ERROR', 'ES 索引模式 indexMode / DAAS_ES_INDEX_MODE 仅支持 static / monthly / daily。');
  }

  const username = String(env.DAAS_ES_USERNAME ?? raw.username ?? '').trim() || undefined;
  const password = env.DAAS_ES_PASSWORD?.trim() || undefined;
  const apiKey = env.DAAS_ES_API_KEY?.trim() || undefined;

  const flushIntervalMs = Number(env.DAAS_ES_FLUSH_INTERVAL_MS ?? raw.flushIntervalMs ?? 3000);
  const batchSize = Number(env.DAAS_ES_BATCH_SIZE ?? raw.batchSize ?? 20);
  const maxQueueSize = Number(env.DAAS_ES_MAX_QUEUE_SIZE ?? raw.maxQueueSize ?? 500);
  const timeoutMs = Number(env.DAAS_ES_TIMEOUT_MS ?? raw.timeoutMs ?? 3000);

  if (!Number.isSafeInteger(flushIntervalMs) || flushIntervalMs < 200 || flushIntervalMs > 60000) {
    throw new AppError('CONFIG_ERROR', 'ES 批量刷盘间隔 flushIntervalMs 必须位于 200—60000 毫秒。');
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 200) {
    throw new AppError('CONFIG_ERROR', 'ES 批量条数 batchSize 必须位于 1—200。');
  }
  if (!Number.isSafeInteger(maxQueueSize) || maxQueueSize < 10 || maxQueueSize > 10000) {
    throw new AppError('CONFIG_ERROR', 'ES 内存队列上限 maxQueueSize 必须位于 10—10000。');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 15000) {
    throw new AppError('CONFIG_ERROR', 'ES 单次写入超时 timeoutMs 必须位于 500—15000 毫秒。');
  }

  return {
    enabled: true,
    url,
    indexPrefix,
    indexMode,
    username,
    password,
    apiKey,
    flushIntervalMs,
    batchSize,
    maxQueueSize,
    timeoutMs,
    circuitBreakerThreshold: 3,
    circuitBreakerCooldownMs: 30000,
  };
}

export async function loadConfig(env = process.env, args = process.argv, root = APP_ROOT): Promise<Config> {
  const local = (await readConfigObject(resolve(root, '.daas/settings.json'), 'settings.json', true)) ?? {};
  const demo = args.includes('--demo') || env.DAAS_DEMO === '1';
  const mockPlatform = demo || args.includes('--mock-platform') || env.DAAS_MOCK_PLATFORM === '1';
  const port = Number(env.DAAS_PORT ?? 3210);
  const host = env.DAAS_HOST ?? '127.0.0.1';
  const origin = env.DAAS_PUBLIC_ORIGIN ?? `http://localhost:${port}`;

  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new AppError('CONFIG_ERROR', '端口配置无效。');
  if ((demo || mockPlatform) && !['127.0.0.1', '::1', 'localhost'].includes(host) && env.DAAS_ALLOW_DEMO_NETWORK !== '1') {
    throw new AppError('CONFIG_ERROR', '演示/模拟平台模式默认仅允许本机访问；开放网络必须明确设置 DAAS_ALLOW_DEMO_NETWORK=1。');
  }

  const basePath = normalizeBasePath(env.DAAS_BASE_PATH ?? local.basePath ?? '/agent');
  const embedOrigins = parseEmbedOrigins(local, env);
  const widgetEnabled = (env.DAAS_WIDGET_ENABLED ?? String(local.widgetEnabled ?? '1')) !== '0';
  const enablePageContext = (env.DAAS_ENABLE_PAGE_CONTEXT ?? String(local.enablePageContext ?? '1')) !== '0';

  const requestedAuth = (env.DAAS_AUTH_MODE ?? local.authMode ?? (mockPlatform ? 'mock-platform' : 'cookie-bff')) as AuthMode;
  if (!['cookie-bff', 'gateway-hmac', 'mock-platform'].includes(requestedAuth)) {
    throw new AppError('CONFIG_ERROR', '鉴权模式 DAAS_AUTH_MODE 无效。');
  }
  if (requestedAuth === 'mock-platform' && !mockPlatform) {
    throw new AppError('CONFIG_ERROR', '正式环境不允许启用 mock-platform 鉴权模式。');
  }

  const cookieName = String(env.DAAS_AUTH_COOKIE ?? local.cookieName ?? 'id_token').trim();
  const spaceHeaderName = String(env.DAAS_SPACE_HEADER ?? local.spaceHeaderName ?? 'spaceId').trim();
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(cookieName) || !/^[A-Za-z0-9_-]{1,64}$/.test(spaceHeaderName)) {
    throw new AppError('CONFIG_ERROR', 'Cookie 名称或 spaceId 头名称配置无效。');
  }

  const authVerifyUrl = String(env.DAAS_AUTH_VERIFY_URL ?? local.authVerifyUrl ?? '').trim();
  const jwtHs256Secret = env.DAAS_JWT_HS256_SECRET?.trim() || undefined;
  const gatewaySecret = env.DAAS_APPROVAL_SECRET ?? env.DAAS_GATEWAY_SECRET ?? (mockPlatform ? 'local-mock-stateless-approval-secret-0123456789' : '');
  const authCacheTtlMs = Number(env.DAAS_AUTH_CACHE_TTL_MS ?? local.authCacheTtlMs ?? 45000);

  if (!demo && !mockPlatform) {
    if (!env.DAAS_PUBLIC_ORIGIN) {
      throw new AppError('CONFIG_ERROR', '正式模式需要配置 DAAS_PUBLIC_ORIGIN；不会自动降级为演示。');
    }
    if (requestedAuth === 'gateway-hmac' && gatewaySecret.length < 32) {
      throw new AppError('CONFIG_ERROR', 'gateway-hmac 模式需要至少 32 字符的 DAAS_GATEWAY_SECRET。');
    }
    if (requestedAuth === 'cookie-bff' && !authVerifyUrl && !jwtHs256Secret) {
      throw new AppError('CONFIG_ERROR', 'cookie-bff 正式模式需要配置 DAAS_AUTH_VERIFY_URL（Java 鉴权接口）或 DAAS_JWT_HS256_SECRET。');
    }
  }

  for (const value of [origin, env.DAAS_PLATFORM_BASE_URL ?? '', authVerifyUrl].filter(Boolean)) {
    try {
      const url = new URL(value);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
        throw new Error('invalid');
      }
    } catch {
      throw new AppError('CONFIG_ERROR', '服务地址必须是不含凭据、查询或片段的 HTTP(S) 地址。');
    }
  }

  const taskTimeoutMs = Number(env.DAAS_TASK_TIMEOUT_MS ?? local.taskTimeoutMs ?? 600000);
  if (!Number.isSafeInteger(taskTimeoutMs) || taskTimeoutMs < 5000 || taskTimeoutMs > 3600000) {
    throw new AppError('CONFIG_ERROR', '单轮对话超时 DAAS_TASK_TIMEOUT_MS 必须位于 5000—3600000 毫秒。');
  }

  const compaction = parseCompactionConfig(local, env);
  const esLog = parseEsLogConfig(local, env);
  const profiles = demo ? undefined : await loadModelProfiles(root, local, env);
  const systemPrompt = await loadSystemPrompt(root);

  return {
    demo,
    mockPlatform,
    host,
    port,
    origin: new URL(origin).origin,
    embedOrigins,
    basePath,
    root,
    widgetEnabled,
    enablePageContext,
    authMode: requestedAuth,
    cookieName,
    spaceHeaderName,
    authVerifyUrl,
    authCacheTtlMs,
    jwtHs256Secret,
    gatewaySecret,
    compaction,
    esLog,
    modelProfile: profiles?.default,
    systemPrompt,
    maxTurns: 18,
    taskTimeoutMs,
    platformBase: (env.DAAS_PLATFORM_BASE_URL ?? '').replace(/\/$/, ''),
  };
}
