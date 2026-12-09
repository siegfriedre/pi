import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { APP_ROOT, loadConfig } from '../server/config.ts';
import { parseModelProfiles, resolveConfigValue, loadModelProfiles } from '../server/models.ts';
import type { ModelDefinition } from '../server/models.ts';
import { loadSystemPrompt } from '../server/prompts.ts';
import { AppError, brand, publicError } from '../server/safety.ts';
import { runModel, isContextOverflowError, isRetryableLlmError, type Framework } from '../server/adapters/model.ts';
import { SYSTEM_TOOLS } from '../server/registry.ts';
import { demoConfig } from './fixtures.ts';

function document() {
  return {
    providers: {
      company: {
        api: 'openai-completions',
        baseUrl: 'https://model.invalid/v1',
        apiKey: '${TEST_KEY}',
        headers: { 'X-Company-Key': '$HEADER_KEY' },
        compat: { supportsDeveloperRole: false, supportsStore: false, thinkingFormat: 'deepseek' },
        models: [
          {
            id: 'flash',
            name: '公司模型',
            reasoning: true,
            contextWindow: 65536,
            maxTokens: 4096,
            thinkingLevelMap: { off: null, high: 'high', max: 'max' },
            input: ['text', 'image'],
            compat: { supportsReasoningEffort: true },
            samplingParams: { temperature: 0.6 },
          },
        ],
      },
    },
  };
}

const env = { TEST_KEY: 'unit-secret', HEADER_KEY: 'header-secret' };
async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'daas-models-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.daas'));
  await cp(join(APP_ROOT, '.daas/prompts'), join(root, '.daas/prompts'), { recursive: true });
  return root;
}
const vars = { ...env, DAAS_PUBLIC_ORIGIN: 'http://localhost:3210', DAAS_AUTH_VERIFY_URL: 'http://localhost:8080/api/v1/auth/me' };
const settings = { defaultProvider: 'company', defaultModel: 'flash', defaultThinkingLevel: 'high', storageMode: 'memory' };

test('provider/models format preserves model metadata, headers, compatibility and thinking', () => {
  const profiles = parseModelProfiles(document(), settings, env);
  const p = profiles.default;
  assert.equal(p.model.id, 'flash');
  assert.equal(p.model.provider, 'company');
  assert.equal(p.apiKey, 'unit-secret');
  assert.equal(p.model.reasoning, true);
  assert.equal(p.thinkingLevel, 'high');
  assert.equal(p.model.thinkingLevelMap?.off, null);
  assert.deepEqual(p.model.input, ['text', 'image']);
  assert.equal(p.model.maxTokens, 4096);
  assert.equal(p.headers['x-company-key'], 'header-secret');
  assert.equal(p.headers['User-Agent'], 'DaaS-Agent/0.1');
  assert.deepEqual(p.model.compat, { supportsDeveloperRole: false, supportsStore: false, thinkingFormat: 'deepseek', supportsReasoningEffort: true });
  assert.ok(!JSON.stringify(p.model).includes('secret'));
});

test('minimal model defaults and single-model selection need no invented catalog', () => {
  const d = { providers: { local: { api: 'openai-completions', baseUrl: 'http://localhost:9999/v1', apiKey: 'literal', models: [{ id: 'only' }] } } };
  const p = parseModelProfiles(d, {}, {}).default;
  assert.equal(p.model.name, 'only');
  assert.equal(p.model.contextWindow, 128000);
  assert.equal(p.model.maxTokens, 16384);
  assert.equal(p.thinkingLevel, 'off');
});

test('literal and explicit environment value semantics match modern models.json', () => {
  assert.equal(resolveConfigValue('$TEST_KEY', env, 'apiKey'), 'unit-secret');
  assert.equal(resolveConfigValue('Bearer ${TEST_KEY}', env, 'headers'), 'Bearer unit-secret');
  assert.equal(resolveConfigValue('TEST_KEY', env, 'apiKey'), 'TEST_KEY');
  assert.equal(resolveConfigValue('$$literal$!suffix', {}, 'apiKey'), '$literal!suffix');
  assert.equal(resolveConfigValue('${TEST_KEY}', { TEST_KEY: '$OTHER' }, 'apiKey'), '$OTHER');
});

