# DaaS Agent 知识库索引机制与 `kb_search` / `kb_read` 工具详解

本文档详细说明 `daas-web/.daas/knowledge/` 下帮助文档（`docs/`）与开放 API 清单（`apis/`）的**索引构建原理、检索打分公式、`kb_search` / `kb_read` / `daas_api_invoke` 协同机制、与原生 `bash` 命令的对比，以及规模上限与容量规划建议**。

核心源码位于：[server/knowledge.ts](server/knowledge.ts)、[server/registry.ts](server/registry.ts)、[server/adapters/platform.ts](server/adapters/platform.ts)。

---

## 一、整体设计理念：无 Shell、零外部依赖、单一真源

1. **零外部存储**：不依赖向量数据库、Elasticsearch 或 MySQL，启动时一次性在 Node 进程内存中建好只读索引，彻底无状态支持 K8s 多实例水平扩展。
2. **安全替代 `ls` / `grep` / `cat`**：
   - `kb_search({ query: "" })` → 替代 `ls` / `find`（目录与模块统计浏览）；
   - `kb_search({ query: "...", mode: "relevance" })` → 超越 `grep` 的中文/英文/错误码加权排序检索；
   - `kb_search({ query: "...", mode: "exact" })` → 替代 `grep -n -C 1`（纯子串精确行搜索，防正则 ReDoS）；
   - `kb_read({ target, offset, limit })` → 替代 `cat` / `sed`（严格隔离在 `.daas/knowledge/` 只读目录的分页跳读）。
3. **单一真源（Single Source of Truth）**：`apis/*.json` 一份清单同时承担两项职责——既通过 `kb_search` / `kb_read` 作为给大模型看的 API 文档，又作为 `daas_api_invoke` 后端的**白名单路由与参数强校验规则**，从机制上杜绝模型幻觉造 URL 或绕过写确认卡。

---

## 二、索引构建原理（`KnowledgeBase.load()`）

服务启动时调用 `kb.load()`，依次执行以下 4 步：

### 2.1 文件扫描与结构化解析
- **文档（`knowledge/docs/**/*.md`）**：
  - **支持任意多级子目录递归扫描**，跳过 `.` 开头隐藏项，拒绝符号链接；
  - 模块名规则：`docs/<一级目录>/...` 取一级目录名；直接位于 `docs/` 根目录下的文档归入 `general`；
  - 提取一级标题 `# ...` 为 `title`，提取前 2 行正文为 `summary`（截断 180 字符），缓存前 80 行非空行用于快速预览；
  - 逐行拆出 `rawLines`（1-based 行号）与 `lineOffsets`（每行起始字符偏移），供 `mode="exact"` 计算 `offsetHint`；
  - 用正则 `/\b(?:DAAS-\d{3,5}|ERR_[A-Z0-9_]+|[45]\d{2})\b/gi` 提取文档内全部错误码。
- **开放 API（`knowledge/apis/*.json`）**：
  - **仅扫描 `apis/` 一级目录下的 `.json`（不递归子目录）**；
  - 严格校验 `module`、`api.id`、`method`（仅 `GET`/`POST`）、`path` 安全性、`params` 的 10 键 Schema 白名单，以及 `limits` 边界夹紧。

### 2.2 零依赖中英文分词（`tokenize`）
代码位于 `server/knowledge.ts:68-78`：
- 统一转小写；
- **英文 / 数字 / 标识符**：匹配 `[a-z0-9_.-]{2,}`，保留完整词项（如 `daas-5002`、`api_user_profile`、`spaceid`）；
- **中文**：采用**滑动 2-gram（双字切片）**，例如 `"报错排查"` → `["报错", "错排", "排查"]`，无需加载几十 MB 分词词典，天然兼容平台专有名词。

