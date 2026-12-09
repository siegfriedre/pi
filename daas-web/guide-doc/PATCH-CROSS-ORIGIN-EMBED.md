# 改动指导：支持跨域名直连嵌入（DMZ 主站嵌入办公网 Agent 容器）

> **给内网 AI 的执行说明**：本改动共涉及 **5 个核心源码文件**（`daas-web/server/types.ts`、`daas-web/server/config.ts`、`daas-web/server/app.ts`、`daas-web/public/loader.js`、`daas-web/public/app.js`）以及 **2 个测试文件**（`daas-web/test/fixtures.ts`、`daas-web/test/http.test.ts`）。
> 请严格保留各文件中现有的业务逻辑与安全校验，仅按以下精确步骤改动。改完后执行 `npm run check`、`npm test`、`npm run build` 验证。

---

## 改动目标与原理

- 解决「DMZ 主站（如 `https://daas.dmz.example.com`）与办公网 Agent 容器（如 `https://agent.office.example.com`）**不同域名、且 DMZ 不能反代办公网**」的跨源嵌入场景：
  1. 新增可选白名单配置 `DAAS_EMBED_ORIGINS`（别名 `DAAS_EMBED_ORIGIN`，逗号分隔多个 Origin，也可配在 `settings.json` 的 `embedOrigins`）；**不配置时 100% 保持原严格同源行为**。
  2. 配置白名单后，后端自动移除 `X-Frame-Options: SAMEORIGIN`，将 CSP `frame-ancestors` 设为 `'self' <白名单 Origin>`，并向 `index.html` 注入 CSP 安全的 `<meta name="daas-runtime-config">`（零内联脚本）。
  3. `loader.js` 自动从 `document.currentScript.src` 推导后端容器的完整 `origin` 与挂载路径（彻底修复 `iframe` 请求主站域名导致 `styles.css`/`app.js` 404 的问题）；跨源时自动读取主站 Cookie 中的 `id_token` / `spaceId`，通过严格指定 `targetOrigin` 的 `postMessage` 桥接到 `iframe` 纯内存中。
  4. `app.js` 按白名单校验收发 `postMessage`，将桥接来的 `id_token` / `spaceId` 仅保存于 JS 内存（**不落盘 `localStorage`**），并随请求头发送给后端容器（后端 `server/adapters/auth.ts` 已原生支持从请求头读取）。

---

## 精确改动步骤

### 文件 1：`daas-web/server/types.ts`

在 `Config` 接口中 `origin: string;` 之后新增 `embedOrigins` 字段：

由：
```ts
  origin: string;
  basePath: string;
```
改为：
```ts
  origin: string;
  /** Optional allowlist of external host origins permitted to embed the widget iframe (e.g. DMZ main site). */
  embedOrigins: string[];
  basePath: string;
```

---

### 文件 2：`daas-web/server/config.ts`

#### 第 1 处：在 `normalizeBasePath(...)` 函数之后新增 `parseEmbedOrigins(...)`

```ts
function parseEmbedOrigins(local: Record<string, unknown>, env: NodeJS.ProcessEnv): string[] {
  const rawEnv = env.DAAS_EMBED_ORIGINS ?? env.DAAS_EMBED_ORIGIN;
  const items: string[] = [];
  if (typeof rawEnv === 'string') {
    for (const part of rawEnv.split(',')) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  } else if (Array.isArray(local.embedOrigins)) {
    for (const item of local.embedOrigins) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new AppError('CONFIG_ERROR', '跨源嵌入白名单 settings.embedOrigins 必须为非空地址数组。');
      }
      items.push(item.trim());
    }
  } else if (typeof local.embedOrigins === 'string') {
    for (const part of local.embedOrigins.split(',')) {
      const trimmed = part.trim();
      if (trimmed) items.push(trimmed);
    }
  }
  if (items.length > 20) {
    throw new AppError('CONFIG_ERROR', '跨源嵌入白名单 DAAS_EMBED_ORIGINS 最多允许 20 个地址。');
  }
  const out = new Set<string>();
  for (const item of items) {
    try {
      const url = new URL(item);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
        throw new Error('invalid');
      }
      out.add(url.origin);
    } catch {
      throw new AppError('CONFIG_ERROR', '跨源嵌入白名单 DAAS_EMBED_ORIGINS 必须为不含路径、凭据或通配符的 HTTP(S) Origin。');
    }
  }
  return [...out];
}
```

#### 第 2 处：在 `loadConfig(...)` 中解析并返回 `embedOrigins`

