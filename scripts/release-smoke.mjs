import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const root = process.argv[2];
let requests = 0;
let currentCase;
let expectedToolCount = 4;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, currentCase.authorization);
    assert.equal(req.headers['x-company-key'], 'header-test-key');
    assert.equal(req.headers['user-agent'], 'DaaS-Agent/0.1');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const payload = JSON.parse(raw);
    assert.equal(payload.tools.length, expectedToolCount);
    assert.equal(payload.model, currentCase.model);
    assert.equal(payload.max_tokens, 1024);
    assert.equal(payload.temperature, 0.6);
    if (currentCase.extraBody) {
      assert.deepEqual(payload.vllm_xargs, { route: 'daas-intranet' });
    }
    assert.ok(payload.messages.some(m => m.role === 'system' && m.content.includes('DaaS Agent')));
    assert.ok(!JSON.stringify(payload).includes('local-test-key'));
    if (currentCase.reasoning) {
      assert.deepEqual(payload.thinking, { type: 'enabled' });
      assert.equal(payload.reasoning_effort, 'max');
    } else {
      assert.equal(payload.reasoning_effort, undefined);
    }
    const first = requests++ % 2 === 0;
    if (!first) assert.ok(payload.messages.some(message => message.role === 'tool'));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const delta = first
      ? {
          role: 'assistant',
          tool_calls: [{ index: 0, id: 'call-kb', type: 'function', function: { name: 'kb_search', arguments: '{"query":"DAAS-5002"}' } }],
        }
      : { role: 'assistant', content: 'DaaS 发布包验证通过。SELECT PI() AS value;' };
    const chunk = {
      id: 'mock',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: currentCase.model,
      choices: [{ index: 0, delta, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: String(e) } }));
  }
});

server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const { runModel } = await import(pathToFileURL(join(root, 'server/adapters/model.ts')).href);
  const { Registry } = await import(pathToFileURL(join(root, 'server/registry.ts')).href);
  const { default: register } = await import(pathToFileURL(join(root, '.daas/index.ts')).href);
  const { loadConfig } = await import(pathToFileURL(join(root, 'server/config.ts')).href);
  const registry = new Registry();
  register(registry);
  registry.seal();
  const definitions = registry.listDefinitions();
  assert.ok(definitions.length >= 4);
  expectedToolCount = definitions.length;
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  await writeFile(
    join(root, '.daas/models.json'),
    JSON.stringify({
      providers: {
        company: {
          api: 'openai-completions',
          baseUrl,
          apiKey: '${LOCAL_MODEL_KEY}',
          headers: { 'X-Company-Key': '$LOCAL_HEADER_KEY' },
          compat: { supportsDeveloperRole: false, supportsStore: false, supportsReasoningEffort: true, thinkingFormat: 'deepseek', maxTokensField: 'max_tokens' },
          models: [
            { id: 'thinking-model', reasoning: true, thinkingLevelMap: { off: null, high: 'max' }, maxTokens: 1024, samplingParams: { temperature: 0.6 } },
            { id: 'fast-model', reasoning: false, maxTokens: 1024, samplingParams: { temperature: 0.6 } },
          ],
        },
        headerOnly: {
          api: 'openai-completions',
          baseUrl,
          authHeader: false,
          headers: { 'X-Company-Key': '$LOCAL_HEADER_KEY' },
          compat: { maxTokensField: 'max_tokens' },
          extraBody: { vllm_xargs: { route: 'daas-intranet' } },
          models: [{ id: 'keyless', maxTokens: 1024, samplingParams: { temperature: 0.6 } }],
        },
      },
    }),
  );

  const env = {
    DAAS_PUBLIC_ORIGIN: baseUrl,
    DAAS_AUTH_VERIFY_URL: `${baseUrl}/me`,
    LOCAL_MODEL_KEY: 'local-test-key',
    LOCAL_HEADER_KEY: 'header-test-key',
  };

  let calls = 0;
  for (const scenario of [
    { provider: 'company', model: 'thinking-model', thinkingLevel: 'high', reasoning: true, authorization: 'Bearer local-test-key' },
    { provider: 'company', model: 'fast-model', thinkingLevel: 'off', reasoning: false, authorization: 'Bearer local-test-key' },
    { provider: 'headerOnly', model: 'keyless', thinkingLevel: 'off', reasoning: false, extraBody: true, authorization: undefined },
  ]) {
    currentCase = scenario;
    await writeFile(
      join(root, '.daas/settings.json'),
      JSON.stringify({
        defaultProvider: scenario.provider,
        defaultModel: scenario.model,
        defaultThinkingLevel: scenario.thinkingLevel,
        storageMode: 'memory',
      }),
    );
    const selected = await loadConfig(env, [], root);
    const deltas = [];
    const replies = [];
    await runModel(selected, {
      space: '101',
      prompt: '排查 DAAS-5002',
      history: [],
      results: [],
      signal: AbortSignal.timeout(20000),
      definitions,
      async call(name, args) {
        assert.equal(name, 'kb_search');
        assert.deepEqual(args, { query: 'DAAS-5002' });
        calls++;
        return { modules: [], hits: [] };
      },
      async onDelta(d) { deltas.push(d); },
      async reply(text) { replies.push(text); },
    });
    assert.match(replies.join(''), /DaaS 发布包验证通过/);
    assert.match(replies.join(''), /SELECT PI\(\)/);
    assert.match(deltas.join(''), /DaaS 发布包验证通过/);
  }
  assert.equal(calls, 3);
  assert.equal(requests, 6);
} finally {
  server.closeAllConnections();
  await new Promise(done => server.close(done));
}
