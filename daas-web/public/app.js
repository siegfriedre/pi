const $ = selector => document.querySelector(selector);
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
};

const STORAGE_KEY = 'daas_agent_local_sessions_v1';

function loadRuntimeConfig() {
  try {
    const raw = document.querySelector('meta[name="daas-runtime-config"]')?.getAttribute('content');
    if (!raw) return { embedOrigins: [], cookieName: 'id_token', spaceHeaderName: 'spaceId' };
    const parsed = JSON.parse(raw);
    return {
      embedOrigins: Array.isArray(parsed?.embedOrigins) ? parsed.embedOrigins.filter(x => typeof x === 'string') : [],
      cookieName: typeof parsed?.cookieName === 'string' && parsed.cookieName ? parsed.cookieName : 'id_token',
      spaceHeaderName: typeof parsed?.spaceHeaderName === 'string' && parsed.spaceHeaderName ? parsed.spaceHeaderName : 'spaceId',
    };
  } catch {
    return { embedOrigins: [], cookieName: 'id_token', spaceHeaderName: 'spaceId' };
  }
}

const RUNTIME_CFG = loadRuntimeConfig();
const COOKIE_NAME = RUNTIME_CFG.cookieName;
const SPACE_HEADER_NAME = RUNTIME_CFG.spaceHeaderName;
const ALLOWED_PARENT_ORIGINS = new Set([window.location.origin, ...RUNTIME_CFG.embedOrigins]);

const state = {
  bootstrap: null,
  space: '',
  lastCookieToken: '',
  parentOrigin: '',
  injectedToken: '',
  injectedSpace: '',
  authReceived: false,
  sessions: [],
  session: null,
  streaming: false,
  pageContext: null,
  contextDismissed: false,
  streamingText: '',
  embedded: window.parent !== window,
};

function resolveParentTargets() {
  if (state.parentOrigin) return [state.parentOrigin];
  if (document.referrer) {
    try {
      const refOrigin = new URL(document.referrer).origin;
      if (ALLOWED_PARENT_ORIGINS.has(refOrigin)) return [refOrigin];
    } catch {}
  }
  return [...ALLOWED_PARENT_ORIGINS];
}

function postToParent(msg) {
  if (window.parent === window) return;
  for (const origin of resolveParentTargets()) {
    try { window.parent.postMessage(msg, origin); } catch {}
  }
}

function buildAuthHeaders(extra = {}) {
  const headers = { 'X-DaaS-Agent': '1', ...extra };
  const effectiveSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace || state.space;
  if (effectiveSpace) headers[SPACE_HEADER_NAME] = effectiveSpace;
  const cookieToken = getCookie(COOKIE_NAME);
  if (!cookieToken && state.injectedToken) headers[COOKIE_NAME] = state.injectedToken;
  return headers;
}

let activeAbortController = null;
let toastTimer = null;
let booting = false;

function getCookie(name) {
  const prefix = `${name}=`;
  for (const part of (document.cookie || '').split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try { return decodeURIComponent(trimmed.slice(prefix.length)); } catch { return trimmed.slice(prefix.length); }
    }
  }
  return '';
}

function renderSpaceBadge() {
  const label = $('#space-label');
  if (!label) return;
  const spaces = state.bootstrap?.user?.spaces || [];
  const matched = spaces.find(s => s.id === state.space);
  const text = matched ? matched.name : (state.space ? `空间 ${state.space}` : '未选择空间');
  label.textContent = text;
  const pill = $('#space-pill');
  if (pill) pill.title = `当前业务空间：${text}（自动与 DaaS 主站 Cookie 同步）`;
}

function toast(message) {
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 5000);
}

function loadLocalSessions() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistLocalSessions() {
  try {
    // Keep up to 30 recent local conversations; omit heavy HTML strings when trimming if needed
    const trimmed = state.sessions.slice(0, 30);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    try {
      const compact = state.sessions.slice(0, 12).map(s => ({ ...s, artifacts: [], results: [] }));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(compact));
    } catch {
      // Ignore quota exceeded
    }
  }
}

