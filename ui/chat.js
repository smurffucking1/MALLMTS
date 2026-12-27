'use strict';
// OpenCode-style chat layer: a temporary shell view (never a tab-rail entry)
// that drives either a provider web session through an isolated account's
// offscreen page, or an API key configured in Settings. Uses helpers from
// app.js (api, state).
(() => {
  const openButton = document.getElementById('topbar-chat');
  const live = new Map(); // sessionId -> { mode, text, status, accountId, accountName }
  const failures = new Map(); // sessionId (or 'new') -> error from a send that saved nothing
  let sessions = [];
  let targets = { activeId: null, accounts: [] };
  let providers = [];
  let currentId = null;
  let draft = '';
  let query = '';
  let choice = { mode: 'web', accountId: '', provider: '', model: '', thinking: 'auto' };
  let ui = null; // nodes of the open view

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (label, onClick, className = 'btn') => {
    const node = el('button', className, label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  };
  const visible = () => window.shellViews.current() === 'chat' && ui;
  const current = () => sessions.find((s) => s.id === currentId) || null;
  const targetAccounts = () => (Array.isArray(targets?.accounts) ? targets.accounts : []);
  const targetAccount = (id) => targetAccounts().find((a) => a.id === id) || null;
  const compact = (tokens) => {
    const n = Math.max(0, Math.round(tokens || 0));
    if (n >= 1000000) return `${(n / 1000000).toFixed(1)}M`;
    if (n >= 1000) return `${Math.round(n / 1000)}k`;
    return String(n);
  };

  /* ---------------------------------------------------------------------- */
  /* Markdown rendering (DOM nodes only; never innerHTML)                    */
  /* ---------------------------------------------------------------------- */

  async function copyText(text, btn) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch { ok = false; }
    if (!ok) {
      // Fallback for when the async clipboard is unavailable.
      const holder = document.createElement('textarea');
      holder.value = text;
      holder.style.position = 'fixed';
      holder.style.opacity = '0';
      document.body.append(holder);
      holder.select();
      try { ok = document.execCommand('copy'); } catch { ok = false; }
      holder.remove();
    }
    if (btn) {
      const label = btn.dataset.label || btn.textContent;
      btn.dataset.label = label;
      btn.textContent = ok ? 'Copied' : 'Copy failed';
      setTimeout(() => { if (btn.isConnected) btn.textContent = label; }, 1200);
    }
    return ok;
  }

  function inlineNodes(text) {
    const nodes = [];
    const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|_[^_\n]+_)/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(text))) {
      if (match.index > last) nodes.push(document.createTextNode(text.slice(last, match.index)));
      const token = match[0];
      if (token.startsWith('`')) nodes.push(el('code', 'chat-inline-code', token.slice(1, -1)));
      else if (token.startsWith('**')) nodes.push(el('strong', '', token.slice(2, -2)));
      else nodes.push(el('em', '', token.slice(1, -1)));
      last = pattern.lastIndex;
    }
    if (last < text.length) nodes.push(document.createTextNode(text.slice(last)));
    return nodes;
  }

  function renderProse(container, text) {
    const lines = text.replace(/^\n+|\n+$/g, '').split('\n');
    let list = null;
    let listTag = '';
    let para = null;
    const endPara = () => { para = null; };
    for (const raw of lines) {
      const line = raw.replace(/\s+$/, '');
      if (!line.trim()) { endPara(); list = null; listTag = ''; continue; }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
      const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
      const quote = line.match(/^>\s?(.*)$/);
      if (heading) {
        endPara(); list = null; listTag = '';
        const node = el('div', `chat-h chat-h${Math.min(4, heading[1].length)}`);
        node.append(...inlineNodes(heading[2]));
        container.append(node);
      } else if (bullet || numbered) {
        endPara();
        const tag = bullet ? 'ul' : 'ol';
        if (!list || listTag !== tag) {
          list = el(tag, 'chat-list');
          listTag = tag;
          container.append(list);
        }
        const li = el('li');
        li.append(...inlineNodes((bullet || numbered)[1]));
        list.append(li);
      } else if (quote) {
        endPara(); list = null; listTag = '';
        const node = el('blockquote', 'chat-quote');
        node.append(...inlineNodes(quote[1]));
        container.append(node);
      } else {
        list = null; listTag = '';
        if (!para) { para = el('div', 'chat-para'); container.append(para); }
        if (para.childNodes.length) para.append(document.createElement('br'));
        para.append(...inlineNodes(line));
      }
    }
  }

  // Text keeps its newlines; ``` fences become code blocks with a Copy button.
  function renderMarkdown(container, content) {
    container.replaceChildren();
    const parts = String(content || '').split('```');
    parts.forEach((part, index) => {
      if (index % 2) {
        const match = part.match(/^([\w+-]*)\r?\n([\s\S]*)$/);
        const language = match ? match[1] : '';
        const code = (match ? match[2] : part).replace(/\n$/, '');
        const wrap = el('div', 'chat-code');
        const head = el('div', 'chat-code-head');
        head.append(el('span', 'chat-code-lang', language || 'code'));
        const copy = button('Copy', () => copyText(code, copy), 'chat-action chat-code-copy');
        head.append(copy);
        const pre = el('pre');
        pre.append(el('code', '', code));
        wrap.append(head, pre);
        container.append(wrap);
      } else if (part.trim()) {
        renderProse(container, part);
      }
    });
  }

  function renderContent(node, content) {
    node.replaceChildren();
    const div = el('div', 'chat-text');
    div.textContent = content || '';
    node.append(div);
  }

  /* ---------------------------------------------------------------------- */
  /* Messages, status cards and live turn                                    */
  /* ---------------------------------------------------------------------- */

  function previousPrompt(session, index) {
    for (let i = index - 1; i >= 0; i -= 1) {
      const message = session.messages[i];
      if (message.role === 'user' && message.content) return message.content;
    }
    // A session with only an assistant reply: fall back to its first prompt.
    return session.messages.slice(0, index).find((m) => m.role === 'user' && m.content)?.content || '';
  }

  function roleLabel(message) {
    const meta = message.meta || {};
    if (message.role === 'user') return 'You';
    if (meta.engine === 'web') return `${meta.accountName || meta.provider || 'Web'} · web session`;
    return [meta.provider, meta.model].filter(Boolean).join(' / ') || 'Assistant';
  }

  function footerText(meta) {
    const bits = [];
    if (Number.isFinite(meta.elapsedMs)) bits.push(`${(meta.elapsedMs / 1000).toFixed(1)}s`);
    if (Number.isFinite(meta.tokens) && meta.tokens > 0) bits.push(`~${meta.tokens.toLocaleString()} tokens`);
    if (meta.thinking && meta.thinking !== 'auto') bits.push(`thinking: ${meta.thinking}`);
    return bits.join(' · ');
  }

  function bubble(message, session) {
    const meta = message.meta || {};
    const index = session.messages.indexOf(message);
    if (message.role === 'status') {
      const card = el('div', `chat-card ${meta.kind || 'info'}`);
      const label = meta.kind === 'switch' ? 'Switched' : meta.kind === 'interrupted' ? 'Interrupted' : 'Session';
      card.append(el('span', 'chat-card-label', label), el('span', 'chat-card-text', message.content));
      if (meta.kind === 'interrupted') {
        const actions = el('div', 'chat-actions');
        actions.append(smallButton('Continue', () => sendPrompt('continue')));
        const prompt = previousPrompt(session, index);
        if (prompt) actions.append(smallButton('Retry', () => sendPrompt(prompt)));
        card.append(actions);
      }
      return card;
    }

    const node = el('article', `chat-msg ${message.role}`);
    node.append(el('span', 'chat-role', roleLabel(message)));
    const body = el('div', 'chat-body');
    if (message.role === 'assistant') renderMarkdown(body, message.content || '');
    else renderContent(body, message.content || '');
    if (message.content) node.append(body);
    if (meta.error) node.append(el('div', 'chat-error', meta.error));

    const actions = el('div', 'chat-actions');
    if (message.content) {
      actions.append(smallButton('Copy', (event) => copyText(message.content, event.currentTarget)));
    }
    if (message.role === 'assistant' || meta.error) {
      const prompt = previousPrompt(session, index);
      if (prompt) actions.append(smallButton('Retry', () => sendPrompt(prompt)));
      if (meta.interrupted) actions.append(smallButton('Continue', () => sendPrompt('continue')));
    }
    if (actions.childNodes.length) node.append(actions);
    const footer = footerText(meta);
    if (footer) node.append(el('div', 'chat-foot', footer));
    return node;
  }

  function smallButton(label, onClick) {
    const node = el('button', 'chat-action', label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  function emptyState() {
    const wrap = el('div', 'chat-empty');
    wrap.append(el('h3', '', 'Start a conversation'));
    wrap.append(el('p', 'chat-empty-text',
      'Web session mode types your prompt into the selected account’s provider page — running offscreen in its own isolated session — and streams the answer back here. API key mode uses the providers configured in Settings. Previous chats are grouped on the left by account or provider.'));
    const hints = el('div', 'chat-hints');
    for (const hint of ['/new — fresh chat', '/web or /api — switch engine', 'Enter sends · Shift+Enter adds a line']) {
      hints.append(el('span', 'chat-hint', hint));
    }
    wrap.append(hints);
    return wrap;
  }

  /* ---------------------------------------------------------------------- */
  /* Session list (grouped by account / provider, searchable)                */
  /* ---------------------------------------------------------------------- */

  function groupOf(session) {
    const first = (session.messages || []).find((m) => m.role === 'user' || m.role === 'assistant')?.meta || {};
    const engine = session.engine || first.engine || 'api';
    // Non-default workspaces prefix the group label; older sessions without a
    // workspace stay in the implicit "default" one.
    const workspace = session.workspace && session.workspace !== 'default' ? `${session.workspace} · ` : '';
    if (engine === 'web') {
      const name = session.accountName || first.accountName || 'account';
      const svc = session.service || first.provider || '';
      return { key: `${session.workspace || 'default'}:web:${session.accountId || first.accountId || name}`, label: `${workspace}Web · ${name}${svc ? ` · ${svc}` : ''}` };
    }
    const provider = session.provider || first.provider || '';
    return { key: `${session.workspace || 'default'}:api:${provider || 'any'}`, label: `${workspace}API · ${provider || 'provider'}` };
  }

  function drawList() {
    if (!ui) return;
    const result = query ? api.chatSearch(query) : Promise.resolve(sessions);
    result.then((list) => {
      if (!ui || !Array.isArray(list)) return;
      const out = [];
      const groups = new Map();
      for (const session of list) {
        const group = groupOf(session);
        let bucket = groups.get(group.key);
        if (!bucket) {
          bucket = { label: group.label, items: [] };
          groups.set(group.key, bucket);
          out.push(bucket);
        }
        bucket.items.push(session);
      }
      const nodes = [];
      for (const bucket of out) {
        nodes.push(el('div', 'chat-group-label', bucket.label));
        for (const session of bucket.items) {
          const row = el('button', 'chat-session');
          row.type = 'button';
          row.setAttribute('aria-current', String(session.id === currentId));
          row.append(el('span', 'chat-session-title', session.title || 'New chat'));
          const count = (session.messages || []).length;
          const when = new Date(session.createdAt || Date.now());
          row.append(el('span', 'chat-session-meta', `${count} ${count === 1 ? 'msg' : 'msgs'} · ${when.toLocaleDateString([], { month: 'short', day: 'numeric' })}`));
          row.addEventListener('click', () => selectSession(session.id));
          nodes.push(row);
        }
      }
      ui.list.replaceChildren(...nodes);
      if (!list.length) ui.list.append(el('p', 'home-summary', query ? 'No matching chats.' : 'No chats yet.'));
    });
  }

  function selectSession(id) {
    currentId = id;
    const session = current();
    const metaList = (session?.messages || []).filter((m) => m.role === 'user' || m.role === 'assistant').map((m) => m.meta || {});
    const firstMeta = metaList[0] || {};
    const lastMeta = metaList[metaList.length - 1] || {};
    const engine = session?.engine || lastMeta.engine || firstMeta.engine || 'api';
    if (engine === 'web') {
      const accountId = lastMeta.accountId || firstMeta.accountId || session?.accountId || '';
      if (accountId && targetAccounts().length) { choice.mode = 'web'; choice.accountId = accountId; }
    } else {
      const provider = lastMeta.provider || firstMeta.provider || session?.provider || '';
      const model = lastMeta.model || firstMeta.model || session?.model || '';
      if (providers.some((p) => p.provider === provider && p.supported)) {
        choice.mode = 'api'; choice.provider = provider; choice.model = model;
      }
    }
    fillPickers();
    drawList();
    drawStream();
  }

  /* ---------------------------------------------------------------------- */
  /* Composer pills and stream                                               */
  /* ---------------------------------------------------------------------- */

  function fillPickers() {
    if (!ui) return;
    const accounts = targetAccounts();
    if (!accounts.some((a) => a.id === choice.accountId)) {
      choice.accountId = (accounts.find((a) => a.id === targets.activeId) || accounts[0])?.id || '';
    }
    ui.account.replaceChildren(...accounts.map((a) => new Option(
      `${a.name} · ${a.serviceLabel}${a.limited || a.health === 'rate-limited' ? ' · rate-limited' : ''}`, a.id,
    )));
    ui.account.value = choice.accountId;

    const usable = providers.filter((p) => p.supported);
    if (!usable.some((p) => p.provider === choice.provider)) choice.provider = usable[0]?.provider || '';
    const models = usable.find((p) => p.provider === choice.provider)?.models || [];
    if (!models.includes(choice.model)) choice.model = models[0] || '';
    ui.provider.replaceChildren(...providers.map((p) => {
      const option = new Option(p.supported ? p.provider : `${p.provider} (not yet supported)`, p.provider);
      option.disabled = !p.supported;
      return option;
    }));
    ui.provider.value = choice.provider;
    ui.model.replaceChildren(...models.map((m) => new Option(m, m)));
    ui.model.value = choice.model;

    // Web sessions use whichever model the provider's site has selected.
    const account = targetAccount(choice.accountId);
    ui.webModel.replaceChildren(new Option(account ? `${account.serviceLabel} · site default` : 'No account yet', 'web'));
    ui.webModel.value = 'web';

    const web = choice.mode === 'web';
    ui.accountPill.hidden = !web;
    ui.webModelPill.hidden = !web;
    ui.providerPill.hidden = web;
    ui.modelPill.hidden = web;
    ui.mode.value = choice.mode;
    ui.thinking.value = choice.thinking;
    if (ui.webButton) ui.webButton.hidden = !web || !account;
  }

  function drawHeader(session) {
    if (!ui) return;
    ui.title.textContent = session ? (session.title || 'New chat') : 'New chat';
    ui.subtitle.textContent = session
      ? `${session.title && session.title !== 'New chat' ? groupOf(session).label : 'New chat'} · ${(session.messages || []).length} messages`
      : (choice.mode === 'web'
        ? `Web session${targetAccount(choice.accountId) ? ` · ${targetAccount(choice.accountId).name}` : ''} — the provider page stays offscreen`
        : 'API key chat — keys are managed in Settings');
  }

  function drawStream() {
    if (!ui) return;
    const session = current();
    const nodes = (session?.messages || []).map((m) => bubble(m, session));
    const active = live.get(currentId);
    ui.liveStatus = null;
    ui.liveBody = null;
    ui.liveBubble = null;
    if (active) {
      const status = el('div', 'chat-card live');
      status.append(el('span', 'chat-card-label', 'Working'), el('span', 'chat-card-text', active.status || 'Working…'));
      nodes.push(status);
      ui.liveStatus = status;
      if (active.text) {
        const msg = el('article', 'chat-msg assistant live');
        msg.append(el('span', 'chat-role', active.mode === 'web'
          ? `${active.accountName || 'Web'} · web session`
          : [choice.provider, choice.model].filter(Boolean).join(' / ') || 'Assistant'));
        const body = el('div', 'chat-body');
        renderMarkdown(body, active.text);
        msg.append(body);
        nodes.push(msg);
        ui.liveBubble = msg;
        ui.liveBody = body;
      }
    }
    const failure = failures.get(currentId ?? 'new');
    if (failure) nodes.push(el('p', 'chat-error', failure));
    if (!nodes.length) nodes.push(emptyState());
    ui.stream.replaceChildren(...nodes);
    ui.stream.scrollTop = ui.stream.scrollHeight;
    drawHeader(session);
    ui.send.disabled = Boolean(active) || (choice.mode === 'api' ? !choice.model : !choice.accountId);
    ui.stop.hidden = !active || active.mode !== 'web';
  }

  function startNew() {
    currentId = null;
    failures.delete(null);
    failures.delete('new');
    const accounts = targetAccounts();
    if (!targetAccount(choice.accountId)) {
      choice.accountId = (accounts.find((a) => a.id === targets.activeId) || accounts[0])?.id || '';
    }
    fillPickers();
    drawList();
    drawStream();
    if (ui?.input) ui.input.focus();
  }

  function setMode(mode) {
    if (mode !== 'web' && mode !== 'api') return;
    choice.mode = mode;
    fillPickers();
    drawStream();
  }

  /* ---------------------------------------------------------------------- */
  /* Sending                                                                 */
  /* ---------------------------------------------------------------------- */

  async function ensureSession(mode) {
    const existing = current();
    if (existing) return existing;
    const account = mode === 'web' ? targetAccount(choice.accountId) : null;
    const created = await api.chatCreate({
      engine: mode,
      ...(account ? { accountId: account.id, accountName: account.name, service: account.service } : {}),
      ...(mode === 'api' && choice.provider ? { provider: choice.provider } : {}),
    });
    if (created?.id) {
      sessions.unshift(created);
      currentId = created.id;
      return created;
    }
    return null;
  }

  async function sendApi(id, prompt) {
    const session = sessions.find((s) => s.id === id);
    if (!session) return;
    session.messages.push({
      role: 'user', content: prompt,
      meta: { engine: 'api', provider: choice.provider, model: choice.model, thinking: choice.thinking },
    });
    live.set(id, { mode: 'api', text: '', status: 'Waiting for the API reply…' });
    drawStream();
    let result;
    try {
      result = await api.chatSend({ sessionId: id, provider: choice.provider, model: choice.model, prompt, thinking: choice.thinking });
    } catch (error) {
      result = { ok: false, error: error?.message || String(error) };
    }
    live.delete(id);
    await reload();
    if (!result?.ok) {
      const saved = sessions.find((s) => s.id === id)?.messages || [];
      if (!saved.some((m) => m.meta?.error === result.error)) {
        // Nothing was saved: show the error and give the text back.
        failures.set(id, result?.error || 'The request failed.');
        draft = prompt;
        if (ui && !ui.input.value) ui.input.value = prompt;
      }
    }
    if (visible()) { drawList(); drawStream(); }
  }

  async function sendWeb(id, prompt) {
    const session = sessions.find((s) => s.id === id);
    if (!session) return;
    const account = targetAccount(choice.accountId);
    session.messages.push({
      role: 'user', content: prompt,
      meta: {
        engine: 'web', provider: account?.service, accountId: account?.id || choice.accountId,
        accountName: account?.name || '', thinking: choice.thinking,
      },
    });
    live.set(id, {
      mode: 'web', text: '', status: `Opening the ${account?.serviceLabel || 'provider'} session…`,
      accountId: choice.accountId, accountName: account?.name || '',
    });
    drawStream();
    let result;
    try {
      result = await api.webchatSend({ sessionId: id, accountId: choice.accountId, prompt, thinking: choice.thinking });
    } catch (error) {
      result = { ok: false, error: error?.message || String(error) };
    }
    live.delete(id);
    await reload();
    if (!result?.ok && !result?.interrupted) {
      const saved = sessions.find((s) => s.id === id)?.messages || [];
      if (!saved.some((m) => m.meta?.error === result?.error)) {
        failures.set(id, result?.error || 'The web session did not answer.');
        draft = prompt;
        if (ui && !ui.input.value) ui.input.value = prompt;
      }
    }
    if (visible()) { drawList(); drawStream(); }
  }

  async function sendPrompt(rawPrompt) {
    if (!ui) return;
    let prompt = String(rawPrompt ?? ui.input.value).trim();
    if (!prompt) return;
    if (live.has(currentId)) return; // this chat is still replying

    // Slash commands from the composer.
    if (prompt === '/new') { if (rawPrompt === undefined) { draft = ''; ui.input.value = ''; } startNew(); return; }
    if (prompt === '/web' || prompt === '/api') {
      setMode(prompt.slice(1));
      if (rawPrompt === undefined) { draft = ''; ui.input.value = ''; }
      return;
    }

    const key = currentId ?? 'new';
    if (choice.mode === 'web' && !targetAccount(choice.accountId)) {
      failures.set(key, targetAccounts().length
        ? 'Pick an account in the account pill first.'
        : 'Add an account first, then pick it for the web session — or switch the mode pill to API key.');
      drawStream();
      return;
    }
    if (choice.mode === 'api' && !choice.model) {
      failures.set(key, 'Pick an API provider and model first — add keys and providers in Settings.');
      drawStream();
      return;
    }

    ui.send.disabled = true;
    const fromComposer = rawPrompt === undefined;
    const mode = choice.mode === 'web' ? 'web' : 'api';
    const session = await ensureSession(mode);
    if (!session) {
      failures.set(key, 'Could not create a chat session.');
      drawStream();
      return;
    }
    const id = session.id;
    failures.delete(id);
    failures.delete('new');
    if (fromComposer) { draft = ''; ui.input.value = ''; }
    if (mode === 'web') await sendWeb(id, prompt);
    else await sendApi(id, prompt);
  }

  function send() { return sendPrompt(undefined); }

  async function stop() {
    if (!currentId || !live.has(currentId)) return;
    const active = live.get(currentId);
    active.status = 'Stopping…';
    if (ui?.liveStatus) ui.liveStatus.querySelector('.chat-card-text').textContent = 'Stopping…';
    if (active.mode === 'web') {
      try { await api.webchatStop(currentId); } catch { /* the turn also stops on timeout */ }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Data loading                                                            */
  /* ---------------------------------------------------------------------- */

  async function reload() {
    const result = await api.chatSessions();
    if (Array.isArray(result)) sessions = result;
  }

  async function refreshTargets() {
    const result = await api.webchatTargets();
    if (!result || result.error) return false;
    targets = result;
    const accounts = targetAccounts();
    if (!accounts.some((a) => a.id === choice.accountId)) {
      choice.accountId = (accounts.find((a) => a.id === targets.activeId) || accounts[0])?.id || '';
    }
    if (ui && visible()) { fillPickers(); drawStream(); }
    return true;
  }

  async function refreshUsage() {
    if (!ui) return;
    const overview = await api.usageOverview();
    if (!overview || overview.error || !ui) return;
    const s = overview.summary;
    if (!s) return;
    const total = (s.inputTokens || 0) + (s.outputTokens || 0);
    const warnings = overview.warnings?.length || 0;
    ui.usageChip.textContent = `24h ${compact(total)} tokens · ${s.requests} events${warnings ? ` · ${warnings} warning${warnings === 1 ? '' : 's'}` : ''}`;
    ui.usageChip.classList.toggle('has-warning', warnings > 0);
  }

  /* ---------------------------------------------------------------------- */
  /* View lifecycle                                                          */
  /* ---------------------------------------------------------------------- */

  async function build(root) {
    const view = el('div');
    view.id = 'chat-view';
    const list = el('div', 'chat-sessions');
    const search = el('input', 'modal-input');
    Object.assign(search, { type: 'search', placeholder: 'Search chats', value: query });
    search.setAttribute('aria-label', 'Search chats');
    const side = el('div', 'chat-side');
    side.append(button('Start new chat', () => startNew(), 'btn btn-primary'), search, list);

    const title = el('h2', 'chat-title', 'New chat');
    const subtitle = el('p', 'chat-subtitle', '');
    const titles = el('div', 'chat-titles');
    titles.append(title, subtitle);
    const webButton = button('Open web page', () => {
      const account = targetAccount(choice.accountId);
      if (account) openAccount(account.id, 'web');
    }, 'btn btn-ghost');
    webButton.title = 'Use the provider website directly for this account';
    const header = el('div', 'chat-header');
    header.append(titles, webButton);

    const stream = el('div', 'chat-stream');
    stream.setAttribute('aria-live', 'polite');

    const input = el('textarea', 'modal-input');
    Object.assign(input, { placeholder: 'Ask anything, / for commands, @ for context', value: draft });
    input.setAttribute('aria-label', 'Message');
    input.rows = 2;

    const mode = el('select', 'chat-pill');
    mode.setAttribute('aria-label', 'Chat mode');
    mode.append(new Option('Web session', 'web'), new Option('API key', 'api'));
    const account = el('select', 'chat-pill');
    account.setAttribute('aria-label', 'Account');
    const provider = el('select', 'chat-pill');
    provider.setAttribute('aria-label', 'Provider');
    const model = el('select', 'chat-pill');
    model.setAttribute('aria-label', 'Model');
    const webModel = el('select', 'chat-pill');
    webModel.setAttribute('aria-label', 'Web model');
    webModel.title = 'Web sessions answer with the model selected on the provider site.';
    const thinking = el('select', 'chat-pill');
    thinking.setAttribute('aria-label', 'Thinking / effort');
    for (const [value, label] of [['auto', 'Thinking: auto'], ['quick', 'Thinking: quick'], ['balanced', 'Thinking: balanced'], ['deep', 'Thinking: deep']]) {
      thinking.append(new Option(label, value));
    }

    const pill = (select) => {
      const wrap = el('label', 'chat-pill-wrap');
      wrap.append(select);
      return wrap;
    };
    const accountPill = pill(account);
    const providerPill = pill(provider);
    const modelPill = pill(model);
    const webModelPill = pill(webModel);

    const sendButton = button('Send', send, 'btn btn-primary chat-send');
    const stopButton = button('Stop', stop, 'btn chat-stop');
    stopButton.hidden = true;
    const usageChip = el('button', 'chat-usage-chip', '');
    usageChip.type = 'button';
    usageChip.title = 'Open the usage view';
    usageChip.addEventListener('click', () => window.shellViews.open('usage'));

    const row = el('div', 'chat-composer-row');
    row.append(mode, accountPill, providerPill, modelPill, webModelPill, thinking, stopButton, sendButton);
    const composer = el('div', 'chat-composer');
    composer.append(input, row);
    const composerWrap = el('div', 'chat-composer-wrap');
    composerWrap.append(usageChip, composer);
    const main = el('div', 'chat-main');
    main.append(header, stream, composerWrap);
    view.append(side, main);
    root.replaceChildren(view);

    ui = {
      list, stream, input, mode, account, provider, model, webModel, thinking,
      accountPill, providerPill, modelPill, webModelPill, send: sendButton, stop: stopButton,
      usageChip, title, subtitle, webButton, liveStatus: null, liveBody: null, liveBubble: null,
    };
    search.addEventListener('input', () => { query = search.value; drawList(); });
    input.addEventListener('input', () => { draft = input.value; });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
    });
    mode.addEventListener('change', () => setMode(mode.value));
    account.addEventListener('change', () => { choice.accountId = account.value; fillPickers(); drawStream(); });
    provider.addEventListener('change', () => { choice.provider = provider.value; choice.model = ''; fillPickers(); drawStream(); });
    model.addEventListener('change', () => { choice.model = model.value; drawStream(); });
    thinking.addEventListener('change', () => { choice.thinking = thinking.value; });

    const [providerResult] = await Promise.all([
      api.chatProviders(),
      live.size ? null : reload(),
      refreshTargets(),
    ]);
    if (!visible()) return;
    providers = Array.isArray(providerResult) ? providerResult : [];
    fillPickers();
    drawList();
    drawStream();
    refreshUsage();
    input.focus();
  }

  // Opens the chat view on a fresh conversation for one account (web mode).
  async function openForAccount(accountId) {
    await refreshTargets();
    if (accountId && targetAccounts().some((a) => a.id === accountId)) {
      choice.mode = 'web';
      choice.accountId = accountId;
    }
    const liveForAccount = [...live.entries()].find(([, active]) => active.mode === 'web' && active.accountId === accountId);
    currentId = liveForAccount ? liveForAccount[0] : null;
    failures.delete(null);
    failures.delete('new');
    if (window.shellViews.current() === 'chat' && ui) {
      fillPickers();
      drawList();
      drawStream();
      ui.input?.focus();
    } else {
      window.shellViews.open('chat');
    }
  }

  window.chatLayer = { openForAccount };

  window.shellViews.register('chat', {
    button: openButton,
    build: (root) => {
      currentId = live.keys().next().value || null;
      build(root);
    },
  });

  // The top-bar "New chat" button starts a fresh conversation when the view
  // opens without a turn already streaming in the background.
  openButton.addEventListener('click', () => {
    if (window.shellViews.current() === 'chat' && !live.size) startNew();
  });

  // Main asks the renderer to show the chat layer for an account (Ctrl+1–9,
  // routing "select", menu shortcuts) when the default surface is chat.
  api.onChatOpen((payload) => {
    if (payload && typeof payload.accountId === 'string') openForAccount(payload.accountId);
  });

  api.onChatChunk(({ sessionId, text }) => {
    const active = live.get(sessionId);
    if (!active) return;
    active.text += text;
    if (!visible() || sessionId !== currentId) return;
    if (!ui.liveBody) { drawStream(); return; }
    const atBottom = ui.stream.scrollHeight - ui.stream.scrollTop - ui.stream.clientHeight < 120;
    renderMarkdown(ui.liveBody, active.text);
    if (atBottom) ui.stream.scrollTop = ui.stream.scrollHeight;
  });
  api.onChatDone(({ sessionId }) => {
    // sendApi()/sendWeb() reload saved history; this freezes the live bubble right away.
    if (visible() && sessionId === currentId && ui.liveBubble) ui.liveBubble.classList.add('done');
  });

  api.onWebChatChunk(({ sessionId, text }) => {
    const active = live.get(sessionId);
    if (!active) return;
    active.text = text || '';
    if (!visible() || sessionId !== currentId) return;
    if (!ui.liveBody) { drawStream(); return; }
    const atBottom = ui.stream.scrollHeight - ui.stream.scrollTop - ui.stream.clientHeight < 120;
    renderMarkdown(ui.liveBody, active.text);
    if (atBottom) ui.stream.scrollTop = ui.stream.scrollHeight;
  });
  api.onWebChatStatus(({ sessionId, status, label, accountName }) => {
    const active = live.get(sessionId);
    if (!active) return;
    if (label) active.status = label;
    if (accountName) active.accountName = accountName;
    // A fallback switch restarts the reply on another account: drop the old
    // text and show the "Switched to ..." card inline, ahead of the new reply.
    if (status === 'switched') {
      active.text = '';
      active.status = `${accountName ? `${accountName} is answering` : 'Waiting for the next account'}…`;
      const session = sessions.find((s) => s.id === sessionId);
      if (session && label) {
        session.messages.push({ role: 'status', content: label, meta: { engine: 'web', kind: 'switch' } });
        drawList();
      }
    }
    if (!visible() || sessionId !== currentId) return;
    if (status === 'switched' || !ui.liveStatus) drawStream();
    else ui.liveStatus.querySelector('.chat-card-text').textContent = active.status;
  });

  api.onState(() => {
    refreshTargets();
    if (visible()) drawStream();
  });
  api.onUsage(() => { refreshUsage(); });
  api.onRouting(() => { refreshTargets(); });
  window.addEventListener('focus', () => { refreshTargets(); refreshUsage(); });
})();
