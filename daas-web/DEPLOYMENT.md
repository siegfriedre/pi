# DaaS Agent 生产部署、全量配置与排障手册

本文档面向公司内网联调与生产容器上线，汇总**所有环境变量、配置文件项、超时/缓存/限流机制、K8s 多实例与 Nginx 部署步骤，以及常见内网联调问题排查**。

---

## 1. 配置来源与优先级

服务启动时按以下优先级合并配置（**前者覆盖后者**）：

```text
环境变量（process.env） > daas-web/.daas/settings.json > 代码内置默认值
```

- **模型接入与密钥**：统一配置在 `daas-web/.daas/models.json`（或通过 `DAAS_MODELS_FILE` 指定只读挂载路径，如 `/etc/daas/models.json`），详见 [MODELS.md](MODELS.md)。
- **敏感信息原则**：密钥（`apiKey`、`DAAS_APPROVAL_SECRET`、`DAAS_JWT_HS256_SECRET`）均通过 K8s Secret 注入环境变量，并在 `models.json` 中用 `${ENV_NAME}` 引用，**严禁明文写入镜像或 Git**。

---

## 2. 全量环境变量清单（按模块分类）

### 2.1 服务监听与基础路径

| 环境变量 | 对应 `settings.json` 键 | 正式模式必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `DAAS_HOST` | 无 | 否 | `127.0.0.1` | 监听网卡地址；**Docker/K8s 容器必须设为 `0.0.0.0`**（`Dockerfile` 已默认设置） |
| `DAAS_PORT` | 无 | 否 | `3210` | HTTP 监听端口 |
| `DAAS_PUBLIC_ORIGIN` | 无 | **是** | 无 | 浏览器访问 Agent 页面的 Origin（`协议://域名[:端口]`，**不含路径和末尾 `/`**；同源反代时填 DaaS 主站 Origin，跨源直连时填 Agent 容器自己的 Origin）。用于 POST 请求 CSRF `Origin` 强校验；缺失时正式模式拒绝启动 |
| `DAAS_EMBED_ORIGINS`（别名 `DAAS_EMBED_ORIGIN`） | `embedOrigins` | 否 | 无（仅同源） | 可选跨源嵌入白名单（逗号分隔多个 Origin，不含路径与末尾 `/`），例如 `https://daas.dmz.example.com`。配置后允许白名单宿主跨源加载 `loader.js` 与 `iframe`，自动放行 `CSP frame-ancestors` 并由 `loader.js` 桥接非 `HttpOnly` 的 `id_token` / `spaceId` 到 `iframe` 内存 |
| `DAAS_BASE_PATH` | `basePath` | 否 | `/agent` | 服务挂载前缀，需与 Nginx 反代路径一致（设为 `/` 表示根路径挂载） |

### 2.2 两级功能热开关（改环境变量重启即可生效，无需主站 Vue2 发版）

| 环境变量 | 对应 `settings.json` 键 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `DAAS_WIDGET_ENABLED` | `widgetEnabled` | 否 | `1` | 设为 `0` 时，`/agent/loader.js` 返回空注释脚本，**彻底隐藏 DaaS 页面右下角悬浮球** |
| `DAAS_ENABLE_PAGE_CONTEXT` | `enablePageContext` | 否 | `1` | 设为 `0` 时，关闭页面 URL 上下文与 `daas-agent:error` 报错感知，保留纯对话功能 |

### 2.3 鉴权、空间透传与 DaaS 后端对接

