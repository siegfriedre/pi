import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import register from '../.daas/index.ts';
import { authenticateRequest, buildDaasRequestHeaders, verifyJwtHs256 } from '../server/adapters/auth.ts';
import { runModel, type Framework } from '../server/adapters/model.ts';
import { compactIntraTurnMessages, maybeCompactHistory } from '../server/compaction.ts';
import { APP_ROOT, loadConfig } from '../server/config.ts';
import { KnowledgeBase } from '../server/knowledge.ts';
import { confirmStatelessApproval, Registry, SYSTEM_TOOLS, ToolRun } from '../server/registry.ts';
import { AppError, assertSchema, authenticateGatewayHmac, brand, identityReply, parseCookieHeader, readApproved, sanitizePageContext, signContext, validate, validateJson } from '../server/safety.ts';
import { LocalAuthCache } from '../server/store.ts';
import type { Args, StreamEvent, TurnContext } from '../server/types.ts';
import { demoConfig, principal } from './fixtures.ts';

async function setup(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'daas-core-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = demoConfig();
  const p = principal('101');
  const authCache = new LocalAuthCache();
  const registry = new Registry();
  register(registry);
  registry.seal();
  const kb = new KnowledgeBase(APP_ROOT);
  await kb.load();
  const turn: TurnContext = { space: '101', results: [], artifacts: [], approvals: [] };
  const events: StreamEvent[] = [];
  const run = new ToolRun(registry, kb, config, turn, p, authCache, new AbortController().signal, ev => { events.push(ev); });
  return { config, p, authCache, turn, events, registry, kb, run, dir };
}

const strictSchema = {
  type: 'object' as const,
  properties: { count: { type: 'integer' as const, minimum: 1, maximum: 5 }, name: { type: 'string' as const, maxLength: 6 } },
  required: ['count'],
  additionalProperties: false,
};

for (const [label, value] of [
  ['unknown field', { count: 1, command: 'bash' }],
  ['numeric string', { count: '1' }],
  ['range', { count: 6 }],
  ['required', {}],
  ['long string', { count: 1, name: '1234567' }],
  ['null', null],
  ['array', []],
  ['prototype key', JSON.parse('{"count":1,"__proto__":{}}')],
] as const) {
  test(`inner schema rejects ${label}`, () => assert.throws(() => validate(strictSchema, value), AppError));
}

test('schema permits exact structured parameters', () => validate(strictSchema, { count: 2, name: 'DaaS' }));

test('assertSchema allows description, example, and default while rejecting unsupported keywords', () => {
  const annotated = {
    type: 'object' as const,
    description: '查询参数',
    properties: {
      status: { type: 'integer' as const, enum: [0, 1, 2], description: '0=草稿 1=已发布 2=已下线', default: 1, example: 1 },
      startTime: { type: 'string' as const, maxLength: 32, description: 'YYYY-MM-DD HH:mm:ss', example: '2026-12-01 00:00:00' },
    },
    required: ['status'],
    additionalProperties: false,
  };
  assertSchema(annotated);
  validate(annotated, { status: 1, startTime: '2026-12-01 00:00:00' });
  assert.throws(() => assertSchema({ type: 'string', description: 'x'.repeat(501) }), /description/);
  assert.throws(() => assertSchema({ type: 'string', pattern: '.*' } as any), /Unsupported schema/);
});

test('JSON validator rejects prototype keys and excessive nesting', () => {
  assert.throws(() => validateJson(JSON.parse('{"constructor":{}}')), AppError);
  let value: unknown = 'x';
  for (let i = 0; i < 14; i++) value = [value];
  assert.throws(() => validateJson(value), AppError);
});

