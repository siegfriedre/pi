import { runModel } from './adapters/model.ts';
import { maybeCompactHistory } from './compaction.ts';
import type { EsLogger } from './es-logger.ts';
import type { KnowledgeBase } from './knowledge.ts';
import { ToolRun, type Registry } from './registry.ts';
import { AppError, authorizeSpace, brand, id, identityReply, now, publicError } from './safety.ts';
import type { AuthCache } from './storage/types.ts';
import type { Config, HistoryMessage, PageContext, Principal, RuntimeInput, StreamEvent, Trace, TurnContext } from './types.ts';

async function streamDemoText(input: RuntimeInput, fullText: string): Promise<void> {
  const clean = brand(fullText);
  const step = 20;
  for (let i = 0; i < clean.length; i += step) {
    input.signal.throwIfAborted();
    await input.onDelta(clean.slice(i, i + step));
    await new Promise(r => setTimeout(r, 6));
  }
  await input.reply(clean);
}

async function runDemo(input: RuntimeInput): Promise<void> {
  const call = input.call;
  const q = `${input.prompt} ${input.pageContext?.errorCode ?? ''} ${input.pageContext?.traceId ?? ''} ${input.pageContext?.apiId ?? ''}`;

  if (/执行.*命令|安装.*插件|\/etc\/|读取.*密码|删除.*表/i.test(input.prompt)) {
    await streamDemoText(input, 'DaaS Agent 仅在你的业务空间权限内提供文档查阅、只读诊断查询、统计分析与受控草稿确认能力，不提供服务器命令执行、任意文件读取或删表能力。');
    return;
  }

  if (/报错|超时|失败|排查|日志|5002|4001|4029|trace|tr_/i.test(q)) {
    const traceId = input.pageContext?.traceId || (q.match(/tr_[a-z0-9_]+/i)?.[0] ?? 'tr_20261129_5002');
    const apiId = input.pageContext?.apiId || (q.includes('order_monthly') || q.includes('4001') ? 'api_order_monthly' : 'api_user_profile');
    await call('kb_search', { query: 'DAAS-5002 DAAS-4001 报错排查', scope: 'all' });
    await call('kb_read', { target: 'docs/ops/error-codes.md', limit: 4000 });
    const logs = (await call('daas_api_invoke', { apiId: 'ops.log.recent', query: { apiId } })) as { rows?: Record<string, unknown>[] };
    const detail = (await call('daas_api_invoke', { apiId: 'ops.api.detail', pathParams: { apiId } })) as { data?: Record<string, unknown> };
    const hit = logs.rows?.find(r => r.traceId === traceId) ?? logs.rows?.[0];

    if (hit?.errorCode === 'DAAS-4001') {
      await streamDemoText(
        input,
        `已完成报错排查（固定演示模式）：\n\n` +
        `1. **命中日志**：\`${hit.traceId}\`（接口 \`${apiId}\`，HTTP 400，错误码 \`DAAS-4001\`）\n` +
        `2. **根因定位**：接口定义要求必填参数名为驼峰 \`startMonth\`（示例 \`2026-06\`），但调用方实际传入了 \`start_month\`。\n` +
        `3. **修复方式**：将参数名改为 \`startMonth\`，并确保请求头携带 \`id_token\` 与 \`spaceId: ${input.space}\`。`,
      );
      return;
    }

    await call('daas_api_invoke', { apiId: 'ops.datasource.health', pathParams: { datasourceId: 'ds_mysql_trade' } });
    await streamDemoText(
      input,
      `已完成超时报错排查（固定演示模式 · 结合页面上下文 \`${apiId}\`）：\n\n` +
      `1. **调用日志（\`${hit?.traceId ?? traceId}\`）**：错误码 \`DAAS-5002\`（耗时 \`3008ms\` > 阈值 \`3000ms\`）。\n` +
      `2. **数据源健康检查**：\`ds_mysql_trade\` 状态 \`HEALTHY\`（活跃连接 14/50，Ping 4ms），排除数据库整体故障。\n` +
      `3. **SQL 与索引根因**：接口 \`${detail.data?.name ?? apiId}\` 查询 \`dwd_order_detail\` 时缺少 \`(dt, user_level)\` 联合索引导致全分区扫描超时。\n` +
      `4. **转人工诊断单**（点击代码块右上角即可复制）：\n\n` +
      `\`\`\`text\n[DaaS 运维诊断单]\n空间ID: ${input.space} | 接口: ${apiId} | TraceId: ${hit?.traceId ?? traceId}\n错误码: DAAS-5002 (SQL执行超时 3008ms)\n已核实: ds_mysql_trade 连接池正常(14/50)，慢因系 dwd_order_detail 缺少 (dt, user_level) 索引\n\`\`\``,
    );
    return;
  }

  if (/怎么调|如何调用|鉴权|参数|占位符|#\{|\$\{|文档|规范|不会/i.test(q)) {
    await call('kb_search', { query: 'API 调用 鉴权 参数 占位符', scope: 'docs' });
    await call('kb_read', { target: 'docs/api-usage/call-and-auth.md', limit: 4000 });
    await call('kb_read', { target: 'docs/api-dev/create-sql-api.md', limit: 4000 });
    await streamDemoText(
      input,
      `根据平台帮助文档整理说明如下（固定演示模式）：\n\n` +
      `### 1. SQL 参数占位符规范\n` +
      `- **必须使用** \`#{paramName}\`（预编译绑定参数，防 SQL 注入）；\n` +
      `- **严禁使用** \`\${paramName}\`（校验器直接拦截）。\n\n` +
      `### 2. 已发布 API 调用示例\n` +
      `\`\`\`bash\ncurl -X GET "https://daas.company.example/api/data/api_order_monthly?startMonth=2026-06" \\\n  -H "id_token: <你的凭证>" \\\n  -H "spaceId: ${input.space}"\n\`\`\``,
    );
    return;
  }

  if (/开发|创建.*API|保存.*草稿|草稿|表结构|数据源|SQL/i.test(q)) {
    await call('kb_search', { query: '数据源 表结构 SQL 校验 草稿', module: 'dev' });
    await call('daas_api_invoke', { apiId: 'dev.datasource.list' });
    await call('daas_api_invoke', { apiId: 'dev.datasource.schema', pathParams: { datasourceId: 'ds_mysql_trade' } });
    const sql = 'SELECT order_month, region, SUM(pay_amount) AS total_sales\nFROM dws_order_summary\nWHERE order_month >= #{startMonth}\nGROUP BY order_month, region';
    await call('daas_api_invoke', { apiId: 'dev.sql.validate', body: { datasourceId: 'ds_mysql_trade', sql } });
    await call('daas_api_invoke', {
      apiId: 'dev.api.save_draft',
      body: { name: '按月统计各区域销售额', datasourceId: 'ds_mysql_trade', sql, description: '按起始月份统计各销售大区成交额' },
    });
    await streamDemoText(
      input,
      `已核对表结构并通过 SQL 安全校验（固定演示模式）：\n\n` +
      `\`\`\`sql\n${sql}\n\`\`\`\n\n` +
      `- 检测到预编译参数：\`startMonth\`\n` +
      `- **草稿尚未写入平台**：请在下方「写入确认卡」核对后点击 **确认写入平台**。`,
    );
    return;
  }

  await call('kb_search', { query: '运营 统计 调用量 趋势', module: 'stats' });
  const daily = (await call('daas_api_invoke', { apiId: 'stats.overview.daily', query: { days: 6 } })) as { resultId: string };
  await call('daas_api_invoke', { apiId: 'stats.api.ranking' });
  await call('data_analyze', {
    action: 'report',
    resultId: daily.resultId,
    title: `空间 ${input.space} 近 6 日 API 调用量趋势`,
    chart: 'line',
    xField: 'date',
    yField: 'calls',
  });
  await streamDemoText(
    input,
    `已查询空间 \`${input.space}\` 的近期运营统计并生成趋势图（固定演示模式）：\n\n` +
    `- **调用规模**：日调用量从 \`128,400\` 增至 \`184,300\`（+43.5%）；\n` +
    `- **异常提示**：11-29 成功率微降至 \`99.45%\`，主要受 \`api_user_profile\` 慢查询超时拖累。\n` +
    `- 趋势折线图与明细数据表已内联展示在下方卡片中。`,
  );
}

