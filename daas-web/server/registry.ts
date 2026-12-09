import { createHmac, timingSafeEqual } from 'node:crypto';
import { invokeWhitelistedApi } from './adapters/platform.ts';
import type { KnowledgeBase } from './knowledge.ts';
import { AppError, assertSchema, authorizeSpace, brand, id, now, publicError, validate } from './safety.ts';
import type { AuthCache } from './storage/types.ts';
import type {
  ApprovalCard,
  Args,
  Artifact,
  Config,
  Json,
  Principal,
  Result,
  Schema,
  StreamEvent,
  SystemDefinition,
  Trace,
  TurnContext,
} from './types.ts';

const str = (maxLength = 300): Schema => ({ type: 'string', maxLength });
const obj = (properties: Record<string, Schema>, required: string[] = []): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

export const SYSTEM_TOOLS: SystemDefinition[] = [
  {
    name: 'kb_search',
    description: '在受控只读知识目录（帮助文档与开放 API 白名单）中浏览目录、按相关性检索或按原文精确搜索正文。query 留空可浏览目录（最多返回 50 条）；mode="exact" 执行逐行精确子串搜索并返回行号、前后行上下文与 offsetHint（可直接配合 kb_read 跳转读取）。',
    parameters: obj(
      {
        query: str(500),
        mode: { ...str(16), enum: ['relevance', 'exact'] },
        scope: { ...str(16), enum: ['all', 'docs', 'apis'] },
        module: str(64),
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      ['query'],
    ),
  },
  {
    name: 'kb_read',
    description: '按 kb_search 返回的文档路径（如 docs/ops/error-codes.md）分页读取帮助文档正文，或按 apiId（如 ops.log.recent）读取开放 API 的完整参数定义。不能读取任意主机路径。',
    parameters: obj(
      {
        target: str(240),
        offset: { type: 'integer', minimum: 0, maximum: 130000 },
        limit: { type: 'integer', minimum: 200, maximum: 16000 },
      },
      ['target'],
    ),
  },
  {
    name: 'daas_api_invoke',
    description: '按白名单 apiId 调用 DaaS 平台接口。服务端自动附带当前用户的 id_token 与 spaceId 请求头，并校验接口合法性与参数。调用前建议先用 kb_read 查看该 apiId 的参数定义。写接口（effect=write）不会直接执行，将生成网页确认卡由用户点击确认。',
    parameters: obj(
      {
        apiId: str(120),
        pathParams: { type: 'object', properties: {}, additionalProperties: true },
        query: { type: 'object', properties: {}, additionalProperties: true },
        body: { type: 'object', properties: {}, additionalProperties: true },
      },
      ['apiId'],
    ),
  },
  {
    name: 'data_analyze',
    description: '对本轮已查询到的结果集（resultId）执行分组汇总（sum/average/count/max/min）或生成隔离静态图表与表格报告（bar/line/table），避免口算统计误差。',
    parameters: obj(
      {
        action: { ...str(24), enum: ['aggregate', 'report'] },
        resultId: str(120),
        groupBy: str(120),
        valueField: str(120),
        operation: { ...str(24), enum: ['sum', 'average', 'count', 'max', 'min'] },
        title: str(200),
        chart: { ...str(24), enum: ['bar', 'line', 'table'] },
        xField: str(120),
        yField: str(120),
      },
      ['action', 'resultId'],
    ),
  },
];

export interface DataAnalyzerContext {
  getResult(resultId: string): Result;
  addResult(value: Omit<Result, 'id' | 'createdAt'>): Result;
  addArtifact(value: Omit<Artifact, 'id' | 'createdAt'>): Artifact;
}

export type DataAnalyzeHandler = (args: Args, ctx: DataAnalyzerContext) => Promise<unknown>;

export interface ExtensionToolContext {
  readonly space: string;
  readonly principal: {
    readonly sub: string;
    readonly name: string;
    readonly tenant: string;
    readonly spaceId: string;
  };
  readonly signal: AbortSignal;
  readonly kb: KnowledgeBase;
  getResult(resultId: string): Result;
  addResult(value: Omit<Result, 'id' | 'createdAt' | 'demo'>): Result;
  addArtifact(value: Omit<Artifact, 'id' | 'createdAt'>): Artifact;
}

export interface ExtensionToolDefinition {
  name: string;
  description: string;
  parameters: Schema;
  label?: string | ((args: Args) => string);
  execute(args: Args, ctx: ExtensionToolContext): Promise<unknown>;
}

const EXTENSION_TOOL_NAME_RE = /^[a-z][a-z0-9_]{2,63}$/;
const SYSTEM_TOOL_NAMES = new Set(SYSTEM_TOOLS.map(t => t.name));

export class Registry {
  private analyzer?: DataAnalyzeHandler;
  private tools = new Map<string, ExtensionToolDefinition>();
  private sealed = false;

  registerAnalyzer(handler: DataAnalyzeHandler): void {
    if (this.sealed || this.analyzer) throw new Error('Duplicate or sealed analyzer registration');
    this.analyzer = handler;
  }

  /**
   * Explicitly register a custom extension tool at startup (before `seal()`).
   * Dynamic runtime registration and automatic directory discovery are intentionally disallowed.
   */
  registerTool(tool: ExtensionToolDefinition): void {
    if (this.sealed) throw new Error('Registry is sealed; runtime tool registration is forbidden');
    const name = String(tool?.name ?? '').trim();
    if (!EXTENSION_TOOL_NAME_RE.test(name) || name.startsWith('sys_')) {
      throw new Error(`Invalid extension tool name "${name}": must match /^[a-z][a-z0-9_]{2,63}$/ and not start with "sys_"`);
    }
    if (SYSTEM_TOOL_NAMES.has(name) || this.tools.has(name)) {
      throw new Error(`Duplicate or reserved extension tool name: ${name}`);
    }
    const description = brand(String(tool?.description ?? '').trim());
    if (!description || description.length > 1000) {
      throw new Error(`Extension tool "${name}" requires a non-empty description (<= 1000 chars)`);
    }
    assertSchema(tool.parameters);
    if (typeof tool.execute !== 'function') {
      throw new Error(`Extension tool "${name}" requires an execute function`);
    }
    this.tools.set(name, Object.freeze({
      name,
      description,
      parameters: tool.parameters,
      label: tool.label,
      execute: tool.execute,
    }));
  }

  seal(): void {
    if (!this.analyzer) throw new Error('Registry requires an explicit data analyzer extension');
    this.sealed = true;
  }

  getAnalyzer(): DataAnalyzeHandler {
    if (!this.analyzer) throw new Error('Analyzer not registered');
    return this.analyzer;
  }

  getTool(name: string): ExtensionToolDefinition | undefined {
    return this.tools.get(name);
  }

  listDefinitions(): SystemDefinition[] {
    return [
      ...SYSTEM_TOOLS,
      ...[...this.tools.values()].map(t => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      })),
    ];
  }

  listExtensionNames(): string[] {
    return [...this.tools.keys()];
  }
}

