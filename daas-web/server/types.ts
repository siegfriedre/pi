import type { ResolvedModel } from './models.ts';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Args = Record<string, unknown>;
export type AuthMode = 'cookie-bff' | 'gateway-hmac' | 'mock-platform';

export interface Schema {
  type: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean';
  description?: string;
  example?: Json;
  default?: Json;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: Schema;
  enum?: (string | number | boolean)[];
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  maxItems?: number;
}

export interface SpaceInfo {
  id: string;
  name: string;
}

export interface Principal {
  sub: string;
  tenant: string;
  name: string;
  exp: number;
  spaces: SpaceInfo[];
  /** Extracted from Cookie `id_token` (or Bearer token in gateway-hmac mode). Never persisted or logged. */
  idToken?: string;
  /** Current spaceId selected in DaaS frontend (from header `spaceId`). */
  spaceId?: string;
}

export interface RecentApiError {
  method?: string;
  url?: string;
  status?: number;
  code?: string;
  message?: string;
  traceId?: string;
  time?: string;
}

export interface PageContext {
  url?: string;
  title?: string;
  module?: string;
  spaceId?: string;
  apiId?: string;
  datasourceId?: string;
  traceId?: string;
  errorCode?: string;
  errorMessage?: string;
  recentErrors?: RecentApiError[];
}

export interface CompactionConfig {
  enabled: boolean;
  /** Trigger auto-compaction when context UTF-8 bytes reach this limit (default 512000 = 500KB). */
  triggerBytes: number;
  /** Trigger auto-compaction when estimated tokens reach this limit (default 64000). */
  triggerTokens: number;
  /** Number of most recent history messages to preserve verbatim after compaction (default 6 = 3 turns). */
  keepRecentMessages: number;
}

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

export interface Config {
  demo: boolean;
  mockPlatform: boolean;
  host: string;
  port: number;
  origin: string;
  /** Optional allowlist of external host origins permitted to embed the widget iframe (e.g. DMZ main site). */
  embedOrigins: string[];
  basePath: string;
  root: string;
  widgetEnabled: boolean;
  enablePageContext: boolean;
  authMode: AuthMode;
  cookieName: string;
  spaceHeaderName: string;
  authVerifyUrl: string;
  authCacheTtlMs: number;
  jwtHs256Secret?: string;
  /** Secret used to sign stateless write-approval tokens (and gateway-hmac auth if enabled). */
  gatewaySecret: string;
  compaction: CompactionConfig;
  esLog?: EsLogConfig;
  modelProfile?: ResolvedModel;
  systemPrompt: string;
  maxTurns: number;
  taskTimeoutMs: number;
  platformBase: string;
}

export interface HistoryMessage {
  role: 'user' | 'assistant';
  text: string;
  time?: string;
}

export interface Trace {
  id: string;
  label: string;
  state: 'running' | 'done' | 'error';
  time: string;
}

export interface Result {
  id: string;
  title: string;
  rows: Record<string, Json>[];
  source: string;
  complete: boolean;
  demo: boolean;
  createdAt: string;
}

export interface Artifact {
  id: string;
  title: string;
  kind: 'report' | 'draft';
  html: string;
  createdAt: string;
}

export interface ApprovalCard {
  id: string;
  apiId: string;
  title: string;
  version: string;
  args: Args;
  expiresAt: number;
  state: 'pending' | 'done' | 'denied' | 'expired' | 'unknown';
  /** HMAC-signed stateless token binding { id, sub, tenant, space, apiId, version, args, expiresAt }. */
  token: string;
  output?: unknown;
}

/** Ephemeral per-request turn workspace held in memory only for the duration of one HTTP request. */
export interface TurnContext {
  space: string;
  results: Result[];
  artifacts: Artifact[];
  approvals: ApprovalCard[];
}

export interface CompactionNotice {
  summary: string;
  droppedCount: number;
  keptCount: number;
  beforeBytes: number;
  afterBytes: number;
  beforeTokens: number;
  afterTokens: number;
}

export type StreamEvent =
  | { type: 'compacted'; compaction: CompactionNotice }
  | { type: 'trace'; trace: Trace }
  | { type: 'delta'; text: string }
  | { type: 'result'; result: Result & { totalRows: number } }
  | { type: 'artifact'; artifact: Artifact }
  | { type: 'approval'; approval: ApprovalCard }
  | { type: 'done'; replyText: string; turnId?: string }
  | { type: 'error'; message: string; code?: string };

export interface SystemDefinition {
  name: string;
  description: string;
  parameters: Schema;
}

export type SystemCall = (name: string, args: Args) => Promise<unknown>;

export interface RuntimeInput {
  space: string;
  prompt: string;
  history: HistoryMessage[];
  summary?: string;
  pageContext?: PageContext;
  results: Result[];
  signal: AbortSignal;
  definitions: SystemDefinition[];
  call: SystemCall;
  onDelta: (delta: string) => Promise<void> | void;
  onStatus?: (label: string, state?: 'running' | 'done') => Promise<void> | void;
  reply: (text: string) => Promise<void>;
}
