import { buildDaasRequestHeaders, invalidatePrincipalAuth } from './auth.ts';
import type { ApiManifestEntry } from '../knowledge.ts';
import { handleMockDaasApi } from '../mock-daas.ts';
import { AppError, validate, validateJson } from '../safety.ts';
import type { AuthCache } from '../storage/types.ts';
import type { Args, Config, Json, Principal } from '../types.ts';

function buildTargetPath(
  entry: ApiManifestEntry,
  pathParams: Args | undefined,
  queryParams: Args | undefined,
): { pathname: string; searchParams: URLSearchParams } {
  if (entry.params.path) validate(entry.params.path, pathParams ?? {}, 'pathParams');
  else if (pathParams && Object.keys(pathParams).length > 0) {
    throw new AppError('INVALID_ARGUMENTS', `接口 ${entry.id} 不接受 pathParams。`);
  }
  if (entry.params.query) validate(entry.params.query, queryParams ?? {}, 'query');
  else if (queryParams && Object.keys(queryParams).length > 0) {
    throw new AppError('INVALID_ARGUMENTS', `接口 ${entry.id} 不接受 query 参数。`);
  }

  const usedKeys = new Set<string>();
  const pathname = entry.path.replace(/\{([A-Za-z0-9_]+)\}/g, (_all, name: string) => {
    usedKeys.add(name);
    const rawVal = pathParams?.[name];
    if (rawVal === undefined || rawVal === null || String(rawVal).trim() === '') {
      throw new AppError('INVALID_ARGUMENTS', `缺少路径参数 ${name}。`);
    }
    const str = String(rawVal);
    if (str.includes('/') || str.includes('\\') || str.includes('..') || str.includes('\0')) {
      throw new AppError('INVALID_ARGUMENTS', `路径参数 ${name} 包含非法字符。`);
    }
    return encodeURIComponent(str);
  });

  if (pathParams) {
    for (const key of Object.keys(pathParams)) {
      if (!usedKeys.has(key)) throw new AppError('INVALID_ARGUMENTS', `未知路径参数 ${key}。`);
    }
  }

  const searchParams = new URLSearchParams();
  if (queryParams) {
    for (const [k, v] of Object.entries(queryParams)) {
      if (v === undefined || v === null) continue;
      searchParams.set(k, String(v));
    }
  }
  return { pathname, searchParams };
}

export interface InvokeApiInput {
  pathParams?: Args;
  query?: Args;
  body?: Args;
}