interface SignedApprovalPayload {
  id: string;
  sub: string;
  tenant: string;
  space: string;
  apiId: string;
  version: string;
  args: Args;
  expiresAt: number;
}

function approvalSecret(config: Config): string {
  if (!config.gatewaySecret || config.gatewaySecret.length < 16) {
    throw new AppError('CONFIG_ERROR', '启用写操作确认卡需要配置 DAAS_APPROVAL_SECRET（至少 16 字符，多实例保持一致）。', 503);
  }
  return config.gatewaySecret;
}

export function signApprovalPayload(payload: SignedApprovalPayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifyApprovalToken(token: string, secret: string): SignedApprovalPayload {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1] || token.length > 32000) {
    throw new AppError('INVALID_APPROVAL', '确认卡凭证格式无效。', 400);
  }
  const [encoded, sig] = parts;
  const expected = createHmac('sha256', secret).update(encoded).digest();
  const actual = Buffer.from(sig, 'base64url');
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new AppError('APPROVAL_CHANGED', '确认卡签名校验失败或内容已被篡改。', 409);
  }
  try {
    return JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedApprovalPayload;
  } catch {
    throw new AppError('INVALID_APPROVAL', '确认卡内容无法解析。', 400);
  }
}

export class ToolRun {
  private calls = 0;
  private registry: Registry;
  private kb: KnowledgeBase;
  private config: Config;
  private turn: TurnContext;
  private principal: Principal;
  private authCache: AuthCache;
  private signal: AbortSignal;
  private emit: (event: StreamEvent) => Promise<void> | void;

  constructor(
    registry: Registry,
    kb: KnowledgeBase,
    config: Config,
    turn: TurnContext,
    principal: Principal,
    authCache: AuthCache,
    signal: AbortSignal,
    emit: (event: StreamEvent) => Promise<void> | void,
  ) {
    this.registry = registry;
    this.kb = kb;
    this.config = config;
    this.turn = turn;
    this.principal = principal;
    this.authCache = authCache;
    this.signal = signal;
    this.emit = emit;
  }

  private guard(): void {
    this.signal.throwIfAborted();
    authorizeSpace(this.principal, this.turn.space);
  }

