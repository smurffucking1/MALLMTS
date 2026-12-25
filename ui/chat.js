'use strict';
// API-key chat: a temporary view. It never renders a provider website.
(() => {
  const openButton = document.getElementById('topbar-chat');
  const live = new Map(); // sessionId -> text streamed so far
  const failures = new Map(); // sessionId -> error from a send that saved nothing
  let sessions = [];
  let providers = [];
  let currentId = null;
  let draft = '';
  let query = '';
  let choice = { provider: '', model: '' };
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

  // Text keeps its newlines; ``` fences become code blocks. textContent only.
  function renderContent(node, content) {
    node.replaceChildren();
    content.split('```').forEach((part, i) => {
      if (i % 2) {
        const pre = el('pre');
        pre.append(el('code', '', part.replace(/^[\w+-]*\n/, '')));
        node.append(pre);
      } else if (part) node.append(el('div', 'chat-text', part));
    });
  }

  function bubble(role, content, meta) {
    const node = el('article', `chat-msg ${role}`);
    node.append(el('span', 'chat-role', role === 'user' ? 'You' : meta?.model || 'Assistant'));
    const body = el('div');
    renderContent(body, content);
    node.append(body);
    if (meta?.error) node.append(el('div', 'chat-error', meta.error));
    return node;
  }

  function drawList() {
    if (!ui) return;
    const needleResults = query ? api.chatSearch(query) : Promise.resolve(sessions);
    needleResults.then((list) => {
      if (!ui || !Array.isArray(list)) return;
      ui.list.replaceChildren(...list.map((s) => {
        const row = button(s.title, () => { currentId = s.id; drawList(); drawStream(); }, 'chat-session');
        row.setAttribute('aria-current', String(s.id === currentId));
        return row;
      }));
      if (!list.length) ui.list.append(el('p', 'home-summary', query ? 'No matching chats.' : 'No chats yet.'));
    });
  }

  function drawStream() {
    if (!ui) return;
    const session = current();
    const nodes = (session?.messages || []).map((m) => bubble(m.role, m.content, m.meta));
    ui.live = null;
    if (live.has(currentId)) {
      ui.live = bubble('assistant', live.get(currentId), { model: choice.model });
      nodes.push(ui.live);
    }
    if (failures.has(currentId)) nodes.push(el('p', 'chat-error', failures.get(currentId)));
    if (!nodes.length) nodes.push(el('p', 'home-summary', 'Send a message to start. API usage is billed by the provider.'));
    ui.stream.replaceChildren(...nodes);
    ui.stream.scrollTop = ui.stream.scrollHeight;
    ui.send.disabled = live.has(currentId) || !choice.model;
  }

  async function reload() {
    const result = await api.chatSessions();
    if (Array.isArray(result)) sessions = result;
  }

  function fillPickers() {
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
  }

  async function send() {
    const prompt = ui.input.value.trim();
    if (!prompt || ui.send.disabled) return;
    ui.send.disabled = true;
    let session = current();
    if (!session) {
      session = await api.chatCreate();
      sessions.unshift(session);
      currentId = session.id;
    }
    const id = session.id;
    failures.delete(id);
    const userMessage = { role: 'user', content: prompt };
    session.messages.push(userMessage);
    live.set(id, '');
    draft = '';
    ui.input.value = '';
    drawStream();
    const result = await api.chatSend({ sessionId: id, ...choice, prompt });
    live.delete(id);
    await reload();
    const saved = sessions.find((s) => s.id === id)?.messages || [];
    if (!result.ok) {
      // If the request never started, nothing was saved: give the text back.
      if (!saved.some((m) => m.meta?.error === result.error)) {
        failures.set(id, result.error);
        draft = prompt;
        if (ui) ui.input.value = prompt;
      }
    }
    if (visible()) { drawList(); drawStream(); }
  }

  async function build(root) {
    const view = el('div');
    view.id = 'chat-view';
    const list = el('div', 'chat-sessions');
    const search = el('input', 'modal-input');
    Object.assign(search, { type: 'search', placeholder: 'Search chats', value: query });
    search.setAttribute('aria-label', 'Search chats');
    const side = el('div', 'chat-side');
    side.append(button('Start new chat', () => { currentId = null; drawList(); drawStream(); ui.input.focus(); }, 'btn btn-primary'), search, list);

    const stream = el('div', 'chat-stream');
    stream.setAttribute('aria-live', 'polite');
    const input = el('textarea', 'modal-input');
    Object.assign(input, { placeholder: 'Ask anything', value: draft });
    input.setAttribute('aria-label', 'Message');
    const provider = el('select', 'modal-input');
    provider.setAttribute('aria-label', 'Provider');
    const model = el('select', 'modal-input');
    model.setAttribute('aria-label', 'Model');
    const sendButton = button('Send', send, 'btn btn-primary');
    const row = el('div', 'chat-composer-row');
    row.append(provider, model, sendButton);
    const composer = el('div', 'chat-composer');
    composer.append(input, row);
    const main = el('div', 'chat-main');
    main.append(stream, composer);
    view.append(side, main);
    root.replaceChildren(view);

    ui = { list, stream, input, provider, model, send: sendButton, live: null };
    search.addEventListener('input', () => { query = search.value; drawList(); });
    input.addEventListener('input', () => { draft = input.value; });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
    });
    provider.addEventListener('change', () => { choice = { provider: provider.value, model: '' }; fillPickers(); });
    model.addEventListener('change', () => { choice.model = model.value; });

    const [result] = await Promise.all([api.chatProviders(), live.size ? null : reload()]);
    if (!visible()) return;
    providers = Array.isArray(result) ? result : [];
    fillPickers();
    drawList();
    drawStream();
    input.focus();
  }

  window.shellViews.register('chat', { button: openButton, build: (root) => { currentId = live.keys().next().value || null; build(root); } });

  api.onChatChunk(({ sessionId, text }) => {
    if (!live.has(sessionId)) return;
    live.set(sessionId, live.get(sessionId) + text);
    if (!visible() || sessionId !== currentId || !ui.live) return;
    const atBottom = ui.stream.scrollHeight - ui.stream.scrollTop - ui.stream.clientHeight < 80;
    renderContent(ui.live.lastElementChild, live.get(sessionId));
    if (atBottom) ui.stream.scrollTop = ui.stream.scrollHeight;
  });
  api.onChatDone(({ sessionId }) => {
    // send() reloads saved history; this freezes the live bubble right away.
    if (visible() && sessionId === currentId && ui.live) ui.live.classList.add('done');
  });
})();