| 环境变量 | 对应 `settings.json` 键 | 正式模式必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `DAAS_AUTH_MODE` | `authMode` | 否 | `cookie-bff` | 鉴权模式：`cookie-bff`（推荐，读 Cookie `id_token` + `spaceId`）或 `gateway-hmac`（历史网关签名模式）。正式模式禁止设为 `mock-platform` |
| `DAAS_AUTH_COOKIE` | `cookieName` | 否 | `id_token` | 登录凭证所在的 Cookie 名称（同时兼容同名请求头） |
| `DAAS_SPACE_HEADER` | `spaceHeaderName` | 否 | `spaceId` | 空间标识的 Cookie 名称与透传给 Java 后端的请求头名称 |
| `DAAS_AUTH_VERIFY_URL` | `authVerifyUrl` | **二选一** | 无 | 公司 Java 后端校验 `id_token` 获取当前用户信息的接口（如 `http://daas-java:8080/api/v1/auth/me`）。与 `DAAS_JWT_HS256_SECRET` 至少配一个 |
| `DAAS_JWT_HS256_SECRET` | 无 | **二选一** | 无 | 若由 Node 直接本地验 HS256 JWT（不调 Java `/me`），配置该密钥；优先于 `DAAS_AUTH_VERIFY_URL` |
| `DAAS_AUTH_CACHE_TTL_MS` | `authCacheTtlMs` | 否 | `45000` | **鉴权结果在 Pod 内存中的缓存有效期（毫秒，默认 45 秒，不是请求超时！）**。详见第 4 节说明 |
| `DAAS_PLATFORM_BASE_URL` | 无 | 建议必填 | 无 | 公司 DaaS Java 后端根地址（如 `http://daas-java:8080`），调用 `knowledge/apis/*.json` 白名单接口时拼接使用 |
| `DAAS_APPROVAL_SECRET` | 无 | 写确认卡必填 | 无 | 无状态写操作确认卡的 HMAC-SHA256 签名密钥（≥16 字符）。**K8s 多副本必须配相同值**，否则跨 Pod 确认会验签失败 |
| `DAAS_GATEWAY_SECRET` | 无 | 仅 `gateway-hmac` | 无 | 历史 `gateway-hmac` 模式签名密钥（≥32 字符）；也可作 `DAAS_APPROVAL_SECRET` 回退 |

### 2.4 上下文自动压缩配置

| 环境变量 | 对应 `settings.json` 键 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `DAAS_COMPACTION_ENABLED` | `compaction.enabled` | 否 | `1` | 设为 `0` 关闭自动上下文压缩 |
| `DAAS_COMPACTION_TRIGGER_BYTES` | `compaction.triggerBytes` | 否 | `512000` | 触发压缩的 UTF-8 字节阈值（默认 **500KB**，范围 `1024`～`52428800`） |
| `DAAS_COMPACTION_TRIGGER_TOKENS` | `compaction.triggerTokens` | 否 | `64000` | 触发压缩的估算 Token 阈值（范围 `256`～`1000000`），与字节阈值任一达到即触发 |
| `DAAS_COMPACTION_KEEP_RECENT` | `compaction.keepRecentMessages` | 否 | `6` | 压缩后原样保留最近几条消息（默认 6 条 = 3 轮对话，范围 `2`～`40`） |

### 2.5 模型配置文件路径与兼容环境变量

| 环境变量 | 必填 | 默认值 | 说明 |
| :--- | :---: | :--- | :--- |
| `DAAS_MODELS_FILE` | 否 | `.daas/models.json` | 显式指定模型配置文件路径（容器 K8s Secret 挂载到 `/etc/daas/models.json` 时可直接配此变量） |
| `DAAS_MODEL_BASE_URL` / `DAAS_MODEL_KEY` / `DAAS_MODEL_ID` / `DAAS_MODEL_HEADERS_JSON` | 仅无 `models.json` 时 | 无 | 兼容旧环境变量模式；只要存在 `models.json` 或设置了 `DAAS_MODELS_FILE`，这些旧变量不会生效 |