function createLocalSession(space) {
  const s = {
    id: crypto.randomUUID ? crypto.randomUUID() : `s_${Date.now()}_${Math.random().toString(36).slice(2)}`,
    space,
    title: '新对话',
    updatedAt: new Date().toISOString(),
    summary: '',
    compactionNote: '',
    /** Messages sent as LLM history (trimmed automatically when backend emits `compacted`). */
    activeHistory: [],
    /** Full visual messages shown in UI. */
    messages: [],
    traces: [],
    results: [],
    artifacts: [],
    approvals: [],
  };
  state.sessions.unshift(s);
  persistLocalSessions();
  return s;
}

function estimateContextBytes(session) {
  if (!session) return 0;
  const enc = new TextEncoder();
  let total = enc.encode(session.summary || '').length;
  for (const m of session.activeHistory || []) total += enc.encode(m.text || '').length;
  return total;
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

async function apiJson(path, method = 'GET', data) {
  const headers = buildAuthHeaders(method === 'POST' ? { 'Content-Type': 'application/json' } : {});
  const res = await fetch(`./${path.replace(/^\//, '')}`, {
    method,
    credentials: 'same-origin',
    headers,
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const value = await res.json();
  if (!res.ok) throw new Error(value.error?.message ?? '请求未成功，请稍后重试。');
  return value;
}

const EXAMPLES = [
  {
    cls: 'ops',
    tag: '运维排障',
    title: '排查接口超时或参数报错',
    note: '自动检索错误码手册、近期日志与数据源状态',
    prompt: '帮我排查 api_user_profile 接口报错 DAAS-5002（traceId: tr_20261129_5002）',
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  },
  {
    cls: 'doc',
    tag: '平台答疑',
    title: 'SQL 占位符与 API 调用鉴权',
    note: '查询帮助文档，生成带 id_token 与 spaceId 的示例',
    prompt: '数据 API 的 SQL 参数占位符怎么写？发布后怎么带 header 调用？',
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/></svg>',
  },
  {
    cls: 'stats',
    tag: '运营统计',
    title: '查看空间调用量与慢查询趋势',
    note: '拉取近 6 日运营指标并绘制折线趋势图',
    prompt: '查看当前空间近 6 天 API 调用量与成功率趋势，并生成图表',
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>',
  },
  {
    cls: 'dev',
    tag: 'API 开发',
    title: '辅助编写 SQL 并保存接口草稿',
    note: '核对表结构与索引，通过网页确认卡受控保存',
    prompt: '帮我基于订单汇总表创建一个按月统计各区域销售额的 API 草稿',
    svg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  },
];

function renderSuggestions() {
  $('#suggestions').replaceChildren(...EXAMPLES.map(item => {
    const btn = el('button', 'suggestion');
    btn.type = 'button';
    const icon = el('span', `sug-icon ${item.cls}`);
    icon.innerHTML = item.svg;
    const body = el('div', 'sug-body');
    const head = el('div', 'sug-head');
    head.append(el('strong', '', item.title), el('span', 'sug-tag', item.tag));
    body.append(head, el('small', '', item.note));
    btn.append(icon, body, el('span', 'sug-arrow', '→'));
    btn.addEventListener('click', () => {
      $('#prompt').value = item.prompt;
      $('#prompt').focus();
    });
    return btn;
  }));
}

function renderContextBar() {
  const bar = $('#context-bar');
  const ctx = (!state.contextDismissed && state.bootstrap?.enablePageContext !== false) ? state.pageContext : null;
  const latestErr = Array.isArray(ctx?.recentErrors) && ctx.recentErrors.length ? ctx.recentErrors[0] : null;
  if (latestErr) {
    const errParts = [];
    if (latestErr.method || latestErr.url) errParts.push(`${latestErr.method || ''} ${latestErr.url || ''}`.trim());
    if (latestErr.status) errParts.push(`HTTP ${latestErr.status}`);
    if (latestErr.code) errParts.push(latestErr.code);
    if (latestErr.traceId) errParts.push(`Trace ${latestErr.traceId}`);
    const extra = ctx.recentErrors.length > 1 ? `（共 ${ctx.recentErrors.length} 条）` : '';
    $('#context-text').textContent = `捕获到近期接口报错：${errParts.join(' · ')}${extra}`;
    bar.classList.add('has-error');
    bar.hidden = false;
    return;
  }

  bar.classList.remove('has-error');
  const parts = [];
  if (ctx?.module) parts.push({ ops: '调用日志监控', dev: 'API 开发台', stats: '运营看板' }[ctx.module] || ctx.module);
  if (ctx?.apiId) parts.push(`接口 ${ctx.apiId}`);
  if (ctx?.traceId) parts.push(`Trace ${ctx.traceId}`);
  if (ctx?.errorCode) parts.push(ctx.errorCode);
  if (!parts.length && ctx?.url && ctx.url !== '/') parts.push(ctx.url);

  if (!parts.length) {
    bar.hidden = true;
    return;
  }
  $('#context-text').textContent = `当前页面上下文：${parts.join(' · ')}`;
  bar.hidden = false;
}

function appendInlineMarkdown(parent, text) {
  const tokens = String(text).split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  for (const tok of tokens) {
    if (!tok) continue;
    if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
      parent.append(el('code', 'inline-code', tok.slice(1, -1)));
    } else if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
      parent.append(el('strong', '', tok.slice(2, -2)));
    } else {
      parent.append(document.createTextNode(tok));
    }
  }
}

function splitTableRow(rawLine) {
  let s = rawLine.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && s[i + 1] === '|') {
      cur += '|';
      i++;
      continue;
    }
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine) {
  if (!sepLine || !sepLine.includes('|')) return null;
  const trimmed = sepLine.trim();
  if (!/^\|?[\s:|\-]+\|?$/.test(trimmed)) return null;
  const cells = splitTableRow(trimmed);
  if (cells.length < 2 && !(trimmed.startsWith('|') && trimmed.endsWith('|'))) return null;
  const aligns = [];
  for (const c of cells) {
    if (!/^:?-{3,}:?$/.test(c)) return null;
    if (c.startsWith(':') && c.endsWith(':')) aligns.push('center');
    else if (c.endsWith(':')) aligns.push('right');
    else if (c.startsWith(':')) aligns.push('left');
    else aligns.push('');
  }
  return aligns;
}