for (const [label, value] of [
  ['shell', '!cat /etc/passwd'],
  ['spaced shell', '  !echo key'],
  ['missing env', '$MISSING'],
  ['empty env', '${EMPTY}'],
  ['invalid interpolation', '${x:-fallback}'],
  ['unclosed variable', '${TEST_KEY'],
  ['line break', 'abc\r\ndef'],
] as const) {
  test(`secret resolver rejects ${label} without exposing its value`, () => {
    assert.throws(() => resolveConfigValue(value, { ...env, EMPTY: '' }, 'apiKey'), (e: unknown) => e instanceof AppError && !e.message.includes(value));
  });
}

test('explicit Authorization supports header-only authentication and false disables automatic Bearer', () => {
  const d = document();
  delete (d.providers.company as Partial<typeof d.providers.company>).apiKey;
  Object.assign(d.providers.company, { authHeader: false, headers: { 'X-API-Key': '$TEST_KEY' } });
  const p = parseModelProfiles(d, settings, env).default;
  assert.equal(p.headers.Authorization, null);
  assert.equal(p.apiKey, 'daas-header-auth');
});

test('startup reads dedicated models.json and unified prompt files without legacy model env', async t => {
  const root = await setup(t);
  await writeFile(join(root, '.daas/models.json'), JSON.stringify(document()));
  await writeFile(join(root, '.daas/settings.json'), JSON.stringify(settings));
  const c = await loadConfig(vars, [], root);
  assert.equal(c.modelProfile?.model.provider, 'company');
  assert.ok(c.systemPrompt.includes('DaaS Agent'));
  assert.ok(c.systemPrompt.includes('kb_search'));
});

test('broken or explicit-missing model file never falls back to legacy credentials', async t => {
  const root = await setup(t);
  const legacy = { DAAS_MODEL_KEY: 'legacy', DAAS_MODEL_BASE_URL: 'http://localhost:9/v1' };
  await writeFile(join(root, '.daas/models.json'), '{"apiKey":"never-print-me", broken');
  await assert.rejects(loadModelProfiles(root, {}, legacy), (e: unknown) => e instanceof AppError && !e.message.includes('never-print-me'));
  await assert.rejects(loadModelProfiles(root, {}, { ...legacy, DAAS_MODELS_FILE: 'missing.json' }), AppError);
});

test('missing prompt file fails rather than reverting to an unrelated persona', async t => {
  const root = await setup(t);
  await rm(join(root, '.daas/prompts/base.md'));
  await assert.rejects(loadSystemPrompt(root), /提示词文件/);
});

test('identity normalization does not corrupt SQL, code, identifiers, or quoted data', () => {
  for (const input of ['SELECT PI() AS value;', '```sql\nSELECT PI()\n```', '变量 pi 和 ChatGPT 字段', '说明：I am pi coding agent', '`I am pi`', 'pi = 3.14159']) {
    assert.equal(brand(input), input);
  }
  assert.equal(brand('我是 pi。'), '我是 DaaS Agent。');
});

