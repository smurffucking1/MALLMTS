'use strict';

const api = window.claudeMulti;

const els = {
  accounts: document.getElementById('account-list'),
  add: document.getElementById('add-account'),
  empty: document.getElementById('empty'),
  emptyAdd: document.getElementById('empty-add'),
  collapse: document.getElementById('collapse'),
  themeToggle: document.getElementById('theme-toggle'),
  toolsBtn: document.getElementById('tools-btn'),
  modalRoot: document.getElementById('modal-root'),
  shortcutHint: document.querySelector('.shortcut-hint'),
  footHint: document.querySelector('.foot-hint'),
};

const THEMES = ['light', 'dark', 'midnight', 'sepia'];
const THEME_LABELS = { light: 'Light', dark: 'Dark', midnight: 'Midnight', sepia: 'Sepia' };
const THEME_ICONS = {
  light: '<circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 1.6v1.5M8 12.9v1.5M1.6 8h1.5M12.9 8h1.5M3.5 3.5l1 1M11.5 11.5l1 1M12.5 3.5l-1 1M4.5 11.5l-1 1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>',
  dark: '<path d="M13.4 9.6A5.6 5.6 0 0 1 6.4 2.6a5.6 5.6 0 1 0 7 7Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>',
  midnight: '<path d="M12.6 9.9A5.2 5.2 0 0 1 6.1 3.4a5.2 5.2 0 1 0 6.5 6.5Z" fill="currentColor"/><path d="M11.6 2.2v2.6M10.3 3.5h2.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
  sepia: '<path d="M3 3.2h8.4a1.6 1.6 0 0 1 1.6 1.6v8.4H4.6A1.6 1.6 0 0 1 3 11.6V3.2Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M3 11.4c1.8 0 2.6-1 2.6-2.5M8 5.5h2.6" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
};

/* Custom dropdown ---------------------------------------------------------- *
 * Replaces every native <select>: the trigger keeps focus, options render in
 * one body-level #dropdown-menu portal, and keyboard/outside-click closing is
 * handled here so callers only supply options + an onChange callback.        */

let dropdownMenuEl = null;

function closeDropdownMenu() {
  if (dropdownMenuEl) {
    dropdownMenuEl.remove();
    dropdownMenuEl = null;
  }
}

function openDropdownMenu(trigger, options, currentValue, onPick) {
  closeDropdownMenu();
  const menu = document.createElement('div');
  menu.id = 'dropdown-menu';
  menu.className = 'dropdown-menu';
  menu.setAttribute('role', 'listbox');
  menu.dataset.trigger = trigger.id || '';
  dropdownMenuEl = menu;

  let index = Math.max(0, options.findIndex((o) => o.value === currentValue));

  const render = () => {
    menu.replaceChildren(...options.map((opt, i) => {
      const el = document.createElement('div');
      el.className = 'dropdown-option' + (i === index ? ' dropdown-option--selected' : '');
      el.dataset.value = opt.value ?? '';
      el.textContent = opt.label || opt.value || '';
      el.setAttribute('role', 'option');
      el.setAttribute('aria-selected', i === index ? 'true' : 'false');
      el.addEventListener('click', () => choose(i));
      return el;
    }));
  };

  const close = () => {
    menu.remove();
    if (dropdownMenuEl === menu) dropdownMenuEl = null;
    document.removeEventListener('mousedown', onOut, true);
    document.removeEventListener('keydown', onKey, true);
  };

  const choose = (i) => {
    const picked = options[i];
    if (!picked) return;
    close();
    onPick(picked.value);
  };

  const onOut = (event) => {
    if (menu.contains(event.target) || event.target === trigger) return;
    close();
  };

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      trigger.focus();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      index = Math.min(options.length - 1, index + 1);
      render();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      index = Math.max(0, index - 1);
      render();
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      choose(index);
    }
  };

  render();
  document.body.append(menu);
  const rect = trigger.getBoundingClientRect();
  const height = menu.offsetHeight || 0;
  const flip = rect.bottom + height > window.innerHeight - 8 && rect.top - height > 8;
  menu.style.left = `${rect.left}px`;
  menu.style.top = flip ? `${Math.max(8, rect.top - height)}px` : `${rect.bottom}px`;
  menu.style.minWidth = `${Math.max(trigger.offsetWidth, 180)}px`;
  document.addEventListener('mousedown', onOut, true);
  document.addEventListener('keydown', onKey, true);
  menu.querySelector('.dropdown-option--selected')?.scrollIntoView({ block: 'nearest' });
}

function makeDropdownTrigger({ id, ariaLabel, options, value, onChange, className = 'dropdown-trigger modal-input' }) {
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.id = id;
  trigger.className = className;
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  if (ariaLabel) trigger.setAttribute('aria-label', ariaLabel);
  let currentOptions = options;

  const syncLabel = () => {
    const chosen = currentOptions.find((o) => o.value === trigger.value);
    trigger.textContent = (chosen?.label || chosen?.value) || '—';
    trigger.dataset.value = trigger.value;
  };

  trigger.value = value ?? '';
  syncLabel();

  trigger.addEventListener('click', () => {
    if (dropdownMenuEl) {
      closeDropdownMenu();
      return;
    }
    openDropdownMenu(trigger, currentOptions, trigger.value, (picked) => {
      const changed = picked !== trigger.value;
      trigger.value = picked;
      syncLabel();
      if (onChange) onChange(picked);
      // Native <select>-compatible event so generic listeners keep working.
      if (changed) trigger.dispatchEvent(new Event('change', { bubbles: true }));
    });
  });

  // Lets callers swap the option list (e.g. when profiles change).
  trigger.setOptions = (next, nextValue) => {
    currentOptions = next;
    if (nextValue !== undefined) {
      const changed = nextValue !== trigger.value;
      trigger.value = nextValue;
      syncLabel();
      if (changed) trigger.dispatchEvent(new Event('change', { bubbles: true }));
    } else {
      syncLabel();
    }
  };
  // Programmatic value assignment that keeps the visible label in sync.
  trigger.setValue = (nextValue) => {
    const changed = nextValue !== trigger.value;
    trigger.value = nextValue;
    syncLabel();
    if (changed) trigger.dispatchEvent(new Event('change', { bubbles: true }));
  };
  return trigger;
}

const SERVICE_FALLBACK = [
  { id: 'claude', label: 'Claude', accent: '#c96442' },
  { id: 'deepseek', label: 'DeepSeek', accent: '#4d6bfe' },
  { id: 'chatgpt', label: 'ChatGPT', accent: '#10a37f' },
  { id: 'gemini', label: 'Gemini', accent: '#4285f4' },
  { id: 'grok', label: 'Grok', accent: '#5b6470' },
  { id: 'kimi', label: 'Kimi', accent: '#7b61ff' },
  { id: 'qwen', label: 'Qwen', accent: '#615ced' },
  { id: 'mistral', label: 'Mistral', accent: '#fa520f' },
  { id: 'perplexity', label: 'Perplexity', accent: '#118f8f' },
  { id: 'zai', label: 'Z.ai (GLM)', accent: '#3b82f6' },
];

let state = {
  accounts: [], activeId: null, sidebarWidth: 268, theme: 'light', services: SERVICE_FALLBACK, lastService: 'deepseek',
};
const statuses = new Map();
const limitedAccounts = new Map(); // accountId -> phrase, from usage detection
let openMenuId = null;
let activeDialogClose = null;
let appliedTheme = null;
let handoffDialogHandler = null;

function availableServices() {
  return Array.isArray(state.services) && state.services.length ? state.services : SERVICE_FALLBACK;
}

function serviceMeta(account) {
  const services = availableServices();
  const id = account?.service || 'claude';
  return services.find((s) => s.id === id) || services[0];
}

/* ------------------------------------------------------------------------ */
/* Small helpers                                                            */
/* ------------------------------------------------------------------------ */

const ICONS = {
  dots: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="3.2" r="1.25" fill="currentColor"/><circle cx="8" cy="8" r="1.25" fill="currentColor"/><circle cx="8" cy="12.8" r="1.25" fill="currentColor"/></svg>',
  pencil: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10.9 2.6 2.5 2.5-8 8-3.2.7.7-3.2 8-8Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/></svg>',
  reload: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.8v3.4H9.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
  download: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2v7.6M5.2 7.2 8 10l2.8-2.8M3 12.6h10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
  upload: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 10.4V2.8M5.2 5.4 8 2.6l2.8 2.8M3 12.8h10" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
  trash: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.8 4.4h10.4M6.2 4.4V2.9h3.6v1.5M4.1 4.4l.7 8.2h6.4l.7-8.2M6.6 6.8v3.4M9.4 6.8v3.4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>',
};

function icon(name) {
  const span = document.createElement('span');
  span.className = 'menu-icon';
  span.innerHTML = ICONS[name] || '';
  return span;
}

function initials(name) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'C';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function dotKindFor(status, limited = false) {
  if (status.error) return 'error';
  if (status.loading) return 'loading';
  if (limited) return 'limited';
  return '';
}

function statusText(status, limited = false, account = null) {
  if (status.error) return typeof status.error === 'string' ? status.error : 'Could not load';
  if (status.loading) return 'Loading…';
  if (limited) return 'Usage limit reached';
  return status.title || (account ? serviceMeta(account).label : 'claude.ai');
}

function activeAccount() {
  return state.accounts.find((a) => a.id === state.activeId) || null;
}

function plural(count, word) {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* fall through to execCommand */ }
  const scratch = document.createElement('textarea');
  scratch.value = text;
  scratch.style.position = 'fixed';
  scratch.style.opacity = '0';
  document.body.append(scratch);
  scratch.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  scratch.remove();
  return ok;
}

/* ------------------------------------------------------------------------ */
/* Rendering                                                                */
/* ------------------------------------------------------------------------ */

function render() {
  const collapsed = state.sidebarWidth <= 120;
  const theme = THEMES.includes(state.theme) ? state.theme : 'light';

  document.body.classList.toggle('sidebar-collapsed', collapsed);
  document.documentElement.dataset.theme = theme;
  document.body.dataset.platform = state.platform || '';
  if (appliedTheme !== theme) {
    appliedTheme = theme;
    els.themeToggle.innerHTML = `<svg class="theme-icon" viewBox="0 0 16 16" aria-hidden="true">${THEME_ICONS[theme]}</svg>`;
  }
  els.themeToggle.title = `Theme: ${THEME_LABELS[theme]} — click to switch`;
  els.themeToggle.setAttribute('aria-label', `Theme: ${THEME_LABELS[theme]}. Switch theme`);

  els.collapse.title = collapsed ? 'Expand sidebar (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)';
  els.collapse.setAttribute('aria-label', els.collapse.title);
  els.empty.hidden = state.accounts.length > 0;

  els.accounts.replaceChildren(...state.accounts.map(renderAccount));
  positionOpenMenu();

  const count = state.accounts.length;
  els.footHint.textContent = count ? `${plural(count, 'account')} saved` : 'No accounts yet';
  els.shortcutHint.textContent = count >= 2 ? 'Ctrl+1–9 switch · Ctrl+T add' : 'Ctrl+T adds an account';
}