  private addResultRecord(title: string, rows: Record<string, Json>[], complete: boolean, source: string): Result {
    this.guard();
    if (this.turn.results.length >= 20 || rows.length > 2000 || Buffer.byteLength(JSON.stringify(rows)) > 1024 * 1024) {
      throw new AppError('RESULT_LIMIT', '结果数量或大小超出单轮限额。', 413);
    }
    const r: Result = { id: id(), title: brand(title), rows, complete, source: brand(source), demo: this.config.demo, createdAt: now() };
    this.turn.results.push(r);
    void this.emit({ type: 'result', result: { ...r, rows: r.rows.slice(0, 30), totalRows: r.rows.length } });
    return r;
  }

  private addArtifactRecord(value: Omit<Artifact, 'id' | 'createdAt'>): Artifact {
    this.guard();
    if (this.turn.artifacts.length >= 10 || Buffer.byteLength(value.html) > 256000) {
      throw new AppError('ARTIFACT_LIMIT', '产物数量或大小超出限额。', 413);
    }
    const a: Artifact = { ...value, title: brand(value.title), id: id(), createdAt: now() };
    this.turn.artifacts.push(a);
    void this.emit({ type: 'artifact', artifact: a });
    return a;
  }

  private traceLabel(name: string, args: Args): string {
    if (name === 'kb_search') {
      const q = String(args.query ?? '').trim();
      if (!q) return args.module ? `浏览模块目录：${String(args.module)}` : '浏览知识库目录';
      return args.mode === 'exact' ? `精确搜索文档正文：${q.slice(0, 24)}` : `检索文档与接口：${q.slice(0, 24)}`;
    }
    if (name === 'kb_read') return `查阅资料：${String(args.target ?? '').slice(0, 36)}`;
    if (name === 'daas_api_invoke') {
      const apiId = String(args.apiId ?? '');
      const api = this.kb.apis.get(apiId);
      return `调用接口：${api ? api.title : apiId}`;
    }
    if (name === 'data_analyze') {
      return args.action === 'report' ? '生成统计图表报告' : '执行数据分组汇总';
    }
    const ext = this.registry.getTool(name);
    if (ext?.label) {
      const resolved = typeof ext.label === 'function' ? ext.label(args) : ext.label;
      if (resolved && String(resolved).trim()) return String(resolved).trim().slice(0, 80);
    }
    return `扩展工具：${name}`;
  }

  async call(name: string, args: Args): Promise<unknown> {
    this.guard();
    if (++this.calls > 60) throw new AppError('TOOL_LIMIT', '本轮工具调用次数已达上限，请缩小任务范围。');
    const customTool = this.registry.getTool(name);
    const definition = SYSTEM_TOOLS.find(t => t.name === name) ?? customTool;
    if (!definition) throw new AppError('NOT_FOUND', '系统或扩展工具不存在。', 404);
    validate(definition.parameters, args);

    const trace: Trace = { id: id(), label: brand(this.traceLabel(name, args)), state: 'running', time: now() };
    await this.emit({ type: 'trace', trace });

    try {
      let output: unknown;
      if (name === 'kb_search') {
        output = this.kb.search(
          String(args.query ?? ''),
          (args.scope as 'all' | 'docs' | 'apis' | undefined) ?? 'all',
          args.module ? String(args.module) : undefined,
          (args.mode as 'relevance' | 'exact' | undefined) ?? 'relevance',
          args.limit === undefined ? undefined : Number(args.limit),
        );
      } else if (name === 'kb_read') {
        output = await this.kb.read(
          String(args.target),
          args.offset === undefined ? 0 : Number(args.offset),
          args.limit === undefined ? 8000 : Number(args.limit),
        );
      } else if (name === 'daas_api_invoke') {
        output = await this.invokeApi(args);
      } else if (name === 'data_analyze') {
        output = await this.registry.getAnalyzer()(args, {
          getResult: rid => {
            this.guard();
            const r = this.turn.results.find(x => x.id === rid);
            if (!r) throw new AppError('NOT_FOUND', '查询结果不存在或不属于本轮任务。', 404);
            return r;
          },
          addResult: v => this.addResultRecord(v.title, v.rows, v.complete, v.source),
          addArtifact: v => this.addArtifactRecord(v),
        });
      } else if (customTool) {
        output = await customTool.execute(args, {
          space: this.turn.space,
          principal: Object.freeze({
            sub: this.principal.sub,
            name: this.principal.name,
            tenant: this.principal.tenant,
            spaceId: this.turn.space,
          }),
          signal: this.signal,
          kb: this.kb,
          getResult: rid => {
            this.guard();
            const r = this.turn.results.find(x => x.id === rid);
            if (!r) throw new AppError('NOT_FOUND', '查询结果不存在或不属于本轮任务。', 404);
            return r;
          },
          addResult: v => this.addResultRecord(v.title, v.rows, v.complete, v.source),
          addArtifact: v => this.addArtifactRecord(v),
        });
      } else {
        throw new AppError('NOT_FOUND', '系统或扩展工具不存在。', 404);
      }
      if (JSON.stringify(output ?? null).length > 48000) {
        throw new AppError('OUTPUT_LIMIT', '工具单次返回内容过大，请增加筛选条件或分页读取。');
      }
      trace.state = 'done';
      await this.emit({ type: 'trace', trace });
      return output;
    } catch (e) {
      trace.state = 'error';
      await this.emit({ type: 'trace', trace });
      throw e;
    }
  }