### 2.3 分字段加权词频（TF）与全局文档频次（DF）
- **文档词袋（`doc.tokens`）**：
  - `module + 路径 + title + 所有 # 标题`：权重 **`× 4`**
  - 正文提取出的错误码：权重 **`× 6`**
  - 文档正文全文：权重 **`× 1`**
- **API 词袋（`apiTokens`）**：
  - `api.id + module + title`：权重 **`× 4`**
  - `description + path`：权重 **`× 1`**
- **全局文档频次（`df`）**：统计每个词项在所有文档与 API 中出现的总条目数，用于查询时计算 IDF（越稀有的专业词权重越高，高频泛词权重自动降低）。

---

## 三、`kb_search` 与 `kb_read` 查询原理

### 3.1 `kb_search` 的 3 种工作模式

| 模式 | 触发方式 | 底层逻辑 | 返回与上限 |
| :--- | :--- | :--- | :--- |
| **目录浏览** | `query: ""`（可选 `scope`、`module`） | 返回所有模块统计 `modules: [{ module, docs, apis }]` + 条目清单 | 默认并上限 **`50` 条**（超出会标 `truncated: true`） |
| **相关性检索** | `mode: "relevance"`（默认） | 对 `query` 分词并提错误码，按综合打分降序排列 | 默认 **`12` 条**，可调 `limit` `1`–`50` |
| **精确正文搜索** | `mode: "exact"`（`query` 不可空） | 遍历内存 `rawLines` 与 API 序列化文本做大小写不敏感**纯子串匹配** | 默认 **`20` 条**，上限 **`50` 条**；单文档最多返回 **5 处**，附带精确 `lineNumber`、前后 1 行 `context` 与 `offsetHint`（回退 200 字符） |

#### 相关性模式打分公式（`server/knowledge.ts:386-451`）
1. **标题/路径直接命中完整 `query`**：文档 `+25` 分 / API `+30` 分；
2. **错误码命中（仅文档）**：正文包含该错误码 `+40` 分，标题包含再 `+45` 分；
3. **分词类 BM25 累加**：对 `query` 的每个分词项，若条目中词频为 $\text{tf}$，全局出现数为 $\text{df}$，总条目数为 $N$：
   $$\text{idf} = \ln\left(1 + \frac{N - \text{df} + 0.5}{\text{df} + 0.5}\right), \quad \Delta\text{score} = \frac{\text{tf}}{\text{tf} + 1.5} \times \max(0.2, \text{idf}) \times 4$$

### 3.2 `kb_read` 按需分页读取原理
- **读取 API（`target = "<apiId>"`）**：直接从内存 `this.apis` 吐出该单个接口的 `method`、`pathTemplate`、`effect`、`requiresConfirmation`、`requiresSpaceHeader` 与完整 `params` Schema，**绝不读取整份大 `.json` 文件**，大幅节省 Token。
- **读取文档（`target = "docs/..."`）**：经 `readApproved` 安全读取（上限 128KB），按 `offset`（`0`–`130000`）与 `limit`（`200`–`16000`，默认 `8000` 字符）返回切片，同时给出 `totalCharacters` 与 `nextOffset`（未读完时继续翻页，已读完为 `null`）。
- **配合 `exact` 一步跳读**：`kb_search(mode="exact")` 返回 `offsetHint` → `kb_read({ target, offset: offsetHint, limit: 4000 })` 直接定位到正文对应段落。

---

## 四、与原生 `bash`（`ls` / `grep` / `cat`）对比