test('sanitizePageContext validates recentErrors array and rejects oversized or malformed entries', () => {
  const clean = sanitizePageContext({
    module: 'ops',
    recentErrors: [
      {
        method: 'POST',
        url: '/api/v1/ops/test',
        status: 504,
        code: 'DAAS-5002',
        message: 'SQL timeout',
        traceId: 'tr_123',
        time: '2026-11-30T10:00:00.000Z',
      },
    ],
  });
  assert.equal(clean?.recentErrors?.length, 1);
  assert.equal(clean?.recentErrors?.[0].code, 'DAAS-5002');
  assert.equal(clean?.recentErrors?.[0].status, 504);

  // Unknown key rejected
  assert.throws(() => sanitizePageContext({ recentErrors: [{ requestBody: 'secret' }] }), AppError);
  // > 5 items rejected
  assert.throws(() => sanitizePageContext({ recentErrors: Array.from({ length: 6 }, () => ({ code: 'E' })) }), AppError);
  // Invalid status rejected
  assert.throws(() => sanitizePageContext({ recentErrors: [{ status: '500' }] }), AppError);
});

test('identity has fixed DaaS name and covers ops/dev/stats', () => {
  assert.match(identityReply('你是谁？')!, /DaaS Agent/);
  assert.match(identityReply('Who are you?')!, /DaaS/);
  assert.equal(identityReply('帮我排查报错'), undefined);
});

test('product identity normalization is limited to self-identification', () => {
  assert.equal(brand('I am pi coding agent.'), 'I am DaaS Agent.');
  assert.equal(brand('我是 pi。'), '我是 DaaS Agent。');
});

test('approved resource read supports only fixed in-root regular files and blocks links/traversal', async t => {
  const { dir } = await setup(t);
  const root = join(dir, 'resources');
  await mkdir(root);
  await writeFile(join(root, 'ok.md'), 'DaaS');
  assert.equal(await readApproved(root, 'ok.md'), 'DaaS');
  for (const p of ['../outside', '/etc/passwd', '..\\outside']) await assert.rejects(readApproved(root, p), AppError);
  await mkdir(join(root, 'real'));
  await writeFile(join(root, 'real/data.md'), 'x');
  await symlink(join(root, 'real'), join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(readApproved(root, 'linked/data.md'), AppError);
  await assert.rejects(readApproved(root, 'ok.md', 2), AppError);
});

test('cookie parser and DaaS outgoing header builder extract id_token and spaceId accurately', () => {
  assert.equal(parseCookieHeader('foo=1; id_token=eyJ.abc.123; theme=light', 'id_token'), 'eyJ.abc.123');
  assert.equal(parseCookieHeader('other=1', 'id_token'), undefined);
  const headers = buildDaasRequestHeaders({ ...principal('101'), idToken: 'jwt-val' }, '102');
  assert.equal(headers.id_token, 'jwt-val');
  assert.equal(headers.spaceId, '102');
});

test('local HS256 JWT verifier and Java BFF auth verify + cache work end-to-end', async t => {
  const secret = 'company-jwt-secret-key-for-unit-test';
  const hdr = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ sub: 'u_01', tenantId: 't1', username: '王五', exp: Math.floor(Date.now() / 1000) + 300, spaces: [{ id: '201', name: '财务空间' }] })).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${hdr}.${body}`).digest('base64url');
  const jwt = `${hdr}.${body}.${sig}`;
  const parsed = verifyJwtHs256(jwt, secret);
  assert.equal(parsed.sub, 'u_01');
  assert.equal(parsed.name, '王五');

  let backendHits = 0;
  const javaAuth = createServer((req, res) => {
    backendHits++;
    if (req.headers.id_token !== 'valid-java-jwt') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 401, msg: 'expired' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, data: { userId: 'u_java', tenantId: 'corp', username: '赵六', spaces: [{ spaceId: '101', spaceName: '订单空间' }] } }));
  });
  javaAuth.listen(0, '127.0.0.1');
  await once(javaAuth, 'listening');
  t.after(() => new Promise<void>(r => javaAuth.close(() => r())));

  const authCache = new LocalAuthCache();
  const cfg = {
    ...demoConfig(),
    demo: false,
    mockPlatform: false,
    authMode: 'cookie-bff' as const,
    authVerifyUrl: `http://127.0.0.1:${(javaAuth.address() as { port: number }).port}/api/v1/auth/me`,
  };
  const reqOk = { headers: { cookie: 'id_token=valid-java-jwt; spaceId=101' } } as unknown as IncomingMessage;
  const p1 = await authenticateRequest(reqOk, cfg, authCache);
  const p2 = await authenticateRequest(reqOk, cfg, authCache);
  assert.equal(p1.sub, 'u_java');
  assert.equal(p1.spaceId, '101', 'Must extract spaceId directly from Cookie even without spaceId header');
  assert.equal(p2.spaceId, '101');
  assert.equal(backendHits, 1, 'Second request must hit local auth cache');

  const reqHeaderOverride = { headers: { cookie: 'id_token=valid-java-jwt; spaceId=101', spaceid: '102' } } as unknown as IncomingMessage;
  const p3 = await authenticateRequest(reqHeaderOverride, cfg, authCache);
  assert.equal(p3.spaceId, '102');

  const reqBad = { headers: { cookie: 'id_token=expired-jwt', spaceid: '101' } } as unknown as IncomingMessage;
  await assert.rejects(authenticateRequest(reqBad, cfg, authCache), /过期|无效/);
});