### 2.6 本地开发/演示专用环境变量（生产禁止开启）

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DAAS_DEMO` | `0` | 设为 `1`（或启动加 `--demo`）进入离线固定演示模式 |
| `DAAS_MOCK_PLATFORM` | `0` | 设为 `1`（或启动加 `--mock-platform`）进入模拟宿主 + 真实模型联调模式 |
| `DAAS_ALLOW_DEMO_NETWORK` | `0` | 演示/模拟模式默认只允许监听本机回环地址，设为 `1` 才允许监听 `0.0.0.0` |

---

## 3. 配置文件完整示例（`settings.json` 与 `models.json`）

### 3.1 `daas-web/.daas/settings.json`（生产推荐模板）

```json
{
  "defaultProvider": "company-vllm",
  "defaultModel": "deepseek-v4",
  "defaultThinkingLevel": "low",
  "basePath": "/agent",
  "widgetEnabled": true,
  "enablePageContext": true,
  "authMode": "cookie-bff",
  "cookieName": "id_token",
  "spaceHeaderName": "spaceId",
  "authCacheTtlMs": 45000,
  "compaction": {
    "enabled": true,
    "triggerBytes": 512000,
    "triggerTokens": 64000,
    "keepRecentMessages": 6
  }
}
```

### 3.2 `daas-web/.daas/models.json`（公司内网 vLLM DeepSeek 生产模板）

```json
{
  "providers": {
    "company-vllm": {
      "api": "openai-completions",
      "baseUrl": "http://vllm-deepseek.internal:8000/v1",
      "apiKey": "${COMPANY_VLLM_API_KEY}",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsStore": false,
        "supportsReasoningEffort": false,
        "thinkingFormat": "deepseek",
        "maxTokensField": "max_tokens",
        "requiresReasoningContentOnAssistantMessages": true
      },
      "extraBody": {
        "chat_template_kwargs": {
          "thinking": true
        }
      },
      "models": [
        {
          "id": "deepseek-v4",
          "name": "Company DeepSeek V4 (vLLM)",
          "reasoning": true,
          "thinkingLevelMap": {
            "off": "none",
            "minimal": "low",
            "low": "low",
            "medium": "medium",
            "high": "high"
          },
          "contextWindow": 131072,
          "maxTokens": 8192,
          "samplingParams": {
            "temperature": 0.2
          }
        }
      ]
    }
  }
}
```
> 若内网 vLLM 网关无需 `Authorization: Bearer ...` 请求头，可去掉 `apiKey` 并加上 `"authHeader": false`（如需自定义鉴权头写在 `headers` 中）。更多细节见 [MODELS.md](MODELS.md)。

---

## 4. 关键运行机制、超时与安全限额一览

### 4.1 特别说明：「鉴权 45 秒」不是超时，是本地缓存 TTL！
- **`DAAS_AUTH_CACHE_TTL_MS`（默认 `45000ms` = 45 秒）**：指调用 Java `/me` 接口校验 `id_token` 通过后，把用户信息缓存在当前 Pod 内存里 45 秒，避免用户每发一次请求都打一次 Java 认证接口。
- **真正调 Java `/me` 接口的 HTTP 超时是 `8 秒`（`8000ms`）**（位于 `server/adapters/auth.ts`）。
- **45 秒内用户退出登录或 Token 过期怎么办？**：只要后续任意一次调用 DaaS 业务接口返回 HTTP `401` 或 JSON `code: 401`，`server/adapters/platform.ts` 会**立刻主动失效该 Token 的本地缓存**并提示用户刷新登录，不会等待 45 秒。
- 如果希望每次请求都实时查 Java `/me` 或缩短缓存，直接配置 `DAAS_AUTH_CACHE_TTL_MS=0` 或 `10000` 即可。

### 4.2 全量内置超时、限流与体积红线

| 保护项 | 当前值 | 配置方式 | 源码位置 |
| :--- | :--- | :--- | :--- |
| Java `/me` 鉴权请求超时 | `8s` | 源码固定 | `server/adapters/auth.ts` |
| 鉴权本地内存缓存 TTL | `45s` | `DAAS_AUTH_CACHE_TTL_MS` / `settings.json` | `server/config.ts` |
| DaaS 白名单 API 调用超时 | 默认 `20s`（范围 `1s`–`60s`） | 每个 API 清单 `limits.timeoutMs` | `server/knowledge.ts` |
| DaaS 白名单 API 响应体上限 | 默认 `512KB`（范围 `4KB`–`2MB`） | 每个 API 清单 `limits.maxBytes` | `server/knowledge.ts` |
| 单轮对话总超时（含多步工具调用） | `600s`（10 分钟） | `DAAS_TASK_TIMEOUT_MS` / `settings.json` (`taskTimeoutMs`) | `server/config.ts` |
| 单轮最大 LLM 推理轮次 / 工具调用次数 | `18` 轮 / `60` 次工具调用 | 源码 `maxTurns` / `ToolRun` | `server/config.ts`、`registry.ts` |
| 单次工具返回给模型的字符上限 | `48,000` 字符 | 源码固定 | `server/registry.ts` |
| 单用户请求限流（单 Pod） | `240` 次 / 分钟 | 源码 `checkRateLimit` | `server/app.ts` |
| 写操作确认卡有效期 | `10` 分钟 | HMAC-SHA256 跨实例验签 | `server/registry.ts` |
| SSE 流式心跳间隔 | `15s`（发送 `: ping`） | 防止 Nginx 空闲断连 | `server/app.ts` |
| 单条用户消息长度上限 | `12,000` 字符 | 源码固定 | `server/runtime.ts` |
| 对话请求 JSON 体积上限 | `max(2MB, triggerBytes × 2)` | 随压缩阈值自适应 | `server/app.ts` |

---

## 5. 生产容器构建与 K8s 多实例部署

### 5.1 离线打包与镜像构建
打包产物 `daas-web/dist/` 是**纯跨平台 ESM JavaScript**（不含原生二进制、不含 `node_modules`、不含 `packages/`），在 Windows 或 Linux CI 上构建均可直接打进 Linux Node >=22.19 容器：

```sh
# 1. 在构建机（使用公司内网 npm 源或离线缓存）安装构建期依赖
npm ci --ignore-scripts

