import { loadFramework, type Framework } from './adapters/model.ts';
import { brand } from './safety.ts';
import type { CompactionConfig, CompactionNotice, Config, HistoryMessage } from './types.ts';

/**
 * Fast token estimator for mixed Chinese/English + JSON/SQL content:
 * CJK characters ~1.5 tokens/char (conservatively ~0.7 tokens/UTF-8 byte or ~1.2 tokens/CJK char),
 * ASCII/code ~0.28 tokens/char. Conservative estimate ensures we compact safely before provider limits.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 1.15 + other * 0.3);
}

export function measureHistory(history: HistoryMessage[], summary: string | undefined, prompt: string): {
  bytes: number;
  tokens: number;
} {
  let bytes = Buffer.byteLength(summary ?? '', 'utf8') + Buffer.byteLength(prompt, 'utf8');
  let tokens = estimateTokens(summary ?? '') + estimateTokens(prompt);
  for (const msg of history) {
    bytes += Buffer.byteLength(msg.text, 'utf8');
    tokens += estimateTokens(msg.text) + 6;
  }
  return { bytes, tokens };
}

export function shouldCompact(
  history: HistoryMessage[],
  summary: string | undefined,
  prompt: string,
  cfg: CompactionConfig,
): { needed: boolean; bytes: number; tokens: number } {
  const { bytes, tokens } = measureHistory(history, summary, prompt);
  if (!cfg.enabled || history.length <= cfg.keepRecentMessages) {
    return { needed: false, bytes, tokens };
  }
  return {
    needed: bytes >= cfg.triggerBytes || tokens >= cfg.triggerTokens,
    bytes,
    tokens,
  };
}

function fallbackDeterministicSummary(existingSummary: string | undefined, dropped: HistoryMessage[]): string {
  const parts: string[] = [];
  if (existingSummary?.trim()) parts.push(existingSummary.trim().slice(0, 2000));
  for (const m of dropped) {
    const role = m.role === 'user' ? '用户' : '助手';
    const compact = m.text.replace(/\s+/g, ' ').trim().slice(0, 220);
    parts.push(`- ${role}：${compact}`);
  }
  return `【早期对话压缩摘要】\n${parts.join('\n').slice(0, 6000)}`;
}

async function summarizeWithModel(
  config: Config,
  existingSummary: string | undefined,
  dropped: HistoryMessage[],
  signal: AbortSignal,
  injected?: Framework,
): Promise<string> {
  if (config.demo || !config.modelProfile) {
    return fallbackDeterministicSummary(existingSummary, dropped);
  }
  const profile = config.modelProfile;
  if (profile.apiKey.includes('在这里填入') || profile.apiKey.startsWith('replace-with')) {
    return fallbackDeterministicSummary(existingSummary, dropped);
  }
  try {
    const sdk = injected ?? (await loadFramework());
    const transcript = dropped
      .map(m => `${m.role === 'user' ? '用户' : '助手'}: ${m.text.slice(0, 4000)}`)
      .join('\n\n');
    const summaryPrompt =
      '请将以下 DaaS 平台早期对话压缩为精简、准确的中文结构化摘要（不超过 800 字）。' +
      '必须保留：涉及的业务空间 ID、API ID、TraceId、错误码、数据源/表名、已核实的根因、SQL 关键条件与未完成事项；去掉寒暄和重复文本。\n\n' +
      (existingSummary ? `【此前已有摘要】\n${existingSummary}\n\n` : '') +
      `【需要合并压缩的早期对话】\n${transcript}`;

    const stream = await sdk.streamSimple(
      structuredClone(profile.model),
      {
        systemPrompt: '你是 DaaS Agent 上下文压缩器，只输出简洁客观的中文事实摘要，不编造任何数据。',
        messages: [{ role: 'user', content: [{ type: 'text', text: summaryPrompt }], timestamp: Date.now() }],
      },
      {
        apiKey: profile.apiKey,
        maxTokens: Math.min(2048, profile.model.maxTokens),
        maxRetries: 0,
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        timeoutMs: 30000,
        headers: { ...profile.headers },
      },
    );

    let out = '';
    for await (const ev of stream as AsyncIterable<any>) {
      if (ev?.type === 'text_delta' && typeof ev.delta === 'string') out += ev.delta;
      else if (ev?.type === 'done' && !out && Array.isArray(ev.message?.content)) {
        out = ev.message.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      }
    }
    const cleaned = brand(out.trim());
    return cleaned ? cleaned.slice(0, 6000) : fallbackDeterministicSummary(existingSummary, dropped);
  } catch {
    return fallbackDeterministicSummary(existingSummary, dropped);
  }
}

/**
 * Checks whether the incoming stateless conversation history exceeds the configured byte or token threshold.
 * If exceeded, compacts older messages into a structured summary while preserving the most recent turns verbatim.
 */
export async function maybeCompactHistory(
  config: Config,
  history: HistoryMessage[],
  summary: string | undefined,
  prompt: string,
  signal: AbortSignal,
  injected?: Framework,
): Promise<{ history: HistoryMessage[]; summary?: string; notice?: CompactionNotice }> {
  const check = shouldCompact(history, summary, prompt, config.compaction);
  if (!check.needed) {
    return { history, summary };
  }
  const keepCount = Math.max(2, config.compaction.keepRecentMessages);
  const splitAt = Math.max(1, history.length - keepCount);
  const dropped = history.slice(0, splitAt);
  const kept = history.slice(splitAt);

  const nextSummary = await summarizeWithModel(config, summary, dropped, signal, injected);
  const after = measureHistory(kept, nextSummary, prompt);
  return {
    history: kept,
    summary: nextSummary,
    notice: {
      summary: nextSummary,
      droppedCount: dropped.length,
      keptCount: kept.length,
      beforeBytes: check.bytes,
      afterBytes: after.bytes,
      beforeTokens: check.tokens,
      afterTokens: after.tokens,
    },
  };
}

/**
 * Intra-turn Pi `transformContext` guard: if multiple tool calls in a single turn accumulate large
 * toolResult payloads exceeding `triggerBytes` / `triggerTokens`, trims older toolResult bodies
 * while preserving the latest 2 tool results verbatim so the turn never overflows the context window.
 */
export function compactIntraTurnMessages(messages: any[], cfg: CompactionConfig): any[] {
  if (!cfg.enabled || messages.length <= 4) return messages;
  const serializedBytes = Buffer.byteLength(JSON.stringify(messages), 'utf8');
  if (serializedBytes < cfg.triggerBytes) return messages;

  const toolResultIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'toolResult') toolResultIndices.push(i);
  }
  const trimTarget = new Set(toolResultIndices.slice(0, Math.max(0, toolResultIndices.length - 2)));
  if (!trimTarget.size) return messages;

  return messages.map((msg, idx) => {
    if (!trimTarget.has(idx) || !Array.isArray(msg.content)) return msg;
    const rawText = msg.content.filter((c: any) => c.type === 'text').map((c: any) => String(c.text ?? '')).join('\n');
    if (Buffer.byteLength(rawText, 'utf8') <= 1200) return msg;
    return {
      ...msg,
      content: [
        {
          type: 'text',
          text: `${rawText.slice(0, 600)}\n...[已自动压缩早期工具返回，原长度 ${rawText.length} 字符；如需原文可重新调用工具查阅]`,
        },
      ],
    };
  });
}
