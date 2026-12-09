# 改动指导：Node.js 零依赖异步直写 ES 7.6 日志（对话 / 反馈 / 写确认卡）

> **给内网 AI 的执行说明**：
> - **零新增第三方 npm 依赖**（严禁安装 `@elastic/elasticsearch` 等包），直接使用 Node >=22 原生 `fetch` 调用 ES 7.6+ 标准 `POST /_bulk`（`application/x-ndjson`，无 `_type`、无 `?refresh=` 参数）。
> - 采用 **方案 A（纯追加写 + `turnId` 关联）**，避免 ES 1 秒 `refresh_interval`、跨 Pod 顺序竞争与 `update` 404 问题。
> - **默认使用固定索引名**（`indexMode: "static"`，默认 `daas-agent-chat`，可选 `monthly` / `daily`）。
> - **安全隔离保障**：主请求链路仅同步入有界内存队列（< 0.05ms，绝不 `await` ES）；ES 宕机触发熔断冷却，队列满丢弃最旧条目防 OOM；密码/API Key **严禁写入 `settings.json`**，只从环境变量 `DAAS_ES_PASSWORD` / `DAAS_ES_API_KEY` 读取；不记录 `pod`、`tenant`、`traceId`、`id_token`、`Cookie`、`headers`。
> - 兼容 Node `--experimental-strip-types` 语法（**不要**使用 `constructor(private x)` 参数属性或 `enum`）。
> - 请严格按下方 1 个新增文件 + 6 个代码修改文件逐项实施，保留内网已有自定义逻辑。

---

## 一、推荐先在 ES 7.6（Kibana Dev Tools）初始化固定索引 Mapping

```json
PUT /daas-agent-chat
{
  "settings": {
    "number_of_shards": 3,
    "number_of_replicas": 1,
    "refresh_interval": "1s"
  },
  "mappings": {
    "properties": {
      "@timestamp": { "type": "date" },
      "eventType": { "type": "keyword" },
      "sessionId": { "type": "keyword" },
      "turnId": { "type": "keyword" },
      "approvalId": { "type": "keyword" },
      "apiId": { "type": "keyword" },
      "userId": { "type": "keyword" },
      "userName": { "type": "keyword" },
      "spaceId": { "type": "keyword" },
      "modelId": { "type": "keyword" },
      "prompt": { "type": "text" },
      "replyText": { "type": "text" },
      "comment": { "type": "text" },
      "tools": { "type": "keyword" },
      "historyCount": { "type": "integer" },
      "compacted": { "type": "boolean" },
      "durationMs": { "type": "integer" },
      "status": { "type": "keyword" },
      "errorCode": { "type": "keyword" },
      "rating": { "type": "keyword" },
      "accept": { "type": "boolean" },
      "state": { "type": "keyword" }
    }
  }
}
```

---

## 二、新增文件：`daas-web/server/es-logger.ts`

新建文件 `daas-web/server/es-logger.ts`，完整写入以下内容：

```ts
import type { EsIndexMode, EsLogConfig } from './types.ts';

const MAX_TEXT_LENGTH = 32768;
const MAX_COMMENT_LENGTH = 500;
const MAX_TOOLS_COUNT = 60;
const WARN_THROTTLE_MS = 60000;

export interface ChatTurnLogInput {
  sessionId?: string;
  turnId: string;
  userId: string;
  userName: string;
  spaceId: string;
  prompt: string;
  replyText: string;
  historyCount: number;
  compacted: boolean;
  modelId: string;
  tools: string[];
  durationMs: number;
  status: 'ok' | 'cancelled' | 'error';
  errorCode?: string;
}

export interface FeedbackLogInput {
  sessionId?: string;
  turnId?: string;
  userId: string;
  userName: string;
  spaceId: string;
  rating: 'up' | 'down';
  comment?: string;
}

export interface ApprovalConfirmLogInput {
  approvalId: string;
  apiId: string;
  userId: string;
  userName: string;
  spaceId: string;
  accept: boolean;
  state: string;
}

export interface EsLoggerStats {
  enabled: boolean;
  queued: number;
  flushed: number;
  dropped: number;
  failures: number;
  circuitOpen: boolean;
}

interface QueuedEntry {
  index: string;
  doc: Record<string, unknown>;
}

function clip(value: string | undefined, maxLen: number): string {
  if (!value) return '';
  return value.length > maxLen ? `${value.slice(0, maxLen)}…[truncated]` : value;
}

export function resolveEsIndexName(prefix: string, mode: EsIndexMode, date = new Date()): string {
  if (mode === 'static') return prefix;
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  if (mode === 'monthly') return `${prefix}-${yyyy}.${mm}`;
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${prefix}-${yyyy}.${mm}.${dd}`;
}

