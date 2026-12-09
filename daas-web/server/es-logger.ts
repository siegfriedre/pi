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

/**
 * Zero-dependency, fire-and-forget Elasticsearch 7.6+ / 8.x Bulk logger.
 *
 * Isolation guarantees:
 * 1. Main request path only pushes to an in-memory bounded queue (< 0.05ms), never awaits network I/O.
 * 2. Micro-batching via `POST /_bulk` (NDJSON, no `_type`, no `?refresh=` parameter).
 * 3. Bounded queue drops oldest entries on overflow so ES outages can never OOM the Node pod.
 * 4. Short request timeout + circuit breaker stops hammering an unreachable ES cluster.
 * 5. Never throws or emits unhandled rejections; never logs passwords/API keys/id_token.
 */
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

      // Inspect bulk response body safely; partial item errors are warned without crashing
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
