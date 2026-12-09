# DaaS 模型配置与公司内网 vLLM 切换指南

所有模型连接信息与默认选择集中维护在两个本地私有配置文件中（已在 `.gitignore` 中忽略，不会误提交密钥，打包 `dist/` 时也不会进入发布目录）：

- **模型地址、密钥与额外请求体参数**：`daas-web/.daas/models.json`
- **默认使用的模型与思考级别**：`daas-web/.daas/settings.json`

修改这两个文件后，重启服务即可生效。

---

## 一、个人笔记本测试配置（官方 `deepseek-flash`，低思考档位）

当前已默认将思考级别调为 **`"low"`**（兼顾响应速度与基础推理；若想彻底关闭思考追求极速，可将 `settings.json` 中的 `defaultThinkingLevel` 改为 `"off"`）：

1. `daas-web/.daas/models.json`（只需把 `apiKey` 换成你的密钥）：
```json
{
  "providers": {
    "deepseek": {
      "api": "openai-completions",
      "baseUrl": "https://api.deepseek.com",
      "apiKey": "sk-你的真实DeepSeek密钥",
      "authHeader": true,
      "compat": {
        "supportsStore": false,
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": true,
        "maxTokensField": "max_tokens",
        "thinkingFormat": "deepseek",
        "requiresReasoningContentOnAssistantMessages": true
      },
      "models": [
        {
          "id": "deepseek-flash",
          "name": "DeepSeek V4.1 Flash",
          "reasoning": true,
          "thinkingLevelMap": {
            "off": "none",
            "minimal": "low",
            "low": "low",
            "medium": "high",
            "high": "high",
            "xhigh": "high",
            "max": "max"
          },
          "input": ["text", "image"],
          "contextWindow": 1000000,
          "maxTokens": 16384
        }
      ]
    }
  }
}
```

2. `daas-web/.daas/settings.json`：
```json
{
  "defaultProvider": "deepseek",
  "defaultModel": "deepseek-flash",
  "defaultThinkingLevel": "low",
  "basePath": "/agent",
  "widgetEnabled": true,
  "enablePageContext": true,
  "storageMode": "memory"
}
```

3. 启动：`npm run mock`

---

## 二、移植到公司内网：自建 vLLM 部署的 DeepSeek V4（含自定义请求 Body 字段）

针对公司内部使用 **vLLM** 自建部署的 DeepSeek V4，系统专门提供了三类配置位，**无需修改任何代码即可追加任意请求体字段**：

| 配置项 | 作用说明 |
| --- | --- |
| **`extraBody`** *(Provider 级或 Model 级)* | **任意自定义顶层请求 Body 字段**，发送请求前原样合并进 `/v1/chat/completions` 的 JSON 请求体（例如 vLLM 的 `chat_template_kwargs`、`spaces_between_special_tokens`、`skip_special_tokens`、`vllm_xargs` 或内部网关扩展字段）。为安全起见，仅禁止覆盖 `model`/`messages`/`tools`/`stream` 核心协议字段。 |
| **`samplingParams`** | 采样参数：`temperature`、`top_p`、`top_k`、`min_p`、`repetition_penalty`、`presence_penalty`、`frequency_penalty`、`seed`。 |
| **`compat`** | 协议兼容开关：如 vLLM 模板思考控制 `"thinkingFormat": "chat-template"`、多轮工具调用回传 `reasoning_content`（`"requiresReasoningContentOnAssistantMessages": true`）、vLLM 请求调度优先级 `"vllmPriority": 0`、关闭严格 Schema（`"supportsStrictMode": false`）。 |

### 公司内网 vLLM DeepSeek V4 完整配置模板

`daas-web/.daas/models.json`：
```json
{
  "providers": {
    "company-vllm": {
      "api": "openai-completions",
      "baseUrl": "http://vllm-deepseek.internal.company:8000/v1",
      "authHeader": false,
      "headers": {
        "Authorization": "Bearer ${COMPANY_LLM_KEY}"
      },
      "compat": {
        "supportsStore": false,
        "supportsDeveloperRole": false,
        "supportsStrictMode": false,
        "maxTokensField": "max_tokens",
        "requiresReasoningContentOnAssistantMessages": true
      },
      "extraBody": {
        "chat_template_kwargs": {
          "enable_thinking": false
        },
        "spaces_between_special_tokens": false,
        "vllm_xargs": {
          "biz_source": "daas-agent"
        }
      },
      "models": [
        {
          "id": "deepseek-v4",
          "name": "公司自建 DeepSeek V4 (vLLM)",
          "reasoning": false,
          "contextWindow": 131072,
          "maxTokens": 16384,
          "samplingParams": {
            "temperature": 0.2,
            "top_p": 0.95,
            "repetition_penalty": 1.05
          },
          "extraBody": {
            "skip_special_tokens": true
          }
        }
      ]
    }
  }
}
```
> 注：若公司内网 vLLM 完全免认证，去掉 `headers` 里的 `Authorization` 并保留 `"authHeader": false` 即可；`models[i].extraBody` 会自动与外层 `provider.extraBody` 合并（同名键以模型级为准）。

对应的 `daas-web/.daas/settings.json`：
```json
{
  "defaultProvider": "company-vllm",
  "defaultModel": "deepseek-v4",
  "defaultThinkingLevel": "off",
  "basePath": "/agent",
  "widgetEnabled": true,
  "enablePageContext": true,
  "authMode": "cookie-bff",
  "storageMode": "mysql-redis"
}
```
