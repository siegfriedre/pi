# DaaS Agent Skills 设计、组织与扩展指南

本文档说明如何在当前 DaaS Agent 架构下新增与管理 **Skills（业务技能 / SOP 工作流 / 自定义代码工具）**，并专门给出**「几十个复杂工作流 + 上百个专用 API」**场景下的防干扰分层实践。

---

## 一、先明确当前架构的硬规则

1. **不要自建 `daas-web/.daas/skills/` 目录**：
   - 为满足安全合规（禁止自动目录发现与运行期动态加载），当前版本已移除旧的 `.daas/skills/` 扫描器。
   - 放进 `.daas/skills/` 的文件**既不会被建索引**，也会在 `npm run build` 打包时被 [release-policy.mjs](../scripts/release-policy.mjs) 的 6 项白名单**静默过滤掉**。
2. **所有 Skill 落地必须走以下 3 条官方受控通道之一**（全部会被自动打包进生产镜像 `dist/`）。

---

## 二、3 种 Skill 实现方式（按场景选择）

| Skill 类型 | 落地位置 | 是否自动建索引 | 适用场景 |
| :--- | :--- | :---: | :--- |
| **方式 1：SOP / 工作流剧本型 Skill（90% 推荐）** | `daas-web/.daas/knowledge/docs/skills/*.md` | ✅ **自动建索引**（`module: "skills"`） | 多步骤排障、发布审批流、数据核对、巡检流程、复杂开发 SOP 等（按需读取，平时不占 System Prompt Token） |
| **方式 2：全局高频硬规则 / Skill 路由目录** | `daas-web/.daas/prompts/domains.md` | 常驻 System Prompt（免检索） | 全站最高频核心流程、核心通用 API 速查表、以及指向 `docs/skills/` 的路由索引（单文件上限 **32KB**） |
| **方式 3：可执行代码型 Skill（自定义工具）** | `daas-web/.daas/extensions/*.ts` + `.daas/index.ts` 注册 | 自动注入模型 Tool 列表 | 需要写 TypeScript 执行复杂数据计算、结构化校验、定制 HTML 报告或组合编排逻辑（类似 `data-analyze.ts`） |

---

## 三、方式 1 实战：编写 SOP / 工作流型 Skill（推荐）

### 3.1 目录组织规范
将工作流剧本按业务域放在 `daas-web/.daas/knowledge/docs/skills/` 下（支持多级子目录，启动时自动递归扫描，统一归入 `module: "skills"`）：

```text
daas-web/.daas/knowledge/docs/skills/
  ├── ops/
  │   ├── slow-sql-diagnosis.md       # 慢 SQL 诊断工作流
  │   └── datasource-failover.md      # 数据源故障排查工作流
  ├── release/
  │   ├── api-batch-publish.md        # API 批量发布审批工作流
  │   └── api-rollback.md             # 接口回滚工作流
  └── governance/
      └── schema-compliance-check.md  # 表结构合规巡检工作流
```

### 3.2 高质量 Skill Markdown 模板

一份好的 Skill 文档应该**直接写明精确的 `apiId` 调用顺序**（不要让模型靠猜去搜工作流里的中间步骤接口）：

```markdown
# Skill：API 批量发布前合规检查与发布流程

## 适用场景与触发关键词
当用户要求「批量发布 API」「上线前检查」「发布前合规校验」时，严格按本流程执行。

## 前置必填信息
- `spaceId`（从当前空间上下文获取）
- 待发布的 `apiIds` 列表或发布单号 `releaseOrderId`

## 标准执行步骤
1. **拉取待发布清单**：先调用 `kb_read({ target: "wf.release.list_items" })` 核对入参，再调用 `daas_api_invoke` 查询本次发布包含的接口列表。
2. **执行 SQL 与权限预检**：依次调用 `wf.release.sql_check` 与 `wf.release.auth_check`，汇总所有阻断项（ERROR）与告警项（WARN）。
3. **阻断判断**：
   - 若存在任意 ERROR 项：停止后续发布，向用户列出逐条修复建议；
   - 若全部通过：向用户展示汇总确认摘要。
4. **受控提交发布（写操作）**：仅在用户明确要求提交时，调用写接口 `wf.release.submit`（`effect: "write"`），系统会自动弹出「写入确认卡」由用户手动点击确认。

## 输出格式要求
- 使用分点列表给出检查通过率、阻断项清单与下一步建议；
- 不得跳过第 2 步直接提交发布。
```

### 3.3 在 `prompts/domains.md` 建立轻量「Skill 路由目录」（核心提效技巧）

当你有 **20～50 个工作流 Skill** 时，建议在 `daas-web/.daas/prompts/domains.md` 末尾加一张紧凑的路由表（50 行大约仅占 2–3KB）：

```markdown
# 专项工作流 Skills 路由（命中场景必须先查阅再执行）
遇到以下专项任务时，先调用 `kb_read({ target: "对应路径" })` 或 `kb_search({ query: "...", module: "skills" })` 读取完整流程再操作：
- 慢 SQL / 执行超时深度诊断 → `docs/skills/ops/slow-sql-diagnosis.md`
- API 批量发布前检查与发布 → `docs/skills/release/api-batch-publish.md`
- 接口紧急回滚流程 → `docs/skills/release/api-rollback.md`
```

