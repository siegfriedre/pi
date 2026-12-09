import { lstat, readdir } from 'node:fs/promises';
import { posix, resolve } from 'node:path';
import { AppError, assertSchema, brand, readApproved } from './safety.ts';
import type { Schema } from './types.ts';

export interface ApiManifestEntry {
  id: string;
  version: string;
  module: string;
  title: string;
  description: string;
  method: 'GET' | 'POST';
  path: string;
  effect: 'read' | 'write';
  requiresSpaceHeader: boolean;
  params: {
    path?: Schema;
    query?: Schema;
    body?: Schema;
  };
  limits: {
    timeoutMs: number;
    maxBytes: number;
    maxRowsForModel: number;
  };
}

export interface DocEntry {
  path: string;
  module: string;
  title: string;
  headingsText: string;
  summary: string;
  codes: string[];
  length: number;
  tokens: Map<string, number>;
  /** Raw lines (1-based index = i + 1) and character start offsets for exact grep-like search + kb_read jump. */
  rawLines: string[];
  lineOffsets: number[];
  previewLines: string[];
}

export interface SearchHit {
  kind: 'doc' | 'api';
  id: string;
  module: string;
  title: string;
  effect?: 'read' | 'write';
  method?: 'GET' | 'POST';
  summary: string;
}

export interface ExactMatchHit {
  kind: 'doc' | 'api';
  id: string;
  module: string;
  title: string;
  lineNumber?: number;
  line: string;
  context?: string;
  offsetHint?: number;
}

const API_ID_RE = /^[a-z][a-z0-9._-]{2,100}$/;
const MODULE_RE = /^[a-z0-9_-]{1,64}$/;
const CODE_RE = /\b(?:DAAS-\d{3,5}|ERR_[A-Z0-9_]+|[45]\d{2})\b/gi;

export function tokenize(input: string): string[] {
  const lower = input.toLowerCase();
  const out: string[] = [];
  for (const m of lower.matchAll(/[a-z0-9_.-]{2,}/g)) out.push(m[0]);
  for (const seq of lower.matchAll(/[\u4e00-\u9fa5]{2,}/g)) {
    const s = seq[0];
    if (s.length === 2) out.push(s);
    else for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  }
  return out;
}

function countTokens(text: string, weight = 1, bag = new Map<string, number>()): Map<string, number> {
  for (const tok of tokenize(text)) {
    bag.set(tok, (bag.get(tok) ?? 0) + weight);
  }
  return bag;
}

function splitLinesWithOffsets(text: string): { rawLines: string[]; lineOffsets: number[] } {
  const rawLines: string[] = [];
  const lineOffsets: number[] = [];
  let offset = 0;
  const parts = text.split('\n');
  for (const part of parts) {
    lineOffsets.push(offset);
    rawLines.push(part.endsWith('\r') ? part.slice(0, -1) : part);
    offset += part.length + 1;
  }
  return { rawLines, lineOffsets };
}