function renderMarkdownProse(container, chunkText) {
  const lines = chunkText.split(/\r?\n/);
  let listNode = null;
  let listType = null;
  let quoteNode = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    const trimmed = line.trim();
    if (!trimmed) {
      listNode = null;
      listType = null;
      quoteNode = null;
      continue;
    }

    // GFM Markdown table: header row + separator row (| --- | --- |) + body rows
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableAlignments(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(trimmed);
        if (headers.length >= 1) {
          listNode = null;
          listType = null;
          quoteNode = null;
          const colCount = Math.max(headers.length, aligns.length);
          const wrap = el('div', 'md-table-wrap');
          const table = el('table', 'md-table');
          const thead = el('thead');
          const headTr = el('tr');
          for (let c = 0; c < colCount; c++) {
            const th = el('th');
            if (aligns[c]) th.style.textAlign = aligns[c];
            appendInlineMarkdown(th, headers[c] ?? '');
            headTr.append(th);
          }
          thead.append(headTr);
          const tbody = el('tbody');
          i += 2; // skip header and separator
          while (i < lines.length) {
            const rowTrimmed = lines[i].trim();
            if (!rowTrimmed || !rowTrimmed.includes('|') || /^#{1,4}\s+/.test(rowTrimmed)) {
              i--;
              break;
            }
            const cells = splitTableRow(rowTrimmed);
            const tr = el('tr');
            for (let c = 0; c < colCount; c++) {
              const td = el('td');
              if (aligns[c]) td.style.textAlign = aligns[c];
              appendInlineMarkdown(td, cells[c] ?? '');
              tr.append(td);
            }
            tbody.append(tr);
            i++;
          }
          table.append(thead, tbody);
          wrap.append(table);
          container.append(wrap);
          continue;
        }
      }
    }

    // Horizontal rule (--- / *** / ___)
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      listNode = null;
      listType = null;
      quoteNode = null;
      container.append(el('hr', 'md-hr'));
      continue;
    }

    // Blockquote (> ...)
    const quoteMatch = line.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      listNode = null;
      listType = null;
      if (!quoteNode) {
        quoteNode = el('blockquote', 'md-quote');
        container.append(quoteNode);
      }
      const qp = el('p', 'md-p');
      appendInlineMarkdown(qp, quoteMatch[1]);
      quoteNode.append(qp);
      continue;
    }
    quoteNode = null;

    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      listNode = null;
      listType = null;
      const h = el('div', 'md-h3');
      appendInlineMarkdown(h, headingMatch[1]);
      container.append(h);
      continue;
    }
    const ulMatch = line.match(/^\s*[-*]\s+(.+)$/);
    const olMatch = line.match(/^\s*\d+\.\s+(.+)$/);
    if (ulMatch || olMatch) {
      const nextType = ulMatch ? 'ul' : 'ol';
      if (!listNode || listType !== nextType) {
        listNode = el(nextType, 'md-list');
        listType = nextType;
        container.append(listNode);
      }
      const li = el('li');
      appendInlineMarkdown(li, (ulMatch || olMatch)[1]);
      listNode.append(li);
      continue;
    }
    listNode = null;
    listType = null;
    const p = el('p', 'md-p');
    appendInlineMarkdown(p, line);
    container.append(p);
  }
}

