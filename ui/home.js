'use strict';

// Home and History are temporary views over the page area. They are not tabs:
// opening an account (or pressing Escape) closes them. Uses helpers from app.js.
(() => {
  const PAGE_SIZE = 60; // 10 rows of 6
  const root = document.getElementById('home');
  const views = {}; // name -> { button, build(root), refresh?() }
  let view = null; // name of the open view, or null
  let query = '';
  let service = '';
  let health = '';
  let page = 0;
  let grid; let pager; let summary;

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, onClick, className = 'btn') {
    const node = el('button', className, label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  function healthOf(account) {
    if ((statuses.get(account.id) || {}).error) return 'error';
    return limitedAccounts.has(account.id) ? 'limited' : 'ready';
  }

  const HEALTH_LABEL = { ready: 'No limit seen', limited: 'Usage limit reached', error: 'Could not load' };

  function card(account) {
    const svc = serviceMeta(account);
    const state_ = healthOf(account);
    const node = el('article', `home-card ${state_}${account.id === state.activeId ? ' active' : ''}`);
    node.style.setProperty('--account-color', account.color);

    const avatar = el('span', 'avatar', initials(account.name));
    avatar.style.setProperty('--account-color', account.color);
    const name = el('h3', '', account.name);
    name.title = account.name;

    const actions = el('div', 'home-card-actions');
    actions.append(
      button('Open', () => api.activateAccount(account.id), 'btn btn-primary'),
      button('Export login', () => exportLoginWithNotice(account.id)),
    );
    node.append(avatar, name, el('p', '', svc.label), el('p', 'home-health', HEALTH_LABEL[state_]), actions);
    return node;
  }

  function drawGrid() {
    const needle = query.trim().toLowerCase();
    const matches = state.accounts.filter((a) =>
      (!needle || `${a.name} ${serviceMeta(a).label}`.toLowerCase().includes(needle))
      && (!service || serviceMeta(a).id === service)
      && (!health || healthOf(a) === health));
    const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
    page = Math.min(page, pages - 1);
    const limited = state.accounts.filter((a) => limitedAccounts.has(a.id)).length;
    summary.textContent = `${plural(state.accounts.length, 'account')}, ${limited} at a usage limit`;

    grid.replaceChildren(...matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(card));
    if (!matches.length) {
      grid.append(el('p', 'home-empty', state.accounts.length
        ? 'No accounts match. Clear the search or filters.'
        : 'No accounts yet. Add one to get started.'));
    }

    pager.hidden = pages === 1;
    const prev = button('Previous', () => { page -= 1; drawGrid(); });
    const next = button('Next', () => { page += 1; drawGrid(); });
    prev.disabled = page === 0;
    next.disabled = page === pages - 1;
    pager.replaceChildren(prev, el('span', '', `Page ${page + 1} of ${pages}`), next);
  }

  function select(label, options, value, onChange) {
    const node = el('select', 'modal-input');
    node.setAttribute('aria-label', label);
    node.append(...options.map(([id, text]) => new Option(text, id)));
    node.value = value;
    node.addEventListener('change', () => { onChange(node.value); page = 0; drawGrid(); });
    return node;
  }

  function buildHome() {
    const search = el('input', 'modal-input');
    search.type = 'search';
    search.placeholder = 'Search accounts';
    search.setAttribute('aria-label', 'Search accounts');
    search.value = query;
    search.addEventListener('input', () => { query = search.value; page = 0; drawGrid(); });

    const tools = el('div', 'home-tools');
    tools.append(
      search,
      select('Website', [['', 'All websites'], ...availableServices().map((s) => [s.id, s.label])], service, (v) => { service = v; }),
      select('Status', [['', 'Any status'], ...Object.entries(HEALTH_LABEL)], health, (v) => { health = v; }),
      button('Add account', () => openAdd(), 'btn btn-primary'),
    );
    summary = el('p', 'home-summary');
    grid = el('div', 'home-grid');
    pager = el('div', 'home-pager');
    root.replaceChildren(el('h2', '', 'Accounts'), summary, tools, grid, pager);
    drawGrid();
  }

  async function buildHistory() {
    const list = el('ul', 'home-history');
    root.replaceChildren(el('h2', '', 'Handoff history'), list);
    const snapshot = await api.getHandoff();
    const items = snapshot?.history || [];
    list.replaceChildren(...items.map((item) => {
      const row = el('li', '', `${new Date(item.at || item.time || Date.now()).toLocaleString()}: ${item.fromAccountName || 'Unknown'} to ${item.toAccountName || 'none'} (${handoffStatusLabel(item.status)})`);
      if (item.file) row.append(button('Open file', () => api.openHandoffFile(item.file)));
      return row;
    }));
    if (!items.length) list.append(el('li', '', 'No handoffs recorded yet.'));
  }

  function place() {
    root.style.left = `${state.sidebarWidth}px`;
  }

  function show(next) {
    view = next;
    root.hidden = !view;
    for (const [id, entry] of Object.entries(views)) entry.button.setAttribute('aria-pressed', String(id === view));
    api.setShellView(Boolean(view));
    if (!view) return;
    place();
    views[view].build(root);
  }

  function refresh() {
    if (!view) return;
    place();
    views[view].refresh?.();
  }

  // Other scripts add their own temporary views here.
  function register(name, entry) {
    views[name] = entry;
    entry.button.addEventListener('click', () => show(view === name ? null : name));
  }

  window.shellViews = { register, current: () => view };
  register('home', { button: document.getElementById('topbar-home'), build: buildHome, refresh: drawGrid });
  register('history', { button: document.getElementById('topbar-history'), build: buildHistory });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && view && !document.querySelector('.modal-overlay')) show(null);
  });
  api.onAccountOpened(() => { if (view) show(null); });
  api.onState(refresh);
  api.onStatus(refresh);
  api.onHandoff(refresh);

  // Home is the launch screen once there is at least one account.
  api.getState().then((initial) => {
    if (!initial.accounts.length) return;
    if (!state.accounts.length) applyState(initial);
    show('home');
  });
})();