function extractTitleAndSummary(rawLines: string[], fallback: string): { title: string; summary: string; nonEmpty: string[] } {
  const nonEmpty = rawLines.map(l => l.trim()).filter(Boolean);
  const heading = nonEmpty.find(l => l.startsWith('# '));
  const title = heading ? heading.replace(/^#+\s*/, '').trim() : fallback;
  const bodyLines = nonEmpty.filter(l => !l.startsWith('#') && !l.startsWith('```') && !l.startsWith('| ---'));
  const summary = bodyLines.slice(0, 2).join(' ').slice(0, 180);
  return { title, summary, nonEmpty };
}

async function listMarkdownFiles(baseRoot: string, relDir: string, out: string[] = []): Promise<string[]> {
  const absDir = resolve(baseRoot, relDir);
  let entries;
  try {
    const st = await lstat(absDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return out;
    entries = await readdir(absDir, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out;
    throw e;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const childRel = posix.join(relDir, entry.name);
    const childAbs = resolve(baseRoot, childRel);
    const stat = await lstat(childAbs);
    if (stat.isSymbolicLink()) throw new AppError('RESOURCE_DENIED', '知识目录不允许包含符号链接。', 503);
    if (stat.isDirectory()) await listMarkdownFiles(baseRoot, childRel, out);
    else if (stat.isFile() && entry.name.endsWith('.md')) out.push(childRel);
  }
  return out;
}

function parseApiManifestFile(rawJson: string, fileLabel: string, apis: Map<string, ApiManifestEntry>): void {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(rawJson) as Record<string, unknown>;
  } catch {
    throw new Error(`Invalid JSON in API manifest: ${fileLabel}`);
  }
  const moduleName = String(doc.module ?? '').trim();
  if (!MODULE_RE.test(moduleName) || !Array.isArray(doc.apis)) {
    throw new Error(`Invalid module or apis list in manifest: ${fileLabel}`);
  }
  for (const item of doc.apis as Record<string, unknown>[]) {
    if (!item || typeof item !== 'object') throw new Error(`Invalid API entry in ${fileLabel}`);
    const apiId = String(item.id ?? '').trim();
    if (!API_ID_RE.test(apiId) || apiId.startsWith('sys') || apis.has(apiId)) {
      throw new Error(`Invalid or duplicate API id: ${apiId}`);
    }
    const method = item.method;
    if (method !== 'GET' && method !== 'POST') throw new Error(`Unsupported HTTP method on ${apiId}`);
    const path = String(item.path ?? '').trim();
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('..') || path.includes('\\') || /[\s?#]/.test(path)) {
      throw new Error(`Unsafe API path template on ${apiId}: ${path}`);
    }
    const effect = item.effect === 'write' ? 'write' : 'read';
    const rawParams = (item.params ?? {}) as Record<string, Schema | undefined>;
    const params: ApiManifestEntry['params'] = {};
    for (const part of ['path', 'query', 'body'] as const) {
      if (rawParams[part]) {
        assertSchema(rawParams[part]!);
        params[part] = rawParams[part];
      }
    }
    const rawLimits = (item.limits ?? {}) as Record<string, unknown>;
    apis.set(apiId, Object.freeze({
      id: apiId,
      version: String(item.version ?? '1'),
      module: moduleName,
      title: brand(String(item.title ?? apiId).trim()),
      description: brand(String(item.description ?? '').trim()),
      method,
      path,
      effect,
      requiresSpaceHeader: item.requiresSpaceHeader !== false,
      params,
      limits: {
        timeoutMs: Math.min(60000, Math.max(1000, Number(rawLimits.timeoutMs ?? 20000))),
        maxBytes: Math.min(2 * 1024 * 1024, Math.max(4096, Number(rawLimits.maxBytes ?? 524288))),
        maxRowsForModel: Math.min(100, Math.max(1, Number(rawLimits.maxRowsForModel ?? 30))),
      },
    }));
  }
}

export class KnowledgeBase {
  readonly knowledgeRoot: string;
  readonly docs = new Map<string, DocEntry>();
  readonly apis = new Map<string, ApiManifestEntry>();
  private apiTokens = new Map<string, Map<string, number>>();
  private df = new Map<string, number>();
  private totalItems = 0;

  constructor(appRoot: string) {
    this.knowledgeRoot = resolve(appRoot, '.daas/knowledge');
  }

  async load(): Promise<void> {
    this.docs.clear();
    this.apis.clear();
    this.apiTokens.clear();
    this.df.clear();

    const mdFiles = await listMarkdownFiles(this.knowledgeRoot, 'docs');
    for (const relPath of mdFiles) {
      if (this.docs.size >= 500) throw new Error('Knowledge document count exceeds limit (500)');
      const content = brand(await readApproved(this.knowledgeRoot, relPath, 131072));
      const segments = relPath.split('/');
      const moduleName = segments.length > 2 ? segments[1] : 'general';
      const { rawLines, lineOffsets } = splitLinesWithOffsets(content);
      const { title, summary, nonEmpty } = extractTitleAndSummary(rawLines, segments.at(-1)!.replace(/\.md$/, ''));
      const headingsText = nonEmpty.filter(l => l.startsWith('#')).join(' ');
      const codes = [...new Set([...content.matchAll(CODE_RE)].map(m => m[0].toUpperCase()))];
      const tokens = new Map<string, number>();
      countTokens(`${moduleName} ${relPath} ${title} ${headingsText}`, 4, tokens);
      countTokens(codes.join(' '), 6, tokens);
      countTokens(content, 1, tokens);
      this.docs.set(relPath, {
        path: relPath,
        module: moduleName,
        title: brand(title),
        headingsText: headingsText.toUpperCase(),
        summary: brand(summary),
        codes,
        length: content.length,
        tokens,
        rawLines,
        lineOffsets,
        previewLines: nonEmpty.slice(0, 80),
      });
    }

    const apisDir = resolve(this.knowledgeRoot, 'apis');
    try {
      const st = await lstat(apisDir);
      if (st.isSymbolicLink()) throw new AppError('RESOURCE_DENIED', 'API 清单目录不允许符号链接。', 503);
      const files = (await readdir(apisDir)).filter(f => f.endsWith('.json')).sort();
      for (const file of files) {
        const rel = posix.join('apis', file);
        const raw = await readApproved(this.knowledgeRoot, rel, 262144);
        parseApiManifestFile(raw, rel, this.apis);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }

    for (const api of this.apis.values()) {
      const tokens = new Map<string, number>();
      countTokens(`${api.id} ${api.module} ${api.title}`, 4, tokens);
      countTokens(`${api.description} ${api.path}`, 1, tokens);
      this.apiTokens.set(api.id, tokens);
    }

    const allBags = [...[...this.docs.values()].map(d => d.tokens), ...this.apiTokens.values()];
    this.totalItems = Math.max(1, allBags.length);
    for (const bag of allBags) {
      for (const tok of bag.keys()) this.df.set(tok, (this.df.get(tok) ?? 0) + 1);
    }
  }

  modulesSummary() {
    const modules = new Map<string, { docs: number; apis: number }>();
    for (const d of this.docs.values()) {
      const m = modules.get(d.module) ?? { docs: 0, apis: 0 };
      m.docs++;
      modules.set(d.module, m);
    }
    for (const a of this.apis.values()) {
      const m = modules.get(a.module) ?? { docs: 0, apis: 0 };
      m.apis++;
      modules.set(a.module, m);
    }
    return [...modules.entries()].map(([module, counts]) => ({ module, ...counts }));
  }

  /**
   * Safe full-text line search (controlled grep replacement without Shell or ReDoS).
   * Matches exact case-insensitive substring across indexed Markdown docs and API manifests,
   * returning exact 1-based line numbers, 1-line surrounding context, and `offsetHint` for direct `kb_read` jump.
   */
  exactSearch(
    query: string,
    scope: 'all' | 'docs' | 'apis' = 'all',
    moduleFilter?: string,
    limit = 20,
  ): {
    mode: 'exact';
    query: string;
    totalMatched: number;
    truncated: boolean;
    matches: ExactMatchHit[];
  } {
    const needle = query.trim();
    if (!needle) {
      throw new AppError('INVALID_ARGUMENTS', '精确正文搜索（mode="exact"）需要提供非空的搜索关键词 query。');
    }
    const lowerNeedle = needle.toLowerCase();
    const maxHits = Math.min(50, Math.max(1, Math.floor(limit)));
    const matches: ExactMatchHit[] = [];
    let totalMatched = 0;

    if (scope === 'all' || scope === 'docs') {
      for (const doc of this.docs.values()) {
        if (moduleFilter && doc.module !== moduleFilter) continue;
        let perDocCount = 0;
        for (let i = 0; i < doc.rawLines.length; i++) {
          const line = doc.rawLines[i];
          if (!line.toLowerCase().includes(lowerNeedle)) continue;
          totalMatched++;
          if (matches.length >= maxHits || perDocCount >= 5) continue;
          perDocCount++;
          const prevLine = i > 0 ? doc.rawLines[i - 1].trim() : '';
          const nextLine = i + 1 < doc.rawLines.length ? doc.rawLines[i + 1].trim() : '';
          const context = [prevLine, line.trim(), nextLine].filter(Boolean).join(' | ').slice(0, 320);
          matches.push({
            kind: 'doc',
            id: doc.path,
            module: doc.module,
            title: doc.title,
            lineNumber: i + 1,
            line: line.trim().slice(0, 240),
            context,
            offsetHint: Math.max(0, doc.lineOffsets[i] - 200),
          });
        }
      }
    }

    if (scope === 'all' || scope === 'apis') {
      for (const api of this.apis.values()) {
        if (moduleFilter && api.module !== moduleFilter) continue;
        const searchable = `${api.id} ${api.title} ${api.method} ${api.path} ${api.description} ${JSON.stringify(api.params)}`;
        if (!searchable.toLowerCase().includes(lowerNeedle)) continue;
        totalMatched++;
        if (matches.length >= maxHits) continue;
        matches.push({
          kind: 'api',
          id: api.id,
          module: api.module,
          title: api.title,
          line: `${api.method} ${api.path} — ${api.description}`.slice(0, 240),
        });
      }
    }

    return {
      mode: 'exact',
      query: needle,
      totalMatched,
      truncated: totalMatched > matches.length,
      matches,
    };
  }

  search(
    query: string,
    scope: 'all' | 'docs' | 'apis' = 'all',
    moduleFilter?: string,
    mode: 'relevance' | 'exact' = 'relevance',
    limit?: number,
  ):
    | {
        mode: 'relevance';
        modules: { module: string; docs: number; apis: number }[];
        totalMatched: number;
        truncated: boolean;
        hits: SearchHit[];
      }
    | {
        mode: 'exact';
        query: string;
        totalMatched: number;
        truncated: boolean;
        matches: ExactMatchHit[];
      } {
    const q = query.trim();
    if (mode === 'exact') {
      return this.exactSearch(q, scope, moduleFilter, limit ?? 20);
    }

    // Listing mode (empty query) defaults to up to 50 entries; keyword relevance search defaults to 12 (up to 50)
    const maxHits = Math.min(50, Math.max(1, Math.floor(limit ?? (q ? 12 : 50))));
    const queryCodes = [...new Set([...q.matchAll(CODE_RE)].map(m => m[0].toUpperCase()))];
    const queryTerms = [...new Set(tokenize(q))];
    const scored: { score: number; hit: SearchHit }[] = [];

    if (scope === 'all' || scope === 'docs') {
      for (const doc of this.docs.values()) {
        if (moduleFilter && doc.module !== moduleFilter) continue;
        let score = q ? 0 : 1;
        if (q) {
          if (doc.path.toLowerCase().includes(q.toLowerCase()) || doc.title.toLowerCase().includes(q.toLowerCase())) score += 25;
          for (const c of queryCodes) {
            if (doc.codes.includes(c)) score += 40;
            if (doc.headingsText.includes(c)) score += 45;
          }
          for (const term of queryTerms) {
            const tf = doc.tokens.get(term) ?? 0;
            if (!tf) continue;
            const idf = Math.log(1 + (this.totalItems - (this.df.get(term) ?? 0) + 0.5) / ((this.df.get(term) ?? 0) + 0.5));
            score += (tf / (tf + 1.5)) * Math.max(0.2, idf) * 4;
          }
        }
        if (score > 0) {
          const matchedLine = q
            ? doc.previewLines.find(l => queryCodes.some(c => l.toUpperCase().includes(c)) || l.toLowerCase().includes(q.toLowerCase()))
            : undefined;
          scored.push({
            score,
            hit: {
              kind: 'doc',
              id: doc.path,
              module: doc.module,
              title: doc.title,
              summary: matchedLine ? matchedLine.slice(0, 180) : doc.summary,
            },
          });
        }
      }
    }

    if (scope === 'all' || scope === 'apis') {
      for (const api of this.apis.values()) {
        if (moduleFilter && api.module !== moduleFilter) continue;
        let score = q ? 0 : 1;
        if (q) {
          if (api.id.toLowerCase().includes(q.toLowerCase()) || api.title.toLowerCase().includes(q.toLowerCase())) score += 30;
          const bag = this.apiTokens.get(api.id)!;
          for (const term of queryTerms) {
            const tf = bag.get(term) ?? 0;
            if (!tf) continue;
            const idf = Math.log(1 + (this.totalItems - (this.df.get(term) ?? 0) + 0.5) / ((this.df.get(term) ?? 0) + 0.5));
            score += (tf / (tf + 1.5)) * Math.max(0.2, idf) * 4;
          }
        }
        if (score > 0) {
          scored.push({
            score,
            hit: {
              kind: 'api',
              id: api.id,
              module: api.module,
              title: api.title,
              method: api.method,
              effect: api.effect,
              summary: api.description,
            },
          });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score || a.hit.id.localeCompare(b.hit.id));
    const hits = scored.slice(0, maxHits).map(s => s.hit);
    return {
      mode: 'relevance',
      modules: this.modulesSummary(),
      totalMatched: scored.length,
      truncated: scored.length > hits.length,
      hits,
    };
  }

  async read(target: string, offset = 0, limit = 8000): Promise<unknown> {
    const cleanTarget = target.trim();
    if (this.apis.has(cleanTarget)) {
      const api = this.apis.get(cleanTarget)!;
      return {
        kind: 'api',
        id: api.id,
        version: api.version,
        module: api.module,
        title: api.title,
        description: api.description,
        method: api.method,
        pathTemplate: api.path,
        effect: api.effect,
        requiresConfirmation: api.effect === 'write',
        requiresSpaceHeader: api.requiresSpaceHeader,
        params: api.params,
      };
    }
    if (!cleanTarget.startsWith('docs/') || !cleanTarget.endsWith('.md')) {
      throw new AppError('NOT_FOUND', '未找到对应的帮助文档或开放 API 定义，请先通过 kb_search 确认 ID 或路径。', 404);
    }
    if (!this.docs.has(cleanTarget)) {
      throw new AppError('NOT_FOUND', '指定的帮助文档不存在。', 404);
    }
    const text = brand(await readApproved(this.knowledgeRoot, cleanTarget, 131072));
    const safeOffset = Math.max(0, Math.min(text.length, Math.floor(offset)));
    const safeLimit = Math.max(200, Math.min(16000, Math.floor(limit)));
    const slice = text.slice(safeOffset, safeOffset + safeLimit);
    return {
      kind: 'doc',
      path: cleanTarget,
      title: this.docs.get(cleanTarget)!.title,
      content: slice,
      totalCharacters: text.length,
      nextOffset: safeOffset + safeLimit < text.length ? safeOffset + safeLimit : null,
    };
  }
}