test('runtime adapter forwards selected provider, thought settings, metadata and secret headers', async () => {
  const c = demoConfig();
  c.modelProfile = parseModelProfiles(document(), settings, env).default;
  c.systemPrompt = await loadSystemPrompt(APP_ROOT);
  let selected: ModelDefinition | undefined;
  let options: Record<string, unknown> | undefined;
  let state: Record<string, unknown> | undefined;
  let listener: ((event: unknown) => void | Promise<void>) | undefined;
  const replies: string[] = [];
  const sdk: Framework = {
    Agent: class {
      constructor(o: Record<string, any>) {
        state = o.initialState;
        this.stream = () => o.streamFn(o.initialState.model, {}, { reasoning: o.initialState.thinkingLevel });
      }
      stream: () => void;
      subscribe(fn: (e: unknown) => void | Promise<void>) { listener = fn; return () => {}; }
      abort() {}
      async prompt() {
        this.stream();
        await listener?.({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'not-public' }, { type: 'text', text: 'SELECT PI() AS value;' }] } });
      }
    },
    getSupportedThinkingLevels: () => ['high', 'max'],
    streamSimple(model: ModelDefinition, _ctx: unknown, opts: Record<string, unknown>) { selected = model; options = opts; },
  };
  await runModel(
    c,
    {
      space: '101',
      prompt: '分析',
      history: [],
      results: [],
      signal: new AbortController().signal,
      definitions: SYSTEM_TOOLS,
      call: async () => ({}),
      onDelta: () => {},
      reply: async text => { replies.push(text); },
    },
    sdk,
  );
  assert.equal(selected?.provider, 'company');
  assert.equal(selected?.reasoning, true);
  assert.equal(options?.reasoning, 'high');
  assert.equal(options?.apiKey, 'unit-secret');
  assert.equal((options?.headers as Record<string, string>)['x-company-key'], 'header-secret');
  assert.equal((state?.model as ModelDefinition).compat.supportsReasoningEffort, true);
  assert.ok(!JSON.stringify(state).includes('unit-secret'));
  assert.deepEqual(replies, ['SELECT PI() AS value;']);
});

test('checked-in example loads with explicit secret and retains original thinking-level map', async () => {
  const doc = JSON.parse(await readFile(join(APP_ROOT, '.daas/models.example.json'), 'utf8'));
  const config = JSON.parse(await readFile(join(APP_ROOT, '.daas/settings.example.json'), 'utf8'));
  const p = parseModelProfiles(doc, config, { DEEPSEEK_API_KEY: 'test-only' });
  assert.equal(p.default.model.id, 'deepseek-flash');
  assert.equal(p.default.thinkingLevel, 'low');
  assert.equal(p.default.model.thinkingLevelMap?.off, 'none');
});

test('extraBody supports custom vLLM request body fields and blocks overriding core protocol keys', async () => {
  const d = document();
  Object.assign(d.providers.company, { extraBody: { spaces_between_special_tokens: false, chat_template_kwargs: { enable_thinking: true } } });
  Object.assign(d.providers.company.models[0], { extraBody: { vllm_xargs: { biz_tag: 'daas' } } });
  const parsed = parseModelProfiles(d, settings, env).default;
  assert.deepEqual(parsed.model.extraBody, {
    spaces_between_special_tokens: false,
    chat_template_kwargs: { enable_thinking: true },
    vllm_xargs: { biz_tag: 'daas' },
  });

  // Verify runModel forwards extraBody via onPayload to streamSimple
  const c = demoConfig();
  c.modelProfile = parsed;
  c.systemPrompt = await loadSystemPrompt(APP_ROOT);
  let finalPayload: Record<string, unknown> | undefined;
  const sdk: Framework = {
    Agent: class {
      stream: () => Promise<void>;
      constructor(o: Record<string, any>) {
        this.stream = async () => { await o.streamFn(o.initialState.model, {}, {}); };
      }
      subscribe() { return () => {}; }
      abort() {}
      async prompt() { await this.stream(); }
    },
    getSupportedThinkingLevels: () => ['high', 'max'],
    async streamSimple(_model: ModelDefinition, _ctx: unknown, opts: Record<string, any>) {
      finalPayload = await opts.onPayload({ model: 'flash', messages: [], stream: true }, _model);
    },
  };
  await runModel(c, {
    space: '101',
    prompt: '测试 vLLM extraBody',
    history: [],
    results: [],
    signal: new AbortController().signal,
    definitions: SYSTEM_TOOLS,
    call: async () => ({}),
    onDelta: () => {},
    reply: async () => {},
  }, sdk);
  assert.equal(finalPayload?.spaces_between_special_tokens, false);
  assert.deepEqual(finalPayload?.vllm_xargs, { biz_tag: 'daas' });

  for (const forbiddenKey of ['messages', 'tools', 'stream', 'model', 'tool_choice']) {
    const bad = document();
    Object.assign(bad.providers.company, { extraBody: { [forbiddenKey]: 'override' } });
    assert.throws(() => parseModelProfiles(bad, settings, env), /extraBody/);
  }
});

