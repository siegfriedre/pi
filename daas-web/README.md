# DaaS Agent Web（无状态多实例平台悬浮窗智能助手）

嵌于 DaaS 数据 API 平台的独立智能助手服务，基于固定版本的 Pi 核心（`v0.85.1`，保留 `packages/agent`、`packages/ai`、`packages/telemetry` 三份未修改源码快照），**零数据库、零 Redis、彻底无状态支持多实例部署**。

- 架构与接口设计：[DESIGN.md](DESIGN.md)
- 生产部署、全量环境变量与排障手册：[DEPLOYMENT.md](DEPLOYMENT.md)
- 模型配置（笔记本 DeepSeek V4.1 Flash / 公司内网 vLLM 自定义 `extraBody`）：[MODELS.md](MODELS.md)

---

## 1. 本地联调启动

### 方式 A：真实 DeepSeek 模型 + 模拟 DaaS 宿主平台（推荐）
1. 在 `daas-web/.daas/models.json` 填入你的 DeepSeek `apiKey`（默认配置为 `deepseek-flash`，思考级别 `low`）。
2. 启动服务：
```powershell
npm run mock
```
3. 浏览器打开 **`http://localhost:321x/mock-daas`**（按终端打印端口），即可在模拟 DaaS 平台右侧展开悬浮窗进行真实模型对话、体验 Cookie `id_token` + `spaceId` 切换、报错排查、文档检索、统计出图与写确认卡。

### 方式 B：离线固定演示（无需 API Key）
```powershell
npm run demo
```

---

## 2. 上下文自动压缩配置

在 `daas-web/.daas/settings.json` 中按需调整阈值（默认超过 `500KB` 或 `64K` 估算 Token 自动压缩早期对话并保留最近 6 条原文）：

```json
"compaction": {
  "enabled": true,
  "triggerBytes": 512000,
  "triggerTokens": 64000,
  "keepRecentMessages": 6
}
```
也可通过环境变量覆盖：`DAAS_COMPACTION_ENABLED`、`DAAS_COMPACTION_TRIGGER_BYTES`、`DAAS_COMPACTION_TRIGGER_TOKENS`、`DAAS_COMPACTION_KEEP_RECENT`。

---

## 3. 安全边界与知识库检索（无 Shell / 替代 `ls` / `grep` / `cat`）

本助手**不提供 `bash` / `powershell` 或任意文件系统命令**，仅开放 4 个受控工具（`kb_search`、`kb_read`、`daas_api_invoke`、`data_analyze`），由内置检索引擎安全替代命令行文档浏览与搜索（详见 [DESIGN.md](DESIGN.md) 第 4 节）：

- **目录浏览（替代 `ls`）**：`kb_search({ query: "" })` 列出所有模块统计及文档/API 列表，单次最多返回 **50 条**，按 `module` 过滤可一次列出整个模块的全部文档。
- **相关性搜索**：`kb_search({ query: "...", mode: "relevance" })` 支持中文/英文分词、BM25 排序与标题/错误码加权。
- **精确正文搜索（替代 `grep`）**：`kb_search({ query: "...", mode: "exact" })` 按纯子串逐行精确匹配文档正文与接口清单（无正则 ReDoS 风险），返回精确行号 `lineNumber`、上下文 `context` 与 `offsetHint`，配合 `kb_read({ target, offset: offsetHint })` 直接跳读命中段落。
- **安全读隔离（替代 `cat`）**：`kb_read` 严格锁定在 `daas-web/.daas/knowledge/` 只读目录，拒绝 `..` 路径穿越与符号链接。

---

## 4. 放置帮助文档、开放 API、编写插件与对接公司环境

- **80 篇帮助文档**：按模块子目录放进 `daas-web/.daas/knowledge/docs/<模块>/*.md`，启动自动建索引。
- **开放 API 白名单**：按模块放进 `daas-web/.daas/knowledge/apis/<模块>.json`（一份清单同时作为给模型看的 API 文档与后端参数/路径强校验规则）。
- **新增自定义插件（仅需 2 步，禁止动态安装/自动发现）**：
  1. 在 `daas-web/.daas/extensions/` 新建 `.ts` 文件并导出 `ExtensionToolDefinition`（声明 `name`、`description`、`parameters`、`execute`）；
  2. 在 `daas-web/.daas/index.ts` 中 `import` 并调用 `registry.registerTool(yourTool)`（启动后自动 `seal()` 封口，无需改动 `server/` 代码，详见 [DESIGN.md](DESIGN.md) 第 5 节）。
- **Vue2 宿主嵌入与可选报错感知**：
  - 只需在宿主 HTML 引入一行 `<script src="/agent/loader.js" defer></script>`（同源自动同步 `Cookie: id_token` 与 `Cookie: spaceId`，无需额外空间胶水代码）；
  - **可选增强**：在现有 `axios` 响应拦截器报错分支加几行 `try { window.dispatchEvent(new CustomEvent('daas-agent:error', { detail: { method, url, status, code, message, traceId } })); } catch (_) {}`，即可让助手自动捕获最近 3 条接口报错现场（忘了加或助手停服都不会对主站产生任何影响，详见 [DESIGN.md](DESIGN.md) 第 6 节）。
- **Java 鉴权对接**：编辑 `daas-web/server/adapters/auth.ts` 或配置 `DAAS_AUTH_VERIFY_URL` / `DAAS_JWT_HS256_SECRET`。
- **多实例部署**：直接启动多副本只读容器（无需挂载可写数据盘、无需 MySQL/Redis），Nginx 将 `/agent/` 反代至集群并开启 `proxy_buffering off;`；如启用写确认卡，各副本配置相同的 `DAAS_APPROVAL_SECRET` 即可跨实例验签。

---

## 5. 检查与离线构建

```sh
npm run check
npm test
npm run check:upstream
npm run build
```
