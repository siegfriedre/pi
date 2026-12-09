import { APP_ROOT } from '../server/config.ts';
import type { Config, Principal } from '../server/types.ts';
import { parseModelProfiles } from '../server/models.ts';

export function demoConfig(): Config {
  const profiles = parseModelProfiles(
    { providers: { test: { api: 'openai-completions', baseUrl: 'http://localhost:12345/v1', apiKey: 'test-secret', models: [{ id: 'test-model' }] } } },
    {},
    {},
  );
  return {
    demo: true,
    mockPlatform: true,
    host: '127.0.0.1',
    port: 0,
    origin: 'http://localhost:3210',
    embedOrigins: [],
    basePath: '/agent',
    root: APP_ROOT,
    widgetEnabled: true,
    enablePageContext: true,
    authMode: 'mock-platform',
    cookieName: 'id_token',
    spaceHeaderName: 'spaceId',
    authVerifyUrl: '',
    authCacheTtlMs: 45000,
    gatewaySecret: 'x'.repeat(40),
    compaction: {
      enabled: true,
      triggerBytes: 512000,
      triggerTokens: 64000,
      keepRecentMessages: 6,
    },
    modelProfile: profiles.default,
    systemPrompt: '你是 DaaS Agent 测试助手。',
    maxTurns: 18,
    taskTimeoutMs: 5000,
    platformBase: '',
  };
}

export function principal(spaceId = '101'): Principal {
  return {
    sub: 'u_zhangsan',
    tenant: 'daas-corp',
    name: '张三',
    exp: Math.floor(Date.now() / 1000) + 300,
    spaces: [
      { id: '101', name: '订单业务空间 (101)' },
      { id: '102', name: '用户增长空间 (102)' },
    ],
    idToken: 'mock.jwt.zhangsan',
    spaceId,
  };
}