function renderAccount(account) {
  const status = statuses.get(account.id) || {};
  const limited = limitedAccounts.has(account.id);
  const svc = serviceMeta(account);
  const item = document.createElement('div');
  item.className = 'account'
    + (account.id === state.activeId ? ' active' : '')
    + (openMenuId === account.id ? ' menu-open' : '')
    + (limited ? ' limited' : '');
  item.dataset.id = account.id;
  item.dataset.service = svc.id;

  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'account-main';
  main.title = `${account.name} — ${svc.label}`;
  if (account.id === state.activeId) main.setAttribute('aria-current', 'page');
  main.addEventListener('click', () => openAccount(account.id));

  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.style.setProperty('--account-color', account.color);
  avatar.textContent = initials(account.name);
  const mark = document.createElement('span');
  mark.className = 'service-mark';
  mark.style.setProperty('--service-accent', svc.accent);
  mark.textContent = svc.label.slice(0, 1).toUpperCase();
  mark.title = svc.label;
  avatar.append(mark);
  const dotKind = dotKindFor(status, limited);
  if (dotKind) {
    const dot = document.createElement('span');
    dot.className = `status-dot ${dotKind}`;
    avatar.append(dot);
  }

  const meta = document.createElement('span');
  meta.className = 'account-meta';

  const name = document.createElement('span');
  name.className = 'account-name';
  name.textContent = account.name;

  const sub = document.createElement('span');
  sub.className = 'account-sub';
  sub.textContent = statusText(status, limited, account);

  meta.append(name, sub);

  const kebab = document.createElement('button');
  kebab.type = 'button';
  kebab.className = 'kebab';
  kebab.setAttribute('aria-label', `Options for ${account.name}`);
  kebab.append(icon('dots'));
  kebab.addEventListener('click', (event) => {
    event.stopPropagation();
    openMenuId = openMenuId === account.id ? null : account.id;
    render();
  });

  main.append(avatar, meta);
  item.append(main, kebab);
  return item;
}

// Keep the popover out of the scrolling list's overflow clip by anchoring it
// to the viewport (fixed) once the row exists in the DOM.
function positionOpenMenu() {
  if (openMenuId === null) return;

  const account = state.accounts.find((a) => a.id === openMenuId);
  const row = [...els.accounts.querySelectorAll('.account')].find((el) => el.dataset.id === openMenuId);
  const kebab = row?.querySelector('.kebab');
  if (!account || !row || !kebab) {
    openMenuId = null;
    return;
  }

  const menu = renderMenu(account);
  row.append(menu);

  const rect = kebab.getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const margin = 8;

  let left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin));
  let top = rect.bottom + 4;
  if (top + height > window.innerHeight - margin) top = rect.top - height - 4;
  top = Math.max(margin, top);

  Object.assign(menu.style, {
    position: 'fixed',
    top: `${top}px`,
    left: `${left}px`,
    right: 'auto',
    bottom: 'auto',
  });
}

function renderMenu(account) {
  const menu = document.createElement('div');
  menu.className = 'account-menu';
  menu.setAttribute('role', 'menu');

  menu.append(menuItem('Rename', 'pencil', () => {
    openMenuId = null;
    render();
    openRename(account);
  }));

  menu.append(menuItem('Reload', 'reload', () => {
    openMenuId = null;
    render();
    api.reloadAccount(account.id);
  }));

  menu.append(menuSeparator());

  menu.append(menuItem('Export login…', 'download', () => {
    openMenuId = null;
    render();
    exportLoginWithNotice(account.id);
  }));

  menu.append(menuItem('Import login…', 'upload', () => {
    openMenuId = null;
    render();
    importLoginWithNotice(account.id);
  }));

  menu.append(menuSeparator());

  menu.append(menuItem('Remove…', 'trash', () => {
    openMenuId = null;
    render();
    openRemove(account);
  }, true));

  return menu;
}

function menuItem(label, iconName, onClick, danger = false) {
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  if (danger) button.classList.add('danger');
  button.append(icon(iconName), document.createTextNode(label));
  button.addEventListener('click', onClick);
  return button;
}

function menuSeparator() {
  const sep = document.createElement('div');
  sep.className = 'menu-sep';
  sep.setAttribute('role', 'separator');
  return sep;
}

// Status events fire often on claude.ai: patch the row instead of rebuilding
// the list, so menus, clicks and keyboard focus survive.
function updateAccountRow(id) {
  const row = [...els.accounts.querySelectorAll('.account')].find((el) => el.dataset.id === id);
  if (!row) return;

  const account = state.accounts.find((a) => a.id === id) || { id, service: 'claude' };
  const status = statuses.get(id) || {};
  const limited = limitedAccounts.has(id);
  row.classList.toggle('limited', limited);
  const sub = row.querySelector('.account-sub');
  if (sub) sub.textContent = statusText(status, limited, account);

  const avatar = row.querySelector('.avatar');
  if (!avatar) return;
  avatar.querySelector('.status-dot')?.remove();
  const dotKind = dotKindFor(status, limited);
  if (dotKind) {
    const dot = document.createElement('span');
    dot.className = `status-dot ${dotKind}`;
    avatar.append(dot);
  }
}

/* ------------------------------------------------------------------------ */
/* Dialogs                                                                  */
/* ------------------------------------------------------------------------ */

function openDialog({
  title, message, input = false, value = '', placeholder = '', confirmLabel = 'Save',
  danger = false, hideCancel = false, select = null, onConfirm,
}) {
  if (activeDialogClose) activeDialogClose();

  const previouslyFocused = document.activeElement;
  api.setModalOpen(true);

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const form = document.createElement('form');
  form.className = 'modal';
  form.setAttribute('role', 'dialog');
  form.setAttribute('aria-modal', 'true');
  form.setAttribute('aria-label', title);

  const heading = document.createElement('h2');
  heading.textContent = title;

  const body = document.createElement('p');
  body.textContent = message;

  form.append(heading, body);

  let field = null;
  if (input) {
    field = document.createElement('input');
    field.className = 'modal-input';
    field.type = 'text';
    field.maxLength = 40;
    field.value = value;
    field.placeholder = placeholder;
    field.autocomplete = 'off';
    field.spellcheck = false;
    form.append(field);
  }

  let picker = null;
  if (select) {
    const wrap = document.createElement('div');
    wrap.className = 'field dialog-field';
    const label = document.createElement('label');
    label.htmlFor = 'dialog-select-trigger';
    label.textContent = select.label || '';
    picker = makeDropdownTrigger({
      id: 'dialog-select-trigger',
      ariaLabel: select.label || 'Select',
      options: select.options || [],
      value: select.value || '',
      className: 'dropdown-trigger modal-input',
    });
    wrap.append(label, picker);
    form.append(wrap);
  }

  const actions = document.createElement('div');
  actions.className = 'modal-actions';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'btn btn-ghost';
  cancel.textContent = 'Cancel';

  const confirm = document.createElement('button');
  confirm.type = 'submit';
  confirm.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  confirm.textContent = confirmLabel;

  if (hideCancel) actions.append(confirm);
  else actions.append(cancel, confirm);
  form.append(actions);

  const close = () => {
    document.removeEventListener('keydown', onKeyDown);
    els.modalRoot.replaceChildren();
    activeDialogClose = null;
    api.setModalOpen(false);
    if (previouslyFocused && previouslyFocused.isConnected) previouslyFocused.focus();
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  cancel.addEventListener('click', close);
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) close();
  });

  form.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const focusable = [...form.querySelectorAll('input, textarea, select, button')].filter((el) => !el.disabled && !el.hidden);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const result = field ? field.value.trim() : undefined;
    const picked = picker ? picker.value : undefined;
    close();
    Promise.resolve(onConfirm(result, picked)).catch((error) => console.error('Dialog action failed:', error));
  });

  document.addEventListener('keydown', onKeyDown);
  overlay.append(form);
  els.modalRoot.append(overlay);
  activeDialogClose = close;
  requestAnimationFrame(() => (field || picker || confirm).focus());
}

function openAdd(presetService) {
  const services = availableServices();
  const initial = services.some((s) => s.id === presetService)
    ? presetService
    : (services.some((s) => s.id === state.lastService) ? state.lastService : 'deepseek');
  openDialog({
    title: 'Add an account',
    message: 'Pick the AI website this profile opens. Each account keeps its own saved login, so every profile stays signed in separately.',
    input: true,
    placeholder: 'e.g. Work, Personal, DeepSeek #2',
    select: {
      label: 'Website',
      value: initial,
      options: services.map((s) => ({ value: s.id, label: s.label })),
    },
    confirmLabel: 'Add account',
    onConfirm: async (name, service) => {
      state = await api.addAccount(name, service);
      render();
    },
  });
}

function openRename(account) {
  openDialog({
    title: 'Rename account',
    message: 'This name only appears in this app. It does not change anything on Claude.',
    input: true,
    value: account.name,
    confirmLabel: 'Save name',
    onConfirm: async (name) => {
      state = await api.renameAccount(account.id, name);
      render();
    },
  });
}

function openRemove(account) {
  openDialog({
    title: `Remove “${account.name}”?`,
    message: 'Its saved login and local data will be deleted from this app. You can add it again later, but you’ll have to sign in again.',
    confirmLabel: 'Remove account',
    danger: true,
    onConfirm: async () => {
      state = await api.removeAccount(account.id);
      render();
    },
  });
}

function openNotice(title, message) {
  openDialog({
    title,
    message,
    confirmLabel: 'Done',
    hideCancel: true,
    onConfirm() {},
  });
}

/* ------------------------------------------------------------------------ */
/* Opening accounts (custom chat layer by default, provider page on request) */
/* ------------------------------------------------------------------------ */

function defaultSurface() {
  return state.prefs?.defaultSurface === 'web' ? 'web' : 'chat';
}

