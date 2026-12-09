# DaaS Agent 容器化与流水线部署方案备忘录

本文档整理了 DaaS Agent（无状态 Node.js 后端服务，自带前端静态资源）的**两种完整容器部署方案**，以及 `Dockerfile` 模板、环境变量清单、避坑要点与合规对比，便于测试联调与正式投产时直接照做。

> **架构定位**：本项目是单个无状态 Node.js 服务（Node `>= 22.19.0`，原生直接运行 `node server/main.ts`），顺带托管 `public/` 下的静态文件（`loader.js`、`index.html`、`app.js`、`styles.css`）。容器化只需打成**单个后端镜像**，无需拆前后端容器，容器内也无需安装 Nginx 或 `node_modules`。

---

## 一、两种部署方案对比

| 对比维度 | **方案一：源码进 Git + 流水线构建（正式生产推荐）** | **方案二：本地构建 `dist/` 传仓打镜像（联调/测试过渡）** |
| :--- | :--- | :--- |
| **构建位置** | 流水线或 Docker 构建阶段执行 `npm run build` | 开发机（Windows/Mac）本地执行 `npm run build` |
| **Git 仓库内容** | 只存源码、`package-lock.json`、知识库文档、无密钥配置模板 | 额外包含构建产物 `daas-web/dist/`（含合并后的 `framework.bundle.mjs`） |
| **依赖私服要求** | 需公司内网 npm 源齐备（或用子方案 1B 将 `typebox` 放 `vendor/`） | 流水线完全不需要拉取 npm 依赖 |
| **合规与安全审计** | ✅ 符合金融/企业「源码可溯源、流水线可复现构建、过 SCA 扫描」要求 | ⚠️ 存在「黑盒产物 / 绕过 SCA / 人工误传密钥」风险，不建议用于正式投产 |
| **日常维护成本** | 低（改代码或 API 文档直接 `git push` 自动出包） | 较高（每次改完必须人工 `npm run build` 并重拷配置进 `dist/.daas/`） |

---

## 二、两种方案共用的前置配置

### 2.1 无密钥配置模板（`models.json` 与 `settings.json`）

- **`models.json` 严禁写入明文密钥**：`apiKey`（以及跨环境变化的 `baseUrl`、`headers`）统一用 `${ENV_NAME}` 占位符，容器启动时自动从环境变量读取：
  ```json
  {
    "providers": {
      "company-vllm": {
        "api": "openai-completions",
        "baseUrl": "${DAAS_LLM_BASE_URL}",
        "apiKey": "${DAAS_LLM_API_KEY}",
        "models": [
          {
            "id": "deepseek-v4",
            "name": "Company DeepSeek",
            "reasoning": true,
            "contextWindow": 131072,
            "maxTokens": 8192
          }
        ]
      }
    }
  }
  ```
- **环境变量与 `settings.json` 优先级**：
  ```text
  环境变量（process.env） > .daas/settings.json > 代码内置默认值
  ```
- **重要提醒**：`defaultProvider`、`defaultModel`、`defaultThinkingLevel` 这 3 项**没有对应的环境变量**，只能从 `settings.json` 读取：
  - 若 `models.json` 里**只配了 1 个模型**：不提供 `settings.json` 也能自动唯一选中启动；
  - 若 `models.json` 里**配了 2 个及以上模型**：必须提供 `settings.json` 指定默认模型，否则启动报错。

### 2.2 容器平台（OCP / K8s）必填运行时配置

1. **必填环境变量**（不要写死进镜像）：
   - `DAAS_LLM_API_KEY`（对应 `models.json` 中的占位符，走 Secret 注入）
   - `DAAS_LLM_BASE_URL`（如 `models.json` 中 `baseUrl` 也做了占位符）
   - `DAAS_PUBLIC_ORIGIN`：**正式模式必填**，浏览器地址栏实际访问的 Origin（如 `https://daas.example.com`，**不含路径和末尾 `/`**）
   - `DAAS_AUTH_VERIFY_URL`（Java `/me` 鉴权接口）或 `DAAS_JWT_HS256_SECRET`：**二选一必填**
   - `DAAS_PLATFORM_BASE_URL`：DaaS Java 后端根地址
   - `DAAS_APPROVAL_SECRET`：写操作确认卡签名密钥（≥ 16 字符，**多副本必须配相同值**）
   - 可选覆盖项：`DAAS_TASK_TIMEOUT_MS`（默认 `600000` = 10 分钟）、`DAAS_WIDGET_ENABLED`（设为 `0` 一键隐藏悬浮球）