function renderFormattedText(container, rawText) {
  container.replaceChildren();
  const segments = String(rawText ?? '').split(/(```[\s\S]*?```)/g);
  for (const seg of segments) {
    if (seg.startsWith('```') && seg.endsWith('```')) {
      const firstNl = seg.indexOf('\n');
      const code = firstNl >= 0 ? seg.slice(firstNl + 1, -3).trimEnd() : seg.slice(3, -3);
      const lang = firstNl >= 0 ? seg.slice(3, firstNl).trim() : '';
      const block = el('div', 'code-block');
      const head = el('div', 'code-head');
      head.append(el('span', '', lang || 'snippet'));
      const copyBtn = el('button', 'copy-btn', '复制代码');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(code);
          copyBtn.textContent = '已复制 ✓';
          setTimeout(() => { copyBtn.textContent = '复制代码'; }, 1500);
        } catch {
          toast('复制失败，请手动选中复制');
        }
      });
      head.append(copyBtn);
      block.append(head, el('pre', '', code));
      container.append(block);
    } else if (seg.trim()) {
      renderMarkdownProse(container, seg);
    }
  }
}

function triggerBlobDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function fresh() {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  state.streaming = false;
  state.session = null;
  state.streamingText = '';
  $('#prompt').value = '';
  $('#history-drawer').hidden = true;
  render();
}

function renderHistory() {
  const q = $('#search').value.toLowerCase();
  const list = state.sessions.filter(s => s.space === state.space && s.title.toLowerCase().includes(q));
  $('#history-count').textContent = list.length;
  $('#history').replaceChildren(...(list.length
    ? list.map(item => {
        const btn = el('button', item.id === state.session?.id ? 'current' : '', item.title);
        btn.type = 'button';
        btn.addEventListener('click', () => {
          if (activeAbortController) activeAbortController.abort();
          state.streaming = false;
          state.streamingText = '';
          state.session = item;
          $('#history-drawer').hidden = true;
          render();
        });
        return btn;
      })
    : [el('p', 'muted', '当前空间暂无本地历史对话')]));
}