# 2. 生成离线发布目录 daas-web/dist/ 并自动执行隔离冒烟测试
npm run build

# 3. 构建只读生产容器镜像（注意构建上下文为 daas-web）
docker build \
  -f daas-web/Dockerfile \
  --build-arg BASE_IMAGE=<公司合规的 Linux Node >=22.19 镜像> \
  -t <公司镜像仓库>/daas-agent:v1.0.0 \
  daas-web
```

### 5.2 K8s Deployment 关键配置要点
- **无状态多副本**：可直接起 2～N 个副本，**无需挂载任何可写 PVC、无需 MySQL、无需 Redis**，支持开启 `securityContext.readOnlyRootFilesystem: true`。
- **挂载私密模型配置**：通过 K8s Secret/ConfigMap 把公司 `models.json` 挂到 `/etc/daas/models.json`，并设环境变量 `DAAS_MODELS_FILE=/etc/daas/models.json`（或直接挂到 `/opt/daas/.daas/models.json`）。
- **多副本一致密钥**：所有副本注入**相同的 `DAAS_APPROVAL_SECRET`**（≥16 字符），确保跨 Pod 确认写操作卡验签通过。
- **探针地址**：
  - `livenessProbe` / `readinessProbe`：`HTTP GET /agent/healthz`（免鉴权，返回 `200` 与知识库加载数量）。
- **审计日志采集**：反馈事件（`feedback`）与异常错误均以结构化 JSON 输出到 `stdout`/`stderr`，由集群日志 Agent 直接采集入 ES，绝不打印 `id_token`、`apiKey` 等密钥。

### 5.3 Nginx 反代配置（必须与 DaaS 主站同源）

```nginx
location /agent/ {
    proxy_pass http://daas-agent-svc:3210;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Connection "";

    # SSE 流式输出必须关闭缓冲和 gzip
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    chunked_transfer_encoding on;

    # 需大于服务端单轮超时 (600s)
    proxy_read_timeout 660s;
    proxy_send_timeout 660s;
}
```

---

## 6. 内网联调与生产常见小问题排查（FAQ）

| 现象 | 常见原因 | 解决办法 |
| :--- | :--- | :--- |
| 启动直接报错：`正式模式需要配置 DAAS_PUBLIC_ORIGIN` | 未带 `--mock-platform` 启动但缺必填环境变量 | 注入 `DAAS_PUBLIC_ORIGIN` 与 `DAAS_AUTH_VERIFY_URL`（或 `DAAS_JWT_HS256_SECRET`） |
| 页面打开助手正常，但发消息报 `403 ORIGIN_DENIED` | 浏览器访问的域名/端口与 `DAAS_PUBLIC_ORIGIN` 不完全一致（或多了末尾 `/`） | 把 `DAAS_PUBLIC_ORIGIN` 改成浏览器地址栏精确 Origin（如 `https://daas.company.com`） |
| 报 `401 登录态校验未通过` 或 `502 DaaS 认证响应缺少用户 ID` | 公司 Java `/me` 接口返回字段名或成功码与默认映射不一致 | 编辑 `daas-web/server/adapters/auth.ts` 的 `verifyWithJavaBackend`（第 122–139 行），核对 `code`、`userId`/`username`/`tenantId`/`spaces` 字段名 |
| 报 `403 无权访问当前业务空间（spaceId）` | Java `/me` 返回了 `spaces` 列表，但里面没有当前 Cookie 的 `spaceId`（或字段名不是 `id`/`spaceId`） | 检查 `auth.ts` 第 136 行 `spaces` 映射；若 Java `/me` 暂不返回空间列表，保持 `spaces: []` 即可放行并由业务接口自行鉴权 |
| 发消息时看不到打字机流式效果，等半天一次性出来 | Nginx 未关 `proxy_buffering` 或开启了 `gzip` 缓冲 SSE | 按第 5.3 节在 `/agent/` location 中加 `proxy_buffering off; gzip off;` |
| 多实例下点击「确认写入平台」报 `签名校验失败` | 不同 Pod 的 `DAAS_APPROVAL_SECRET` 不一致或未配置 | 通过 K8s Secret 给所有 Pod 注入同一个 ≥16 位 `DAAS_APPROVAL_SECRET` |
| 模型调用报参数错、返回空思考或被截断 | 内网 vLLM 的 `--max-model-len` 或额外 body 字段不匹配 | 在 `models.json` 调整 `contextWindow` / `maxTokens` / `extraBody`（如 `chat_template_kwargs`），详见 [MODELS.md](MODELS.md) |
| 公司 Cookie 不叫 `id_token` 或 `spaceId` | 后端配了 `DAAS_AUTH_COOKIE`/`DAAS_SPACE_HEADER`，但前端 `app.js`/`loader.js` 仍读默认名 | 若 Cookie 名不是 `id_token`/`spaceId`，同步调整 `public/app.js` 与 `public/loader.js` 中的 `getCookie(...)` 键名 |
| 外部接口调用报 `403 API_NOT_WHITELISTED` | 调用的接口未登记在 `knowledge/apis/*.json` | 将允许助手调用的 DaaS 接口按格式加入 `daas-web/.daas/knowledge/apis/<模块>.json` 并重启 |

