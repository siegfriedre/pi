import { AppError, brand, escapeHtml } from '../../server/safety.ts';
import type { DataAnalyzeHandler } from '../../server/registry.ts';

export const analyzeData: DataAnalyzeHandler = async (args, ctx) => {
  const action = String(args.action);
  const source = ctx.getResult(String(args.resultId));

  if (action === 'aggregate') {
    const groupBy = String(args.groupBy ?? '').trim();
    const operation = String(args.operation ?? 'sum');
    const valueField = args.valueField ? String(args.valueField).trim() : '';
    if (!groupBy) throw new AppError('INVALID_ARGUMENTS', 'aggregate 操作需要指定 groupBy 分组字段。');
    if (operation !== 'count' && !valueField) {
      throw new AppError('INVALID_ARGUMENTS', `${operation} 汇总需要指定数值字段 valueField。`);
    }

    const groups = new Map<string, { sum: number; count: number; min: number; max: number }>();
    for (const row of source.rows) {
      const groupVal = row[groupBy];
      if (groupVal === undefined || !['string', 'number'].includes(typeof groupVal)) {
        throw new AppError('INVALID_FIELD', `分组字段 ${groupBy} 必须为文本或数值。`);
      }
      const key = String(groupVal);
      const item = groups.get(key) ?? { sum: 0, count: 0, min: Infinity, max: -Infinity };
      if (operation === 'count') {
        item.count++;
      } else {
        const num = row[valueField];
        if (typeof num !== 'number' || !Number.isFinite(num)) {
          throw new AppError('INVALID_FIELD', `数值字段 ${valueField} 包含非有限数值；不会静默丢弃异常行。`);
        }
        item.sum += num;
        item.count++;
        if (num < item.min) item.min = num;
        if (num > item.max) item.max = num;
      }
      groups.set(key, item);
    }

    const rows = [...groups.entries()].map(([group, g]) => {
      const value = operation === 'count'
        ? g.count
        : operation === 'average'
          ? Number((g.sum / g.count).toFixed(4))
          : operation === 'min'
            ? g.min
            : operation === 'max'
              ? g.max
              : Number(g.sum.toFixed(4));
      if (!Number.isFinite(value)) throw new AppError('NUMERIC_OVERFLOW', '汇总计算数值超出范围。');
      return { group, value, count: g.count };
    });

    const saved = ctx.addResult({
      title: `${source.title} · 按 ${groupBy} ${operation}`,
      rows,
      complete: source.complete,
      source: `${source.source} · ${operation}(${valueField || '*'}) by ${groupBy}`,
      demo: source.demo,
    });
    return { resultId: saved.id, rowCount: rows.length, complete: saved.complete, rows: rows.slice(0, 20) };
  }

  if (action === 'report') {
    const title = brand(String(args.title ?? `${source.title} 统计报告`));
    const chart = String(args.chart ?? 'bar');
    const fields = Object.keys(source.rows[0] ?? {}).slice(0, 12);
    const x = String(args.xField ?? fields[0] ?? '');
    const y = String(args.yField ?? fields[1] ?? '');
    const rows = source.rows.slice(0, 24);
    let graph = '';

    if (chart !== 'table' && rows.length) {
      if (rows.some(row => typeof row[y] !== 'number' || !Number.isFinite(row[y] as number) || row[x] === undefined)) {
        throw new AppError('INVALID_FIELD', `图表需要有效的横轴字段 (${x}) 与数值纵轴字段 (${y})。`);
      }
      const values = rows.map(row => row[y] as number);
      const lo = Math.min(0, ...values);
      const hi = Math.max(0, ...values);
      const range = hi - lo || 1;
      const width = 680;
      const step = 600 / rows.length;
      const base = 220 - ((0 - lo) / range) * 170;
      const points = values.map((v, i) => ({ x: 44 + i * step + step / 2, y: 220 - ((v - lo) / range) * 170 }));
      const shapes = chart === 'line'
        ? `<polyline fill="none" stroke="#2f6f55" stroke-width="3" points="${points.map(p => `${p.x},${p.y}`).join(' ')}"/><g>${points.map(p => `<circle cx="${p.x}" cy="${p.y}" r="4" fill="#2f6f55"/>`).join('')}</g>`
        : points.map(p => `<rect x="${p.x - step * 0.28}" y="${Math.min(base, p.y)}" width="${step * 0.56}" height="${Math.max(2, Math.abs(p.y - base))}" rx="4" fill="#2f6f55"/>`).join('');
      graph = `<svg viewBox="0 0 ${width} 265" role="img" aria-label="${escapeHtml(title)}"><line x1="36" y1="${base}" x2="652" y2="${base}" stroke="#d9e2dd"/>${shapes}${points.map((p, i) => `<text x="${p.x}" y="${Math.max(18, p.y - 8)}" text-anchor="middle" font-size="11" fill="#2b3a33">${escapeHtml(Number.isInteger(values[i]) ? String(values[i]) : values[i].toFixed(2))}</text><text x="${p.x}" y="246" text-anchor="middle" font-size="11" fill="#5e6e66">${escapeHtml(String(rows[i][x]).slice(0, 12))}</text>`).join('')}</svg>`;
    }

    const table = `<table><thead><tr>${fields.map(f => `<th>${escapeHtml(f)}</th>`).join('')}</tr></thead><tbody>${source.rows.slice(0, 200).map(row => `<tr>${fields.map(f => `<td>${escapeHtml(typeof row[f] === 'object' ? JSON.stringify(row[f]) : row[f] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · DaaS</title><style>body{font:13px/1.65 system-ui,-apple-system,sans-serif;color:#1f2d27;max-width:860px;margin:20px auto;padding:0 16px}h1{font-size:20px;margin:4px 0 6px}small{color:#687870}svg{width:100%;margin:16px 0;background:#fafcfb;border:1px solid #e6ede9;border-radius:10px;padding:8px}table{width:100%;border-collapse:collapse;display:block;overflow:auto;font-size:12px}th,td{text-align:left;padding:8px 12px;border-bottom:1px solid #e7eeea;white-space:nowrap}th{background:#f2f6f4;color:#485b51}.notice{padding:8px 12px;background:#f4f7f5;border-radius:8px;font-size:12px;color:#52635a}</style><header><small>DaaS Agent · 统计视图</small><h1>${escapeHtml(title)}</h1><small>${escapeHtml(source.source)}</small></header><p class="notice">${source.complete ? '完整结果集' : '部分采样数据'}（共 ${source.rows.length} 行）。</p>${graph}${table}</html>`;

    const artifact = ctx.addArtifact({ title, kind: 'report', html });
    return { artifactId: artifact.id, title: artifact.title, resultId: source.id, message: '统计图表卡片已内联生成，可直接在对话框预览或下载。' };
  }

  throw new AppError('INVALID_ARGUMENTS', `不支持的 data_analyze 操作：${action}`);
};