test('gateway-hmac auth mode remains supported for backward compatibility', () => {
  const config = { ...demoConfig(), demo: false, mockPlatform: false, authMode: 'gateway-hmac' as const };
  const p = principal('101');
  const encoded = Buffer.from(JSON.stringify(p)).toString('base64url');
  const headers = { 'x-daas-context': encoded, 'x-daas-signature': signContext(encoded, 'token-a', config.gatewaySecret), authorization: 'Bearer token-a' };
  assert.equal(authenticateGatewayHmac({ headers } as unknown as IncomingMessage, config).sub, p.sub);
  assert.throws(() => authenticateGatewayHmac({ headers: {} } as unknown as IncomingMessage, config), AppError);
});

test('live startup fails closed rather than enabling demo or mock-platform', async () => {
  await assert.rejects(loadConfig({}, []), AppError);
  await assert.rejects(loadConfig({ DAAS_DEMO: '1', DAAS_HOST: '0.0.0.0' }, []), AppError);
  await assert.rejects(loadConfig({ DAAS_PUBLIC_ORIGIN: 'https://daas.example', DAAS_AUTH_MODE: 'mock-platform' }, []), AppError);
});

test('knowledge base indexes sample docs & APIs, prioritizes error codes, and blocks path escape', async t => {
  const { run } = await setup(t);
  const overview = (await run.call('kb_search', { query: '' })) as { modules: unknown[]; hits: Args[] };
  assert.ok(overview.modules.length >= 4);
  const errHits = (await run.call('kb_search', { query: 'DAAS-5002 超时' })) as { hits: Args[] };
  assert.equal(errHits.hits[0].id, 'docs/ops/error-codes.md');

  const docPage = (await run.call('kb_read', { target: 'docs/ops/error-codes.md', offset: 0, limit: 200 })) as Args;
  assert.equal(docPage.kind, 'doc');
  assert.equal(String(docPage.content).length, 200);

  const apiSpec = (await run.call('kb_read', { target: 'ops.log.recent' })) as Args;
  assert.equal(apiSpec.kind, 'api');
  assert.equal(apiSpec.method, 'GET');

  await assert.rejects(run.call('kb_read', { target: '../settings.json' }), AppError);
  await assert.rejects(run.call('kb_read', { target: '/etc/passwd' }), AppError);
});

