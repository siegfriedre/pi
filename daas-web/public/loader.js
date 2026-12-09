(() => {
  if (window.__DAAS_AGENT_MOUNTED__) return;
  window.__DAAS_AGENT_MOUNTED__ = true;

  const cfg = typeof __DAAS_LOADER_CONFIG__ === 'object' && __DAAS_LOADER_CONFIG__
    ? __DAAS_LOADER_CONFIG__
    : { basePath: '/agent', enablePageContext: true };

  const scriptTag = document.currentScript;
  let contextEnabled = cfg.enablePageContext !== false && scriptTag?.dataset?.context !== 'false';
  const autoOpen = scriptTag?.dataset?.autoOpen === 'true';
  const cookieName = String(cfg.cookieName || 'id_token');
  const spaceHeaderName = String(cfg.spaceHeaderName || 'spaceId');
  const fallbackBasePath = (cfg.basePath || '').replace(/\/$/, '');

  function resolveAgentEndpoint() {
    if (scriptTag?.src) {
      try {
        const parsed = new URL(scriptTag.src, window.location.href);
        const dir = parsed.pathname.replace(/\/loader\.js$/i, '').replace(/\/$/, '');
        return { origin: parsed.origin, iframeSrc: `${parsed.origin}${dir}/` };
      } catch {}
    }
    const fallbackOrigin = typeof cfg.agentOrigin === 'string' && cfg.agentOrigin
      ? cfg.agentOrigin.replace(/\/$/, '')
      : window.location.origin;
    return { origin: fallbackOrigin, iframeSrc: `${fallbackOrigin}${fallbackBasePath || ''}/` };
  }

  const endpoint = resolveAgentEndpoint();
  const iframeSrc = endpoint.iframeSrc;
  const targetOrigin = endpoint.origin;
  const isCrossOrigin = targetOrigin !== window.location.origin;

  const host = document.createElement('div');
  host.id = 'daas-agent-host';
  const shadow = host.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    .fab {
      position: fixed;
      right: 20px;
      top: calc(50% - 23px);
      z-index: 2147483000;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      height: 46px;
      padding: 0 18px 0 14px;
      border-radius: 999px;
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: linear-gradient(135deg, #1e3a8a 0%, #2563eb 55%, #0d9488 100%);
      color: #ffffff;
      font: 600 13.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      box-shadow: 0 12px 30px rgba(37, 99, 235, 0.34), 0 2px 6px rgba(15, 23, 42, 0.16);
      cursor: pointer;
      transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.2s ease;
      user-select: none;
    }
    .fab:hover {
      transform: translateY(-3px);
      box-shadow: 0 16px 36px rgba(37, 99, 235, 0.42), 0 4px 10px rgba(15, 23, 42, 0.2);
    }
    .fab.dragging {
      transition: none;
      cursor: grabbing;
      transform: none;
      box-shadow: 0 18px 40px rgba(37, 99, 235, 0.46), 0 6px 14px rgba(15, 23, 42, 0.22);
    }
    .fab.hidden { display: none; }
    .fab-icon {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      background: rgba(255, 255, 255, 0.18);
      display: grid;
      place-items: center;
    }
    .fab-icon svg { width: 14px; height: 14px; fill: currentColor; }
    .fab-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #34d399;
      box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.25);
    }
    .drawer {
      position: fixed;
      top: 12px;
      right: 12px;
      bottom: 12px;
      width: var(--drawer-w, 460px);
      max-width: calc(100vw - 24px);
      z-index: 2147483001;
      background: #ffffff;
      border: 1px solid rgba(15, 23, 42, 0.1);
      border-radius: 16px;
      overflow: hidden;
      box-shadow: -16px 0 48px rgba(15, 23, 42, 0.16), 0 8px 24px rgba(15, 23, 42, 0.08);
      display: flex;
      flex-direction: column;
      transform: translateX(calc(100% + 28px));
      opacity: 0;
      pointer-events: none;
      transition: transform 0.26s cubic-bezier(0.22, 1, 0.36, 1), opacity 0.2s ease, width 0.2s ease;
    }
    .drawer.open {
      transform: translateX(0);
      opacity: 1;
      pointer-events: auto;
    }
    .drawer.floating {
      right: auto;
      bottom: auto;
      height: var(--drawer-h, min(780px, calc(100vh - 24px)));
      transform: translateY(12px) scale(0.985);
    }
    .drawer.floating.open {
      transform: none;
    }
    .drawer.dragging {
      transition: none !important;
      user-select: none;
    }
    .drawer.wide {
      width: min(880px, calc(100vw - 24px));
    }
    .drag-bar {
      height: 14px;
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #f8fafc;
      border-bottom: 1px solid rgba(15, 23, 42, 0.06);
      cursor: grab;
      user-select: none;
      touch-action: none;
    }
    .drag-bar::after {
      content: "";
      width: 40px;
      height: 4px;
      border-radius: 99px;
      background: rgba(100, 116, 139, 0.32);
      transition: background 0.15s, width 0.15s;
    }
    .drag-bar:hover::after {
      background: rgba(37, 99, 235, 0.55);
      width: 52px;
    }
    .drawer.dragging .drag-bar {
      cursor: grabbing;
    }
    .resizer {
      position: absolute;
      left: 0;
      top: 0;
      bottom: 0;
      width: 7px;
      cursor: ew-resize;
      z-index: 10;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    .resizer::after {
      content: "";
      width: 3px;
      height: 36px;
      border-radius: 99px;
      background: transparent;
      transition: background 0.15s;
    }
    .resizer:hover::after {
      background: rgba(37, 99, 235, 0.45);
    }
    iframe {
      flex: 1;
      width: 100%;
      height: 100%;
      border: 0;
      background: #f8fafc;
      display: block;
    }
    @media (max-width: 640px) {
      .drawer, .drawer.floating {
        top: 0 !important;
        left: 0 !important;
        right: 0 !important;
        bottom: 0 !important;
        height: 100vh !important;
        max-width: 100vw;
        width: 100vw !important;
        border-radius: 0;
      }
      .drag-bar { display: none; }
    }
  `;

  const fab = document.createElement('button');
  fab.className = 'fab';
  fab.type = 'button';
  fab.setAttribute('aria-label', '打开 DaaS 智能助手');
  fab.innerHTML = `
    <span class="fab-icon">
      <svg viewBox="0 0 24 24"><path d="M12 2L14.6 8.4L21 11L14.6 13.6L12 20L9.4 13.6L3 11L9.4 8.4L12 2Z"/></svg>
    </span>
    <span>DaaS 助手</span>
    <span class="fab-dot"></span>
  `;

  const drawer = document.createElement('section');
  drawer.className = 'drawer';
  drawer.setAttribute('aria-label', 'DaaS 智能助手侧边窗');

  const dragBar = document.createElement('div');
  dragBar.className = 'drag-bar';
  dragBar.title = '按住拖动窗口位置（双击恢复右侧停靠）';
  drawer.appendChild(dragBar);

  const resizer = document.createElement('div');
  resizer.className = 'resizer';
  resizer.title = '拖拽调整悬浮窗宽度';
  drawer.appendChild(resizer);

  shadow.append(style, fab, drawer);

  let frame = null;
  let frameReady = false;
  let pendingPrompt = null;
  let lastExtraError = null;
  /** Ring buffer of up to 3 recent API errors reported via optional `daas-agent:error` event (5-min TTL). */
  const recentErrors = [];
  const ERROR_TTL_MS = 5 * 60 * 1000;

  function cleanErrorUrl(rawUrl) {
    if (!rawUrl) return undefined;
    const str = String(rawUrl).trim();
    if (!str) return undefined;
    try {
      const parsed = new URL(str, window.location.origin);
      // Strip query string to avoid leaking tokens/secrets in query parameters
      return parsed.pathname.slice(0, 240);
    } catch {
      return str.split('?')[0].slice(0, 240);
    }
  }

  function recordHostError(detail) {
    try {
      if (!detail || typeof detail !== 'object') return;
      const nowMs = Date.now();
      const entry = {
        ...(detail.method ? { method: String(detail.method).toUpperCase().slice(0, 16) } : {}),
        ...(cleanErrorUrl(detail.url) ? { url: cleanErrorUrl(detail.url) } : {}),
        ...(Number.isInteger(Number(detail.status)) && Number(detail.status) >= 0 && Number(detail.status) <= 999
          ? { status: Number(detail.status) }
          : {}),
        ...(detail.code !== undefined && detail.code !== null && String(detail.code).trim()
          ? { code: String(detail.code).trim().slice(0, 80) }
          : {}),
        ...(detail.message || detail.msg
          ? { message: String(detail.message || detail.msg).trim().slice(0, 240) }
          : {}),
        ...(detail.traceId ? { traceId: String(detail.traceId).trim().slice(0, 120) } : {}),
        time: new Date(nowMs).toISOString(),
        _ts: nowMs,
      };
      if (!entry.url && !entry.code && !entry.message && !entry.traceId) return;
      const top = recentErrors[0];
      if (top && top.url === entry.url && top.code === entry.code && top.traceId === entry.traceId && nowMs - top._ts < 2000) {
        return;
      }
      recentErrors.unshift(entry);
      if (recentErrors.length > 3) recentErrors.length = 3;
      syncContext();
    } catch {
      // Never affect host page
    }
  }

  function activeRecentErrors() {
    const cutoff = Date.now() - ERROR_TTL_MS;
    while (recentErrors.length && recentErrors[recentErrors.length - 1]._ts < cutoff) {
      recentErrors.pop();
    }
    return recentErrors.map(({ _ts, ...clean }) => clean);
  }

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

  function parseHostContext() {
    const cookieSpace = getCookie(spaceHeaderName);
    const spaceId = cookieSpace || (window.__DAAS_SPACE_ID__ ? String(window.__DAAS_SPACE_ID__) : undefined);
    if (!contextEnabled) {
      return { spaceId, contextDisabled: true };
    }
    const rawHash = window.location.hash || '';
    const full = `${window.location.pathname}${window.location.search}${rawHash}`;
    const qIdx = rawHash.indexOf('?');
    const params = new URLSearchParams(qIdx >= 0 ? rawHash.slice(qIdx + 1) : window.location.search);
    const lower = full.toLowerCase();
    const moduleName = lower.includes('ops') || lower.includes('log')
      ? 'ops'
      : lower.includes('dev') || lower.includes('edit')
        ? 'dev'
        : lower.includes('stat') || lower.includes('dashboard')
          ? 'stats'
          : undefined;
    const errors = activeRecentErrors();
    const latestErr = errors[0];
    return {
      spaceId: spaceId || params.get('spaceId') || undefined,
      url: full.slice(0, 300),
      title: (document.title || '').slice(0, 120),
      module: moduleName,
      apiId: params.get('apiId') || undefined,
      datasourceId: params.get('datasourceId') || undefined,
      traceId: lastExtraError?.traceId || params.get('traceId') || latestErr?.traceId || undefined,
      errorCode: lastExtraError?.errorCode || params.get('errorCode') || latestErr?.code || undefined,
      errorMessage: lastExtraError?.errorMessage || latestErr?.message || undefined,
      ...(errors.length ? { recentErrors: errors } : {}),
    };
  }

  function postToIframe(type, payload) {
    if (!frame || !frame.contentWindow || !frameReady) return;
    frame.contentWindow.postMessage({ type, payload }, targetOrigin);
  }

  let lastSentToken = '';
  let lastSentSpace = '';

  function syncAuth(force = false) {
    if (!isCrossOrigin || !frameReady) return;
    const token = getCookie(cookieName);
    const spaceId = getCookie(spaceHeaderName) || (window.__DAAS_SPACE_ID__ ? String(window.__DAAS_SPACE_ID__) : '');
    if (force || token !== lastSentToken || spaceId !== lastSentSpace) {
      lastSentToken = token;
      lastSentSpace = spaceId;
      postToIframe('daas:auth', { token, spaceId });
    }
  }

  function syncContext() {
    postToIframe('daas:context', parseHostContext());
  }

  function ensureFrame() {
    if (frame) return;
    frame = document.createElement('iframe');
    frame.src = iframeSrc;
    frame.title = 'DaaS Agent';
    frame.addEventListener('load', () => {
      frameReady = true;
      postToIframe('daas:embed', { embedded: true, wide: drawer.classList.contains('wide') });
      syncAuth(true);
      syncContext();
      if (pendingPrompt) {
        postToIframe('daas:prefill', pendingPrompt);
        pendingPrompt = null;
      }
    });
    drawer.appendChild(frame);
  }

  function openDrawer(options) {
    ensureFrame();
    drawer.classList.add('open');
    fab.classList.add('hidden');
    if (options && typeof options === 'object') {
      if (options.traceId || options.errorCode || options.errorMessage) {
        lastExtraError = {
          traceId: options.traceId,
          errorCode: options.errorCode,
          errorMessage: options.errorMessage,
        };
      }
      syncContext();
      if (options.prompt) {
        if (frameReady) postToIframe('daas:prefill', { prompt: options.prompt, autoSend: Boolean(options.autoSend) });
        else pendingPrompt = { prompt: options.prompt, autoSend: Boolean(options.autoSend) };
      }
    } else {
      syncContext();
    }
  }

  function closeDrawer() {
    drawer.classList.remove('open');
    fab.classList.remove('hidden');
  }

  const FAB_POS_KEY = 'daas_agent_fab_pos_v1';
  const DRAWER_POS_KEY = 'daas_agent_drawer_pos_v1';

  function clampFabPos(left, top) {
    const rect = fab.getBoundingClientRect();
    const w = rect.width || 136;
    const h = rect.height || 46;
    return {
      left: Math.min(Math.max(8, left), Math.max(8, window.innerWidth - w - 8)),
      top: Math.min(Math.max(8, top), Math.max(8, window.innerHeight - h - 8)),
    };
  }

  function applyFabPos(left, top) {
    const p = clampFabPos(left, top);
    fab.style.left = `${p.left}px`;
    fab.style.top = `${p.top}px`;
    fab.style.right = 'auto';
    fab.style.bottom = 'auto';
    return p;
  }

  function restoreFabPos() {
    try {
      const saved = JSON.parse(localStorage.getItem(FAB_POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        applyFabPos(saved.left, saved.top);
      }
    } catch {}
  }

  function clampDrawerPos(left, top, widthOverride) {
    const rect = drawer.getBoundingClientRect();
    const w = widthOverride || rect.width || 460;
    const h = rect.height || Math.min(780, window.innerHeight - 24);
    const maxLeft = Math.max(8, window.innerWidth - w - 8);
    const maxTop = Math.max(8, window.innerHeight - Math.min(h, window.innerHeight - 16) - 8);
    return {
      left: Math.min(Math.max(8, left), maxLeft),
      top: Math.min(Math.max(8, top), maxTop),
    };
  }

  function applyDrawerPos(left, top, widthOverride) {
    drawer.classList.add('floating');
    const p = clampDrawerPos(left, top, widthOverride);
    drawer.style.left = `${p.left}px`;
    drawer.style.top = `${p.top}px`;
    return p;
  }

  function resetDrawerPos() {
    drawer.classList.remove('floating');
    drawer.style.left = '';
    drawer.style.top = '';
    try { localStorage.removeItem(DRAWER_POS_KEY); } catch {}
  }

  function restoreDrawerPos() {
    if (window.innerWidth <= 640) return;
    try {
      const saved = JSON.parse(localStorage.getItem(DRAWER_POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
        applyDrawerPos(saved.left, saved.top);
      }
    } catch {}
  }

  // 1) Floating button (.fab) drag vs click
  let fabDrag = null;
  fab.style.touchAction = 'none';
  fab.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const rect = fab.getBoundingClientRect();
    fabDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: rect.left,
      originTop: rect.top,
      moved: false,
    };
    try { fab.setPointerCapture(e.pointerId); } catch {}
  });
  fab.addEventListener('pointermove', e => {
    if (!fabDrag || e.pointerId !== fabDrag.pointerId) return;
    const dx = e.clientX - fabDrag.startX;
    const dy = e.clientY - fabDrag.startY;
    if (!fabDrag.moved && Math.hypot(dx, dy) >= 5) {
      fabDrag.moved = true;
      fab.classList.add('dragging');
    }
    if (fabDrag.moved) {
      applyFabPos(fabDrag.originLeft + dx, fabDrag.originTop + dy);
    }
  });
  function endFabDrag(e, cancelled = false) {
    if (!fabDrag || e.pointerId !== fabDrag.pointerId) return;
    const wasMoved = fabDrag.moved;
    try { fab.releasePointerCapture(e.pointerId); } catch {}
    fab.classList.remove('dragging');
    fabDrag = null;
    if (cancelled) return;
    if (wasMoved) {
      const rect = fab.getBoundingClientRect();
      try { localStorage.setItem(FAB_POS_KEY, JSON.stringify({ left: rect.left, top: rect.top })); } catch {}
    } else {
      openDrawer();
    }
  }
  fab.addEventListener('pointerup', e => endFabDrag(e, false));
  fab.addEventListener('pointercancel', e => endFabDrag(e, true));

  // 2) Opened drawer (.drawer) drag via top handle bar (double-click to re-dock right)
  let drawerDrag = null;
  dragBar.addEventListener('dblclick', () => resetDrawerPos());
  dragBar.addEventListener('pointerdown', e => {
    if (e.button !== 0 || window.innerWidth <= 640) return;
    const rect = drawer.getBoundingClientRect();
    drawerDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originLeft: rect.left,
      originTop: rect.top,
      width: rect.width,
    };
    drawer.classList.add('dragging');
    if (frame) frame.style.pointerEvents = 'none';
    try { dragBar.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  dragBar.addEventListener('pointermove', e => {
    if (!drawerDrag || e.pointerId !== drawerDrag.pointerId) return;
    const dx = e.clientX - drawerDrag.startX;
    const dy = e.clientY - drawerDrag.startY;
    applyDrawerPos(drawerDrag.originLeft + dx, drawerDrag.originTop + dy, drawerDrag.width);
  });
  function endDrawerDrag(e) {
    if (!drawerDrag || e.pointerId !== drawerDrag.pointerId) return;
    try { dragBar.releasePointerCapture(e.pointerId); } catch {}
    drawer.classList.remove('dragging');
    if (frame) frame.style.pointerEvents = '';
    drawerDrag = null;
    if (drawer.classList.contains('floating')) {
      const rect = drawer.getBoundingClientRect();
      try { localStorage.setItem(DRAWER_POS_KEY, JSON.stringify({ left: rect.left, top: rect.top })); } catch {}
    }
  }
  dragBar.addEventListener('pointerup', endDrawerDrag);
  dragBar.addEventListener('pointercancel', endDrawerDrag);

  // 3) Left-edge width resizer (works in both right-docked and floating modes)
  let resizeDrag = null;
  resizer.addEventListener('mousedown', e => {
    const rect = drawer.getBoundingClientRect();
    resizeDrag = {
      floating: drawer.classList.contains('floating'),
      rightEdge: rect.right,
      top: rect.top,
    };
    drawer.classList.remove('wide');
    drawer.classList.add('dragging');
    if (frame) frame.style.pointerEvents = 'none';
    e.preventDefault();
  });
  window.addEventListener('mousemove', e => {
    if (!resizeDrag) return;
    if (resizeDrag.floating) {
      const maxW = Math.min(920, resizeDrag.rightEdge - 8);
      const w = Math.min(maxW, Math.max(380, resizeDrag.rightEdge - e.clientX));
      drawer.style.setProperty('--drawer-w', `${w}px`);
      drawer.style.left = `${resizeDrag.rightEdge - w}px`;
    } else {
      const w = Math.min(920, Math.max(380, window.innerWidth - e.clientX - 12));
      drawer.style.setProperty('--drawer-w', `${w}px`);
    }
  });
  window.addEventListener('mouseup', () => {
    if (!resizeDrag) return;
    const wasFloating = resizeDrag.floating;
    resizeDrag = null;
    drawer.classList.remove('dragging');
    if (frame) frame.style.pointerEvents = '';
    if (wasFloating) {
      const rect = drawer.getBoundingClientRect();
      try { localStorage.setItem(DRAWER_POS_KEY, JSON.stringify({ left: rect.left, top: rect.top })); } catch {}
    }
  });

  window.addEventListener('resize', () => {
    if (fab.style.left) applyFabPos(parseFloat(fab.style.left), parseFloat(fab.style.top));
    if (drawer.classList.contains('floating') && window.innerWidth > 640) {
      applyDrawerPos(parseFloat(drawer.style.left || '12'), parseFloat(drawer.style.top || '12'));
    }
  });

  window.addEventListener('daas-agent:space', e => {
    if (e?.detail?.spaceId) window.__DAAS_SPACE_ID__ = String(e.detail.spaceId);
    syncAuth(false);
    syncContext();
  });
  window.addEventListener('daas-agent:error', e => recordHostError(e?.detail));
  window.addEventListener('daas-agent:open', e => openDrawer(e?.detail || {}));
  window.addEventListener('hashchange', () => { lastExtraError = null; syncContext(); });
  window.addEventListener('popstate', () => { lastExtraError = null; syncContext(); });
  if (isCrossOrigin) {
    window.addEventListener('focus', () => syncAuth(false));
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncAuth(false); });
    setInterval(() => syncAuth(false), 1000);
  }
  window.addEventListener('message', e => {
    if (e.origin !== targetOrigin) return;
    if (e.data?.type === 'daas:ready') {
      frameReady = true;
      postToIframe('daas:embed', { embedded: true, wide: drawer.classList.contains('wide') });
      syncAuth(true);
      syncContext();
    } else if (e.data?.type === 'daas:close') {
      closeDrawer();
    } else if (e.data?.type === 'daas:toggle-wide') {
      const isWide = drawer.classList.toggle('wide');
      if (drawer.classList.contains('floating')) {
        applyDrawerPos(parseFloat(drawer.style.left || '12'), parseFloat(drawer.style.top || '12'));
      }
      postToIframe('daas:embed', { embedded: true, wide: isWide });
    }
  });

  window.DaasAgent = {
    open: openDrawer,
    close: closeDrawer,
    resetPosition: resetDrawerPos,
    reportError: recordHostError,
    setContextEnabled(enabled) {
      contextEnabled = Boolean(enabled);
      syncContext();
    },
  };

  const mount = () => {
    document.body.appendChild(host);
    restoreFabPos();
    restoreDrawerPos();
    if (autoOpen) setTimeout(() => openDrawer(), 120);
  };
  if (document.body) mount();
  else window.addEventListener('DOMContentLoaded', mount);
})();
