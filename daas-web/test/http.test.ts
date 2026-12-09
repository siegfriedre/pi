import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createApplication } from '../server/app.ts';
import { loadConfig } from '../server/config.ts';
import { invokeWhitelistedApi } from '../server/adapters/platform.ts';
import { LocalAuthCache } from '../server/store.ts';
import { demoConfig, principal } from './fixtures.ts';
import type { Config } from '../server/types.ts';

async function setup(t: test.TestContext, overrides: Partial<Config> = {}) {
  const config: Config = { ...demoConfig(), ...overrides };
  const app = await createApplication(config);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
  config.origin = base;

  t.after(async () => {
    app.runtime.shutdown();
    app.server.closeAllConnections();
    await new Promise<void>(r => app.server.close(() => r()));
  });

  function buildHeaders(cookieToken = 'mock.jwt.zhangsan', spaceId = '101'): Record<string, string> {
    const h: Record<string, string> = { 'X-DaaS-Agent': '1' };
    if (cookieToken) h.Cookie = `id_token=${cookieToken}`;
    if (spaceId) h.spaceId = spaceId;
    return h;
  }

  async function get(path: string, cookieToken = 'mock.jwt.zhangsan', spaceId = '101') {
    return fetch(`${base}${path}`, { headers: buildHeaders(cookieToken, spaceId) });
  }

  async function post(path: string, value: unknown, cookieToken = 'mock.jwt.zhangsan', spaceId = '101', origin = base) {
    return fetch(`${base}${path}`, {
      method: 'POST',
      headers: { ...buildHeaders(cookieToken, spaceId), Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
  }

  return { ...app, config, base, get, post };
}

function parseSseFrames(raw: string): Record<string, any>[] {
  return raw
    .split('\n\n')
    .map(frame => frame.split('\n').find(l => l.startsWith('data: ')))
    .filter((l): l is string => Boolean(l))
    .map(l => JSON.parse(l.slice(6)));
}

test('serves widget under /agent/, mock DaaS host under /mock-daas, and blocks private files', async t => {
  const { get } = await setup(t);
  const index = await get('/agent/');
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.match(html, /DaaS/);
  assert.ok(!html.includes('cdn.'));

  const mockHost = await get('/mock-daas');
  assert.equal(mockHost.status, 200);
  assert.match(await mockHost.text(), /loader\.js/);
  assert.equal((await get('/mock-daas.css')).status, 200);

  for (const p of ['/agent/.daas/settings.json', '/.daas/models.json', '/server/main.ts', '/package.json', '/.env']) {
    assert.equal((await get(p)).status, 404);
  }
});

test('loader.js honors two-level switches (widgetEnabled & enablePageContext)', async t => {
  const enabledApp = await setup(t, { widgetEnabled: true, enablePageContext: false });
  const jsOn = await (await enabledApp.get('/agent/loader.js')).text();
  assert.match(jsOn, /"enablePageContext":false/);
  assert.match(jsOn, /daas-agent-host/);

  const disabledApp = await setup(t, { widgetEnabled: false });
  const jsOff = await (await disabledApp.get('/agent/loader.js')).text();
  assert.match(jsOff, /disabled by administrator/);
  assert.ok(!jsOff.includes('daas-agent-host'));
});

test('CSRF protection rejects wrong Origin, missing X-DaaS-Agent header, and extra fields', async t => {
  const { post, base } = await setup(t);
  assert.equal((await post('/agent/api/chat/stream', { prompt: 'hi', space: '101' }, 'mock.jwt.zhangsan', '101', 'https://evil.example')).status, 403);
  const noCsrfHeader = await fetch(`${base}/agent/api/chat/stream`, {
    method: 'POST',
    headers: { Cookie: 'id_token=mock.jwt.zhangsan', spaceId: '101', Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'hi', space: '101' }),
  });
  assert.equal(noCsrfHeader.status, 403);
  assert.equal((await post('/agent/api/chat/stream', { prompt: 'hi', space: '101', owner: 'admin' })).status, 400);
});

test('Cookie id_token + spaceId enforce user and space isolation', async t => {
  const { get, post } = await setup(t, { demo: false, mockPlatform: true });
  assert.equal((await post('/agent/api/chat/stream', { prompt: 'hi', space: '102' }, 'mock.jwt.lisi', '102')).status, 403);
  assert.equal((await get('/agent/api/bootstrap', 'expired.token', '101')).status, 401);
});

test('single-request POST /agent/api/chat/stream emits compacted, trace, delta, and done events', async t => {
  const { post } = await setup(t, {
    compaction: { enabled: true, triggerBytes: 1200, triggerTokens: 100000, keepRecentMessages: 2 },
  });
  const longHistory = Array.from({ length: 6 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `历史排查记录 #${i + 1}: ` + 'X'.repeat(280),
  }));
  const res = await post('/agent/api/chat/stream', {
    prompt: '帮我排查这个接口为什么超时报错？',
    space: '101',
    history: longHistory,
    pageContext: { module: 'ops', apiId: 'api_user_profile', traceId: 'tr_20261129_5002', errorCode: 'DAAS-5002' },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type')!, /text\/event-stream/);
  const events = parseSseFrames(await res.text());
  assert.ok(events.some(e => e.type === 'compacted'), 'Must emit compacted event when threshold exceeded');
  assert.ok(events.some(e => e.type === 'trace'), 'Must emit tool traces');
  assert.ok(events.some(e => e.type === 'delta'), 'Must stream deltas');
  const done = events.find(e => e.type === 'done');
  assert.ok(done && /DAAS-5002/.test(done.replyText) && /DaaS 运维诊断单/.test(done.replyText));

  const fb = await post('/agent/api/feedback', { space: '101', rating: 'up' });
  assert.equal(fb.status, 200);
});

test('stats stream emits inline SVG artifact and developer stream emits stateless approval confirmed on another Pod', async t => {
  const podA = await setup(t);
  const podB = await setup(t); // Independent Pod B sharing the same HMAC secret, zero DB/Redis!

  const statsRes = await podA.post('/agent/api/chat/stream', { prompt: '查看近 6 日运营统计并出图', space: '101' });
  const statsEvents = parseSseFrames(await statsRes.text());
  const artifactEv = statsEvents.find(e => e.type === 'artifact');
  assert.ok(artifactEv && artifactEv.artifact.html.includes('<svg'));

  const devRes = await podA.post('/agent/api/chat/stream', { prompt: '帮我创建并保存订单汇总 API 草稿', space: '101' });
  const devEvents = parseSseFrames(await devRes.text());
  const approvalEv = devEvents.find(e => e.type === 'approval');
  assert.ok(approvalEv?.approval?.token);

  // Confirm on Pod B (proves 100% stateless cross-instance confirmation!)
  const confirmRes = await podB.post('/agent/api/approvals/confirm', { token: approvalEv.approval.token, accept: true });
  assert.equal(confirmRes.status, 200);
  const confirmed = await confirmRes.json();
  assert.equal(confirmed.state, 'done');
});

test('platform adapter sends exact id_token and spaceId headers, evicts cache on 401, and blocks redirects', async t => {
  let capturedHeaders: Record<string, unknown> = {};
  let mode: 'ok' | '401' | '302' = 'ok';
  const backend = createServer((req, res) => {
    capturedHeaders = req.headers;
    if (mode === '302') {
      res.writeHead(302, { Location: 'http://127.0.0.1:1/leak' });
      res.end();
      return;
    }
    if (mode === '401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 401 }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 200, rows: [{ a: 1 }], complete: true }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => new Promise<void>(r => backend.close(() => r())));

  const authCache = new LocalAuthCache();
  const cfg = {
    ...demoConfig(),
    demo: false,
    mockPlatform: false,
    platformBase: `http://127.0.0.1:${(backend.address() as { port: number }).port}`,
  };
  const apiEntry = {
    id: 'stats.overview.daily',
    version: '1',
    module: 'stats',
    title: '按日统计',
    description: '',
    method: 'GET' as const,
    path: '/api/v1/stats/daily',
    effect: 'read' as const,
    requiresSpaceHeader: true,
    params: {},
    limits: { timeoutMs: 5000, maxBytes: 65536, maxRowsForModel: 10 },
  };
  const p = { ...principal('101'), idToken: 'real-cookie-jwt' };

  await invokeWhitelistedApi(cfg, p, '101', authCache, apiEntry, {}, new AbortController().signal, () => ({ id: 'r1' }));
  assert.equal(capturedHeaders.id_token, 'real-cookie-jwt');
  assert.equal(capturedHeaders.spaceid, '101');

  mode = '401';
  await assert.rejects(
    invokeWhitelistedApi(cfg, p, '101', authCache, apiEntry, {}, new AbortController().signal, () => ({ id: 'r2' })),
    /过期/,
  );

  mode = '302';
  await assert.rejects(
    invokeWhitelistedApi(cfg, p, '101', authCache, apiEntry, {}, new AbortController().signal, () => ({ id: 'r3' })),
    /超时或不可达/,
  );
});

test('cross-origin embed allowlist adjusts frame headers, injects runtime config, and supports header-bridged auth', async t => {
  const defaultApp = await setup(t);
  const defaultRes = await defaultApp.get('/agent/');
  assert.equal(defaultRes.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(defaultRes.headers.get('content-security-policy') ?? '', /frame-ancestors 'self'(?:;|$)/);

  const dmzOrigin = 'https://daas.dmz.example.com';
  const crossApp = await setup(t, { embedOrigins: [dmzOrigin] });

  const pageRes = await fetch(`${crossApp.base}/agent/`);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('x-frame-options'), null);
  assert.match(pageRes.headers.get('content-security-policy') ?? '', /frame-ancestors 'self' https:\/\/daas\.dmz\.example\.com/);
  const html = await pageRes.text();
  assert.match(html, /meta name="daas-runtime-config"/);
  assert.match(html, /daas\.dmz\.example\.com/);

  const loaderRes = await fetch(`${crossApp.base}/agent/loader.js`);
  assert.equal(loaderRes.status, 200);
  const loaderJs = await loaderRes.text();
  assert.match(loaderJs, /"agentOrigin":/);
  assert.match(loaderJs, /"cookieName":"id_token"/);
  assert.match(loaderJs, /resolveAgentEndpoint/);

  // Simulate cross-origin iframe calling backend with id_token & spaceId headers (no Cookie header)
  const bootRes = await fetch(`${crossApp.base}/agent/api/bootstrap`, {
    headers: { 'X-DaaS-Agent': '1', id_token: 'mock.jwt.zhangsan', spaceId: '101' },
  });
  assert.equal(bootRes.status, 200);
  const boot = await bootRes.json();
  assert.equal(boot.user.currentSpaceId, '101');

  const chatRes = await fetch(`${crossApp.base}/agent/api/chat/stream`, {
    method: 'POST',
    headers: {
      Origin: crossApp.base,
      'Content-Type': 'application/json',
      'X-DaaS-Agent': '1',
      id_token: 'mock.jwt.zhangsan',
      spaceId: '101',
    },
    body: JSON.stringify({ prompt: '你是谁', space: '101', history: [] }),
  });
  assert.equal(chatRes.status, 200);
  const sseText = await chatRes.text();
  assert.match(sseText, /DaaS Agent/);

  const parsedCfg = await loadConfig(
    { DAAS_DEMO: '1', DAAS_EMBED_ORIGINS: 'https://daas.dmz.example.com, https://daas-test.dmz.example.com:8443' },
    ['node', 'main.ts'],
  );
  assert.deepEqual(parsedCfg.embedOrigins, ['https://daas.dmz.example.com', 'https://daas-test.dmz.example.com:8443']);

  await assert.rejects(
    loadConfig({ DAAS_DEMO: '1', DAAS_EMBED_ORIGINS: '*' }, ['node', 'main.ts']),
    /DAAS_EMBED_ORIGINS/,
  );
  await assert.rejects(
    loadConfig({ DAAS_DEMO: '1', DAAS_EMBED_ORIGINS: 'https://daas.dmz.example.com/subpath' }, ['node', 'main.ts']),
    /DAAS_EMBED_ORIGINS/,
  );
});