在 `const basePath = normalizeBasePath(...);` 后加一行：
```ts
  const embedOrigins = parseEmbedOrigins(local, env);
```

并在 `return { ... }` 对象中 `origin: new URL(origin).origin,` 后加一行：
```ts
    embedOrigins,
```

---

### 文件 3：`daas-web/server/app.ts`

#### 第 1 处：引入 `escapeHtml`

将 `./safety.ts` 导入改为：
```ts
import { AppError, authorizeSpace, escapeHtml, now, publicError, sanitizePageContext, validateCsrf } from './safety.ts';
```

#### 第 2 处：改造 `setSecurityHeaders` 根据 `config.embedOrigins` 动态设置嵌入响应头

将 `setSecurityHeaders` 由：
```ts
function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'",
  );
}
```
改为：
```ts
function setSecurityHeaders(res: ServerResponse, config: Config): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (config.embedOrigins.length === 0) {
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const frameAncestors = config.embedOrigins.length > 0
    ? `'self' ${config.embedOrigins.join(' ')}`
    : "'self'";
  res.setHeader(
    'Content-Security-Policy',
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors ${frameAncestors}`,
  );
}
```

并将 `createServer` 回调首行的 `setSecurityHeaders(res);` 改为：
```ts
    setSecurityHeaders(res, config);
```

#### 第 3 处：扩充 `/loader.js` 注入字段，并向 `/`（`index.html`）注入 `<meta name="daas-runtime-config">`

将 `/loader.js` 和 `WIDGET_STATIC` 处理段改为：
```ts
        const rawLoader = await readFile(resolve(config.root, 'public', 'loader.js'), 'utf8');
        const runtimeCfg = JSON.stringify({
          agentOrigin: config.origin,
          basePath: config.basePath || '',
          enablePageContext: config.enablePageContext,
          cookieName: config.cookieName,
          spaceHeaderName: config.spaceHeaderName,
        });
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(`const __DAAS_LOADER_CONFIG__ = ${runtimeCfg};\n${rawLoader}`);
        return;
      }

      if (req.method === 'GET' && Object.hasOwn(WIDGET_STATIC, path)) {
        const [file, contentType] = WIDGET_STATIC[path];
        res.writeHead(200, { 'Content-Type': contentType });
        if (path === '/') {
          const rawHtml = await readFile(resolve(config.root, 'public', file), 'utf8');
          const metaPayload = escapeHtml(JSON.stringify({
            embedOrigins: config.embedOrigins,
            cookieName: config.cookieName,
            spaceHeaderName: config.spaceHeaderName,
          }));
          const metaTag = `<meta name="daas-runtime-config" content="${metaPayload}">`;
          const injected = rawHtml.includes('</head>')
            ? rawHtml.replace('</head>', `  ${metaTag}\n</head>`)
            : `${metaTag}\n${rawHtml}`;
          res.end(injected);
          return;
        }
        res.end(await readFile(resolve(config.root, 'public', file)));
        return;
      }
```

---

### 文件 4：`daas-web/public/loader.js`

#### 第 1 处：自动从 `<script src="...">` 推导 `iframeSrc` 与 `targetOrigin`

将顶部：
```js
  const scriptTag = document.currentScript;
  let contextEnabled = cfg.enablePageContext !== false && scriptTag?.dataset?.context !== 'false';
  const autoOpen = scriptTag?.dataset?.autoOpen === 'true';
  const basePath = (cfg.basePath || '').replace(/\/$/, '');
  const iframeSrc = `${basePath || ''}/`;
  const targetOrigin = window.location.origin;
```
改为：
```js
  const scriptTag = document.currentScript;
  let contextEnabled = cfg.enablePageContext !== false && scriptTag?.dataset?.context !== 'false';
  const autoOpen = scriptTag?.dataset?.autoOpen === 'true';
  const cookieName = String(cfg.cookieName || 'id_token');
  const spaceHeaderName = String(cfg.spaceHeaderName || 'spaceId');
  const fallbackBasePath = (cfg.basePath || '').replace(/\/$/, '');

  function resolveAgentEndpoint() {
    if (scriptTag?.src) {
      try {
        const parsed = new URL(scriptTag.src, window.location.href);
        const dir = parsed.pathname.replace(/\/loader\.js$/i, '').replace(/\/$/, '');
        return { origin: parsed.origin, iframeSrc: `${parsed.origin}${dir}/` };
      } catch {}
    }
    const fallbackOrigin = typeof cfg.agentOrigin === 'string' && cfg.agentOrigin
      ? cfg.agentOrigin.replace(/\/$/, '')
      : window.location.origin;
    return { origin: fallbackOrigin, iframeSrc: `${fallbackOrigin}${fallbackBasePath || ''}/` };
  }

  const endpoint = resolveAgentEndpoint();
  const iframeSrc = endpoint.iframeSrc;
  const targetOrigin = endpoint.origin;
  const isCrossOrigin = targetOrigin !== window.location.origin;