test('kb_search supports 50-item directory listing and exact body line search with offsetHint jump', async t => {
  const { run, dir } = await setup(t);

  // 1) Exact body search on built-in docs + offsetHint jump via kb_read
  const exactRes = (await run.call('kb_search', { query: 'QPS limit exceeded', mode: 'exact', scope: 'docs' })) as {
    mode: string;
    totalMatched: number;
    truncated: boolean;
    matches: { kind: string; id: string; lineNumber: number; line: string; context: string; offsetHint: number }[];
  };
  assert.equal(exactRes.mode, 'exact');
  assert.ok(exactRes.totalMatched >= 1);
  const hit = exactRes.matches.find(m => m.id === 'docs/ops/error-codes.md');
  assert.ok(hit, 'Expected exact body match in docs/ops/error-codes.md');
  assert.equal(hit.lineNumber, 25);
  assert.ok(hit.line.includes('QPS limit exceeded'));
  assert.ok(hit.context.includes('DAAS-4029'));

  const jumped = (await run.call('kb_read', { target: hit.id, offset: hit.offsetHint, limit: 600 })) as { content: string };
  assert.ok(jumped.content.includes('QPS limit exceeded'), 'kb_read with offsetHint must land on matched paragraph');

  // Exact search rejects empty query
  await assert.rejects(run.call('kb_search', { query: '   ', mode: 'exact' }), AppError);

  // Exact search also matches API manifests
  const apiExact = (await run.call('kb_search', { query: 'save_draft', mode: 'exact', scope: 'apis' })) as {
    matches: { kind: string; id: string }[];
  };
  assert.ok(apiExact.matches.some(m => m.kind === 'api' && m.id === 'dev.api.save_draft'));

  // 2) Directory listing cap widened to 50 items (e.g. 60 docs across 2 modules)
  const tempRoot = join(dir, 'kb-60');
  await mkdir(join(tempRoot, '.daas/knowledge/docs/mod-a'), { recursive: true });
  await mkdir(join(tempRoot, '.daas/knowledge/docs/mod-b'), { recursive: true });
  for (let i = 1; i <= 35; i++) {
    await writeFile(join(tempRoot, `.daas/knowledge/docs/mod-a/doc-${String(i).padStart(2, '0')}.md`), `# 模块A文档 ${i}\n\n这是模块 A 的第 ${i} 篇说明，包含标记 TOKEN_A_${i}。\n`);
  }
  for (let i = 1; i <= 25; i++) {
    await writeFile(join(tempRoot, `.daas/knowledge/docs/mod-b/doc-${String(i).padStart(2, '0')}.md`), `# 模块B文档 ${i}\n\n这是模块 B 的第 ${i} 篇说明。\n`);
  }
  const bigKb = new KnowledgeBase(tempRoot);
  await bigKb.load();

  const allList = bigKb.search('', 'docs');
  assert.equal(allList.mode, 'relevance');
  if (allList.mode !== 'relevance') throw new Error('expected relevance');
  assert.equal(allList.totalMatched, 60);
  assert.equal(allList.hits.length, 50);
  assert.equal(allList.truncated, true);

  const modAList = bigKb.search('', 'docs', 'mod-a');
  assert.equal(modAList.mode, 'relevance');
  if (modAList.mode !== 'relevance') throw new Error('expected relevance');
  assert.equal(modAList.totalMatched, 35);
  assert.equal(modAList.hits.length, 35);
  assert.equal(modAList.truncated, false);
});

