# DaaS Agent 全量限制、硬编码规则与避坑手册

本文档基于对 `daas-web/` 全部前后端源码的逐行审计整理而成，涵盖**所有硬编码限制、可配置范围、文件大小上限、命名/正则规则、超时与限流、Schema 白名单、安全校验与打包过滤规则**，方便接入、二开与排障时按图索骥。

---

## 目录

1. [最高频隐蔽暗坑 Top 10（出问题先看这里）](#1-最高频隐蔽暗坑-top-10出问题先看这里)
2. [服务启动、网络与基础配置限制](#2-服务启动网络与基础配置限制)
3. [全链路超时、缓存与限流清单](#3-全链路超时缓存与限流清单)
4. [知识库文档、系统提示词与开放 API 清单规则](#4-知识库文档系统提示词与开放-api-清单规则)
5. [模型配置（models.json / settings.json）限制](#5-模型配置modelsjson--settingsjson限制)
6. [对话请求体、上下文压缩与单轮执行预算](#6-对话请求体上下文压缩与单轮执行预算)
7. [自定义扩展插件（.daas/extensions）限制](#7-自定义扩展插件daasextensions限制)
8. [安全、鉴权、CSRF 与跨源限制](#8-安全鉴权csrf-与跨源限制)
9. [前端悬浮窗（loader.js）与对话页（app.js）限制](#9-前端悬浮窗loaderjs与对话页appjs限制)
10. [离线构建与发布打包过滤规则](#10-离线构建与发布打包过滤规则)

---

## 1. 最高频隐蔽暗坑 Top 10（出问题先看这里）

| # | 现象 / 坑点 | 根本原因 | 源码位置 |
| :-: | :--- | :--- | :--- |
| 1 | **`npm start` 启动报错，但只打印「DaaS 暂时无法完成此操作，请联系管理员查看服务日志」，没有任何具体报错日志** | 启动 `catch` 调了给前端脱敏用的 `publicError(error).message`，把所有非 `AppError`（例如 `JSON.parse` 失败、API 清单校验失败、`assertSchema` 报错）全部吞掉了 | `server/main.ts:57-60`<br>`server/safety.ts:42-46` |
| 2 | **新增 `knowledge/apis/*.json` 后直接启动失败** | `params`（`path`/`query`/`body`）里的 JSON Schema 受 `assertSchema` 严格白名单校验，**仅允许 13 个键**（已放行 `description`/`example`/`default`）；若写了 `format`、`minLength`、`pattern`、`$ref`、`oneOf` 等不支持的校验关键字会直接抛 `Unsupported schema` | `server/safety.ts:54-71`<br>`server/knowledge.ts:158-163` |
| 3 | **写接口居然跳过确认卡直接执行了** | 代码只认严格小写 `item.effect === 'write'`；**漏写 `effect` 或误写成 `"WRITE"`** 都会被静默归类为 `'read'` 直接调用后端 | `server/knowledge.ts:155` |
| 4 | **`npm start` 后直接访问 `http://localhost:3210/agent` 发消息报 403「请求来源校验失败」** | 正式模式强制校验 `req.headers.origin === DAAS_PUBLIC_ORIGIN`，`localhost` 放行分支仅在 `--demo` 或 `--mock-platform` 模式生效 | `server/safety.ts:209-216` |
| 5 | **跨域名嵌入（如 DMZ 前端 + 办公网 Agent）被浏览器拦截或通信失效** | 当前 4 处写死同源：① `X-Frame-Options: SAMEORIGIN`；② `CSP frame-ancestors 'self'`；③ `loader.js` 的 `iframeSrc` 是相对路径 `/agent/`；④ `loader.js` 与 `app.js` 的 `postMessage` 强校验 `window.location.origin` | `server/app.ts:25-30`<br>`public/loader.js:13-14,578`<br>`public/app.js:691-694,732,802` |
| 6 | **对话生成到一半突然中断并清屏** | `app.js` 每 **1 秒** 轮询 `Cookie: spaceId`，且监听主站 `daas:context`；一旦生成期间 `spaceId` 变更，会立刻调 `fresh()` → `activeAbortController.abort()` 中断请求 | `public/app.js:700-741` |
| 7 | **改了 `DAAS_AUTH_COOKIE` 或 `DAAS_SPACE_HEADER`，前端还是不认** | 后端读取支持环境变量自定义名称，但前端 `public/app.js` 与 `public/loader.js` 里 `getCookie('id_token')` / `getCookie('spaceId')` 是**写死的字符串**，修改 Cookie 名需同步改前端 | `public/app.js:118,549,714-715,762-763`<br>`public/loader.js:286` |
| 8 | **`models.json` 里密钥含 `$` 符号或 `!` 开头导致启动失败** | `resolveConfigValue` 会把 `$` 解析为环境变量引用（字面 `$` 必须写成 `$$`），且禁止 `!` 开头；另外只要 `models.json` 存在但解析报错，**绝不会回退**到旧环境变量 | `server/models.ts:76-99,289-292` |
| 9 | **`npm run build` 打包后，自己在 `.daas/` 下新建的配置文件或目录不见了** | `releaseCopyFilter` 会主动过滤 `settings.json`、`models.json`、含 `.local.` 的文件、以及 `.daas/` 下除 6 个白名单项之外的所有目录/文件 | `scripts/release-policy.mjs:15-33` |
| 10 | **对话输出里的 Markdown 表格 / 链接 / 引用块样式没渲染** | `public/app.js` 内置的是零依赖极简手写 Markdown 解析器，只支持 `#`–`####` 标题、无序/有序列表、行内 `` `code` ``、`**加粗**` 和 ` ``` ` 代码块，**不支持 Markdown 表格、链接、图片、斜体、引用块** | `public/app.js:220-304` |

---

## 2. 服务启动、网络与基础配置限制

| 配置 / 限制项 | 默认值 / 规则 | 写死 or 可配置 | 越界 / 触发后果 | 源码位置 |
| :--- | :--- | :--- | :--- | :--- |
| Node.js 版本 | `>= 22.19.0`（依赖原生 TS 类型擦除） | 硬要求 | 低版本启动报 `.ts` 语法错 | `package.json:8`、`daas-web/package.json:8` |
| 构建期 `esbuild` 版本 | 必须严格等于 `0.28.1` | 写死校验 | `npm run build` 直接抛错退出 | `daas-web/build.mjs:16` |
| 监听端口 | 默认 `3210`，有效整数 `0`–`65535` | `DAAS_PORT` | 非法报 `CONFIG_ERROR`；仅 `demo`/`mock` 且未显式设 `DAAS_PORT` 时，端口被占会自动 `+1` 最多重试 **10 次** | `server/config.ts:43,47`<br>`server/main.ts:35-40` |
| 监听网卡 | 默认 `127.0.0.1`（容器须设 `0.0.0.0`） | `DAAS_HOST` | `demo`/`mock` 模式下若不是 `127.0.0.1`/`::1`/`localhost`，必须同时设 `DAAS_ALLOW_DEMO_NETWORK=1`，否则拒绝启动 | `server/config.ts:44,48-50` |
| 公开访问 Origin | 正式模式必填（无默认值）；demo/mock 默认 `http://localhost:<port>` | `DAAS_PUBLIC_ORIGIN` | 正式模式未配直接拒启（不降级演示）；只能配单个 HTTP(S) Origin，禁止含凭据、query、hash | `server/config.ts:45,75-78,87-96,107` |
| 挂载路径前缀 | 默认 `/agent`；正则 `/^\/[A-Za-z0-9/_-]+$/` 且不含 `//`（或 `/` 表示根路径） | `DAAS_BASE_PATH` / `settings.basePath` | 非法报 `CONFIG_ERROR`；末尾 `/` 自动裁剪 | `server/config.ts:10-17,52` |
| 鉴权模式 | 仅允许 `cookie-bff`、`gateway-hmac`、`mock-platform`；正式默认 `cookie-bff` | `DAAS_AUTH_MODE` / `settings.authMode` | 正式模式设为 `mock-platform` 直接拒启 | `server/config.ts:56-62` |
| Cookie / Space 头名 | 默认 `id_token` / `spaceId`；正则 `/^[A-Za-z0-9_-]{1,64}$/` | `DAAS_AUTH_COOKIE` / `DAAS_SPACE_HEADER` / `settings.json` | 格式非法拒启（注意前端仍写死 `id_token`/`spaceId`） | `server/config.ts:64-68` |
| 正式鉴权配置 | `cookie-bff` 至少配置 `DAAS_AUTH_VERIFY_URL` 或 `DAAS_JWT_HS256_SECRET` 之一；后者优先 | 环境变量 / `settings.authVerifyUrl` | 均未配置直接拒启 | `server/config.ts:70-71,82-84`<br>`server/adapters/auth.ts:211-213` |
| 网关 / 确认卡密钥长度 | `gateway-hmac` 要求 `DAAS_GATEWAY_SECRET` ≥ **32 字符**；写确认卡要求 `DAAS_APPROVAL_SECRET`（可回退前者）≥ **16 字符** | 环境变量 | `gateway-hmac` 启动拒启；写确认卡在首次生成/验签时抛 `CONFIG_ERROR` (503) | `server/config.ts:72,79-81`<br>`server/registry.ts:204-209` |
| 后端地址 URL 校验 | `DAAS_PUBLIC_ORIGIN`、`DAAS_PLATFORM_BASE_URL`、`DAAS_AUTH_VERIFY_URL` 必须是纯 HTTP(S) URL | 环境变量 / `settings.json` | 包含 `username`、`password`、`?query` 或 `#hash` 一律拒启 | `server/config.ts:87-96` |
| 悬浮窗与上下文开关 | 默认均为开启（`!== '0'`） | `DAAS_WIDGET_ENABLED` / `DAAS_ENABLE_PAGE_CONTEXT` / `settings.json` | 设 `0` 时 `/loader.js` 返回空注释，或屏蔽 `pageContext` | `server/config.ts:53-54`<br>`server/app.ts:153-157` |
| Node HTTP Server 底层参数 | `requestTimeout = 0`<br>`headersTimeout = 15000ms`<br>`keepAliveTimeout = 5000ms`<br>`maxHeadersCount = 64` | **写死** | 单请求超过 64 个 HTTP 头会被丢弃；请求头超 15 秒未发完会断连 | `server/app.ts:306-309` |

---

## 3. 全链路超时、缓存与限流清单

| 类别 | 项目 | 当前值 / 范围 | 写死 or 可配置 | 说明 | 源码位置 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **超时** | 单轮对话总超时（含多步工具调用与 LLM 推理） | 默认 **`600,000ms`（10 分钟）**<br>允许 `5000`–`3600000` ms | `DAAS_TASK_TIMEOUT_MS` / `settings.taskTimeoutMs` | 超时返回 `TASK_TIMEOUT`，同时透传给 `streamSimple({ timeoutMs })` | `server/config.ts:98-101,126`<br>`server/runtime.ts:144-147,203-209`<br>`server/adapters/model.ts:114` |
| **超时** | 写操作确认卡执行接口（`POST /api/approvals/confirm`） | **`60,000ms`（60 秒）** | **写死** | 超时返回 `state: 'unknown'`（提示核对平台勿重复提交） | `server/app.ts:267`<br>`server/registry.ts:485-494` |
| **有效期** | 写操作确认卡签名有效期 | **`10 分钟`**（`600,000ms`） | **写死** | 过期点击报 409 `APPROVAL_EXPIRED` | `server/registry.ts:415,461-463` |
| **超时** | DaaS 白名单业务 API 单次调用超时 | 默认 **`20,000ms`（20 秒）**<br>强制夹紧 **`1,000`–`60,000ms`** | `apis/*.json` → `limits.timeoutMs` | 填大于 `60000` 会被静默压回 `60000`，小于 `1000` 会被抬到 `1000` | `server/knowledge.ts:177`<br>`server/adapters/platform.ts:92` |
| **超时** | 上下文自动压缩调用大模型超时 | **`30,000ms`（30 秒）** | **写死** | 超时不中断主对话，自动降级为确定性截断摘要 | `server/compaction.ts:98-99,113-115` |
| **超时** | Java `/me` 鉴权 HTTP 请求超时 | **`8,000ms`（8 秒）** | **写死** | 禁止重定向（`redirect: 'error'`），超时报 502 | `server/adapters/auth.ts:101,104` |
| **心跳** | SSE 流式响应保活心跳间隔 | **`15,000ms`（15 秒）** | **写死** | 发送 `: ping\n\n` 注释帧防代理空闲断开 | `server/app.ts:232-234` |
| **缓存** | 鉴权结果本地内存缓存 TTL | 默认 **`45,000ms`（45 秒）**<br>内存容量 > **`5,000`** 条触发过期清理 | `DAAS_AUTH_CACHE_TTL_MS` / `settings.authCacheTtlMs` | `verifyWithJavaBackend` 设定的 `exp` 最低 30 秒；业务接口返回 HTTP 401 或 JSON `code: 401` 时立刻主动失效缓存 | `server/config.ts:73`<br>`server/adapters/auth.ts:138,205-215`<br>`server/adapters/platform.ts:115-119,149-152`<br>`server/store.ts:23-27` |
| **限流** | 单用户请求频率限制（单 Pod 内存） | **`240 次 / 分钟`**（60s 窗口）<br>key > **`10,000`** 触发过期清理 | **写死** | 按 `${tenant}:${sub}` 计数，覆盖所有 `/api/*` 请求；超限报 429 `RATE_LIMIT` | `server/app.ts:178-181`<br>`server/store.ts:34-45` |
| **轮询/TTL** | 前端报错上下文缓存 TTL / 去重窗口 | TTL **`5 分钟`** / 去重 **`2 秒`** | **写死** | `loader.js` 缓存最近接口报错，超过 5 分钟自动丢弃 | `public/loader.js:218,255` |
| **轮询** | 前端 Cookie 变更监听间隔 | **`1,000ms`（1 秒）** | **写死** | 轮询 `spaceId` 与 `id_token` Cookie | `public/app.js:729` |
| **构建** | 离线打包隔离冒烟校验超时 / 输出缓冲 | 超时 **`45,000ms`** / `maxBuffer: 2MB` | **写死** | `npm run build` 自动执行 `scripts/check-release.mjs` | `daas-web/build.mjs:71-73` |

---

## 4. 知识库文档、系统提示词与开放 API 清单规则

### 4.1 通用安全文件读取限制（`readApproved`）
适用于 `prompts/*.md`、`knowledge/docs/**/*.md`、`knowledge/apis/*.json`：
- **禁止**绝对路径、空字节 `\0`、反斜杠 `\`、`..` 路径穿越；
- **禁止任何符号链接（symlink）**（从根目录到目标文件的每一层都会做 `lstat` 与 `realpath` 校验）；
- **必须是普通文件**且不超过对应字节上限（超限抛 `RESOURCE_TOO_LARGE`）。
- 源码位置：`server/safety.ts:256-276`。

### 4.2 系统提示词（`daas-web/.daas/prompts/`）
| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 文件名列表 | 固定且必须同时存在：`base.md`、`common.md`、`domains.md` | **写死** | `server/prompts.ts:8-9` |
| 单文件体积上限 | **`32,000 字节`（~31.25KB）** | **写死** | `server/prompts.ts:9` |
| 内容非空校验 | 任一文件缺失、全空白或超限，启动报 `PROMPT_CONFIG_ERROR` | **写死** | `server/prompts.ts:11-15` |

### 4.3 帮助文档（`daas-web/.daas/knowledge/docs/`）
| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 文件扩展名与隐藏项 | 递归扫描 `.md` 文件；跳过 `.` 开头的文件/目录；禁止符号链接 | **写死** | `server/knowledge.ts:121-128` |
| 文档总数上限 | 最多 **`500 篇`**（超出启动抛普通 `Error`） | **写死** | `server/knowledge.ts:205` |
| 单篇文档大小上限 | **`131,072 字节`（128KB）**（启动建索引与 `kb_read` 均受此限） | **写死** | `server/knowledge.ts:206,488` |
| 模块归属规则 | `docs/<module>/...` 取第一级子目录名；直接放在 `docs/` 根目录的归为 `general` | **写死** | `server/knowledge.ts:207-208` |
| 错误码识别正则 | `/\b(?:DAAS-\d{3,5}|ERR_[A-Z0-9_]+|[45]\d{2})\b/gi` | **写死** | `server/knowledge.ts:66` |
| 摘要与预览行截断 | `summary` 取前 2 行正文截断 **`180` 字符**；`previewLines` 仅缓存前 **`80` 行**非空行 | **写死** | `server/knowledge.ts:105,228` |

### 4.4 开放 API 白名单（`daas-web/.daas/knowledge/apis/*.json`）
| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 扫描范围 | **仅扫描 `apis/` 一级目录下的 `.json`（不递归子目录）**；目录不可为符号链接 | **写死** | `server/knowledge.ts:232-236` |
| 单 JSON 文件体积上限 | **`262,144 字节`（256KB）** | **写死** | `server/knowledge.ts:239` |
| `module` 命名正则 | 必填，`/^[a-z0-9_-]{1,64}$/`（仅小写字母、数字、`_`、`-`，禁大写/中文/点号） | **写死** | `server/knowledge.ts:65,139-142` |
| `api.id` 命名正则 | 必填，`/^[a-z][a-z0-9._-]{2,100}$/`（小写开头、长度 `3`–`101`、**全局唯一**、**禁止以 `sys` 开头**） | **写死** | `server/knowledge.ts:64,145-148` |
| `method` 允许值 | 仅支持大写 **`'GET'`** 或 **`'POST'`**（不支持 PUT/DELETE/PATCH/小写） | **写死** | `server/knowledge.ts:149-150` |
| `path` 模板校验 | 必须 `/` 开头；禁止 `//`、`..`、`\`、空白、`?`、`#` | **写死** | `server/knowledge.ts:151-154` |
| 路径占位符与入参 | 仅识别 `{[A-Za-z0-9_]+}`；入参必填非空，禁止 `/`、`\`、`..`、`\0`；不允许传未在模板中出现的 `pathParams` | **写死** | `server/adapters/platform.ts:23-40` |
| `effect` 读写判定 | **仅严格等于小写 `'write'` 走确认卡**，其他任何值（包括漏写/大写）皆按 `'read'` 直接执行 | **写死** | `server/knowledge.ts:155` |
| `requiresSpaceHeader` | 默认 `true`；仅显式设为 `false` 才不传 `spaceId` 头 | 可配（清单字段） | `server/knowledge.ts:174` |
| `params` Schema 白名单 | 仅允许 `path`/`query`/`body`；每个 Schema 仅允许 6 种 `type`（`object`/`array`/`string`/`number`/`integer`/`boolean`）和 **13 个键**：`type`, `description`（≤500 字符）, `example`, `default`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `maxLength`, `minimum`, `maximum`, `maxItems`。<br>**严禁 `format`/`pattern`/`minLength`/`$ref`/`oneOf` 等其他键！** | **写死** | `server/safety.ts:54-71`<br>`server/knowledge.ts:158-163` |
| `limits.timeoutMs` | 默认 `20000`，强制夹紧 **`1,000`–`60,000` ms** | 可配（有边界） | `server/knowledge.ts:177` |
| `limits.maxBytes` | 默认 `524288`（512KB），强制夹紧 **`4,096`（4KB）–`2,097,152`（2MB）** | 可配（有边界） | `server/knowledge.ts:178` |
| `limits.maxRowsForModel` | 默认 `30`，强制夹紧 **`1`–`100` 行** | 可配（有边界） | `server/knowledge.ts:179` |
| 业务接口调用约束 | ① 未在 `params` 声明 `path`/`query` 时传对应参数直接报 400；GET 传 `body` 报 400；<br>② 禁止 HTTP 重定向（`redirect: 'error'`）；<br>③ 响应头 `Content-Type` 必须包含 `application/json`；<br>④ 响应体超 `limits.maxBytes` 立刻断流报 413；<br>⑤ 返回 JSON 必须通过 `validateJson`（深度≤12、单字符串≤50000、数组≤2000、对象键≤100、禁原型污染键）；<br>⑥ 识别 `rows` 或 `data.rows` 为结果集时，最多保留 **`2,000` 行**（发前端预览前 **30 行**，给模型前 `maxRowsForModel` 行） | **写死** | `server/adapters/platform.ts:13-20,70-74,97,120-138,147,160-179`<br>`server/registry.ts:278` |

### 4.5 知识库检索与分页读取（`kb_search` / `kb_read`）
| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| `kb_search` 入参 | `query` ≤ `500` 字符；`module` ≤ `64` 字符；`limit` 整数 `1`–`50`（空 query 目录浏览默认 `50`，相关性检索默认 `12`，`exact` 模式默认 `20`） | **写死** | `server/registry.ts:35-39`<br>`server/knowledge.ts:297,377,381` |
| `kb_search(mode="exact")` | `query` 不可为空；每篇文档最多返回 **`5` 处**命中；单行截断 `240` 字符；前后行上下文截断 `320` 字符；`offsetHint` 回退 `200` 字符 | **写死** | `server/knowledge.ts:293-324,340` |
| `kb_read` 入参 | `target` ≤ `240` 字符（必须是已索引的 `apiId` 或 `docs/*.md`）；`offset` `0`–`130,000`；`limit` `200`–`16,000`（默认 `8,000` 字符） | **写死** | `server/registry.ts:49-51`<br>`server/knowledge.ts:482-491` |

---

## 5. 模型配置（`models.json` / `settings.json`）限制

| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 配置文件体积 | `models.json` 与 `settings.json` 均须为普通文件且 **`<= 256,000 字节`（256KB）** | **写死** | `server/models.ts:64-67` |
| `models.json` 顶层字段 | **只允许 `providers` 一个键**，多写任何字段（如注释字段）都会报错 | **写死** | `server/models.ts:196` |
| Provider 与模型数量 | `providers` 数量 **`1`–`32`**（名称 ≤ `100` 字符）；单个 provider 下 `models` **`1`–`128`**；全局总模型数 **`<= 256`**；同 provider 下 `id` 不可重复（≤ `200` 字符） | **写死** | `server/models.ts:199,202,210,215-217,255` |
| 允许的协议 `api` | **仅支持 `'openai-completions'`**（写其他协议直接拒启） | **写死** | `server/models.ts:218` |
| 允许的字段白名单 | Provider 仅 8 键：`baseUrl`, `api`, `apiKey`, `authHeader`, `headers`, `compat`, `extraBody`, `models`；<br>Model 仅 14 键：`id`, `name`, `api`, `baseUrl`, `headers`, `reasoning`, `thinkingLevelMap`, `input`, `contextWindow`, `maxTokens`, `cost`, `compat`, `samplingParams`, `extraBody` | **写死** | `server/models.ts:203,214` |
| `input` 模态校验 | 必须包含 `'text'`，仅允许 `'text'` / `'image'`，不允许重复 | **写死** | `server/models.ts:219-220` |
| `contextWindow` / `maxTokens` | 正整数 **`1`–`10,000,000`**（默认 `128000` / `min(16384, contextWindow)`），且 **`maxTokens <= contextWindow`** | 可配（有边界） | `server/models.ts:55-58,221-223` |
| 环境变量插值（`resolveConfigValue`） | 源串与解析结果均 ≤ `16,000` 字符、非空、禁控制字符/换行；**禁 `!` 开头**；支持 `$VAR`/`${VAR}`；**字面 `$` 必须写成 `$$`**；变量名须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/` 且必须在 `process.env` 中存在且非空 | **写死** | `server/models.ts:31,76-99` |
| 自定义 `headers` | 最多 **`40`** 个；禁止大小写重复；禁止覆盖 `host`、`content-length`、`connection`、`transfer-encoding`；**`User-Agent` 会被强制覆写为 `DaaS-Agent/0.1`** | **写死** | `server/models.ts:108-122,236-237` |
| 鉴权必填检查 | 当 `authHeader` 为 `true`（默认）时，必须提供 `apiKey` 或 `Authorization` / `cf-aig-authorization` 头之一，否则报错；无需鉴权须显式写 `"authHeader": false` | 可配 | `server/models.ts:233-234` |
| 占位符 `apiKey` 拦截 | `apiKey` 包含 `在这里填入` 或以 `replace-with` 开头，对话时拒绝调用模型（且自动跳过模型压缩） | **写死** | `server/adapters/model.ts:35-37`<br>`server/compaction.ts:74-76` |
| `samplingParams` 白名单 | 仅 8 键：`temperature`（`0`–`2`）、`top_p`/`min_p`（`0`–`1`）、`top_k`/`seed`（整数）、`frequency_penalty`/`presence_penalty`/`repetition_penalty`（有限数值） | **写死** | `server/models.ts:157-170` |
| `extraBody` 限制 | 禁止覆盖 8 个核心协议键：`model`, `messages`, `tools`, `tool_choice`, `functions`, `function_call`, `stream`, `stream_options`；内部 JSON 嵌套深度 ≤ `10`、单字符串 ≤ `8,000`、数组 ≤ `100`、对象键 ≤ `100` | **写死** | `server/models.ts:123-132,171-181` |
| `compat` 白名单 | 仅允许 15 个布尔项 + 6 个枚举项 + `chatTemplateKwargs`/`chatTemplateArgs`/`openRouterRouting`/`vercelGatewayRouting`/`vllmPriority`（整数） | **写死** | `server/models.ts:133-156` |
| `thinkingLevel` 与 `thinkingLevelMap` | 级别枚举：`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`；映射值非 `null` 时 ≤ `80` 字符；`reasoning: false` 仅允许 `off`；`xhigh`/`max` 必须在 `thinkingLevelMap` 显式配置非 `null` 才可选 | **写死** | `server/models.ts:7,183-194,253,272-275` |
| 默认模型选择规则 | `defaultProvider` 与 `defaultModel` 必须成对出现（仅全局唯一 1 个模型时可省略）；`modeModels` 仅允许 `developer`/`analyst` | **写死** | `server/models.ts:258-277` |
| 失败回退与重试 | ① 只要 `models.json` 存在或指定了 `DAAS_MODELS_FILE`，出错绝不回退旧环境变量；<br>② 模型请求与压缩请求 `maxRetries` 均写死 **`0`**（不自动重试） | **写死** | `server/models.ts:285-292`<br>`server/adapters/model.ts:112`<br>`server/compaction.ts:97` |

---

## 6. 对话请求体、上下文压缩与单轮执行预算

### 6.1 HTTP API 请求体限制
| 接口 | 大小上限 | 严格允许字段（多字段直接 400） | 其他限制 | 源码位置 |
| :--- | :--- | :--- | :--- | :--- |
| `POST /api/chat/stream` | `max(2MB, triggerBytes × 2)` | `prompt`, `space`, `history`, `summary`, `pageContext` | `Content-Type` 必须为 `application/json` | `server/app.ts:40,209-210` |
| `POST /api/approvals/confirm` | **`64,000 字节`（64KB）** | `token`, `accept` | `token` 长度 ≤ `32,000` 字符 | `server/app.ts:261-262`<br>`server/registry.ts:219` |
| `POST /api/feedback` | **`16,000 字节`（16KB）** | `space`, `rating`, `comment` | `rating` 仅 `'up'`/`'down'`；`comment` 截断 **`500` 字符** | `server/app.ts:279-282,292` |
| `POST /mock-daas/api/*` | **`64,000 字节`（64KB）** | — | 仅 `demo`/`mockPlatform` 开放 | `server/app.ts:130` |

### 6.2 消息、历史与页面上下文限制
| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 单条用户消息 `prompt` | 非空且 **`1`–`12,000` 字符** | **写死** | `server/runtime.ts:137-139` |
| 历史消息数组 `history` | 最多 **`200` 条**；`role` 仅 `'user'`/`'assistant'`；入参单条 `text` 校验上限 `50,000` 字符；`time` 截断 `40` 字符 | **写死** | `server/app.ts:68-82` |
| 传给模型的单条历史消息 | 入模前会被静默截断为 **`12,000` 字符** | **写死** | `server/adapters/model.ts:74` |
| 历史摘要 `summary` | 后端截断 **`12,000` 字符** | **写死** | `server/app.ts:215` |
| 单次模型回复片段 `reply()` | 单段截断 **`30,000` 字符** | **写死** | `server/runtime.ts:151` |
| `pageContext` 顶层字段 | 仅允许 10 键：`url`, `title`, `module`, `spaceId`, `apiId`, `datasourceId`, `traceId`, `errorCode`, `errorMessage`, `recentErrors`；字符串字段每个 ≤ **`500` 字符**且禁控制字符 | **写死** | `server/safety.ts:164-183` |
| `pageContext.recentErrors` | 最多 **`5` 条**；每条仅允许 7 键；长度上限：`method` 16、`url` 300、`code` 80、`message` 300、`traceId` 120、`time` 40、`status` 整数 `0`–`999` | **写死** | `server/safety.ts:128-162` |

### 6.3 上下文自动压缩限制
| 限制项 | 默认值 / 范围 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 是否启用压缩 | 默认启用（`!== '0'`） | `DAAS_COMPACTION_ENABLED` / `settings.compaction.enabled` | `server/config.ts:23` |
| 字节触发阈值 | 默认 **`512,000`（500KB）**，范围 `1,024`–`52,428,800`（50MB） | `DAAS_COMPACTION_TRIGGER_BYTES` / `settings.compaction.triggerBytes` | `server/config.ts:24,27-29` |
| Token 触发阈值 | 默认 **`64,000`**，范围 `256`–`1,000,000`（估算：`中文×1.15 + 其他×0.3 + 每条+6`） | `DAAS_COMPACTION_TRIGGER_TOKENS` / `settings.compaction.triggerTokens` | `server/config.ts:25,30-32`<br>`server/compaction.ts:10-33` |
| 保留最近原文条数 | 默认 **`6` 条**，范围 **`2`–`40`**；若 `history.length <= keepRecentMessages` 不触发压缩 | `DAAS_COMPACTION_KEEP_RECENT` / `settings.compaction.keepRecentMessages` | `server/config.ts:26,33-35`<br>`server/compaction.ts:42` |
| 模型摘要压缩参数 | 待压缩单条消息截断 `4,000` 字符；`maxTokens = min(2048, model.maxTokens)`；结果截断 **`6,000` 字符**；超时 `30s` | **写死** | `server/compaction.ts:80,96-99,112` |
| 降级确定性摘要 | 旧摘要截断 `2,000` 字符；每条截断 `220` 字符；总计截断 **`6,000` 字符** | **写死** | `server/compaction.ts:52-61` |
| 轮内工具结果压缩（`compactIntraTurnMessages`） | 当轮内消息 > `4` 条且序列化字节 ≥ `triggerBytes` 时，保留最近 **`2` 条** `toolResult` 原文，更早且 > `1,200` 字节的 `toolResult` 截断为前 **`600` 字符** | **写死** | `server/compaction.ts:161-187` |

### 6.4 单轮执行、工具校验与产物预算
| 限制项 | 当前值 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 单轮最大 LLM 推理轮次 | **`18` 轮**（达到后输出超步数提示并停止） | **写死**（`config.maxTurns`） | `server/config.ts:125`<br>`server/adapters/model.ts:128-131,167` |
| 单轮最大工具调用次数 | **`60` 次**（且强制串行 `toolExecution: 'sequential'`） | **写死** | `server/registry.ts:318`<br>`server/adapters/model.ts:127` |
| 单次工具返回 JSON 大小 | 序列化后 **`<= 48,000` 字符**（超限报 `OUTPUT_LIMIT`） | **写死** | `server/registry.ts:379-381` |
| 单轮结果集（`results`）限额 | 最多 **`20` 个**结果集；单个 ≤ **`2,000` 行**；单个 JSON ≤ **`1MB`**（`1048576` 字节） | **写死** | `server/registry.ts:273-275` |
| 单轮产物（`artifacts`）限额 | 最多 **`10` 个**产物；单个 HTML ≤ **`256,000` 字节**（256KB） | **写死** | `server/registry.ts:284-286` |
| 通用工具参数校验（`validate`） | 嵌套深度 ≤ **`12`**；对象键 ≤ **`100`**；数组默认 ≤ **`200`** 项；字符串默认 ≤ **`8,000`** 字符；禁止 `__proto__`/`constructor`/`prototype` | **写死**（数组/字符串上限可被 schema 覆盖） | `server/safety.ts:68-108` |
| `data_analyze` 汇总限制 | 分组字段仅支持 `string`/`number`；数值字段**必须为严格 `number`（字符串数字会报错）**；结果返回模型预览最多 **`20` 行** | **写死** | `daas-web/.daas/extensions/data-analyze.ts:20-31,61` |
| `data_analyze` 图表/表格报告 | 表格最多展示前 **`12` 列**、前 **`200` 行**；柱状图/折线图最多画前 **`24` 条**数据，X 轴标签截断 **`12` 字符** | **写死** | `daas-web/.daas/extensions/data-analyze.ts:67,70,88,91` |

---

## 7. 自定义扩展插件（`.daas/extensions/`）限制

| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 注册方式 | 必须在 `daas-web/.daas/index.ts` 显式调用 `registry.registerTool()`，启动后立刻 `seal()` 封口，**禁止运行期注册和目录自动发现** | **写死** | `server/registry.ts:137-138,163-166`<br>`server/app.ts:96-98` |
| `registerAnalyzer` | 必须且仅可注册 1 个数据分析器，否则 `seal()` 报错 | **写死** | `server/registry.ts:128-131,163-166` |
| 扩展工具命名 `name` | 必须匹配 `/^[a-z][a-z0-9_]{2,63}$/`（小写开头、长度 `3`–`64`、仅小写字母/数字/下划线）；**禁 `sys_` 开头**；禁与 4 个系统工具重名 | **写死** | `server/registry.ts:120-121,139-145` |
| 扩展工具 `description` | 非空且 **`<= 1,000` 字符** | **写死** | `server/registry.ts:146-149` |
| 扩展工具 `parameters` | 同样受 `assertSchema` 10 字段白名单强校验 | **写死** | `server/registry.ts:150` |
| 扩展工具轨迹 `label` | 展示时截断 **`80` 字符** | **写死** | `server/registry.ts:311` |

---

## 8. 安全、鉴权、CSRF 与跨源限制

| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 允许的 HTTP 方法 | `/api/*` 仅允许 `GET` 和 `POST`，其他方法一律 405 | **写死** | `server/app.ts:183-186` |
| CSRF `Origin` 校验 | 所有非 `GET` 的 `/api/*` 必须 `req.headers.origin === config.origin`（仅 `demo`/`mock` 放行 `http://localhost:<port>` 和 `http://127.0.0.1:<port>`） | `DAAS_PUBLIC_ORIGIN` | `server/safety.ts:209-216` |
| CSRF 自定义请求头 | `cookie-bff` 和 `mock-platform` 模式下，所有非 `GET` 的 `/api/*` 必须带 **`X-DaaS-Agent: 1`** | **写死** | `server/safety.ts:217-219` |
| HTTP 安全响应头 | 强制返回：<br>`X-Frame-Options: SAMEORIGIN`<br>`Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'`<br>`Cache-Control: no-store`、`Referrer-Policy: same-origin` | **写死** | `server/app.ts:22-32` |
| Cookie 解析上限 | `Cookie` 请求头总长 **`<= 16,384` 字节**；单个 Cookie 值非空、**`<= 8,192` 字节**、禁 `\r\n\0` | **写死** | `server/safety.ts:193-207` |
| `spaceId` 校验 | 长度 **`<= 120` 字符**、禁 `\r\n\0`；若鉴权返回的 `principal.spaces` 非空，则当前 `spaceId` 必须在列表内，否则 403 | **写死** | `server/adapters/auth.ts:142-153`<br>`server/safety.ts:185-191` |
| Java `/me` 响应约定 | ① 若响应含数字 `code`，仅 `0` 或 `200` 视为成功；<br>② 自动解包 `raw.data`；<br>③ 默认字段名映射：`userId`/`sub`/`id`/`account`、`tenantId`/`tenant`、`username`/`nickName`/`name`、`spaces[].id`/`spaceId` | 需改 `adapters/auth.ts` 适配 | `server/adapters/auth.ts:122-139` |
| 本地 JWT 校验算法 | `verifyJwtHs256` 仅支持 **`HS256`** 算法 | **写死** | `server/adapters/auth.ts:64` |
| `gateway-hmac` 鉴权头 | `x-daas-context` ≤ `16,000` 字节；`x-daas-signature` 须为 64 位小写 hex；`sub` ≤ `200` 字符；`exp` 不可过期且不可超过 `now + 600s`；`spaces` ≤ **`100`** 个 | **写死** | `server/safety.ts:226-254` |
| 身份固定回复与自称纠偏 | 问「你是谁 / 介绍一下你自己 / who are you」直接命中固定文案不调模型；输出句首自称 `pi`/`Claude Code`/`ChatGPT` 会被正则替换为 `DaaS Agent` | **写死** | `server/safety.ts:35-40,48-52` |
| 错误信息脱敏 | 模型报错日志中自动脱敏 `sk-...` 和 `Bearer ...`，错误摘要截断 `300` 字符；仅 `mockPlatform` 模式会把网关错误细节返回给前端 | **写死** | `server/adapters/model.ts:147-149,164-165` |

---

## 9. 前端悬浮窗（`loader.js`）与对话页（`app.js`）限制

| 限制项 | 规则 | 写死 or 可配置 | 源码位置 |
| :--- | :--- | :--- | :--- |
| 单例防重挂载 | 通过 `window.__DAAS_AGENT_MOUNTED__` 防止重复加载 | **写死** | `public/loader.js:2-3` |
| `iframe` 地址与通信 Origin | `iframeSrc = "${basePath}/"`（相对路径）；`targetOrigin = window.location.origin`（仅允许同源） | **写死** | `public/loader.js:12-14,321,578`<br>`public/app.js:691,694,732,802` |
| 悬浮窗尺寸与层级 | 抽屉默认宽 `460px`，宽屏模式 `min(880px, 100vw - 24px)`；拖拽调宽范围 **`380px`–`920px`**；视口宽度 **`<= 640px`** 强制全屏并隐藏拖拽栏；`z-index` 为 `2147483000` / `2147483001` | **写死** | `public/loader.js:27,75,77,109,169-181,541-548` |
| 宿主报错采集（`daas-agent:error`） | 最多保留最近 **`3` 条**；**5 分钟** TTL；**2 秒**同错去重；`url` 剥离 `?query` 并截断 `240` 字符；`message` 截断 `240` 字符；`traceId` 截断 `120` 字符；`code` 截断 `80` 字符 | **写死** | `public/loader.js:217-272` |
| 宿主上下文 URL/标题截断 | `url` 截断 `300` 字符；`title` 截断 `120` 字符 | **写死** | `public/loader.js:307-308` |
| 本地会话存储（`localStorage`） | 键名固定 `daas_agent_local_sessions_v1`（**未拼用户 ID**，公用电脑不同账号共用）；最多保留 **`30` 条**会话；配额满时降级保留 **`12` 条**并清空 `artifacts` 和 `results`；标题取首条消息前 **`32` 字符** | **写死** | `public/app.js:9,67-80,566` |
| 输入框自动增高 | `textarea` 最大高度 **`150px`** | **写死** | `public/app.js:683` |
| 结果卡片表格预览 | 页面表格仅渲染前 **`8` 列**、前 **`10` 行**（服务端下发前 30 行，导出 JSON 含最多 30 行） | **写死** | `public/app.js:422,428`<br>`server/registry.ts:278` |
| 报告卡片沙箱 | `<iframe sandbox="">` 严格沙箱（禁用 JS、表单、弹窗与同源访问） | **写死** | `public/app.js:406` |
| 轻量 Markdown 渲染能力 | 仅支持 `#{1,4}` 标题、`ul`/`ol` 列表、行内 `` `code` ``、`**加粗**`、` ``` ` 代码块；**不支持表格、链接、图片、斜体、引用块** | **写死** | `public/app.js:220-304` |
| Toast 提示时长 | 自动消失时间 **`5,000ms`（5 秒）** | **写死** | `public/app.js:54` |

---

## 10. 离线构建与发布打包过滤规则

运行 `npm run build`（[build.mjs](build.mjs) + [release-policy.mjs](../scripts/release-policy.mjs)）时，生成 `daas-web/dist/` 会强制执行以下过滤与校验：

1. **自动排除的文件（绝不打入发布包）**：
   - `settings.json`、`models.json`（及环境变量 `DAAS_MODELS_FILE` 指向的任意路径及其 `realpath`）；
   - 文件名包含 `.local.` 的所有文件；
   - `mock-daas.html`、`mock-daas.js`、`mock-daas.css`；
   - `framework-entry.ts`、`framework.bundle.mjs`、`framework.bundle.mjs.map`（构建时会重新打包生成纯净 `framework.bundle.mjs`）。
2. **`.daas/` 目录严格白名单（仅拷贝以下 6 项，其他目录/文件会被静默丢弃）**：
   - `index.ts`
   - `extensions/`
   - `knowledge/`
   - `prompts/`
   - `settings.example.json`
   - `models.example.json`
3. **依赖与安全门禁**：
   - 必须通过 `scripts/check-project.mjs`（校验根 `package.json` 7 个精确直接依赖、35 条锁记录、3 份上游源码快照）；
   - `checkBundle()` 禁止产物中残留外部 npm 包引用或已删除的 CLI/TUI 包；
   - 构建完成后自动将 `dist` 拷出独立执行 `scripts/check-release.mjs` 冒烟验证（超时 45 秒）。