**优势**：平时 95% 的详细步骤留在硬盘/知识库里不占上下文 Token；一旦用户问到对应场景，模型一步精准 `kb_read` 拉取完整剧本，**零漏触发、零 Token 浪费**。

---

## 四、几十个工作流 + 上百个专用 API 的防干扰最佳实践

当业务发展到**「80% 是工作流专用 API（上百个），20% 是 Agent 日常高频单独调用的通用 API（15～30 个）」**时，如果把所有接口混在同一个 `apis/` 池子里让模型盲搜，会出现 3 个问题：
1. **Top-12 噪声稀释**：工作流中间步骤 API 的标题/描述往往也带“API”“查询”“日志”等词，会挤占 `kb_search` 默认 Top-12 的名额，导致模型搜偏或误调工作流半成品接口；
2. **全局 IDF 轻微拉偏**：大量工作流专用 API 里重复出现的词会拉低对应词的全局 IDF 权重；
3. **目录浏览截断**：超过 50 条后，`kb_search({ query: "", scope: "apis" })` 会触发 50 条截断。

### 推荐的 4 步隔离策略（无需改引擎即可把干扰降至最低）

1. **核心 20% 高频通用 API → 独立模块 + `domains.md` 速查表**
   - 把日常高频通用接口放进清晰的业务模块（如 `ops`、`dev`、`stats`），单模块控制在 **≤ 30–40 个接口**；
   - 把这 15～30 个最常用接口的 `apiId` + 一句话用途，整理成速查表写进 `prompts/domains.md`。
   - **效果**：处理日常单点查询时，模型直接按速查表调 `kb_read(apiId)` + `daas_api_invoke`，**完全绕过模糊搜索，不受那 80% 工作流 API 影响**。
2. **80% 工作流专用 API → 按工作流拆到独立 `wf_*` 模块**
   - 例如 `apis/wf_release.json`（`"module": "wf_release"`）、`apis/wf_migrate.json`（`"module": "wf_migrate"`），不要混进 `ops.json` / `dev.json`；
   - 接口 `id` 统一加前缀（如 `wf.release.precheck`），`description` 开头标明 `[工作流专用 · 仅配合 docs/skills/release/xxx.md 调用]`，防止模型日常误调。
3. **Skill 文档内硬编码精确 `apiId`**
   - 在 `docs/skills/*.md` 里直接写出每一步要调用的精确 `apiId`，模型走工作流时直接 `kb_read(精确 apiId)` 拿参数 Schema，同样不依赖模糊搜索。
4. **（未来规模超过 300+ API 时的可选增强）**
   - 后续如果工作流专用 API 增长到数百个，可在 `knowledge.ts` 中给 `ApiManifestEntry` 增加一个约 10 行代码的可选字段 `"searchVisible": false`（或 `"workflowOnly": true`）：隐藏出 `kb_search` 模糊搜索列表，但仍保留 `kb_read(精确 apiId)` 与 `daas_api_invoke` 白名单校验，彻底实现搜索池零噪声。

---

## 五、方式 3 实战：注册可执行代码型扩展工具（`.daas/extensions/`）

如果某个 Skill 需要写 TypeScript 代码逻辑（例如复杂统计、结构化 Diff、定制图表/报告），只需 2 步：

### 第 1 步：在 `daas-web/.daas/extensions/` 新建插件文件
```ts
import type { ExtensionToolDefinition } from '../../server/registry.ts';

export const mySkillTool: ExtensionToolDefinition = {
  // 命名强规则：/^[a-z][a-z0-9_]{2,63}$/，禁止以 sys_ 开头，禁止与内置 4 工具重名
  name: 'sql_cost_estimator',
  // 描述上限 <= 1000 字符
  description: '评估只读 SQL 的扫描复杂度与潜在慢查询风险点',
  // 参数 Schema 仅允许 assertSchema 的 10 个白名单键（严禁写 description/default 等！）
  parameters: {
    type: 'object',
    properties: {
      sql: { type: 'string', maxLength: 10000 },
    },
    required: ['sql'],
    additionalProperties: false,
  },
  label: '评估 SQL 复杂度',
  async execute(args, ctx) {
    const sql = String(args.sql ?? '');
    return { space: ctx.space, hasSelectStar: /select\s+\*/i.test(sql) };
  },
};
```

### 第 2 步：在 `daas-web/.daas/index.ts` 显式注册
```ts
import type { Registry } from '../server/registry.ts';
import { analyzeData } from './extensions/data-analyze.ts';
import { mySkillTool } from './extensions/sql-cost-estimator.ts';

export default function register(registry: Registry): void {
  registry.registerAnalyzer(analyzeData);
  registry.registerTool(mySkillTool);
}
```

> **约束提醒**：单次工具返回序列化上限 `48,000` 字符；单轮工具调用上限 `60` 次（串行执行）；所有硬限制详见 [LIMITS-AND-GOTCHAS.md](LIMITS-AND-GOTCHAS.md)。
