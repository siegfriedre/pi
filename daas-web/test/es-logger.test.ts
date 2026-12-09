import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApplication } from '../server/app.ts';
import { loadConfig } from '../server/config.ts';
import { EsLogger, resolveEsIndexName } from '../server/es-logger.ts';
import { AppError } from '../server/safety.ts';
import type { EsLogConfig } from '../server/types.ts';
import { demoConfig } from './fixtures.ts';

function makeEsConfig(url: string, overrides: Partial<EsLogConfig> = {}): EsLogConfig {
  return {
    enabled: true,
    url,
    indexPrefix: 'daas-agent-chat',
    indexMode: 'static',
    username: 'daas_writer',
    password: 'test-es-password',
    flushIntervalMs: 60000,
    batchSize: 20,
    maxQueueSize: 500,
    timeoutMs: 2000,
    circuitBreakerThreshold: 3,
    circuitBreakerCooldownMs: 30000,
    ...overrides,
  };
}

test('resolveEsIndexName supports static (default), monthly, and daily modes', () => {
  const d = new Date('2026-12-07T09:30:00.000Z');
  assert.equal(resolveEsIndexName('daas-agent-chat', 'static', d), 'daas-agent-chat');
  assert.equal(resolveEsIndexName('daas-agent-chat', 'monthly', d), 'daas-agent-chat-2026.12');
  assert.equal(resolveEsIndexName('daas-agent-chat', 'daily', d), 'daas-agent-chat-2026.12.07');
});

test('EsLogger writes ES 7.6 NDJSON /_bulk with Basic Auth, omits pod/tenant/traceId, and correlates turnId', async t => {
  const received: { url: string; contentType: string; auth: string; actions: unknown[]; docs: Record<string, unknown>[] }[] = [];
  const es = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const lines = raw.trim().split('\n');
    const actions: unknown[] = [];
    const docs: Record<string, unknown>[] = [];
    for (let i = 0; i < lines.length; i += 2) {
      actions.push(JSON.parse(lines[i]));
      docs.push(JSON.parse(lines[i + 1]));
    }
    received.push({
      url: req.url ?? '',
      contentType: String(req.headers['content-type'] ?? ''),
      auth: String(req.headers.authorization ?? ''),
      actions,
      docs,
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ took: 2, errors: false, items: [] }));
  });
  es.listen(0, '127.0.0.1');
  await once(es, 'listening');
  t.after(() => new Promise<void>(r => es.close(() => r())));

  const baseUrl = `http://127.0.0.1:${(es.address() as { port: number }).port}`;
  const logger = new EsLogger(makeEsConfig(baseUrl));
  t.after(() => logger.close(500));

  logger.recordChatTurn({
    sessionId: 'sess-001',
    turnId: 'turn-001',
    userId: 'u_zhangsan',
    userName: '张三',
    spaceId: '101',
    prompt: '帮我排查 DAAS-5002',
    replyText: '排查结论：缺少联合索引',
    historyCount: 2,
    compacted: false,
    modelId: 'deepseek-v4',
    tools: ['kb_search', 'daas_api_invoke:ops.log.recent'],
    durationMs: 1234,
    status: 'ok',
  });
  logger.recordFeedback({
    sessionId: 'sess-001',
    turnId: 'turn-001',
    userId: 'u_zhangsan',
    userName: '张三',
    spaceId: '101',
    rating: 'up',
  });
  logger.recordApprovalConfirm({
    approvalId: 'apr-001',
    apiId: 'dev.api.save_draft',
    userId: 'u_zhangsan',
    userName: '张三',
    spaceId: '101',
    accept: true,
    state: 'done',
  });

  await logger.flush();

  assert.equal(received.length, 1);
  assert.equal(received[0].url, '/_bulk', 'Must NOT pass ?refresh=true on ES 7.6 bulk');
  assert.equal(received[0].contentType, 'application/x-ndjson');
  assert.equal(received[0].auth, `Basic ${Buffer.from('daas_writer:test-es-password').toString('base64')}`);
  assert.deepEqual(received[0].actions[0], { index: { _index: 'daas-agent-chat' } });
  assert.equal(received[0].docs.length, 3);

  const [chatDoc, fbDoc, aprDoc] = received[0].docs;
  assert.equal(chatDoc.eventType, 'chat_turn');
  assert.equal(chatDoc.sessionId, 'sess-001');
  assert.equal(chatDoc.turnId, 'turn-001');
  assert.equal(chatDoc.historyCount, 2);
  assert.equal(chatDoc.durationMs, 1234);
  assert.equal('pod' in chatDoc, false);
  assert.equal('tenant' in chatDoc, false);
  assert.equal('traceId' in chatDoc, false);

  assert.equal(fbDoc.eventType, 'feedback');
  assert.equal(fbDoc.sessionId, 'sess-001');
  assert.equal(fbDoc.turnId, 'turn-001');
  assert.equal(fbDoc.rating, 'up');

  assert.equal(aprDoc.eventType, 'approval_confirm');
  assert.equal(aprDoc.approvalId, 'apr-001');
  assert.equal(aprDoc.apiId, 'dev.api.save_draft');
  assert.equal(logger.stats().flushed, 3);
});

