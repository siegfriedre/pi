# DaaS 平台 AI 助手（无状态多实例侧边悬浮窗版）方案与架构文档

## 1. 产品定位与核心架构原则

本分支将基于 Pi 内核（固定于 `v0.85.1`，保留 `packages/{agent,ai,telemetry}` 三份未修改源码快照）的 `daas-web` 打造为**零数据库、零 Redis、彻底无状态多实例、完全独立嵌入 DaaS 右侧悬浮窗**的平台智能助手，覆盖三大场景：

1. **智能运维与故障排查**：80 篇按模块组织的平台帮助文档检索 + 只读诊断类 API（接口详情、近期报错日志、数据源状态）+ 转人工 `[DaaS 运维诊断单]`。
2. **数据 API 开发辅助**：查授权数据源/表结构索引、SQL 规范校验（`SELECT` 只读 + `#{param}` 预编译占位符）、受控写确认卡保存草稿。
3. **运营统计与数据分析**：空间调用量/成功率/P95 延迟趋势、慢查询排行、精确分组聚合与隔离 SVG 图表报告。

---

## 2. 彻底无状态的多实例架构（零 DB、零 Redis）

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ 用户浏览器（同源：https://daas.company.com）                                │
│  ┌───────────────────────────────┐    postMessage     ┌──────────────────┐ │
│  │ DaaS 主站前端 (Vue2)          │ ─────────────────▶ │ 同源 iframe      │ │
│  │ - 仅一行 /agent/loader.js     │  (仅可选页面 URL)  │ (/agent/)        │ │
│  │ - Cookie 已含 id_token+spaceId│                    │ - 自动读 Cookie  │ │
│  └───────────────────────────────┘                    │ - 单连接 Fetch SSE│ │
│                                                       └────────┬─────────┘ │
└────────────────────────────────────────────────────────────────┼───────────┘
                 每次对话均为单条 POST /agent/api/chat/stream 连接│
                (同源自动携带 Cookie: id_token + spaceId 与上下文)
                                                                 ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ 公司 Nginx 网关： / → DaaS 主站  |  /agent/ → 无状态 Agent 多实例集群       │
│ （无需会话粘滞，任意请求打到任意 Pod 均可独立完成）                           │
└────────────────────────────────────────────────────────────────┬───────────┘
                                                                 ▼
┌────────────────────────────────────────────────────────────────────────────┐
│ DaaS Agent 无状态容器实例 (Node >=22.19 + Pi Core v0.85.1，只读文件系统)    │
│  - server/adapters/auth.ts     : 提取 Cookie id_token + spaceId + 本地缓存 │
│  - server/compaction.ts        : 可配置阈值自动上下文压缩 + 单轮工具保护    │
│  - server/knowledge.ts         : 启动扫描 80 篇帮助文档 + 开放 API 清单索引 │
│  - server/adapters/platform.ts : 组装 id_token + spaceId 透传调 DaaS 后端  │
└───────────────┬────────────────────────────────┬───────────────────────────┘
                │ 携带 Header: id_token, spaceId │ OpenAI Completions 流
                ▼                                ▼
     ┌─────────────────────┐          ┌──────────────────────┐
     │ DaaS Java 后端服务   │          │ DeepSeek / 内网 vLLM │
     └─────────────────────┘          └──────────────────────┘