function renderInlineCards() {
  const s = state.session;
  $('#approvals').replaceChildren(...(s?.approvals ?? []).map(a => {
    const card = el('article', 'work-card approval-card');
    const head = el('div', 'card-head');
    const labels = {
      pending: '待确认',
      done: '已执行',
      denied: '已取消',
      expired: '已过期',
      unknown: '结果未知，请核对平台',
    };
    head.append(el('strong', '', `写入确认 · ${a.title}`), el('span', `status-pill ${a.state}`, labels[a.state] ?? a.state));
    const body = el('div', 'card-body');
    body.append(el('pre', 'json-pre', JSON.stringify(a.args, null, 2)));
    if (a.state === 'pending' && a.expiresAt > Date.now()) {
      const actions = el('div', 'btn-row');
      for (const [accept, label] of [[true, '确认写入平台'], [false, '取消']]) {
        const btn = el('button', accept ? 'btn-primary' : 'btn-ghost', label);
        btn.type = 'button';
        btn.disabled = state.streaming;
        btn.addEventListener('click', async () => {
          actions.querySelectorAll('button').forEach(b => { b.disabled = true; });
          try {
            const res = await apiJson('/api/approvals/confirm', 'POST', { token: a.token, accept });
            a.state = res.state;
            a.output = res.output;
            persistLocalSessions();
            render();
          } catch (e) {
            toast(e.message);
            actions.querySelectorAll('button').forEach(b => { b.disabled = false; });
          }
        });
        actions.append(btn);
      }
      body.append(actions);
    } else if (a.output) {
      body.append(el('pre', 'json-pre', JSON.stringify(a.output, null, 2)));
    }
    card.append(head, body);
    return card;
  }));

  const artifactKey = (s?.artifacts ?? []).map(a => a.id).join(':');
  if ($('#artifacts').dataset.key !== artifactKey) {
    $('#artifacts').dataset.key = artifactKey;
    $('#artifacts').replaceChildren(...(s?.artifacts ?? []).map(a => {
      const card = el('article', 'work-card');
      const head = el('div', 'card-head');
      const dl = el('button', 'card-link', '下载报告');
      dl.type = 'button';
      dl.addEventListener('click', () => triggerBlobDownload(`daas-report-${a.id}.html`, a.html, 'text/html;charset=utf-8'));
      head.append(el('strong', '', a.title), dl);
      const frame = el('iframe', 'report-frame');
      frame.title = a.title;
      frame.setAttribute('sandbox', '');
      frame.srcdoc = a.html;
      card.append(head, frame);
      return card;
    }));
  }

  $('#results').replaceChildren(...(s?.results ?? []).map(r => {
    const card = el('article', 'work-card');
    const head = el('div', 'card-head');
    const dl = el('button', 'card-link', '导出 JSON');
    dl.type = 'button';
    dl.addEventListener('click', () => triggerBlobDownload(`daas-data-${r.id}.json`, JSON.stringify(r, null, 2), 'application/json;charset=utf-8'));
    head.append(el('strong', '', `${r.title}（共 ${r.totalRows} 行）`), dl);
    const wrap = el('div', 'table-wrap');
    const table = el('table');
    const fields = Object.keys(r.rows[0] ?? {}).slice(0, 8);
    const thead = el('thead');
    const trh = el('tr');
    fields.forEach(f => trh.append(el('th', '', f)));
    thead.append(trh);
    const tbody = el('tbody');
    r.rows.slice(0, 10).forEach(row => {
      const tr = el('tr');
      fields.forEach(f => tr.append(el('td', '', typeof row[f] === 'object' ? JSON.stringify(row[f]) : (row[f] ?? ''))));
      tbody.append(tr);
    });
    table.append(thead, tbody);
    wrap.append(table);
    card.append(head, wrap);
    return card;
  }));
}