| 对比维度 | 原生 `bash` 命令 | 内置 `kb_search` + `kb_read` |
| :--- | :--- | :--- |
| **安全性** | 高危（Prompt Injection 可执行任意命令、读环境变量/密钥、写删文件） | **无 Shell、零命令注入、零 ReDoS、只读目录强隔离**，满足企业生产安全评审 |
| **中文模糊检索** | `grep` 只能字面精确匹配，换个说法即 0 命中，常需反复试错 5–8 轮 | **中文 2-gram + 标题/错误码加权 + BM25**，通常 1 次即排到前几名 |
| **结构化 API 读取** | `cat` 大 JSON 会把几十个无关接口一起塞进上下文 | 精确按 `apiId` 只读 1 个接口的 Schema，极省 Token 且防接口幻觉 |
| **执行性能与跨平台** | 每次 `fork` 子进程扫磁盘；Windows/Linux 命令不兼容 | 纯内存计算（`< 1ms`），Windows 本地与 Linux 容器行为 100% 一致 |
| **局限性** | 支持任意复杂正则与多级管道过滤 | 不支持复杂正则与多词 AND 管道；新增文件需重启服务重建内存索引 |

---

## 五、容量硬上限、性能表现与推荐数量级

### 5.1 代码硬上限（实查源码）

| 项目 | 硬上限 | 源码位置 |
| :--- | :--- | :--- |
| `docs/` 文档总篇数 | **`500 篇`**（超出启动报错） | `server/knowledge.ts:205` |
| 单篇 `.md` 文档大小 | **`131,072 字节`（128KB）** | `server/knowledge.ts:206,488` |
| `apis/` 接口总条数 | **无代码硬上限** | — |
| 单个 `apis/*.json` 文件大小 | **`262,144 字节`（256KB）**（约可放 150–200 个接口） | `server/knowledge.ts:239` |
| `kb_search` 单次返回条数 | 最大 **`50` 条**（默认相关性 12 / 精确 20 / 目录 50） | `server/knowledge.ts:297,381` |
| 单次工具返回给模型的字符数 | **`48,000` 字符** | `server/registry.ts:379` |

### 5.2 推荐控制的「最佳实践数量级」

内存索引本身算力开销极小（500 篇文档 + 500 个 API 启动仅约 50–150ms、占内存 ~15–30MB、查询 < 5ms）。真正决定效果上限的是**检索信噪比与模型选型准确度**，建议控制在以下区间：

| 维度 | 推荐甜点区 | 超过后的现象与优化建议 |
| :--- | :--- | :--- |
| **帮助文档 + Skill 文档总数** | **`30`–`150 篇`**（单篇 **2KB–20KB**） | 超过 200 篇时纯词法 BM25 同义词召回率会下降：需拆细模块、写规范 `#` / `##` 标题并在开头列常见业务同义词；避免写 100KB 的巨无霸单篇 |
| **高频通用 API（平时单独调）** | **`15`–`40 个`** | 放入独立核心模块，并在 `prompts/domains.md` 做紧凑速查表，让模型直接点名 `apiId` |
| **总开放 API（含工作流专用）** | **`100`–`300 个`** | 若 80% 为工作流专用 API，务必按工作流拆入独立 `wf_*` 模块并在对应 Skill 文档中直指 `apiId`（详见 [SKILLS-GUIDE.md](SKILLS-GUIDE.md) 第 4 节）；300+ 时可加 `searchVisible: false` 屏蔽出模糊搜索池 |
| **单个 `module` 内条目数** | **`<= 30–40 条`** | 超过 50 条后，按模块空搜浏览会触发 50 条截断 |

### 5.3 提升命中率的 4 个编写技巧
1. **文档标题要直白**：一级 `# 标题` 和 `## 小标题` 权重是正文的 **4 倍**，把用户常问的关键词写进标题里；
2. **错误码写标准格式**：如 `DAAS-5002`、`ERR_SQL_SYNTAX`、`504` 会触发 `+40`/`+45` 额外加权；
3. **API 描述补全同义词**：在 `apis/*.json` 的 `title` / `description` 里顺手写清业务别名（如“查询 API 配置详情（接口定义、SQL 模板、入参、超时与限流）”）；
4. **文档支持多级目录，API 清单平铺放置**：`docs/` 可随意建多级分类目录；`apis/` 保持直接放 `apis/<module>.json`，不要建子目录。