export async function invokeWhitelistedApi(
  config: Config,
  principal: Principal,
  space: string,
  authCache: AuthCache,
  entry: ApiManifestEntry,
  input: InvokeApiInput,
  signal: AbortSignal,
  addResult: (title: string, rows: Record<string, Json>[], complete: boolean, source: string) => { id: string },
  idempotencyKey?: string,
): Promise<unknown> {
  const { pathname, searchParams } = buildTargetPath(entry, input.pathParams, input.query);
  if (entry.method === 'POST') {
    if (entry.params.body) validate(entry.params.body, input.body ?? {}, 'body');
  } else if (input.body && Object.keys(input.body).length > 0) {
    throw new AppError('INVALID_ARGUMENTS', `GET 接口 ${entry.id} 不接受请求体 body。`);
  }

  const reqHeaders = buildDaasRequestHeaders(principal, entry.requiresSpaceHeader ? space : undefined);
  if (idempotencyKey) reqHeaders['Idempotency-Key'] = idempotencyKey;

  let status: number;
  let data: unknown;

  if (!config.platformBase && (config.demo || config.mockPlatform)) {
    const mockRes = handleMockDaasApi(entry.method, pathname, searchParams, input.body, reqHeaders);
    status = mockRes.status;
    data = mockRes.body;
  } else {
    if (!config.platformBase) {
      throw new AppError('PLATFORM_NOT_CONFIGURED', '尚未配置 DAAS_PLATFORM_BASE_URL，请联系管理员配置 DaaS 后端地址。', 503);
    }
    const qs = searchParams.toString();
    const endpoint = new URL(`${config.platformBase}${pathname}${qs ? `?${qs}` : ''}`);
    const combined = AbortSignal.any([signal, AbortSignal.timeout(entry.limits.timeoutMs)]);
    let res: Response;
    try {
      res = await fetch(endpoint, {
        method: entry.method,
        redirect: 'error',
        signal: combined,
        headers: {
          ...reqHeaders,
          ...(entry.method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(entry.method === 'POST' ? { body: JSON.stringify(input.body ?? {}) } : {}),
      });
    } catch {
      throw new AppError(
        'PLATFORM_UNAVAILABLE',
        entry.effect === 'write'
          ? 'DaaS 平台调用超时或网络中断；写入结果状态未知，请先核对平台记录，勿重复提交。'
          : 'DaaS 平台接口请求超时或不可达，请稍后重试。',
        502,
      );
    }
    status = res.status;
    if (status === 401) {
      await res.body?.cancel();
      await invalidatePrincipalAuth(principal, authCache);
      throw new AppError('UNAUTHENTICATED', '登录凭证已过期，请刷新 DaaS 页面后重试。', 401);
    }
    if (!res.headers.get('content-type')?.includes('application/json')) {
      await res.body?.cancel();
      throw new AppError('PLATFORM_FORMAT', `DaaS 接口返回非 JSON 响应（HTTP ${status}）。`, status === 403 ? 403 : 502);
    }
    const reader = res.body!.getReader();
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.length;
        if (bytes > entry.limits.maxBytes) {
          await reader.cancel();
          throw new AppError('RESULT_TOO_LARGE', `接口返回数据超过上限（${Math.round(entry.limits.maxBytes / 1024)}KB），请缩小查询范围。`, 413);
        }
        chunks.push(value);
      }
      data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('PLATFORM_FORMAT', 'DaaS 接口返回的 JSON 无法解析。', 502);
    } finally {
      reader.releaseLock();
    }
  }

  validateJson(data);
  const envelope = (data && typeof data === 'object' && !Array.isArray(data)) ? (data as Record<string, unknown>) : undefined;
  if (status === 401 || envelope?.code === 401) {
    await invalidatePrincipalAuth(principal, authCache);
    throw new AppError('UNAUTHENTICATED', '登录凭证已过期，请刷新 DaaS 页面后重试。', 401);
  }
  if (status === 403 || envelope?.code === 'DAAS-4003' || envelope?.code === 403) {
    throw new AppError('FORBIDDEN', String(envelope?.msg ?? '当前账号无权在所选空间执行该接口操作。'), 403);
  }
  if (status >= 400) {
    throw new AppError('PLATFORM_ERROR', String(envelope?.msg ?? `DaaS 接口返回错误（HTTP ${status}）。`), status >= 500 ? 502 : 400);
  }

  const candidateRows = Array.isArray(envelope?.rows)
    ? envelope.rows
    : (envelope?.data && typeof envelope.data === 'object' && Array.isArray((envelope.data as Record<string, unknown>).rows))
      ? (envelope.data as Record<string, unknown>).rows as unknown[]
      : undefined;

  if (candidateRows && candidateRows.length > 0 && candidateRows.every(r => r && typeof r === 'object' && !Array.isArray(r))) {
    const cappedRows = candidateRows.slice(0, 2000) as Record<string, Json>[];
    const complete = candidateRows.length <= 2000 && envelope?.complete !== false;
    const source = typeof envelope?.source === 'string' ? envelope.source : `${entry.title} (${entry.id})`;
    const saved = addResult(entry.title, cappedRows, complete, source);
    const maxPreview = entry.limits.maxRowsForModel;
    return {
      ...envelope,
      resultId: saved.id,
      totalRows: candidateRows.length,
      truncatedForModel: candidateRows.length > maxPreview,
      rows: cappedRows.slice(0, maxPreview),
    };
  }

  return data;
}