```

### 为什么不需要 Redis 和 MySQL 也能多实例运行？
- **前端核心仅 2 个业务接口**：
  1. `GET /agent/api/bootstrap`：验证 `Cookie: id_token`，返回当前用户、可见空间、知识库规模与压缩阈值；
  2. `POST /agent/api/chat/stream`：前端携带 `{ prompt, history, summary, space, pageContext }` 发起单条 HTTP 请求，服务端在同一条连接上直接返回 `text/event-stream`（依次推送 `compacted` / `trace` / `delta` / `result` / `artifact` / `approval` / `done` 事件）。
- **断连即停（无需跨实例停止广播）**：用户点「停止」时，前端直接 `fetchAbortController.abort()` 断开该条连接；正在运行 Pi 的那个 Pod 立即收到 `res.on('close')` 并中止大模型与工具请求。
- **跨实例无状态写确认**：写操作（`effect: "write"`）生成带 HMAC-SHA256 签名的确认卡 Token（绑定用户 `sub`、空间 `space`、接口版本、确切参数与 10 分钟有效期），点击确认提交 `POST /agent/api/approvals/confirm` 到集群任意 Pod 均可完成验签执行（多实例配置相同 `DAAS_APPROVAL_SECRET` 即可）。
- **对话审计与未来落 ES**：当前历史记录存在浏览器 `localStorage`（按空间隔离），反馈通过 `POST /agent/api/feedback` 输出结构化 JSON 日志到标准输出，K8s 日志采集可直接入 ES；后续若需服务端落 ES 存全量对话，只需在 `done` 回调里异步写入 ES 即可。

---

## 3. 上下文维护与自动压缩机制（`server/compaction.ts`）

Pi 的底层 `Agent` 循环原生提供 `transformContext` 钩子但不自带 DaaS 业务摘要策略。本服务实现了**双层可配置自动压缩**：

1. **跨轮对话自动压缩（进入模型前触发）**：
   - 在 `daas-web/.daas/settings.json`（或环境变量 `DAAS_COMPACTION_*`）配置双阈值：
     ```json
     "compaction": {
       "enabled": true,
       "triggerBytes": 512000,
       "triggerTokens": 64000,
       "keepRecentMessages": 6
     }
     ```
   - 只要历史对话 + 摘要 + 当前问题的 UTF-8 字节数达到 `triggerBytes`（默认 **`500KB`**）**或**估算 Token 数达到 `triggerTokens`（默认 `64K`），系统会自动将较早的对话交由当前模型压缩为结构化中文摘要（保留空间 ID、API ID、TraceId、错误码、表名、SQL 与关键结论），仅保留最近 `keepRecentMessages` 条原文；
   - 压缩完成后通过 SSE 发送 `compacted` 事件通知前端同步瘦身，并在聊天框上方提示压缩前后体积对比。
2. **单轮工具调用内自动保护（Pi `transformContext` 钩子）**：
   - 若单轮任务中连续调用多个日志/文档工具导致单轮上下文体积超过 `triggerBytes`，`compactIntraTurnMessages` 会在下一次 LLM 调用前自动保留最近 2 次工具返回原文、将更早的大块工具返回裁剪为精简摘要，防止单轮多步工具调用撑爆内网 vLLM 的 `max_model_len`。

---

## 4. 无 Shell 安全边界与知识库检索引擎（替代 `ls` / `grep` / `cat`）

本助手是面向多用户的 Web 平台助手，**刻意彻底裁剪了 `bash`、`powershell`、任意文件读写及子进程执行能力**，整个服务仅通过 4 个受控结构化工具对外赋能（`kb_search`、`kb_read`、`daas_api_invoke`、`data_analyze`），从根源上杜绝 Prompt Injection 导致的命令注入、容器内环境变量/密钥（如 `apiKey`、`DAAS_APPROVAL_SECRET`）泄露或内网横向探测。

### 为什么无需 Shell 也能高效发现与定位 80 篇帮助文档？

服务端在启动时自动扫描只读知识目录 `daas-web/.daas/knowledge/`（包含 `docs/<模块>/*.md` 与 `apis/<模块>.json`），在内存中构建倒排词频、标题/错误码索引及逐行字符偏移表，通过 `kb_search`（三种模式）+ `kb_read` 安全替代传统 `ls` / `grep` / `cat`：

| 传统 Shell 操作 | 本服务受控替代方案 | 能力与安全边界 |
| :--- | :--- | :--- |
| `ls` / `find`（浏览文档目录） | `kb_search({ query: "", module?, scope?, limit? })` | 空关键词即列出知识目录与各模块统计（`modules`）；单次默认最多返回 **50 条**（返回 `totalMatched` / `truncated` 提示是否截断），80 篇文档按模块过滤后一次即可看全。 |
| 关键词/语义检索 | `kb_search({ query: "DAAS-5002 超时", mode: "relevance" })` | 内置中文双字切词 + 英文标识分词 + BM25 词频权重，并对 Markdown 标题与平台错误码（如 `DAAS-xxxx`、`ERR_*`）给予高权重加分；默认返回前 12 条（可传 `limit` 放宽至 50）。 |
| `grep -n -C 1`（精确搜正文） | `kb_search({ query: "QPS limit exceeded", mode: "exact" })` | **纯子串大小写无关逐行精确搜索**（不暴露任意正则，避免 ReDoS 攻击），返回精确的 1-based 行号 `lineNumber`、命中行 `line`、前后各 1 行上下文 `context` 以及 `offsetHint`（单篇文档最多返回 5 条命中，总计最多 50 条）。同时覆盖 `apis/*.json` 接口清单。 |
| `cat` / `sed`（分页精读） | `kb_read({ target, offset, limit })` | 配合 `exact` 模式返回的 `offsetHint` 直接跳读命中段落，支持按字符分页（单页上限 16,000 字符）；底层经 `readApproved()` 强制拦截 `..` 路径穿越、绝对路径、符号链接（`lstat` 校验）与越界读取，严格锁定在 `.daas/knowledge/` 目录内。 |

---

## 5. 显式静态插件扩展机制（`Registry.registerTool`）

本服务刻意禁止运行期在线安装插件与自动扫描目录执行，但提供**显式静态插件扩展接口**（随代码库一起审计、打包进只读容器镜像，启动后 `registry.seal()` 封口）。

### 新增一个自定义插件只需 2 步
1. 在 `daas-web/.daas/extensions/` 下新建插件文件，导出符合 `ExtensionToolDefinition` 接口的对象（仅依赖 `node:*` 内置模块与项目内 `.ts` 文件，遵循 Node 原生 TypeScript 语法）：
   ```ts
   import type { ExtensionToolDefinition } from '../../server/registry.ts';

   export const sqlLintTool: ExtensionToolDefinition = {
     name: 'sql_lint',
     description: '检查 DaaS SQL 是否符合只读查询与 #{param} 占位符规范。',
     label: args => `SQL 规范检查`,
     parameters: {
       type: 'object',
       properties: { sql: { type: 'string', maxLength: 8000 } },
       required: ['sql'],
       additionalProperties: false,
     },
     async execute(args, ctx) {
       // ctx 提供 space、脱敏后的 principal（不含 idToken）、signal、kb、getResult/addResult/addArtifact
       const sql = String(args.sql);
       return { ok: !/\$\{/.test(sql), space: ctx.space };
     },
   };
   ```
2. 在 `daas-web/.daas/index.ts` 中显式引入并调用 `registry.registerTool(sqlLintTool)` 即可，无需修改 `server/` 核心代码或冒烟测试脚本。

### 内置安全与生命周期护栏
- **启动期强校验**：注册时立即校验工具名（`/^[a-z][a-z0-9_]{2,63}$/`，禁止 `sys_` 前缀、禁止覆盖内置工具或重复注册）与 `parameters` Schema（`assertSchema`）。
- **封口不可变**：服务初始化调用 `registry.seal()` 后，运行期任何尝试再注册工具的操作均直接抛出异常。
- **运行期自动接管**：自动复用空间权限校验、调用次数限额、入参强校验（`validate`）、前端执行轨迹推送（`trace`）、48KB 返回体积保护与结果集/产物卡片输出。

---

## 6. `loader.js` 悬浮窗嵌入、零胶水 Cookie 同步、可选报错上报与模型配置
- **Vue2 宿主真正一行接入（零业务胶水）**：只需引入 `<script src="/agent/loader.js" defer></script>`。因 DaaS 主站已将 `id_token` 与 `spaceId` 均写入同源 Cookie：
  - 同源 iframe 顶部仅展示**只读当前空间标签**（不允许用户在聊天框内手动切换空间）；
  - 当用户在 DaaS 主站切换空间写入 `Cookie: spaceId` 时，助手通过同源 Cookie 监听（聚焦、页面可见、轻量轮询及发消息前实时读取）自动同步空间标签、隔离该空间本地对话记录，并在调用 `/agent/api/*` 时同时通过 Cookie 与 `spaceId` 请求头传给后端；
  - 服务端 `authenticateRequest` 同时兼容 `Header: spaceId` 与 `Cookie: spaceId`，调用 DaaS Java 后端时统一组装为 `id_token` + `spaceId` 请求头。
- **可选报错现场上报（方案 B · 零风险、忘了改也不影响任何功能）**：
  - 在 Vue2 现有 `axios` 响应拦截器的报错分支里，顺手加上一段 `try/catch` 包裹的自定义事件广播（不修改原请求、不阻塞、不劫持 `XHR/fetch`）：
    ```js
    try {
      window.dispatchEvent(new CustomEvent('daas-agent:error', {
        detail: {
          method: error?.config?.method || response?.config?.method,
          url: error?.config?.url || response?.config?.url,
          status: response?.status,
          code: data?.code,
          message: data?.msg || data?.message || error?.message,
          traceId: data?.traceId || response?.headers?.['x-trace-id'],
        },
      }));
    } catch (_) {}
    ```
  - **脱敏与降级保障**：`loader.js` 自动剥离 URL 查询参数（防止泄露 token）、截断文本、仅在内存保留最近 **3 条**且 5 分钟内有效的报错（不收集请求头/请求体）；聊天框顶部上下文栏会自动亮出报错摘要（用户可点 `×` 忽略）。**如果不改 Vue2 或服务端关闭助手（`DAAS_WIDGET_ENABLED=0` / `DAAS_ENABLE_PAGE_CONTEXT=0`），所有其它功能均正常运行，不会产生任何异常。**
- **两级热关闭（无需主站发版）**：`DAAS_ENABLE_PAGE_CONTEXT=0` 只关闭页面上下文与报错感知；`DAAS_WIDGET_ENABLED=0` 彻底隐藏右下角悬浮球。
- **vLLM / DeepSeek 模型与自定义 Body 字段**：统一配置在 `daas-web/.daas/models.json`（支持 `extraBody` 注入任意 vLLM 顶层请求体字段），详见 [MODELS.md](MODELS.md)。