// Opens an account on the chosen surface. 'chat' keeps the page offscreen and
// shows the OpenCode-style chat view bound to this account; 'web' shows the
// provider's own page (the classic flow).
async function openAccount(id, surface) {
  const mode = surface || defaultSurface();
  if (mode === 'chat' && window.chatLayer?.openForAccount) {
    // Open the chat shell view first so the provider page never flashes, then
    // make the account active in the background.
    await window.chatLayer.openForAccount(id);
    await api.activateAccount(id, { background: true });
    return;
  }
  await api.activateAccount(id, { surface: 'web' });
}

/* ------------------------------------------------------------------------ */
/* Login tokens (export / import)                                           */
/* ------------------------------------------------------------------------ */

async function exportLoginWithNotice(accountId) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return;
  const result = await api.exportLogin(accountId);
  if (result?.canceled) return;
  if (result?.ok) {
    openNotice(
      'Login exported',
      `Saved ${plural(result.cookieCount, 'login token')} for “${account.name}” to:\n${result.path}\n\nKeep this file private — anyone with it can sign in to this account.`,
    );
  } else {
    openNotice('Export failed', result?.error || 'Unknown error');
  }
}

async function importLoginWithNotice(accountId) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return;
  const result = await api.importLogin(accountId);
  if (result?.canceled) return;
  if (result?.ok) {
    openNotice(
      'Login imported',
      `Imported ${plural(result.cookieCount, 'login token')} into “${account.name}”. The account page was reloaded.`,
    );
  } else {
    openNotice('Import failed', result?.error || 'Unknown error');
  }
}

/* ------------------------------------------------------------------------ */
/* Memory brief & tools dialog                                              */
/* ------------------------------------------------------------------------ */

function handoffStatusLabel(status) {
  if (status === 'sent') return 'Sent to next profile';
  if (status === 'prefilled') return 'Inserted — press Enter to send';
  if (status === 'ready') return 'Saved, not sent';
  return status || 'Ready';
}