---

## 7. 内置 4 个工具与扩展工具的设计门道（对接必看）

所有工具（4 个内置工具 + `registerTool` 自定义插件）均受 `ToolRun` 统一护栏管控：**每次调用前校验空间权限与取消信号、强校验 JSON Schema、单轮最多 60 次工具调用、单次工具返回序列化上限 48,000 字符、且全部串行执行（`toolExecution: "sequential"`）**。

### 7.1 `kb_search`（文档与接口检索）
- **启动建索引**：启动时扫描 `.daas/knowledge/docs/`（最多 500 篇 `.md`，单篇 ≤128KB，禁止符号链接）与 `apis/*.json`（单文件 ≤256KB）；**更新文档/API 清单需重启容器生效**。
- **目录规范决定检索准度**：`docs/<模块名>/xxx.md` 中的 `<模块名>` 会自动作为 `module` 字段，文档首行 `# 标题` 会作为高权重标题索引。
- **三种模式**：`query=""` 浏览目录（默认最多 50 条）、`mode="relevance"` 相关性排序（BM25 + 标题与 `DAAS-xxxx` 错误码高加权）、`mode="exact"` 纯子串逐行精确搜索（无正则 ReDoS，返回 `lineNumber`/`context`/`offsetHint`）。

### 7.2 `kb_read`（分页精读与查 API 定义）
- 传 `docs/.../*.md`：按字符分页读正文（默认 8,000 字符，上限 16,000 字符），可配合 `exact` 模式的 `offsetHint` 直接跳读命中段落。
- 传 `apiId`（如 `ops.log.recent`）：返回完整参数 Schema、HTTP 方法与写确认标记，模型通常会先查定义再调 `daas_api_invoke`。
- 安全边界：底层经 `readApproved()` 锁定在 `.daas/knowledge/` 目录内，拦截 `..`、绝对路径与符号链接。