```

#### 第 2 处：`parseHostContext` 改用动态 `spaceHeaderName`

将 `const cookieSpace = getCookie('spaceId');` 改为：
```js
    const cookieSpace = getCookie(spaceHeaderName);
```

#### 第 3 处：新增 `syncAuth` 并在 `ensureFrame` 加载时调用

在 `function syncContext()` 之前新增 `syncAuth`，并在 `frame.addEventListener('load', ...)` 内调用 `syncAuth(true);`：
```js
  let lastSentToken = '';
  let lastSentSpace = '';

  function syncAuth(force = false) {
    if (!isCrossOrigin || !frameReady) return;
    const token = getCookie(cookieName);
    const spaceId = getCookie(spaceHeaderName) || (window.__DAAS_SPACE_ID__ ? String(window.__DAAS_SPACE_ID__) : '');
    if (force || token !== lastSentToken || spaceId !== lastSentSpace) {
      lastSentToken = token;
      lastSentSpace = spaceId;
      postToIframe('daas:auth', { token, spaceId });
    }
  }

  function syncContext() {
    postToIframe('daas:context', parseHostContext());
  }

  function ensureFrame() {
    if (frame) return;
    frame = document.createElement('iframe');
    frame.src = iframeSrc;
    frame.title = 'DaaS Agent';
    frame.addEventListener('load', () => {
      frameReady = true;
      postToIframe('daas:embed', { embedded: true, wide: drawer.classList.contains('wide') });
      syncAuth(true);
      syncContext();
      if (pendingPrompt) {
        postToIframe('daas:prefill', pendingPrompt);
        pendingPrompt = null;
      }
    });
    drawer.appendChild(frame);
  }