  private async invokeApi(args: Args): Promise<unknown> {
    const apiId = String(args.apiId ?? '').trim();
    const entry = this.kb.apis.get(apiId);
    if (!entry) {
      throw new AppError('API_NOT_WHITELISTED', `接口 ${apiId} 不在已批准的开放 API 白名单中，请先使用 kb_search 查询可用接口。`, 403);
    }
    const callInput = {
      pathParams: args.pathParams as Args | undefined,
      query: args.query as Args | undefined,
      body: args.body as Args | undefined,
    };
    if (entry.params.path) validate(entry.params.path, callInput.pathParams ?? {}, 'pathParams');
    if (entry.params.query) validate(entry.params.query, callInput.query ?? {}, 'query');
    if (entry.method === 'POST' && entry.params.body) validate(entry.params.body, callInput.body ?? {}, 'body');

    if (entry.effect !== 'write') {
      return invokeWhitelistedApi(
        this.config, this.principal, this.turn.space, this.authCache, entry, callInput,
        this.signal, (title, rows, complete, source) => this.addResultRecord(title, rows, complete, source),
      );
    }

    const approvalId = id();
    const expiresAt = Date.now() + 10 * 60 * 1000;
    const payload: SignedApprovalPayload = {
      id: approvalId,
      sub: this.principal.sub,
      tenant: this.principal.tenant,
      space: this.turn.space,
      apiId: entry.id,
      version: entry.version,
      args: structuredClone(callInput) as Args,
      expiresAt,
    };
    const token = signApprovalPayload(payload, approvalSecret(this.config));
    const card: ApprovalCard = {
      id: approvalId,
      apiId: entry.id,
      title: entry.title,
      version: entry.version,
      args: payload.args,
      expiresAt,
      state: 'pending',
      token,
    };
    this.turn.approvals.push(card);
    await this.emit({ type: 'approval', approval: card });
    return {
      status: 'requires_confirmation',
      approvalId,
      message: '已生成操作确认卡，尚未执行。请提示用户在对话框确认卡上点击「确认写入平台」，聊天文字回复同意无效。',
    };
  }
}

export async function confirmStatelessApproval(
  kb: KnowledgeBase,
  config: Config,
  principal: Principal,
  authCache: AuthCache,
  approvalToken: string,
  accept: boolean,
  signal: AbortSignal,
): Promise<{ id: string; apiId: string; space: string; state: ApprovalCard['state']; output?: unknown }> {
  const payload = verifyApprovalToken(approvalToken, approvalSecret(config));
  if (payload.sub !== principal.sub || payload.tenant !== principal.tenant) {
    throw new AppError('FORBIDDEN', '无权操作他人的确认卡。', 403);
  }
  authorizeSpace(principal, payload.space);
  if (payload.expiresAt < Date.now()) {
    throw new AppError('APPROVAL_EXPIRED', '该确认卡已超过 10 分钟有效期，请重新发起请求。', 409);
  }
  if (!accept) {
    return { id: payload.id, apiId: payload.apiId, space: payload.space, state: 'denied', output: { status: 'denied', message: '已取消本次写入操作。' } };
  }
  const entry = kb.apis.get(payload.apiId);
  if (!entry || entry.version !== payload.version || entry.effect !== 'write') {
    throw new AppError('VERSION_CHANGED', '接口定义已变更，请重新生成确认卡。', 409);
  }
  try {
    const callInput = payload.args as { pathParams?: Args; query?: Args; body?: Args };
    const output = await invokeWhitelistedApi(
      config,
      principal,
      payload.space,
      authCache,
      entry,
      callInput,
      signal,
      () => ({ id: id() }),
      payload.id,
    );
    return { id: payload.id, apiId: payload.apiId, space: payload.space, state: 'done', output };
  } catch (e) {
    if (e instanceof AppError && ['FORBIDDEN', 'UNAUTHENTICATED', 'INVALID_ARGUMENTS'].includes(e.code)) {
      throw e;
    }
    return {
      id: payload.id,
      apiId: payload.apiId,
      space: payload.space,
      state: 'unknown',
      output: { ...publicError(e), message: '操作未得到确定结果，请先核对 DaaS 平台记录，切勿重复提交。' },
    };
  }
}