### 7.3 `daas_api_invoke`（调公司 DaaS 后端接口 — 对接重点）
- **白名单与方法限制**：仅允许调用 `knowledge/apis/*.json` 中登记的接口，且仅支持 `GET` / `POST`；路径参数拦截 `/`、`\`、`..`、`\0`。
- **透传请求头**：自动附带 `id_token`；`requiresSpaceHeader !== false`（默认 `true`）时附带 `spaceId`；写操作确认执行时额外附带 `Idempotency-Key: <approvalId>`（供 Java 后端防重提交）。
- **⚠️ Java 返回体与表格/图表联动约定**：
  - 后端必须返回 `Content-Type: application/json`，单次响应上限默认 512KB（可在清单 `limits.maxBytes` 调整至 4KB–2MB）。
  - 服务端会自动识别响应中的 **`rows` 或 `data.rows`** 数组：命中时最多存 2,000 行进本轮内存 `resultId`（供前端渲染数据表格 & `data_analyze` 聚合画图），同时仅把前 `limits.maxRowsForModel`（默认 30 行）返给大模型防上下文爆炸。
  - **若公司 Java 列表接口返回的是 `data.list` 或 `data.records`**：只需在 `daas-web/server/adapters/platform.ts`（第 160–164 行）补充提取 `data.list` / `data.records` 即可无缝联动表格与图表。
- **写接口强确认（`effect: "write"`）**：模型无法直接触发写入，只会弹出 10 分钟有效的 HMAC 签名确认卡，必须用户手动点「确认写入平台」才真正请求 Java。

### 7.4 `data_analyze`（精确计算与隔离图表）
- **目的**：避免大模型“口算”统计出错，对本轮 `resultId` 执行确定性分组汇总（`sum/average/count/max/min`）；遇到非数值脏数据直接报错，绝不静默丢弃。
- **隔离安全图表（`action: "report"`）**：生成纯静态 HTML + SVG（支持 `bar`/`line`/`table`，最多 24 个图点、200 行表格），所有文本经 `escapeHtml` 转义并在前端 `<iframe sandbox="">`（禁脚本）渲染。
- **生命周期**：`resultId` 仅在**当前这一轮对话**内存有效（无状态架构不跨轮落库；单轮上限 20 个结果集、10 个产物卡片）。

### 7.5 自定义扩展工具（`Registry.registerTool`）
- 仅允许在 `daas-web/.daas/index.ts` 启动注册，`registry.seal()` 后禁止动态增删；工具名须满足 `/^[a-z][a-z0-9_]{2,63}$/`，禁止 `sys_` 前缀或覆盖内置工具。
- 插件执行上下文 `ctx.principal` 已脱敏（不暴露原始 `idToken`），可通过 `ctx.addResult()` / `ctx.addArtifact()` 直接复用前端表格、图表与 `data_analyze` 能力。

---

## 8. 全部 `npm` 命令用法与作用速查

除特别注明外，以下命令均在**仓库根目录**执行：

| 命令 | 实际执行 | 是否调真实模型 | 是否需真实 Java 后端 | 用途与使用时机 |
| :--- | :--- | :---: | :---: | :--- |
| `npm ci --ignore-scripts` | 按 `package-lock.json` 精确装依赖 | 否 | 否 | **CI 构建机 / 首次拉代码**：精确安装 7 个锁定依赖，不执行第三方安装脚本 |
| `npm start` | `tsx --tsconfig daas-web/tsconfig.json daas-web/server/main.ts` | **是** | **是** | **开发态正式模式联调**：连真实公司内网 vLLM 与 Java 后端，强制要求配置 `DAAS_PUBLIC_ORIGIN` 和鉴权配置 |
| `npm run mock` | `tsx ... daas-web/server/main.ts --mock-platform` | **是** | 否（内置模拟） | **本地/内网单测模型效果**：用内置 `/mock-daas` 宿主和模拟账号，直接调你 `models.json` 里的真实模型（DeepSeek / 内网 vLLM） |
| `npm run demo` | `node --experimental-strip-types daas-web/server/main.ts --demo` | 否（固定脚本） | 否（内置模拟） | **纯离线 UI/流程演示**：无需 API Key、无需网络，验证悬浮窗交互、图表卡片与写确认卡样式 |
| `npm test` | `node --experimental-strip-types --test daas-web/test/*.test.ts` | 否 | 否 | **运行全量单元测试**：校验鉴权、知识库检索、插件注册、压缩、安全校验与打包策略 |
| `npm run check` | `node scripts/check-project.mjs && tsc --noEmit -p daas-web/tsconfig.json` | 否 | 否 | **代码静态检查**：同时校验项目依赖锁/内核快照未被破坏，以及 TypeScript 类型零错误 |
| `npm run check:project` | `node scripts/check-project.mjs` | 否 | 否 | **仅校验工程约束**：检查 7 个精确直接依赖、35 条锁记录和 3 份 Pi 源码快照 |
| `npm run check:upstream` | `tsx ... daas-web/test/upstream-contract.ts` | 否 | 否 | **Pi 内核契约测试**：验证 `packages/{agent,ai,telemetry}` 真实 Agent 循环与工具回调契约（升级 Pi 内核后必跑） |
| `npm run build`（或 `build:offline`） | `node daas-web/build.mjs` | 否（本地假模型） | 否 | **生产离线打包（CI 核心步骤）**：把 Pi 内核静态打进 `daas-web/dist/`，自动剔除私密配置与 mock 页面，并自动运行隔离发布冒烟验证 |
| `npm run check:release` | `node scripts/check-release.mjs` | 否（本地假模型） | 否 | **单独复验 `daas-web/dist/`**：将 `dist/` 拷到脱离 `node_modules`/`packages/` 的临时目录跑真实隔离冒烟 |

### 生产容器内启动命令（在 `daas-web/dist/` 目录或容器 `/opt/daas` 内执行）
```sh
npm start
# 等价于 Dockerfile 的默认启动命令（零 npm / node_modules 依赖）：
node server/main.ts
```

---

## 9. 生产上线前必看注意事项（防踩坑清单）

### 9.1 只读直调 vs 写操作「确认卡」机制（配置 `apis/*.json` 必查）
- **只读接口（`"effect": "read"`）→ 直接执行**：大模型调 `daas_api_invoke` 时，Node 服务端立即请求公司 Java 后端并把结果喂给大模型总结，用户无需干预（适用于查日志、查表结构、查统计）。
- **写/变更接口（`"effect": "write"`）→ 拦截并弹出「写入确认卡」**：
  1. 服务端**绝不直接向 Java 发起写请求**，而是把接口 ID、完整入参、当前用户/空间与 10 分钟有效期用 `DAAS_APPROVAL_SECRET` 做 HMAC-SHA256 签名并推送给前端；
  2. 聊天框渲染可视化确认卡展示完整参数，提供 **「确认写入平台」** 与 **「取消」** 按钮；
  3. 只有用户亲手点击「确认写入平台」（在聊天中打字回复“同意”无效），后端验签通过后才真正调用 Java 并附带 `Idempotency-Key`。
- **⚠️ 严防误配**：源码判断为严格小写 `item.effect === 'write'`——**漏写 `effect` 或误写成大写 `"WRITE"` 都会被当成只读接口直接执行、跳过确认卡**，评审 `apis/*.json` 时务必核对。

### 9.2 基础镜像 Node 版本必须 `>= 22.19.0`
- 生产容器直接运行 `node server/main.ts`（依赖 Node 22 原生 TypeScript 类型擦除，不安装 `tsx` 与 `node_modules`）。
- 若基础镜像低于 Node 22.19，容器启动会报 `.ts` 语法错误，**务必使用 Node 22.19+（推荐 22 LTS 最新版）**。

### 9.3 全链路网关超时需统一调至 `>= 660s`
- 多步工具排查 + 推理模型耗时常超过 60 秒（服务端单轮默认超时为 600 秒，即 10 分钟）。
- 除 Nginx 外，若前端流量经过 **K8s Ingress / 公司统一 API 网关 / SLB / F5**，需同步将读超时放宽至 ≥ 660s，避免被中间网关提前断流。

### 9.4 根据内网 vLLM 的 `--max-model-len` 对齐上下文压缩阈值
- 若公司内网 vLLM 启动参数 `--max-model-len` 较小（例如 `32768` 或 `65536`），请将 `settings.json` 中的 `compaction.triggerTokens` 设为 `max-model-len` 的 **50% 左右**（如 32K 模型设 `16000`），并同步填准 `models.json` 的 `contextWindow` 与 `maxTokens`。

### 9.5 隐私、日志脱敏与共用电脑提示
- **严禁整对象打印 `principal` 或 `req.headers`**：`principal` 内存对象含当前用户真实 `idToken`，二次开发 `auth.ts` 或自定义插件时切勿整对象打日志，避免凭证进入 ES。
- **共用电脑浏览器 `localStorage`**：本地历史对话按 `spaceId` 存于浏览器 `localStorage`（单浏览器最多保留 30 条会话）；若有公用测试机频繁切换不同员工账号的场景，建议在内网将 `public/app.js` 的 `STORAGE_KEY` 拼上当前用户标识。

### 9.6 依赖安全备查（`typebox@1.3.27`）
- `typebox@1.3.27` 为 **MIT 协议、0 传递依赖、无已知 CVE/GHSA 漏洞、纯跨平台 ESM JS（无原生二进制）**，构建期由 `esbuild` 静态打进 `dist/server/adapters/framework.bundle.mjs`，运行期 Linux 容器无需安装 `node_modules`。
- 打包产物中 `typebox/compile` 包含 1 处 `new globalThis.Function(...)`，仅用于编译管理员静态定义的工具 Schema（绝不接收用户输入作为 Schema），无代码注入风险；注意容器启动参数勿启用 `--disallow-code-generation-from-strings`。
