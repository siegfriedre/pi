import { createApplication } from './app.ts';
import { loadConfig } from './config.ts';
import { publicError } from './safety.ts';

try {
  const config = await loadConfig();
  const app = await createApplication(config);
  const explicitPort = Boolean(process.env.DAAS_PORT);
  let attempts = 0;

  const tryListen = (port: number) => {
    app.server.listen(port, config.host);
  };

  app.server.on('listening', () => {
    const addr = app.server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
    config.port = actualPort;
    if (!process.env.DAAS_PUBLIC_ORIGIN) {
      config.origin = `http://localhost:${actualPort}`;
    }
    const baseUrl = `http://localhost:${actualPort}`;
    const widgetUrl = `${baseUrl}${config.basePath || ''}/`;
    console.log(`DaaS Agent 已启动：${widgetUrl}${config.demo ? '（固定演示模式）' : ''}`);
    if (!config.demo && config.modelProfile) {
      const m = config.modelProfile.model;
      console.log(`当前已启用真实模型：${m.provider} / ${m.id} (${m.baseUrl})`);
    }
    if (config.demo || config.mockPlatform) {
      console.log(`模拟 DaaS 平台体验页（推荐打开）：${baseUrl}/mock-daas`);
    }
  });

  app.server.on('error', (err: NodeJS.ErrnoException) => {
    if ((err.code === 'EADDRINUSE' || err.code === 'EACCES') && (config.demo || config.mockPlatform) && !explicitPort && attempts < 10) {
      attempts++;
      const nextPort = config.port + attempts;
      console.warn(`端口 ${nextPort - 1} 已被占用，自动尝试端口 ${nextPort}…`);
      tryListen(nextPort);
      return;
    }
    const reason = err.code === 'EADDRINUSE'
      ? `端口 ${config.port} 已被其他进程占用（可通过设置环境变量 DAAS_PORT 更换端口）。`
      : `请检查端口 ${config.port} 与网络配置（${err.code ?? 'ERROR'}）。`;
    console.error(`DaaS 服务启动失败：${reason}`);
    process.exitCode = 1;
  });

  tryListen(config.port);

  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      app.runtime.shutdown();
      app.server.close();
    });
  }
} catch (error) {
  console.error(publicError(error).message);
  process.exitCode = 1;
}