```

#### 第 4 处：在事件监听和 `daas:ready` 握手时同步跨源凭证

将底部事件监听段：
```js
  window.addEventListener('daas-agent:space', e => {
    if (e?.detail?.spaceId) window.__DAAS_SPACE_ID__ = String(e.detail.spaceId);
    syncContext();
  });
  window.addEventListener('daas-agent:error', e => recordHostError(e?.detail));
  window.addEventListener('daas-agent:open', e => openDrawer(e?.detail || {}));
  window.addEventListener('hashchange', () => { lastExtraError = null; syncContext(); });
  window.addEventListener('popstate', () => { lastExtraError = null; syncContext(); });
  window.addEventListener('message', e => {
    if (e.origin !== targetOrigin) return;
    if (e.data?.type === 'daas:ready') {
      frameReady = true;
      postToIframe('daas:embed', { embedded: true, wide: drawer.classList.contains('wide') });
      syncContext();
```
改为：
```js
  window.addEventListener('daas-agent:space', e => {
    if (e?.detail?.spaceId) window.__DAAS_SPACE_ID__ = String(e.detail.spaceId);
    syncAuth(false);
    syncContext();
  });
  window.addEventListener('daas-agent:error', e => recordHostError(e?.detail));
  window.addEventListener('daas-agent:open', e => openDrawer(e?.detail || {}));
  window.addEventListener('hashchange', () => { lastExtraError = null; syncContext(); });
  window.addEventListener('popstate', () => { lastExtraError = null; syncContext(); });
  if (isCrossOrigin) {
    window.addEventListener('focus', () => syncAuth(false));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncAuth(false); });
    setInterval(() => syncAuth(false), 1000);
  }
  window.addEventListener('message', e => {
    if (e.origin !== targetOrigin) return;
    if (e.data?.type === 'daas:ready') {
      frameReady = true;
      postToIframe('daas:embed', { embedded: true, wide: drawer.classList.contains('wide') });
      syncAuth(true);
      syncContext();
```

---

### 文件 5：`daas-web/public/app.js`

#### 第 1 处：读取 `<meta name="daas-runtime-config">` 并新增跨源辅助函数

在 `const STORAGE_KEY = 'daas_agent_local_sessions_v1';` 之后，将 `state` 定义替换为：
```js
const STORAGE_KEY = 'daas_agent_local_sessions_v1';

function loadRuntimeConfig() {
  try {
    const raw = document.querySelector('meta[name="daas-runtime-config"]')?.getAttribute('content');
    if (!raw) return { embedOrigins: [], cookieName: 'id_token', spaceHeaderName: 'spaceId' };
    const parsed = JSON.parse(raw);
    return {
      embedOrigins: Array.isArray(parsed?.embedOrigins) ? parsed.embedOrigins.filter(x => typeof x === 'string') : [],
      cookieName: typeof parsed?.cookieName === 'string' && parsed.cookieName ? parsed.cookieName : 'id_token',
      spaceHeaderName: typeof parsed?.spaceHeaderName === 'string' && parsed.spaceHeaderName ? parsed.spaceHeaderName : 'spaceId',
    };
  } catch {
    return { embedOrigins: [], cookieName: 'id_token', spaceHeaderName: 'spaceId' };
  }
}

const RUNTIME_CFG = loadRuntimeConfig();
const COOKIE_NAME = RUNTIME_CFG.cookieName;
const SPACE_HEADER_NAME = RUNTIME_CFG.spaceHeaderName;
const ALLOWED_PARENT_ORIGINS = new Set([window.location.origin, ...RUNTIME_CFG.embedOrigins]);

const state = {
  bootstrap: null,
  space: '',
  lastCookieToken: '',
  parentOrigin: '',
  injectedToken: '',
  injectedSpace: '',
  authReceived: false,
  sessions: [],
  session: null,
  streaming: false,
  pageContext: null,
  contextDismissed: false,
  streamingText: '',
  embedded: window.parent !== window,
};

function resolveParentTargets() {
  if (state.parentOrigin) return [state.parentOrigin];
  if (document.referrer) {
    try {
      const refOrigin = new URL(document.referrer).origin;
      if (ALLOWED_PARENT_ORIGINS.has(refOrigin)) return [refOrigin];
    } catch {}
  }
  return [...ALLOWED_PARENT_ORIGINS];
}

function postToParent(msg) {
  if (window.parent === window) return;
  for (const origin of resolveParentTargets()) {
    try { window.parent.postMessage(msg, origin); } catch {}
  }
}

function buildAuthHeaders(extra = {}) {
  const headers = { 'X-DaaS-Agent': '1', ...extra };
  const effectiveSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace || state.space;
  if (effectiveSpace) headers[SPACE_HEADER_NAME] = effectiveSpace;
  const cookieToken = getCookie(COOKIE_NAME);
  if (!cookieToken && state.injectedToken) headers[COOKIE_NAME] = state.injectedToken;
  return headers;
}
```

#### 第 2 处：`apiJson` 与 `send` 统一使用 `buildAuthHeaders`

1. 将 `apiJson` 改为：
```js
async function apiJson(path, method = 'GET', data) {
  const headers = buildAuthHeaders(method === 'POST' ? { 'Content-Type': 'application/json' } : {});
  const res = await fetch(`./${path.replace(/^\//, '')}`, {
    method,
    credentials: 'same-origin',
    headers,
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error?.message ?? '请求未成功，请稍后重试。');
  return value;
}
```

2. 在 `send(event)` 中：
   - 将 `const latestCookieSpace = getCookie('spaceId');` 改为 `const latestCookieSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace;`
   - 将 `fetch('./api/chat/stream', ...)` 中的 `headers: { ... }` 改为：
     ```js
     headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
     ```

#### 第 3 处：改造按钮通信、`syncFromCookies`、`message` 监听与 `boot` 初始读取

将 `#wide-drawer` 到 `boot()` 顶部替换为：
```js
$('#wide-drawer').addEventListener('click', () => {
  postToParent({ type: 'daas:toggle-wide' });
});
$('#close-drawer').addEventListener('click', () => {
  postToParent({ type: 'daas:close' });
});
$('#stop').addEventListener('click', () => {
  if (activeAbortController) activeAbortController.abort();
});

async function applySpaceChange(nextSpace, forceReboot = false) {
  const spaceChanged = Boolean(nextSpace && nextSpace !== state.space);
  if (spaceChanged) {
    state.space = nextSpace;
    renderSpaceBadge();
    fresh();
  }
  if (spaceChanged || forceReboot) {
    await boot();
  }
}

async function syncFromCookies() {
  if (booting) return;
  const cookieSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace;
  const cookieToken = getCookie(COOKIE_NAME) || state.injectedToken;
  const tokenChanged = cookieToken !== state.lastCookieToken;
  const spaceChanged = Boolean(cookieSpace && cookieSpace !== state.space);
  if (tokenChanged || spaceChanged) {
    state.lastCookieToken = cookieToken;
    await applySpaceChange(cookieSpace || state.space, tokenChanged);
  }
}

window.addEventListener('focus', () => { void syncFromCookies(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void syncFromCookies();
});
// Lightweight in-memory Cookie watcher (0 network cost unless spaceId / id_token actually changed)
setInterval(() => { void syncFromCookies(); }, 1000);

window.addEventListener('message', async e => {
  if (!ALLOWED_PARENT_ORIGINS.has(e.origin)) return;
  state.parentOrigin = e.origin;
  const { type, payload } = e.data || {};
  if (type === 'daas:embed') {
    state.embedded = Boolean(payload?.embedded);
    render();
  } else if (type === 'daas:auth' && payload) {
    const nextToken = typeof payload.token === 'string' ? payload.token : '';
    const nextSpace = typeof payload.spaceId === 'string' ? payload.spaceId : '';
    const tokenChanged = nextToken !== state.injectedToken;
    const spaceChanged = Boolean(nextSpace && nextSpace !== state.space);
    const firstAuth = !state.authReceived;
    state.authReceived = true;
    state.injectedToken = nextToken;
    if (nextSpace) state.injectedSpace = nextSpace;
    if (firstAuth && !state.bootstrap) {
      if (nextSpace) state.space = nextSpace;
      await boot();
    } else if (tokenChanged || spaceChanged) {
      await applySpaceChange(nextSpace || state.space, tokenChanged);
    }
  } else if (type === 'daas:context' && payload) {
    const incomingSpace = getCookie(SPACE_HEADER_NAME) || (payload.spaceId ? String(payload.spaceId) : '') || state.injectedSpace;
    if (incomingSpace && incomingSpace !== state.space) {
      await applySpaceChange(incomingSpace, false);
    }
    if (payload.contextDisabled) {
      state.pageContext = null;
    } else {
      const { contextDisabled: _ignored, ...clean } = payload;
      state.pageContext = clean;
      state.contextDismissed = false;
    }
    renderContextBar();
  } else if (type === 'daas:prefill' && payload?.prompt) {
    await syncFromCookies();
    $('#prompt').value = String(payload.prompt);
    $('#prompt').focus();
    if (payload.autoSend) await send();
  }
});

async function boot() {
  if (booting) return;
  booting = true;
  try {
    const cookieSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace;
    state.lastCookieToken = getCookie(COOKIE_NAME) || state.injectedToken;
    if (cookieSpace) state.space = cookieSpace;
```

#### 第 4 处：文件最末尾启动握手防跨源初始 401 闪烁

将文件最后几行由：
```js
state.sessions = loadLocalSessions();
renderSuggestions();
render();
boot().then(() => {
  if (window.parent !== window) {
    window.parent.postMessage({ type: 'daas:ready' }, window.location.origin);
  }
});
```
改为：
```js
state.sessions = loadLocalSessions();
renderSuggestions();
render();
const waitCrossOriginAuth = window.parent !== window && RUNTIME_CFG.embedOrigins.length > 0 && !getCookie(COOKIE_NAME);
if (window.parent !== window) {
  postToParent({ type: 'daas:ready' });
}
if (waitCrossOriginAuth) {
  setTimeout(() => {
    if (!state.authReceived && !state.bootstrap && !booting) void boot();
  }, 350);
} else {
  void boot();
}
```

---

### 文件 6：`daas-web/test/fixtures.ts`

在 `demoConfig()` 返回对象中 `origin: 'http://localhost:3210',` 之后加一行：
```ts
    embedOrigins: [],
```

---

### 文件 7：`daas-web/test/http.test.ts`

1. 顶部导入 `loadConfig`：
```ts
import { loadConfig } from '../server/config.ts';
```

2. 文件末尾新增跨源嵌入单测：
```ts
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
```

---

## 部署配置与验收

1. **本地验证命令**：
   ```sh
   npm run check
   npm test
   npm run build
   ```
2. **办公网 Agent 容器环境变量配置（务必核对两个 Origin 不要填反）**：
   - `DAAS_PUBLIC_ORIGIN` = `https://<办公网Agent容器域名>`（容器自身 Origin，不含路径与末尾 `/`）
   - `DAAS_EMBED_ORIGINS` = `https://<DMZ主站域名>`（多个宿主用英文逗号分隔，不含路径与末尾 `/`）
3. **DMZ 主站 HTML 引入**：
   - `<script src="https://<办公网Agent容器域名>/agent/loader.js" defer></script>`（若容器挂在根路径则写 `https://<办公网Agent容器域名>/loader.js`，`loader.js` 会自动按脚本 URL 对齐路径）
   - 确保主站与 Agent 容器同为 `https://`（避免浏览器拦截混合内容）。
