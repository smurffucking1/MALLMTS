'use strict';
// Settings dialog. Shares api, els, state and activeDialogClose with app.js.
function openSettings() {
  if (activeDialogClose) activeDialogClose();
  api.setModalOpen(true);

  const h = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const button = (text, onclick, className = 'btn') => h('button', { type: 'button', textContent: text, className, onclick });
  const status = h('p', { className: 'tools-status', role: 'status' });
  const body = h('div', { className: 'settings-body' });
  let data = null;
  let tab = 'providers';
  let openId = '';
  let rules = null; // last rulesets:list result
  let editing = null; // { id, text } while the editor is open

  const close = () => {
    document.removeEventListener('keydown', onKey);
    els.modalRoot.replaceChildren();
    activeDialogClose = null;
    api.setModalOpen(false);
  };
  const onKey = (event) => { if (event.key === 'Escape') close(); };

  // Runs a bridge call, shows its outcome, then redraws from fresh data.
  const run = async (task, done) => {
    status.textContent = 'Working…';
    const result = await task();
    data = await api.settingsGet();
    render();
    status.textContent = result?.error || result?.message || done;
    status.className = `tools-status ${result?.error || result?.ok === false ? 'error' : ''}`;
  };

  function providerForm(p) {
    const inputs = {};
    const form = h('div', { className: 'provider-form' });
    for (const f of p.fields) {
      const multi = f.name === 'serviceAccount';
      const input = h(multi ? 'textarea' : 'input', {
        className: 'modal-input',
        value: f.value,
        placeholder: f.masked ? `${f.masked} (leave blank to keep)`
          : f.name === 'baseUrl' ? p.defaultBaseUrl || 'https://host/v1'
            : f.env.length ? `or set ${f.env.join(' / ')}` : '',
      });
      if (f.secret && !multi) input.type = 'password';
      inputs[f.name] = input;
      form.append(h('label', {}, f.label, input));
    }
    const read = () => Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.value]));
    const row = h('div', { className: 'tools-row' });
    row.append(button(p.saved ? 'Save changes' : 'Save', () => run(async () => {
      const result = await api.providerSave(p.id, read());
      if (result.id) openId = result.id;
      return result;
    }, 'Saved. Ready to use, no restart needed.'), 'btn btn-primary'));
    if (p.saved) row.append(button('Delete saved', () => run(() => api.providerRemove(p.id), 'Saved credentials deleted.')));
    form.append(row);

    if (!p.storeOnly && p.id !== 'new-custom') {
      const model = h('input', { className: 'modal-input', placeholder: 'Model id' });
      model.setAttribute('list', 'model-options');
      const options = h('datalist', { id: 'model-options' }, ...p.models.map((m) => h('option', { value: m })));
      if (data.ai.providerRef === p.id) model.value = data.ai.model;
      form.append(h('label', {}, `Model (${p.models.length} known)`, model, options), h('div', { className: 'tools-row' },
        button('Fetch models', () => run(() => api.providerModels(p.id), 'Model list updated.')),
        button('Test', () => run(() => api.providerTest(p.id, model.value.trim()), 'Connected.')),
        button('Use as default model', () => run(() => api.providerUse(p.id, model.value.trim()), 'Now used for summaries and handoff briefs.'))));
    }
    return form;
  }

  function renderProviders() {
    body.append(h('p', {
      className: 'tools-note',
      textContent: data.encrypted
        ? 'Keys are encrypted with your operating system keychain.'
        : 'Warning: no OS keychain is available, so saved keys are stored unencrypted on this computer.',
    }));
    const blank = {
      id: 'new-custom', label: '+ Add custom OpenAI-compatible endpoint', group: 'Local & custom', defaultBaseUrl: '', models: [], saved: false,
      fields: [['label', 'Name'], ['baseUrl', 'Base URL'], ['apiKey', 'API key', true], ['headers', 'Custom headers (JSON)', true], ['models', 'Models (comma separated)']]
        .map(([name, label, secret]) => ({ name, label, secret, env: [], value: '', masked: '' })),
    };
    let group = '';
    for (const p of [...data.providers, blank]) {
      if (p.group !== group) { group = p.group; body.append(h('h3', { textContent: group })); }
      const key = p.fields.find((f) => f.masked && f.name !== 'headers');
      const state_ = p.id === 'new-custom' ? '' : p.storeOnly && p.configured ? 'Stored only (not usable yet)'
        : p.test ? (p.test.ok ? 'Connected' : 'Test failed')
          : p.configured ? (p.source && p.source !== 'saved' ? `From ${p.source}` : 'Saved, untested') : 'Not set';
      const head = button('', () => { openId = openId === p.id ? '' : p.id; render(); }, `provider-row${p.test?.ok ? ' ok' : ''}`);
      head.append(h('span', { textContent: p.label }), h('code', { textContent: key?.masked || '' }), h('small', { textContent: state_, title: p.test?.message || '' }));
      body.append(head);
      if (openId === p.id) body.append(providerForm(p));
    }
  }

  function renderGeneral() {
    const check = (label, checked, onchange) => h('label', { className: 'check' },
      h('input', { type: 'checkbox', checked, onchange: (e) => onchange(e.target.checked) }), label);
    const pref = (name) => (value) => run(() => api.prefsSave({ [name]: value }), 'Saved.');
    const theme = h('select', { className: 'modal-input', onchange: (e) => api.setTheme(e.target.value) },
      ...THEMES.map((t) => h('option', { value: t, textContent: THEME_LABELS[t] })));
    theme.value = state.theme;
    body.append(
      h('p', { textContent: `Default model: ${data.ai.providerRef ? `${data.ai.providerRef} · ${data.ai.model}` : 'not set (choose one under Providers)'}` }),
      h('label', {}, 'Theme', theme),
      check('Hide snowdrift overlays on chat sites (reload a profile to apply)', data.prefs.hideSnow, pref('hideSnow')),
      check('Start maximized', data.prefs.startMaximized, pref('startMaximized')));
    if (state.platform !== 'linux') body.append(check('Open at login', data.prefs.openAtLogin, pref('openAtLogin')));
  }

  async function loadRulesets() {
    rules = await api.rulesetsList();
    render();
  }

  function renderRulesets() {
    const say = (text, failed = false) => { status.textContent = text; status.className = `tools-status ${failed ? 'error' : ''}`; };
    body.append(h('div', { className: 'tools-row' }, button('Reload', () => loadRulesets())));
    if (!rules) return;
    if (rules.error) { say(rules.error, true); return; }
    for (const item of rules.rulesets) {
      const head = button('', () => {
        editing = editing?.id === item.id ? null : { id: item.id, text: JSON.stringify(item.ruleset, null, 2) || '' };
        render();
      }, `provider-row${item.valid ? ' ok' : ''}`);
      head.append(h('span', { textContent: item.id }), h('code', { textContent: item.file }),
        h('small', { textContent: item.id === rules.activeId ? 'Active' : item.valid ? 'Valid' : 'Invalid' }));
      body.append(head);
      if (!item.valid) body.append(h('p', { className: 'tools-status error', textContent: item.errors.join('; ') }));
      if (editing?.id !== item.id) continue;

      const area = h('textarea', { className: 'modal-input ruleset-editor', value: editing.text, spellcheck: false, ariaLabel: `${item.id} JSON` });
      area.addEventListener('input', () => { editing.text = area.value; });
      const save = button('Save', async () => {
        let parsed;
        try { parsed = JSON.parse(area.value); } catch (error) { say(`Not valid JSON: ${error.message}`, true); return; }
        const result = await api.rulesetsSave(item.id, parsed);
        if (!result.ok) { say((result.errors || [result.error]).join('; '), true); return; }
        await loadRulesets();
        say('Ruleset saved.');
      }, 'btn btn-primary');
      const activate = button('Activate', async () => {
        const result = await api.rulesetsSetActive(item.id);
        if (!result.ok) { say(result.error, true); return; }
        await loadRulesets();
        say(`${item.id} is now active.`);
      });
      body.append(area, h('div', { className: 'tools-row' }, save, activate));
    }
  }

  function render() {
    const scroll = body.scrollTop;
    body.replaceChildren();
    for (const b of tabs.children) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
    if (tab === 'rulesets') renderRulesets();
    else if (data) (tab === 'providers' ? renderProviders : renderGeneral)();
    body.scrollTop = scroll;
  }

  const tabs = h('div', { className: 'tools-tabs' }, ...[['providers', 'Providers & API keys'], ['general', 'General'], ['rulesets', 'Rulesets']].map(([id, label]) => {
    const b = button(label, () => { tab = id; status.textContent = ''; if (id === 'rulesets' && !rules) loadRulesets(); render(); }, 'tools-tab');
    b.dataset.tab = id;
    return b;
  }));
  const dialog = h('div', { className: 'modal settings-modal', role: 'dialog', ariaLabel: 'Settings' },
    h('header', { className: 'tools-head' }, h('h2', { textContent: 'Settings' }), button('×', close, 'icon-btn tools-close')),
    tabs, body, status);
  els.modalRoot.append(h('div', { className: 'modal-overlay' }, dialog));
  activeDialogClose = close;
  document.addEventListener('keydown', onKey);
  api.settingsGet().then((result) => { data = result; if (result.error) status.textContent = result.error; else render(); });
}

// Top bar: menus open the native application menu, which draws above the chat page.
for (const b of document.querySelectorAll('.top-menu-btn')) {
  b.addEventListener('click', () => {
    const rect = b.getBoundingClientRect();
    api.popupMenu(b.textContent.trim(), Math.round(rect.left), Math.round(rect.bottom));
  });
}
document.getElementById('topbar-add-account').addEventListener('click', () => openAdd());
document.getElementById('topbar-theme').addEventListener('click', () => els.themeToggle.click());
document.getElementById('topbar-collapse').addEventListener('click', () => els.collapse.click());
document.getElementById('topbar-settings').addEventListener('click', openSettings);
