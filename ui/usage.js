'use strict';
// Top-bar token counter and the temporary usage view. Reads the single
// usageOverview() snapshot (aggregate + per account + recent events +
// burn-rate warnings) so the counter and the view always agree.
(() => {
  const counter = document.getElementById('topbar-usage');
  const DAY = 24 * 3600000;
  let root = null;

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  function compact(tokens) {
    const n = Math.max(0, Math.round(tokens || 0));
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `${Math.round(n / 1000)}k`;
    return String(n);
  }

  function fmtTime(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function table(headers, rows, emptyText) {
    const wrap = el('div', 'usage-table-wrap');
    const t = el('table', 'usage-table');
    const head = el('tr');
    for (const header of headers) head.append(el('th', '', header));
    t.append(el('thead'));
    t.firstChild.append(head);
    const body = el('tbody');
    if (!rows.length) {
      const tr = el('tr');
      const td = el('td', 'usage-empty', emptyText);
      td.colSpan = headers.length;
      tr.append(td);
      body.append(tr);
    }
    for (const row of rows) {
      const tr = el('tr');
      for (const cell of row) {
        if (cell instanceof Node) {
          const td = el('td');
          td.append(cell);
          tr.append(td);
        } else {
          tr.append(el('td', '', String(cell)));
        }
      }
      body.append(tr);
    }
    t.append(body);
    wrap.append(t);
    return wrap;
  }

  function updateCounter(overview) {
    const s = overview?.summary;
    if (!s) return;
    const total = s.inputTokens + s.outputTokens;
    counter.textContent = compact(total);
    const warnings = overview.warnings || [];
    counter.classList.toggle('has-warning', warnings.length > 0);
    counter.title = `${total.toLocaleString()} tokens in the last 24h · ${s.requests} events · ${(overview.byAccount || []).length} accounts`
      + (warnings.length ? ` · ${warnings.length} burn-rate warning${warnings.length === 1 ? '' : 's'}` : '');
  }

  async function draw() {
    if (!root || window.shellViews.current() !== 'usage') return;
    const overview = await api.usageOverview();
    if (window.shellViews.current() !== 'usage') return;
    if (!overview || overview.error) {
      root.replaceChildren(el('h2', '', 'Usage'), el('p', 'home-summary', `Could not load usage: ${overview?.error || 'unknown error'}`));
      return;
    }
    const s = overview.summary;
    const points = await api.usageSparkline({ windowMs: DAY, buckets: 24 });
    if (window.shellViews.current() !== 'usage') return;

    const title = el('h2', '', 'Usage, last 24 hours');
    const warnings = overview.warnings || [];
    const warnBox = el('div', 'usage-warnings');
    warnBox.hidden = !warnings.length;
    for (const warning of warnings) {
      const scope = warning.accountName ? `“${warning.accountName}”` : 'Pool';
      warnBox.append(el('p', `usage-warning ${warning.level || 'warning'}`, `${scope}: ${warning.message}`));
    }

    const stats = el('dl');
    stats.className = 'usage-stats';
    const quotaText = overview.quotaTokens > 0
      ? `${(overview.quotaTokens / 1000).toFixed(0)}k / ${overview.quotaWindowHours}h`
      : 'Not set';
    for (const [label, value] of [
      ['Tokens, 24h', (s.inputTokens + s.outputTokens).toLocaleString()],
      ['Input tokens', s.inputTokens.toLocaleString()],
      ['Output tokens', s.outputTokens.toLocaleString()],
      ['Estimated cost', `$${s.costUsd.toFixed(4)}`],
      ['Events', s.requests],
      ['Events in last hour', s.requestsLastHour],
      ['Tokens per minute, last hour', s.tokensPerMin.toFixed(0)],
      ['Cost per minute, last hour', `$${s.costPerMin.toFixed(5)}`],
      ['Quota budget per account', quotaText],
    ]) {
      const item = el('div');
      item.append(el('dt', '', label), el('dd', '', value));
      stats.append(item);
    }

    const max = Math.max(1, ...points);
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'usage-spark');
    svg.setAttribute('viewBox', `0 0 ${points.length} 100`);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `Tokens per hour, peak ${max.toLocaleString()}`);
    points.forEach((value, i) => {
      const bar = document.createElementNS(NS, 'rect');
      const height = (value / max) * 100;
      for (const [k, v] of Object.entries({ x: i + 0.1, y: 100 - height, width: 0.8, height, fill: 'currentColor' })) bar.setAttribute(k, v);
      svg.append(bar);
    });

    const accountRows = (overview.byAccount || []).map((row) => {
      const quota = overview.quotaTokens > 0
        ? `${row.usagePct}% (${(row.tokensInWindow || 0).toLocaleString()})`
        : '—';
      const burn = row.hoursToExhaust === null || row.hoursToExhaust === undefined
        ? '—'
        : row.hoursToExhaust <= 0 ? 'used up' : `~${row.hoursToExhaust}h`;
      return [
        row.name || row.accountId,
        quota,
        row.requests,
        row.requestsLastHour,
        row.tokensPerMin ? row.tokensPerMin.toFixed(1) : '0',
        burn,
        row.lastAt ? fmtTime(row.lastAt) : '—',
      ];
    });
    const accountTable = table(
      ['Account', 'Estimated quota', 'Events 24h', 'Events last hour', 'Tokens/min', 'Quota runs out in', 'Last event'],
      accountRows,
      'No per-account events yet. Web-session chats and limit hits appear here.',
    );

    const sourceLabel = (source) => source || 'chat';
    const eventRows = (overview.recent || []).slice(0, 40).map((e) => [
      fmtTime(e.ts),
      sourceLabel(e.source),
      e.accountName || '—',
      `${e.provider}${e.model && e.model !== 'web-session' ? ` / ${e.model}` : ''}`,
      `${e.inputTokens.toLocaleString()} / ${e.outputTokens.toLocaleString()}`,
      e.costUsd ? `$${e.costUsd.toFixed(5)}` : '—',
    ]);
    const eventTable = table(
      ['Time', 'Source', 'Account', 'Provider', 'Tokens in / out', 'Cost'],
      eventRows,
      'No usage events recorded yet.',
    );

    const note = el('p', 'home-summary', 'Web-session tokens are estimated locally (about 4 characters per token) from composer input and streamed replies; limit hits are recorded as events. API calls use provider-reported usage where available. Cost is estimated from the active ruleset.');
    root.replaceChildren(
      title,
      warnBox,
      stats,
      svg,
      el('h3', '', 'Per account'),
      accountTable,
      el('h3', '', 'Recent events'),
      eventTable,
      note,
    );
  }

  async function updateCounterFromMain() {
    const overview = await api.usageOverview();
    if (overview && !overview.error) updateCounter(overview);
  }

  window.shellViews.register('usage', {
    button: counter,
    build: (node) => {
      root = node;
      root.replaceChildren(el('p', 'home-summary', 'Loading usage…'));
      draw();
    },
  });

  const update = async () => {
    const overview = await api.usageOverview();
    if (overview && !overview.error) updateCounter(overview);
    if (window.shellViews.current() === 'usage') draw();
  };
  api.onUsage(update);
  api.onRouting(() => { if (window.shellViews.current() === 'usage') draw(); });
  api.onState(updateCounterFromMain);
  window.addEventListener('focus', update);
  updateCounterFromMain();
})();