2. **健康检查探针（Liveness / Readiness）**：
   - 协议：`HTTP GET`，端口：`8080`（与 `DAAS_PORT` 一致）
   - 路径：**`/agent/healthz`**（免鉴权，返回 `200` 及已加载的 `docsLoaded` / `apisLoaded` 数量）

---

## 三、方案一：源码进 Git + 流水线编译构建（正式生产推荐）

### 3.1 Git 仓库必须提交的文件清单

确保以下文件全部纳入 Git（**尤其不要漏掉根目录的 `LICENSE` 和 `UPSTREAM.json`**，否则 `npm run build` 会报 `ENOENT`）：
- ✅ `package.json`、`package-lock.json`（保留原版精确 7 个直接依赖 + 35 条锁记录）
- ✅ `LICENSE`、`UPSTREAM.json`
- ✅ `packages/agent/`、`packages/ai/`、`packages/telemetry/`
- ✅ `scripts/`、`daas-web/build.mjs`、`daas-web/tsconfig.json`、`daas-web/package.json`
- ✅ `daas-web/server/`、`daas-web/public/`
- ✅ `daas-web/.daas/index.ts`、`daas-web/.daas/extensions/`、`daas-web/.daas/knowledge/`、`daas-web/.daas/prompts/`
- ✅ 无密钥配置模板：推荐放在仓库 `deploy/models.json`、`deploy/settings.json`（避开 `.gitignore` 对 `daas-web/.daas/models.json` 和 `settings.json` 的忽略规则）
- ✅ 根目录 `Dockerfile` 与 `.dockerignore`
- ❌ **不要提交**：`node_modules/`、`daas-web/dist/`、`.env`、含真实密钥的本地 `models.json`、`*.zip`

根目录 `.dockerignore` 示例：
```text
.git/
node_modules/
daas-web/dist/
daas-web/.dist-staging-*/
daas-web/.daas/models.json
daas-web/.daas/settings.json
.env
.env.*
*.zip
*.log
```

---

### 3.2 子方案 1A：公司内网 npm 私服已补齐 `typebox@1.3.27`（最标准）

#### 上架 `typebox@1.3.27` 到公司私服的提单信息
如需下载标准离线包上传私服（纯 JS，Windows / Linux 通用）：
```sh
npm pack typebox@1.3.27
```
安全评审备查信息：
- **包名与版本**：`typebox@1.3.27`
- **开源协议**：MIT
- **传递依赖数**：0（无任何第三方子依赖）
- **原生二进制**：无（纯跨平台 ESM JS，仅构建期打包进 `framework.bundle.mjs`，生产容器不安装 `node_modules`）
- **SHA-512 哈希**：`sha512-zu+jc1pcy4UiNThxikUr36f0Rybk9PEeCg/NE6adeWr/SKsdNO4EzZHYRDlv2YCVAfj3Odq3dESSo/jNyoBXzA==`

#### 构建方式 1：多阶段 `Dockerfile`（最省心，不依赖流水线机器 Node 版本）

```dockerfile
# ====== 阶段 1：容器内安装依赖并离线打包 ======
FROM <你的 Node 22.22 基础镜像> AS builder
USER root
WORKDIR /src

COPY package.json package-lock.json LICENSE UPSTREAM.json ./
COPY packages/ ./packages/
COPY scripts/ ./scripts/
COPY daas-web/ ./daas-web/

# 若基础镜像未默认配置公司内网 npm 源，取消下面这行注释
# RUN npm config set registry http://<公司内网npm源>

RUN npm ci --ignore-scripts && npm run build

# ====== 阶段 2：纯净运行镜像（零 node_modules） ======
FROM <你的 Node 22.22 基础镜像>
USER root

COPY --from=builder /src/daas-web/dist/ ${DEPLOYMENTS_DIR}/
# 若选择在容器平台挂载 ConfigMap，可删掉下面两行并配 DAAS_MODELS_FILE
COPY deploy/models.json ${DEPLOYMENTS_DIR}/.daas/models.json
COPY deploy/settings.json ${DEPLOYMENTS_DIR}/.daas/settings.json

WORKDIR ${DEPLOYMENTS_DIR}
RUN chmod -R a+rX ${DEPLOYMENTS_DIR}

EXPOSE 8080

ENV DAAS_HOST=0.0.0.0 \
    DAAS_PORT=8080 \
    NODE_ENV=production

USER ocpuser
CMD ["node", "server/main.ts"]
```