function fakeStream(events: any[], finalMessage: any) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const ev of events) yield ev;
    },
    result: async () => finalMessage,
  };
}

function makeFakeAgentClass() {
  return class FakeAgent {
    private streamFn: (m: any, ctx: any, opts: any) => any;
    private state: any;
    private listener?: (ev: any) => void | Promise<void>;
    constructor(o: Record<string, any>) {
      this.streamFn = o.streamFn;
      this.state = { ...o.initialState, messages: [...(o.initialState.messages ?? [])] };
    }
    subscribe(fn: (e: unknown) => void | Promise<void>) { this.listener = fn; return () => {}; }
    abort() {}
    async prompt(text: string) {
      this.state.messages.push({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() });
      const response = this.streamFn(this.state.model, { systemPrompt: this.state.systemPrompt, messages: [...this.state.messages] }, {});
      let startCount = 0;
      for await (const ev of response) {
        if (ev.type === 'start') {
          startCount++;
          assert.equal(startCount, 1, 'Resilient stream must emit start at most once');
        } else if (ev.type === 'text_delta') {
          await this.listener?.({ type: 'message_update', assistantMessageEvent: ev, message: ev.partial });
        } else if (ev.type === 'done' || ev.type === 'error') {
          const finalMsg = await response.result();
          this.state.messages.push(finalMsg);
          await this.listener?.({ type: 'message_end', message: finalMsg });
          return;
        }
      }
    }
  };
}

test('LLM resilience retries 4 times on transient 429/5xx/network errors and fails fast on 401', async () => {
  assert.equal(isRetryableLlmError('429 Too Many Requests'), true);
  assert.equal(isRetryableLlmError('503 Service Unavailable'), true);
  assert.equal(isRetryableLlmError('read ECONNRESET'), true);
  assert.equal(isRetryableLlmError('401 Unauthorized: invalid_api_key'), false);
  assert.equal(isContextOverflowError('This model maximum context length is 65536 tokens'), true);

  const c = demoConfig();
  c.modelProfile = parseModelProfiles(document(), settings, env).default;
  c.systemPrompt = await loadSystemPrompt(APP_ROOT);

  let attempts = 0;
  const statuses: string[] = [];
  const replies: string[] = [];
  const errors = ['503 Service Unavailable', '429 Too Many Requests', 'read ECONNRESET', '504 Gateway Timeout'];
  const sdk: Framework = {
    Agent: makeFakeAgentClass(),
    getSupportedThinkingLevels: () => ['high', 'max'],
    streamSimple(model: ModelDefinition) {
      const idx = attempts++;
      if (idx < 4) {
        const errMsg = { role: 'assistant', model: model.id, stopReason: 'error', errorMessage: errors[idx], content: [] };
        return fakeStream([{ type: 'error', reason: 'error', error: errMsg }], errMsg);
      }
      const okMsg = { role: 'assistant', model: model.id, stopReason: 'stop', content: [{ type: 'text', text: '重试第 4 次后成功返回。' }] };
      return fakeStream(
        [
          { type: 'start', partial: { ...okMsg, content: [] } },
          { type: 'text_delta', delta: '重试第 4 次后成功返回。', partial: okMsg },
          { type: 'done', reason: 'stop', message: okMsg },
        ],
        okMsg,
      );
    },
  };

  await runModel(
    c,
    {
      space: '101', prompt: '测试重试', history: [], results: [], signal: new AbortController().signal,
      definitions: SYSTEM_TOOLS, call: async () => ({}), onDelta: () => {},
      onStatus: (label, st) => { if (st !== 'done' && label) statuses.push(label); },
      reply: async text => { replies.push(text); },
    },
    sdk,
    { retryDelaysMs: [1, 2, 4, 8], jitter: false },
  );
  assert.equal(attempts, 5);
  assert.equal(statuses.length, 4);
  assert.match(statuses[0], /第 1\/4 次/);
  assert.match(statuses[3], /第 4\/4 次/);
  assert.deepEqual(replies, ['重试第 4 次后成功返回。']);

  // Non-retryable 401 should fail on first attempt without retrying
  let authAttempts = 0;
  const authFailSdk: Framework = {
    Agent: makeFakeAgentClass(),
    getSupportedThinkingLevels: () => ['high', 'max'],
    streamSimple(model: ModelDefinition) {
      authAttempts++;
      const errMsg = { role: 'assistant', model: model.id, stopReason: 'error', errorMessage: '401 Unauthorized', content: [] };
      return fakeStream([{ type: 'error', reason: 'error', error: errMsg }], errMsg);
    },
  };
  await assert.rejects(
    runModel(
      c,
      {
        space: '101', prompt: '测试 401', history: [], results: [], signal: new AbortController().signal,
        definitions: SYSTEM_TOOLS, call: async () => ({}), onDelta: () => {}, reply: async () => {},
      },
      authFailSdk,
      { retryDelaysMs: [1, 2, 4, 8], jitter: false },
    ),
    /模型调用未成功/,
  );
  assert.equal(authAttempts, 1);
});

