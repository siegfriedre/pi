# DaaS Agent 开放 API 清单（`apis/*.json`）编写与调优指南

本文档面向业务接入人员与开发同学，总结两件事：
1. **怎么写 `daas-web/.daas/knowledge/apis/*.json` 才能让大模型「搜得到、看得懂、一次调通」**；
2. **服务启动与运行期的全部硬校验规则**（对照源码 `server/knowledge.ts`、`server/safety.ts`、`server/adapters/platform.ts`）。

> **前置提醒**：本文档示例中的字段级 `description`、`example`、`default` 依赖 `server/types.ts` 与 `server/safety.ts` 已放行这 3 个标注键（若内网仓库尚未同步这 10 行改动，请先同步后再在 `params` 里使用它们）。

---

## 一、让大模型「一次调通」的 7 条黄金编写技巧

大模型调用 `daas_api_invoke` 前会先通过 `kb_search` 找到接口，再用 `kb_read(apiId)` 读取该接口的定义。接口能不能一次调通，**90% 取决于你写了多少“消歧义信息”**：

### 1. 接口 `title` 和外层 `description` 要带「业务同义词 + 使用场景」
- 索引引擎给 `api.id + module + title` 的权重是正文的 **4 倍**。
- **反例（难搜到）**：`"title": "查询接口"`、`"description": "查询 API 信息"`
- **正例（一搜就中）**：
  - `"title": "查询数据 API 配置详情（SQL模板、入参、数据源与限流）"`
  - `"description": "按 apiId 查询已发布或草稿状态的数据 API 完整定义，包含绑定数据源、SQL 模板、必填入参、超时与 QPS 限流。当用户询问某接口怎么调、有哪些入参或排查参数报错时优先调用。"`

### 2. ID 类参数必须写清「从哪个前置接口查出来」
- 模型最常犯的错就是把用户说的**中文名称**直接当 `apiId` 或 `datasourceId` 传进去。
- **正例**：
  ```json
  "apiId": {
    "type": "string",
    "maxLength": 120,
    "description": "接口唯一编码（非中文名；若未知，必须先调用 ops.api.list 按关键词检索获取）",
    "example": "api_order_monthly"
  }
  ```

### 3. 日期/时间参数必须写死精确格式 + `example`
- 不要只写 `"开始时间"`，模型不知道该传 `2026-12-01`、`2026-12-01 00:00:00` 还是 `1796192299000`！
- **正例**：
  ```json
  "startTime": {
    "type": "string",
    "maxLength": 32,
    "description": "查询开始时间，格式严格为 YYYY-MM-DD HH:mm:ss（东八区），禁止传时间戳",
    "example": "2026-12-01 00:00:00"
  }
  ```

### 4. 枚举值（尤其是数字码 `0/1/2`）必须配 `enum` + 逐项中文解释
- **正例**：
  ```json
  "status": {
    "type": "integer",
    "enum": [0, 1, 2],
    "description": "发布状态：0=草稿，1=已发布，2=已下线",
    "default": 1,
    "example": 1
  }
  ```
- **注意**：`enum` 元素类型必须和 `type` 严格一致（`integer` 写 `[0, 1, 2]`，绝不写 `["0", "1", "2"]`）。

### 5. 分页参数必须写清起点（`0` 还是 `1`）与合理上限
- 限制 `pageSize` 最大值（如 `maximum: 50`），防止模型一次拉 1000 条把返回体打爆 512KB 或把上下文撑满：
  ```json
  "pageNum": {
    "type": "integer",
    "minimum": 1,
    "maximum": 100,
    "description": "页码，从 1 开始",
    "default": 1
  },
  "pageSize": {
    "type": "integer",
    "minimum": 1,
    "maximum": 50,
    "description": "每页条数，建议 10-20，最大 50",
    "default": 20
  }
  ```

### 6. 把「必填项」和「多余字段禁止」标准确
- 后端 `validate()` 强校验 `required` 和 `additionalProperties: false`：
  - 真正必填的才放进 `required`（不要把可选筛选条件放进 `required`，否则模型没值时会被迫乱填占位字符串）；
  - 始终写 `"additionalProperties": false`，一旦模型臆造了不存在的参数名，校验器会立刻报错提醒它自纠正。

### 7. 大量接口（100+）务必做好 `module` 拆分与工作流隔离
- 单个 `module` 控制在 **≤ 30–40 个接口**（避免空目录浏览触及 50 条截断）；
- 高频通用接口放在 `ops` / `dev` / `stats` 等核心模块，工作流专用接口单独拆到 `apis/wf_*.json`（`"module": "wf_xxx"`），并在 `description` 开头标明 `[工作流专用 · 仅配合 docs/skills/xxx.md 调用]`，避免平时搜索噪声干扰常用接口。

---

## 二、4 类标准模板（直接照抄改字段）