#### 构建方式 2：流水线独立脚本步骤 + 单阶段 `Dockerfile`
若流水线构建节点已配好 **Node `>= 22.19.0`**：
1. 流水线构建脚本（仓库根目录执行）：
   ```sh
   npm ci --ignore-scripts
   npm run build
   ```
2. 紧接着用下方「方案二」中的单阶段 `Dockerfile` 打包即可（确保 `.dockerignore` **没有**忽略 `daas-web/dist/`）。

---

### 3.3 子方案 1B：公司内网私服暂缺 `typebox@1.3.27`，通过 `vendor/` 仓内离线安装

当私服审批周期较长、但流水线只缺 `typebox@1.3.27` 这一个包时使用：

1. 在有外网机器执行 `npm pack typebox@1.3.27`，把 `typebox-1.3.27.tgz` 放到仓库 **`vendor/typebox-1.3.27.tgz`**；
2. 根 `.gitignore` 末尾加一行放行（因默认忽略了 `*.tgz`）：
   ```text
   !vendor/typebox-1.3.27.tgz
   ```
3. 使用多阶段 `Dockerfile`（构建期临时指向 `vendor/`，装完立刻还原原版 `package.json` & `package-lock.json` 再执行 `npm run build` 校验）：

```dockerfile
# ====== 阶段 1：容器内混合安装（仅 typebox 走本地 tgz，其余走私服） ======
FROM <你的 Node 22.22 基础镜像> AS builder
USER root
WORKDIR /src

COPY package.json package-lock.json LICENSE UPSTREAM.json ./
COPY vendor/ ./vendor/
COPY packages/ ./packages/
COPY scripts/ ./scripts/
COPY daas-web/ ./daas-web/

# 若基础镜像未默认配置公司内网 npm 源，取消下面这行注释
# RUN npm config set registry http://<公司内网npm源>

RUN cp package.json package.json.bak && cp package-lock.json package-lock.json.bak && \
    node -e "const fs=require('fs'),p=JSON.parse(fs.readFileSync('package.json','utf8')); p.dependencies.typebox='file:./vendor/typebox-1.3.27.tgz'; if(p.overrides) delete p.overrides.typebox; fs.writeFileSync('package.json',JSON.stringify(p,null,2));" && \
    npm install --ignore-scripts --no-package-lock && \
    mv package.json.bak package.json && mv package-lock.json.bak package-lock.json && \
    npm run build

# ====== 阶段 2：纯净运行镜像（不含 vendor/ 和 node_modules/） ======
FROM <你的 Node 22.22 基础镜像>
USER root

COPY --from=builder /src/daas-web/dist/ ${DEPLOYMENTS_DIR}/
COPY deploy/models.json ${DEPLOYMENTS_DIR}/.daas/models.json
COPY deploy/settings.json ${DEPLOYMENTS_DIR}/.daas/settings.json

WORKDIR ${DEPLOYMENTS_DIR}
RUN chmod -R a+rX ${DEPLOYMENTS_DIR}

EXPOSE 8080

ENV DAAS_HOST=0.0.0.0 \
    DAAS_PORT=8080 \
    NODE_ENV=production

USER ocpuser
CMD ["node", "server/main.ts"]
```

---

## 四、方案二：本地构建 `dist/` 上传仓库直接打镜像（联调/测试过渡）

> **适用场景**：仅用于开发/测试/POC 阶段快速跑通容器验证；**正式投产前强烈建议切回方案一**。

### 4.1 每次发版的完整操作步骤

1. 在本地开发机（Node `>= 22.19.0`）仓库根目录执行：
   ```powershell
   npm run build
   ```
   - 该命令会把 `packages/{agent,ai,telemetry}`、`openai`、`partial-json`、`typebox` 全部静态打进 `daas-web/dist/server/adapters/framework.bundle.mjs`，并自动执行离线冒烟测试。
   - **⚠️ 注意**：`build.mjs` 每次运行都会**清空并重建整个 `daas-web/dist/`**，并且自动排除 `models.json`、`settings.json`、`mock-daas.*`。
2. 手动将**不含明文密钥**的 `models.json`（含 `${ENV}` 占位符）与 `settings.json` 拷贝到 `daas-web/dist/.daas/`（或者放到仓库 `deploy/` 目录由 `Dockerfile` 单独 `COPY`）。
3. 将 `daas-web/dist/` 与 `Dockerfile` 推送到部署仓库（注意检查 `.gitignore` 与 `.dockerignore` 不要把 `dist/` 忽略掉）。
4. 流水线**跳过 `npm install` 和 `npm run build`**，直接执行 `docker build`。

