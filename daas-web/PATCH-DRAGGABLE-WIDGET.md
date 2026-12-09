# 改动指导：悬浮球右侧居中 + 悬浮球/聊天窗支持自由拖动

> **给内网 AI 的执行说明**：本改动**仅修改 1 个文件**：`daas-web/public/loader.js`（不涉及后端、不涉及 Vue2 宿主、不涉及 `app.js` / `index.html`）。请严格保留 `loader.js` 中现有的上下文同步、报错监听（`daas-agent:error`）、Cookie 读取等业务逻辑，仅按以下 6 处做精确改动。

---

## 改动目标

1. **悬浮球（`.fab`）**：
   - 初始位置从右下角改为**右侧垂直居中**（`right: 20px; top: calc(50% - 23px);`，不用 `translateY(-50%)` 防止拖动时跳动）。
   - 支持鼠标/触控按住拖动到视口任意位置（8px 边距防越界）；移动距离 `< 5px` 判定为正常点击打开窗口，`>= 5px` 判定为拖动不误触打开。
   - 松手自动保存位置到 `localStorage`（key: `daas_agent_fab_pos_v1`），刷新页面与窗口缩放时自动恢复并防越界。
2. **展开后的聊天窗（`.drawer`）**：
   - 默认仍停靠在右侧；在窗口最顶部（`iframe` 上方）新增一条 14px 高的细拖动手柄 `.drag-bar`（中间带小横条指示器）。
   - 按住 `.drag-bar` 可将聊天窗转为悬浮态自由拖动位置，拖动时禁用 `iframe` 指针事件（`frame.style.pointerEvents = 'none'`）与过渡动画（`.dragging`）防止卡顿或丢事件；松手保存位置到 `localStorage`（key: `daas_agent_drawer_pos_v1`）。
   - **双击 `.drag-bar`** 一键恢复默认右侧停靠并清除已保存坐标（同时在 `window.DaasAgent` 上暴露 `resetPosition`）。
   - 左侧边缘拖拽调宽（`.resizer`）与宽屏切换（`daas:toggle-wide`）同时兼容停靠态与悬浮态。
   - 移动端（`max-width: 640px`）自动铺满全屏并隐藏 `.drag-bar`。

---

## 精确改动步骤（文件：`daas-web/public/loader.js`）

### 第 1 处：修改 `.fab` 初始位置并新增 `.fab.dragging` 样式

在 `style.textContent` 中，将 `.fab` 的定位由：
```css
    .fab {
      position: fixed;
      right: 24px;
      bottom: 28px;
      z-index: 2147483000;
```
改为：
```css
    .fab {
      position: fixed;
      right: 20px;
      top: calc(50% - 23px);
      z-index: 2147483000;
```

并在 `.fab:hover { ... }` 之后、`.fab.hidden { display: none; }` 之前，新增：
```css
    .fab.dragging {
      transition: none;
      cursor: grabbing;
      transform: none;
      box-shadow: 0 18px 40px rgba(37, 99, 235, 0.46), 0 6px 14px rgba(15, 23, 42, 0.22);
    }
```

---

### 第 2 处：新增 `.drawer.floating`、`.drawer.dragging`、`.drag-bar` 样式并更新移动端媒体查询

在 `.drawer.open { ... }` 之后、`.drawer.wide { ... }` 之前，新增：
```css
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
```

在 `.drawer.wide { ... }` 之后、`.resizer {` 之前，新增：
```css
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
```

将 `@media (max-width: 640px)` 块替换为：
```css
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
```

---

### 第 3 处：在 `.drawer` DOM 中插入顶部拖动手柄 `.drag-bar`

在创建 `drawer` 后、`resizer` 之前加入：
```js
  const dragBar = document.createElement('div');
  dragBar.className = 'drag-bar';
  dragBar.title = '按住拖动窗口位置（双击恢复右侧停靠）';
  drawer.appendChild(dragBar);
```

---

### 第 4 处：替换原有的点击监听与左边缘调宽逻辑，加入完整拖动与位置持久化逻辑

找到原先的这段代码：
```js
  fab.addEventListener('click', () => openDrawer());

  let dragging = false;
  resizer.addEventListener('mousedown', e => {
    dragging = true;
    drawer.classList.remove('wide');
    frame.style.pointerEvents = 'none';
    e.preventDefault();
  });
  window.addEventListener('mousemove', e => {
    if (!dragging) return;
    const w = Math.min(920, Math.max(380, window.innerWidth - e.clientX - 12));
    drawer.style.setProperty('--drawer-w', `${w}px`);
  });
  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    if (frame) frame.style.pointerEvents = '';
  });
```

将其完整替换为：
```js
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
```

---

### 第 5 处：宽屏切换防越界 & 暴露 `resetPosition`

在 `daas:toggle-wide` 分支中，切换宽屏后若处于悬浮态，重新钳制一次位置防超出视口：
```js
    } else if (e.data?.type === 'daas:toggle-wide') {
      const isWide = drawer.classList.toggle('wide');
      if (drawer.classList.contains('floating')) {
        applyDrawerPos(parseFloat(drawer.style.left || '12'), parseFloat(drawer.style.top || '12'));
      }
      postToIframe('daas:embed', { embedded: true, wide: isWide });
    }
```

在 `window.DaasAgent` 对象中补充 `resetPosition: resetDrawerPos,`：
```js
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
```

---

### 第 6 处：挂载后恢复上次位置

在末尾 `mount()` 函数中，`document.body.appendChild(host);` 之后调用恢复函数：
```js
  const mount = () => {
    document.body.appendChild(host);
    restoreFabPos();
    restoreDrawerPos();
    if (autoOpen) setTimeout(() => openDrawer(), 120);
  };
```

---

## 改完后的验收命令与自检项

1. 语法与项目检查：
   ```sh
   node --check daas-web/public/loader.js
   npm run check
   ```
2. 浏览器功能核对：
   - 首次打开页面（清空 `localStorage` 中的 `daas_agent_fab_pos_v1`），悬浮球位于**右侧垂直居中**；
   - 按住悬浮球拖动不触发打开，松手后刷新页面仍保持在拖动位置；单击悬浮球正常展开聊天窗；
   - 展开后按住顶部细手柄 `.drag-bar` 可拖动整个聊天窗，拖动顺畅且不会滑入 `iframe` 丢焦点；
   - 悬浮态下左边缘调宽、点击宽屏按钮、缩放浏览器窗口均不越界；
   - 双击顶部 `.drag-bar` 恢复默认右侧停靠。
