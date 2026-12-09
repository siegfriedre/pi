# 改动指导：聊天窗支持 Markdown 表格（含引用块与分隔线）安全渲染

> **给内网 AI 的执行说明**：
> - 本改动**仅修改 2 个纯前端文件**：`daas-web/public/app.js` 与 `daas-web/public/styles.css`；
> - **零第三方依赖、零 `innerHTML`、零 XSS 风险**（所有表格节点均使用 `document.createElement` + `textContent` 构建，不要引入 `marked` 等外部包）；
> - 请严格按下方「**修改前（原文定位）** → **修改后（完整替换）**」做精确替换，不要改动文件其他部分。

---

## 改动目标

1. 在助手消息气泡中支持 **GFM Markdown 表格**（`| 列1 | 列2 |` + `| --- | :---: | ---: |`）：
   - 支持左/中/右对齐（`:---` / `:---:` / `---:`）；
   - 正确处理单元格内的行内代码（如 `` `a | b` `` 中的竖线不会被误拆列）与转义竖线 `\|`；
   - 单元格内继续支持 `` `行内代码` `` 与 `**加粗**`；
   - 外层包裹 `.md-table-wrap`（`overflow-x: auto`），在窄侧边栏中可横向滚动、不撑破气泡；
   - 流式输出（SSE）过程中逐行平滑渲染。
2. 顺带支持 **引用块（`> ...`）** 与 **水平分隔线（`---` / `***` / `___`）**。

---

## 改动 1：`daas-web/public/app.js`

### 定位方法
在 `daas-web/public/app.js` 中找到 `function renderMarkdownProse(container, chunkText)`（紧跟在 `appendInlineMarkdown` 函数之后、`renderFormattedText` 函数之前）。

### 修改前（查找原文）
```js
function renderMarkdownProse(container, chunkText) {
  const lines = chunkText.split(/\r?\n/);
  let listNode = null;
  let listType = null;

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      listNode = null;
      listType = null;
      continue;
    }
    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      listNode = null;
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
    const p = el('p', 'md-p');
    appendInlineMarkdown(p, line);
    container.append(p);
  }
}
```

### 修改后（完整替换为以下全部代码）
```js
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
```

---

## 改动 2：`daas-web/public/styles.css`

### 定位方法
在 `daas-web/public/styles.css` 中找到 `.inline-code { ... }` 样式块（位于 `/* Rich Markdown Formatting inside Assistant Bubbles */` 注释下方、`.code-block` 之前）。

### 修改前（查找原文）
```css
.inline-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  background: #f1f5f9;
  color: #0f172a;
  border: 1px solid #e2e8f0;
  padding: 1px 5px;
  border-radius: 5px;
}
```

### 修改后（完整替换为以下全部代码）
```css
.inline-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  background: #f1f5f9;
  color: #0f172a;
  border: 1px solid #e2e8f0;
  padding: 1px 5px;
  border-radius: 5px;
}
.md-table-wrap {
  margin: 10px 0;
  overflow-x: auto;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: #ffffff;
}
.md-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  line-height: 1.55;
}
.md-table th,
.md-table td {
  padding: 7px 10px;
  border-bottom: 1px solid var(--line);
  border-right: 1px solid #f1f5f9;
  text-align: left;
  vertical-align: top;
  word-break: break-word;
}
.md-table th:last-child,
.md-table td:last-child { border-right: 0; }
.md-table tr:last-child td { border-bottom: 0; }
.md-table th {
  background: #f8fafc;
  color: #334155;
  font-weight: 600;
  white-space: nowrap;
}
.md-table tbody tr:nth-child(even) td { background: #fafcff; }
.md-table tbody tr:hover td { background: #eff6ff; }
.md-quote {
  margin: 8px 0;
  padding: 7px 12px;
  border-left: 3px solid var(--primary);
  background: #f8fafc;
  color: #475569;
  border-radius: 0 8px 8px 0;
}
.md-hr {
  border: 0;
  border-top: 1px solid var(--line);
  margin: 10px 0;
}
```

---

## 改完后的验收命令与自检项

1. 语法与项目检查：
   ```sh
   node --check daas-web/public/app.js
   npm run check
   ```
2. 浏览器功能核对：
   - 向助手提问：「用 Markdown 表格整理常见错误码 DAAS-4001、DAAS-4003、DAAS-5002 的含义与处理办法」，确认输出渲染为带表头浅底、细边框、单元格内 `` `代码` `` 与 **加粗** 正常的表格；
   - 窄屏抽屉下，多列表格应出现横向滚动条，不会撑破聊天气泡；
   - `> 引用块` 左侧有蓝色竖条，`---` 渲染为细分隔线；
   - 若表格单元格含 `<script>alert(1)</script>` 文本，必须以纯文本展示、不可执行脚本。