test('LLM resilience performs breakpoint continuation on mid-stream disconnect', async () => {
  const c = demoConfig();
  c.modelProfile = parseModelProfiles(document(), settings, env).default;
  c.systemPrompt = await loadSystemPrompt(APP_ROOT);

  let callIndex = 0;
  let resumePromptSeen = '';
  const deltas: string[] = [];
  const replies: string[] = [];
  const sdk: Framework = {
    Agent: makeFakeAgentClass(),
    getSupportedThinkingLevels: () => ['high', 'max'],
    streamSimple(model: ModelDefinition, ctx: any) {
      const idx = callIndex++;
      if (idx === 0) {
        const partial = { role: 'assistant', model: model.id, stopReason: 'error', errorMessage: 'premature close', content: [{ type: 'text', text: '排查建议：先检查' }] };
        return fakeStream(
          [
            { type: 'start', partial: { ...partial, content: [] } },
            { type: 'text_delta', delta: '排查建议：先检查', partial },
            { type: 'error', reason: 'error', error: partial },
          ],
          partial,
        );
      }
      resumePromptSeen = JSON.stringify(ctx.messages.slice(-2));
      const cont = { role: 'assistant', model: model.id, stopReason: 'stop', content: [{ type: 'text', text: '连接池配置。' }] };
      return fakeStream(
        [
          { type: 'start', partial: { ...cont, content: [] } },
          { type: 'text_delta', delta: '连接池配置。', partial: cont },
          { type: 'done', reason: 'stop', message: cont },
        ],
        cont,
      );
    },
  };

  await runModel(
    c,
    {
      space: '101', prompt: '给建议', history: [], results: [], signal: new AbortController().signal,
      definitions: SYSTEM_TOOLS, call: async () => ({}),
      onDelta: d => { deltas.push(d); },
      reply: async text => { replies.push(text); },
    },
    sdk,
    { retryDelaysMs: [1, 2, 4, 8], jitter: false },
  );
  assert.equal(callIndex, 2);
  assert.match(resumePromptSeen, /排查建议：先检查/);
  assert.match(resumePromptSeen, /紧接着末尾继续输出/);
  assert.equal(deltas.join(''), '排查建议：先检查连接池配置。');
  assert.deepEqual(replies, ['排查建议：先检查连接池配置。']);
});