```json
{
  "module": "ops",
  "title": "平台运维与故障排查",
  "description": "用于查询接口详情、调用日志与执行受控变更",
  "apis": [
    {
      "id": "ops.api.detail",
      "version": "1",
      "title": "查询数据 API 配置详情（SQL、入参、限流）",
      "description": "按 apiId 查询接口完整配置。若未知 apiId，需先调用 ops.api.list 获取。",
      "method": "GET",
      "path": "/api/v1/ops/apis/{apiId}",
      "effect": "read",
      "requiresSpaceHeader": true,
      "params": {
        "path": {
          "type": "object",
          "properties": {
            "apiId": {
              "type": "string",
              "maxLength": 120,
              "description": "API 唯一标识（先由 ops.api.list 查得）",
              "example": "api_user_profile"
            }
          },
          "required": ["apiId"],
          "additionalProperties": false
        }
      },
      "limits": { "timeoutMs": 15000, "maxBytes": 262144, "maxRowsForModel": 30 }
    },
    {
      "id": "ops.log.search",
      "version": "1",
      "title": "按条件检索近期调用报错日志",
      "description": "按 traceId、apiId、时间区间与状态筛选调用日志，返回报错码、耗时与异常栈。",
      "method": "POST",
      "path": "/api/v1/ops/logs/search",
      "effect": "read",
      "requiresSpaceHeader": true,
      "params": {
        "query": {
          "type": "object",
          "properties": {
            "env": {
              "type": "string",
              "enum": ["test", "uat", "prod"],
              "description": "查询环境：test=测试，uat=预发，prod=生产",
              "default": "prod"
            }
          },
          "additionalProperties": false
        },
        "body": {
          "type": "object",
          "properties": {
            "apiId": {
              "type": "string",
              "maxLength": 120,
              "description": "接口唯一ID（可选，与 traceId 至少填一个）",
              "example": "api_user_profile"
            },
            "traceId": {
              "type": "string",
              "maxLength": 128,
              "description": "单次调用追踪号",
              "example": "tr_20261201_5002"
            },
            "startTime": {
              "type": "string",
              "maxLength": 32,
              "description": "开始时间，格式 YYYY-MM-DD HH:mm:ss",
              "example": "2026-12-01 00:00:00"
            },
            "statusList": {
              "type": "array",
              "maxItems": 10,
              "description": "筛选的调用结果列表",
              "items": {
                "type": "string",
                "enum": ["SUCCESS", "FAILED", "TIMEOUT"]
              },
              "example": ["FAILED", "TIMEOUT"]
            },
            "pageNum": { "type": "integer", "minimum": 1, "maximum": 100, "description": "页码（从 1 开始）", "default": 1 },
            "pageSize": { "type": "integer", "minimum": 1, "maximum": 50, "description": "每页条数（最大 50）", "default": 20 }
          },
          "required": ["startTime"],
          "additionalProperties": false
        }
      },
      "limits": { "timeoutMs": 20000, "maxBytes": 524288, "maxRowsForModel": 30 }
    },
    {
      "id": "dev.api.save_draft",
      "version": "1",
      "title": "保存数据 API 草稿（写操作，需人工确认）",
      "description": "将 SQL 保存为草稿。此接口为写操作，调用后不会直接写入，会生成网页确认卡由用户点击确认。",
      "method": "POST",
      "path": "/api/v1/dev/apis/draft",
      "effect": "write",
      "requiresSpaceHeader": true,
      "params": {
        "body": {
          "type": "object",
          "properties": {
            "name": { "type": "string", "maxLength": 100, "description": "API 中文名称", "example": "按月统计区域销售额" },
            "datasourceId": { "type": "string", "maxLength": 120, "description": "目标数据源ID（先由 dev.datasource.list 查得）" },
            "sql": { "type": "string", "maxLength": 10000, "description": "只读 SELECT 语句，动态参数必须用 #{param} 占位符" }
          },
          "required": ["name", "datasourceId", "sql"],
          "additionalProperties": false
        }
      },
      "limits": { "timeoutMs": 20000, "maxBytes": 131072, "maxRowsForModel": 10 }
    }
  ]
}
```

---

## 三、硬校验规则与限制大全（触犯任一条将启动失败或调用报错）

### 3.1 文件存放与结构限制
| 校验项 | 硬性规则 | 违反后果 |
| :--- | :--- | :--- |
| 存放目录 | 必须直接平铺在 `daas-web/.daas/knowledge/apis/*.json`（**不递归子目录**，禁止符号链接） | 子目录内的 `.json` 不会被加载；含符号链接直接拒启 |
| 单文件体积 | **`<= 262,144` 字节（256KB）** | 启动报 `RESOURCE_TOO_LARGE`（大模块请拆成多个 `.json`） |
| JSON 语法 | 严格标准 JSON（禁止注释、禁止尾逗号） | 启动报错 |
| 顶层结构 | 必须包含合法 `module` 字符串与 `apis` 数组 | 启动报错 |

