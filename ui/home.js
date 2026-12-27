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
  let group = '';
  let groups = {}; // accountId -> group name
  let routing = null; // latest routing snapshot from the main process
  let synthetic = []; // in memory only: never saved, opened or routed
  const selected = new Set();
  let grid; let pager; let summary; let groupSelect; let bulk; let notice;

  function setNotice(text) {
    if (!notice) return;
    notice.textContent = text || '';
    notice.hidden = !text;
  }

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

  const groupOf = (account) => (account.synthetic ? account.group : groups[account.id] || '');

  function makeSynthetic(count) {
    const services = availableServices();
    return Array.from({ length: count }, (_, i) => ({
      id: `synthetic-${i + 1}`,
      name: `Test account ${i + 1}`,
      color: '#8a8a8a',
      service: services[i % services.length].id,
      synthetic: true,
      group: i % 2 ? 'qa-fixtures' : '',
      health: ['ready', 'ready', 'limited', 'error'][i % 4],
    }));
  }

  // Routing health from the main process, keyed by account id.
  const routeRow = (id) => {
    const row = routing && Array.isArray(routing.accounts) ? routing.accounts.find((r) => r.id === id) : null;
    return row || null;
  };

  // Card CSS classes stay coarse (ready / limited / near-limit / disabled /
  // error); the label shows the finer routing state.
  function healthOf(account) {
    if (account.synthetic) return account.health;
    if ((statuses.get(account.id) || {}).error) return 'error';
    const row = routeRow(account.id);
    if (row) {
      if (row.health === 'disabled') return 'disabled';
      if (row.health === 'rate-limited') return 'limited';
      if (row.health === 'near-limit') return 'near-limit';
      if (limitedAccounts.has(account.id)) return 'limited';
      return 'ready';
    }
    return limitedAccounts.has(account.id) ? 'limited' : 'ready';
  }

  const HEALTH_LABEL = {
    ready: 'Available',
    'near-limit': 'Near limit',
    limited: 'Rate limited',
    disabled: 'Disabled',
    error: 'Could not load',
  };
  const ROUTE_STATE_LABEL = { available: 'Available', 'near-limit': 'Near limit', 'rate-limited': 'Rate limited', disabled: 'Disabled' };

  function card(account) {
    const svc = serviceMeta(account);
    const state_ = healthOf(account);
    const node = el('article', `home-card ${state_}${account.id === state.activeId ? ' active' : ''}`);
    node.style.setProperty('--account-color', account.color);

    const avatar = el('span', 'avatar', initials(account.name));
    avatar.style.setProperty('--account-color', account.color);
    const name = el('h3', '', account.name);
    name.title = account.name;

    const badge = el('span', 'home-badge', svc.label);
    node.append(avatar, name, badge);
    if (groupOf(account)) node.append(el('p', '', `Group: ${groupOf(account)}`));
    const row = account.synthetic ? null : routeRow(account.id);
    const detail = [];
    if (row) {
      detail.push(`${row.usagePct || 0}% of quota`);
      if (row.limitResetAt) detail.push(`resets ${new Date(row.limitResetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
      if (row.requestsLastHour) detail.push(`${row.requestsLastHour} req/h`);
      if (row.pacing) detail.push('pacing');
    }
    node.append(el('p', 'home-health', row ? `${ROUTE_STATE_LABEL[row.health] || row.health} · ${detail.join(' · ')}` : HEALTH_LABEL[state_]));

    if (account.synthetic) {
      node.append(el('p', 'home-synthetic', 'SYNTHETIC'));
      return node;
    }
    const pick = el('input');
    pick.type = 'checkbox';
    pick.checked = selected.has(account.id);
    pick.setAttribute('aria-label', `Select ${account.name}`);
    pick.addEventListener('change', () => {
      if (pick.checked) selected.add(account.id); else selected.delete(account.id);
      drawBulk();
    });
    const actions = el('div', 'home-card-actions');
    actions.append(
      button('Open', () => openAccount(account.id), 'btn btn-primary'),
      button('Web page', () => openAccount(account.id, 'web')),
      button('Copy Token', async () => {
        const result = await api.copyToken(account.id);
        if (result?.ok) setNotice(`Copied ${result.label} for “${account.name}” to the clipboard.`);
        else setNotice(`Copy Token failed for “${account.name}”: ${result?.error || 'unknown error'}`);
      }),
      button('Export login', () => exportLoginWithNotice(account.id)),
    );
    if (row) {
      const disabled = row.health === 'disabled';
      actions.append(button(disabled ? 'Enable routing' : 'Disable routing', async () => {
        const snapshot = await api.routingSetDisabled(account.id, !disabled);
        if (snapshot && !snapshot.error) routing = snapshot;
        drawGrid();
      }));
      if (row.health === 'rate-limited' || row.failures > 0) {
        actions.append(button('Reset cooldown', async () => {
          const snapshot = await api.routingReset(account.id);
          if (snapshot && !snapshot.error) routing = snapshot;
          drawGrid();
        }));
      }
    }
    node.prepend(pick);
    node.append(actions);
    return node;
  }

  function drawBulk() {
    bulk.hidden = !selected.size;
    bulk.querySelector('span').textContent = `${plural(selected.size, 'account')} selected`;
  }

  function drawGroupOptions() {
    const names = [...new Set([...state.accounts, ...synthetic].map(groupOf).filter(Boolean))].sort();
    if (!names.includes(group)) group = '';
    groupSelect.replaceChildren(new Option('All groups', ''), ...names.map((n) => new Option(n, n)));
    groupSelect.value = group;
  }

  function drawGrid() {
    const needle = query.trim().toLowerCase();
    const known = new Set(state.accounts.map((a) => a.id));
    for (const id of selected) if (!known.has(id)) selected.delete(id);
    drawGroupOptions();
    // Provider-first order; the sort is stable, so sidebar order holds within a provider.
    const matches = [...state.accounts, ...synthetic]
      .filter((a) => (!needle || `${a.name} ${serviceMeta(a).label} ${groupOf(a)}`.toLowerCase().includes(needle))
        && (!service || serviceMeta(a).id === service)
        && (!group || groupOf(a) === group)
        && (!health || healthOf(a) === health))
      .sort((x, y) => serviceMeta(x).label.localeCompare(serviceMeta(y).label));
    const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
    page = Math.min(page, pages - 1);
    const limitRows = (routing?.accounts || []).filter((r) => r.health === 'rate-limited' || limitedAccounts.has(r.id)).length;
    const limited = Math.max(limitedAccounts.size, limitRows);
    const strategy = routing?.strategy ? ` · routing: ${routing.strategy}` : '';
    summary.textContent = `${plural(state.accounts.length, 'account')}, ${limited} rate-limited`
      + (routing && Number.isFinite(routing.available) ? `, ${routing.available} available` : '')
      + `${strategy}${routing?.rulesetId ? ` (${routing.rulesetId})` : ''}`
      + (synthetic.length ? `, plus ${synthetic.length} synthetic` : '');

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
    drawBulk();
  }

  function select(label, options, value, onChange) {
    const node = el('select', 'modal-input');
    node.setAttribute('aria-label', label);
    node.append(...options.map(([id, text]) => new Option(text, id)));
    node.value = value;
    node.addEventListener('change', () => { onChange(node.value); page = 0; drawGrid(); });
    return node;
  }

  async function runMassExport(ids) {
    const result = await api.massExport(ids);
    if (result?.canceled) return;
    if (!result?.ok) {
      setNotice(`Mass export failed: ${result?.error || 'unknown error'}`);
      return;
    }
    const skipped = result.skipped?.length ? ` ${plural(result.skipped.length, 'account')} skipped (not signed in).` : '';
    setNotice(`Exported ${plural(result.exported, 'login')} to ${result.path}.${skipped}`);
  }

  async function runMassImport() {
    const result = await api.massImport();
    if (result?.canceled) return;
    if (!result?.ok) {
      setNotice(`Mass import failed: ${result?.error || 'unknown error'}`);
      return;
    }
    const names = (result.imported || []).map((item) => item.name).join(', ');
    const failed = result.failed?.length ? ` ${result.failed.length} entries failed.` : '';
    setNotice(`Mass imported ${plural(result.imported?.length || 0, 'login')} into new accounts: ${names}.${failed}`);
    drawGrid();
  }

  function buildHome() {
    setNotice('');
    const search = el('input', 'modal-input');
    search.type = 'search';
    search.placeholder = 'Search accounts';
    search.setAttribute('aria-label', 'Search accounts');
    search.value = query;
    search.addEventListener('input', () => { query = search.value; page = 0; drawGrid(); });

    groupSelect = select('Group', [['', 'All groups']], '', (v) => { group = v; });
    const tools = el('div', 'home-tools');
    tools.append(
      search,
      select('Website', [['', 'All websites'], ...availableServices().map((s) => [s.id, s.label])], service, (v) => { service = v; }),
      groupSelect,
      select('Status', [['', 'Any status'], ...Object.entries(HEALTH_LABEL)], health, (v) => { health = v; }),
      button('Route next', async () => {
        const pick = await api.routingSelect({});
        if (pick?.error) { summary.textContent = `Routing failed: ${pick.error}`; return; }
        if (!pick?.account) { summary.textContent = 'No routable account right now (all rate-limited, disabled, cooling down or outside the ruleset groups).'; return; }
        const reason = pick.reason ? ` (${pick.reason})` : '';
        summary.textContent = `Routed to “${pick.account.name}” with ${pick.strategy}${reason}.`;
      }),
      button('Add account', () => openAdd(), 'btn btn-primary'),
      button('Select all', () => { for (const account of state.accounts) selected.add(account.id); drawGrid(); }),
      button('Mass export all', () => runMassExport(state.accounts.map((a) => a.id))),
      button('Mass import', runMassImport),
      select('Synthetic test accounts', [['0', 'No test rows'], ['100', '100 test rows'], ['500', '500 test rows']],
        String(synthetic.length), (v) => { synthetic = makeSynthetic(Number(v)); }),
    );

    const groupName = el('input', 'modal-input');
    groupName.placeholder = 'Group name (blank removes)';
    groupName.setAttribute('aria-label', 'Group name');
    bulk = el('div', 'home-tools');
    bulk.append(
      el('span'),
      groupName,
      button('Set group', async () => {
        const result = await api.groupsAssign([...selected], groupName.value);
        if (result.error) { summary.textContent = `Could not save the group: ${result.error}`; return; }
        groups = result;
        selected.clear();
        drawGrid();
      }),
      button('Mass export selected', () => runMassExport([...selected])),
      button('Clear selection', () => { selected.clear(); drawGrid(); }),
    );
    summary = el('p', 'home-summary');
    notice = el('p', 'home-notice');
    notice.hidden = true;
    notice.setAttribute('role', 'status');
    grid = el('div', 'home-grid');
    pager = el('div', 'home-pager');
    root.replaceChildren(el('h2', '', 'Accounts'), summary, tools, bulk, notice, grid, pager);
    drawGrid();
    api.groupsGet().then((result) => {
      if (!result.error) { groups = result; drawGrid(); }
    });
    api.routingGet().then((snapshot) => {
      if (snapshot && !snapshot.error) { routing = snapshot; if (view === 'home') drawGrid(); }
    });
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

  window.shellViews = {
    register,
    current: () => view,
    // Opens (or switches to) a registered temporary view. Used by the chat
    // layer when an account is opened on the custom surface.
    open: (name) => {
      if (!views[name]) return;
      if (view !== name) show(name);
      else views[name].refresh?.();
    },
  };
  register('home', { button: document.getElementById('topbar-home'), build: buildHome, refresh: drawGrid });
  register('history', { button: document.getElementById('topbar-history'), build: buildHistory });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && view && !document.querySelector('.modal-overlay')) show(null);
  });
  api.onAccountOpened(() => { if (view) show(null); });
  api.onState(refresh);
  api.onStatus(refresh);
  api.onHandoff(refresh);
  api.onRouting((snapshot) => {
    if (!snapshot || typeof snapshot !== 'object') return;
    routing = snapshot;
    if (view === 'home') drawGrid();
  });

  // Home is the launch screen once there is at least one account.
  api.getState().then((initial) => {
    if (!initial.accounts.length) return;
    if (!state.accounts.length) applyState(initial);
    show('home');
  });
})();