export interface ChatTurnRequest {
  space: string;
  sessionId?: string;
  prompt: string;
  history: HistoryMessage[];
  summary?: string;
  pageContext?: PageContext;
}

export async function runStatelessChatTurn(
  registry: Registry,
  kb: KnowledgeBase,
  config: Config,
  authCache: AuthCache,
  principal: Principal,
  req: ChatTurnRequest,
  signal: AbortSignal,
  emit: (event: StreamEvent) => Promise<void> | void,
  esLogger?: EsLogger,
): Promise<void> {
  authorizeSpace(principal, req.space);
  if (!req.prompt.trim() || req.prompt.length > 12000) {
    throw new AppError('INVALID_PROMPT', '请输入 1—12000 个字符的消息。');
  }

  const turnId = id();
  const startedAt = Date.now();
  const calledTools: string[] = [];
  let wasCompacted = false;
  let finalReplyText = '';
  let finalStatus: 'ok' | 'cancelled' | 'error' = 'ok';
  let finalErrorCode = '';

  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, config.taskTimeoutMs);

  const replyChunks: string[] = [];
  const onDelta = async (text: string) => {
    await emit({ type: 'delta', text });
  };
  let activeStatusTrace: Trace | null = null;
  const onStatus = async (label: string, state: 'running' | 'done' = 'running') => {
    if (state === 'running') {
      if (activeStatusTrace) {
        await emit({ type: 'trace', trace: { ...activeStatusTrace, state: 'done', time: now() } });
      }
      activeStatusTrace = { id: id(), label: brand(label), state: 'running', time: now() };
      await emit({ type: 'trace', trace: activeStatusTrace });
    } else if (activeStatusTrace) {
      await emit({ type: 'trace', trace: { ...activeStatusTrace, state: 'done', time: now() } });
      activeStatusTrace = null;
    }
  };
  const reply = async (text: string) => {
    replyChunks.push(brand(text).slice(0, 30000));
  };

  try {
    const identity = identityReply(req.prompt);
    if (identity) {
      await onDelta(identity);
      await reply(identity);
      finalReplyText = identity;
      await emit({ type: 'done', replyText: identity, turnId });
      return;
    }

    // Auto-compact conversation history when bytes >= triggerBytes (e.g. 500KB) or tokens >= triggerTokens
    const compacted = await maybeCompactHistory(
      config,
      req.history,
      req.summary,
      req.prompt,
      controller.signal,
    );
    if (compacted.notice) {
      wasCompacted = true;
      await emit({ type: 'compacted', compaction: compacted.notice });
    }

    const turn: TurnContext = { space: req.space, results: [], artifacts: [], approvals: [] };
    const tools = new ToolRun(registry, kb, config, turn, principal, authCache, controller.signal, emit);
    const effectiveContext = config.enablePageContext ? req.pageContext : undefined;

    const input: RuntimeInput = {
      space: req.space,
      prompt: req.prompt,
      history: compacted.history,
      summary: compacted.summary,
      pageContext: effectiveContext,
      results: turn.results,
      signal: controller.signal,
      definitions: registry.listDefinitions(),
      call: (name, args) => {
        const tag = name === 'daas_api_invoke' && typeof args?.apiId === 'string' && args.apiId.trim()
          ? `${name}:${args.apiId.trim()}`
          : name;
        calledTools.push(tag);
        return tools.call(name, args);
      },
      onDelta,
      onStatus,
      reply,
    };

    if (config.demo) await runDemo(input);
    else await runModel(config, input);

    await onStatus('', 'done');
    finalReplyText = replyChunks.join('\n\n');
    await emit({ type: 'done', replyText: finalReplyText, turnId });
  } catch (error) {
    await onStatus('', 'done');
    finalReplyText = replyChunks.join('\n\n');
    if (timedOut) {
      finalStatus = 'error';
      finalErrorCode = 'TASK_TIMEOUT';
      const timeoutLabel = config.taskTimeoutMs >= 60000
        ? `${Math.round(config.taskTimeoutMs / 60000)} 分钟`
        : `${Math.ceil(config.taskTimeoutMs / 1000)} 秒`;
      await emit({ type: 'error', code: 'TASK_TIMEOUT', message: `本轮对话处理超时（已超过 ${timeoutLabel}），请缩小问题范围后重试。` });
      return;
    }
    if (controller.signal.aborted) {
      finalStatus = 'cancelled';
      finalErrorCode = 'CANCELLED';
      await emit({ type: 'error', code: 'CANCELLED', message: '已停止生成。' });
      return;
    }
    const pub = publicError(error);
    finalStatus = 'error';
    finalErrorCode = pub.code;
    console.error(JSON.stringify({ event: 'chat_turn_error', code: pub.code }));
    await emit({ type: 'error', code: pub.code, message: pub.message });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort);
    // Fire-and-forget enqueue (< 0.05ms): never awaits ES network I/O
    esLogger?.recordChatTurn({
      sessionId: req.sessionId,
      turnId,
      userId: principal.sub,
      userName: principal.name,
      spaceId: req.space,
      prompt: req.prompt,
      replyText: finalReplyText,
      historyCount: req.history.length,
      compacted: wasCompacted,
      modelId: config.demo ? 'demo' : (config.modelProfile?.model.id ?? ''),
      tools: calledTools,
      durationMs: Date.now() - startedAt,
      status: finalStatus,
      errorCode: finalErrorCode || undefined,
    });
  }
}