### 4.2 单阶段 `Dockerfile`

```dockerfile
FROM <你的 Node 22.22 基础镜像>
USER root

# 如果已把无密钥 models.json / settings.json 放进 dist/.daas/，只需这一行 COPY
COPY daas-web/dist/ ${DEPLOYMENTS_DIR}/
# 如果无密钥配置单独放在 deploy/ 目录，保留下面两行（确保没被 .gitignore/.dockerignore 过滤）
# COPY deploy/models.json ${DEPLOYMENTS_DIR}/.daas/models.json
# COPY deploy/settings.json ${DEPLOYMENTS_DIR}/.daas/settings.json

WORKDIR ${DEPLOYMENTS_DIR}
RUN chmod -R a+rX ${DEPLOYMENTS_DIR}

EXPOSE 8080

ENV DAAS_HOST=0.0.0.0 \
    DAAS_PORT=8080 \
    NODE_ENV=production

USER ocpuser
CMD ["node", "server/main.ts"]
```

### 4.3 方案二必须牢记的注意事项与风险

1. **严禁明文密钥进仓**：每次手工拷贝 `models.json` 到 `dist/.daas/` 前，务必二次确认 `apiKey` 是 `${ENV_NAME}` 而不是测试真 `sk`。
2. **不要只删不留源码**：本地完整源码（含 `packages/`、`scripts/`、`test/`）必须另行在 Git 备份，切勿只保留 `dist/`。
3. **之前 `COPY daas-web/.daas/models.json` 没生效的排查原因**：
   - `daas-web/.gitignore` 默认忽略了 `.daas/models.json` 和 `.daas/settings.json`，未强推导致仓库里根本没有源文件；
   - `daas-web/.dockerignore` 默认仅放行 `!dist/**`，导致 `.daas/` 被过滤出 Docker 构建上下文；
   - 若 `COPY` 写在 `chmod -R a+rX` 之后，切换到 `ocpuser` 时可能没有读权限。
4. **合规风险提示**：正式投产审计通常禁止将开发机编译的 `framework.bundle.mjs` 直接作为发布产物上线（无法证明与源码一致、绕过 SCA 扫描），投产前应切回**方案一**。

---

## 五、容器部署高频踩坑速查

| 问题现象 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| 容器启动了，但健康检查/外部完全连不上 | 沿用了旧项目的 `ENV PORT=8080`，未配 `DAAS_HOST=0.0.0.0` 和 `DAAS_PORT=8080` | 改为 `ENV DAAS_HOST=0.0.0.0 DAAS_PORT=8080` |
| 本地 `npm run build` 报 `Missing integrity: typebox` | 本地 `npm install` 重写了 `package-lock.json` 导致丢失 `sha512` 哈希 | 用原版 `package-lock.json` 整份覆盖，不再跑 `npm install`，直接 `npm run build` |
| 流水线 `npm run build` 报找不到 `LICENSE` 或 `UPSTREAM.json` | 根目录这两个文件漏传进 Git 或多阶段 `Dockerfile` 漏 `COPY` | 补齐根目录 `LICENSE` 与 `UPSTREAM.json` |
| `ocpuser` 启动报读不到知识库/提示词/配置 | `root` 拷进文件权限过严，或 `COPY` 写在了 `chmod` 之后 | 所有 `COPY` 之后统一执行 `RUN chmod -R a+rX ${DEPLOYMENTS_DIR}` |
| 打开页面正常，发消息报 `403 请求来源校验失败` | 浏览器访问 Origin 与 `DAAS_PUBLIC_ORIGIN` 不一致 | 将 `DAAS_PUBLIC_ORIGIN` 设为浏览器地址栏精确 Origin（不含路径与末尾 `/`） |
| 复杂对话超过 60 秒被提前断流 | 中间 Nginx / Ingress / 网关 `proxy_read_timeout` 小于服务端超时 | 服务端默认单轮超时 10 分钟（600s），网关读超时需调至 `>= 660s` 且关闭缓冲（`proxy_buffering off; gzip off;`） |
| 启动只打印「DaaS 暂时无法完成此操作」无具体报错 | `main.ts` 吞掉了普通 `Error`（多为 `apis/*.json` 格式或 Schema 10 键校验失败） | 先在本地跑通 `npm run build` 或核对 [LIMITS-AND-GOTCHAS.md](LIMITS-AND-GOTCHAS.md) |