test('EsLogger opens circuit breaker when ES is down, drops oldest on queue overflow, and never throws', async t => {
  let attempts = 0;
  const brokenEs = createServer((_req, res) => {
    attempts++;
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{"error":"unavailable"}');
  });
  brokenEs.listen(0, '127.0.0.1');
  await once(brokenEs, 'listening');
  t.after(() => new Promise<void>(r => brokenEs.close(() => r())));

  const baseUrl = `http://127.0.0.1:${(brokenEs.address() as { port: number }).port}`;
  const logger = new EsLogger(makeEsConfig(baseUrl, {
    batchSize: 5,
    maxQueueSize: 3,
    circuitBreakerThreshold: 2,
    circuitBreakerCooldownMs: 60000,
  }));
  t.after(() => logger.close(200));

  // Trigger 2 consecutive failures -> opens circuit
  logger.recordFeedback({ userId: 'u1', userName: 'A', spaceId: '101', rating: 'up' });
  await logger.flush();
  logger.recordFeedback({ userId: 'u1', userName: 'A', spaceId: '101', rating: 'down' });
  await logger.flush();

  assert.equal(attempts, 2);
  assert.equal(logger.stats().circuitOpen, true);

  // Subsequent flush while circuit is open must NOT hit ES at all
  for (let i = 0; i < 6; i++) {
    logger.recordFeedback({ turnId: `t-${i}`, userId: 'u1', userName: 'A', spaceId: '101', rating: 'up' });
  }
  await logger.flush();
  assert.equal(attempts, 2, 'Circuit breaker must skip ES calls during cooldown');
  assert.equal(logger.stats().queued, 3, 'Bounded queue must never exceed maxQueueSize');
  assert.equal(logger.stats().dropped, 3, 'Overflow entries must drop oldest safely');
});

test('loadConfig reads esLog URL from settings.json, password from env, and rejects plaintext password in settings.json', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'daas-es-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, '.daas/prompts'), { recursive: true });
  await writeFile(join(dir, '.daas/prompts/base.md'), '你是 DaaS Agent。');
  await writeFile(join(dir, '.daas/prompts/common.md'), '通用规范。');
  await writeFile(join(dir, '.daas/prompts/domains.md'), '业务场景。');

  // 1) Plaintext password inside settings.json must fail closed
  await writeFile(join(dir, '.daas/settings.json'), JSON.stringify({
    esLog: { enabled: true, url: 'http://127.0.0.1:9200', username: 'u', password: 'leaked-password' },
  }));
  await assert.rejects(loadConfig({ DAAS_DEMO: '1' }, [], dir), AppError);

  // 2) Valid settings.json URL + env DAAS_ES_PASSWORD works with static default indexMode
  await writeFile(join(dir, '.daas/settings.json'), JSON.stringify({
    esLog: { enabled: true, url: 'http://127.0.0.1:9200', indexPrefix: 'daas-agent-chat', username: 'daas_writer' },
  }));
  const cfg = await loadConfig({ DAAS_DEMO: '1', DAAS_ES_PASSWORD: 'secret-from-env' }, [], dir);
  assert.equal(cfg.esLog?.enabled, true);
  assert.equal(cfg.esLog?.url, 'http://127.0.0.1:9200');
  assert.equal(cfg.esLog?.indexPrefix, 'daas-agent-chat');
  assert.equal(cfg.esLog?.indexMode, 'static');
  assert.equal(cfg.esLog?.username, 'daas_writer');
  assert.equal(cfg.esLog?.password, 'secret-from-env');
});

test('end-to-end HTTP chat/stream + feedback correlates turnId into ES without delaying SSE', async t => {
  const docs: Record<string, unknown>[] = [];
  const es = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const lines = raw.trim().split('\n');
    for (let i = 1; i < lines.length; i += 2) docs.push(JSON.parse(lines[i]));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ errors: false, items: [] }));
  });
  es.listen(0, '127.0.0.1');
  await once(es, 'listening');
  t.after(() => new Promise<void>(r => es.close(() => r())));

  const esUrl = `http://127.0.0.1:${(es.address() as { port: number }).port}`;
  const cfg = demoConfig();
  cfg.esLog = makeEsConfig(esUrl, { batchSize: 10, flushIntervalMs: 60000 });
  const app = await createApplication(cfg);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => new Promise<void>(r => app.server.close(() => r())));

  const port = (app.server.address() as { port: number }).port;
  cfg.origin = `http://127.0.0.1:${port}`;
  const base = `http://127.0.0.1:${port}/agent`;
  const headers = {
    'Content-Type': 'application/json',
    Origin: cfg.origin,
    'X-DaaS-Agent': '1',
    Cookie: 'id_token=mock.jwt.zhangsan; spaceId=101',
    spaceId: '101',
  };

  const streamRes = await fetch(`${base}/api/chat/stream`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ prompt: '你是谁？', space: '101', sessionId: 'sess-e2e-1', history: [] }),
  });
  assert.equal(streamRes.status, 200);
  const sseText = await streamRes.text();
  const doneLine = sseText.split('\n').find(l => l.includes('"type":"done"'));
  assert.ok(doneLine, 'Expected done SSE event');
  const doneEv = JSON.parse(doneLine.slice(6)) as { turnId?: string; replyText: string };
  assert.ok(doneEv.turnId && doneEv.turnId.length > 5, 'Expected turnId on done event');

  const fbRes = await fetch(`${base}/api/feedback`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ space: '101', sessionId: 'sess-e2e-1', rating: 'up', turnId: doneEv.turnId }),
  });
  assert.equal(fbRes.status, 200);

  await app.esLogger.flush();
  assert.equal(docs.length, 2);
  assert.equal(docs[0].eventType, 'chat_turn');
  assert.equal(docs[0].sessionId, 'sess-e2e-1');
  assert.equal(docs[0].turnId, doneEv.turnId);
  assert.equal(docs[1].eventType, 'feedback');
  assert.equal(docs[1].sessionId, 'sess-e2e-1');
  assert.equal(docs[1].turnId, doneEv.turnId);
  assert.equal(docs[1].rating, 'up');
});
