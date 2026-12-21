# Daas 公司定制版（基于 Pi 1.10.0）

保留 Pi coding-agent 的 TUI、命令行、JSONL RPC、SDK、本地工具、会话、扩展、内置 MCP 与 codemode。模型只通过 `openai-completions` / `openai-responses` 调用本地或内网配置的 OpenAI 兼容端点。

## Windows 启动

需要 **Node.js 22.19+**（推荐 Node.js 24）。1.10.0 使用 Node 原生 TypeScript 运行能力（`--import source-resolver.ts`），不再依赖 `tsx`。

```powershell
npm ci --ignore-scripts --no-audit --no-fund
$env:DEEPSEEK_API_KEY = "你的密钥"
.\start.ps1
```

### 无法配置 npm registry 时：通过淘宝 CDN 离线安装（仅需访问 `cdn.npmmirror.com`）

无需配置 npm 源、全程不调用 `npm`，自动按 `package-lock.json` 从淘宝 CDN 批量下载 58 个运行时 `.tgz`、校验 SHA-512 完整性并解包到 `node_modules`：

```powershell
# 一键从淘宝 CDN 下载并离线安装运行时依赖（支持断点续传）
.\scripts\download-cdn-deps.ps1 -Install

# 如需分开执行（例如仅打印 curl 命令、仅下载、或在其他机器解包）：
.\scripts\download-cdn-deps.ps1 -PrintCommands
.\scripts\download-cdn-deps.ps1
node scripts/install-from-tarballs.mjs --clean
```

`start.ps1` 调用 `da-test.ps1`，再通过 `node --import packages/coding-agent/src/experimental/source-resolver.ts` 运行 `packages/coding-agent/src/cli.ts`。启动器自动校验 Node.js 版本（≥ 22.19.0）、设置 `PI_PACKAGE_DIR` 并保留当前工作目录（亦可通过 `PI_WORK_DIR` 指定工作目录），支持任意路径与任意仓库目录名（如 `daasagent`）启动。

`--version`、`--help`、`--list-models` 可检查启动。模型列表只检查本地配置与凭据是否齐全，不验证密钥，也不请求模型接口。未设置环境变量时，模型不会出现在可用列表中。

默认工具为 `read`、`powershell`、`edit`、`write`、`ls`，由 `.config/agent/settings.json` 的 `defaultTools` 指定。命令执行使用 PowerShell；请确保 Windows PowerShell 或 PowerShell 7 可用。

## 配置位置

配置目录优先级：

1. 显式设置的 `DAAS_CODING_AGENT_DIR`，直接指向 `agent` 目录。
2. 安装仓库根目录的 `.config/agent`。
3. 仓库 `.config` 不存在时，使用用户目录的 `~/.pi/agent`。

`.config` 与 `.pi` 使用相同结构：模型在 `.config/agent/models.json`，扩展在 `.config/agent/extensions/`，设置在 `.config/agent/settings.json`，内网 MCP 可配置在 `.config/agent/mcp.json`。采用整目录选择，不逐文件合并用户目录；仓库中少一个文件不会悄悄读取 C 盘旧配置。

模板默认配置 DeepSeek V4.1 Flash（端点 `https://api.deepseek.com`，模型 ID `deepseek-flash`，密钥 `${DEEPSEEK_API_KEY}`）。接公司网关时修改 `baseUrl`、模型 `id`、输入能力和上下文上限，并同步 `settings.json` 的 `defaultModel`。

密钥不要写入仓库。凭据、会话、缓存、MCP 凭据与日志已加入 `.gitignore`。

## 网络、内网 MCP 与依赖调整

- 移除 Anthropic、Google、Bedrock、Meta、xAI、Radius 等云端 SDK、OAuth 实现及内置模型 provider，只保留 OpenAI SDK 作为模型传输。
- 关闭所有内置默认外部互联网请求：远程模型目录（`pi.dev`）、版本查询（`pi.dev`）、自更新、插件在线更新/安装、会话分享上传（`/share`）、故障报告上传（`/bug` 仅保留本地导出 zip）、工具自动下载（`rg`/`fd` 改为查找 PATH 或 `.config/agent/bin`），以及移除内置 `llama.cpp` 扩展（含 HuggingFace 搜索）。
- **保留内置 MCP 扩展（含 stdio 与 HTTP 传输）**：默认不配置任何 MCP 服务器，不配 `mcp.json` 时零外联；配置内网自建 MCP 地址即可直接使用。已移除 Radius 自动配置联动。
- **保留 `codemode`（`quickjs-wasi`）与 `lovely-mermaid`**：均为纯本地离线运行，无外部网络请求。
- 工作区仅安装 8 个核心包：`telemetry`、`schema`、`tui`、`codemode`、`mcp`、`ai`、`agent`、`coding-agent`。移除无关的 `apps/*`、`durable`、`env`、`evals`、`chord` 及上游发布/统计脚本。
- 安全版本修复：`semver` 固定 `7.8.6`（修复 ReDoS）、`undici` 使用 `8.12.4`（修复旧版 8.5.0 多项高危漏洞）、开发态 `vite` 覆盖为 `8.3.8`（修复 RCE），全锁文件 `npm audit` 零已知漏洞。

这些修改彻底禁用 Daas 内置的默认外部联网功能；你自己配置的模型端点、内网 MCP、自定义扩展及 shell 命令保留内网与宿主机访问能力。

## 品牌插件

使用 `.config/agent/extensions/daas-reband.ts` 仅替换默认系统提示词中的品牌描述部分，保留路径、追加提示词和项目上下文，自定义提示词保持原样，重复执行幂等。

`piConfig.name` 和命令名改为 `daas`，npm 包名保留 `@earendil-works/*`，保证扩展导入路径正常。

## 验证脚本

根目录 `scripts/` 仅保留当前开发与构建流程所需脚本：

| 脚本 | 用途 |
| --- | --- |
| `biome-check.mjs` | 代码格式与 Lint 检查 |
| `check-pinned-deps.mjs` | 检查外部直接依赖是否固定精确版本 |
| `check-runtime-deps.mjs` | 检查源码导入的运行依赖是否声明完整 |
| `check-ts-relative-imports.mjs` | 检查 TypeScript 相对导入写法 |
| `check-lockfile-commit.mjs` | 提交时检查是否意外修改依赖锁文件 |
| `git-hooks.mjs` | 启用 `.husky` 钩子 |
| `package-files.mjs` | 跨平台构建目录清理与资源复制 |
| `download-cdn-deps.ps1` | 通过淘宝 CDN（`curl.exe`）批量下载 `.tgz` 并可选一键离线安装 |
| `install-from-tarballs.mjs` | 校验 `.tgz` SHA-512 并离线解包到 `node_modules`（无需 npm registry） |

```powershell
npm run check
npm run test:daas
python -m unittest discover -s remote-bridge/tests -v
```