function render() {
  document.querySelectorAll('.embed-only').forEach(node => { node.hidden = !state.embedded; });
  const s = state.session;
  const running = state.streaming;
  $('#welcome').hidden = Boolean(s?.messages.length || state.streamingText);
  $('#running').hidden = !running;
  $('#send').hidden = running;
  $('#send').disabled = running || !state.bootstrap;
  $('#stop').hidden = !running;
  $('#running-label').textContent = s?.traces.findLast(t => t.state === 'running')?.label ?? '正在分析与调用工具…';

  const triggerBytes = state.bootstrap?.compaction?.triggerBytes ?? 512000;
  const curBytes = estimateContextBytes(s);
  if (state.bootstrap) {
    $('#kb-note').textContent = s?.messages.length
      ? `上下文 ${formatBytes(curBytes)} / ${formatBytes(triggerBytes)}（超阈值自动压缩）`
      : `${state.bootstrap.knowledge.docs} 篇帮助文档 · ${state.bootstrap.knowledge.apis} 个开放接口`;
  }

  const panel = $('#chat-panel');
  const nearBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 160;

  const nodes = [];
  if (s?.compactionNote) {
    nodes.push(el('div', 'compaction-pill', s.compactionNote));
  }

  if (s?.traces.length) {
    const details = el('details', 'trace-details');
    const wasOpen = $('#messages details')?.open;
    details.open = Boolean(wasOpen || running);
    const summary = el('summary');
    summary.append(
      el('span', '', '工具执行轨迹'),
      el('span', 'trace-badge', `${s.traces.filter(t => t.state === 'done').length}/${s.traces.length} 步`),
    );
    const list = el('div', 'trace-list');
    s.traces.forEach(t => {
      const row = el('div', 'trace-step');
      const dot = el('span', `step-dot ${t.state}`, t.state === 'done' ? '✓' : t.state === 'error' ? '!' : '…');
      row.append(dot, el('span', '', t.label));
      list.append(row);
    });
    details.append(summary, list);
    nodes.push(details);
  }

  for (const message of s?.messages ?? []) {
    const item = el('article', `message ${message.role}`);
    if (message.role === 'assistant') {
      const meta = el('div', 'message-meta');
      const avatar = el('span', 'assistant-avatar');
      avatar.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 2L14.6 8.4L21 11L14.6 13.6L12 20L9.4 13.6L3 11L9.4 8.4L12 2Z"/></svg>';
      meta.append(avatar, el('span', 'assistant-name', 'DaaS 助手'));
      item.append(meta);
    }
    const bubble = el('div', 'bubble');
    if (message.role === 'assistant') renderFormattedText(bubble, message.text);
    else bubble.textContent = message.text;
    item.append(bubble);

    if (message.role === 'assistant' && s) {
      const fbBar = el('div', 'feedback-bar');
      for (const [rating, txt] of [['up', '👍 有帮助'], ['down', '👎 没解决']]) {
        const fbBtn = el('button', `fb-btn ${message.feedback === rating ? 'selected' : ''}`, txt);
        fbBtn.type = 'button';
        fbBtn.addEventListener('click', async () => {
          try {
            await apiJson('/api/feedback', 'POST', {
              space: s.space,
              sessionId: s.id,
              rating,
              ...(message.turnId ? { turnId: message.turnId } : {}),
            });
            message.feedback = rating;
            persistLocalSessions();
            render();
            toast(rating === 'up' ? '已记录反馈' : '已记录未解决反馈');
          } catch (e) { toast(e.message); }
        });
        fbBar.append(fbBtn);
      }
      const copyAll = el('button', 'fb-btn', '复制回复');
      copyAll.type = 'button';
      copyAll.addEventListener('click', () => {
        navigator.clipboard.writeText(message.text).then(() => toast('回复内容已复制')).catch(() => {});
      });
      fbBar.append(copyAll);
      item.append(fbBar);
    }
    nodes.push(item);
  }

  $('#messages').replaceChildren(...nodes);

  if (state.streamingText) {
    $('#streaming-box').hidden = false;
    renderFormattedText($('#streaming-bubble'), state.streamingText);
  } else {
    $('#streaming-box').hidden = true;
  }

  renderInlineCards();
  renderContextBar();
  renderHistory();
  if (nearBottom || running) panel.scrollTop = panel.scrollHeight;
}