function combinedBrief(memory, account) {
  const parts = [];
  const shared = (memory?.shared || '').trim();
  const own = (account && memory?.accounts?.[account.id] || '').trim();
  if (shared) parts.push(`Shared context (all profiles):\n${shared}`);
  if (own) parts.push(`Profile context (${account ? account.name : 'current profile'}):\n${own}`);
  const facts = account && Array.isArray(memory?.facts?.[account.id]) ? memory.facts[account.id] : [];
  if (facts.length) {
    const terms = [...new Set(`${shared}\n${own}`.toLowerCase().match(/[a-z0-9]{3,}/g) || [])].slice(0, 80);
    const ranked = [...facts]
      .map((fact) => {
        const hay = String(fact.content || '').toLowerCase();
        return { fact, score: terms.reduce((count, term) => count + (hay.includes(term) ? 1 : 0), 0) };
      })
      .sort((a, b) => b.score - a.score || String(b.fact.updatedAt || '').localeCompare(String(a.fact.updatedAt || '')));
    const lines = [];
    let size = 0;
    for (const { fact } of ranked) {
      if (lines.length >= 12) break;
      const line = `- (${fact.category}) ${fact.content}`;
      if (lines.length && size + line.length > 1200) continue;
      lines.push(line);
      size += line.length;
    }
    if (lines.length) parts.push(`Known user facts (auto-extracted for ${account ? account.name : 'this profile'}):\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

function makeField(labelText, control, hintText, idForLabel) {
  const wrap = document.createElement('div');
  wrap.className = 'field';
  const label = document.createElement('label');
  if (idForLabel) label.htmlFor = idForLabel;
  label.append(document.createTextNode(labelText));
  if (hintText) {
    const small = document.createElement('small');
    small.textContent = hintText;
    label.append(small);
  }
  wrap.append(label, control);
  return wrap;
}

function makeTextarea(id, placeholder) {
  const area = document.createElement('textarea');
  area.id = id;
  area.className = 'modal-input textarea';
  area.placeholder = placeholder;
  area.spellcheck = false;
  return area;
}

function openTools(initialTab = 'memory') {
  if (activeDialogClose) activeDialogClose();

  const account = activeAccount();
  const previouslyFocused = document.activeElement;
  api.setModalOpen(true);

  const overlay = document.createElement('div');
  overlay.className = 'modal-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'modal tools-modal';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', 'Memory brief and tools');

  /* Header --------------------------------------------------------------- */

  const head = document.createElement('header');
  head.className = 'tools-head';
  const heading = document.createElement('h2');
  heading.textContent = 'Memory & tools';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'icon-btn tools-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.title = 'Close (Esc)';
  closeBtn.textContent = '×';
  head.append(heading, closeBtn);

  /* Tabs ----------------------------------------------------------------- */

  const tabDefs = [
    ['memory', 'Memory brief'],
    ['ai', 'AI summarizer'],
    ['handoff', 'Auto handoff'],
    ['login', 'Login tokens'],
  ];
  const tabBar = document.createElement('div');
  tabBar.className = 'tools-tabs';
  tabBar.setAttribute('role', 'tablist');

  const panes = new Map();
  const tabs = new Map();

  for (const [key, label] of tabDefs) {
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.className = 'tools-tab';
    tab.dataset.tab = key;
    tab.textContent = label;
    tab.setAttribute('role', 'tab');
    tab.addEventListener('click', () => selectTab(key));
    tabs.set(key, tab);
    tabBar.append(tab);

    const pane = document.createElement('section');
    pane.className = 'tools-pane';
    pane.dataset.pane = key;
    pane.setAttribute('role', 'tabpanel');
    panes.set(key, pane);
  }

  const body = document.createElement('div');
  body.className = 'tools-body';

  /* Memory pane ---------------------------------------------------------- */

  const memoryPane = panes.get('memory');

  const memoryLead = document.createElement('p');
  memoryLead.className = 'tools-lead';
  memoryLead.textContent = 'A brief is a short handoff note. Scan the open page to build one — the summariser engine from the AI tab distills it into bullets so another profile (on Claude, DeepSeek or any other site) can pick up with far fewer tokens. The shared brief is added for every profile.';

  const accountArea = makeTextarea('brief-account', 'No brief for this profile yet. Scan the page or write one here.');
  const accountName = document.createElement('small');
  accountName.id = 'brief-account-name';
  accountName.textContent = account ? account.name : 'no active account';
  const accountField = document.createElement('div');
  accountField.className = 'field';
  const accountLabel = document.createElement('label');
  accountLabel.htmlFor = 'brief-account';
  accountLabel.append(document.createTextNode('This profile’s brief'), accountName);
  accountField.append(accountLabel, accountArea);

  const sharedArea = makeTextarea('brief-shared', 'Optional context that should follow you into every profile…');
  const sharedField = makeField('Shared brief (all profiles)', sharedArea, 'added to every profile', 'brief-shared');

  const memoryRow = document.createElement('div');
  memoryRow.className = 'tools-row';
  const scanBtn = document.createElement('button');
  scanBtn.type = 'button';
  scanBtn.id = 'scan-page';
  scanBtn.className = 'btn btn-primary';
  scanBtn.textContent = 'Scan page';
  scanBtn.title = 'Read the active account page and summarize it into this profile’s brief';
  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.id = 'save-brief';
  saveBtn.className = 'btn';
  saveBtn.textContent = 'Save';
  const insertBtn = document.createElement('button');
  insertBtn.type = 'button';
  insertBtn.id = 'insert-brief';
  insertBtn.className = 'btn';
  insertBtn.textContent = 'Insert into chat';
  insertBtn.title = 'Paste the shared brief + this profile’s brief into the open chat box';
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.id = 'copy-brief';
  copyBtn.className = 'btn';
  copyBtn.textContent = 'Copy';
  memoryRow.append(scanBtn, saveBtn, insertBtn, copyBtn);

  const memoryStatus = document.createElement('p');
  memoryStatus.id = 'memory-status';
  memoryStatus.className = 'tools-status';
  memoryStatus.setAttribute('role', 'status');

  /* Agentic memory: auto-extracted facts for this profile */
  const factsField = document.createElement('div');
  factsField.className = 'field';
  factsField.id = 'facts-field';
  const factsLabel = document.createElement('span');
  factsLabel.className = 'field-label';
  factsLabel.textContent = 'Agentic memory — facts extracted from this profile’s messages';
  const factsHint = document.createElement('p');
  factsHint.className = 'tools-note facts-hint';
  factsHint.textContent = 'First-person preferences, decisions, habits and profile details are picked up automatically on Scan page, Extract from page and during handoff. Relevant facts are added to Insert into chat, Copy and the continuation prompt.';
  const factsList = document.createElement('div');
  factsList.id = 'facts-list';
  factsList.className = 'facts-list';
  const factsRow = document.createElement('div');
  factsRow.className = 'tools-row';
  const factInput = document.createElement('input');
  factInput.type = 'text';
  factInput.id = 'fact-input';
  factInput.className = 'modal-input fact-input';
  factInput.placeholder = 'Add a fact manually…';
  factInput.autocomplete = 'off';
  const addFactBtn = document.createElement('button');
  addFactBtn.type = 'button';
  addFactBtn.id = 'add-fact';
  addFactBtn.className = 'btn';
  addFactBtn.textContent = 'Add fact';
  const extractFactsBtn = document.createElement('button');
  extractFactsBtn.type = 'button';
  extractFactsBtn.id = 'extract-facts';
  extractFactsBtn.className = 'btn';
  extractFactsBtn.textContent = 'Extract from page';
  extractFactsBtn.title = 'Read your own messages on the active profile’s page and save any new facts';
  const clearFactsBtn = document.createElement('button');
  clearFactsBtn.type = 'button';
  clearFactsBtn.id = 'clear-facts';
  clearFactsBtn.className = 'btn';
  clearFactsBtn.textContent = 'Clear facts';
  factsRow.append(factInput, addFactBtn, extractFactsBtn, clearFactsBtn);
  factsField.append(factsLabel, factsHint, factsList, factsRow);

  const divider = document.createElement('div');
  divider.className = 'tools-divider';

  const otherField = document.createElement('div');
  otherField.className = 'field';
  otherField.id = 'other-profiles';
  const otherLabel = document.createElement('span');
  otherLabel.className = 'field-label';
  otherLabel.textContent = 'Pull context from another profile';
  const pickerTrigger = makeDropdownTrigger({
    id: 'profile-picker',
    ariaLabel: 'Pull context from another profile',
    options: [{ value: '', label: 'No other briefs yet' }],
    value: '',
    className: 'dropdown-trigger modal-input',
  });
  const pickerRow = document.createElement('div');
  pickerRow.className = 'account-brief-list';
  const pickerItem = document.createElement('div');
  pickerItem.className = 'account-brief-item';
  pickerItem.style.padding = '0';
  pickerItem.style.border = '0';
  pickerItem.style.background = 'transparent';
  pickerItem.append(pickerTrigger);
  const appendBtn = document.createElement('button');
  appendBtn.type = 'button';
  appendBtn.id = 'append-profile';
  appendBtn.className = 'btn';
  appendBtn.textContent = 'Append';
  pickerRow.append(pickerItem, appendBtn);
  otherField.append(otherLabel, pickerRow);

  const memoryNote = document.createElement('p');
  memoryNote.className = 'tools-note';
  memoryNote.textContent = 'Insert into chat puts the combined brief straight into the message box without sending it. Scan page needs the active account to be signed in and showing a conversation.';

  memoryPane.append(memoryLead, accountField, sharedField, memoryRow, memoryStatus, factsField, divider, otherField, memoryNote);

  /* AI pane -------------------------------------------------------------- */

  const aiPane = panes.get('ai');

  const aiLead = document.createElement('p');
  aiLead.className = 'tools-lead';
  aiLead.textContent = 'Choose what summarizes a scanned page, an automatic handoff or a Test summariser run. Chat website opens a hidden new chat in one of your signed-in profiles (DeepSeek first when you have one, otherwise the current or next available profile) — no API key needed, but it uses a little of that profile’s usage. The API option calls any OpenAI-compatible /chat/completions endpoint. Local is offline and extractive. If the chosen engine fails, the other AI route is tried, and the local brief is kept as a last resort.';

  const engineTrigger = makeDropdownTrigger({
    id: 'ai-engine',
    ariaLabel: 'Summarizer engine',
    options: [
      { value: 'web', label: 'Chat website (free — runs in a signed-in profile)' },
      { value: 'api', label: 'OpenAI-compatible API (base URL + model + key)' },
      { value: 'local', label: 'Built-in local summariser (offline, no AI)' },
    ],
    value: 'web',
  });
  const engineField = document.createElement('div');
  engineField.className = 'field';
  const engineLabel = document.createElement('label');
  engineLabel.htmlFor = 'ai-engine';
  engineLabel.textContent = 'Summarizer engine';
  engineField.append(engineLabel, engineTrigger);

  /* DeepSeek website engine */

  const webSection = document.createElement('div');
  webSection.id = 'ai-web-section';
  webSection.className = 'ai-section';

  const profileTrigger = makeDropdownTrigger({
    id: 'ai-profile',
    ariaLabel: 'Profile used for web summaries',
    options: [{ value: '', label: 'No profiles yet' }],
    value: '',
  });
  const profileField = document.createElement('div');
  profileField.className = 'field';
  const profileLabel = document.createElement('label');
  profileLabel.htmlFor = 'ai-profile';
  profileLabel.textContent = 'Profile used for web summaries';
  profileField.append(profileLabel, profileTrigger);

  const addDsBtn = document.createElement('button');
  addDsBtn.type = 'button';
  addDsBtn.id = 'add-deepseek-profile';
  addDsBtn.className = 'btn';
  addDsBtn.textContent = 'Add a DeepSeek profile';
  addDsBtn.title = 'DeepSeek profiles are preferred for web summaries when present';
  addDsBtn.addEventListener('click', () => openAdd('deepseek'));
  const webRow = document.createElement('div');
  webRow.className = 'tools-row';
  webRow.append(addDsBtn);

  const profileEmpty = document.createElement('p');
  profileEmpty.id = 'ai-profile-empty';
  profileEmpty.className = 'tools-note';
  profileEmpty.textContent = 'No profiles yet — add an account in the sidebar and sign in once. Web summaries can run inside any signed-in profile (DeepSeek, Claude, ChatGPT, …).';

  const webNote = document.createElement('p');
  webNote.className = 'tools-note';
  webNote.textContent = 'Each summary opens a hidden new chat in that profile’s site, types the page or conversation text there, and reads the reply back. Your visible conversation is left alone, but the summary chat is added to that profile’s site history and counts toward its usage. DeepSeek profiles are chosen first for their free web plan; otherwise the current or first available profile is used.';

  webSection.append(profileField, webRow, profileEmpty, webNote);

  /* OpenAI-compatible API engine */

  const apiSection = document.createElement('div');
  apiSection.id = 'ai-api-section';
  apiSection.className = 'ai-section';

  const urlInput = document.createElement('input');
  urlInput.type = 'text';
  urlInput.id = 'ai-url';
  urlInput.className = 'modal-input';
  urlInput.placeholder = 'https://api.openai.com/v1';
  urlInput.spellcheck = false;
  urlInput.autocomplete = 'off';

  const modelInput = document.createElement('input');
  modelInput.type = 'text';
  modelInput.id = 'ai-model';
  modelInput.className = 'modal-input';
  modelInput.placeholder = 'gpt-4o-mini';
  modelInput.spellcheck = false;
  modelInput.autocomplete = 'off';

  const keyInput = document.createElement('input');
  keyInput.type = 'password';
  keyInput.id = 'ai-key';
  keyInput.className = 'modal-input';
  keyInput.placeholder = 'sk-… or oc_sk_… (encrypted via the OS keychain when available)';
  keyInput.autocomplete = 'off';

  const presetRow = document.createElement('div');
  presetRow.className = 'tools-row';
  const openaiPreset = document.createElement('button');
  openaiPreset.type = 'button';
  openaiPreset.className = 'btn';
  openaiPreset.textContent = 'OpenAI preset';
  openaiPreset.addEventListener('click', () => {
    urlInput.value = 'https://api.openai.com/v1';
    modelInput.value = 'gpt-4o-mini';
  });
  const ollamaPreset = document.createElement('button');
  ollamaPreset.type = 'button';
  ollamaPreset.className = 'btn';
  ollamaPreset.textContent = 'Local Ollama preset';
  ollamaPreset.addEventListener('click', () => {
    urlInput.value = 'http://localhost:11434/v1';
    modelInput.value = 'llama3.2';
  });
  const opencodeGoPreset = document.createElement('button');
  opencodeGoPreset.type = 'button';
  opencodeGoPreset.className = 'btn';
  opencodeGoPreset.id = 'preset-opencode-go';
  opencodeGoPreset.textContent = 'OpenCode Go preset';
  opencodeGoPreset.title = 'Uses your oc_sk_… key on the OpenCode Go gateway (subscription models such as deepseek-v4.1-flash)';
  opencodeGoPreset.addEventListener('click', () => {
    urlInput.value = 'https://opencode.ai/inference/go/openai/v1';
    modelInput.value = 'deepseek-v4.1-flash';
  });
  const opencodeConsolePreset = document.createElement('button');
  opencodeConsolePreset.type = 'button';
  opencodeConsolePreset.className = 'btn';
  opencodeConsolePreset.id = 'preset-opencode-console';
  opencodeConsolePreset.textContent = 'OpenCode Console preset';
  opencodeConsolePreset.title = 'Uses your oc_sk_… key on OpenCode Console pay-as-you-go / free models';
  opencodeConsolePreset.addEventListener('click', () => {
    urlInput.value = 'https://opencode.ai/inference/openai/v1';
    modelInput.value = 'deepseek-v4.1-flash-free';
  });
  presetRow.append(openaiPreset, ollamaPreset, opencodeGoPreset, opencodeConsolePreset);

  apiSection.append(
    makeField('Base URL', urlInput, 'OpenAI-compatible API root', 'ai-url'),
    makeField('Model', modelInput, 'used for summaries', 'ai-model'),
    makeField('API key', keyInput, 'optional for local endpoints', 'ai-key'),
    presetRow,
  );

  /* Local engine */

  const localSection = document.createElement('div');
  localSection.id = 'ai-local-section';
  localSection.className = 'ai-section';
  const localNote = document.createElement('p');
  localNote.className = 'tools-note';
  localNote.textContent = 'Uses the built-in extractive summariser: picks key sentences from the page locally. No network and no model, but less polished than DeepSeek.';
  localSection.append(localNote);

  const saveAiBtn = document.createElement('button');
  saveAiBtn.type = 'button';
  saveAiBtn.id = 'save-ai';
  saveAiBtn.className = 'btn btn-primary';
  saveAiBtn.textContent = 'Save AI settings';
  const testAiBtn = document.createElement('button');
  testAiBtn.type = 'button';
  testAiBtn.id = 'test-ai';
  testAiBtn.className = 'btn';
  testAiBtn.textContent = 'Test summariser';
  testAiBtn.title = 'Run the saved summariser engine once on a short test note and show the reply or the exact error';
  const saveAiRow = document.createElement('div');
  saveAiRow.className = 'tools-row';
  saveAiRow.append(saveAiBtn, testAiBtn);

  const aiStatus = document.createElement('p');
  aiStatus.id = 'ai-status';
  aiStatus.className = 'tools-status';
  aiStatus.setAttribute('role', 'status');

  const refreshEngineSections = () => {
    const engine = engineTrigger.value;
    webSection.hidden = engine !== 'web';
    apiSection.hidden = engine !== 'api';
    localSection.hidden = engine !== 'local';
  };
  // makeDropdownTrigger dispatches a real 'change' event on pick, so this
  // behaves exactly like the old <select> change listener.
  engineTrigger.addEventListener('change', refreshEngineSections);

  const refreshAiProfiles = () => {
    const deepSeek = state.accounts.filter((a) => a.service === 'deepseek');
    const chosen = mem.ai?.profileId || '';
    const serviceLabel = (id) => serviceMeta({ service: id }).label;
    const autoLabel = !state.accounts.length
      ? 'No profiles yet'
      : deepSeek.length
        ? 'Auto — DeepSeek first, then the current profile'
        : 'Auto — current profile first (DeepSeek preferred if added)';
    const options = [{ value: '', label: autoLabel }];
    for (const a of state.accounts) options.push({ value: a.id, label: `${a.name} · ${serviceLabel(a.service)}` });
    // Keep the previously chosen profile if it still exists, else fall back to Auto.
    const nextValue = state.accounts.some((a) => a.id === chosen) ? chosen : '';
    profileTrigger.setOptions(options, nextValue);
    profileTrigger.disabled = !state.accounts.length;
    addDsBtn.hidden = deepSeek.length > 0;
    profileEmpty.hidden = state.accounts.length > 0;
  };

  aiPane.append(aiLead, engineField, webSection, apiSection, localSection, saveAiRow, aiStatus);

  /* Handoff pane --------------------------------------------------------- */

  const handoffPane = panes.get('handoff');

  const handoffLead = document.createElement('p');
  handoffLead.className = 'tools-lead';
  handoffLead.textContent = 'While profiles are open on their chat sites, the app checks their pages for usage-limit notices. When one hits a limit, it saves the whole conversation to a Markdown file, condenses it with the summariser from the AI tab, then continues on the next profile that still has usage: switches to it, inserts the brief plus your last prompt, and sends it.';

  const makeToggle = (id, labelText) => {
    const label = document.createElement('label');
    label.className = 'toggle-row';
    label.htmlFor = id;
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    const span = document.createElement('span');
    span.textContent = labelText;
    label.append(input, span);
    return { label, input };
  };
  const enabledToggle = makeToggle('handoff-enabled', 'Watch open pages for usage limits and hand off automatically');
  const switchToggle = makeToggle('handoff-switch', 'Switch to the next profile that still has usage');
  const sendToggle = makeToggle('handoff-send', 'Send the continuation automatically (off: leave it in the chat box to review first)');
  enabledToggle.input.checked = false;
  switchToggle.input.checked = false;
  sendToggle.input.checked = false;
  const toggleList = document.createElement('div');
  toggleList.className = 'toggle-list';
  toggleList.append(enabledToggle.label, switchToggle.label, sendToggle.label);

  const handoffRow = document.createElement('div');
  handoffRow.className = 'tools-row';
  const runHandoffBtn = document.createElement('button');
  runHandoffBtn.type = 'button';
  runHandoffBtn.id = 'handoff-run';
  runHandoffBtn.className = 'btn btn-primary';
  runHandoffBtn.textContent = 'Hand off active profile now';
  const openFileBtn = document.createElement('button');
  openFileBtn.type = 'button';
  openFileBtn.id = 'handoff-open-file';
  openFileBtn.className = 'btn';
  openFileBtn.textContent = 'Open last file';
  const folderBtn = document.createElement('button');
  folderBtn.type = 'button';
  folderBtn.id = 'handoff-folder';
  folderBtn.className = 'btn';
  folderBtn.textContent = 'Open folder';
  const copyPromptBtn = document.createElement('button');
  copyPromptBtn.type = 'button';
  copyPromptBtn.id = 'handoff-copy';
  copyPromptBtn.className = 'btn';
  copyPromptBtn.textContent = 'Copy last continuation';
  handoffRow.append(runHandoffBtn, openFileBtn, folderBtn, copyPromptBtn);

  const handoffStatus = document.createElement('p');
  handoffStatus.id = 'handoff-status';
  handoffStatus.className = 'tools-status';
  handoffStatus.setAttribute('role', 'status');

  const handoffLast = document.createElement('div');
  handoffLast.id = 'handoff-last';
  handoffLast.className = 'handoff-last';

  const handoffLimited = document.createElement('div');
  handoffLimited.id = 'handoff-limited';
  handoffLimited.className = 'handoff-last';

  const handoffHistory = document.createElement('div');
  handoffHistory.id = 'handoff-history';
  handoffHistory.className = 'handoff-last';

  const handoffManageRow = document.createElement('div');
  handoffManageRow.className = 'tools-row';
  const clearLimitsBtn = document.createElement('button');
  clearLimitsBtn.type = 'button';
  clearLimitsBtn.id = 'handoff-clear-limits';
  clearLimitsBtn.className = 'btn';
  clearLimitsBtn.textContent = 'Clear limit flags';
  const clearHistoryBtn = document.createElement('button');
  clearHistoryBtn.type = 'button';
  clearHistoryBtn.id = 'handoff-clear-history';
  clearHistoryBtn.className = 'btn';
  clearHistoryBtn.textContent = 'Clear history';
  handoffManageRow.append(clearLimitsBtn, clearHistoryBtn);

  const handoffNote = document.createElement('p');
  handoffNote.className = 'tools-note';
  handoffNote.textContent = 'Detection is heuristic: it watches visible page text on open tabs every 4 seconds and may miss a limit dialog if a site changes its wording — use “Hand off active profile now” anytime. When a limit notice gives a reset time (“try again in 2 hours”, “resets at 5pm”, “tomorrow”), the profile unlocks itself automatically once that time passes. Transcript files contain the full conversation and are saved to Documents\\Model Multi\\handoffs, so keep them private.';

  handoffPane.append(handoffLead, toggleList, handoffRow, handoffStatus, handoffLast, handoffLimited, handoffHistory, handoffManageRow, handoffNote);

  /* Login pane ----------------------------------------------------------- */

  const loginPane = panes.get('login');

  const loginLead = document.createElement('p');
  loginLead.className = 'tools-lead';
  loginLead.textContent = 'Login tokens are the saved site session (cookies plus local storage) for the active profile. Export writes them to a JSON file you can import on another machine or profile. Import accepts Model Multi exports AND session cookies exported from your normal browser: Cookie-Editor JSON, or a Netscape cookies.txt from “Get cookies.txt LOCALLY”. Sign in to the site in Chrome/Edge/Firefox, export its cookies, then import the file here — it replaces this profile’s saved login for its site and reloads the page. Claude only needs its cookies; DeepSeek also needs its local-storage userToken (the extra step below).';
  loginLead.style.whiteSpace = 'pre-line';

  const loginAccount = document.createElement('p');
  loginAccount.className = 'tools-lead';
  loginAccount.id = 'login-account';
  loginAccount.style.marginBottom = '14px';
  loginAccount.textContent = account
    ? `Active profile: ${account.name} (${serviceMeta(account).label})`
    : 'Add an account first to export or import a login.';

  const loginRow = document.createElement('div');
  loginRow.className = 'tools-row';
  const exportBtn = document.createElement('button');
  exportBtn.type = 'button';
  exportBtn.id = 'export-login';
  exportBtn.className = 'btn btn-primary';
  exportBtn.textContent = 'Export current account…';
  const importBtn = document.createElement('button');
  importBtn.type = 'button';
  importBtn.id = 'import-login';
  importBtn.className = 'btn';
  importBtn.textContent = 'Import into current account…';
  loginRow.append(exportBtn, importBtn);

  const loginStatus = document.createElement('p');
  loginStatus.id = 'login-status';
  loginStatus.className = 'tools-status';
  loginStatus.setAttribute('role', 'status');

  const storageBox = document.createElement('div');
  storageBox.className = 'handoff-last login-storage';
  const storageHeading = document.createElement('div');
  storageHeading.className = 'handoff-line';
  const storageKey = document.createElement('span');
  storageKey.className = 'handoff-key';
  storageKey.textContent = 'DeepSeek extra step';
  const storageTitle = document.createElement('span');
  storageTitle.className = 'handoff-val';
  storageTitle.textContent = 'DeepSeek keeps its login in local storage (userToken) as well as the ds_session_id cookie. A cookie file alone leaves it signed out — copy the token from your normal browser and paste it here.';
  storageHeading.append(storageKey, storageTitle);
  const storageSteps = document.createElement('p');
  storageSteps.className = 'tools-note';
  storageSteps.textContent = '1. In your normal browser open chat.deepseek.com while signed in.  2. Press F12 → Console (type allow pasting and press Enter if Chrome/Edge asks), run: copy(localStorage.getItem("userToken")) — it prints undefined, which is normal; the token is now on your clipboard. (Or open Application → Local Storage → https://chat.deepseek.com and copy the userToken value.)  3. Click your DeepSeek profile in Model Multi’s sidebar (so it is the active profile), click the box below and press Ctrl+V, then Apply.  Check the copy worked in the console with: localStorage.getItem("userToken").length (expect more than 20).';
  storageSteps.style.whiteSpace = 'pre-line';
  const storageInput = document.createElement('textarea');
  storageInput.id = 'browser-storage-input';
  storageInput.className = 'storage-input';
  storageInput.rows = 3;
  storageInput.spellcheck = false;
  storageInput.placeholder = '{"value":"…","__version":"0"}  — or another site’s localStorage JSON';
  storageInput.setAttribute('aria-label', 'Browser local storage value');
  const storageBtn = document.createElement('button');
  storageBtn.type = 'button';
  storageBtn.id = 'import-browser-storage';
  storageBtn.className = 'btn';
  storageBtn.textContent = 'Apply browser local storage';
  storageBtn.disabled = !account;
  storageBox.append(storageHeading, storageSteps, storageInput, storageBtn);

  const loginNote = document.createElement('p');
  loginNote.className = 'tools-note';
  loginNote.textContent = 'Treat exported files and this token like passwords — anyone with them can sign in to that account. Only cookies for this profile’s own site are accepted on import. Importing browser cookies signs this profile in without retyping the password; if a site still shows signed out, it needs local storage the cookie file did not include — apply it above (DeepSeek) or sign in once inside the profile instead.';

  loginPane.append(loginLead, loginAccount, loginRow, loginStatus, storageBox, loginNote);

  /* Assemble ------------------------------------------------------------- */

  for (const key of panes.keys()) body.append(panes.get(key));
  dialog.append(head, tabBar, body);
  overlay.append(dialog);

  const setTab = (key) => {
    for (const [tabKey, tab] of tabs) {
      const active = tabKey === key;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
    }
    for (const [paneKey, pane] of panes) pane.hidden = paneKey !== key;
  };

  const selectTab = (key) => {
    if (!panes.has(key)) key = 'memory';
    if (briefsDirty && loaded) saveBriefs().catch(() => { /* edits stay in the fields */ });
    setTab(key);
    const focusTarget = key === 'memory' ? (account ? accountArea : sharedArea)
      : key === 'ai' ? engineTrigger
        : key === 'handoff' ? runHandoffBtn
          : (account ? exportBtn : importBtn);
    requestAnimationFrame(() => focusTarget?.focus());
  };

  /* Behavior ------------------------------------------------------------- */

  let mem = { shared: '', accounts: {}, facts: {}, ai: { baseUrl: '', model: '', apiKey: '' } };
  let loaded = false;
  let busy = false;
  let briefsDirty = false;
  const markDirty = () => { briefsDirty = true; };

  const setMemoryStatus = (text, kind = '') => {
    memoryStatus.textContent = text;
    memoryStatus.className = `tools-status${kind ? ` ${kind}` : ''}`;
  };

  const setMemoryBusy = (value) => {
    busy = value;
    saveBtn.disabled = value || !loaded;
    scanBtn.disabled = value || !loaded || !account;
    insertBtn.disabled = value || !loaded || !account;
    copyBtn.disabled = value || !loaded;
    // Saving before the fields are filled would overwrite the stored API key with blanks.
    saveAiBtn.disabled = value || !loaded;
    testAiBtn.disabled = value || !loaded;
    if (loaded) renderFacts();
  };

  const FACT_LABELS = { preference: 'Preference', decision: 'Decision', pattern: 'Habit', profile: 'Profile', note: 'Note' };

  const renderFacts = () => {
    const list = account && Array.isArray(mem?.facts?.[account.id]) ? mem.facts[account.id] : [];
    factsList.replaceChildren();
    addFactBtn.disabled = busy || !account;
    extractFactsBtn.disabled = busy || !account;
    clearFactsBtn.disabled = busy || !list.length;
    factInput.disabled = !account;
    if (!list.length) {
      const empty = document.createElement('p');
      empty.className = 'tools-note facts-empty';
      empty.textContent = account
        ? 'No facts yet — click Extract from page, scan the page, or add one above.'
        : 'Open a profile to keep facts for it.';
      factsList.append(empty);
      return;
    }
    for (const fact of list) {
      const row = document.createElement('div');
      row.className = 'fact-item';
      const badge = document.createElement('span');
      badge.className = `fact-cat fact-cat-${fact.category || 'note'}`;
      badge.textContent = FACT_LABELS[fact.category] || fact.category || 'Note';
      const text = document.createElement('span');
      text.className = 'fact-text';
      text.textContent = fact.content || '';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'icon-btn fact-remove';
      remove.setAttribute('aria-label', `Remove fact: ${fact.content || ''}`);
      remove.title = 'Remove this fact';
      remove.textContent = '×';
      remove.addEventListener('click', async () => {
        if (busy || !account) return;
        remove.disabled = true;
        try {
          mem = await api.removeFact(account.id, fact.key);
          renderFacts();
          setMemoryStatus('Fact removed.', 'ok');
        } catch (error) {
          setMemoryStatus(`Could not remove fact: ${error.message}`, 'error');
        }
      });
      row.append(badge, text, remove);
      factsList.append(row);
    }
  };

  const addFactFromInput = async () => {
    if (busy || !account) return;
    const value = factInput.value.trim();
    if (!value) {
      setMemoryStatus('Type a fact first.', 'error');
      factInput.focus();
      return;
    }
    addFactBtn.disabled = true;
    try {
      const result = await api.addFact(account.id, value);
      if (!result?.ok) {
        setMemoryStatus(result?.error || 'Could not add that fact.', 'error');
        return;
      }
      mem = result.snapshot || mem;
      factInput.value = '';
      renderFacts();
      setMemoryStatus(result.added ? 'Fact saved to this profile’s memory.' : 'That fact is already saved.', 'ok');
    } catch (error) {
      setMemoryStatus(`Could not add fact: ${error.message}`, 'error');
    } finally {
      addFactBtn.disabled = busy || !account;
    }
  };

  const refreshProfilePicker = () => {
    const sources = state.accounts
      .filter((a) => a.id !== state.activeId && (mem.accounts?.[a.id] || '').trim())
      .sort((a, b) => a.name.localeCompare(b.name));
    const options = sources.length
      ? sources.map((a) => ({ value: a.id, label: a.name }))
      : [{ value: '', label: 'No other briefs yet' }];
    const previous = pickerTrigger.value;
    pickerTrigger.setOptions(options, sources.some((a) => a.id === previous) ? previous : options[0].value);
    otherField.hidden = !account || sources.length === 0;
  };

  const saveBriefs = async () => {
    let next = await api.saveMemory('shared', sharedArea.value);
    if (state.activeId) next = await api.saveMemory(state.activeId, accountArea.value);
    mem = next;
    briefsDirty = false;
    refreshProfilePicker();
    return mem;
  };

  accountArea.addEventListener('input', markDirty);
  sharedArea.addEventListener('input', markDirty);

  scanBtn.addEventListener('click', async () => {
    if (busy || !account) return;
    setMemoryBusy(true);
    setMemoryStatus('Reading the open page and writing a brief…');
    try {
      await saveBriefs();
      const result = await api.scanMemory();
      if (result?.error) {
        setMemoryStatus(result.error, 'error');
        return;
      }
      accountArea.value = result.brief || '';
      mem = await api.saveMemory(state.activeId, accountArea.value);
      renderFacts();
      const factNote = result.facts?.added
        ? ` Saved ${result.facts.added} new fact${result.facts.added === 1 ? '' : 's'} to agentic memory.`
        : '';
      if (result.usedAI) {
        setMemoryStatus(`Summarized with ${result.model} from ${Number(result.sourceChars || 0).toLocaleString()} characters.${factNote}`, 'ok');
      } else if (result.aiError) {
        const detail = String(result.aiError);
        setMemoryStatus(`${detail.length > 360 ? `${detail.slice(0, 357)}…` : detail} Kept a local extractive brief instead.${factNote}`, 'error');
      } else {
        setMemoryStatus(`Local summary from ${Number(result.sourceChars || 0).toLocaleString()} characters. Add a model in the AI tab for sharper briefs.${factNote}`, 'ok');
      }
    } catch (error) {
      setMemoryStatus(`Scan failed: ${error.message}`, 'error');
    } finally {
      setMemoryBusy(false);
    }
  });

  addFactBtn.addEventListener('click', addFactFromInput);
  factInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      addFactFromInput();
    }
  });

  extractFactsBtn.addEventListener('click', async () => {
    if (busy || !account) return;
    setMemoryBusy(true);
    setMemoryStatus('Reading your messages on the open page for facts…');
    try {
      const result = await api.extractFacts();
      if (!result?.ok) {
        setMemoryStatus(result?.error || 'Could not extract facts from this page.', 'error');
        return;
      }
      mem = result.snapshot || mem;
      renderFacts();
      if (!result.extracted) setMemoryStatus('No new personal facts found in your messages on this page.', 'ok');
      else if (result.added || result.updated) setMemoryStatus(`Extracted ${result.extracted} fact${result.extracted === 1 ? '' : 's'} — ${result.added} new, ${result.updated} updated (${result.total} stored).`, 'ok');
      else setMemoryStatus(`All ${result.extracted} extracted fact${result.extracted === 1 ? ' is' : 's are'} already saved.`, 'ok');
    } catch (error) {
      setMemoryStatus(`Fact extraction failed: ${error.message}`, 'error');
    } finally {
      setMemoryBusy(false);
    }
  });

  clearFactsBtn.addEventListener('click', async () => {
    if (busy || !account) return;
    clearFactsBtn.disabled = true;
    try {
      mem = await api.clearFacts(account.id);
      renderFacts();
      setMemoryStatus('Cleared facts for this profile.', 'ok');
    } catch (error) {
      setMemoryStatus(`Could not clear facts: ${error.message}`, 'error');
    }
  });

  saveBtn.addEventListener('click', async () => {
    if (busy) return;
    saveBtn.disabled = true;
    try {
      await saveBriefs();
      setMemoryStatus('Brief saved.', 'ok');
    } catch (error) {
      setMemoryStatus(`Could not save: ${error.message}`, 'error');
    } finally {
      saveBtn.disabled = !loaded;
    }
  });

  insertBtn.addEventListener('click', async () => {
    if (busy || !account) return;
    setMemoryBusy(true);
    setMemoryStatus('Inserting into the chat box…');
    try {
      await saveBriefs();
      const text = combinedBrief(mem, account);
      if (!text.trim()) {
        setMemoryStatus('Both briefs are empty — scan the page or write one first.', 'error');
        return;
      }
      const result = await api.insertMemory(text);
      if (result?.ok) setMemoryStatus(result.message || 'Inserted into the chat box.', 'ok');
      else setMemoryStatus(result?.message || 'Could not insert into the chat box.', 'error');
    } catch (error) {
      setMemoryStatus(`Insert failed: ${error.message}`, 'error');
    } finally {
      setMemoryBusy(false);
    }
  });

  copyBtn.addEventListener('click', async () => {
    if (busy) return;
    try {
      await saveBriefs();
      const text = combinedBrief(mem, account);
      if (!text.trim()) {
        setMemoryStatus('Nothing to copy yet — scan the page or write a brief first.', 'error');
        return;
      }
      const copied = await copyText(text);
      setMemoryStatus(copied ? 'Combined brief copied to the clipboard.' : 'Could not access the clipboard.', copied ? 'ok' : 'error');
    } catch (error) {
      setMemoryStatus(`Copy failed: ${error.message}`, 'error');
    }
  });

  appendBtn.addEventListener('click', () => {
    if (!account || !pickerTrigger.value) return;
    const source = state.accounts.find((a) => a.id === pickerTrigger.value);
    const other = (mem.accounts?.[pickerTrigger.value] || '').trim();
    if (!source || !other) return;
    const own = accountArea.value.trim();
    accountArea.value = [own, `From ${source.name}:\n${other}`].filter(Boolean).join('\n\n');
    refreshProfilePicker();
    setMemoryStatus(`Appended “${source.name}”’s brief below. Edit it, then Save.`, 'ok');
    accountArea.focus();
  });

  saveAiBtn.addEventListener('click', async () => {
    saveAiBtn.disabled = true;
    try {
      const saved = await api.setAiConfig({
        engine: engineTrigger.value,
        profileId: profileTrigger.value,
        baseUrl: urlInput.value,
        model: modelInput.value,
        apiKey: keyInput.value,
      });
      const autoFixedBase = Boolean(saved.autoFixedBase);
      const { autoFixedBase: _fixed, ...aiSnapshot } = saved;
      mem.ai = aiSnapshot;
      engineTrigger.value = saved.engine || 'web';
      urlInput.value = saved.baseUrl || '';
      modelInput.value = saved.model || '';
      keyInput.value = saved.apiKey || '';
      refreshAiProfiles();
      refreshEngineSections();
      if (saved.engine === 'web') {
        const chosen = state.accounts.find((a) => a.id === saved.profileId)
          || state.accounts.find((a) => a.service === 'deepseek')
          || state.accounts.find((a) => a.id === state.activeId)
          || state.accounts[0];
        const label = chosen ? `${chosen.name} (${serviceMeta(chosen).label})` : '';
        aiStatus.textContent = chosen
          ? `Saved. Web summaries open a hidden chat in ${label}${saved.baseUrl && saved.model ? '; the API is tried if that fails' : ''}.`
          : 'Saved, but there are no profiles yet — add one and sign in, otherwise summaries fall back to the API or the local engine.';
        aiStatus.className = `tools-status ${chosen ? 'ok' : 'error'}`;
      } else if (saved.engine === 'api') {
        const ready = Boolean(saved.baseUrl && saved.model);
        const fixed = autoFixedBase ? 'OpenCode key detected — Base URL switched to the OpenCode Go gateway. ' : '';
        aiStatus.textContent = fixed + (ready
          ? `Saved. Summaries call ${saved.model} at ${saved.baseUrl}; the chat website is tried if the API fails.`
          : 'Saved. Add a base URL and model to use the API; until then summaries use the web chat or local engine.');
        aiStatus.className = `tools-status ${ready ? 'ok' : ''}`;
      } else {
        aiStatus.textContent = 'Saved. Summaries use the built-in local summariser.';
        aiStatus.className = 'tools-status ok';
      }
    } catch (error) {
      aiStatus.textContent = `Could not save: ${error.message}`;
      aiStatus.className = 'tools-status error';
    } finally {
      saveAiBtn.disabled = false;
    }
  });

  testAiBtn.addEventListener('click', async () => {
    testAiBtn.disabled = true;
    aiStatus.textContent = engineTrigger.value === 'local' ? 'Testing the local summariser…' : 'Testing the saved summariser engine — a chat website can take up to a couple of minutes to reply…';
    aiStatus.className = 'tools-status';
    try {
      const result = await api.testAiSummary();
      if (result?.ok) {
        const preview = String(result.brief || '').replace(/\s+/g, ' ').slice(0, 160);
        const secs = (Number(result.ms || 0) / 1000).toFixed(1);
        aiStatus.textContent = `Works — ${result.model || result.engine} replied in ${secs}s: “${preview}${preview.length >= 160 ? '…' : ''}”`;
        aiStatus.className = 'tools-status ok';
      } else {
        aiStatus.textContent = `Summariser failed: ${result?.error || 'unknown error'}`;
        aiStatus.className = 'tools-status error';
      }
    } catch (error) {
      aiStatus.textContent = `Summariser test failed: ${error.message}`;
      aiStatus.className = 'tools-status error';
    } finally {
      testAiBtn.disabled = false;
    }
  });

  const setLoginStatus = (text, kind = '') => {
    loginStatus.textContent = text;
    loginStatus.className = `tools-status${kind ? ` ${kind}` : ''}`;
  };

  const setLoginBusy = (value) => {
    exportBtn.disabled = value || !account;
    importBtn.disabled = value || !account;
  };

  exportBtn.addEventListener('click', async () => {
    if (!account) return;
    setLoginBusy(true);
    try {
      setLoginStatus('Choose where to save the export file…');
      const result = await api.exportLogin(account.id);
      if (result?.canceled) setLoginStatus('');
      else if (result?.ok) setLoginStatus(`Saved ${plural(result.cookieCount, 'login token')} to ${result.path}`, 'ok');
      else setLoginStatus(result?.error || 'Export failed.', 'error');
    } catch (error) {
      setLoginStatus(`Export failed: ${error.message}`, 'error');
    } finally {
      setLoginBusy(false);
    }
  });

  importBtn.addEventListener('click', async () => {
    if (!account) return;
    setLoginBusy(true);
    try {
      setLoginStatus('Choose a login export or browser cookie file…');
      const result = await api.importLogin(account.id);
      if (result?.canceled) setLoginStatus('');
      else if (result?.ok) {
        const warning = result.needsStorage
          ? ` ${result.serviceLabel || 'This site'} also needs its browser local storage (userToken) — paste it in the extra step below, otherwise it stays signed out.`
          : '';
        setLoginStatus(`Imported ${plural(result.cookieCount, 'login token')}. The page is reloading with the new session.${warning}`, result.needsStorage ? '' : 'ok');
      } else setLoginStatus(result?.error || 'Import failed.', 'error');
    } catch (error) {
      setLoginStatus(`Import failed: ${error.message}`, 'error');
    } finally {
      setLoginBusy(false);
    }
  });

  storageBtn.addEventListener('click', async () => {
    if (!account) return;
    const text = storageInput.value.trim();
    if (!text) {
      setLoginStatus('Paste the browser local storage value first (DeepSeek: userToken).', 'error');
      storageInput.focus();
      return;
    }
    storageBtn.disabled = true;
    try {
      setLoginStatus('Applying browser local storage…');
      const result = await api.importBrowserStorage(account.id, text);
      if (result?.ok) {
        storageInput.value = '';
        setLoginStatus(`Saved ${plural(result.keyCount, 'local storage entry')} into “${result.accountName}” and opened the site again. If it still shows signed out, refresh once (Ctrl+R) and make sure the ds_session_id cookie was imported too.`, 'ok');
      } else {
        setLoginStatus(result?.error || 'Could not apply the browser local storage.', 'error');
      }
    } catch (error) {
      setLoginStatus(`Could not apply the browser local storage: ${error.message}`, 'error');
    } finally {
      storageBtn.disabled = !account;
    }
  });

  /* Auto handoff --------------------------------------------------------- */

  let handoffBusy = false;
  let lastHandoff = null;

  const setHandoffStatus = (text, kind = '') => {
    handoffStatus.textContent = text;
    handoffStatus.className = `tools-status${kind ? ` ${kind}` : ''}`;
  };

  let limitedNow = [];
  let historyNow = [];

  const addHandoffLine = (container, key, value) => {
    if (!value) return;
    const row = document.createElement('div');
    row.className = 'handoff-line';
    const k = document.createElement('span');
    k.className = 'handoff-key';
    k.textContent = key;
    const v = document.createElement('span');
    v.className = 'handoff-val';
    v.textContent = value;
    row.append(k, v);
    container.append(row);
  };

  const renderLimited = () => {
    handoffLimited.replaceChildren();
    handoffLimited.hidden = limitedNow.length === 0;
    clearLimitsBtn.disabled = limitedNow.length === 0;
    if (!limitedNow.length) return;
    const heading = document.createElement('div');
    heading.className = 'handoff-line';
    heading.innerHTML = '<span class="handoff-key">Paused</span>';
    const title = document.createElement('span');
    title.className = 'handoff-val';
    title.textContent = `${limitedNow.length} profile${limitedNow.length === 1 ? '' : 's'} flagged at a usage limit`;
    heading.append(title);
    handoffLimited.append(heading);
    for (const item of limitedNow) {
      const resetText = item.resetAt ? ` · resets ${new Date(item.resetAt).toLocaleString()}` : '';
      addHandoffLine(handoffLimited, item.name || 'Profile', `${item.phrase || 'usage limit'}${resetText}`);
    }
  };

  const renderHistory = () => {
    handoffHistory.replaceChildren();
    handoffHistory.hidden = historyNow.length === 0;
    clearHistoryBtn.disabled = historyNow.length === 0;
    if (!historyNow.length) return;
    for (const entry of historyNow.slice(0, 8)) {
      const route = entry.toAccountName
        ? `${entry.fromAccountName || 'Unknown'} → ${entry.toAccountName}`
        : `${entry.fromAccountName || 'Unknown'}`;
      const status = handoffStatusLabel(entry.status);
      const when = entry.at ? ` · ${new Date(entry.at).toLocaleString()}` : '';
      addHandoffLine(handoffHistory, 'Past', `${route} · ${status}${when}`);
    }
  };

  const renderHandoffLast = (record) => {
    handoffLast.replaceChildren();
    if (!record) {
      const empty = document.createElement('p');
      empty.className = 'tools-note';
      empty.textContent = 'No handoff yet.';
      handoffLast.append(empty);
      return;
    }
    const route = record.toAccountName
      ? `${record.fromAccountName || 'Unknown'} → ${record.toAccountName}`
      : `${record.fromAccountName || 'Unknown'}`;
    addHandoffLine(handoffLast, 'From', route);
    const how = record.usedAI ? `${record.model || 'AI'} summary` : (record.brief ? 'local summary' : '');
    addHandoffLine(handoffLast, 'Status', `${handoffStatusLabel(record.status)}${how ? ` · ${how}` : ''}`);
    if (record.at) addHandoffLine(handoffLast, 'When', new Date(record.at).toLocaleString());
    if (record.phrase) addHandoffLine(handoffLast, 'Trigger', record.phrase);
    if (record.file) addHandoffLine(handoffLast, 'File', record.file);
    if (record.message) addHandoffLine(handoffLast, 'Result', record.message);
    if (record.lastPrompt) addHandoffLine(handoffLast, 'Last prompt', record.lastPrompt.length > 300 ? `${record.lastPrompt.slice(0, 300)}…` : record.lastPrompt);
  };

  const syncHandoffControls = () => {
    sendToggle.input.disabled = !switchToggle.input.checked;
    runHandoffBtn.disabled = handoffBusy || !account;
    openFileBtn.disabled = !lastHandoff?.file;
    copyPromptBtn.disabled = !lastHandoff?.prompt;
    clearLimitsBtn.disabled = limitedNow.length === 0;
    clearHistoryBtn.disabled = historyNow.length === 0;
  };

  const applyHandoffState = (snapshot) => {
    if (!snapshot) return;
    enabledToggle.input.checked = Boolean(snapshot.enabled);
    switchToggle.input.checked = Boolean(snapshot.autoSwitch);
    sendToggle.input.checked = Boolean(snapshot.autoSend);
    lastHandoff = snapshot.last || lastHandoff;
    if (Array.isArray(snapshot.limited)) limitedNow = snapshot.limited;
    if (Array.isArray(snapshot.history)) historyNow = snapshot.history;
    renderHandoffLast(lastHandoff);
    renderLimited();
    renderHistory();
    syncHandoffControls();
  };

  const refreshHandoffSnapshot = async () => {
    try {
      const snapshot = await api.getHandoff();
      if (snapshot && activeDialogClose === close) applyHandoffState({ ...snapshot, last: snapshot.last || lastHandoff });
    } catch { /* best effort */ }
  };

  clearLimitsBtn.addEventListener('click', async () => {
    try {
      const snapshot = await api.clearLimitFlags();
      if (snapshot) applyHandoffState(snapshot);
      setHandoffStatus('Limit flags cleared — those profiles will be checked again.', 'ok');
    } catch (error) {
      setHandoffStatus(`Could not clear limit flags: ${error.message}`, 'error');
    }
  });

  clearHistoryBtn.addEventListener('click', async () => {
    try {
      const snapshot = await api.clearHandoffHistory();
      if (snapshot) applyHandoffState(snapshot);
      setHandoffStatus('Handoff history cleared.', 'ok');
    } catch (error) {
      setHandoffStatus(`Could not clear history: ${error.message}`, 'error');
    }
  });

  const pushHandoffSettings = async () => {
    try {
      const snapshot = await api.setHandoff({
        enabled: enabledToggle.input.checked,
        autoSwitch: switchToggle.input.checked,
        autoSend: sendToggle.input.checked,
      });
      if (activeDialogClose !== close) return;
      applyHandoffState({ ...snapshot, last: snapshot?.last || lastHandoff });
      setHandoffStatus('Handoff settings saved.', 'ok');
    } catch (error) {
      setHandoffStatus(`Could not save handoff settings: ${error.message}`, 'error');
    }
  };

  for (const toggle of [enabledToggle.input, switchToggle.input, sendToggle.input]) {
    toggle.addEventListener('change', () => {
      syncHandoffControls();
      pushHandoffSettings();
    });
  }

  runHandoffBtn.addEventListener('click', async () => {
    if (handoffBusy || !account) return;
    handoffBusy = true;
    syncHandoffControls();
    setHandoffStatus(`Reading “${account.name}” and preparing the handoff…`);
    try {
      const result = await api.runHandoff(account.id);
      if (result?.handoff) {
        lastHandoff = result.handoff;
        renderHandoffLast(lastHandoff);
      }
      if (result?.ok) setHandoffStatus(result.message || 'Handoff ready.', 'ok');
      else setHandoffStatus(result?.message || 'Handoff failed.', 'error');
      refreshHandoffSnapshot();
    } catch (error) {
      setHandoffStatus(`Handoff failed: ${error.message}`, 'error');
    } finally {
      handoffBusy = false;
      syncHandoffControls();
    }
  });

  openFileBtn.addEventListener('click', async () => {
    if (!lastHandoff?.file) {
      setHandoffStatus('No handoff file has been saved yet.', 'error');
      return;
    }
    const opened = await api.openHandoffFile(lastHandoff.file);
    setHandoffStatus(opened ? `Showing ${lastHandoff.file}` : 'That handoff file is no longer on disk.', opened ? 'ok' : 'error');
  });

  folderBtn.addEventListener('click', async () => {
    try {
      const dir = await api.openHandoffFolder();
      setHandoffStatus(`Handoff folder: ${dir}`, 'ok');
    } catch (error) {
      setHandoffStatus(`Could not open the folder: ${error.message}`, 'error');
    }
  });

  copyPromptBtn.addEventListener('click', async () => {
    if (!lastHandoff?.prompt) {
      setHandoffStatus('No saved continuation to copy yet.', 'error');
      return;
    }
    const copied = await copyText(lastHandoff.prompt);
    setHandoffStatus(copied ? 'Last continuation copied to the clipboard.' : 'Could not access the clipboard.', copied ? 'ok' : 'error');
  });

  const onHandoffEvent = (event) => {
    if (!event) return;
    if (event.type === 'done' || event.type === 'error') {
      if (event.type === 'done' && event.fromAccountName) {
        lastHandoff = {
          at: event.at, fromAccountId: event.fromAccountId, fromAccountName: event.fromAccountName,
          toAccountId: event.toAccountId, toAccountName: event.toAccountName, file: event.file,
          phrase: event.phrase, brief: event.brief, lastPrompt: event.lastPrompt, prompt: event.prompt,
          status: event.status, message: event.message, usedAI: event.usedAI, model: event.model,
          messageCount: event.messageCount, sent: event.sent,
        };
        renderHandoffLast(lastHandoff);
        syncHandoffControls();
      }
      setHandoffStatus(event.message || (event.type === 'done' ? 'Handoff complete.' : 'Handoff failed.'), event.type === 'done' ? 'ok' : 'error');
    } else if (event.type === 'limited') {
      if (event.accountId) {
        limitedNow = [
          ...limitedNow.filter((item) => item.id !== event.accountId),
          { id: event.accountId, name: event.accountName || 'Profile', phrase: event.phrase || '', at: event.at || new Date().toISOString(), resetAt: event.resetAt || '' },
        ];
        renderLimited();
        syncHandoffControls();
      }
      setHandoffStatus(event.message || 'Usage limit detected — preparing handoff…');
    } else if (event.type === 'cleared') {
      if (event.accountId) {
        limitedNow = limitedNow.filter((item) => item.id !== event.accountId);
        renderLimited();
        syncHandoffControls();
      }
      setHandoffStatus(event.message || 'A limit flag was cleared.', 'ok');
    }
    if (event.type === 'done' || event.type === 'error') refreshHandoffSnapshot();
  };
  handoffDialogHandler = onHandoffEvent;

  /* Open / close --------------------------------------------------------- */

  const close = () => {
    if (briefsDirty && loaded) saveBriefs().catch(() => { /* best effort */ });
    if (handoffDialogHandler === onHandoffEvent) handoffDialogHandler = null;
    document.removeEventListener('keydown', onKeyDown);
    els.modalRoot.replaceChildren();
    activeDialogClose = null;
    api.setModalOpen(false);
    if (previouslyFocused && previouslyFocused.isConnected) previouslyFocused.focus();
  };

  const onKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };

  dialog.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    // Focus trap: wrap within the visible interactive controls of the dialog.
    const focusable = [...dialog.querySelectorAll('input, textarea, select, button')]
      .filter((el) => !el.disabled && !el.hidden && el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  closeBtn.addEventListener('click', close);
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) close();
  });
  document.addEventListener('keydown', onKeyDown);

  els.modalRoot.append(overlay);
  activeDialogClose = close;

  setMemoryBusy(true);
  setLoginBusy(true);
  syncHandoffControls();
  setTab(panes.has(initialTab) ? initialTab : 'memory');
  requestAnimationFrame(() => {
    const target = initialTab === 'ai' ? engineTrigger
      : initialTab === 'handoff' ? runHandoffBtn
        : initialTab === 'login' ? (account ? exportBtn : importBtn)
          : (account ? accountArea : sharedArea);
    target?.focus();
  });

  // Load saved briefs, AI settings and handoff state once.
  Promise.all([
    Promise.resolve(api.getMemory()),
    Promise.resolve(api.getHandoff()).catch(() => null),
  ]).then(([snapshot, handoffSnapshot]) => {
    if (!snapshot || activeDialogClose !== close) return;
    mem = snapshot;
    accountArea.value = (account && mem.accounts?.[account.id]) || '';
    sharedArea.value = mem.shared || '';
    engineTrigger.value = mem.ai?.engine || 'web';
    urlInput.value = mem.ai?.baseUrl || '';
    modelInput.value = mem.ai?.model || '';
    keyInput.value = mem.ai?.apiKey || '';
    loaded = true;
    refreshProfilePicker();
    refreshAiProfiles();
    refreshEngineSections();
    applyHandoffState(handoffSnapshot);
    renderFacts();
    setMemoryBusy(false);
    setLoginBusy(false);
    syncHandoffControls();
    if (engineTrigger.value === 'web' && !state.accounts.length) {
      aiStatus.textContent = 'No profiles yet — add an account in the sidebar and sign in once to use web summaries.';
      aiStatus.className = 'tools-status';
    } else if (engineTrigger.value === 'web' && !state.accounts.some((a) => a.service === 'deepseek')) {
      aiStatus.textContent = 'No DeepSeek profile yet — web summaries will run in the current or first available profile (Claude, ChatGPT, …) and use a little of its usage.';
      aiStatus.className = 'tools-status';
    }
  }).catch((error) => {
    if (activeDialogClose !== close) return;
    // Leave loaded=false so the empty fields cannot be saved over real data.
    setMemoryBusy(false);
    setLoginBusy(false);
    setMemoryStatus(`Could not load saved briefs: ${error.message}`, 'error');
  });
}

/* ------------------------------------------------------------------------ */
/* State & events                                                           */
/* ------------------------------------------------------------------------ */

function applyState(next) {
  state = next;
  for (const id of [...statuses.keys()]) {
    if (!state.accounts.some((a) => a.id === id)) statuses.delete(id);
  }
  for (const id of [...limitedAccounts.keys()]) {
    if (!state.accounts.some((a) => a.id === id)) limitedAccounts.delete(id);
  }
  if (openMenuId !== null && !state.accounts.some((a) => a.id === openMenuId)) openMenuId = null;
  render();
}

function closeMenu() {
  if (openMenuId === null) return;
  openMenuId = null;
  render();
}

els.add.addEventListener('click', openAdd);
els.emptyAdd.addEventListener('click', openAdd);
els.collapse.addEventListener('click', async () => {
  state = await api.toggleSidebar();
  render();
});

els.themeToggle.addEventListener('click', async () => {
  const current = THEMES.includes(state.theme) ? state.theme : 'light';
  const next = THEMES[(THEMES.indexOf(current) + 1) % THEMES.length];
  state = { ...state, theme: next };
  render();
  const saved = await api.setTheme(next);
  if (saved?.theme) {
    state = saved;
    render();
  }
});

els.toolsBtn.addEventListener('click', () => openTools('memory'));

document.addEventListener('click', closeMenu);
els.accounts.addEventListener('scroll', closeMenu, { passive: true });
window.addEventListener('resize', closeMenu);

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeMenu();
});

/* ------------------------------------------------------------------------ */
/* Boot                                                                     */
/* ------------------------------------------------------------------------ */

async function init() {
  let receivedUpdate = false;

  api.onState((next) => {
    receivedUpdate = true;
    applyState(next);
  });

  api.onStatus((status) => {
    const previous = statuses.get(status.id) || {};
    statuses.set(status.id, { ...previous, ...status });
    updateAccountRow(status.id);
  });

  api.onViewFocus(closeMenu);
  api.onOpenTools((tab) => (tab === 'settings' ? openSettings() : openTools(typeof tab === 'string' ? tab : 'memory')));
  api.onHandoff((event) => {
    if (!event || typeof event !== 'object') return;
    if (event.type === 'limited' && event.accountId) {
      limitedAccounts.set(event.accountId, event.phrase || 'usage limit');
      updateAccountRow(event.accountId);
    } else if (event.type === 'cleared' && event.accountId) {
      limitedAccounts.delete(event.accountId);
      updateAccountRow(event.accountId);
    }
    if (handoffDialogHandler) handoffDialogHandler(event);
  });

  const initial = await api.getState();
  if (!receivedUpdate) applyState(initial);

  Promise.resolve(api.getHandoff()).then((snapshot) => {
    if (!snapshot?.limited?.length) return;
    for (const item of snapshot.limited) {
      if (item?.id) limitedAccounts.set(item.id, item.phrase || 'usage limit');
    }
    render();
  }).catch(() => { /* optional */ });
}

init();
