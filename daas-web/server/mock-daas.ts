import { AppError } from './safety.ts';
import type { Args } from './types.ts';

/**
 * Simulated DaaS Java backend responses for local browser testing (`/mock-daas`) and `--demo` mode.
 * Validates `id_token` + `spaceId` headers just like the real DaaS backend!
 */
export function handleMockDaasApi(
  method: string,
  pathname: string,
  searchParams: URLSearchParams,
  body: Args | undefined,
  headers: Record<string, string | undefined>,
): { status: number; body: unknown } {
  const idToken = headers.id_token ?? '';
  const spaceId = headers.spaceid ?? headers.spaceId ?? '';

  if (!idToken || !['mock.jwt.zhangsan', 'mock.jwt.lisi'].includes(idToken)) {
    return { status: 401, body: { code: 401, msg: 'id_token 已过期或无效，请重新登录 DaaS 平台' } };
  }
  if (!spaceId) {
    return { status: 400, body: { code: 'DAAS-4001', msg: '请求头缺少 spaceId' } };
  }
  if (idToken === 'mock.jwt.lisi' && spaceId !== '101') {
    return { status: 403, body: { code: 'DAAS-4003', msg: `当前用户李四无权访问业务空间 ${spaceId}` } };
  }
  if (!['101', '102'].includes(spaceId)) {
    return { status: 403, body: { code: 'DAAS-4003', msg: `业务空间 ${spaceId} 不存在或未授权` } };
  }

  // 1. Auth verify endpoint (`/api/v1/auth/me`)
  if (method === 'GET' && pathname === '/api/v1/auth/me') {
    return {
      status: 200,
      body: {
        code: 200,
        data: idToken === 'mock.jwt.zhangsan'
          ? {
              userId: 'u_zhangsan',
              tenantId: 'daas-corp',
              username: '张三（数据开发）',
              spaces: [
                { id: '101', name: '订单业务空间 (101)' },
                { id: '102', name: '用户增长空间 (102)' },
              ],
            }
          : {
              userId: 'u_lisi',
              tenantId: 'daas-corp',
              username: '李四（仅订单空间只读）',
              spaces: [{ id: '101', name: '订单业务空间 (101)' }],
            },
      },
    };
  }

  // 2. Ops: API detail (`GET /api/v1/ops/apis/:apiId`)
  const apiDetailMatch = pathname.match(/^\/api\/v1\/ops\/apis\/([^/]+)$/);
  if (method === 'GET' && apiDetailMatch) {
    const apiId = decodeURIComponent(apiDetailMatch[1]);
    const catalog: Record<string, unknown> = {
      api_order_monthly: {
        apiId: 'api_order_monthly',
        name: '月度订单销售额汇总',
        spaceId: '101',
        status: 'PUBLISHED',
        datasourceId: 'ds_mysql_trade',
        qpsLimit: 50,
        timeoutMs: 3000,
        authType: 'HEADER_ID_TOKEN_OR_APPKEY',
        sqlTemplate: 'SELECT order_month, region, SUM(pay_amount) AS total_sales FROM dws_order_summary WHERE order_month >= #{startMonth} GROUP BY order_month, region',
        parameters: [
          { name: 'startMonth', type: 'STRING', required: true, example: '2026-06', description: '起始月份 YYYY-MM' },
        ],
      },
      api_user_profile: {
        apiId: 'api_user_profile',
        name: '高价值用户订单明细查询',
        spaceId: '101',
        status: 'PUBLISHED',
        datasourceId: 'ds_mysql_trade',
        qpsLimit: 20,
        timeoutMs: 3000,
        authType: 'HEADER_ID_TOKEN_OR_APPKEY',
        sqlTemplate: 'SELECT user_id, last_order_time, total_paid FROM dwd_order_detail WHERE dt = #{bizDate} AND user_level = #{level}',
        parameters: [
          { name: 'bizDate', type: 'STRING', required: true, example: '2026-11-29', description: '业务日期 YYYY-MM-DD' },
          { name: 'level', type: 'INTEGER', required: true, example: 3, description: '会员等级（整数 1-5）' },
        ],
      },
    };
    const found = catalog[apiId];
    if (!found) return { status: 404, body: { code: 404, msg: `未找到 API：${apiId}` } };
    return { status: 200, body: { code: 200, data: found } };
  }

  // 3. Ops: Invocation logs (`GET /api/v1/ops/logs`)
  if (method === 'GET' && pathname === '/api/v1/ops/logs') {
    const traceId = searchParams.get('traceId') ?? '';
    const apiId = searchParams.get('apiId') ?? '';
    const allLogs = [
      {
        traceId: 'tr_20261129_5002',
        apiId: 'api_user_profile',
        spaceId: '101',
        time: '2026-11-29T16:18:04+08:00',
        httpStatus: 504,
        errorCode: 'DAAS-5002',
        durationMs: 3008,
        errorDetail: 'SQL execution exceeded 3000ms timeout on ds_mysql_trade: full partition scan on dwd_order_detail (missing index on bizDate + user_level).',
        requestParams: { bizDate: '2026-11-29', level: 3 },
      },
      {
        traceId: 'tr_20261129_4001',
        apiId: 'api_order_monthly',
        spaceId: '101',
        time: '2026-11-29T16:10:22+08:00',
        httpStatus: 400,
        errorCode: 'DAAS-4001',
        durationMs: 6,
        errorDetail: 'Required parameter [startMonth] is missing; caller sent [start_month] instead.',
        requestParams: { start_month: '2026-06' },
      },
      {
        traceId: 'tr_20261129_4029',
        apiId: 'api_order_monthly',
        spaceId: '101',
        time: '2026-11-29T15:50:11+08:00',
        httpStatus: 429,
        errorCode: 'DAAS-4029',
        durationMs: 2,
        errorDetail: 'QPS limit exceeded: current 64 req/s > configured 50 req/s.',
        requestParams: { startMonth: '2026-06' },
      },
    ];
    const filtered = allLogs.filter(l => (!traceId || l.traceId === traceId) && (!apiId || l.apiId === apiId));
    return { status: 200, body: { code: 200, rows: filtered, total: filtered.length } };
  }

  // 4. Ops: Datasource health (`GET /api/v1/ops/datasources/:datasourceId/health`)
  const dsHealthMatch = pathname.match(/^\/api\/v1\/ops\/datasources\/([^/]+)\/health$/);
  if (method === 'GET' && dsHealthMatch) {
    const datasourceId = decodeURIComponent(dsHealthMatch[1]);
    return {
      status: 200,
      body: {
        code: 200,
        data: {
          datasourceId,
          status: 'HEALTHY',
          type: 'MySQL 8.0',
          activeConnections: 14,
          maxConnections: 50,
          avgPingMs: 4,
          note: '连接池正常，慢查询主要由未命中联合索引的大表扫描引起。',
        },
      },
    };
  }

  // 5. Dev: Datasource list (`GET /api/v1/dev/datasources`)
  if (method === 'GET' && pathname === '/api/v1/dev/datasources') {
    return {
      status: 200,
      body: {
        code: 200,
        rows: spaceId === '101'
          ? [
              { datasourceId: 'ds_mysql_trade', name: '交易订单主库从节点 (只读)', type: 'MySQL', status: 'ONLINE' },
              { datasourceId: 'ds_doris_bi', name: 'Doris 经营分析仓', type: 'Doris', status: 'ONLINE' },
            ]
          : [{ datasourceId: 'ds_mysql_growth', name: '用户增长归因库', type: 'MySQL', status: 'ONLINE' }],
      },
    };
  }

  // 6. Dev: Datasource schema (`GET /api/v1/dev/datasources/:datasourceId/tables`)
  const dsSchemaMatch = pathname.match(/^\/api\/v1\/dev\/datasources\/([^/]+)\/tables$/);
  if (method === 'GET' && dsSchemaMatch) {
    const datasourceId = decodeURIComponent(dsSchemaMatch[1]);
    return {
      status: 200,
      body: {
        code: 200,
        datasourceId,
        tables: [
          {
            tableName: 'dws_order_summary',
            comment: '订单月度区域汇总表（主键：order_month, region）',
            columns: [
              { name: 'order_month', type: 'VARCHAR(7)', comment: '订单月份 YYYY-MM', indexed: true },
              { name: 'region', type: 'VARCHAR(32)', comment: '销售大区（华东/华南/华北）', indexed: true },
              { name: 'order_cnt', type: 'BIGINT', comment: '成交订单数', indexed: false },
              { name: 'pay_amount', type: 'DECIMAL(18,2)', comment: '实付销售额（万元）', indexed: false },
            ],
          },
          {
            tableName: 'dwd_order_detail',
            comment: '订单明细事实表（分区键：dt；联合索引：idx_dt_user(dt, user_id)）',
            columns: [
              { name: 'dt', type: 'VARCHAR(10)', comment: '日期分区 YYYY-MM-DD', indexed: true },
              { name: 'user_id', type: 'BIGINT', comment: '用户 ID', indexed: true },
              { name: 'user_level', type: 'INT', comment: '会员等级（无独立索引）', indexed: false },
              { name: 'total_paid', type: 'DECIMAL(18,2)', comment: '订单金额', indexed: false },
            ],
          },
        ],
      },
    };
  }

  // 7. Dev: SQL validate (`POST /api/v1/dev/sql/validate`)
  if (method === 'POST' && pathname === '/api/v1/dev/sql/validate') {
    const sql = String(body?.sql ?? '');
    const issues: string[] = [];
    const warnings: string[] = [];
    if (!/^\s*select\b/i.test(sql)) issues.push('数据查询 API 仅允许 SELECT 只读语句。');
    if (/\$\{[^}]+\}/.test(sql)) issues.push('禁止使用 ${param} 字符串拼接占位符（存在 SQL 注入风险），请改用 #{param} 预编译占位符。');
    if (/select\s+\*/i.test(sql)) warnings.push('建议显式列出返回字段，避免使用 SELECT *。');
    const parameters = [...new Set([...sql.matchAll(/#\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map(m => m[1]))];
    return {
      status: 200,
      body: { code: 200, validated: issues.length === 0, detectedParameters: parameters, issues, warnings },
    };
  }

  // 8. Dev: Save API draft (`POST /api/v1/dev/apis/draft`) - write operation!
  if (method === 'POST' && pathname === '/api/v1/dev/apis/draft') {
    if (idToken === 'mock.jwt.lisi') {
      return { status: 403, body: { code: 'DAAS-4003', msg: '当前账号仅有只读权限，无法保存 API 草稿。' } };
    }
    return {
      status: 200,
      body: {
        code: 200,
        data: {
          draftId: `draft_${Date.now().toString(36)}`,
          name: body?.name,
          datasourceId: body?.datasourceId,
          spaceId,
          status: 'DRAFT_SAVED',
          note: '草稿已保存至平台开发区，请在 DaaS「API 开发」页面点击测试与发布。',
        },
      },
    };
  }

  // 9. Stats: Daily overview (`GET /api/v1/stats/daily`)
  if (method === 'GET' && pathname === '/api/v1/stats/daily') {
    const days = [
      { date: '2026-11-24', region: '华东', calls: 128400, successRate: 99.92, p95Ms: 118, salesAmount: 142 },
      { date: '2026-11-25', region: '华东', calls: 135200, successRate: 99.89, p95Ms: 124, salesAmount: 156 },
      { date: '2026-11-26', region: '华东', calls: 149800, successRate: 99.94, p95Ms: 115, salesAmount: 168 },
      { date: '2026-11-27', region: '华东', calls: 162100, successRate: 99.76, p95Ms: 165, salesAmount: 175 },
      { date: '2026-11-28', region: '华东', calls: 171500, successRate: 99.81, p95Ms: 148, salesAmount: 189 },
      { date: '2026-11-29', region: '华东', calls: 184300, successRate: 99.45, p95Ms: 212, salesAmount: 204 },
    ];
    return { status: 200, body: { code: 200, spaceId, rows: days, complete: true, source: `空间 ${spaceId} 近 6 日 API 运营统计` } };
  }

  // 10. Stats: Top APIs (`GET /api/v1/stats/top-apis`)
  if (method === 'GET' && pathname === '/api/v1/stats/top-apis') {
    return {
      status: 200,
      body: {
        code: 200,
        spaceId,
        rows: [
          { apiId: 'api_order_monthly', name: '月度订单销售额汇总', calls: 524000, errorCount: 312, slowCount: 4, p95Ms: 96 },
          { apiId: 'api_user_profile', name: '高价值用户订单明细查询', calls: 198000, errorCount: 1420, slowCount: 890, p95Ms: 1840 },
          { apiId: 'api_inventory_realtime', name: '实时库存查询', calls: 142300, errorCount: 18, slowCount: 0, p95Ms: 42 },
        ],
        complete: true,
        source: `空间 ${spaceId} 热门与慢查询 API 排行`,
      },
    };
  }

  throw new AppError('NOT_FOUND', `模拟 DaaS 平台未定义该接口路径：${method} ${pathname}`, 404);
}