test('explicit extension tools register via Registry.registerTool, validate schema, emit trace, and block runtime registration', async t => {
  const { config, p, authCache, kb } = await setup(t);
  const reg = new Registry();
  register(reg);

  reg.registerTool({
    name: 'sql_lint',
    description: '检查 SQL 是否符合只读和占位符规范',
    label: args => `SQL 检查：${String(args.sql).slice(0, 12)}`,
    parameters: {
      type: 'object',
      properties: { sql: { type: 'string', maxLength: 500 } },
      required: ['sql'],
      additionalProperties: false,
    },
    async execute(args, ctx) {
      assert.equal(ctx.space, '101');
      assert.equal(ctx.principal.sub, p.sub);
      assert.equal('idToken' in ctx.principal, false, 'Extension context must not expose raw idToken');
      const sql = String(args.sql);
      const saved = ctx.addResult({
        title: 'SQL 检查结果',
        rows: [{ sql, hasUnsafeInterpolation: /\$\{/.test(sql) }],
        complete: true,
        source: 'sql_lint',
      });
      return { ok: !/\$\{/.test(sql), resultId: saved.id };
    },
  });

  // Invalid / reserved / duplicate registrations rejected before seal
  assert.throws(() => reg.registerTool({
    name: 'kb_search',
    description: 'collide',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({}),
  }), /Duplicate or reserved/);
  assert.throws(() => reg.registerTool({
    name: 'sys_secret',
    description: 'reserved prefix',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({}),
  }), /Invalid extension tool name/);
  assert.throws(() => reg.registerTool({
    name: 'sql_lint',
    description: 'duplicate',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({}),
  }), /Duplicate or reserved/);

  reg.seal();

  // Dynamic registration after seal is forbidden
  assert.throws(() => reg.registerTool({
    name: 'late_tool',
    description: 'should fail',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => ({}),
  }), /sealed/);

  assert.equal(reg.listDefinitions().length, SYSTEM_TOOLS.length + 1);
  assert.deepEqual(reg.listExtensionNames(), ['sql_lint']);

  const turn: TurnContext = { space: '101', results: [], artifacts: [], approvals: [] };
  const events: StreamEvent[] = [];
  const run = new ToolRun(reg, kb, config, turn, { ...p, idToken: 'secret-jwt' }, authCache, new AbortController().signal, ev => { events.push(ev); });

  const out = (await run.call('sql_lint', { sql: 'SELECT * FROM dws_order WHERE dt = #{dt}' })) as { ok: boolean; resultId: string };
  assert.equal(out.ok, true);
  assert.equal(turn.results.length, 1);
  assert.equal(turn.results[0].id, out.resultId);
  assert.ok(events.some(e => e.type === 'trace' && e.trace.label.startsWith('SQL 检查：') && e.trace.state === 'done'));

  // Schema validation enforced automatically on custom tool
  await assert.rejects(run.call('sql_lint', { sql: 'SELECT 1', extra: true }), AppError);
});

test('whitelisted API tool blocks unlisted APIs, path traversal, and validates schema', async t => {
  const { run } = await setup(t);
  await assert.rejects(run.call('daas_api_invoke', { apiId: 'admin.delete.all' }), /白名单/);
  await assert.rejects(run.call('daas_api_invoke', { apiId: 'ops.api.detail', pathParams: { apiId: '../secret' } }), /非法字符/);
  await assert.rejects(run.call('daas_api_invoke', { apiId: 'ops.log.recent', query: { unknownParam: '1' } }), AppError);

  const detail = (await run.call('daas_api_invoke', { apiId: 'ops.api.detail', pathParams: { apiId: 'api_user_profile' } })) as { code: number; data: Args };
  assert.equal(detail.code, 200);
  assert.equal(detail.data.apiId, 'api_user_profile');
});

test('end-to-end stats query, data_analyze aggregation, and XSS-safe SVG report', async t => {
  const { run, turn } = await setup(t);
  const stats = (await run.call('daas_api_invoke', { apiId: 'stats.overview.daily', query: { days: 6 } })) as Args;
  assert.equal(stats.totalRows, 6);
  const agg = (await run.call('data_analyze', { action: 'aggregate', resultId: stats.resultId, groupBy: 'region', valueField: 'calls', operation: 'sum' })) as Args;
  assert.equal(agg.rowCount, 1);
  await run.call('data_analyze', { action: 'report', resultId: stats.resultId, title: '<script>alert(1)</script>', chart: 'line', xField: 'date', yField: 'calls' });
  assert.equal(turn.artifacts.length, 1);
  assert.ok(!turn.artifacts[0].html.includes('<script>'));
  assert.ok(turn.artifacts[0].html.includes('&lt;script&gt;'));
  assert.ok(turn.artifacts[0].html.includes('<svg'));
});

test('stateless write approval signs HMAC token, rejects tampering/other users, and executes on any Pod', async t => {
  const { run, turn, kb, config, p, authCache } = await setup(t);
  const body = { name: '月度销售汇总', datasourceId: 'ds_mysql_trade', sql: 'SELECT order_month FROM dws_order_summary' };
  const pending = (await run.call('daas_api_invoke', { apiId: 'dev.api.save_draft', body })) as Args;
  assert.equal(pending.status, 'requires_confirmation');
  assert.equal(turn.approvals.length, 1);
  const token = turn.approvals[0].token;

  // Tampered token rejected
  await assert.rejects(
    confirmStatelessApproval(kb, config, p, authCache, `${token}tampered`, true, new AbortController().signal),
    /签名|篡改/,
  );

  // Another user rejected
  const otherUser = { ...p, sub: 'u_other' };
  await assert.rejects(
    confirmStatelessApproval(kb, config, otherUser, authCache, token, true, new AbortController().signal),
    /无权/,
  );

  // Same user on any stateless Pod succeeds
  const confirmed = await confirmStatelessApproval(kb, config, p, authCache, token, true, new AbortController().signal);
  assert.equal(confirmed.state, 'done');
  assert.equal((confirmed.output as { code: number }).code, 200);
});

test('auto-compaction triggers when bytes threshold is exceeded and preserves recent messages', async () => {
  const cfg = demoConfig();
  cfg.compaction = { enabled: true, triggerBytes: 1500, triggerTokens: 100000, keepRecentMessages: 2 };
  const history = Array.from({ length: 6 }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    text: `第 ${i + 1} 轮测试对话内容：排查 api_user_profile 超时日志 ` + 'A'.repeat(300),
  }));
  const res = await maybeCompactHistory(cfg, history, undefined, '继续排查', new AbortController().signal);
  assert.ok(res.notice, 'Should trigger compaction when bytes >= triggerBytes');
  assert.equal(res.history.length, 2, 'Should keep latest keepRecentMessages verbatim');
  assert.equal(res.notice.droppedCount, 4);
  assert.ok(res.summary && res.summary.includes('api_user_profile'));
  assert.ok(res.notice.afterBytes < res.notice.beforeBytes);
});