### 3.2 接口级字段校验规则
| 字段 | 强校验规则 | 常见踩坑 |
| :--- | :--- | :--- |
| `module` | 正则 `/^[a-z0-9_-]{1,64}$/` | **只能小写字母、数字、`_`、`-`**，不能有大写字母、中文或点号 `.` |
| `id` | 正则 `/^[a-z][a-z0-9._-]{2,100}$/`，**所有文件全局唯一**，**禁止以 `sys` 开头** | 写大写字母、中文、长度 `< 3`、重名、或写成 `sys.xxx` 会直接启动失败 |
| `method` | 仅允许大写 **`"GET"`** 或 **`"POST"`** | 写 `PUT` / `DELETE` / `PATCH` 或小写 `get`/`post` 直接启动失败 |
| `path` | 必须 `/` 开头；禁止 `//`、`..`、`\`、空格、`?`、`#`；路径占位符仅支持 `{[A-Za-z0-9_]+}` | 千万别把 `?a=1` 写进 `path`，查询参数一律放到 `params.query` |
| `effect` | **仅严格小写 `"write"` 会触发人工确认卡** | ⚠️ **漏写或写成大写 `"WRITE"` 都会被静默当成 `"read"` 直接执行！** |
| `requiresSpaceHeader` | 布尔值，默认 `true`（自动透传 `spaceId` 请求头） | 只有显式写 `false` 才不传 `spaceId` |
| `version` | 字符串，默认 `"1"` | 写确认卡验签会比对 `version`，改接口入参结构时建议递增版本号 |

### 3.3 `params` Schema 白名单校验（`assertSchema`）
- **仅允许 3 个顶层分部**：`path`、`query`、`body`（GET 接口禁止传 `body`；若某分部未定义，调用时传该分部会报 400）。
- **仅允许 6 种 `type`**：`"object"`、`"array"`、`"string"`、`"number"`、`"integer"`、`"boolean"`。
- **每个 Schema 对象仅允许以下 13 个键（多写任何其他键直接启动失败！）**：
  - 核心与类型：`type`、`properties`、`required`、`additionalProperties`、`items`
  - 约束与枚举：`enum`、`maxLength`、`minimum`、`maximum`、`maxItems`
  - 说明标注（已放行）：`description`（字符串且 `<= 500` 字符）、`example`、`default`
- **❌ 严禁出现的关键字**：`format`、`pattern`、`minLength`、`minItems`、`$ref`、`oneOf`、`anyOf`、`allOf`、`nullable`、`title` 等。
- **结构硬约束**：
  - `type: "array"` **必须**带 `items`；
  - `required` 里的每个字段名**必须**已在 `properties` 中定义；
  - 默认校验保护：嵌套深度 `<= 12`、对象键 `<= 100`、未配 `maxItems` 时数组上限 `200`、未配 `maxLength` 时字符串上限 `8000`、禁止 `__proto__`/`constructor`/`prototype`。

### 3.4 `limits` 自动夹紧范围与后端响应硬约束
| 项 | 默认值 | 允许范围 / 硬限制 |
| :--- | :--- | :--- |
| `limits.timeoutMs` | `20000`（20s） | 强制夹紧 **`1000`–`60000`** ms（填更大也会被压回 60 秒） |
| `limits.maxBytes` | `524288`（512KB） | 强制夹紧 **`4096`（4KB）–`2097152`（2MB）**，超出直接断流报 413 |
| `limits.maxRowsForModel` | `30` | 强制夹紧 **`1`–`100`** 行（仅影响返回给模型的预览行数，不截断 `data_analyze` 全量计算） |
| 目标 Java 接口响应格式 | — | ① 必须返回 `Content-Type: application/json`；<br>② 禁止 HTTP 301/302 重定向；<br>③ 返回 JSON 深度 `<= 12`、单字符串 `<= 50000`、数组 `<= 2000` 项、对象键 `<= 100`；<br>④ 工具最终序列化返回给模型的总字符数 **`<= 48,000` 字符**（超出报 `OUTPUT_LIMIT`） |

---

## 四、改完 `apis/*.json` 后的 5 秒自检命令

因为 `main.ts` 启动时可能脱敏隐藏具体报错行，每次新增/修改 `apis/*.json` 后，建议先在仓库根目录跑一行校验脚本，有问题会精确指出哪个文件、哪个 `apiId` 或哪条 Schema 规则没过：

```powershell
./node_modules/.bin/tsx --tsconfig daas-web/tsconfig.json -e "import { KnowledgeBase } from './daas-web/server/knowledge.ts'; const kb = new KnowledgeBase(process.cwd() + '/daas-web'); await kb.load(); console.log('校验通过！文档数:', kb.docs.size, '接口数:', kb.apis.size);"
```
