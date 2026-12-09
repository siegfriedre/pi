# 数据源接入与连通性排查指南

## 1. 数据源准入要求
- **最小只读账号**：接入 DaaS 平台的 MySQL / Doris 数据库账号必须仅授予目标库表的 `SELECT` 只读权限，严禁使用 `root` 或具备 DDL/写权限的高危账号。
- **主从分离**：生产交易库必须接入**只读从库（Replica）**节点，避免复杂查询影响在线交易主库。
- **网络白名单**：接入前请确保目标数据库防火墙或安全组已放行 DaaS 执行集群网段。

## 2. 连通性与慢查询判断
- 当接口报 `DAAS-5002`（超时）或 `DAAS-5004`（连接错误）时，可通过数据源健康状态查看：
  - `status: HEALTHY` 且 `activeConnections` 远低于 `maxConnections`、`avgPingMs < 20ms`：说明数据库本身健康，问题出在单条 API 的慢 SQL（未走索引或扫描行数过多）。
  - `activeConnections` 接近 `maxConnections` 或 `status: DEGRADED`：说明连接池拥塞或数据库负载过高，需联系 DBA/运维扩容或限流慢接口。