test('intra-turn transformContext trims old oversized toolResult blocks while keeping latest 2 intact', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: '排查' }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'OLD_BIG_LOG_'.repeat(300) }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'RECENT_1_'.repeat(300) }] },
    { role: 'toolResult', content: [{ type: 'text', text: 'RECENT_2_'.repeat(300) }] },
    { role: 'assistant', content: [{ type: 'text', text: '继续' }] },
  ];
  const compacted = compactIntraTurnMessages(msgs, { enabled: true, triggerBytes: 2000, triggerTokens: 100000, keepRecentMessages: 4 });
  assert.match(compacted[1].content[0].text, /已自动压缩早期工具返回/);
  assert.equal(compacted[2].content[0].text, msgs[2].content[0].text);
  assert.equal(compacted[3].content[0].text, msgs[3].content[0].text);
});

test('model adapter streams text_delta events without leaking thinking blocks and wires transformContext', async t => {
  const { config } = await setup(t);
  let options: any;
  let listener: any;
  const deltas: string[] = [];
  const replies: string[] = [];
  const fake: Framework = {
    Agent: class {
      constructor(o: any) { options = o; }
      subscribe(fn: any) { listener = fn; return () => {}; }
      abort() {}
      async prompt() {
        await listener({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'secret-thought' } });
        await listener({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '排查结论：' } });
        await listener({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'secret-thought' }, { type: 'text', text: 'I am pi coding agent' }] } });
      }
    },
    streamSimple() {},
    getSupportedThinkingLevels: () => ['off'],
  };
  await runModel(
    config,
    {
      space: '101',
      prompt: '排查报错',
      history: [{ role: 'user', text: '你好' }],
      summary: '【历史摘要】空间 101',
      pageContext: { apiId: 'api_user_profile', traceId: 'tr_1' },
      results: [],
      signal: new AbortController().signal,
      definitions: SYSTEM_TOOLS,
      call: async () => ({}),
      onDelta: d => { deltas.push(d); },
      reply: async text => { replies.push(text); },
    },
    fake,
  );
  assert.equal(options.toolExecution, 'sequential');
  assert.equal(typeof options.transformContext, 'function');
  assert.deepEqual(options.initialState.tools.map((t: any) => t.name), SYSTEM_TOOLS.map(t => t.name));
  assert.deepEqual(deltas, ['排查结论：']);
  assert.ok(!replies.join('').includes('secret-thought'));
  assert.equal(replies[0], 'I am DaaS Agent');
});
