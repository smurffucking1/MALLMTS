'use strict';
// Top-bar token counter and the temporary usage view.
(() => {
  const counter = document.getElementById('topbar-usage');
  const DAY = 24 * 3600000;
  let root = null;

  const dayTotals = () => api.usageSummary({ sinceMs: Date.now() - DAY });

  async function updateCounter() {
    const s = await dayTotals();
    if (s && !s.error) counter.textContent = `${Math.round((s.inputTokens + s.outputTokens) / 1000)}k`;
  }

  async function draw() {
    const [s, points] = await Promise.all([dayTotals(), api.usageSparkline({ windowMs: DAY, buckets: 24 })]);
    if (window.shellViews.current() !== 'usage') return;
    const title = document.createElement('h2');
    title.textContent = 'API usage, last 24 hours';
    const list = document.createElement('dl');
    list.className = 'usage-stats';
    for (const [label, value] of [
      ['Input tokens', s.inputTokens.toLocaleString()],
      ['Output tokens', s.outputTokens.toLocaleString()],
      ['Estimated cost', `$${s.costUsd.toFixed(4)}`],
      ['Requests', s.requests],
      ['Requests in last hour', s.requestsLastHour],
      ['Cost per minute, last hour', `$${s.costPerMin.toFixed(5)}`],
    ]) {
      const item = document.createElement('div');
      const dt = document.createElement('dt'); dt.textContent = label;
      const dd = document.createElement('dd'); dd.textContent = value;
      item.append(dt, dd);
      list.append(item);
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
    const note = document.createElement('p');
    note.className = 'home-summary';
    note.textContent = 'Web-session chats are not counted. Cost is estimated from the active ruleset.';
    root.replaceChildren(title, list, svg, note);
  }

  window.shellViews.register('usage', { button: counter, build: (node) => { root = node; root.replaceChildren(); draw(); } });
  const update = () => { updateCounter(); if (window.shellViews.current() === 'usage') draw(); };
  api.onUsage(update);
  window.addEventListener('focus', update);
  updateCounter();
})();