export class EsLogger {
  private readonly cfg?: EsLogConfig;
  private readonly enabled: boolean;
  private readonly baseUrl: string;
  private readonly authHeader?: string;
  private readonly queue: QueuedEntry[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private flushing = false;
  private closed = false;
  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;
  private lastWarnAt = 0;
  private flushedCount = 0;
  private droppedCount = 0;
  private failureCount = 0;

  constructor(cfg?: EsLogConfig) {
    this.cfg = cfg;
    this.enabled = Boolean(cfg?.enabled && cfg.url);
    this.baseUrl = (cfg?.url ?? '').replace(/\/$/, '');
    if (cfg?.apiKey) {
      this.authHeader = `ApiKey ${cfg.apiKey}`;
    } else if (cfg?.username && cfg?.password) {
      this.authHeader = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`, 'utf8').toString('base64')}`;
    }
    if (this.enabled && cfg) {
      this.timer = setInterval(() => {
        void this.flush();
      }, cfg.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  private warnThrottled(reason: string, extra?: Record<string, unknown>): void {
    const nowMs = Date.now();
    if (nowMs - this.lastWarnAt < WARN_THROTTLE_MS) return;
    this.lastWarnAt = nowMs;
    try {
      console.warn(JSON.stringify({
        event: 'es_logger_warn',
        reason,
        queued: this.queue.length,
        dropped: this.droppedCount,
        failures: this.failureCount,
        ...(extra ?? {}),
      }));
    } catch {
      // Never propagate logging failures
    }
  }

  private enqueue(doc: Record<string, unknown>): void {
    if (!this.enabled || !this.cfg || this.closed) return;
    try {
      const index = resolveEsIndexName(this.cfg.indexPrefix, this.cfg.indexMode);
      if (this.queue.length >= this.cfg.maxQueueSize) {
        this.queue.shift();
        this.droppedCount++;
        this.warnThrottled('queue_overflow_drop_oldest');
      }
      this.queue.push({ index, doc });
      if (this.queue.length >= this.cfg.batchSize && !this.flushing && Date.now() >= this.circuitOpenUntil) {
        void this.flush();
      }
    } catch {
      // Strictly never affect caller
    }
  }

  recordChatTurn(input: ChatTurnLogInput): void {
    this.enqueue({
      '@timestamp': new Date().toISOString(),
      eventType: 'chat_turn',
      sessionId: input.sessionId ?? '',
      turnId: input.turnId,
      userId: input.userId,
      userName: input.userName,
      spaceId: input.spaceId,
      prompt: clip(input.prompt, MAX_TEXT_LENGTH),
      replyText: clip(input.replyText, MAX_TEXT_LENGTH),
      historyCount: Math.max(0, Math.floor(input.historyCount)),
      compacted: Boolean(input.compacted),
      modelId: input.modelId || '',
      tools: input.tools.slice(0, MAX_TOOLS_COUNT),
      durationMs: Math.max(0, Math.round(input.durationMs)),
      status: input.status,
      errorCode: input.errorCode ?? '',
    });
  }

  recordFeedback(input: FeedbackLogInput): void {
    this.enqueue({
      '@timestamp': new Date().toISOString(),
      eventType: 'feedback',
      sessionId: input.sessionId ?? '',
      turnId: input.turnId ?? '',
      userId: input.userId,
      userName: input.userName,
      spaceId: input.spaceId,
      rating: input.rating,
      comment: clip(input.comment, MAX_COMMENT_LENGTH),
    });
  }

  recordApprovalConfirm(input: ApprovalConfirmLogInput): void {
    this.enqueue({
      '@timestamp': new Date().toISOString(),
      eventType: 'approval_confirm',
      approvalId: input.approvalId,
      apiId: input.apiId,
      userId: input.userId,
      userName: input.userName,
      spaceId: input.spaceId,
      accept: Boolean(input.accept),
      state: input.state,
    });
  }

  async flush(overrideTimeoutMs?: number): Promise<void> {
    if (!this.enabled || !this.cfg || this.flushing || this.queue.length === 0) return;
    const nowMs = Date.now();
    if (nowMs < this.circuitOpenUntil) return;

    this.flushing = true;
    const batch = this.queue.splice(0, this.cfg.batchSize);
    try {
      const lines: string[] = [];
      for (const item of batch) {
        lines.push(JSON.stringify({ index: { _index: item.index } }));
        lines.push(JSON.stringify(item.doc));
      }
      const body = `${lines.join('\n')}\n`;
      const headers: Record<string, string> = {
        'Content-Type': 'application/x-ndjson',
        Accept: 'application/json',
      };
      if (this.authHeader) headers.Authorization = this.authHeader;

      const timeoutMs = overrideTimeoutMs ?? this.cfg.timeoutMs;
      const res = await fetch(`${this.baseUrl}/_bulk`, {
        method: 'POST',
        redirect: 'error',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        this.handleFailure(`http_${res.status}`);
        return;
      }

      try {
        const payload = (await res.json()) as { errors?: boolean };
        if (payload?.errors) {
          this.warnThrottled('bulk_partial_item_errors');
        }
      } catch {
        // Ignore non-JSON body on 2xx
      }
      this.consecutiveFailures = 0;
      this.circuitOpenUntil = 0;
      this.flushedCount += batch.length;
    } catch (err) {
      const name = err instanceof Error ? err.name : 'Error';
      this.handleFailure(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error');
    } finally {
      this.flushing = false;
      if (!this.closed && this.queue.length >= this.cfg.batchSize && Date.now() >= this.circuitOpenUntil) {
        void this.flush();
      }
    }
  }

  private handleFailure(reason: string): void {
    this.failureCount++;
    this.consecutiveFailures++;
    if (this.cfg && this.consecutiveFailures >= this.cfg.circuitBreakerThreshold) {
      this.circuitOpenUntil = Date.now() + this.cfg.circuitBreakerCooldownMs;
      this.warnThrottled(`circuit_open:${reason}`, { cooldownMs: this.cfg.circuitBreakerCooldownMs });
    } else {
      this.warnThrottled(reason);
    }
  }

  stats(): EsLoggerStats {
    return {
      enabled: this.enabled,
      queued: this.queue.length,
      flushed: this.flushedCount,
      dropped: this.droppedCount,
      failures: this.failureCount,
      circuitOpen: Date.now() < this.circuitOpenUntil,
    };
  }

  async close(maxWaitMs = 2000): Promise<void> {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (!this.enabled || this.queue.length === 0 || Date.now() < this.circuitOpenUntil) return;
    try {
      await this.flush(Math.min(maxWaitMs, this.cfg?.timeoutMs ?? maxWaitMs));
    } catch {
      // Best-effort only
    }
  }
}
```

---

## 三、修改现有 6 个文件（精确对照）

### 文件 1：`daas-web/server/types.ts`

1. 在 `CompactionConfig` 之后新增 `EsIndexMode` 与 `EsLogConfig`，并在 `Config` 中新增 `esLog?: EsLogConfig;`：
```ts
export type EsIndexMode = 'static' | 'monthly' | 'daily';

export interface EsLogConfig {
  enabled: boolean;
  url: string;
  indexPrefix: string;
  indexMode: EsIndexMode;
  username?: string;
  /** Loaded exclusively from env var `DAAS_ES_PASSWORD`; never stored in settings.json. */
  password?: string;
  /** Optional API key loaded exclusively from env var `DAAS_ES_API_KEY`. */
  apiKey?: string;
  flushIntervalMs: number;
  batchSize: number;
  maxQueueSize: number;
  timeoutMs: number;
  circuitBreakerThreshold: number;
  circuitBreakerCooldownMs: number;
}
```
在 `Config` 接口的 `compaction: CompactionConfig;` 下方增加一行：
```ts
  esLog?: EsLogConfig;
```

2. 在 `StreamEvent` 联合类型中，将 `done` 行由：
```ts
  | { type: 'done'; replyText: string }
```
改为：
```ts
  | { type: 'done'; replyText: string; turnId?: string }
```

---

### 文件 2：`daas-web/server/config.ts`

1. 顶部类型导入补充 `EsIndexMode, EsLogConfig`：
```ts
import type { AuthMode, CompactionConfig, Config, EsIndexMode, EsLogConfig } from './types.ts';
```

2. 在 `parseCompactionConfig(...)` 函数下方新增 `parseEsLogConfig(...)` 函数：
```ts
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
```

3. 在 `loadConfig(...)` 中 `const compaction = parseCompactionConfig(local, env);` 下方调用并返回 `esLog`：
```ts
  const esLog = parseEsLogConfig(local, env);
```
并在最终 `return { ... }` 对象中增加 `esLog,`。

---

### 文件 3：`daas-web/server/registry.ts`

在 `confirmStatelessApproval(...)` 的返回类型及 3 个 `return` 语句中补充 `apiId: payload.apiId, space: payload.space`（向后兼容，供 ES 审计写确认卡）：

- 返回类型改为：
```ts
): Promise<{ id: string; apiId: string; space: string; state: ApprovalCard['state']; output?: unknown }>
```
- 3 处 `return` 分别改为：
  - `return { id: payload.id, apiId: payload.apiId, space: payload.space, state: 'denied', output: { status: 'denied', message: '已取消本次写入操作。' } };`
  - `return { id: payload.id, apiId: payload.apiId, space: payload.space, state: 'done', output };`
  - `return { id: payload.id, apiId: payload.apiId, space: payload.space, state: 'unknown', output: { ... } };`

---

### 文件 4：`daas-web/server/runtime.ts`

1. 顶部导入 `EsLogger` 类型，并在 `ChatTurnRequest` 接口中增加可选字段 `sessionId?: string;`：
```ts
import type { EsLogger } from './es-logger.ts';
```

2. 在 `runStatelessChatTurn(...)` 最后一个可选参数新增 `esLogger?: EsLogger`：
   - 函数入口处初始化跟踪变量：
     ```ts
     const turnId = id();
     const startedAt = Date.now();
     const calledTools: string[] = [];
     let wasCompacted = false;
     let finalReplyText = '';
     let finalStatus: 'ok' | 'cancelled' | 'error' = 'ok';
     let finalErrorCode = '';
     ```
   - `identity` 快捷分支中：记录 `finalReplyText = identity;` 并在 `emit` 中带上 `turnId`：
     ```ts
     await emit({ type: 'done', replyText: identity, turnId });
     ```
   - `compacted.notice` 分支中：置 `wasCompacted = true;`。
   - `input.call` 包装记录工具名称（若是 `daas_api_invoke` 则记为 `daas_api_invoke:<apiId>`）：
     ```ts
     call: (name, args) => {
       const tag = name === 'daas_api_invoke' && typeof args?.apiId === 'string' && args.apiId.trim()
         ? `${name}:${args.apiId.trim()}`
         : name;
       calledTools.push(tag);
       return tools.call(name, args);
     },
     ```
   - 正常完成时：记录 `finalReplyText = replyChunks.join('\n\n');` 并发送 `await emit({ type: 'done', replyText: finalReplyText, turnId });`。
   - `catch (error)` 中：同步记录 `finalReplyText = replyChunks.join('\n\n');`，并在超时/取消/异常分支分别设置 `finalStatus`（`'error'` / `'cancelled'`）与 `finalErrorCode`（`'TASK_TIMEOUT'` / `'CANCELLED'` / `pub.code`）。
   - `finally` 中调用同步入队（**绝不 `await`**）：
     ```ts
     esLogger?.recordChatTurn({
       sessionId: req.sessionId,
       turnId,
       userId: principal.sub,
       userName: principal.name,
       spaceId: req.space,
       prompt: req.prompt,
       replyText: finalReplyText,
       historyCount: req.history.length,
       compacted: wasCompacted,
       modelId: config.demo ? 'demo' : (config.modelProfile?.model.id ?? ''),
       tools: calledTools,
       durationMs: Date.now() - startedAt,
       status: finalStatus,
       errorCode: finalErrorCode || undefined,
     });
     ```

---

### 文件 5：`daas-web/server/app.ts`

1. 顶部导入 `EsLogger`：
```ts
import { EsLogger } from './es-logger.ts';
```

2. 在 `createApplication` 中实例化：
```ts
  const esLogger = new EsLogger(config.esLog);
```

3. `POST /api/chat/stream` 允许接收可选字段 `sessionId`，校验并透传给 `runStatelessChatTurn(...)`（末尾传入 `esLogger`）：
   - `exactKeys(input, ['prompt', 'space', 'sessionId', 'history', 'summary', 'pageContext']);`
   - 校验：
     ```ts
     const sessionId = input.sessionId !== undefined && input.sessionId !== null ? String(input.sessionId).trim() : '';
     if (sessionId.length > 120 || /[\r\n\0]/.test(sessionId)) {
       throw new AppError('INVALID_ARGUMENTS', 'sessionId 格式无效。');
     }
     ```
   - 传给 `runStatelessChatTurn`：`{ space, sessionId: sessionId || undefined, prompt: input.prompt, history, summary, pageContext }`，末尾参数传 `esLogger`。

4. `POST /api/approvals/confirm` 成功拿到 `result` 后异步入队：
```ts
          esLogger.recordApprovalConfirm({
            approvalId: result.id,
            apiId: result.apiId,
            userId: principal.sub,
            userName: principal.name,
            spaceId: result.space,
            accept: input.accept,
            state: result.state,
          });
```

5. `POST /api/feedback` 允许可选字段 `turnId` 与 `sessionId` 并写入 ES：
   - `exactKeys(input, ['space', 'rating', 'comment', 'turnId', 'sessionId']);`
   - 校验 `turnId` 与 `sessionId`（长度 ≤ 120、不含 `\r\n\0`）：
     ```ts
     const turnId = input.turnId !== undefined && input.turnId !== null ? String(input.turnId).trim() : '';
     if (turnId.length > 120 || /[\r\n\0]/.test(turnId)) {
       throw new AppError('INVALID_ARGUMENTS', 'turnId 格式无效。');
     }
     const sessionId = input.sessionId !== undefined && input.sessionId !== null ? String(input.sessionId).trim() : '';
     if (sessionId.length > 120 || /[\r\n\0]/.test(sessionId)) {
       throw new AppError('INVALID_ARGUMENTS', 'sessionId 格式无效。');
     }
     ```
   - 调用：
     ```ts
     esLogger.recordFeedback({
       sessionId: sessionId || undefined,
       turnId: turnId || undefined,
       userId: principal.sub,
       userName: principal.name,
       spaceId: space,
       rating: input.rating,
       comment,
     });
     ```

6. `shutdown()` 中触发优雅刷盘并导出 `esLogger`：
```ts
  const shutdown = () => {
    for (const c of activeControllers) c.abort();
    activeControllers.clear();
    void esLogger.close(2000);
  };
  server.on('close', shutdown);

  return { server, authCache, registry, kb, esLogger, runtime: { shutdown } };
```

---

### 文件 6：`daas-web/public/app.js`

1. 点赞/点踩请求附带 `sessionId: s.id` 与 `message.turnId`（找到 `await apiJson('/api/feedback', 'POST', { space: s.space, rating });`）：
```js
            await apiJson('/api/feedback', 'POST', {
              space: s.space,
              sessionId: s.id,
              rating,
              ...(message.turnId ? { turnId: message.turnId } : {}),
            });
```

2. 在 `send()` 中：
   - 发 `POST ./api/chat/stream` 的 `body: JSON.stringify({...})` 里增加 `sessionId: s.id,`；
   - 在 `let finalReply = '';` 下一行新增 `let doneTurnId = '';`；
   - 在 `else if (ev.type === 'done')` 中补一行 `if (ev.turnId) doneTurnId = String(ev.turnId);`；
   - 构建 `assistantMsg` 时附带 `...(doneTurnId ? { turnId: doneTurnId } : {})`：
     ```js
     const assistantMsg = {
       role: 'assistant',
       text: replyText,
       time: new Date().toISOString(),
       ...(doneTurnId ? { turnId: doneTurnId } : {}),
     };
     ```

---

## 四、内网启用配置方式

1. **`daas-web/.daas/settings.json`**（只配连接地址与策略，**绝不写密码**）：
   ```json
   "esLog": {
     "enabled": true,
     "url": "http://你的ES地址:9200",
     "indexPrefix": "daas-agent-chat",
     "indexMode": "static",
     "username": "你的ES用户名",
     "flushIntervalMs": 3000,
     "batchSize": 20,
     "maxQueueSize": 500,
     "timeoutMs": 3000
   }
   ```
2. **环境变量注入密码（K8s Secret 或 `.env`）**：
   ```sh
   DAAS_ES_PASSWORD=你的ES密码
   ```
   *(若全部通过环境变量控制，也可以不改 `settings.json`，直接设 `DAAS_ES_ENABLED=1`、`DAAS_ES_URL`、`DAAS_ES_INDEX=daas-agent-chat`、`DAAS_ES_USERNAME`、`DAAS_ES_PASSWORD`。)*

---

## 五、改完后的验收命令

```sh
node --check daas-web/public/app.js
npm run check
npm test
npm run build
```

并在内网联调验证以下 3 项：
1. 正常聊一轮并点「👍 有帮助」，等待 3 秒后在 Kibana 查 `daas-agent-chat`，能看到同 `sessionId` 和同 `turnId` 的 `chat_turn` 与 `feedback` 两条文档（不含 `pod`/`tenant`/`traceId`/`id_token`）；
2. 故意把 `esLog.url` 改成不通的端口，发对话与点赞应**毫秒级正常响应、无任何报错**，服务端仅节流打印 `es_logger_warn` 并在 3 次失败后进入 30s 熔断；
3. 若误将 `password` 写进 `settings.json`，启动应直接拒绝并提示改用环境变量 `DAAS_ES_PASSWORD`。

---

## 六、常用 ES 7.6 查询示例（按 `sessionId` 还原完整对话）

```json
GET /daas-agent-chat/_search
{
  "size": 200,
  "query": {
    "term": { "sessionId": "你的sessionId" }
  },
  "sort": [
    { "@timestamp": { "order": "asc" } }
  ]
}
```