async function send(event) {
  if (event) event.preventDefault();
  const prompt = $('#prompt').value.trim();
  if (!prompt || state.streaming || !state.bootstrap) return;

  // Always re-read latest Cookie/injected spaceId right before sending (mirrors DaaS axios interceptor)
  const latestCookieSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace;
  if (latestCookieSpace && latestCookieSpace !== state.space) {
    state.space = latestCookieSpace;
    state.session = null;
    renderSpaceBadge();
  }

  if (!state.session || state.session.space !== state.space) {
    state.session = createLocalSession(state.space);
  }
  const s = state.session;
  const priorHistory = s.activeHistory.map(m => ({ role: m.role, text: m.text, time: m.time }));
  const priorSummary = s.summary || undefined;

  const userMsg = { role: 'user', text: prompt, time: new Date().toISOString() };
  s.messages.push(userMsg);
  s.activeHistory.push(userMsg);
  if (s.title === '新对话') s.title = prompt.slice(0, 32);
  s.updatedAt = userMsg.time;
  persistLocalSessions();

  $('#prompt').value = '';
  $('#prompt').style.height = '';
  state.streaming = true;
  state.streamingText = '';
  render();

  const ctxPayload = (!state.contextDismissed && state.bootstrap?.enablePageContext !== false && state.pageContext)
    ? state.pageContext
    : undefined;

  const controller = new AbortController();
  activeAbortController = controller;

  try {
    const res = await fetch('./api/chat/stream', {
      method: 'POST',
      credentials: 'same-origin',
      signal: controller.signal,
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        prompt,
        space: s.space,
        sessionId: s.id,
        history: priorHistory,
        ...(priorSummary ? { summary: priorSummary } : {}),
        ...(ctxPayload ? { pageContext: ctxPayload } : {}),
      }),
    });

    if (!res.ok) {
      let msg = '请求未成功，请稍后重试。';
      try { msg = (await res.json()).error?.message ?? msg; } catch {}
      throw new Error(msg);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let finalReply = '';
    let doneTurnId = '';

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        const line = frame.split('\n').find(l => l.startsWith('data: '));
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line.slice(6)); } catch { continue; }

        if (ev.type === 'compacted' && ev.compaction) {
          s.summary = ev.compaction.summary;
          s.activeHistory = s.activeHistory.slice(-Math.max(1, ev.compaction.keptCount + 1));
          s.compactionNote = `已自动压缩早期 ${ev.compaction.droppedCount} 条对话（${formatBytes(ev.compaction.beforeBytes)} → ${formatBytes(ev.compaction.afterBytes)}），保留最近上下文`;
          render();
        } else if (ev.type === 'trace' && ev.trace) {
          const idx = s.traces.findIndex(t => t.id === ev.trace.id);
          if (idx >= 0) s.traces[idx] = ev.trace;
          else s.traces.push(ev.trace);
          render();
        } else if (ev.type === 'delta' && ev.text) {
          state.streamingText += ev.text;
          render();
        } else if (ev.type === 'result' && ev.result) {
          s.results.push(ev.result);
          render();
        } else if (ev.type === 'artifact' && ev.artifact) {
          s.artifacts.push(ev.artifact);
          render();
        } else if (ev.type === 'approval' && ev.approval) {
          s.approvals.push(ev.approval);
          render();
        } else if (ev.type === 'done') {
          finalReply = ev.replyText || state.streamingText;
          if (ev.turnId) doneTurnId = String(ev.turnId);
        } else if (ev.type === 'error') {
          const errMsg = ev.message || '请求中断或模型返回异常。';
          finalReply = state.streamingText ? `${state.streamingText}\n\n（${errMsg}）` : errMsg;
        }
      }
    }

    const replyText = finalReply || state.streamingText;
    if (replyText) {
      const assistantMsg = {
        role: 'assistant',
        text: replyText,
        time: new Date().toISOString(),
        ...(doneTurnId ? { turnId: doneTurnId } : {}),
      };
      s.messages.push(assistantMsg);
      s.activeHistory.push(assistantMsg);
      s.updatedAt = assistantMsg.time;
    }
  } catch (e) {
    const aborted = e?.name === 'AbortError' || controller.signal.aborted;
    const text = aborted
      ? (state.streamingText ? `${state.streamingText}\n\n（已手动停止生成）` : '已停止生成。')
      : (e?.message || '连接中断，请稍后重试。');
    s.messages.push({ role: 'assistant', text, time: new Date().toISOString() });
    if (!aborted) toast(text);
  } finally {
    if (activeAbortController === controller) activeAbortController = null;
    state.streaming = false;
    state.streamingText = '';
    persistLocalSessions();
    render();
  }
}

$('#composer').addEventListener('submit', send);
$('#prompt').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) send(e); });
$('#prompt').addEventListener('input', () => {
  $('#prompt').style.height = '';
  $('#prompt').style.height = `${Math.min(150, $('#prompt').scrollHeight)}px`;
});
$('#new-chat').addEventListener('click', fresh);
$('#toggle-history').addEventListener('click', () => { $('#history-drawer').hidden = !$('#history-drawer').hidden; });
$('#close-history').addEventListener('click', () => { $('#history-drawer').hidden = true; });
$('#search').addEventListener('input', renderHistory);
$('#dismiss-context').addEventListener('click', () => { state.contextDismissed = true; renderContextBar(); });
$('#wide-drawer').addEventListener('click', () => {
  postToParent({ type: 'daas:toggle-wide' });
});
$('#close-drawer').addEventListener('click', () => {
  postToParent({ type: 'daas:close' });
});
$('#stop').addEventListener('click', () => {
  if (activeAbortController) activeAbortController.abort();
});

async function applySpaceChange(nextSpace, forceReboot = false) {
  const spaceChanged = Boolean(nextSpace && nextSpace !== state.space);
  if (spaceChanged) {
    state.space = nextSpace;
    renderSpaceBadge();
    fresh();
  }
  if (spaceChanged || forceReboot) {
    await boot();
  }
}

