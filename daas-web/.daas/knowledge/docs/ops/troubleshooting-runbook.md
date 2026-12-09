# DaaS 接口故障标准排查流程（Runbook）

当用户在平台上反馈“接口调不通 / 报错 / 变慢”时，请按以下四步顺序定位：

1. **第一步：确认错误码与调用日志**
   - 若已知 `traceId` 或 `apiId`，优先调用 `ops.log.recent` 查看最近的错误记录，获取确切的 `httpStatus`、`errorCode`、`durationMs` 和 `errorDetail`。
2. **第二步：核对接口定义与调用入参**
   - 调用 `ops.api.detail` 查看该 API 的发布状态（`PUBLISHED` 才可外部调用）、参数定义（`parameters`）、超时时间（`timeoutMs`）与限流阈值（`qpsLimit`）。
   - 对比日志中的 `requestParams` 与接口定义，快速排除漏传参数、参数名拼写错误（`DAAS-4001`）或超限流（`DAAS-4029`）。
3. **第三步：核查数据源健康与表索引**
   - 若为超时（`DAAS-5002`）或连接失败（`DAAS-5004`），调用 `ops.datasource.health` 检查关联数据源的连接池与响应延迟。
   - 若数据源健康但单接口超时，调用 `dev.datasource.schema` 检查 SQL `WHERE` 字段是否缺少索引。
4. **第四步：给出自助修复方案或生成转人工诊断单**
   - 参数/调用头问题：直接给出修正后的 `curl` 示例。
   - 底层需加索引、数据库故障或跨空间授权审批：为用户生成包含 `空间ID`、`接口ID`、`TraceId`、`错误码` 和 `已核实现场信息` 的诊断单，减少人工运维重复沟通。