test('LLM resilience shrinks context and retries once on context window overflow', async () => {
  const c = demoConfig();
  c.modelProfile = parseModelProfiles(document(), settings, env).default;
  c.systemPrompt = await loadSystemPrompt(APP_ROOT);

  let callIndex = 0;
  let firstSize = 0;
  let secondSize = 0;
  const replies: string[] = [];
  const sdk: Framework = {
    Agent: makeFakeAgentClass(),
    getSupportedThinkingLevels: () => ['high', 'max'],
    streamSimple(model: ModelDefinition, ctx: any) {
      const idx = callIndex++;
      const size = JSON.stringify(ctx.messages).length;
      if (idx === 0) {
        firstSize = size;
        const errMsg = { role: 'assistant', model: model.id, stopReason: 'error', errorMessage: 'maximum context length is 65536 tokens', content: [] };
        return fakeStream([{ type: 'error', reason: 'error', error: errMsg }], errMsg);
      }
      secondSize = size;
      const okMsg = { role: 'assistant', model: model.id, stopReason: 'stop', content: [{ type: 'text', text: '精简上下文后回答成功。' }] };
      return fakeStream(
        [
          { type: 'start', partial: { ...okMsg, content: [] } },
          { type: 'text_delta', delta: '精简上下文后回答成功。', partial: okMsg },
          { type: 'done', reason: 'stop', message: okMsg },
        ],
        okMsg,
      );
    },
  };

  const hugeHistory = Array.from({ length: 10 }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    text: `历史消息 ${i}：` + '长文本数据'.repeat(1200),
  }));

  await runModel(
    c,
    {
      space: '101', prompt: '总结一下', history: hugeHistory, results: [], signal: new AbortController().signal,
      definitions: SYSTEM_TOOLS, call: async () => ({}), onDelta: () => {},
      reply: async text => { replies.push(text); },
    },
    sdk,
    { retryDelaysMs: [1, 2, 4, 8], jitter: false },
  );
  assert.equal(callIndex, 2);
  assert.ok(secondSize < firstSize / 2, `Expected shrunk context (${secondSize}) to be much smaller than initial (${firstSize})`);
  assert.deepEqual(replies, ['精简上下文后回答成功。']);
});

test('LLM resilience auto-continues once seamlessly when output hits maxTokens (stopReason=length)', async () => {
  const c = demoConfig();
  c.modelProfile = parseModelProfiles(document(), settings, env).default;
  c.systemPrompt = await loadSystemPrompt(APP_ROOT);

  let callIndex = 0;
  const deltas: string[] = [];
  const replies: string[] = [];
  const sdk: Framework = {
    Agent: makeFakeAgentClass(),
    getSupportedThinkingLevels: () => ['high', 'max'],
    streamSimple(model: ModelDefinition) {
      const idx = callIndex++;
      if (idx === 0) {
        const cutMsg = { role: 'assistant', model: model.id, stopReason: 'length', content: [{ type: 'text', text: '建议添加联合索' }] };
        return fakeStream(
          [
            { type: 'start', partial: { ...cutMsg, content: [] } },
            { type: 'text_delta', delta: '建议添加联合索', partial: cutMsg },
            { type: 'done', reason: 'length', message: cutMsg },
          ],
          cutMsg,
        );
      }
      const restMsg = { role: 'assistant', model: model.id, stopReason: 'stop', content: [{ type: 'text', text: '引 (dt, status)。' }] };
      return fakeStream(
        [
          { type: 'start', partial: { ...restMsg, content: [] } },
          { type: 'text_delta', delta: '引 (dt, status)。', partial: restMsg },
          { type: 'done', reason: 'stop', message: restMsg },
        ],
        restMsg,
      );
    },
  };

  await runModel(
    c,
    {
      space: '101', prompt: '写完整优化方案', history: [], results: [], signal: new AbortController().signal,
      definitions: SYSTEM_TOOLS, call: async () => ({}),
      onDelta: d => { deltas.push(d); },
      reply: async text => { replies.push(text); },
    },
    sdk,
    { retryDelaysMs: [1, 2, 4, 8], jitter: false },
  );
  assert.equal(callIndex, 2);
  assert.equal(deltas.join(''), '建议添加联合索引 (dt, status)。');
  assert.deepEqual(replies, ['建议添加联合索引 (dt, status)。']);
});