async function syncFromCookies() {
  if (booting) return;
  const cookieSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace;
  const cookieToken = getCookie(COOKIE_NAME) || state.injectedToken;
  const tokenChanged = cookieToken !== state.lastCookieToken;
  const spaceChanged = Boolean(cookieSpace && cookieSpace !== state.space);
  if (tokenChanged || spaceChanged) {
    state.lastCookieToken = cookieToken;
    await applySpaceChange(cookieSpace || state.space, tokenChanged);
  }
}

window.addEventListener('focus', () => { void syncFromCookies(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void syncFromCookies();
});
// Lightweight in-memory Cookie watcher (0 network cost unless spaceId / id_token actually changed)
setInterval(() => { void syncFromCookies(); }, 1000);

window.addEventListener('message', async e => {
  if (!ALLOWED_PARENT_ORIGINS.has(e.origin)) return;
  state.parentOrigin = e.origin;
  const { type, payload } = e.data || {};
  if (type === 'daas:embed') {
    state.embedded = Boolean(payload?.embedded);
    render();
  } else if (type === 'daas:auth' && payload) {
    const nextToken = typeof payload.token === 'string' ? payload.token : '';
    const nextSpace = typeof payload.spaceId === 'string' ? payload.spaceId : '';
    const tokenChanged = nextToken !== state.injectedToken;
    const spaceChanged = Boolean(nextSpace && nextSpace !== state.space);
    const firstAuth = !state.authReceived;
    state.authReceived = true;
    state.injectedToken = nextToken;
    if (nextSpace) state.injectedSpace = nextSpace;
    if (firstAuth && !state.bootstrap) {
      if (nextSpace) state.space = nextSpace;
      await boot();
    } else if (tokenChanged || spaceChanged) {
      await applySpaceChange(nextSpace || state.space, tokenChanged);
    }
  } else if (type === 'daas:context' && payload) {
    const incomingSpace = getCookie(SPACE_HEADER_NAME) || (payload.spaceId ? String(payload.spaceId) : '') || state.injectedSpace;
    if (incomingSpace && incomingSpace !== state.space) {
      await applySpaceChange(incomingSpace, false);
    }
    if (payload.contextDisabled) {
      state.pageContext = null;
    } else {
      const { contextDisabled: _ignored, ...clean } = payload;
      state.pageContext = clean;
      state.contextDismissed = false;
    }
    renderContextBar();
  } else if (type === 'daas:prefill' && payload?.prompt) {
    await syncFromCookies();
    $('#prompt').value = String(payload.prompt);
    $('#prompt').focus();
    if (payload.autoSend) await send();
  }
});

async function boot() {
  if (booting) return;
  booting = true;
  try {
    const cookieSpace = getCookie(SPACE_HEADER_NAME) || state.injectedSpace;
    state.lastCookieToken = getCookie(COOKIE_NAME) || state.injectedToken;
    if (cookieSpace) state.space = cookieSpace;

    state.bootstrap = await apiJson('/api/bootstrap');
    const spaces = state.bootstrap.user.spaces || [];
    const preferred = cookieSpace || state.space || state.bootstrap.user.currentSpaceId || spaces[0]?.id || '101';
    state.space = preferred;
    renderSpaceBadge();

    $('#user-info').textContent = state.bootstrap.user.name;
    const envBadge = $('#environment');
    if (state.bootstrap.demo) {
      envBadge.hidden = false;
      envBadge.className = 'badge';
      envBadge.textContent = '固定演示';
    } else if (state.bootstrap.mockPlatform) {
      envBadge.hidden = false;
      envBadge.className = 'badge live';
      envBadge.textContent = '真实模型';
    } else {
      envBadge.hidden = true;
    }
    render();
  } catch (e) {
    state.bootstrap = null;
    renderSpaceBadge();
    $('#user-info').textContent = '未登录或无当前空间权限';
    toast(e.message);
    render();
  } finally {
    booting = false;
  }
}

state.sessions = loadLocalSessions();
renderSuggestions();
render();
const waitCrossOriginAuth = window.parent !== window && RUNTIME_CFG.embedOrigins.length > 0 && !getCookie(COOKIE_NAME);
if (window.parent !== window) {
  postToParent({ type: 'daas:ready' });
}
if (waitCrossOriginAuth) {
  setTimeout(() => {
    if (!state.authReceived && !state.bootstrap && !booting) void boot();
  }, 350);
} else {
  void boot();
}
