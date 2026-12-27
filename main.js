'use strict';

const {
  app, BrowserWindow, WebContentsView, ipcMain, Menu, session, shell, screen, dialog, clipboard, safeStorage, webContents,
} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore, PROVIDERS } = require('./providers');
const rulesets = require('./src/rulesets/loader');
const accountGroups = require('./src/accounts-groups');
const UsageTracker = require('./src/usage/tracker');
const ChatHistory = require('./src/chat/history');
const { streamChat } = require('./src/chat/openai');
const { WebChatTurn } = require('./src/chat/web-session');
const { AccountRouter, STRATEGIES: STRATEGY_TYPES } = require('./src/routing/engine');

const providerStore = createStore({
  dir: () => app.getPath('userData'), safeStorage,
  onUsage: (event) => recordUsage({ ...event, source: 'provider-test' }),
});
let usageTracker = null; // created once userData is final
let chatHistory = null;
let router = null; // web-account router, created once userData is final
const busyChats = new Set();

// Key from Settings / environment, else the older summariser key for api.openai.com.
function chatRequest(provider) {
  try {
    return providerStore.request(provider);
  } catch (error) {
    if (provider === 'openai' && state.ai.apiKey && hostOf(state.ai.baseUrl) === 'api.openai.com') {
      return { base: 'https://api.openai.com/v1', format: 'openai', secret: state.ai.apiKey,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.ai.apiKey}` } };
    }
    throw error;
  }
}

function chatProviders() {
  return (rulesets.getActive()?.providers || []).map(({ provider, models }) => {
    const definition = PROVIDERS.find((p) => p.id === provider);
    const supported = definition ? definition.format === 'openai' && !definition.storeOnly : /^custom-/.test(provider);
    return { provider, models, supported };
  });
}

const THINKING_LEVELS = ['auto', 'quick', 'balanced', 'deep'];
// Thinking/effort pill values for API chat ("auto" sends nothing extra).
const EFFORT_BY_THINKING = { quick: 'low', balanced: 'medium', deep: 'high' };

async function sendChat({ sessionId, provider, model, prompt, thinking = 'auto' } = {}) {
  const text = String(prompt || '').trim();
  if (!text || !model) return { ok: false, error: 'Choose a model and type a message' };
  if (!chatHistory.get(sessionId)) return { ok: false, error: 'Chat session not found' };
  if (busyChats.has(sessionId)) return { ok: false, error: 'This chat is still replying' };
  const request = chatRequest(provider); // throws before anything is saved
  if (request.format !== 'openai') return { ok: false, error: `${provider} is not supported in API chat yet` };
  const think = THINKING_LEVELS.includes(thinking) ? thinking : 'auto';
  const effort = EFFORT_BY_THINKING[think] || '';

  const emit = (channel, payload) => { if (shellAlive()) win.webContents.send(channel, { sessionId, ...payload }); };
  const record = (usage) => (usage ? recordUsage({ provider, model, usage, source: 'chat' }) : null);
  busyChats.add(sessionId);
  try {
    const session = chatHistory.append(sessionId, {
      role: 'user', content: text, meta: { engine: 'api', provider, model, thinking: think },
    });
    // Only real turns go back to the API: status cards from the web-chat
    // layer in the same session are skipped.
    const messages = session.messages
      .filter((m) => m.content && (m.role === 'user' || m.role === 'assistant'))
      .map(({ role, content }) => ({ role, content }));
    const reply = await streamChat({ ...request, model, messages, effort, onText: (delta) => emit('chat:chunk', { text: delta }) });
    record(reply.usage);
    chatHistory.append(sessionId, { role: 'assistant', content: reply.text, meta: { engine: 'api', provider, model, thinking: think } });
    emit('chat:done', { ok: true, usage: reply.usage });
    return { ok: true };
  } catch (error) {
    record(error.usage);
    chatHistory.append(sessionId, { role: 'assistant', content: error.partial || '', meta: { engine: 'api', provider, model, thinking: think, error: error.message } });
    emit('chat:done', { ok: false, error: error.message });
    return { ok: false, error: error.message };
  } finally {
    busyChats.delete(sessionId);
  }
}
// Logs one official API call. Never lets bookkeeping break the call itself.
function recordUsage({ provider, model, usage, source }) {
  if (!usageTracker) return null;
  try {
    const { inputTokens, outputTokens } = UsageTracker.tokensFrom(usage);
    const costUsd = Number.isFinite(usage?.cost) ? usage.cost
      : UsageTracker.costFromPricing(model, inputTokens, outputTokens, rulesets.getActive()?.pricing);
    const event = usageTracker.record({ provider, model, inputTokens, outputTokens, costUsd, source });
    if (shellAlive()) win.webContents.send('usage:record', event);
    return event;
  } catch (error) {
    console.error('Could not record usage:', error.message);
    return null;
  }
}

/* ------------------------------------------------------------------------ */
/* Custom web-session chat layer                                            */
/*                                                                          */
/* The OpenCode-style chat view lives in the shell. Its composer types into */
/* an account's normal isolated WebContentsView, which runs offscreen while */
/* the shell view is open (showActiveView detaches it from the window).     */
/* Replies are read back from the page conversation and streamed to the UI. */
/* ------------------------------------------------------------------------ */

const webChatBusy = new Map(); // accountId -> { sessionId, cancelled }
const WEB_CHAT_FALLBACKS = 3; // attempts per prompt when accounts are rate-limited

function webChatStopSelector(account) {
  const def = SUMMARY_TARGETS[serviceFor(account).id] || {};
  return [def.stop, SUMMARY_STOP_FALLBACK].filter(Boolean).join(', ');
}

// Accounts the chat layer can drive, with their routing health for the
// provider/account pill.
function webChatTargets() {
  const rows = new Map();
  if (router) {
    for (const row of router.snapshot(state.accounts, rulesets.getActive(), routingContext()).accounts || []) rows.set(row.id, row);
  }
  return {
    activeId: state.activeId,
    accounts: state.accounts.map((account) => {
      const service = serviceFor(account);
      const row = rows.get(account.id);
      return {
        id: account.id,
        name: account.name,
        service: service.id,
        serviceLabel: service.label,
        color: account.color,
        health: row?.health || (limitedAccounts.has(account.id) ? 'rate-limited' : 'available'),
        limited: limitedAccounts.has(account.id),
      };
    }),
  };
}

async function clickStopForView(view, selector) {
  if (!view || view.webContents.isDestroyed()) return false;
  try {
    return Boolean(await evalInPage(view.webContents, `(() => {
      const items = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const visible = items.find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (!visible) return false;
      visible.click();
      return true;
    })()`, 4000));
  } catch {
    return false;
  }
}

async function isViewStreaming(view, selector) {
  if (!view || view.webContents.isDestroyed()) return false;
  try {
    return Boolean(await evalInPage(view.webContents, `(() => {
      const items = [...document.querySelectorAll(${JSON.stringify(selector)})];
      return items.some((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
    })()`, 4000));
  } catch {
    return false;
  }
}

// Makes sure the account's page is on its chat site and shows a composer.
// The page keeps its own login/session; nothing is typed until this succeeds.
async function prepareWebChatView(account, view, emit) {
  const service = serviceFor(account);
  const wc = view.webContents;
  const target = summaryTarget(account);
  emit('webchat:status', { status: 'preparing', accountId: account.id, accountName: account.name, label: `Opening the ${service.label} session for “${account.name}”…` });

  const deadline = Date.now() + 45000;
  let settled = false;
  while (Date.now() < deadline && !wc.isDestroyed()) {
    if (!wc.isLoading()) {
      if (isServiceUrl(wc.getURL(), account.service)) { settled = true; break; }
      // Nothing loaded yet (or some other page): open the provider's site.
      await loadUrlWithTimeout(wc, target.newUrl, 30000);
      if (!wc.isDestroyed() && !wc.isLoading() && isServiceUrl(wc.getURL(), account.service)) { settled = true; break; }
    }
    await sleep(400);
  }
  if (wc.isDestroyed()) return { ok: false, error: `The ${service.label} page for “${account.name}” was closed.` };
  if (!settled) return { ok: false, error: `Could not open the ${service.label} page for “${account.name}”. Check your connection and try again.` };

  const remaining = Math.max(5000, deadline - Date.now());
  if (await waitForComposer(view, remaining)) return { ok: true, service };

  // The composer may be missing because the page is still booting or was left
  // on another page of the site. A fresh chat URL is the one safe retry.
  await loadUrlWithTimeout(wc, target.newUrl, 30000);
  if (await waitForComposer(view, 15000)) return { ok: true, service };
  return {
    ok: false,
    error: `Could not find the ${service.label} chat box for “${account.name}”. Open the web page and make sure this account is signed in.`,
  };
}

function noteWebChatLimit(account, phrase = '', resetAt = '') {
  const isNew = markAccountLimited(account, phrase, resetAt);
  if (isNew) {
    recordWebUsage(account, { source: 'limit', request: false, success: false });
    emitHandoffEvent({
      type: 'limited', accountId: account.id, accountName: account.name, phrase,
      resetAt: limitedAccounts.get(account.id)?.resetAt || '',
      message: `Usage limit detected on “${account.name}”.`,
    });
  }
  return isNew;
}

// Next account for a usage-limit fallback, chosen by the active ruleset's
// routing strategy while skipping every account already tried.
function pickWebChatFallback(attempted) {
  refreshExpiredLimits();
  const skip = new Set(attempted);
  const candidates = state.accounts.filter((a) => !skip.has(a.id));
  if (!candidates.length) return null;
  if (!router) return candidates.find((a) => !limitedAccounts.has(a.id)) || null;
  const pick = router.select(candidates, rulesets.getActive(), routingContext({ exclude: [...skip] }));
  return pick.account || null;
}

function isWebChatLimitText(text) {
  const value = String(text || '');
  return value.length < 600 && HANDOFF_LIMIT_REGEXES.some((re) => re.test(value));
}

// Saves a failed turn in the chat history so it survives restarts and the
// chat view can offer Retry next to it.
function appendWebChatError(sessionId, account, error, emit) {
  const message = String(error || 'The web session did not answer.');
  chatHistory.append(sessionId, {
    role: 'assistant', content: '',
    meta: { engine: 'web', provider: account.service, model: 'web-session', accountId: account.id, accountName: account.name, error: message },
  });
  emit('webchat:done', { ok: false, error: message, accountId: account.id, accountName: account.name });
  return { ok: false, error: message, accountId: account.id, accountName: account.name };
}

// Sends a prompt through the chosen account's provider website. If the site
// reports a usage limit, the account is locked in the router and the prompt is
// automatically re-sent on the next account the active ruleset picks.
async function sendWebChat({ sessionId, accountId, prompt, thinking = 'auto' } = {}) {
  const text = String(prompt || '').trim();
  if (!text) return { ok: false, error: 'Type a message first.' };
  if (!chatHistory.get(sessionId)) return { ok: false, error: 'Chat session not found' };
  if (busyChats.has(sessionId)) return { ok: false, error: 'This chat is still replying' };
  const first = state.accounts.find((a) => a.id === accountId);
  if (!first) return { ok: false, error: 'Pick an account for the web session.' };

  const emit = (channel, payload) => { if (shellAlive()) win.webContents.send(channel, { sessionId, ...payload }); };
  const think = THINKING_LEVELS.includes(thinking) ? thinking : 'auto';
  busyChats.add(sessionId);
  try {
    chatHistory.append(sessionId, {
      role: 'user', content: text,
      meta: { engine: 'web', provider: first.service, accountId: first.id, accountName: first.name, thinking: think },
    });

    const attempted = new Set();
    let current = first;

    // Records a "Switched to ..." status card in history and returns the next
    // account, or null when the ruleset has no other usable account.
    const switchAway = (from, reason) => {
      const next = pickWebChatFallback(attempted);
      if (!next) return null;
      chatHistory.append(sessionId, {
        role: 'status',
        content: `Switched to ${next.name} (${serviceFor(next).label}) — ${reason}`,
        meta: { engine: 'web', kind: 'switch', fromAccountId: from.id, fromAccountName: from.name, accountId: next.id, accountName: next.name },
      });
      emit('webchat:status', {
        status: 'switched', accountId: next.id, accountName: next.name,
        label: `Switched to ${next.name} (${serviceFor(next).label}) — ${reason}`,
      });
      return next;
    };

    for (let attempt = 0; attempt < WEB_CHAT_FALLBACKS; attempt += 1) {
      const account = current;
      const service = serviceFor(account);
      attempted.add(account.id);

      if (limitedAccounts.has(account.id)) {
        const next = switchAway(account, 'it is at a usage limit.');
        if (next) { current = next; continue; }
        return appendWebChatError(sessionId, account, `“${account.name}” is at its usage limit and no other account is available.`, emit);
      }

      const busy = webChatBusy.get(account.id);
      if (busy) {
        return appendWebChatError(sessionId, account, `“${account.name}” is already replying in another chat. Wait for it to finish or stop it first.`, emit);
      }

      let view;
      try { view = ensureView(account); } catch (error) {
        return appendWebChatError(sessionId, account, `Could not open the ${service.label} session: ${error.message}`, emit);
      }
      const ready = await prepareWebChatView(account, view, emit);
      if (!ready.ok) return appendWebChatError(sessionId, account, ready.error, emit);

      // A limit notice already on the page (or a lock this session missed).
      let probe = { unknown: true };
      try { probe = await probeUsage(view); } catch { /* page unreadable */ }
      if (probe.limited) {
        noteWebChatLimit(account, probe.phrase, probe.resetAt);
        const next = switchAway(account, 'it hit its usage limit.');
        if (next) { current = next; continue; }
        const message = `Usage limit reached on “${account.name}”${probe.phrase ? ` (${probe.phrase})` : ''} and no other account is available.`;
        return appendWebChatError(sessionId, account, message, emit);
      }

      const inserted = await insertTextIntoView(view, text);
      if (!inserted.ok) return appendWebChatError(sessionId, account, inserted.message || 'Could not type into the chat box.', emit);

      const control = { sessionId, accountId: account.id, cancelled: false };
      webChatBusy.set(account.id, control);
      const turnStart = Date.now();
      // The page is detached from the window while the chat shell view is
      // open; keep its timers at full speed so replies stream in normally.
      try { view.webContents.setBackgroundThrottling(false); } catch { /* older Electron */ }
      let turn;
      try {
        const stopSelector = webChatStopSelector(account);
        const runner = new WebChatTurn({
          readMessages: async () => {
            const extracted = await extractConversation(view);
            return extracted.error ? [] : extracted.messages;
          },
          isStreaming: () => isViewStreaming(view, stopSelector),
          submit: async () => {
            const result = await submitComposer(view);
            return result.sent ? { ok: true } : {
              ok: false,
              error: 'The prompt was typed into the chat box but could not be sent. Open the web page and try again.',
            };
          },
          isCancelled: () => control.cancelled,
          // Shown outside the message list (banner/dialog) while no reply is visible.
          probeNotice: async () => {
            const notice = await probeUsage(view);
            if (!notice.limited) return '';
            return notice.phrase ? `${notice.phrase}${notice.resetAt ? ` (resets ${new Date(notice.resetAt).toLocaleString()})` : ''}` : 'usage limit';
          },
          onStatus: (status) => {
            const labels = {
              preparing: `Preparing the ${service.label} page…`,
              sending: `Sending to ${service.label}…`,
              waiting: `Waiting for ${service.label} to answer…`,
              streaming: `${service.label} is replying…`,
            };
            if (labels[status]) emit('webchat:status', { status, accountId: account.id, accountName: account.name, label: labels[status] });
          },
          onText: (replyText) => emit('webchat:chunk', { text: replyText, accountId: account.id, accountName: account.name }),
        });
        emit('webchat:status', { status: 'sending', accountId: account.id, accountName: account.name, label: `Sending to ${service.label}…` });
        turn = await runner.run();
      } finally {
        webChatBusy.delete(account.id);
        try { view.webContents.setBackgroundThrottling(true); } catch { /* older Electron */ }
      }

      // The site answered with a usage-limit notice (as the reply text, or as
      // a banner/dialog found by the probe) instead of a real answer.
      if (turn.limit || (turn.ok && isWebChatLimitText(turn.text))) {
        const notice = String(turn.text || 'usage limit');
        noteWebChatLimit(account, notice.slice(0, 200), parseLimitReset(notice));
        recordWebUsage(account, { inputText: text, outputText: notice, request: true, success: false });
        const next = switchAway(account, 'it hit its usage limit.');
        if (next) { current = next; continue; }
        return appendWebChatError(sessionId, account, `Usage limit reached on “${account.name}”${notice.length <= 120 ? ` (${notice})` : ''} and no other account is available.`, emit);
      }

      if (turn.ok) {
        const meta = {
          engine: 'web', provider: account.service, model: 'web-session',
          accountId: account.id, accountName: account.name, thinking: think,
          elapsedMs: Date.now() - turnStart, tokens: estimateTokens(turn.text),
        };
        chatHistory.append(sessionId, { role: 'assistant', content: turn.text, meta });
        recordWebUsage(account, { inputText: text, outputText: turn.text, request: true, success: true });
        emit('webchat:done', { ok: true, meta, accountId: account.id, accountName: account.name });
        return { ok: true, accountId: account.id, accountName: account.name };
      }

      if (turn.interrupted) {
        // Stopped by the user or timed out: keep whatever reply arrived and
        // flag it as interrupted so the chat view shows an Interrupted card
        // with a Continue button.
        const partial = turn.text || '';
        const baseMeta = { engine: 'web', provider: account.service, model: 'web-session', accountId: account.id, accountName: account.name, thinking: think };
        if (partial) {
          chatHistory.append(sessionId, {
            role: 'assistant', content: partial,
            meta: { ...baseMeta, interrupted: true, reason: turn.reason || 'timeout', elapsedMs: Date.now() - turnStart, tokens: estimateTokens(partial), ...(turn.error ? { error: turn.error } : {}) },
          });
        } else {
          chatHistory.append(sessionId, {
            role: 'status',
            content: turn.reason === 'stopped' ? 'Interrupted — stopped before a reply arrived.' : `Interrupted — ${turn.error || 'no reply arrived.'}`,
            meta: { ...baseMeta, kind: 'interrupted' },
          });
        }
        recordWebUsage(account, { inputText: text, outputText: partial, request: true, success: partial.length > 0 });
        emit('webchat:done', { ok: false, interrupted: true, error: turn.error || '', accountId: account.id, accountName: account.name });
        return { ok: false, interrupted: true, error: turn.error || '', accountId: account.id, accountName: account.name };
      }

      recordWebUsage(account, { inputText: text, outputText: turn.text || '', request: true, success: false });
      return appendWebChatError(sessionId, account, turn.error || 'The web session did not answer.', emit);
    }

    // Every attempted account turned out to be limited.
    return appendWebChatError(sessionId, current, 'Every account tried is at a usage limit right now.', emit);
  } finally {
    busyChats.delete(sessionId);
  }
}

// Stop button: flags the running turn and asks the page to stop generating.
async function stopWebChat(sessionId) {
  let stopped = false;
  for (const [accountId, control] of [...webChatBusy.entries()]) {
    if (sessionId && control.sessionId !== sessionId) continue;
    control.cancelled = true;
    stopped = true;
    const account = state.accounts.find((a) => a.id === accountId);
    const view = views.get(accountId);
    if (account && view) clickStopForView(view, webChatStopSelector(account)).catch(() => {});
  }
  return { ok: stopped };
}

/* ------------------------------------------------------------------------ */
/* Web-account routing (rulesets + health)                                  */
/* ------------------------------------------------------------------------ */

const estimateTokens = (text) => Math.max(0, Math.ceil(String(text || '').length / 4));

// Context passed to the pure routing engine: groups, local usage tokens in
// the active ruleset's quota window and the existing limit-lock map.
function routingContext(extra = {}) {
  const rs = rulesets.getActive();
  const hours = Number.isFinite(rs?.quota?.windowHours) && rs.quota.windowHours > 0 ? rs.quota.windowHours : 24;
  const since = Date.now() - hours * 3600000;
  const usageTokens = {};
  if (usageTracker) {
    for (const event of usageTracker.events) {
      if (!event.accountId || event.ts < since) continue;
      usageTokens[event.accountId] = (usageTokens[event.accountId] || 0) + event.inputTokens + event.outputTokens;
    }
  }
  return {
    groups: accountGroups.all(),
    usageTokens,
    isLimited: (id) => limitedAccounts.has(id),
    ...extra,
  };
}

function routingSnapshot() {
  const rs = rulesets.getActive();
  if (!router) return { rulesetId: rs?.id || null, strategy: rs?.strategy?.type || 'fill-first', accounts: [] };
  return { ...router.snapshot(state.accounts, rs, routingContext()), strategy: rs?.strategy?.type || 'fill-first' };
}

function broadcastRouting() {
  if (shellAlive()) win.webContents.send('routing:update', routingSnapshot());
}

// Selects the next account according to the active ruleset. With
// { activate: true } (the default) it also opens that account.
function routeBestAccount(options = {}) {
  if (!router) return { account: null, reason: 'router-unavailable' };
  refreshExpiredLimits();
  const exclude = Array.isArray(options.exclude) ? options.exclude : [];
  const pick = router.select(state.accounts, rulesets.getActive(), routingContext({ exclude }));
  if (pick.account && options.activate !== false) openAccountForUser(pick.account.id);
  return pick;
}

// A ruleset may pin handoff switches; when it does not, the saved UI toggle wins.
function effectiveHandoffSetting(key) {
  const rs = rulesets.getActive();
  const override = rs?.handoff && typeof rs.handoff[key] === 'boolean' ? rs.handoff[key] : null;
  return override === null ? Boolean(state.handoff[key]) : override;
}

// Local usage accounting for web-session activity (requests, limit hits and
// estimated tokens). Never throws into the caller.
function recordWebUsage(account, { inputText = '', outputText = '', source = 'web', request = false, success = true } = {}) {
  if (!account) return null;
  let event = null;
  try {
    if (usageTracker) {
      event = usageTracker.record({
        provider: account.service || 'unknown',
        model: 'web-session',
        accountId: account.id,
        inputTokens: estimateTokens(inputText),
        outputTokens: estimateTokens(outputText),
        costUsd: 0,
        source,
      });
      if (shellAlive()) win.webContents.send('usage:record', event);
    }
    if (router) {
      if (request) router.noteRequest(account.id);
      if (success === false) router.noteFailure(account.id);
      else if (request) router.noteSuccess(account.id);
    }
    broadcastRouting();
  } catch (error) {
    console.error('Could not record web usage:', error.message);
  }
  return event;
}

// Everything the usage view needs in one call: 24h aggregate, per-account
// quota burn estimates, recent events and burn-rate warnings.
function usageOverview() {
  if (!usageTracker) return { error: 'Usage tracker is not ready.' };
  const rs = rulesets.getActive();
  const budget = rs?.budget || {};
  const snap = router ? router.snapshot(state.accounts, rs, routingContext()) : null;
  const data = usageTracker.overview({
    sinceMs: Date.now() - 24 * 3600000,
    quotaTokens: Number.isFinite(rs?.quota?.estimatedTokensPerAccount) ? rs.quota.estimatedTokensPerAccount : 0,
    quotaWindowHours: Number.isFinite(rs?.quota?.windowHours) ? rs.quota.windowHours : 24,
    warnBurnRatePerMin: Number.isFinite(budget.warnBurnRatePerMin) ? budget.warnBurnRatePerMin : 0,
    hardStopUsdPerDay: Number.isFinite(budget.hardStopUsdPerDay) ? budget.hardStopUsdPerDay : 0,
    nearLimitPct: snap?.nearLimitPct ?? 85,
  });
  const names = new Map(state.accounts.map((a) => [a.id, a.name]));
  return {
    ...data,
    byAccount: data.byAccount.map((row) => ({ ...row, name: names.get(row.accountId) || 'Removed account' })),
    recent: data.recent.map((e) => ({ ...e, accountName: e.accountId ? names.get(e.accountId) || 'Removed account' : '' })),
    warnings: data.warnings.map((w) => (w.accountId ? { ...w, accountName: names.get(w.accountId) || w.accountId } : w)),
  };
}

// defaultSurface: what opening an account shows — the custom chat layer
// ('chat', default) or the provider's own page ('web').
const DEFAULT_PREFS = { hideSnow: true, startMaximized: false, openAtLogin: false, defaultSurface: 'chat' };

// Chat sites that can be added as profiles. `domains` are the cookie domains
// exported/imported for that site (and the hosts treated as the app itself).
const SERVICES = {
  claude: { id: 'claude', label: 'Claude', url: 'https://claude.ai/', domains: ['claude.ai'], accent: '#c96442' },
  deepseek: { id: 'deepseek', label: 'DeepSeek', url: 'https://chat.deepseek.com/', domains: ['deepseek.com'], accent: '#4d6bfe' },
  chatgpt: { id: 'chatgpt', label: 'ChatGPT', url: 'https://chatgpt.com/', domains: ['chatgpt.com', 'openai.com'], accent: '#10a37f' },
  gemini: { id: 'gemini', label: 'Gemini', url: 'https://gemini.google.com/app', domains: ['gemini.google.com', 'google.com'], accent: '#4285f4' },
  grok: { id: 'grok', label: 'Grok', url: 'https://grok.com/', domains: ['grok.com', 'x.ai'], accent: '#5b6470' },
  kimi: { id: 'kimi', label: 'Kimi', url: 'https://www.kimi.com/', domains: ['kimi.com', 'moonshot.cn'], accent: '#7b61ff' },
  qwen: { id: 'qwen', label: 'Qwen', url: 'https://chat.qwen.ai/', domains: ['qwen.ai'], accent: '#615ced' },
  mistral: { id: 'mistral', label: 'Mistral', url: 'https://chat.mistral.ai/', domains: ['mistral.ai'], accent: '#fa520f' },
  perplexity: { id: 'perplexity', label: 'Perplexity', url: 'https://www.perplexity.ai/', domains: ['perplexity.ai'], accent: '#118f8f' },
  zai: { id: 'zai', label: 'Z.ai (GLM)', url: 'https://chat.z.ai/', domains: ['z.ai'], accent: '#3b82f6' },
};
const SERVICE_IDS = Object.keys(SERVICES);
const DEFAULT_SERVICE = 'deepseek';
const AI_ENGINES = ['web', 'api', 'local'];
const DEFAULT_AI_ENGINE = 'web';
const AI_FORMATS = ['openai', 'anthropic'];
const AI_AUTHS = ['bearer', 'x-api-key', 'none'];
const SIDEBAR_EXPANDED = 268;
const SIDEBAR_COLLAPSED = 76;
const TOPBAR_HEIGHT = 46;
const MAX_SAVED_CONNECTIONS = 20;
const ACCOUNT_COLORS = [
  '#c96442', '#5f8a63', '#4f7da8', '#8f679e',
  '#b08a3e', '#4e918b', '#a4576b', '#6f7a4a',
];
const THEMES = ['light', 'dark', 'midnight', 'sepia'];
const THEME_LABELS = {
  light: 'Light', dark: 'Dark', midnight: 'Midnight', sepia: 'Sepia',
};
const THEME_BACKGROUNDS = {
  light: '#faf8f3',
  dark: '#1c1a18',
  midnight: '#0f1420',
  sepia: '#f4ecd8',
};
// Native title-bar overlay controls sit on top of our custom top bar, so
// their colours follow the same --paper token as the shell.
const WINDOW_BAR_COLORS = {
  light: { background: '#f2efe8', symbol: '#24211c' },
  dark: { background: '#24211e', symbol: '#f2ede6' },
  midnight: { background: '#151c2c', symbol: '#e8edf7' },
  sepia: { background: '#ece1c8', symbol: '#3b2f1f' },
};

// Provider registry adapted from OmniRoute v3.8.55 (open-sse/config/providers/
// registry/*): each provider declares its OpenAI/Anthropic wire format, base
// URL, auth header style, model catalogue and gateway quirks (concurrency cap,
// passthrough models, rejected top-level fields).
const API_PRESETS = [
  {
    id: 'nvidia', label: 'NVIDIA NIM', baseUrl: 'https://integrate.api.nvidia.com/v1',
    format: 'openai', auth: 'bearer', concurrency: 6, passthroughModels: true,
    docsUrl: 'https://build.nvidia.com',
    note: 'Free NVIDIA Developer NIM endpoints — one key from build.nvidia.com. NVIDIA multiplexes models from many vendors behind one gateway; requests are queued (up to 6 at once) to avoid 429 bursts, and picky models drop unsupported fields.',
    models: [
      ['meta/muse-glimmer-30b', 'Muse Glimmer 30B'],
      ['poolside/laguna-xs-2.1', 'Laguna XS 2.1'],
      ['google/gemma-4-31b-it', 'Gemma 4 31B'],
      ['nvidia/nemotron-3-ultra-550b-a55b', 'Nemotron 3 Ultra 550B A55B'],
      ['nvidia/nemotron-3.5-super-vl-120b-a12b', 'Nemotron 3.5 Super VL 120B'],
      ['nvidia/nemotron-3.5-lightning-30b-a3b', 'Nemotron 3.5 Lightning 30B'],
      ['nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'Nemotron 3 Nano Omni 30B Reasoning'],
      ['openai/gpt-oss-20b', 'GPT OSS 20B'],
      ['moonshotai/kimi-k3.1-pro', 'Kimi K3.1 Pro'],
      ['stepfun-ai/step-5-preview', 'Step 5 Preview'],
    ],
  },
  {
    id: 'opencode-go', label: 'OpenCode Go', baseUrl: 'https://opencode.ai/inference/go/openai/v1',
    format: 'openai', auth: 'bearer',
    note: 'OpenCode Go subscription gateway. oc_sk_… keys are detected automatically and routed here.',
    models: [
      ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'],
      ['glm-5.2', 'GLM-5.2'],
      ['glm-5.1', 'GLM-5.1'],
      ['kimi-k3', 'Kimi K3'],
      ['kimi-k3.1-pro', 'Kimi K3.1 Pro'],
      ['mimo-v2.5', 'MiMo V2.5'],
      ['gpt-5.6-sol', 'GPT-5.6 Sol'],
    ],
  },
  {
    id: 'opencode-console', label: 'OpenCode Console', baseUrl: 'https://opencode.ai/inference/openai/v1',
    format: 'openai', auth: 'bearer',
    note: 'OpenCode Console pay-as-you-go gateway with free-tier models such as deepseek-v4.1-flash-free.',
    models: [
      ['deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash (free)'],
      ['big-pickle', 'Big Pickle'],
      ['glm-5.3-flash', 'GLM-5.3 Flash'],
      ['kimi-k2.7-code', 'Kimi K2.7 Code'],
      ['gpt-5.6-luna', 'GPT-5.6 Luna'],
      ['gpt-5.4-mini', 'GPT-5.4 Mini'],
    ],
  },
  {
    id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1',
    format: 'openai', auth: 'bearer',
    models: [
      ['gpt-4o-mini', 'GPT-4o mini'],
      ['gpt-4.1-mini', 'GPT-4.1 mini'],
      ['gpt-4.1', 'GPT-4.1'],
      ['gpt-4o', 'GPT-4o'],
      ['o4-mini', 'o4-mini'],
    ],
  },
  {
    id: 'deepseek', label: 'DeepSeek API', baseUrl: 'https://api.deepseek.com/v1',
    format: 'openai', auth: 'bearer',
    models: [
      ['deepseek-chat', 'DeepSeek Chat'],
      ['deepseek-reasoner', 'DeepSeek Reasoner'],
      ['deepseek-v4-flash', 'DeepSeek V4 Flash'],
    ],
  },
  {
    id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1',
    format: 'openai', auth: 'bearer', passthroughModels: true,
    note: 'One key for hundreds of models. Any OpenRouter model id works.',
    models: [
      ['auto', 'Auto (best available)'],
      ['openai/gpt-4o-mini', 'OpenAI GPT-4o mini'],
      ['deepseek/deepseek-chat', 'DeepSeek Chat'],
      ['meta-llama/llama-3.3-70b-instruct', 'Llama 3.3 70B Instruct'],
    ],
  },
  {
    id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1',
    format: 'openai', auth: 'bearer', passthroughModels: true,
    models: [
      ['openai/gpt-oss-120b', 'GPT OSS 120B'],
      ['openai/gpt-oss-20b', 'GPT OSS 20B'],
      ['qwen/qwen3.6-27b', 'Qwen3.6 27B'],
      ['groq/compound', 'Groq Compound'],
    ],
  },
  {
    id: 'together', label: 'Together AI', baseUrl: 'https://api.together.xyz/v1',
    format: 'openai', auth: 'bearer', passthroughModels: true,
    models: [
      ['meta-llama/Llama-3.3-70B-Instruct-Turbo-Free', 'Llama 3.3 70B Turbo (Free)'],
      ['deepseek-ai/DeepSeek-R1-Distill-Llama-70B-Free', 'DeepSeek R1 Distill 70B (Free)'],
      ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'Llama 3.3 70B Turbo'],
      ['Qwen/Qwen3-235B-A22B', 'Qwen3 235B'],
    ],
  },
  {
    id: 'mistral', label: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1',
    format: 'openai', auth: 'bearer',
    models: [
      ['mistral-small-latest', 'Mistral Small 4'],
      ['mistral-large-latest', 'Mistral Large 3'],
      ['codestral-latest', 'Codestral'],
      ['ministral-8b-latest', 'Ministral 3 8B'],
    ],
  },
  {
    id: 'cerebras', label: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1',
    format: 'openai', auth: 'bearer',
    models: [
      ['gpt-oss-120b', 'GPT OSS 120B'],
      ['zai-glm-4.7', 'GLM 4.7'],
      ['gemma-4-31b', 'Gemma 4 31B'],
    ],
  },
  {
    id: 'xai', label: 'xAI (Grok)', baseUrl: 'https://api.x.ai/v1',
    format: 'openai', auth: 'bearer', passthroughModels: true,
    models: [
      ['grok-4.6', 'Grok 4.6'],
      ['grok-4.3', 'Grok 4.3'],
      ['grok-build-0.1', 'Grok Build 0.1'],
    ],
  },
  {
    id: 'siliconflow', label: 'SiliconFlow', baseUrl: 'https://api.siliconflow.com/v1',
    format: 'openai', auth: 'bearer', passthroughModels: true,
    models: [
      ['deepseek-ai/DeepSeek-V3.2', 'DeepSeek V3.2'],
      ['Qwen/Qwen3-235B-A22B', 'Qwen3 235B'],
      ['zai-org/GLM-5.1', 'GLM 5.1'],
      ['moonshotai/Kimi-K2.6', 'Kimi K2.6'],
    ],
  },
  {
    id: 'anthropic', label: 'Anthropic (Messages API)', baseUrl: 'https://api.anthropic.com/v1',
    format: 'anthropic', auth: 'x-api-key',
    note: 'Native Anthropic Messages format (x-api-key + anthropic-version).',
    models: [
      ['claude-fable-5-2', 'Claude Fable 5.2'],
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-fable-5', 'Claude Fable 5'],
    ],
  },
  {
    id: 'ollama', label: 'Ollama (local)', baseUrl: 'http://localhost:11434/v1',
    format: 'openai', auth: 'none',
    note: 'Local Ollama server — no API key needed.',
    models: [
      ['llama3.2', 'Llama 3.2'],
      ['qwen3', 'Qwen 3'],
      ['mistral', 'Mistral'],
    ],
  },
  {
    id: 'custom', label: 'Custom endpoint', baseUrl: '',
    format: 'openai', auth: 'bearer', passthroughModels: true,
    note: 'Any OpenAI-compatible or Anthropic Messages endpoint. A full …/chat/completions or …/messages URL is trimmed automatically.',
  },
];
const LOGIN_FORMAT = 'claude-multi-login';
const LOGIN_VERSION = 1;
const SMOKE = process.argv.includes('--smoke-test');
const SMOKE_DIR = SMOKE ? path.join(os.tmpdir(), `claude-multi-smoke-${process.pid}`) : null;

if (SMOKE) app.setPath('userData', SMOKE_DIR);

// Hide Electron from the user agent so sign-in providers treat this as a normal browser.
app.userAgentFallback = cleanUserAgent();

function cleanUserAgent() {
  const chrome = process.versions.chrome;
  const platform = process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : 'X11; Linux x86_64';
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome} Safari/537.36`;
}

let win = null;
let modalOpen = false;
let shellViewOpen = false;
const views = new Map();
const attachedViews = new Set();
const configuredSessions = new Set();

const state = {
  accounts: [],
  activeId: null,
  nextNumber: 1,
  sidebarWidth: SIDEBAR_EXPANDED,
  window: null,
  theme: 'light',
  lastService: DEFAULT_SERVICE,
  memory: { shared: '', accounts: {}, facts: {} },
  ai: {
    engine: DEFAULT_AI_ENGINE, profileId: '', baseUrl: '', model: '', apiKey: '',
    presetId: 'custom', format: 'openai', auth: 'bearer', connections: [],
  },
  // Per-chat brief routing: { [accountId]: { engine: 'web'|'api'|'local', profileId?, model? } }
  // Missing entry = inherit the global AI engine from state.ai.
  briefs: {},
  handoff: { enabled: false, autoSwitch: false, autoSend: false, last: null, history: [] },
};
let connectionKeyEnc = new Map(); // connection id -> base64 ciphertext for its API key

function normalizeService(value) {
  return typeof value === 'string' && SERVICES[value] ? value : 'claude';
}

function serviceFor(account) {
  return SERVICES[account?.service] || SERVICES.claude;
}

function normalizeAiEngine(value) {
  return AI_ENGINES.includes(value) ? value : DEFAULT_AI_ENGINE;
}

// OpenCode Go / Console expose OpenAI-compatible gateways. `oc_sk_…` API
// keys are rejected by OpenAI/DeepSeek's own endpoints, so the default
// placeholder base URLs are auto-routed to OpenCode Go. Go also requires a
// stable `x-opencode-session` header on inference requests.
const OPENCODE_GO_BASE = 'https://opencode.ai/inference/go/openai/v1';
const OPENCODE_CONSOLE_BASE = 'https://opencode.ai/inference/openai/v1';
const OPENCODE_SESSION_ID = `ses_cm_${crypto.randomBytes(12).toString('hex')}`;

function isOpenCodeKey(key) {
  return /^oc_sk_/i.test(String(key || '').trim());
}

// Trim trailing slashes and a copy-pasted endpoint suffix so users can paste
// either a base URL or the full chat/messages URL from a provider's docs.
function normalizeBaseUrl(baseUrl) {
  let base = String(baseUrl || '').trim();
  if (!base) return '';
  base = base.replace(/\/+$/, '');
  base = base.replace(/\/(?:chat\/completions|messages)$/i, '');
  return base.replace(/\/+$/, '');
}

function hostOf(url) {
  try { return new URL(String(url || '')).hostname.toLowerCase(); } catch { return ''; }
}

function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function resolveApiBase(baseUrl, apiKey) {
  const raw = normalizeBaseUrl(baseUrl);
  if (!isOpenCodeKey(apiKey)) return raw;
  const host = hostOf(raw);
  if (!raw || host === 'api.openai.com' || host === 'api.deepseek.com' || host === 'api.anthropic.com') {
    return OPENCODE_GO_BASE;
  }
  return raw;
}

function connectionIdOf(providerId) {
  const value = String(providerId || '');
  return value.startsWith('conn:') ? value.slice(5) : '';
}

function findPreset(id) {
  return API_PRESETS.find((p) => p.id === id) || null;
}

function findConnection(providerId) {
  const id = connectionIdOf(providerId);
  if (!id) return null;
  return (state.ai.connections || []).find((c) => c.id === id) || null;
}

function inferPresetForBase(baseUrl) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) return null;
  const exact = API_PRESETS.find((p) => p.baseUrl && normalizeBaseUrl(p.baseUrl) === normalized);
  if (exact) return exact;
  const host = hostOf(normalized);
  if (!host) return null;
  return API_PRESETS.find((p) => p.baseUrl && hostOf(p.baseUrl) === host && p.id !== 'ollama') || null;
}

// Static catalogue sent to the renderer (no API keys involved).
function providerCatalog() {
  return API_PRESETS.map((p) => ({
    id: p.id,
    label: p.label,
    baseUrl: p.baseUrl,
    format: p.format,
    auth: p.auth,
    concurrency: p.concurrency || 0,
    passthroughModels: Boolean(p.passthroughModels),
    docsUrl: p.docsUrl || '',
    note: p.note || '',
    models: (p.models || []).map(([id, name]) => ({ id, name })),
  }));
}

// Effective provider definition for a saved AI config: saved custom
// connection → built-in preset → inferred from the base URL host → custom.
function providerForConfig(ai) {
  const config = ai || state.ai;
  const conn = findConnection(config.presetId);
  if (conn) {
    return {
      id: conn.id, providerId: `conn:${conn.id}`, label: conn.label,
      format: conn.format === 'anthropic' ? 'anthropic' : 'openai',
      auth: AI_AUTHS.includes(conn.auth) ? conn.auth : 'bearer',
      headers: conn.headers || {}, concurrency: 0, passthroughModels: true,
      isConnection: true, baseUrl: conn.baseUrl,
      models: (conn.models || []).map((id) => ({ id, name: '' })),
      docsUrl: '', note: 'Saved custom API connection.',
    };
  }
  const preset = findPreset(config.presetId) || inferPresetForBase(config.baseUrl);
  if (preset) {
    return {
      id: preset.id, providerId: preset.id, label: preset.label, format: preset.format, auth: preset.auth,
      headers: preset.headers || {}, concurrency: preset.concurrency || 0,
      passthroughModels: Boolean(preset.passthroughModels), isConnection: false, baseUrl: preset.baseUrl,
      models: (preset.models || []).map(([id, name]) => ({ id, name })),
      docsUrl: preset.docsUrl || '', note: preset.note || '',
    };
  }
  return {
    id: 'custom', providerId: 'custom', label: 'Custom endpoint',
    format: config.format === 'anthropic' ? 'anthropic' : 'openai',
    auth: AI_AUTHS.includes(config.auth) ? config.auth : 'bearer',
    headers: {}, concurrency: 0, passthroughModels: true, isConnection: false,
    baseUrl: config.baseUrl || '', models: [], docsUrl: '', note: '',
  };
}

function apiRequestConfig(baseUrl, apiKey, provider = {}) {
  const raw = String(baseUrl || '').trim();
  const base = resolveApiBase(raw, apiKey).replace(/\/+$/, '');
  const format = provider.format === 'anthropic' ? 'anthropic' : 'openai';
  const auth = AI_AUTHS.includes(provider.auth)
    ? provider.auth
    : (format === 'anthropic' ? 'x-api-key' : 'bearer');
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    if (auth === 'x-api-key') headers['x-api-key'] = apiKey;
    else if (auth === 'bearer') headers.Authorization = `Bearer ${apiKey}`;
  }
  if (format === 'anthropic') headers['anthropic-version'] = '2023-06-01';
  if (provider.headers && typeof provider.headers === 'object') {
    for (const [name, value] of Object.entries(provider.headers)) {
      const cleanName = String(name || '').trim();
      if (/^[a-z0-9-]+$/i.test(cleanName) && typeof value === 'string' && value.trim()) headers[cleanName] = value.trim();
    }
  }
  const host = hostOf(base);
  if (host === 'opencode.ai' || host.endsWith('.opencode.ai')) headers['x-opencode-session'] = OPENCODE_SESSION_ID;
  return { rawBase: raw, base, headers, format, auth };
}

// NVIDIA NIM (OmniRoute registry: providers/registry/nvidia): free-tier NIM
// multiplexes many vendors behind one gateway, has no rate-limit headers, and
// rejects some undeclared request fields on newer passthrough models.
const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
const NVIDIA_CONCURRENCY = 6;
const NVIDIA_GATE_KEY = 'nvidia-nim';
const GATE_WAIT_TIMEOUT_MS = 45000;
const NVIDIA_STRICT_MODELS = new Set(['moonshotai/kimi-k3.1-pro', 'stepfun-ai/step-5-preview']);
const NVIDIA_STRICT_FIELDS = new Set(['model', 'messages', 'max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice', 'reasoning_effort']);

function isNvidiaProvider(provider, base) {
  const id = provider?.id || '';
  const host = hostOf(base || provider?.baseUrl || '');
  return id === 'nvidia' || host === 'integrate.api.nvidia.com' || host.endsWith('.nvidia.com');
}

const providerGates = new Map();

// Small FIFO semaphore used to queue NVIDIA requests (max 6 in flight at once)
// so bursts don't trip the free tier's limits. Queued callers fail cleanly if
// the gate doesn't drain in time.
function withConcurrencyLimit(key, limit, task) {
  if (!key || !(limit > 0)) return task();
  let gate = providerGates.get(key);
  if (!gate) {
    gate = { active: 0, queue: [] };
    providerGates.set(key, gate);
  }
  const run = async () => {
    gate.active += 1;
    try {
      return await task();
    } finally {
      gate.active -= 1;
      const next = gate.queue.shift();
      if (next) next();
    }
  };
  if (gate.active < limit) return run();
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const entry = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      run().then(resolve, reject);
    };
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const index = gate.queue.indexOf(entry);
      if (index !== -1) gate.queue.splice(index, 1);
      reject(new Error('the provider queue is full — too many requests are already waiting'));
    }, GATE_WAIT_TIMEOUT_MS);
    gate.queue.push(entry);
  });
}

// Builds the JSON body for a brief request. Anthropic Messages uses a system
// string + max_tokens; NVIDIA's strict models get a minimal body with
// max_completion_tokens mapped to max_tokens and lower-cased reasoning_effort.
function buildBriefRequest({ format, model, prompt, provider, base }) {
  if (format === 'anthropic') {
    return {
      model,
      max_tokens: 1400,
      temperature: 0.2,
      system: BRIEF_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: `Conversation/page text:\n\n${prompt}` }],
    };
  }
  const body = {
    model,
    temperature: 0.2,
    stream: false,
    messages: [
      { role: 'system', content: BRIEF_SYSTEM_PROMPT },
      { role: 'user', content: `Conversation/page text:\n\n${prompt}` },
    ],
  };
  if (isNvidiaProvider(provider, base)) {
    delete body.stream;
    const strict = NVIDIA_STRICT_MODELS.has(String(model || '').trim().toLowerCase());
    if (strict) {
      const source = { ...body, max_tokens: 1400 };
      const cleaned = {};
      for (const [key, value] of Object.entries(source)) {
        if (!NVIDIA_STRICT_FIELDS.has(key)) continue;
        cleaned[key] = key === 'reasoning_effort' && typeof value === 'string' ? value.toLowerCase() : value;
      }
      return cleaned;
    }
  }
  return body;
}

function extractBriefText(format, data) {
  if (format === 'anthropic') {
    const blocks = Array.isArray(data?.content) ? data.content : [];
    return blocks
      .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('')
      .trim();
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
      .join('')
      .trim();
  }
  return '';
}

function apiErrorText(status, bodyText, apiKey, base, provider = {}) {
  let message = String(bodyText || '').slice(0, 400);
  try {
    const parsed = JSON.parse(bodyText);
    const candidate = parsed?.error?.message || parsed?.message
      || (typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.error?.message || '');
    if (typeof candidate === 'string' && candidate.trim()) message = candidate.trim();
  } catch { /* not JSON */ }
  let text = `endpoint returned ${status}${message ? `: ${message}` : ''}`;
  if (status === 401 && isOpenCodeKey(apiKey) && !/opencode\.ai/i.test(base)) {
    text += ' — oc_sk_ keys belong to OpenCode (choose the OpenCode Go preset)';
  }
  if (status === 404 && isNvidiaProvider(provider, base)) {
    text += ' — NVIDIA NIM: this model may be retired or not enabled for your API key; try another model from the NVIDIA preset';
  }
  return text.slice(0, 700);
}

function serviceList() {
  return SERVICE_IDS.map((id) => ({ id, label: SERVICES[id].label, accent: SERVICES[id].accent }));
}

function cleanName(name) {
  return typeof name === 'string' ? name.replace(/\s+/g, ' ').trim().slice(0, 40) : '';
}

function sanitizeHandoffRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
  const out = {
    at: text(record.at, 40),
    fromAccountId: text(record.fromAccountId, 80),
    fromAccountName: text(record.fromAccountName, 60),
    toAccountId: text(record.toAccountId, 80),
    toAccountName: text(record.toAccountName, 60),
    file: text(record.file, 1000),
    phrase: text(record.phrase, 200),
    brief: text(record.brief, 8000),
    lastPrompt: text(record.lastPrompt, 20000),
    prompt: text(record.prompt, 30000),
    status: text(record.status, 30),
    message: text(record.message, 500),
    usedAI: Boolean(record.usedAI),
    model: text(record.model, 200),
    messageCount: Number.isFinite(record.messageCount) ? record.messageCount : 0,
    sent: Boolean(record.sent),
    aiError: text(record.aiError, 300),
  };
  return out.fromAccountId || out.file ? out : null;
}

function partitionFor(account) {
  return `persist:claude-account-${account.id}`;
}

function isGoogleAuthUrl(url) {
  try {
    const { hostname } = new URL(url);
    return hostname === 'google.com' || hostname.endsWith('.google.com');
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------------ */
/* Persisted state                                                          */
/* ------------------------------------------------------------------------ */

function stateFile() {
  return path.join(app.getPath('userData'), 'state.json');
}

async function loadState() {
  let rewriteKey = false;
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const seen = new Set();

    if (Array.isArray(raw.accounts)) {
      state.accounts = raw.accounts
        .filter((a) => a && typeof a.id === 'string' && a.id && !seen.has(a.id) && seen.add(a.id))
        .map((a, i) => ({
          id: a.id,
          name: cleanName(a.name) || `Account ${i + 1}`,
          color: typeof a.color === 'string' ? a.color : ACCOUNT_COLORS[i % ACCOUNT_COLORS.length],
          service: normalizeService(a.service),
        }));
    }
    if (Number.isInteger(raw.nextNumber) && raw.nextNumber > 0) state.nextNumber = raw.nextNumber;
    if (typeof raw.activeId === 'string') state.activeId = raw.activeId;
    if (SERVICE_IDS.includes(raw.lastService)) state.lastService = raw.lastService;
    if (Number.isFinite(raw.sidebarWidth)) {
      state.sidebarWidth = raw.sidebarWidth <= 120 ? SIDEBAR_COLLAPSED : SIDEBAR_EXPANDED;
    }
    if (typeof raw.theme === 'string' && THEMES.includes(raw.theme)) {
      state.theme = raw.theme;
    }
    for (const key of Object.keys(DEFAULT_PREFS)) {
      if (typeof DEFAULT_PREFS[key] === 'boolean' && typeof raw.prefs?.[key] === 'boolean') state.prefs = { ...DEFAULT_PREFS, ...state.prefs, [key]: raw.prefs[key] };
    }
    state.prefs = { ...DEFAULT_PREFS, ...state.prefs, defaultSurface: raw.prefs?.defaultSurface === 'web' ? 'web' : 'chat' };
    if (raw.memory && typeof raw.memory === 'object') {
      if (typeof raw.memory.shared === 'string') state.memory.shared = raw.memory.shared.slice(0, 20000);
      if (raw.memory.accounts && typeof raw.memory.accounts === 'object') {
        for (const [id, text] of Object.entries(raw.memory.accounts)) {
          if (typeof text === 'string' && seen.has(id)) state.memory.accounts[id] = text.slice(0, 20000);
        }
      }
      if (raw.memory.facts && typeof raw.memory.facts === 'object') {
        for (const [id, list] of Object.entries(raw.memory.facts)) {
          if (!seen.has(id) || !Array.isArray(list)) continue;
          const facts = list.map((item) => sanitizeFact(item)).filter(Boolean).slice(0, MAX_FACTS_PER_ACCOUNT);
          if (facts.length) state.memory.facts[id] = dedupeFacts(facts);
        }
      }
    }
    if (raw.ai && typeof raw.ai === 'object') {
      state.ai.engine = normalizeAiEngine(raw.ai.engine);
      state.ai.profileId = typeof raw.ai.profileId === 'string' ? raw.ai.profileId.slice(0, 80) : '';
      state.ai.baseUrl = typeof raw.ai.baseUrl === 'string' ? raw.ai.baseUrl.trim().slice(0, 500) : '';
      state.ai.model = typeof raw.ai.model === 'string' ? raw.ai.model.trim().slice(0, 200) : '';
      state.ai.format = AI_FORMATS.includes(raw.ai.format) ? raw.ai.format : 'openai';
      state.ai.auth = AI_AUTHS.includes(raw.ai.auth) ? raw.ai.auth : '';
      state.ai.providerRef = typeof raw.ai.providerRef === 'string' ? raw.ai.providerRef.slice(0, 80) : '';
      const sealed = await readAiKeyFromRaw(raw.ai);
      state.ai.apiKey = sealed.key;
      aiKeyEnc = sealed.enc;
      rewriteKey = rewriteKey || sealed.shouldRewrite;

      // Saved custom API connections (keys sealed like the main API key).
      state.ai.connections = [];
      connectionKeyEnc = new Map();
      if (Array.isArray(raw.ai.connections)) {
        for (const item of raw.ai.connections) {
          if (state.ai.connections.length >= MAX_SAVED_CONNECTIONS) break;
          const clean = sanitizeConnection(item);
          if (!clean || state.ai.connections.some((c) => c.id === clean.id)) continue;
          const connSealed = await readSealedKey(item);
          state.ai.connections.push({ ...clean, apiKey: connSealed.key });
          if (connSealed.enc) connectionKeyEnc.set(clean.id, connSealed.enc);
          if (connSealed.shouldRewrite) rewriteKey = true;
        }
      }

      const rawPreset = typeof raw.ai.presetId === 'string' ? raw.ai.presetId.trim().slice(0, 80) : '';
      if (rawPreset.startsWith('conn:')) {
        state.ai.presetId = findConnection(rawPreset) ? rawPreset : 'custom';
      } else if (findPreset(rawPreset)) {
        state.ai.presetId = rawPreset;
      } else {
        // Legacy state without a provider id: infer from the saved base URL.
        state.ai.presetId = inferPresetForBase(state.ai.baseUrl)?.id || 'custom';
      }
    }
    if (raw.briefs && typeof raw.briefs === 'object') {
      for (const [id, route] of Object.entries(raw.briefs)) {
        if (!seen.has(id)) continue;
        const clean = sanitizeBriefRoute(route);
        if (!clean) continue;
        if (clean.engine === 'web' && !seen.has(clean.profileId)) continue;
        state.briefs[id] = clean;
      }
    }
    if (raw.handoff && typeof raw.handoff === 'object') {
      for (const key of ['enabled', 'autoSwitch', 'autoSend']) {
        if (typeof raw.handoff[key] === 'boolean') state.handoff[key] = raw.handoff[key];
      }
      state.handoff.last = sanitizeHandoffRecord(raw.handoff.last);
      if (Array.isArray(raw.handoff.history)) {
        state.handoff.history = raw.handoff.history
          .map((item) => sanitizeHandoffRecord(item))
          .filter(Boolean)
          .slice(0, 20);
      }
    }
    if (raw.window && Number.isFinite(raw.window.width) && Number.isFinite(raw.window.height)) {
      state.window = raw.window;
    }
  } catch (error) {
    // First run has no file. Anything else: keep a copy before it gets overwritten.
    if (error.code !== 'ENOENT') {
      console.error('Could not load state:', error);
      try { fs.copyFileSync(stateFile(), `${stateFile()}.bak-${Date.now()}`); } catch { /* unreadable */ }
    }
  }

  if (!state.accounts.some((a) => a.id === state.activeId)) {
    state.activeId = state.accounts[0]?.id ?? null;
  }
  state.nextNumber = Math.max(state.nextNumber, state.accounts.length + 1);
  // Migrate a legacy plaintext or stale-encryption key to fresh ciphertext now.
  if (rewriteKey) saveState();
}

// API keys are encrypted at rest with the OS keychain (Electron safeStorage:
// DPAPI on Windows, Keychain on macOS, libsecret/kwallet on Linux) whenever
// it is available. Older state files that still carry a plaintext `apiKey`
// are read as-is and re-saved encrypted on the next write.
let aiKeyEnc = ''; // cached base64 ciphertext for state.ai.apiKey

async function encryptAiKey(key) {
  if (!key) return '';
  try {
    if (await safeStorage.isAsyncEncryptionAvailable()) {
      const sealed = await safeStorage.encryptStringAsync(key);
      return Buffer.isBuffer(sealed) ? sealed.toString('base64') : '';
    }
  } catch { /* encryption unavailable: caller falls back to plaintext */ }
  return '';
}

// Shared sealing logic for the active API key and every saved connection key.
async function readSealedKey(raw) {
  if (!raw || typeof raw !== 'object') return { key: '', enc: '', shouldRewrite: false };
  if (typeof raw.apiKeyEnc === 'string' && raw.apiKeyEnc) {
    try {
      if (await safeStorage.isAsyncEncryptionAvailable()) {
        const decrypted = await safeStorage.decryptStringAsync(Buffer.from(raw.apiKeyEnc, 'base64'));
        const value = typeof decrypted === 'string' ? decrypted : decrypted?.result;
        if (typeof value === 'string') {
          const key = value.slice(0, 500);
          if (decrypted && typeof decrypted === 'object' && decrypted.shouldReEncrypt) {
            const fresh = await encryptAiKey(key);
            if (fresh) return { key, enc: fresh, shouldRewrite: true };
          }
          return { key, enc: raw.apiKeyEnc, shouldRewrite: false };
        }
      }
    } catch { /* undecryptable (moved profile / OS key changed): fall through */ }
  }
  const key = typeof raw.apiKey === 'string' ? raw.apiKey.slice(0, 500) : '';
  // Keep ciphertext we could not decrypt, so a locked keychain never erases it.
  if (!key) return { key: '', enc: typeof raw.apiKeyEnc === 'string' ? raw.apiKeyEnc : '', shouldRewrite: false };
  const enc = await encryptAiKey(key);
  return { key, enc, shouldRewrite: Boolean(enc) };
}

async function readAiKeyFromRaw(rawAi) {
  return readSealedKey(rawAi);
}

function cleanHeaders(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  let count = 0;
  for (const [rawName, rawValue] of Object.entries(input)) {
    const name = String(rawName || '').trim();
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!/^[a-z0-9-]+$/i.test(name) || !value) continue;
    if (/^(authorization|x-api-key|content-type|host|content-length|anthropic-version)$/i.test(name)) continue;
    out[name] = value.slice(0, 500);
    count += 1;
    if (count >= 16) break;
  }
  return out;
}

// Validates a saved custom API connection from disk or from the UI. Keys are
// stripped here and attached separately (with safeStorage encryption).
function sanitizeConnection(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.replace(/[^a-z0-9-]/gi, '').slice(0, 40) : '';
  if (!id) return null;
  const label = (typeof raw.label === 'string' ? raw.label.replace(/\s+/g, ' ').trim().slice(0, 40) : '') || 'Custom API';
  const baseUrl = normalizeBaseUrl(typeof raw.baseUrl === 'string' ? raw.baseUrl.slice(0, 500) : '');
  const models = Array.isArray(raw.models)
    ? [...new Set(raw.models.filter((m) => typeof m === 'string').map((m) => m.trim().slice(0, 200)).filter(Boolean))].slice(0, 40)
    : [];
  const format = AI_FORMATS.includes(raw.format) ? raw.format : 'openai';
  return {
    id,
    label,
    baseUrl,
    format,
    auth: AI_AUTHS.includes(raw.auth) ? raw.auth : (format === 'anthropic' ? 'x-api-key' : 'bearer'),
    models,
    headers: cleanHeaders(raw.headers),
  };
}

function publicConnection(conn) {
  return {
    id: conn.id, label: conn.label, baseUrl: conn.baseUrl, format: conn.format, auth: conn.auth,
    models: [...(conn.models || [])], headers: { ...(conn.headers || {}) }, apiKey: conn.apiKey || '',
  };
}

function serializeConnection(conn) {
  const { apiKey, apiKeyEnc: _stored, ...rest } = conn;
  const out = { ...rest };
  const enc = connectionKeyEnc.get(conn.id);
  if (enc) out.apiKeyEnc = enc;
  else if (apiKey) out.apiKey = apiKey;
  return out;
}

// A per-chat brief route: local, a specific signed-in web profile, or the
// active API provider with a model override. null / missing = inherit global.
function sanitizeBriefRoute(route) {
  if (!route || typeof route !== 'object') return null;
  if (route.engine === 'local') return { engine: 'local' };
  if (route.engine === 'web') {
    const profileId = typeof route.profileId === 'string' ? route.profileId.slice(0, 80) : '';
    return profileId ? { engine: 'web', profileId } : null;
  }
  if (route.engine === 'api') {
    const model = typeof route.model === 'string' ? route.model.trim().slice(0, 200) : '';
    return { engine: 'api', model };
  }
  return null;
}

function serializeState() {
  const { engine, profileId, baseUrl, model, apiKey, presetId, format, auth, connections, providerRef } = state.ai;
  const storedAi = { engine, profileId, baseUrl, model, presetId, format, auth, providerRef };
  if (aiKeyEnc) storedAi.apiKeyEnc = aiKeyEnc;
  else if (apiKey) storedAi.apiKey = apiKey;
  if (connections?.length) storedAi.connections = connections.map(serializeConnection);
  return { ...state, ai: storedAi };
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    // Write then rename, so a crash mid-write cannot leave a truncated file.
    const tmp = `${stateFile()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(serializeState(), null, 2));
    fs.renameSync(tmp, stateFile());
  } catch (error) {
    console.error('Could not save state:', error);
  }
}

function publicState() {
  return {
    accounts: state.accounts.map((a) => ({ id: a.id, name: a.name, color: a.color, service: a.service })),
    activeId: state.activeId,
    sidebarWidth: state.sidebarWidth,
    theme: state.theme,
    services: serviceList(),
    lastService: state.lastService,
    platform: process.platform,
    prefs: { ...DEFAULT_PREFS, ...state.prefs },
    briefs: state.briefs,
    ai: {
      engine: state.ai.engine,
      model: state.ai.model,
      presetId: state.ai.presetId,
      presetLabel: API_PRESETS.find((p) => p.id === state.ai.presetId)?.label || state.ai.presetId || 'custom',
    },
  };
}

function broadcastState() {
  if (shellAlive()) win.webContents.send('state:update', publicState());
  broadcastRouting();
}

function sendStatus(id, patch) {
  if (shellAlive()) win.webContents.send('account:status', { id, ...patch });
}

function shellAlive() {
  return Boolean(win && !win.isDestroyed() && !win.webContents.isDestroyed());
}

/* ------------------------------------------------------------------------ */
/* Window and layout                                                        */
/* ------------------------------------------------------------------------ */

function savedWindowOptions() {
  const saved = state.window;
  if (!saved) return { width: 1240, height: 820 };

  const { x, y, width, height } = saved;
  if (![width, height].every(Number.isFinite) || width < 900 || height < 600) return { width: 1240, height: 820 };
  if (![x, y].every(Number.isFinite)) return { width, height };

  const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
  const visible = x < area.x + area.width - 120
    && x + width > area.x + 120
    && y < area.y + area.height - 60
    && y + height > area.y + 60;

  return visible ? { x, y, width, height } : { width, height };
}

function createWindow() {
  const isDarwin = process.platform === 'darwin';
  const barColors = WINDOW_BAR_COLORS[state.theme] || WINDOW_BAR_COLORS.light;
  win = new BrowserWindow({
    ...savedWindowOptions(),
    minWidth: 900,
    minHeight: 600,
    show: false,
    title: 'Model Multi',
    // Frameless with our own HTML top bar. On win/linux the overlay option is
    // what keeps the native min/max/close buttons — it must be passed at
    // creation; setTitleBarOverlay() cannot enable it later. On macOS
    // hiddenInset keeps the traffic lights inside the top bar.
    ...(isDarwin
      ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: (TOPBAR_HEIGHT - 16) / 2 } }
      : {
          titleBarStyle: 'hidden',
          titleBarOverlay: {
            color: barColors.background,
            symbolColor: barColors.symbol,
            height: TOPBAR_HEIGHT,
          },
        }),
    backgroundColor: THEME_BACKGROUNDS[state.theme] || '#faf8f3',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  // On non-darwin, strip the native app menu so the custom top bar can draw
  // its own menubar area. On darwin we keep the native menu.

  win.loadFile(path.join(__dirname, 'ui', 'index.html'));

  const thisWin = win;
  win.once('ready-to-show', () => {
    if (thisWin.isDestroyed() || SMOKE) return;
    if (state.window?.maximized || state.prefs?.startMaximized) thisWin.maximize();
    thisWin.show();
  });

  if (!isDarwin) win.setMenuBarVisibility(false);

  win.on('resize', layoutViews);
  win.on('maximize', layoutViews);
  win.on('unmaximize', layoutViews);
  win.on('enter-full-screen', layoutViews);
  win.on('leave-full-screen', layoutViews);

  win.on('close', () => {
    if (!win || win.isDestroyed()) return;
    state.window = { ...win.getNormalBounds(), maximized: win.isMaximized() };
    saveState();
  });

  win.on('closed', () => {
    modalOpen = false;
    for (const view of views.values()) {
      closeViewPopups(view);
      try { view.webContents.close(); } catch { /* already gone */ }
    }
    views.clear();
    attachedViews.clear();
    win = null;
  });

  win.webContents.on('will-navigate', (event, url) => {
    // The shell is static: never navigate it away, but send real links to the browser.
    event.preventDefault();
    if (/^https?:/i.test(url)) shell.openExternal(url);
  });
}

function contentArea() {
  const [width, height] = win ? win.getContentSize() : [900, 600];
  const top = TOPBAR_HEIGHT;
  return {
    x: state.sidebarWidth,
    y: top,
    width: Math.max(0, width - state.sidebarWidth),
    height: Math.max(0, height - top),
  };
}

function layoutViews() {
  if (!win || win.isDestroyed()) return;
  const bounds = contentArea();
  for (const view of views.values()) view.setBounds(bounds);
}

function showActiveView() {
  if (!win || win.isDestroyed()) return;

  // A shell dialog must stay above the account page, so the native view is
  // detached while a modal is open (native views always stack above the shell).
  if (modalOpen || shellViewOpen) {
    for (const id of [...attachedViews]) {
      const view = views.get(id);
      if (view) win.contentView.removeChildView(view);
      attachedViews.delete(id);
    }
    return;
  }

  const bounds = contentArea();

  for (const [id, view] of views) {
    if (id === state.activeId) {
      if (!attachedViews.has(id)) {
        win.contentView.addChildView(view);
        attachedViews.add(id);
      }
      view.setBounds(bounds);
    } else if (attachedViews.has(id)) {
      win.contentView.removeChildView(view);
      attachedViews.delete(id);
    }
  }
}

function setShellView(open) {
  shellViewOpen = Boolean(open);
  showActiveView();
  return shellViewOpen;
}

function setModalOpen(open) {
  modalOpen = Boolean(open);
  showActiveView();
  return modalOpen;
}

/* ------------------------------------------------------------------------ */
/* Account views                                                            */
/* ------------------------------------------------------------------------ */

function configureSession(account) {
  const partition = partitionFor(account);
  if (configuredSessions.has(partition)) return;
  configuredSessions.add(partition);

  const ses = session.fromPartition(partition);
  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    if (permission === 'media') {
      const types = details?.mediaTypes || [];
      return callback(!types.includes('video'));
    }
    callback(['notifications', 'fullscreen', 'clipboard-sanitized-write'].includes(permission));
  });
  ses.setPermissionCheckHandler((_webContents, permission, _origin, details) => {
    if (permission === 'media') return details?.mediaType !== 'video';
    return ['notifications', 'fullscreen', 'clipboard-sanitized-write'].includes(permission);
  });
}

function ensureView(account) {
  const existing = views.get(account.id);
  if (existing) return existing;

  configureSession(account);

  const view = new WebContentsView({
    webPreferences: {
      partition: partitionFor(account),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  try { view.setBackgroundColor(THEME_BACKGROUNDS[state.theme] || '#faf8f3'); } catch { /* older Electron */ }
  view.setBounds(contentArea());
  view._popups = new Set();

  const wc = view.webContents;

  // Keep OAuth / sign-in popups inside the app, sharing the account's session.
  wc.setWindowOpenHandler(({ url }) => ({
    action: 'allow',
    overrideBrowserWindowOptions: {
      width: 520,
      height: 720,
      ...(win ? { parent: win } : {}),
      autoHideMenuBar: true,
      backgroundColor: THEME_BACKGROUNDS[state.theme] || '#faf8f3',
      webPreferences: {
        partition: partitionFor(account),
        // Google rejects embedded sign-in unless window.chrome looks complete.
        ...(isGoogleAuthUrl(url) ? { preload: path.join(__dirname, 'google-auth-preload.js') } : {}),
      },
    },
  }));

  wc.on('did-create-window', (child) => {
    view._popups.add(child);
    child.on('closed', () => view._popups.delete(child));
  });

  wc.on('dom-ready', () => {
    // Thin scrollbars on the chat page; optionally hide seasonal snow piles.
    // Selectors are generic guesses; background snowflakes are left alone.
    let css = '::-webkit-scrollbar{width:8px;height:6px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{background:rgba(128,128,128,.35);border-radius:4px}';
    if (state.prefs?.hideSnow !== false) css += '[class*="snowdrift" i],[class*="snow-drift" i],[class*="snowpile" i],[class*="snow-pile" i],[data-testid*="snowdrift" i]{display:none!important}';
    wc.insertCSS(css).catch(() => { /* page navigated away */ });
  });

  wc.on('did-start-loading', () => sendStatus(account.id, { loading: true, error: null }));
  wc.on('did-stop-loading', () => sendStatus(account.id, { loading: false }));
  wc.on('did-finish-load', () => sendStatus(account.id, { loading: false, error: null }));
  wc.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) sendStatus(account.id, { loading: false, error: description });
  });
  wc.on('page-title-updated', (_event, title) => sendStatus(account.id, { title }));

  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.control && input.key === 'Tab') {
      // Fallback in case focus traversal eats the menu accelerator.
      event.preventDefault();
      cycleAccount(input.shift ? -1 : 1);
      return;
    }
    if (input.key === 'F5') {
      if (input.isAutoRepeat) return;
      event.preventDefault();
      wc.reload();
    } else if (input.alt && input.key === 'ArrowLeft') {
      event.preventDefault();
      goBack(wc);
    } else if (input.alt && input.key === 'ArrowRight') {
      event.preventDefault();
      goForward(wc);
    }
  });

  wc.on('focus', () => {
    if (shellAlive()) win.webContents.send('view:focus');
  });
  wc.on('render-process-gone', (_event, details) => {
    sendStatus(account.id, {
      loading: false,
      error: details?.reason === 'clean-exit' ? 'Page closed' : 'Page crashed',
    });
  });
  wc.on('unresponsive', () => sendStatus(account.id, { loading: false, error: 'Page unresponsive' }));
  wc.on('responsive', () => sendStatus(account.id, { error: null }));

  views.set(account.id, view);
  if (!SMOKE) wc.loadURL(serviceFor(account).url).catch(() => { /* status events report failures */ });
  return view;
}

function goBack(wc) {
  const history = wc.navigationHistory;
  if (history) {
    if (history.canGoBack()) history.goBack();
  } else if (wc.canGoBack?.()) {
    wc.goBack();
  }
}

function goForward(wc) {
  const history = wc.navigationHistory;
  if (history) {
    if (history.canGoForward()) history.goForward();
  } else if (wc.canGoForward?.()) {
    wc.goForward();
  }
}

function closeViewPopups(view) {
  if (!view?._popups) return;
  for (const popup of [...view._popups]) {
    try { popup.close(); } catch { /* already closed */ }
  }
  view._popups.clear();
}

/* ------------------------------------------------------------------------ */
/* Account operations                                                       */
/* ------------------------------------------------------------------------ */

function nextAccountLabel() {
  const taken = new Set(state.accounts.map((a) => a.name));
  let n = 1;
  while (taken.has(`Account ${n}`)) n += 1;
  return `Account ${n}`;
}

function addAccount(name, service) {
  const number = state.nextNumber++;
  const serviceId = typeof service === 'string' && SERVICES[service] ? service : state.lastService;
  const account = {
    id: crypto.randomUUID(),
    name: cleanName(name) || nextAccountLabel(),
    color: ACCOUNT_COLORS[(number - 1) % ACCOUNT_COLORS.length],
    service: normalizeService(serviceId),
  };

  state.lastService = account.service;
  state.accounts.push(account);
  state.activeId = account.id;
  saveState();
  ensureView(account);
  // Opening an account closes Home / History, including via Ctrl+1-9.
  shellViewOpen = false;
  if (shellAlive()) win.webContents.send('view:account-opened');
  showActiveView();
  broadcastState();
  buildMenu();
  return publicState();
}

function activateAccount(id, options) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return publicState();

  state.activeId = account.id;
  saveState();
  ensureView(account);
  // Opening an account closes Home / History / chat, including via Ctrl+1-9.
  // `background: true` keeps the current shell view (the chat layer opens
  // right after and the page runs offscreen behind it).
  if (!options || options.background !== true) {
    shellViewOpen = false;
    if (shellAlive()) win.webContents.send('view:account-opened');
  }
  showActiveView();
  broadcastState();
  buildMenu();
  return publicState();
}

// User-facing "open this account": uses the preferred surface — the custom
// chat layer unless prefs.defaultSurface is 'web'. Chat opens by notifying
// the renderer, which switches the shell view to the chat for this account.
function openAccountForUser(id) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return publicState();
  if (state.prefs?.defaultSurface === 'web') return activateAccount(id, { surface: 'web' });
  const next = activateAccount(id, { background: true });
  // Keep the provider page offscreen while the renderer switches to chat.
  shellViewOpen = true;
  showActiveView();
  if (shellAlive()) win.webContents.send('chat:open', { accountId: id });
  return next;
}

function renameAccount(id, name) {
  const account = state.accounts.find((a) => a.id === id);
  const cleaned = cleanName(name);
  if (!account || !cleaned) return publicState();

  account.name = cleaned;
  saveState();
  broadcastState();
  buildMenu();
  return publicState();
}

async function removeAccount(id) {
  const index = state.accounts.findIndex((a) => a.id === id);
  if (index === -1) return publicState();

  const [account] = state.accounts.splice(index, 1);
  const view = views.get(id);
  views.delete(id);

  if (view) {
    if (attachedViews.has(id) && win && !win.isDestroyed()) {
      win.contentView.removeChildView(view);
      attachedViews.delete(id);
    }
    closeViewPopups(view);
    try { view.webContents.close(); } catch { /* already gone */ }
  }

  if (state.activeId === id) {
    const next = state.accounts[Math.min(index, state.accounts.length - 1)];
    state.activeId = next ? next.id : null;
  }
  delete state.memory.accounts[id];
  delete state.memory.facts[id];
  limitedAccounts.delete(id);
  handledLimitAccounts.delete(id);
  usageProbesInFlight.delete(id);
  if (router) { router.reset(id); router.setDisabled(id, false); }
  if (state.ai.profileId === id) state.ai.profileId = '';

  // Remove any saved brief route for this account.
  delete state.briefs[id];

  // The fallback account may never have been opened this session.
  const nextActive = state.accounts.find((a) => a.id === state.activeId);
  if (nextActive) ensureView(nextActive);

  saveState();
  showActiveView();
  broadcastState();
  buildMenu();

  // Wipe the saved login and cached data for the removed account.
  const partition = session.fromPartition(partitionFor(account));
  configuredSessions.delete(partitionFor(account));
  try {
    await partition.clearStorageData();
    await partition.clearCache();
    if (typeof partition.clearAuthCache === 'function') await partition.clearAuthCache();
  } catch (error) {
    console.error('Could not fully clear the removed account data:', error);
  }

  return publicState();
}

function reloadAccount(id) {
  const view = views.get(id || state.activeId);
  if (view) view.webContents.reload();
  return publicState();
}

function cycleAccount(direction) {
  if (!state.accounts.length) return;
  const index = state.accounts.findIndex((a) => a.id === state.activeId);
  const next = state.accounts[(index + direction + state.accounts.length) % state.accounts.length];
  openAccountForUser(next.id);
}

function toggleSidebar() {
  state.sidebarWidth = state.sidebarWidth > 120 ? SIDEBAR_COLLAPSED : SIDEBAR_EXPANDED;
  saveState();
  layoutViews();
  broadcastState();
  return publicState();
}

function toggleDevTools() {
  const view = views.get(state.activeId);
  const target = view && view.webContents.isFocused() ? view.webContents : win?.webContents;
  if (target) target.toggleDevTools();
}

/* ------------------------------------------------------------------------ */
/* Theme                                                                    */
/* ------------------------------------------------------------------------ */

function setTheme(theme) {
  if (!THEMES.includes(theme) || state.theme === theme) return publicState();

  state.theme = theme;
  saveState();

  const background = THEME_BACKGROUNDS[theme] || '#faf8f3';
  if (win && !win.isDestroyed()) {
    try { win.setBackgroundColor(background); } catch { /* older Electron */ }
    // Keep the native overlay window controls in step with the theme.
    const barColors = WINDOW_BAR_COLORS[theme];
    if (process.platform !== 'darwin' && barColors && typeof win.setTitleBarOverlay === 'function') {
      try { win.setTitleBarOverlay({ color: barColors.background, symbolColor: barColors.symbol }); } catch { /* overlay not enabled */ }
    }
  }
  for (const view of views.values()) {
    try { view.setBackgroundColor(background); } catch { /* older Electron */ }
  }

  broadcastState();
  buildMenu();
  return publicState();
}

/* ------------------------------------------------------------------------ */
/* Memory brief across profiles                                             */
/* ------------------------------------------------------------------------ */

function memorySnapshot() {
  return {
    shared: state.memory.shared,
    accounts: { ...state.memory.accounts },
    facts: Object.fromEntries(
      Object.entries(state.memory.facts || {}).map(([id, list]) => [id, (Array.isArray(list) ? list : []).map((fact) => ({ ...fact }))]),
    ),
    ai: { ...state.ai },
  };
}

/* ------------------------------------------------------------------------ */
/* Agentic memory: automatic fact extraction                                 */
/* ------------------------------------------------------------------------ *
 * Inspired by OmniRoute's memory extractor: first-person statements in the
 * user's own messages are parsed with lightweight regexes into typed facts
 * (preference / decision / pattern / profile / note), stored per profile with
 * a stable key for upserts, and injected back into handoffs and pasted
 * prompts within a token budget, ranked by keyword overlap with the task. */

const FACT_CATEGORIES = ['preference', 'decision', 'pattern', 'profile', 'note'];
const MAX_FACTS_PER_ACCOUNT = 80;
const MAX_FACT_CONTENT = 400;

const FACT_PATTERNS = [
  { category: 'note', re: /\b(?:remember|note|keep in mind)\s+(?:that\s+)?([^.!?\n;]{3,240})/gi, render: (v) => `Remembered: ${v}` },
  { category: 'preference', re: /\bmy\s+fav(?:ou)?rite\s+([a-z0-9 +#.-]{1,30})\s+is\s+([^.!?\n;]{2,200})/gi, render: (v) => `Favorite ${v[0].trim()}: ${v[1].trim()}` },
  { category: 'preference', re: /\bI(?:['’]d| would)\s+rather\s+([^.!?\n;]{2,200})/gi, render: (v) => `Would rather ${v}` },
  { category: 'preference', re: /\bI\s+(?:really\s+|strongly\s+|kind of\s+|kinda\s+|definitely\s+)?prefer\s+([^.!?\n;]{2,200})/gi, render: (v) => `Prefers ${v}` },
  { category: 'preference', re: /\bI\s+(?:really\s+|absolutely\s+)?(?:like|love|enjoy)\s+([^.!?\n;]{2,200})/gi, render: (v) => `Likes ${v}` },
  { category: 'preference', re: /\bI\s+(?:really\s+)?(?:hate|dislike|detest|avoid)\s+([^.!?\n;]{2,200})/gi, render: (v) => `Dislikes ${v}` },
  { category: 'preference', re: /\bI\s+(?:really\s+)?(?:don['’]?t|do not)\s+(?:like|want|use|enjoy)\s+([^.!?\n;]{2,200})/gi, render: (v) => `Dislikes ${v}` },
  { category: 'decision', re: /\bI(?:['’]ll| will|['’]m going to| am going to|['’]m gonna| am gonna)\s+(?:use|adopt|try|go with|switch to)\s+([^.!?\n;]{2,200})/gi, render: (v) => `Will use ${v}` },
  { category: 'decision', re: /\bI\s+(?:have\s+)?(?:chose|choose|picked|selected|went with|settled on|decided on)\s+([^.!?\n;]{2,200})/gi, render: (v) => `Chose ${v}` },
  { category: 'decision', re: /\bI(?:['’]ve| have)?\s+decided\s+to\s+([^.!?\n;]{2,200})/gi, render: (v) => `Decided to ${v}` },
  { category: 'decision', re: /\b(?:let['’]?s|we\s+should|we\s+will|we(?:['’]ll))\s+(?:use|go with|switch to|adopt)\s+([^.!?\n;]{2,200})/gi, render: (v) => `Let’s use ${v}` },
  { category: 'pattern', re: /\bI\s+usually\s+([^.!?\n;]{2,200})/gi, render: (v) => `Usually ${v}` },
  { category: 'pattern', re: /\bI\s+always\s+([^.!?\n;]{2,200})/gi, render: (v) => `Always ${v}` },
  { category: 'pattern', re: /\bI\s+never\s+([^.!?\n;]{2,200})/gi, render: (v) => `Never ${v}` },
  { category: 'pattern', re: /\bI\s+tend\s+to\s+([^.!?\n;]{2,200})/gi, render: (v) => `Tends to ${v}` },
  { category: 'pattern', re: /\bI(?:['’]m| am)\s+(?:currently\s+)?(?:working on|building|developing|maintaining)\s+([^.!?\n;]{2,200})/gi, render: (v) => `Working on ${v}` },
  { category: 'pattern', re: /\bI\s+(?:mostly\s+)?use\s+([^.!?\n;]{2,200})/gi, render: (v) => `Uses ${v}` },
  { category: 'pattern', re: /\bI(?:['’]m| am)\s+using\s+([^.!?\n;]{2,200})/gi, render: (v) => `Uses ${v}` },
  { category: 'profile', re: /\bmy\s+name\s+is\s+([^.!?\n;]{2,120})/gi, render: (v) => `Name: ${v}` },
  { category: 'profile', re: /\bI(?:['’]m| am)\s+called\s+([^.!?\n;]{2,120})/gi, render: (v) => `Name: ${v}` },
  { category: 'profile', re: /\bI\s+(?:currently\s+)?work\s+(?:at|for)\s+([^.!?\n;]{2,160})/gi, render: (v) => `Works at ${v}` },
  { category: 'profile', re: /\bI\s+live\s+in\s+([^.!?\n;]{2,120})/gi, render: (v) => `Lives in ${v}` },
  { category: 'profile', re: /\bI(?:['’]m| am)\s+a[n]?\s+([^.!?\n;]{2,120})/gi, render: (v) => `Is a ${v}` },
];

function factKey(category, content) {
  const slug = String(content || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${category}:${slug || 'fact'}`;
}

function sanitizeFact(item) {
  if (!item || typeof item !== 'object') return null;
  const content = String(item.content || '').replace(/\s+/g, ' ').trim().slice(0, MAX_FACT_CONTENT);
  if (content.length < 2) return null;
  const category = FACT_CATEGORIES.includes(item.category) ? item.category : 'note';
  const type = item.type === 'episodic' ? 'episodic' : 'factual';
  const key = typeof item.key === 'string' && item.key.trim() ? item.key.trim().slice(0, 120) : factKey(category, content);
  const now = new Date().toISOString();
  const updatedAt = typeof item.updatedAt === 'string' && !Number.isNaN(Date.parse(item.updatedAt)) ? item.updatedAt : now;
  const createdAt = typeof item.createdAt === 'string' && !Number.isNaN(Date.parse(item.createdAt)) ? item.createdAt : updatedAt;
  return { key, category, type, content, createdAt, updatedAt };
}

function dedupeFacts(list) {
  const byKey = new Map();
  for (const item of Array.isArray(list) ? list : []) {
    const fact = sanitizeFact(item);
    if (!fact) continue;
    const previous = byKey.get(fact.key);
    if (!previous || fact.updatedAt >= previous.updatedAt) byKey.set(fact.key, fact);
  }
  return [...byKey.values()]
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, MAX_FACTS_PER_ACCOUNT);
}

// Parses user-authored text into typed facts. Pure and deterministic.
function extractFactsFromText(text) {
  const source = String(text || '').slice(-120000);
  if (!source.trim()) return [];
  const meta = new Set(['it', 'this', 'that', 'them', 'these', 'those', 'so', 'too', 'you', 'him', 'her', 'me', 'us']);
  const found = [];
  for (const def of FACT_PATTERNS) {
    def.re.lastIndex = 0;
    let match;
    while ((match = def.re.exec(source)) && found.length < 300) {
      if (!match[0]) { def.re.lastIndex += 1; continue; }
      const groups = match.slice(1).map((value) => (value == null ? '' : String(value)));
      const last = groups[groups.length - 1].trim();
      if (!last || last.length < 2 || meta.has(last.toLowerCase())) continue;
      if (/^(?:it|this|that)\s+(?:when|if|because)\b/i.test(last)) continue;
      let content = def.render(groups)
        .replace(/\s+/g, ' ')
        .replace(/^[\s"'“”‘’(\[]+|[\s"'“”‘’)\],;:.!?]+$/g, '')
        .trim()
        .slice(0, 240);
      if (content.length < 5) continue;
      const category = def.category;
      const type = category === 'decision' ? 'episodic' : 'factual';
      found.push({ key: factKey(category, content), category, type, content });
    }
  }
  return dedupeFacts(found).map(({ key, category, type, content }) => ({ key, category, type, content }));
}

// Upserts facts for one profile (same key replaces content, timestamps refresh).
function addFactsForAccount(accountId, incoming) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return { added: 0, updated: 0, total: 0, addedItems: [], updatedItems: [] };
  const now = new Date().toISOString();
  const stored = Array.isArray(state.memory.facts[accountId]) ? [...state.memory.facts[accountId]] : [];
  const indexByKey = new Map(stored.map((fact, index) => [fact.key, index]));
  const addedItems = [];
  const updatedItems = [];
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const fact = sanitizeFact({ ...raw, updatedAt: now });
    if (!fact) continue;
    const index = indexByKey.get(fact.key);
    if (index === undefined) {
      indexByKey.set(fact.key, stored.length);
      stored.push({ ...fact, createdAt: now });
      addedItems.push(fact.content);
    } else {
      const previous = stored[index];
      if (previous.content === fact.content) {
        stored[index] = { ...previous, updatedAt: now };
      } else {
        stored[index] = { ...fact, createdAt: previous.createdAt || now };
        updatedItems.push(fact.content);
      }
    }
  }
  const trimmed = stored
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    .slice(0, MAX_FACTS_PER_ACCOUNT);
  if (addedItems.length || updatedItems.length || trimmed.length !== (state.memory.facts[accountId]?.length || 0)) {
    if (trimmed.length) state.memory.facts[accountId] = trimmed;
    else delete state.memory.facts[accountId];
    saveState();
  }
  return { added: addedItems.length, updated: updatedItems.length, total: trimmed.length, addedItems, updatedItems };
}

function extractFactsForAccount(accountId, text) {
  const facts = extractFactsFromText(text);
  const result = addFactsForAccount(accountId, facts);
  return { extracted: facts.length, ...result };
}

function addManualFact(accountId, content) {
  const clean = String(content || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (clean.length < 2) return { ok: false, error: 'Type a fact first.', snapshot: memorySnapshot() };
  const result = addFactsForAccount(accountId, [{ category: 'note', type: 'factual', content: clean }]);
  return { ok: true, ...result, snapshot: memorySnapshot() };
}

function removeFact(accountId, key) {
  const list = state.memory.facts[accountId];
  if (Array.isArray(list) && typeof key === 'string') {
    const next = list.filter((fact) => fact.key !== key);
    if (next.length !== list.length) {
      if (next.length) state.memory.facts[accountId] = next;
      else delete state.memory.facts[accountId];
      saveState();
    }
  }
  return memorySnapshot();
}

function clearFacts(accountId) {
  if (state.memory.facts[accountId]) {
    delete state.memory.facts[accountId];
    saveState();
  }
  return memorySnapshot();
}

// Picks the facts most relevant to `query` within a token budget (4 chars ≈ 1
// token), newest first on ties, mirroring OmniRoute's budgeted retrieval.
function selectRelevantFacts(facts, query, { maxTokens = 500, maxItems = 15 } = {}) {
  const list = (Array.isArray(facts) ? facts : []).filter((fact) => fact && typeof fact.content === 'string');
  if (!list.length) return [];
  const terms = [...new Set(String(query || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [])]
    .filter((term) => !BRIEF_STOPWORDS.has(term));
  const scored = list.map((fact) => {
    const haystack = `${fact.content} ${fact.key || ''}`.toLowerCase();
    let score = 0;
    for (const term of terms) if (haystack.includes(term)) score += 1;
    return { fact, score };
  });
  scored.sort((a, b) => b.score - a.score || String(b.fact.updatedAt || '').localeCompare(String(a.fact.updatedAt || '')));
  const budget = Math.max(40, maxTokens);
  const chosen = [];
  let used = 0;
  for (const { fact } of scored) {
    if (chosen.length >= maxItems) break;
    const tokens = Math.ceil((fact.content.length + fact.category.length + 6) / 4);
    if (chosen.length && used + tokens > budget) continue;
    chosen.push(fact);
    used += tokens;
  }
  return chosen;
}

function factsToText(facts) {
  return (Array.isArray(facts) ? facts : [])
    .map((fact) => `- (${fact.category}) ${fact.content}`)
    .join('\n');
}

// Pulls only the user's own messages from the open page so extracted facts do
// not pick up "I prefer…" phrasing from assistant replies.
async function pageUserText(view) {
  if (!view || view.webContents.isDestroyed()) return '';
  try {
    const raw = await evalInPage(view.webContents, `(${pageExtractConversation.toString()})()`, 12000);
    const messages = Array.isArray(raw?.messages) ? raw.messages : [];
    const user = messages
      .filter((message) => message && message.role === 'user' && typeof message.text === 'string' && message.text.trim())
      .map((message) => message.text.trim())
      .join('\n');
    if (user) return user;
    if (raw?.lastPrompt) return String(raw.lastPrompt);
  } catch { /* no conversation DOM available */ }
  return '';
}

async function extractFactsFromPage() {
  const view = views.get(state.activeId);
  if (!view) return { ok: false, error: 'Open a profile first, then extract facts from its page.' };
  let source = await pageUserText(view);
  let url = '';
  if (source.trim().length < 10) {
    try {
      const info = await evalInPage(view.webContents, `({
        url: location.href,
        text: (document.body ? document.body.innerText : '').slice(0, 60000),
      })`);
      url = info?.url || '';
      source = String(info?.text || '').trim();
    } catch (error) {
      return { ok: false, error: `Could not read the page: ${error.message}` };
    }
  }
  if (source.trim().length < 10) return { ok: false, error: 'Not enough readable text on the open page yet.' };
  const summary = extractFactsForAccount(state.activeId, source);
  return { ok: true, ...summary, url, snapshot: memorySnapshot() };
}

function saveMemory(scope, text) {
  const value = typeof text === 'string' ? text.slice(0, 20000) : '';

  if (scope === 'shared') {
    state.memory.shared = value;
  } else {
    const account = state.accounts.find((a) => a.id === scope);
    if (!account) return memorySnapshot();
    if (value) state.memory.accounts[scope] = value;
    else delete state.memory.accounts[scope];
  }

  saveState();
  return memorySnapshot();
}

async function setAiConfig(config) {
  if (!config || typeof config !== 'object') return { ...state.ai };
  const nextKey = typeof config.apiKey === 'string' ? config.apiKey.slice(0, 500).trim() : state.ai.apiKey;
  const clearingKey = !nextKey && Boolean(state.ai.apiKey);
  // Seal the key before touching state so any concurrent saveState() writes a
  // consistent pair (plaintext in memory + matching ciphertext cache).
  if (nextKey !== state.ai.apiKey || (nextKey && !aiKeyEnc)) {
    aiKeyEnc = await encryptAiKey(nextKey);
  }
  const rawBase = typeof config.baseUrl === 'string' ? config.baseUrl.trim().slice(0, 500) : '';
  const resolvedBase = resolveApiBase(rawBase, nextKey);
  const previousBase = state.ai.baseUrl;
  state.ai.engine = normalizeAiEngine(config.engine);
  state.ai.profileId = typeof config.profileId === 'string' ? config.profileId.slice(0, 80) : '';
  state.ai.baseUrl = resolvedBase;
  if (resolvedBase !== previousBase) state.ai.providerRef = '';
  state.ai.model = typeof config.model === 'string' ? config.model.trim().slice(0, 200) : '';
  state.ai.apiKey = nextKey;
  if (clearingKey) aiKeyEnc = '';

  // Handle presetId: 'conn:<id>' selects a saved connection, a preset id picks a built-in,
  // otherwise infer from base URL (legacy compatibility).
  // The dialog sends no presetId: keep the current one (e.g. a saved connection).
  const rawPreset = typeof config.presetId === 'string' ? config.presetId.trim().slice(0, 80)
    : (resolvedBase === previousBase ? state.ai.presetId : '');
  if (rawPreset.startsWith('conn:')) {
    state.ai.presetId = findConnection(rawPreset) ? rawPreset : 'custom';
  } else if (findPreset(rawPreset)) {
    state.ai.presetId = rawPreset;
  } else {
    state.ai.presetId = inferPresetForBase(state.ai.baseUrl)?.id || 'custom';
  }

  saveState();
  return { ...state.ai, ...(resolvedBase !== rawBase ? { autoFixedBase: true } : {}) };
}

const BRIEF_STOPWORDS = new Set(`a an the and or but if then else when while for to of in on at by with from as is are was were be been being it its this that these those i you he she we they them their our your my me him her us do does did done have has had will would can could should may might must not no so than too very just also into about over after before between under above again more most some such only own same other each few both all any how what which who whom why where there here`.split(' '));

function localBrief(text, maxChars = 1400) {
  const clean = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) return '';

  const chunks = [];
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[•\-*–—]\s+/.test(line) || line.length <= 90) {
      chunks.push(line.replace(/^[•\-*–—]\s+/, ''));
    } else {
      chunks.push(...line.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean));
    }
  }

  const sentences = chunks.filter((s) => s.length >= 24 && s.length <= 600);
  if (!sentences.length) return clean.slice(0, maxChars);

  const freq = new Map();
  for (const sentence of sentences) {
    for (const word of sentence.toLowerCase().match(/[a-z0-9']{3,}/g) || []) {
      if (BRIEF_STOPWORDS.has(word)) continue;
      freq.set(word, (freq.get(word) || 0) + 1);
    }
  }

  const scored = sentences.map((sentence, index) => {
    const words = (sentence.toLowerCase().match(/[a-z0-9']{3,}/g) || []).filter((w) => !BRIEF_STOPWORDS.has(w));
    let score = 0;
    for (const word of words) score += freq.get(word) || 0;
    score = words.length ? score / Math.sqrt(words.length) : 0;
    if (index < 2 || index >= sentences.length - 2) score *= 1.35;
    if (/\b(decided|important|remember|goal|must|need|prefer|always|never|todo|next step)\b/i.test(sentence)) score *= 1.3;
    return { sentence, index, score };
  });

  scored.sort((a, b) => b.score - a.score);
  const picked = [];
  let length = 0;
  for (const item of scored) {
    if (picked.length >= 12) break;
    if (length + item.sentence.length > maxChars && picked.length) continue;
    picked.push(item);
    length += item.sentence.length + 1;
  }
  picked.sort((a, b) => a.index - b.index);

  const output = picked.map((item) => `- ${item.sentence.replace(/^[-•*]\s*/, '')}`).join('\n');
  return output.length > maxChars ? `${output.slice(0, maxChars - 1)}…` : output;
}

const BRIEF_SYSTEM_PROMPT = 'You write compact handoff briefs so another AI assistant can continue work without rereading the full conversation. Capture: user identity and goals, key facts and decisions, constraints and preferences, current state, and open tasks. Be specific and factual. Use 5-10 short bullet points. Do not invent details. Plain text only.';

async function providerBrief(text, id, model) {
  try {
    const req = providerStore.request(id);
    const body = buildBriefRequest({ format: req.format, model, prompt: text, provider: { id }, base: req.base });
    const response = await fetch(`${req.base}${req.format === 'anthropic' ? '/messages' : '/chat/completions'}`, {
      method: 'POST', headers: req.headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) {
      let detail = await response.text().catch(() => '');
      if (req.secret) detail = detail.split(req.secret).join('••••');
      return { error: apiErrorText(response.status, detail, req.secret, req.base, { id }) };
    }
    const data = await response.json();
    recordUsage({ provider: id, model, usage: data.usage, source: 'summariser' });
    const brief = extractBriefText(req.format, data);
    return brief ? { brief, model } : { error: 'endpoint returned an empty response' };
  } catch (error) {
    return { error: `request failed: ${error.message}` };
  }
}

async function apiBrief(text) {
  const { model, apiKey, baseUrl, providerRef } = state.ai;
  if (providerRef) return providerBrief(text, providerRef, model);
  const rawBase = baseUrl || '';
  if (!rawBase || !model) return { error: 'no API base URL/model configured' };

  let format = 'openai';
  let endpointSuffix = '/chat/completions';
  let headers;
  let provider;
  try {
    provider = providerForConfig(state.ai);
    format = provider.format === 'anthropic' ? 'anthropic' : 'openai';
    endpointSuffix = format === 'anthropic' ? '/messages' : '/chat/completions';
    headers = apiRequestConfig(rawBase, apiKey, provider).headers;
  } catch {
    return { error: 'the AI base URL is not a valid URL' };
  }

  const resolvedBase = String(rawBase).replace(/\/+$/, '');
  const url = new URL(`${resolvedBase}${endpointSuffix}`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'base URL must use http or https' };

  const body = buildBriefRequest({ format, model, prompt: text, provider, base: resolvedBase });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const response = await fetch(url.toString(), {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return { error: apiErrorText(response.status, detail, apiKey, resolvedBase, provider) };
    }
    const data = await response.json();
    recordUsage({ provider: provider?.id || hostOf(resolvedBase), model, usage: data.usage, source: 'summariser' });
    const content = extractBriefText(format, data);
    if (typeof content !== 'string' || !content.trim()) return { error: 'endpoint returned an empty response' };
    const label = /opencode\.ai/i.test(resolvedBase) ? `${model} · OpenCode` : model;
    return { brief: content.trim(), model: label };
  } catch (error) {
    return { error: error?.name === 'AbortError' ? 'request timed out' : `request failed: ${error.message}` };
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------------ */
/* Website summariser (runs inside any signed-in profile) + API fallback     */
/* ------------------------------------------------------------------------ */

// Each supported chat site gets a "new chat" URL and selectors for assistant
// replies / stop buttons so the website summariser can run inside ANY signed-in
// profile (DeepSeek preferred, then the current profile, then the first one).
const SUMMARY_TARGETS = {
  claude: {
    newUrl: 'https://claude.ai/new',
    assistant: '.font-claude-response, .font-claude-message, [data-testid="assistant-message"], [data-role="assistant"], [data-message-author-role="assistant"]',
    stop: 'button[aria-label*="Stop" i], button[data-testid="stop-button"], [data-is-streaming="true"]',
  },
  deepseek: {
    newUrl: 'https://chat.deepseek.com/',
    assistant: '.ds-markdown',
    stop: 'button[aria-label*="Stop" i], [data-testid="stop-button"], div[role="button"][aria-label*="Stop" i]',
  },
  chatgpt: {
    newUrl: 'https://chatgpt.com/',
    assistant: '[data-message-author-role="assistant"]',
    stop: 'button[data-testid="stop-button"], button[aria-label*="Stop" i]',
  },
  gemini: {
    newUrl: 'https://gemini.google.com/app',
    assistant: 'model-response, message-content, .model-response-text',
    stop: 'button[aria-label*="Stop" i]',
  },
  grok: {
    newUrl: 'https://grok.com/',
    assistant: '[data-testid="assistant-message"], .message-bubble, .prose',
    stop: 'button[aria-label*="Stop" i], button[data-testid="stop-button"]',
  },
  kimi: {
    newUrl: 'https://www.kimi.com/',
    assistant: '.segment-content, .markdown',
    stop: 'button[aria-label*="Stop" i]',
  },
  qwen: {
    newUrl: 'https://chat.qwen.ai/',
    assistant: '.markdown-body, .qwen-markdown, .markdown',
    stop: 'button[aria-label*="Stop" i]',
  },
  mistral: {
    newUrl: 'https://chat.mistral.ai/chat',
    assistant: '[data-message-author-role="assistant"], .prose',
    stop: 'button[aria-label*="Stop" i]',
  },
  perplexity: {
    newUrl: 'https://www.perplexity.ai/',
    assistant: '.prose, [data-testid="answer"]',
    stop: 'button[aria-label*="Stop" i]',
  },
  zai: {
    newUrl: 'https://chat.z.ai/',
    assistant: '.markdown, .chat-assistant, [data-message-author-role="assistant"]',
    stop: 'button[aria-label*="Stop" i]',
  },
};
const SUMMARY_ASSISTANT_FALLBACK = '.ds-markdown, .font-claude-response, .font-claude-message, [data-testid="assistant-message"], [data-message-author-role="assistant"], model-response, .markdown, .prose';
const SUMMARY_STOP_FALLBACK = 'button[aria-label*="Stop" i], button[data-testid="stop-button"], [data-testid="stop-button"]';
let webSummaryInFlight = false;

function loadUrlWithTimeout(wc, url, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    try {
      wc.loadURL(url).then(() => done(true), () => done(false));
    } catch {
      done(false);
    }
  });
}

function summaryTarget(account) {
  const service = serviceFor(account);
  const def = SUMMARY_TARGETS[service.id] || {};
  return {
    serviceId: service.id,
    label: service.label,
    newUrl: def.newUrl || service.url,
    assistantSelector: def.assistant || SUMMARY_ASSISTANT_FALLBACK,
    stopSelector: def.stop || SUMMARY_STOP_FALLBACK,
  };
}

// Order: explicitly chosen profile → a DeepSeek profile (free web plan) → the
// current profile → the first profile that is not paused at a usage limit.
function pickSummaryProfile(excludeAccountId = '') {
  const candidates = state.accounts.filter((a) => SERVICES[a.service] && a.id !== excludeAccountId && !limitedAccounts.has(a.id));
  if (!candidates.length) {
    const any = state.accounts.some((a) => a.id !== excludeAccountId);
    return { error: any ? 'every profile is paused at a usage limit' : 'no profile available to summarize with — add a profile in the sidebar first' };
  }
  const chosen = state.ai.profileId ? candidates.find((a) => a.id === state.ai.profileId) : null;
  if (chosen) return { profile: chosen };
  const deepseek = candidates.find((a) => a.service === 'deepseek');
  if (deepseek) return { profile: deepseek };
  const active = candidates.find((a) => a.id === state.activeId);
  return { profile: active || candidates[0] };
}

// A hidden window sharing the profile's session partition: it can open a new
// chat without touching the conversation shown in the visible view.
function openSummaryWindow(profile) {
  const bw = new BrowserWindow({
    show: false,
    width: 1180,
    height: 860,
    skipTaskbar: true,
    webPreferences: {
      partition: partitionFor(profile),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });
  try { bw.webContents.setWindowOpenHandler(() => ({ action: 'deny' })); } catch { /* older Electron */ }
  return bw;
}

async function webChatBrief(text, options = {}) {
  if (webSummaryInFlight) return { error: 'a website summary is already running' };
  const { profile, error: pickError } = pickSummaryProfile(options.excludeAccountId || '');
  if (!profile) return { error: pickError };
  const target = summaryTarget(profile);
  const label = `${target.label} web · ${profile.name}`;

  webSummaryInFlight = true;
  let bw = null;
  try {
    bw = openSummaryWindow(profile);
    const wc = bw.webContents;
    const view = { webContents: wc };

    // A fresh chat keeps every summary independent and leaves visible
    // conversations untouched.
    const loaded = await loadUrlWithTimeout(wc, target.newUrl, 30000);
    if (!loaded) return { error: `could not open ${target.label} in the “${profile.name}” profile` };
    if (!(await waitForComposer(view, 30000))) {
      let url = '';
      try { url = wc.getURL(); } catch { /* gone */ }
      if (/login|sign-?in|auth|accounts\.google/i.test(String(url))) {
        return { error: `the “${profile.name}” profile is not signed in to ${target.label}` };
      }
      return { error: `the ${target.label} chat box did not load on “${profile.name}” — open that profile and make sure it is signed in` };
    }

    const nodesJs = `[...document.querySelectorAll(${JSON.stringify(target.assistantSelector)})].filter((el) => el.getClientRects().length)`;
    const baseline = await evalInPage(wc, `${nodesJs}.length`, 4000).catch(() => 0);
    const prompt = [
      BRIEF_SYSTEM_PROMPT,
      '',
      'Reply with only the bullet points (each starting with "- "), no preamble, no markdown headers, no code fences.',
      '',
      'Conversation/page text:',
      '',
      String(text || '').slice(0, 20000),
    ].join('\n');

    const inserted = await insertTextIntoView(view, prompt);
    if (!inserted.ok) return { error: inserted.message || `could not type into the ${target.label} chat box on “${profile.name}”` };

    const submitted = await submitComposer(view);
    if (!submitted.sent) {
      return { error: `${target.label} on “${profile.name}” did not send the summary request — make sure that profile is signed in` };
    }

    const started = Date.now();
    let lastText = '';
    let stable = 0;
    let timedOut = false;
    while (Date.now() - started < 150000) {
      await sleep(1200);
      if (!bw || bw.isDestroyed() || wc.isDestroyed()) return { error: `the ${target.label} summary window closed while summarizing` };
      let stateInfo;
      try {
        stateInfo = await evalInPage(wc, `(() => {
          const nodes = ${nodesJs};
          const last = nodes.length ? nodes[nodes.length - 1] : null;
          const stop = [...document.querySelectorAll(${JSON.stringify(target.stopSelector)})]
            .some((b) => b.getClientRects().length > 0);
          return { count: nodes.length, text: last ? (last.innerText || '') : '', stop, url: location.href };
        })()`, 4000);
      } catch {
        continue;
      }
      if (!stateInfo || typeof stateInfo !== 'object') continue;
      if (!lastText && /login|sign-?in|auth|accounts\.google/i.test(String(stateInfo.url || ''))) {
        return { error: `the “${profile.name}” profile is not signed in to ${target.label}` };
      }
      if (stateInfo.count <= baseline) continue;
      const current = String(stateInfo.text || '').trim();
      if (!current) continue;
      if (current === lastText) {
        stable += 1;
        if ((stable >= 4 && !stateInfo.stop) || stable >= 16) break;
      } else {
        lastText = current;
        stable = 0;
      }
      if (Date.now() - started >= 150000) timedOut = true;
    }

    const brief = lastText.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '').trim().slice(0, 8000);
    if (!brief) {
      return { error: timedOut ? `${target.label} took too long to reply (via “${profile.name}”)` : `${target.label} returned an empty summary (via “${profile.name}”)` };
    }
    return { brief, model: label, via: 'web', profileId: profile.id };
  } catch (error) {
    return { error: `${target.label} website summary failed via “${profile.name}”: ${error.message}` };
  } finally {
    webSummaryInFlight = false;
    try { if (bw && !bw.isDestroyed()) bw.destroy(); } catch { /* already gone */ }
  }
}

// Picks the configured summariser engine and falls back through the other AI
// route before giving up (the caller then keeps localBrief). `options.only`
// asks for just the chosen engine (used by Test summariser). Returns null for
// the local engine or when nothing is configured.
async function summarizeWithAi(text, options = {}) {
  const engine = normalizeAiEngine(state.ai.engine);
  if (engine === 'local') return null;
  const errors = [];
  const apiReady = Boolean(resolveApiBase(state.ai.baseUrl, state.ai.apiKey) && state.ai.model);
  const webReady = state.accounts.some((a) => SERVICES[a.service] && a.id !== (options.excludeAccountId || '') && !limitedAccounts.has(a.id));

  if (engine === 'web') {
    const web = await webChatBrief(text, options);
    if (web?.brief) return web;
    if (web?.error) errors.push(web.error);
    if (options.only) return { error: errors.join(' · ') };
    if (apiReady) {
      const api = await apiBrief(text);
      if (api?.brief) return { ...api, via: 'api', fallback: true };
      if (api?.error) errors.push(`API: ${api.error}`);
    }
    return errors.length ? { error: errors.join(' · ') } : null;
  }

  const api = await apiBrief(text);
  if (api?.brief) return { ...api, via: 'api' };
  if (api?.error) errors.push(`API: ${api.error}`);
  if (options.only) return { error: errors.join(' · ') };
  if (webReady) {
    const web = await webChatBrief(text, options);
    if (web?.brief) return { ...web, fallback: true };
    if (web?.error) errors.push(web.error);
  }
  return errors.length ? { error: errors.join(' · ') } : null;
}

async function testAiSummary() {
  const engine = normalizeAiEngine(state.ai.engine);
  const started = Date.now();
  if (engine === 'local') {
    const brief = localBrief('Model Multi test. The project keeps its state in a local JSON file. The next step is to update the README and run the smoke test. The user prefers short bullet briefs.');
    return { ok: Boolean(brief), engine, model: 'local extractive', ms: Date.now() - started, brief: brief || '', message: 'Built-in local summariser works.' };
  }
  const sample = 'Test note for the summariser:\nThe Model Multi project keeps its state in a local JSON file. The next step is to update the README and run the smoke test. The user prefers short bullet briefs.';
  const result = await summarizeWithAi(sample, { only: true });
  const ms = Date.now() - started;
  if (result?.brief) return { ok: true, engine, model: result.model || state.ai.model || '', ms, brief: result.brief.slice(0, 1200) };
  return { ok: false, engine, ms, error: result?.error || 'no summary engine is configured' };
}

async function scanMemory() {
  const view = views.get(state.activeId);
  if (!view) return { error: 'Open an account first, then scan its page.' };

  let info;
  try {
    info = await evalInPage(view.webContents, `({
      url: location.href,
      title: document.title,
      text: (document.body ? document.body.innerText : '').slice(0, 40000),
    })`);
  } catch (error) {
    return { error: `Could not read the page: ${error.message}` };
  }

  const text = String(info?.text || '').trim();
  if (text.length < 80) return { error: 'Not enough readable text on the open page yet.' };

  const facts = extractFactsForAccount(state.activeId, (await pageUserText(view)) || text);
  const ai = await summarizeWithAi(text);
  if (ai?.brief) {
    return { brief: ai.brief, usedAI: true, model: ai.model || state.ai.model || 'AI', sourceChars: text.length, url: info.url, facts };
  }
  if (ai?.error) {
    return { brief: localBrief(text), usedAI: false, aiError: `AI summary failed (${ai.error})`, sourceChars: text.length, url: info.url, facts };
  }

  return { brief: localBrief(text), usedAI: false, sourceChars: text.length, url: info.url, facts };
}

// Chat composers across the supported sites (Claude ProseMirror, DeepSeek
// textarea#chat-input, ChatGPT prompt textarea, generic contenteditable).
const COMPOSER_SELECTORS = [
  'div.ProseMirror[contenteditable="true"]',
  '[data-testid="chat-input"][contenteditable="true"]',
  'textarea#chat-input',
  'textarea[placeholder*="Message" i]',
  'textarea[placeholder*="DeepSeek" i]',
  'textarea[placeholder*="Ask" i]',
  '#prompt-textarea[contenteditable="true"]',
  'div.ProseMirror',
  'div[contenteditable="true"][role="textbox"]',
  'div[contenteditable="true"]',
  'form textarea',
  'textarea',
];
const COMPOSER_SELECTOR = COMPOSER_SELECTORS.join(', ');

// Pick the first *visible* composer (a hidden search textarea won't win).
function composerLookupJs() {
  return `((sels) => {
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (el.disabled || el.readOnly || el.getAttribute('aria-disabled') === 'true') continue;
        const rect = el.getBoundingClientRect();
        if (rect.width > 40 && rect.height > 14) return el;
      }
    }
    return null;
  })(${JSON.stringify(COMPOSER_SELECTORS)})`;
}

async function insertTextIntoView(view, text) {
  const value = typeof text === 'string' ? text : '';
  if (!value.trim()) return { ok: false, message: 'The text is empty.' };
  if (!view || view.webContents.isDestroyed()) return { ok: false, message: 'No account page to insert into.' };

  try {
    const result = await evalInPage(view.webContents, `(() => {
      const el = ${composerLookupJs()};
      if (!el) return { ok: false, message: 'Could not find the chat box on the open page.' };
      const text = ${JSON.stringify(value)};
      el.focus();
      if (el.tagName === 'TEXTAREA') {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(el, text);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        return { ok: true };
      }
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      const ok = document.execCommand('insertText', false, text);
      return ok ? { ok: true } : { ok: false, message: 'The chat box did not accept the text.' };
    })()`, 8000);
    return result?.ok ? { ok: true, message: 'Inserted into the chat box.' } : { ok: false, message: result?.message || 'Could not insert into the chat box.' };
  } catch (error) {
    return { ok: false, message: error.message };
  }
}

async function insertIntoChat(text) {
  const view = views.get(state.activeId);
  if (!view) return { ok: false, message: 'No active account page.' };
  return insertTextIntoView(view, text);
}

/* ------------------------------------------------------------------------ */
/* Login export / import (session cookies)                                  */
/* ------------------------------------------------------------------------ */

function isServiceDomain(domain, serviceId) {
  if (typeof domain !== 'string') return false;
  const clean = domain.replace(/^\./, '').toLowerCase();
  return serviceFor({ service: serviceId }).domains.some((d) => clean === d || clean.endsWith(`.${d}`));
}

function cookieUrl(cookie) {
  const host = String(cookie.domain || 'claude.ai').replace(/^\./, '');
  const path = cookie.path || '/';
  return `https://${host}${path.startsWith('/') ? path : `/${path}`}`;
}

function isServiceUrl(url, serviceId) {
  try {
    const { protocol, hostname } = new URL(url);
    const host = hostname.toLowerCase();
    return protocol === 'https:' && serviceFor({ service: serviceId }).domains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

// executeJavaScript never settles on a WebContents without a live document;
// bound it so the Tools dialog always gets an answer.
function evalInPage(webContents, code, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('the page did not respond in time'));
    }, timeoutMs);
    webContents.executeJavaScript(code).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

// Cookie names that usually carry a service's login token, checked in order
// before falling back to any cookie whose name looks session-like.
const SESSION_COOKIE_HINTS = {
  claude: ['sessionKey'],
  deepseek: ['ds_session_id'],
  chatgpt: ['__Secure-next-auth.session-token', 'next-auth.session-token', 'oai-client-auth-session'],
  gemini: ['__Secure-1PSID', '__Secure-3PSID', 'SID', 'HSID', 'SSID'],
  grok: ['sso', 'sso-rw', '__Secure-next-auth.session-token'],
  kimi: ['kimi-auth'],
  qwen: ['token'],
  perplexity: ['__Secure-next-auth.session-token'],
  zai: ['token'],
};
// Sites that also keep their login token in localStorage (existing format
// key: storage.localStorage.userToken).
const STORAGE_TOKEN_KEYS = { deepseek: ['userToken'] };
const GENERIC_TOKEN_COOKIE = /(session|token|auth|sid|jwt|api[_-]?key)/i;

// Builds the exact existing login export shape. Keys are unchanged:
// format, version, service, exportedAt, accountName, cookies[], storage.
function buildLoginPayload(account, cookies, storage) {
  const service = serviceFor(account);
  return {
    format: LOGIN_FORMAT,
    version: LOGIN_VERSION,
    service: service.id,
    exportedAt: new Date().toISOString(),
    accountName: account.name,
    cookies: cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      sameSite: c.sameSite || 'lax',
      session: Boolean(c.session),
      expirationDate: Number.isFinite(c.expirationDate) ? c.expirationDate : undefined,
    })),
    storage: storage || undefined,
  };
}

// Reads the cookies (and, when the profile's page is loaded, its localStorage)
// for one account in the existing login format.
async function collectAccountLogin(account) {
  const service = serviceFor(account);
  const ses = session.fromPartition(partitionFor(account));
  let cookies;
  try {
    cookies = (await ses.cookies.get({})).filter((cookie) => isServiceDomain(cookie.domain, account.service));
  } catch (error) {
    return { ok: false, error: `Could not read cookies: ${error.message}` };
  }
  if (!cookies.length) return { ok: false, error: `No ${service.label} login cookies found yet. Sign in to this account first.` };

  let storage = null;
  const view = views.get(account.id);
  // Only ask a real page for localStorage: a view that has not loaded a page
  // yet never answers executeJavaScript. The page checks its own hostname
  // against the service's domains before handing anything back.
  if (view && !view.webContents.isLoading() && isServiceUrl(view.webContents.getURL(), account.service)) {
    try {
      const snapshot = await evalInPage(view.webContents, `(() => {
        const domains = ${JSON.stringify(service.domains)};
        const host = location.hostname.toLowerCase();
        if (!domains.some((d) => host === d || host.endsWith('.' + d))) return null;
        try {
          return {
            origin: location.origin,
            entries: Object.fromEntries(Object.entries(localStorage).map(([k, v]) => [k, String(v).slice(0, 20000)])),
          };
        } catch { return null; }
      })()`, 5000);
      if (snapshot?.origin && snapshot.entries && Object.keys(snapshot.entries).length) {
        storage = { origin: snapshot.origin, localStorage: snapshot.entries };
      }
    } catch { /* page not readable: cookies still export */ }
  }

  return { ok: true, service, cookies, storage, payload: buildLoginPayload(account, cookies, storage) };
}

async function exportAccountLogin(accountId, filePath) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return { ok: false, error: 'Account not found.' };
  const service = serviceFor(account);
  const collected = await collectAccountLogin(account);
  if (!collected.ok) return collected;

  let target = typeof filePath === 'string' && filePath ? filePath : null;
  if (!target) {
    const safeName = account.name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '') || 'account';
    const result = await dialog.showSaveDialog(win || undefined, {
      title: 'Export login tokens',
      defaultPath: `${safeName}-${service.id}-login.json`,
      filters: [{ name: 'Login tokens (JSON)', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    target = result.filePath;
  }

  try {
    fs.writeFileSync(target, JSON.stringify(collected.payload, null, 2), 'utf8');
  } catch (error) {
    return { ok: false, error: `Could not write the file: ${error.message}` };
  }

  return { ok: true, path: target, cookieCount: collected.cookies.length, service: service.id, serviceLabel: service.label };
}

// Copy Token: copies the login token already stored for this account under
// the existing format keys (session cookie or localStorage.userToken). When
// no single token can be singled out, copies the whole existing login payload
// JSON so it can be pasted straight back into Import login.
async function copyAccountToken(accountId) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return { ok: false, error: 'Account not found.' };
  const service = serviceFor(account);
  const collected = await collectAccountLogin(account);
  if (!collected.ok) return collected;

  // 1. localStorage token (existing key: storage.localStorage.userToken).
  const storageEntries = collected.storage?.localStorage || {};
  for (const key of STORAGE_TOKEN_KEYS[account.service] || []) {
    const value = storageEntries[key];
    if (typeof value === 'string' && value.trim()) {
      clipboard.writeText(value);
      return { ok: true, kind: 'storage', label: `${key} (local storage)`, key, service: service.id, length: value.length };
    }
  }

  // 2. A known session cookie for this service, then any session-like cookie.
  const byName = new Map(collected.cookies.map((c) => [c.name, c]));
  let picked = null;
  for (const name of SESSION_COOKIE_HINTS[account.service] || []) {
    if (byName.has(name) && String(byName.get(name).value || '').trim()) { picked = byName.get(name); break; }
  }
  if (!picked) picked = collected.cookies.find((c) => GENERIC_TOKEN_COOKIE.test(c.name) && String(c.value || '').trim()) || null;
  if (!picked && collected.cookies.length === 1) picked = collected.cookies[0];
  if (picked) {
    clipboard.writeText(picked.value);
    return { ok: true, kind: 'cookie', label: `${picked.name} cookie`, key: picked.name, service: service.id, length: picked.value.length };
  }

  // 3. Several cookies and no obvious session cookie: copy the login payload.
  const text = JSON.stringify(collected.payload, null, 2);
  clipboard.writeText(text);
  return {
    ok: true,
    kind: 'login',
    label: `login payload (${collected.cookies.length} cookies)`,
    service: service.id,
    length: text.length,
  };
}

function normalizeSameSite(value) {
  const v = String(value || '').toLowerCase().replace(/[-\s]/g, '_');
  if (v === 'no_restriction' || v === 'none') return 'no_restriction';
  if (v === 'strict') return 'strict';
  if (v === 'lax') return 'lax';
  return 'unspecified';
}

// One cookie from a browser-extension export (Cookie-Editor, EditThisCookie,
// etc.) in the shape Model Multi uses internally.
function normalizeImportedCookie(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' ? raw.name : '';
  const value = typeof raw.value === 'string' ? raw.value : '';
  if (!name || !value) return null;
  let domain = String(raw.domain || raw.host || '').trim().toLowerCase();
  if (!domain) return null;
  const path = typeof raw.path === 'string' && raw.path.startsWith('/') ? raw.path : '/';
  let exp = raw.expirationDate ?? raw.expires ?? raw.expiry ?? raw.expiration;
  exp = exp === undefined || exp === null || exp === '' ? NaN : Number(exp);
  if (Number.isFinite(exp) && exp > 1e12) exp /= 1000; // milliseconds from some exporters
  const session = raw.session === true || !Number.isFinite(exp) || exp <= 0;
  const truthy = (v) => v === true || /^true$/i.test(String(v || ''));
  return {
    name,
    value,
    domain,
    path,
    secure: truthy(raw.secure),
    httpOnly: truthy(raw.httpOnly),
    sameSite: normalizeSameSite(raw.sameSite),
    session,
    expirationDate: session ? undefined : exp,
  };
}

// Netscape cookies.txt ("Get cookies.txt LOCALLY", curl, wget): tab-separated
// domain, includeSubdomains, path, secure, expires, name, value (value may
// contain tabs). Lines starting with #HttpOnly_ mark HttpOnly cookies.
function parseNetscapeCookies(text) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith('#HttpOnly_')) {
      httpOnly = true;
      line = line.slice('#HttpOnly_'.length);
    } else if (line.startsWith('#')) {
      continue;
    }
    const parts = line.split('\t');
    if (parts.length < 7) continue;
    const [domain, includeSubs, path, secure, expires, name, ...rest] = parts;
    const value = rest.join('\t');
    if (!domain || !name || !value) continue;
    const exp = Number(expires);
    const session = !Number.isFinite(exp) || exp <= 0;
    out.push({
      name,
      value,
      domain: domain.trim().toLowerCase(),
      path: path.startsWith('/') ? path : '/',
      secure: /^true$/i.test(secure),
      httpOnly,
      sameSite: 'unspecified',
      session,
      expirationDate: session ? undefined : exp,
    });
    if (!includeSubs) { /* domain stays as exported */ }
  }
  return out;
}

// Accepts a native Model Multi export, a Cookie-Editor / EditThisCookie JSON
// export (array, or { cookies: [...] }) or a Netscape cookies.txt file.
function parseLoginFile(rawText) {
  const text = String(rawText || '').replace(/^\uFEFF/, '').trim();
  if (!text) return { error: 'That file is empty.' };
  if (text.startsWith('[') || text.startsWith('{')) {
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (error) {
      return { error: `Could not read the file: ${error.message}` };
    }
    if (payload && !Array.isArray(payload) && payload.format === LOGIN_FORMAT) {
      return {
        own: true,
        payload,
        cookies: Array.isArray(payload.cookies) ? payload.cookies : [],
        storage: payload.storage || null,
      };
    }
    const list = Array.isArray(payload) ? payload : (Array.isArray(payload?.cookies) ? payload.cookies : null);
    if (!list) return { error: 'That file is not a Model Multi login export.' };
    return {
      own: false,
      cookies: list.map(normalizeImportedCookie).filter(Boolean),
      rawCount: list.length,
      storage: null,
    };
  }
  if (text.includes('\t')) {
    const cookies = parseNetscapeCookies(text);
    if (cookies.length) return { own: false, cookies, rawCount: cookies.length, storage: null };
  }
  return { error: 'That file is not a Model Multi login export or a browser cookie export.' };
}

async function importAccountLogin(accountId, filePath) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return { ok: false, error: 'Account not found.' };
  const service = serviceFor(account);

  let source = typeof filePath === 'string' && filePath ? filePath : null;
  if (!source) {
    const result = await dialog.showOpenDialog(win || undefined, {
      title: 'Import login tokens or browser cookies',
      properties: ['openFile'],
      filters: [{ name: 'Login exports and browser cookies (JSON, TXT)', extensions: ['json', 'txt'] }],
    });
    if (result.canceled || !result.filePaths?.length) return { canceled: true };
    source = result.filePaths[0];
  }

  let rawText;
  try {
    rawText = fs.readFileSync(source, 'utf8');
  } catch (error) {
    return { ok: false, error: `Could not read the file: ${error.message}` };
  }

  const parsed = parseLoginFile(rawText);
  if (parsed.error) return { ok: false, error: parsed.error };

  let cookies;
  if (parsed.own) {
    const payload = parsed.payload;
    // Exports made before multi-site support have no `service` field and are Claude logins.
    const fileService = typeof payload.service === 'string' && SERVICES[payload.service] ? payload.service : 'claude';
    if (fileService !== account.service) {
      const from = SERVICES[fileService]?.label || fileService;
      return { ok: false, error: `That file is a ${from} login, but “${account.name}” is a ${service.label} profile.` };
    }
    cookies = parsed.cookies.filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && isServiceDomain(c.domain, account.service));
    if (!cookies.length) return { ok: false, error: `No ${service.label} login cookies in that file.` };
  } else {
    if (!parsed.cookies.length) return { ok: false, error: 'No cookies were found in that file.' };
    cookies = parsed.cookies.filter((c) => isServiceDomain(c.domain, account.service));
    if (!cookies.length) {
      const sites = [...new Set(parsed.cookies.map((c) => c.domain.replace(/^\./, '')))].slice(0, 3).join(', ');
      return {
        ok: false,
        error: `That browser export only has cookies for ${sites}, not ${service.label}. Export the cookies while the ${service.label} tab is open.`,
      };
    }
  }
  const storage = parsed.storage;

  const ses = session.fromPartition(partitionFor(account));

  try {
    const existing = (await ses.cookies.get({})).filter((c) => isServiceDomain(c.domain, account.service));
    for (const cookie of existing) {
      try { await ses.cookies.remove(cookieUrl(cookie), cookie.name); } catch { /* already gone */ }
    }
  } catch (error) {
    return { ok: false, error: `Could not clear the old login: ${error.message}` };
  }

  let imported = 0;
  for (const cookie of cookies) {
    try {
      const details = {
        url: cookieUrl(cookie),
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || '/',
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        sameSite: normalizeSameSite(cookie.sameSite),
      };
      if (!cookie.session && Number.isFinite(cookie.expirationDate)) details.expirationDate = cookie.expirationDate;
      await ses.cookies.set(details);
      imported += 1;
    } catch (error) {
      console.error('Cookie import failed:', cookie.name, error.message);
    }
  }

  if (!imported) return { ok: false, error: 'None of the cookies could be imported.' };

  // Re-open the site so the imported session takes effect immediately.
  const view = views.get(account.id);
  if (view && !SMOKE) {
    try {
      await loadUrlWithTimeout(view.webContents, service.url, 30000);
    } catch { /* status events report failures */ }
    if (storage?.localStorage && Object.keys(storage.localStorage).length) {
      try {
        const entries = JSON.stringify(storage.localStorage);
        const stored = await evalInPage(view.webContents, `(() => {
          try {
            const domains = ${JSON.stringify(service.domains)};
            const host = location.hostname.toLowerCase();
            if (!domains.some((d) => host === d || host.endsWith('.' + d))) return false;
            const entries = ${entries};
            for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, String(v));
            return true;
          } catch { return false; }
        })()`, 8000);
        if (stored) await view.webContents.reload();
      } catch { /* best effort */ }
    }
  }

  return {
    ok: true,
    path: source,
    cookieCount: imported,
    accountName: account.name,
    serviceLabel: service.label,
    // DeepSeek decides whether you are signed in from localStorage.userToken
    // as well as the ds_session_id cookie; cookie-only browser exports lack it.
    needsStorage: account.service === 'deepseek' && !(storage?.localStorage && Object.keys(storage.localStorage).length),
  };
}

// Browser cookie exports never include local storage, but some sites (DeepSeek)
// keep the login token there — localStorage.userToken is JSON like
// {"value":"…","__version":"0"}. Accept that JSON, a JSON object of storage
// entries, { "localStorage": {...} } or just the bare token string.
function parseStorageInput(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { error: 'Paste the local storage value copied from your browser first.' };
  if (raw.length > 200000) return { error: 'That local storage text is too large.' };
  const entryText = (value) => {
    if (typeof value === 'string') return value.slice(0, 20000);
    try { return JSON.stringify(value).slice(0, 20000); } catch { return null; }
  };
  const fromEntries = (obj) => {
    const entries = {};
    for (const [key, value] of Object.entries(obj)) {
      if (!key || key.length > 200) continue;
      const str = entryText(value);
      if (str === null) continue;
      entries[key] = str;
      if (Object.keys(entries).length >= 100) break;
    }
    return entries;
  };

  let parsed;
  let parsedOk = true;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsedOk = false;
  }
  if (!parsedOk) {
    // A bare token copied straight from the Application tab / console.
    if (/^[\w.~+/=-]{8,8000}$/.test(raw)) return { entries: { userToken: raw } };
    return { error: 'That does not look like the userToken value or localStorage JSON. Copy localStorage.getItem("userToken") from your browser console and paste it here.' };
  }
  if (typeof parsed === 'string') {
    if (!parsed.trim()) return { error: 'That local storage value is empty — copy it again while signed in to the site.' };
    return { entries: { userToken: parsed.slice(0, 20000) } };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'Paste localStorage values as a JSON object, or just the userToken value.' };
  }
  if (parsed.localStorage && typeof parsed.localStorage === 'object' && !Array.isArray(parsed.localStorage)) {
    const entries = fromEntries(parsed.localStorage);
    if (Object.keys(entries).length) return { entries };
    return { error: 'No local storage entries were found in that text.' };
  }
  // DeepSeek's own userToken JSON: {"value":"…","__version":"0"} (keep any
  // extra fields as part of the token string).
  const keys = Object.keys(parsed);
  if (!('userToken' in parsed) && typeof parsed.value === 'string' && '__version' in parsed) {
    return { entries: { userToken: JSON.stringify(parsed).slice(0, 20000) } };
  }
  const entries = fromEntries(parsed);
  return Object.keys(entries).length
    ? { entries }
    : { error: 'No local storage entries were found in that text.' };
}

async function applyBrowserStorage(accountId, input) {
  const account = state.accounts.find((a) => a.id === accountId);
  if (!account) return { ok: false, error: 'Account not found.' };
  const service = serviceFor(account);
  const parsed = parseStorageInput(input);
  if (parsed.error) return { ok: false, error: parsed.error };
  const { entries } = parsed;
  const keyCount = Object.keys(entries).length;
  if (SMOKE) return { ok: true, keyCount, accountName: account.name, serviceLabel: service.label };

  const view = views.get(account.id);
  if (!view) return { ok: false, error: 'Open this profile once (click it in the sidebar), then try again.' };
  const wc = view.webContents;
  const setEntries = () => evalInPage(wc, `(() => {
    try {
      const domains = ${JSON.stringify(service.domains)};
      const host = location.hostname.toLowerCase();
      if (!domains.some((d) => host === d || host.endsWith('.' + d))) return false;
      const entries = ${JSON.stringify(entries)};
      for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, String(v));
      return true;
    } catch { return false; }
  })()`, 8000);

  try {
    let stored = false;
    if (!wc.isLoading() && isServiceUrl(wc.getURL(), account.service)) {
      try { stored = await setEntries(); } catch { stored = false; }
    }
    if (!stored) {
      await loadUrlWithTimeout(wc, service.url, 30000);
      stored = await setEntries();
    }
    if (!stored) return { ok: false, error: `Could not write local storage on the ${service.label} page. Open this profile and make sure it finished loading, then try again.` };
    // Open the site's root rather than reloading /sign_in so the app boots
    // with the token (and redirects to the signed-in home once accepted).
    try {
      await loadUrlWithTimeout(wc, service.url, 30000);
    } catch {
      wc.reload();
    }
  } catch (error) {
    return { ok: false, error: `Could not save the browser local storage: ${error.message}` };
  }
  return { ok: true, keyCount, accountName: account.name, serviceLabel: service.label };
}

/* ------------------------------------------------------------------------ */
/* Mass login import / export (existing format keys only)                   */
/* ------------------------------------------------------------------------ */

const LOGIN_BUNDLE_FORMAT = 'claude-multi-login-bundle';
const LOGIN_BUNDLE_VERSION = 1;

// Accepts the storage object from an existing login export:
// { origin, localStorage: { key: string } }. Returns null when unusable.
function sanitizeImportedStorage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw.localStorage;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null;
  const entries = {};
  for (const [key, value] of Object.entries(source)) {
    if (!key || key.length > 200) continue;
    let str = null;
    if (typeof value === 'string') str = value.slice(0, 20000);
    else if (value !== null && value !== undefined) { try { str = JSON.stringify(value).slice(0, 20000); } catch { str = null; } }
    if (str === null) continue;
    entries[key] = str;
    if (Object.keys(entries).length >= 100) break;
  }
  if (!Object.keys(entries).length) return null;
  return { origin: typeof raw.origin === 'string' ? raw.origin.slice(0, 200) : '', localStorage: entries };
}

// Creates and registers an account using the existing account keys only
// (id, name, color, service); its isolated partition follows the existing
// `persist:claude-account-<id>` scheme.
function createAccountRecord(name, service) {
  const number = state.nextNumber++;
  const serviceId = typeof service === 'string' && SERVICES[service] ? service : state.lastService;
  const account = {
    id: crypto.randomUUID(),
    name,
    color: ACCOUNT_COLORS[(number - 1) % ACCOUNT_COLORS.length],
    service: normalizeService(serviceId),
  };
  state.lastService = account.service;
  state.accounts.push(account);
  return account;
}

async function setPartitionCookies(account, cookies) {
  const ses = session.fromPartition(partitionFor(account));
  let imported = 0;
  for (const cookie of cookies) {
    try {
      const details = {
        url: cookieUrl(cookie),
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path || '/',
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        sameSite: normalizeSameSite(cookie.sameSite),
      };
      if (!cookie.session && Number.isFinite(cookie.expirationDate)) details.expirationDate = cookie.expirationDate;
      await ses.cookies.set(details);
      imported += 1;
    } catch (error) {
      console.error('Cookie import failed:', cookie.name, error.message);
    }
  }
  return imported;
}

// Writes saved localStorage entries into an account's page (used after a mass
// import for sites like DeepSeek whose login lives in storage.userToken).
async function restoreStorageOnPage(account, storage) {
  const entries = storage?.localStorage;
  if (!entries || !Object.keys(entries).length) return false;
  if (SMOKE) return true;
  const service = serviceFor(account);
  const view = ensureView(account);
  if (!view) return false;
  const wc = view.webContents;
  const setEntries = () => evalInPage(wc, `(() => {
    try {
      const domains = ${JSON.stringify(service.domains)};
      const host = location.hostname.toLowerCase();
      if (!domains.some((d) => host === d || host.endsWith('.' + d))) return false;
      const entries = ${JSON.stringify(entries)};
      for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, String(v));
      return true;
    } catch { return false; }
  })()`, 8000);
  try {
    let stored = false;
    if (!wc.isLoading() && isServiceUrl(wc.getURL(), account.service)) {
      try { stored = await setEntries(); } catch { stored = false; }
    }
    if (!stored) {
      await loadUrlWithTimeout(wc, service.url, 30000);
      stored = await setEntries();
    }
    if (stored) {
      try { await loadUrlWithTimeout(wc, service.url, 30000); } catch { wc.reload(); }
    }
    return stored;
  } catch {
    return false;
  }
}

// Mass Export: writes one JSON file containing the existing login payload for
// each selected account (or every account when ids is empty). Each entry uses
// the unchanged single-login keys: format, version, service, exportedAt,
// accountName, cookies[], storage.
async function massExportAccounts(ids, filePath) {
  const wanted = Array.isArray(ids) && ids.length ? new Set(ids) : null;
  const accounts = state.accounts.filter((a) => !wanted || wanted.has(a.id));
  if (!accounts.length) return { ok: false, error: wanted ? 'No saved accounts match the selection.' : 'No accounts to export yet.' };

  const payloads = [];
  const skipped = [];
  for (const account of accounts) {
    const collected = await collectAccountLogin(account);
    if (!collected.ok) {
      skipped.push({ id: account.id, name: account.name, reason: collected.error });
      continue;
    }
    payloads.push(collected.payload);
  }
  if (!payloads.length) {
    return { ok: false, error: 'None of the selected accounts have login tokens yet. Sign in to them first.', skipped, total: accounts.length };
  }

  let target = typeof filePath === 'string' && filePath ? filePath : null;
  if (!target) {
    const result = await dialog.showSaveDialog(win || undefined, {
      title: 'Mass export logins',
      defaultPath: `model-multi-logins-${new Date().toISOString().slice(0, 10)}.json`,
      filters: [{ name: 'Login bundle (JSON)', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    target = result.filePath;
  }

  const bundle = {
    format: LOGIN_BUNDLE_FORMAT,
    version: LOGIN_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    accounts: payloads,
  };
  try {
    fs.writeFileSync(target, JSON.stringify(bundle, null, 2), 'utf8');
  } catch (error) {
    return { ok: false, error: `Could not write the file: ${error.message}` };
  }
  return { ok: true, path: target, exported: payloads.length, skipped, total: accounts.length };
}

// Reads a mass bundle ({ accounts: [...] }) or a single existing login export.
function readLoginBundle(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return { error: 'That file is empty.' };
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (error) {
    return { error: `Could not read the bundle: ${error.message}` };
  }
  if (Array.isArray(payload)) return { entries: payload.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)) };
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.accounts)) return { entries: payload.accounts.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)) };
    if (payload.format === LOGIN_FORMAT || Array.isArray(payload.cookies)) return { entries: [payload] };
  }
  return { error: 'That file is not a login bundle. Pick a file created by Mass Export or Export login.' };
}

// Mass Import: creates a new isolated account for every login in the bundle
// and restores its cookies (and localStorage when present). Existing accounts
// are never modified or overwritten.
async function massImportAccounts(filePath) {
  let source = typeof filePath === 'string' && filePath ? filePath : null;
  if (!source) {
    const result = await dialog.showOpenDialog(win || undefined, {
      title: 'Mass import logins',
      properties: ['openFile'],
      filters: [{ name: 'Login bundle or login export (JSON)', extensions: ['json'] }],
    });
    if (result.canceled || !result.filePaths?.length) return { canceled: true };
    source = result.filePaths[0];
  }
  let rawText;
  try {
    rawText = fs.readFileSync(source, 'utf8');
  } catch (error) {
    return { ok: false, error: `Could not read the file: ${error.message}` };
  }
  const bundle = readLoginBundle(rawText);
  if (bundle.error) return { ok: false, error: bundle.error };
  if (!bundle.entries.length) return { ok: false, error: 'No account logins were found in that bundle.' };

  const failed = [];
  const takenNames = new Set(state.accounts.map((a) => a.name));
  const uniqueName = (base) => {
    let name = base;
    let n = 2;
    while (takenNames.has(name)) { name = `${base} (${n})`; n += 1; }
    takenNames.add(name);
    return name;
  };

  const plan = [];
  for (const entry of bundle.entries) {
    // Same rule as single import: exports without a `service` field are Claude.
    const serviceId = typeof entry.service === 'string' && SERVICES[entry.service] ? entry.service : 'claude';
    const service = SERVICES[serviceId];
    const rawCookies = Array.isArray(entry.cookies) ? entry.cookies : [];
    const cookies = rawCookies
      .map((raw) => {
        const normalized = normalizeImportedCookie(raw);
        if (!normalized) return null;
        return isServiceDomain(normalized.domain, serviceId) ? normalized : null;
      })
      .filter(Boolean);
    if (!cookies.length) {
      failed.push({ accountName: String(entry.accountName || 'Account').slice(0, 80), error: `No ${service.label} login cookies in this entry.` });
      continue;
    }
    const storage = sanitizeImportedStorage(entry.storage);
    plan.push({ name: uniqueName(cleanName(entry.accountName) || service.label), serviceId, cookies, storage });
  }
  if (!plan.length) return { ok: false, error: 'No usable logins were found in that bundle.', failed };

  const created = [];
  for (const item of plan) {
    const account = createAccountRecord(item.name, item.serviceId);
    const count = await setPartitionCookies(account, item.cookies);
    if (!count) {
      const index = state.accounts.findIndex((a) => a.id === account.id);
      if (index !== -1) state.accounts.splice(index, 1);
      failed.push({ accountName: item.name, error: 'None of the cookies could be imported.' });
      continue;
    }
    created.push({ account, item, count });
  }
  if (!created.length) return { ok: false, error: 'None of the logins could be imported.', failed };

  // Imported accounts are appended without switching away from the current
  // account or closing the Home view that started the import.
  saveState();
  for (const { account, item } of created) {
    if (item.storage) {
      try { await restoreStorageOnPage(account, item.storage); } catch { /* best effort */ }
    }
  }
  broadcastState();
  buildMenu();

  return {
    ok: true,
    path: source,
    total: bundle.entries.length,
    failed,
    imported: created.map(({ account, item, count }) => ({
      id: account.id,
      name: account.name,
      service: item.serviceId,
      serviceLabel: SERVICES[item.serviceId].label,
      cookieCount: count,
      storageKeys: item.storage ? Object.keys(item.storage.localStorage).length : 0,
    })),
  };
}

async function exportActiveLoginFromMenu() {
  const account = state.accounts.find((a) => a.id === state.activeId);
  if (!account) {
    dialog.showMessageBox(win, { type: 'info', title: 'Export login', message: 'No active account', detail: 'Add and open an account first.' });
    return;
  }
  const result = await exportAccountLogin(account.id);
  if (result.canceled) return;
  dialog.showMessageBox(win, {
    type: result.ok ? 'info' : 'error',
    title: 'Export login',
    message: result.ok ? 'Login exported' : 'Export failed',
    detail: result.ok
      ? `Saved ${result.cookieCount} login tokens for "${account.name}" to:\n${result.path}\n\nKeep this file private — anyone with it can sign in to this account.`
      : (result.error || 'Unknown error'),
  });
}

async function importActiveLoginFromMenu() {
  const account = state.accounts.find((a) => a.id === state.activeId);
  if (!account) {
    dialog.showMessageBox(win, { type: 'info', title: 'Import login', message: 'No active account', detail: 'Add and open an account first.' });
    return;
  }
  const result = await importAccountLogin(account.id);
  if (result.canceled) return;
  dialog.showMessageBox(win, {
    type: result.ok ? 'info' : 'error',
    title: 'Import login',
    message: result.ok ? 'Login imported' : 'Import failed',
    detail: result.ok
      ? `Imported ${result.cookieCount} login tokens into "${account.name}". The account page was reloaded.`
      : (result.error || 'Unknown error'),
  });
}

function openToolsWindow(tab = 'memory') {
  if (shellAlive()) win.webContents.send('ui:open-tools', tab);
}

/* ------------------------------------------------------------------------ */
/* Auto handoff when a profile runs out of usage                            */
/* ------------------------------------------------------------------------ */

const USAGE_POLL_MS = 4000;
const USAGE_PROBE_TIMEOUT_MS = 3500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Phrasings used by claude.ai usage-limit notices (inline banners, paused
// response warnings and the upgrade modal), kept in sync with the page probe.
const HANDOFF_LIMIT_SOURCES = [
  'out of free messages',
  'free (?:usage|messages?) (?:returns?|return|ran out|is back)',
  'paused when your free usage ran out',
  'paused:?\\s*your free usage returns',
  'stopped by a usage limit',
  'hit your limit for (?:claude )?messages',
  'hit your [\\w-]+ (?:message|usage) limit',
  'your free usage ran out',
  '(?:usage|message|chat|conversation|daily|weekly|5-hour|five-hour) limits? (?:reached|exceeded|hit|exhausted|will reset|resets?)',
  "you(?:'|’)?ve (?:reached|hit|used up|exhausted) (?:your|all(?: of)? your|the) (?:[\\w-]+ ){0,2}limit\\b",
  "you(?:'|’)?ve (?:reached|hit) (?:your|the) (?:[\\w-]+ ){0,2}(?:limit|maximum)\\b",
  '\\b(?:hit|reached) (?:your|the) (?:[\\w-]+ ){0,2}limit\\b',
  "you(?:'|’)?re (?:out of|at) (?:your )?(?:extra )?(?:usage|messages?|chats?|limit)\\b",
  'out of (?:extra )?usage\\b',
  'limits? (?:will )?resets? (?:at|in|on)\\s+(?:\\d|noon|midnight|tomorrow)',
  'no (?:more )?(?:free )?(?:messages|usage) (?:left|remaining)',
  'message limit reached',
  'too many (?:messages|requests)',
  'upgrade to keep chatting',
  'your free usage returns',
  'daily limit reached',
  'message cap reached',
  'conversation limit reached',
  'come back tomorrow',
  'limit (?:will )?resets? in',
  // Generic / DeepSeek-style daily free-usage notices.
  'reached (?:the |your )?(?:daily |today[’\']s )?(?:free )?(?:message |usage |chat )?limit',
  'limit of (?:free|daily|today[’\']s) (?:messages|usage|chats)',
  'free (?:messages|usage|chats?) (?:for today )?(?:is|are|has been) (?:used up|exhausted|reached)',
  'usage limit (?:reached|exceeded|hit)',
  'daily (?:free )?(?:usage|message) limit',
  'quota (?:exceeded|reached)',
  'try again tomorrow',
  // Chinese-language notices (DeepSeek, Kimi, Qwen, Z.ai and others).
  '达到(?:了)?(?:今日|今天|每日)?(?:的)?(?:免费)?(?:使用)?上限',
  '(?:今日|今天|每日)?(?:免费)?(?:额度|次数|对话次数)(?:已)?(?:用完|用尽|耗尽)',
  '使用次数已(?:达上限|用完|用尽)',
  '请?(?:明天|明日)再试',
];
const HANDOFF_LIMIT_REGEXES = HANDOFF_LIMIT_SOURCES.map((source) => new RegExp(source, 'i'));

const limitedAccounts = new Map(); // accountId -> { at, phrase, resetAt }
const handledLimitAccounts = new Set(); // limit episodes already handed off
const usageProbesInFlight = new Set();
const handoffsInFlight = new Set();
let usageWatchTimer = null;

// Extracts an estimated quota-reset time from a limit notice, if the site
// states one ("try again in 3 hours", "resets at 5pm", "try again tomorrow",
// "3 小时后" ...). Returns an ISO string in the future, or ''. Unknown wording
// simply yields '' (the lock then lasts until the page stops showing a limit).
function parseLimitReset(text, now = new Date()) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const base = now.getTime();
  const iso = (ms) => {
    if (!Number.isFinite(ms)) return '';
    if (ms <= base + 20000 || ms > base + 7 * 24 * 60 * 60 * 1000) return '';
    return new Date(ms).toISOString();
  };
  const nextDay = () => {
    const d = new Date(base);
    d.setHours(0, 5, 0, 0);
    d.setDate(d.getDate() + 1);
    return d.getTime();
  };

  // 1. Relative durations: "try again in 2 hours 30 minutes", "resets in 3h".
  const rel = raw.match(/\b(?:try again|available(?: again)?|come back|resets?|returns?|back|wait)\b[^.!?\n]{0,48}?\bin\s+((?:\d+\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b\s*)+)/i);
  if (rel) {
    let ms = 0;
    const unitRe = /(\d+)\s*(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi;
    let part;
    while ((part = unitRe.exec(rel[1]))) {
      const n = Number(part[1]);
      const unit = part[2][0].toLowerCase();
      if (unit === 'd') ms += n * 86400000;
      else if (unit === 'h') ms += n * 3600000;
      else if (unit === 'm') ms += n * 60000;
      else ms += n * 1000;
    }
    if (ms > 0) return iso(base + ms);
  }
  const relZh = raw.match(/(\d+)\s*(天|小时|个小时|分钟|秒钟|秒)\s*(?:后|以后|之后再)/);
  if (relZh) {
    const n = Number(relZh[1]);
    const unit = relZh[2];
    const ms = unit === '天' ? n * 86400000
      : unit.includes('小时') ? n * 3600000
        : unit === '分钟' ? n * 60000 : n * 1000;
    if (ms > 0) return iso(base + ms);
  }

  // 2. Clock times: "resets at 5:00 PM", "try again at 14:30", "until 9am".
  const clock = raw.match(/\b(?:at|until|til|by|after)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (clock) {
    let hour = Number(clock[1]);
    const minute = clock[2] ? Number(clock[2]) : 0;
    const marker = (clock[3] || '').toLowerCase();
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      if (marker === 'pm' && hour < 12) hour += 12;
      if (marker === 'am' && hour === 12) hour = 0;
      // A bare number without ":minutes", am/pm or limit wording ("at 2")
      // is too ambiguous to trust as a reset time.
      if (clock[2] || marker || /resets?|try again|available|limited|limit/i.test(raw)) {
        const d = new Date(base);
        d.setHours(hour, minute, 0, 0);
        if (d.getTime() <= base + 20000) d.setDate(d.getDate() + 1);
        return iso(d.getTime());
      }
    }
  }
  if (/\b(?:at|by|until|til)\s+midnight\b/i.test(raw)) {
    const d = new Date(base);
    d.setHours(24, 0, 5, 0);
    return iso(d.getTime());
  }

  // 3. "tomorrow" / "明天" without a clock time.
  if (/\btomorrow\b/i.test(raw)) return iso(nextDay());
  if (/明天|明日|次日/.test(raw)) return iso(nextDay());

  return '';
}

// Releases quota locks whose parsed reset time has passed and reloads those
// chat pages (a page left open still shows the old banner, so the next probe
// would otherwise lock the profile again). Mirrors OmniRoute's quota-lock
// reset window: a lock lasts at most until the announced reset.
function refreshExpiredLimits(now = Date.now()) {
  let changed = false;
  for (const [id, info] of [...limitedAccounts.entries()]) {
    if (!info?.resetAt) continue;
    const resetMs = Date.parse(info.resetAt);
    if (!Number.isFinite(resetMs) || resetMs > now) continue;
    limitedAccounts.delete(id);
    handledLimitAccounts.delete(id);
    if (router) router.clearLimit(id);
    const account = state.accounts.find((a) => a.id === id);
    if (account) {
      emitHandoffEvent({
        type: 'cleared',
        accountId: id,
        accountName: account.name,
        message: `“${account.name}”’s limit reset time passed — checking it again.`,
      });
      const wc = views.get(id)?.webContents;
      try {
        if (wc && !wc.isDestroyed() && !wc.isLoading() && isWatchableServiceUrl(wc.getURL(), account.service)) wc.reload();
      } catch { /* ignore */ }
    }
    changed = true;
  }
  if (changed) broadcastRouting();
  return changed;
}

// Serialised into the claude.ai page: returns { limited, phrase } only when a
// limit phrase is visible outside message bodies and the composer, so a chat
// that merely talks about usage limits does not trigger a handoff.
function pageProbeUsage(patternSources) {
  const patterns = patternSources.map((source) => new RegExp(source, 'i'));
  const body = document.body;
  if (!body) return { limited: false, unknown: false };

  const quick = (body.innerText || '').slice(0, 250000);
  let found = false;
  for (const re of patterns) {
    if (re.test(quick)) { found = true; break; }
  }
  if (!found) return { limited: false, unknown: false };

  const isShown = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (!el.getClientRects().length) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  };

  const SKIP_SEL = 'div.ProseMirror[contenteditable="true"], [contenteditable="true"], textarea, [data-testid="user-message"], [data-testid="assistant-message"], [data-testid="human-message"], [data-testid*="message"], .font-user-message, .font-claude-response, .font-claude-message, .standard-markdown, .progressive-markdown, [data-perf-reply-text], .prose, .ds-markdown, .ds-message, [data-message-author-role], .fbb737a4, script, style, noscript';
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const parts = [];
  let total = 0;
  let visited = 0;
  let node;
  while ((node = walker.nextNode()) && visited < 30000) {
    const value = node.nodeValue;
    if (!value || !value.trim()) continue;
    visited += 1;
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.closest && parent.closest(SKIP_SEL)) continue;
    if (!isShown(parent)) continue;
    parts.push(value.trim());
    total += value.length;
    if (total > 120000) break;
  }
  const noticed = parts.join(' ');
  for (const re of patterns) {
    const match = noticed.match(re);
    if (match) return { limited: true, phrase: match[0].slice(0, 200), context: noticed.slice(0, 1200), source: 'notice', unknown: false };
  }

  // Explicit banners, warnings and dialogs are trusted when visible.
  const banners = document.querySelectorAll('div[data-cds="Banner"], section[data-composer-stand-in], [data-testid="message-warning"], [data-testid="limit-banner"], [role="alert"], [role="dialog"]');
  for (const el of banners) {
    if (!isShown(el)) continue;
    const text = (el.innerText || '').slice(0, 6000);
    for (const re of patterns) {
      const match = text.match(re);
      if (match) return { limited: true, phrase: match[0].slice(0, 200), context: text.slice(0, 1200), source: 'banner', unknown: false };
    }
  }
  return { limited: false, unknown: false };
}

// Serialised into the claude.ai page: pulls the conversation messages, the
// composer draft and the last prompt out of the DOM.
function pageExtractConversation() {
  const clean = (value) => String(value || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const USER_SEL = '[data-testid="user-message"], .font-user-message, [data-testid="human-message"], [data-message-author-role="user"], [data-role="user"], .fbb737a4';
  const ASSISTANT_SEL = '[data-testid="assistant-message"], .font-claude-response, .font-claude-message, [data-message-author-role="assistant"], [data-role="assistant"], .ds-markdown';
  const CONTENT_SEL = '[data-perf-reply-text], .standard-markdown, .progressive-markdown, .prose, .ds-markdown, .markdown, [class*="markdown"]';
  const NOISE_SEL = 'button, script, style, svg, [data-testid="message-actions"], [aria-hidden="true"], [class*="sr-only"], [hidden]';

  const isShown = (el) => {
    if (!el || el.nodeType !== 1) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    return el.getClientRects().length > 0;
  };

  const textFromNode = (root) => {
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === 3) { parts.push(node.nodeValue); return; }
      if (node.nodeType !== 1) return;
      const tag = node.tagName;
      if (tag === 'BR') { parts.push('\n'); return; }
      if (tag === 'SCRIPT' || tag === 'STYLE') return;
      const block = /^(P|DIV|LI|UL|OL|H[1-6]|PRE|BLOCKQUOTE|TR|SECTION|ARTICLE|TABLE|HR)$/.test(tag);
      if (block) parts.push('\n');
      for (const child of node.childNodes) walk(child);
      if (block) parts.push('\n');
    };
    walk(root);
    return clean(parts.join(''));
  };

  const textOf = (el, preferContent) => {
    if (!el) return '';
    let targets = [el];
    if (preferContent) {
      const blocks = [...el.querySelectorAll(CONTENT_SEL)].filter((b) => isShown(b));
      const outer = blocks.filter((b) => !blocks.some((other) => other !== b && other.contains(b)));
      if (outer.length) targets = outer;
    }
    return clean(targets.map((node) => {
      const clone = node.cloneNode(true);
      clone.querySelectorAll(NOISE_SEL).forEach((n) => n.remove());
      return textFromNode(clone);
    }).filter(Boolean).join('\n\n').slice(0, 30000));
  };

  const dropNested = (list) => list.filter((el) => !list.some((other) => other !== el && other.contains(el)));
  const sortDoc = (items) => items.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));

  let items = [];
  const rows = [...document.querySelectorAll('[data-testid="transcript-row"]')].filter(isShown);
  if (rows.length) {
    for (const row of rows) {
      const users = dropNested([...row.querySelectorAll(USER_SEL)].filter(isShown));
      const assistants = dropNested([...row.querySelectorAll(ASSISTANT_SEL)].filter(isShown));
      const parts = sortDoc([
        ...users.map((el) => ({ role: 'user', el })),
        ...assistants.map((el) => ({ role: 'assistant', el })),
      ]);
      for (const part of parts) items.push(part);
    }
  }
  if (!items.length) {
    const users = dropNested([...document.querySelectorAll(USER_SEL)].filter(isShown));
    const assistants = dropNested([...document.querySelectorAll(ASSISTANT_SEL)].filter(isShown));
    items = sortDoc([
      ...users.map((el) => ({ role: 'user', el })),
      ...assistants.map((el) => ({ role: 'assistant', el })),
    ]);
  }

  const messages = [];
  let total = 0;
  for (const item of items) {
    const text = textOf(item.el, item.role === 'assistant');
    if (!text) continue;
    if (total + text.length > 350000) break;
    total += text.length;
    messages.push({ role: item.role, text });
  }
  let source = messages.length ? 'messages' : 'none';
  if (!messages.length) {
    const scope = document.querySelector('[data-testid="transcript-list"], main') || document.body;
    const pageText = clean((scope.innerText || '').slice(0, 120000)).slice(0, 60000);
    if (pageText) {
      messages.push({ role: 'page', text: pageText });
      source = 'page';
    }
  }

  const composer = document.querySelector('div.ProseMirror[contenteditable="true"], [data-testid="chat-input"][contenteditable="true"], textarea#chat-input, #prompt-textarea[contenteditable="true"], div[contenteditable="true"][role="textbox"], div[contenteditable="true"], textarea');
  let composerText = '';
  if (composer) composerText = clean(composer.tagName === 'TEXTAREA' ? composer.value : composer.innerText).slice(0, 20000);
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');

  return {
    url: location.href,
    title: document.title,
    messages,
    composerText,
    lastPrompt: (composerText || (lastUser ? lastUser.text : '')).slice(0, 20000),
    source,
  };
}

function handoffDir() {
  if (SMOKE && SMOKE_DIR) return path.join(SMOKE_DIR, 'handoffs');
  try {
    return path.join(app.getPath('documents'), 'Model Multi', 'handoffs');
  } catch {
    return path.join(app.getPath('userData'), 'handoffs');
  }
}

function stampForFile(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function handoffFilePath(account, date) {
  const safe = account.name.replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'account';
  return path.join(handoffDir(), `${safe}-handoff-${stampForFile(date)}.md`);
}

function renderHandoffFile({ account, date, phrase, transcript, brief, lastPrompt, usedAI, model, facts }) {
  const factLines = factsToText(facts);
  return [
    `# Model Multi handoff — ${account.name}`,
    '',
    `- Created: ${date.toISOString()}`,
    `- Account: ${account.name}`,
    `- Trigger: ${phrase || 'manual handoff'}`,
    `- Brief: ${usedAI && model ? `AI summariser (${model})` : 'local extractive summariser'}`,
    '',
    '## Last prompt',
    '',
    lastPrompt || '_(no prompt was captured)_',
    '',
    '## Continuation brief',
    '',
    brief || '_(brief will be added after summarising)_',
    '',
    ...(factLines ? ['## Known user facts', '', factLines, ''] : []),
    '## Full conversation',
    '',
    transcript || '_(no conversation text was captured)_',
    '',
  ].join('\n');
}

function composeHandoffPrompt({ fromName, brief, lastPrompt, file, facts }) {
  const parts = [`[Model Multi handoff — continuing from "${fromName}" after its usage limit was reached]`];
  if (brief && brief.trim()) parts.push(`Handoff brief (condensed context):\n${brief.trim().slice(0, 6000)}`);
  const factLines = factsToText(facts);
  if (factLines) parts.push(`Known user facts (auto-extracted from earlier messages):\n${factLines}`);
  if (lastPrompt && lastPrompt.trim()) parts.push(`Last prompt to continue with:\n${lastPrompt.trim().slice(0, 12000)}`);
  else parts.push('Continue the work described in the handoff brief above.');
  if (file) parts.push(`(Full transcript saved locally at: ${file})`);
  return parts.join('\n\n');
}

function handoffSnapshot() {
  refreshExpiredLimits();
  return {
    enabled: state.handoff.enabled,
    autoSwitch: state.handoff.autoSwitch,
    autoSend: state.handoff.autoSend,
    last: state.handoff.last,
    history: state.handoff.history,
    dir: handoffDir(),
    limited: [...limitedAccounts.entries()].map(([id, info]) => {
      const account = state.accounts.find((a) => a.id === id);
      return { id, name: account?.name || 'Account', phrase: info.phrase || '', at: info.at || '', resetAt: info.resetAt || '' };
    }),
  };
}

function setHandoffSettings(config) {
  if (config && typeof config === 'object') {
    for (const key of ['enabled', 'autoSwitch', 'autoSend']) {
      if (typeof config[key] === 'boolean') state.handoff[key] = config[key];
    }
    if (config.clearLimits === true) clearAllLimitFlags();
    saveState();
  }
  return handoffSnapshot();
}

// Manually releases every quota lock (for a false positive or an upgraded plan).
function clearAllLimitFlags() {
  const ids = [...new Set([...limitedAccounts.keys(), ...handledLimitAccounts])];
  limitedAccounts.clear();
  handledLimitAccounts.clear();
  if (router) router.reset();
  broadcastRouting();
  for (const id of ids) {
    const account = state.accounts.find((a) => a.id === id);
    if (account) {
      emitHandoffEvent({ type: 'cleared', accountId: id, accountName: account.name, message: `Limit flag cleared for “${account.name}”.` });
      const wc = views.get(id)?.webContents;
      try {
        if (wc && !wc.isDestroyed() && !wc.isLoading() && isWatchableServiceUrl(wc.getURL(), account.service)) wc.reload();
      } catch { /* ignore */ }
    }
  }
  return ids.length;
}

function clearHandoffHistory() {
  state.handoff.history = [];
  saveState();
  return handoffSnapshot();
}

function emitHandoffEvent(payload) {
  if (shellAlive()) win.webContents.send('handoff:update', payload);
}

function isWatchableServiceUrl(url, serviceId) {
  if (!isServiceUrl(url, serviceId)) return false;
  try {
    const { pathname } = new URL(url);
    return !/^\/(settings|share|login|signup|logout|onboarding|admin|api|sign[_-]?in|sign[_-]?up)(\/|$)/i.test(pathname);
  } catch {
    return false;
  }
}

async function probeUsage(view) {
  if (!view || view.webContents.isDestroyed()) return { unknown: true };
  try {
    const result = await evalInPage(view.webContents, `(${pageProbeUsage.toString()})(${JSON.stringify(HANDOFF_LIMIT_SOURCES)})`, USAGE_PROBE_TIMEOUT_MS);
    if (!result || typeof result !== 'object') return { unknown: true };
    if (result.limited) {
      const phrase = String(result.phrase || 'usage limit').slice(0, 200);
      const context = `${result.phrase || ''} ${result.context || ''}`.trim();
      return { limited: true, phrase, resetAt: parseLimitReset(context) };
    }
    return { limited: false };
  } catch {
    return { unknown: true };
  }
}

function markAccountLimited(account, phrase, resetAt = '') {
  const previous = limitedAccounts.get(account.id);
  const nextReset = resetAt || previous?.resetAt || '';
  const changed = !previous || (phrase && previous.phrase !== phrase) || (resetAt && resetAt !== previous?.resetAt);
  limitedAccounts.set(account.id, { at: previous?.at || new Date().toISOString(), phrase: phrase || previous?.phrase || '', resetAt: nextReset });
  // The router keeps the lock too, so selected strategies skip this account
  // even before the next page probe.
  if (router) router.noteLimit(account.id, { phrase: phrase || previous?.phrase || '', resetAt: nextReset });
  broadcastRouting();
  return changed;
}

function clearAccountLimited(account) {
  const wasLimited = limitedAccounts.delete(account.id);
  const wasHandled = handledLimitAccounts.delete(account.id);
  if (router) router.clearLimit(account.id);
  if (wasLimited || wasHandled) {
    emitHandoffEvent({
      type: 'cleared',
      accountId: account.id,
      accountName: account.name,
      message: `${account.name} is no longer showing a usage limit.`,
    });
  }
  if (wasLimited || wasHandled) broadcastRouting();
}

async function handleUsageProbe(account, result) {
  if (!result || result.unknown) return;
  if (!result.limited) {
    clearAccountLimited(account);
    return;
  }

  const isNew = markAccountLimited(account, result.phrase, result.resetAt);
  if (isNew) {
    // One local history entry per limit episode (no tokens spent, but a
    // request-shaped event so per-account counters show it).
    recordWebUsage(account, { source: 'limit', request: false, success: false });
    emitHandoffEvent({
      type: 'limited',
      accountId: account.id,
      accountName: account.name,
      phrase: result.phrase,
      resetAt: limitedAccounts.get(account.id)?.resetAt || '',
      message: `Usage limit detected on “${account.name}”.`,
    });
  }
  if (!state.handoff.enabled || handledLimitAccounts.has(account.id)) return;

  handledLimitAccounts.add(account.id);
  runHandoff(account.id, { automatic: true, phrase: result.phrase || 'usage limit' })
    .catch((error) => console.error('Automatic handoff failed:', error));
}

async function pollUsageLimits() {
  refreshExpiredLimits();
  const jobs = [];
  for (const [id, view] of [...views.entries()]) {
    const account = state.accounts.find((a) => a.id === id);
    if (!account || usageProbesInFlight.has(id)) continue;
    const wc = view.webContents;
    if (wc.isDestroyed() || wc.isLoading()) continue;
    if (!isWatchableServiceUrl(wc.getURL(), account.service)) continue;
    usageProbesInFlight.add(id);
    jobs.push(
      probeUsage(view)
        .then((result) => handleUsageProbe(account, result))
        .catch(() => { /* transient */ })
        .finally(() => usageProbesInFlight.delete(id)),
    );
  }
  await Promise.allSettled(jobs);
}

function startUsageWatch() {
  if (usageWatchTimer) return;
  usageWatchTimer = setInterval(() => {
    pollUsageLimits().catch((error) => console.error('Usage watch failed:', error));
  }, USAGE_POLL_MS);
}

function stopUsageWatch() {
  if (usageWatchTimer) {
    clearInterval(usageWatchTimer);
    usageWatchTimer = null;
  }
}

async function extractConversation(view) {
  let raw;
  try {
    raw = await evalInPage(view.webContents, `(${pageExtractConversation.toString()})()`, 12000);
  } catch (error) {
    return { error: `Could not read the conversation: ${error.message}` };
  }

  const messages = (Array.isArray(raw?.messages) ? raw.messages : [])
    .filter((m) => m && ['user', 'assistant', 'page'].includes(m.role) && typeof m.text === 'string' && m.text.trim())
    .map((m) => ({ role: m.role, text: m.text.trim().slice(0, 30000) }));

  // Drop short assistant notices that are just the usage-limit message itself.
  const kept = messages.filter((m) => !(m.role === 'assistant' && m.text.length < 600 && HANDOFF_LIMIT_REGEXES.some((re) => re.test(m.text))));
  const lastUser = [...kept].reverse().find((m) => m.role === 'user');
  let lastPrompt = String(raw?.lastPrompt || '').trim();
  if (!lastPrompt && lastUser) lastPrompt = lastUser.text;

  return {
    url: raw?.url || view.webContents.getURL(),
    title: raw?.title || '',
    source: raw?.source || 'none',
    messages: kept,
    lastPrompt: lastPrompt.slice(0, 20000),
  };
}

function formatTranscript(messages) {
  return messages.map((m, index) => {
    const label = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : 'Page';
    return `### ${index + 1}. ${label}\n\n${m.text}`;
  }).join('\n\n');
}

async function waitForComposer(view, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!view || view.webContents.isDestroyed()) return false;
    try {
      if (!view.webContents.isLoading()) {
        const ready = await evalInPage(view.webContents, `Boolean(${composerLookupJs()})`, 2500);
        if (ready) return true;
      }
    } catch { /* page still booting */ }
    await sleep(450);
  }
  return false;
}

// Chooses the handoff target using the active ruleset's routing strategy
// (fill-first, round-robin, health-aware, quota-aware, random). Accounts that
// are already limited, cooling down, disabled, outside the ruleset's groups
// or excluded by the caller are skipped. If the chosen account is already open
// on its chat site, its page is probed first so a stale lock is caught.
async function pickNextAvailableAccount(fromId, tried) {
  refreshExpiredLimits();
  const accounts = state.accounts;
  if (!accounts.length) return null;
  if (!router) {
    const start = accounts.findIndex((a) => a.id === fromId);
    if (start === -1) return null;
    return accounts[(start + 1) % accounts.length] || null;
  }

  const excluded = new Set([fromId, ...tried]);
  for (let attempt = 0; attempt < accounts.length; attempt += 1) {
    const pick = router.select(accounts, rulesets.getActive(), routingContext({ exclude: [...excluded] }));
    const candidate = pick.account;
    if (!candidate) return null;

    // If the candidate is already open on its chat site, make sure it still has usage.
    const view = views.get(candidate.id);
    if (view && !view.webContents.isDestroyed() && !view.webContents.isLoading() && isWatchableServiceUrl(view.webContents.getURL(), candidate.service)) {
      const probe = await probeUsage(view);
      if (probe.limited) {
        markAccountLimited(candidate, probe.phrase, probe.resetAt);
        handledLimitAccounts.add(candidate.id);
        tried.add(candidate.id);
        excluded.add(candidate.id);
        continue;
      }
    }
    return candidate;
  }
  return null;
}

async function composerIsEmpty(view) {
  try {
    return await evalInPage(view.webContents, `(() => {
      const el = ${composerLookupJs()};
      if (!el) return false;
      return el.tagName === 'TEXTAREA' ? !el.value.trim() : !(el.innerText || '').trim();
    })()`, 3000);
  } catch {
    return false;
  }
}

async function waitForComposerEmpty(view, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(350);
    if (await composerIsEmpty(view)) return true;
  }
  return false;
}

async function submitComposer(view) {
  const wc = view.webContents;

  // 1. Prefer a labelled send button (also works while the native view is
  // detached for a shell dialog).
  let clicked = false;
  for (let attempt = 0; attempt < 6 && !clicked; attempt += 1) {
    await sleep(attempt === 0 ? 250 : 350);
    try {
      clicked = Boolean(await evalInPage(wc, `(() => {
        const selector = 'button[aria-label="Send Message"], button[aria-label="Send message"], button[aria-label="Send"], button[data-testid="send-button"], form button[type="submit"]';
        const buttons = [...document.querySelectorAll(selector)];
        const enabled = buttons.find((b) => {
          if (b.disabled || b.getAttribute('aria-disabled') === 'true' || b.hasAttribute('data-disabled')) return false;
          const rect = b.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
        if (!enabled) return false;
        enabled.click();
        return true;
      })()`, 4000));
    } catch { clicked = false; }
  }
  if (clicked) {
    const empty = await waitForComposerEmpty(view, 8000);
    return { sent: empty, clicked: true, via: 'button' };
  }

  // 2. Fallback: synthesise Enter on the focused composer (DeepSeek and most
  // other chat composers send on Enter; their send buttons are unlabelled).
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let dispatched = false;
    try {
      dispatched = Boolean(await evalInPage(wc, `(() => {
        const el = ${composerLookupJs()};
        if (!el) return false;
        el.focus();
        for (const type of ['keydown', 'keypress', 'keyup']) {
          el.dispatchEvent(new KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
        return true;
      })()`, 4000));
    } catch { dispatched = false; }
    if (dispatched && await waitForComposerEmpty(view, 4000)) return { sent: true, via: 'enter' };
    await sleep(300);
  }

  // 3. Last resort: a real Enter key event through Electron.
  try {
    wc.focus();
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
  } catch { /* ignore */ }
  if (await waitForComposerEmpty(view, 5000)) return { sent: true, via: 'native-enter' };

  return { sent: false, clicked: false };
}

async function runHandoff(accountId, options = {}) {
  const automatic = Boolean(options.automatic);
  const account = state.accounts.find((a) => a.id === (accountId || state.activeId));
  if (!account) return { ok: false, status: 'error', message: 'Account not found.' };
  if (handoffsInFlight.has(account.id)) {
    return { ok: false, status: 'busy', message: 'A handoff is already being prepared for this account.' };
  }
  const view = views.get(account.id);
  if (!view || view.webContents.isDestroyed()) {
    return { ok: false, status: 'error', message: 'Open this account first so its conversation can be read.' };
  }

  handoffsInFlight.add(account.id);
  const fail = (message) => {
    if (automatic) emitHandoffEvent({ type: 'error', accountId: account.id, accountName: account.name, message });
    return { ok: false, status: 'error', message };
  };

  try {
    // 1. Extract the conversation and the last prompt before anything changes.
    const extracted = await extractConversation(view);
    if (extracted.error) return fail(extracted.error);
    if (!extracted.messages.length && !extracted.lastPrompt) {
      return fail('No conversation text or prompt was found on the open page yet.');
    }

    const date = new Date();
    const phrase = String(options.phrase || 'manual handoff').slice(0, 200);
    const transcript = formatTranscript(extracted.messages);
    const file = handoffFilePath(account, date);
    const messageCount = extracted.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length;
    const fileDraft = { account, date, phrase, transcript, lastPrompt: extracted.lastPrompt };

    // 2. Write the raw transcript immediately so it is saved even if summarising fails.
    let fileSaved = false;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, renderHandoffFile({ ...fileDraft, brief: '', usedAI: false, model: '' }), 'utf8');
      fileSaved = true;
    } catch (error) {
      console.error('Could not write handoff file:', error);
    }

    // 3. Summarise (AI endpoint when configured, local extractive otherwise).
    let brief = '';
    let usedAI = false;
    let model = '';
    let aiError = '';
    const ai = await summarizeWithAi(`Conversation that hit a usage limit. Continue from the last user prompt.\nLast prompt:\n${extracted.lastPrompt || '(none)'}\n\nTranscript:\n${transcript}`, { excludeAccountId: account.id });
    if (ai?.brief) {
      brief = ai.brief;
      usedAI = true;
      model = ai.model || state.ai.model || '';
    } else if (ai?.error) {
      aiError = ai.error;
    }
    if (!brief) {
      const localSource = [extracted.lastPrompt ? `The last prompt from the user was: ${extracted.lastPrompt}` : '', transcript].filter(Boolean).join('\n\n');
      brief = localBrief(localSource, 1400);
      if (!brief && extracted.lastPrompt) brief = `Last requested task: ${extracted.lastPrompt.slice(0, 800)}`;
      if (!brief) brief = 'No readable conversation was found on the page. Continue from the last prompt if one is shown.';
    }

    if (fileSaved) {
      try {
        fs.writeFileSync(file, renderHandoffFile({ ...fileDraft, brief, usedAI, model }), 'utf8');
      } catch (error) {
        console.error('Could not update handoff file:', error);
      }
    }
    if (brief) state.memory.accounts[account.id] = brief.slice(0, 20000);
    if (aiError) console.error('Handoff summariser fallback:', aiError);

    // Mine the user's own messages for durable facts and carry the ones
    // relevant to this task into the continuation prompt and transcript file.
    let handoffFacts = [];
    try {
      const userText = (extracted.messages || [])
        .filter((message) => message.role === 'user' && message.text)
        .map((message) => message.text)
        .join('\n');
      if (userText) extractFactsForAccount(account.id, userText);
      handoffFacts = selectRelevantFacts(
        state.memory.facts[account.id] || [],
        `${extracted.lastPrompt || ''}\n${brief}`,
        { maxTokens: 320, maxItems: 10 },
      );
      if (handoffFacts.length && fileSaved) {
        try {
          fs.writeFileSync(file, renderHandoffFile({ ...fileDraft, brief, usedAI, model, facts: handoffFacts }), 'utf8');
        } catch (error) {
          console.error('Could not add facts to handoff file:', error);
        }
      }
    } catch (error) {
      console.error('Fact extraction during handoff failed:', error);
    }

    const prompt = composeHandoffPrompt({ fromName: account.name, brief, lastPrompt: extracted.lastPrompt, file: fileSaved ? file : '', facts: handoffFacts });
    const record = {
      at: date.toISOString(),
      fromAccountId: account.id,
      fromAccountName: account.name,
      toAccountId: '',
      toAccountName: '',
      file: fileSaved ? file : '',
      phrase,
      brief: brief.slice(0, 8000),
      lastPrompt: extracted.lastPrompt.slice(0, 20000),
      prompt,
      status: 'ready',
      message: '',
      usedAI,
      model,
      messageCount,
      sent: false,
    };

    // 4. Hand off to the next account that still has usage.
    let status = 'ready';
    let message = fileSaved
      ? `Handoff saved to ${file}.`
      : 'Summarised the conversation, but the transcript file could not be written.';

    if (state.handoff.autoSwitch && state.accounts.length > 1) {
      const tried = new Set();
      let delivered = false;
      let deliveryNote = '';
      while (true) {
        const target = await pickNextAvailableAccount(account.id, tried);
        if (!target) break;
        tried.add(target.id);

        activateAccount(target.id);
        const targetView = views.get(target.id);
        if (!targetView) {
          deliveryNote = `Could not open “${target.name}”.`;
          continue;
        }
        const ready = await waitForComposer(targetView, 20000);
        if (!ready) {
          deliveryNote = `The chat box on “${target.name}” did not appear.`;
          continue;
        }
        if (isWatchableServiceUrl(targetView.webContents.getURL(), target.service)) {
          const probe = await probeUsage(targetView);
          if (probe.limited) {
            markAccountLimited(target, probe.phrase, probe.resetAt);
            handledLimitAccounts.add(target.id);
            deliveryNote = `“${target.name}” is also at its usage limit.`;
            continue;
          }
        }

        const inserted = await insertTextIntoView(targetView, prompt);
        if (!inserted.ok) {
          deliveryNote = `Could not insert into “${target.name}”: ${inserted.message}`;
          continue;
        }

        let sent = false;
        if (state.handoff.autoSend) {
          const submitted = await submitComposer(targetView);
          sent = Boolean(submitted?.sent);
          if (!sent) deliveryNote = `The continuation is in “${target.name}”’s chat box — press Enter there to send it.`;
        }

        record.toAccountId = target.id;
        record.toAccountName = target.name;
        record.sent = sent;
        record.status = sent ? 'sent' : 'prefilled';
        delivered = true;
        status = record.status;
        message = sent
          ? `Switched from “${account.name}” to “${target.name}” and sent the continuation.`
          : `Switched from “${account.name}” to “${target.name}”. The handoff is in the chat box — press Enter to send.`;
        if (deliveryNote) message += ` (${deliveryNote})`;
        break;
      }
      if (!delivered) {
        status = 'ready';
        message = `${fileSaved ? `Handoff saved to ${file}.` : message} No available account to continue on.${deliveryNote ? ` (${deliveryNote})` : ''}`;
      }
    } else if (!state.handoff.autoSwitch && state.accounts.length > 1) {
      message = `${fileSaved ? `Handoff saved to ${file}.` : message} Auto-switch is off — copy the continuation from the Auto handoff tab.`;
    } else if (state.accounts.length <= 1) {
      message = `${fileSaved ? `Handoff saved to ${file}.` : message} Add a second account to continue automatically.`;
    }

    record.message = message.slice(0, 500);
    state.handoff.last = record;
    state.handoff.history.unshift({
      at: record.at,
      fromAccountId: record.fromAccountId,
      fromAccountName: record.fromAccountName,
      toAccountId: record.toAccountId,
      toAccountName: record.toAccountName,
      file: record.file,
      phrase: record.phrase,
      status: record.status,
      message: record.message,
      usedAI: record.usedAI,
      model: record.model,
      messageCount: record.messageCount,
      sent: record.sent,
      aiError: aiError || '',
    });
    if (state.handoff.history.length > 20) state.handoff.history.length = 20;
    saveState();

    if (automatic) {
      emitHandoffEvent({
        type: 'done',
        accountId: account.id,
        accountName: account.name,
        ...record,
        aiError: aiError || '',
        automatic: true,
      });
    }
    return { ok: true, status, message, handoff: record };
  } catch (error) {
    return fail(`Handoff failed: ${error.message}`);
  } finally {
    handoffsInFlight.delete(account.id);
  }
}

function openHandoffFile(file) {
  const target = typeof file === 'string' && file ? file : state.handoff.last?.file;
  if (!target || !fs.existsSync(target)) return false;
  shell.showItemInFolder(target);
  return true;
}

async function openHandoffFolder() {
  const dir = handoffDir();
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* ignore */ }
  try { await shell.openPath(dir); } catch { /* ignore */ }
  return dir;
}

/* ------------------------------------------------------------------------ */
/* Menu                                                                     */
/* ------------------------------------------------------------------------ */

function buildMenu() {
  const isDarwin = process.platform === 'darwin';
  const accountItems = state.accounts.map((account, index) => ({
    label: account.name,
    type: 'radio',
    checked: account.id === state.activeId,
    accelerator: index < 9 ? `CmdOrCtrl+${index + 1}` : undefined,
    click: () => openAccountForUser(account.id),
  }));
  if (!accountItems.length) accountItems.push({ label: 'No accounts yet', enabled: false });

  // Cmd+Tab is the macOS app switcher, so macOS uses Ctrl+Tab for account cycling.
  const nextAccel = isDarwin ? 'Control+Tab' : 'CmdOrCtrl+Tab';
  const prevAccel = isDarwin ? 'Control+Shift+Tab' : 'CmdOrCtrl+Shift+Tab';

  const template = [
    {
      label: 'File',
      submenu: [
        { label: 'Add Account…', accelerator: 'CmdOrCtrl+T', click: () => addAccount() },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => openToolsWindow('settings') },
        { type: 'separator' },
        { label: 'Export Login Tokens…', click: () => exportActiveLoginFromMenu() },
        { label: 'Import Login Tokens…', click: () => importActiveLoginFromMenu() },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Reload Account', accelerator: 'CmdOrCtrl+R', click: () => reloadAccount() },
        { label: 'Developer Tools', accelerator: 'F12', click: toggleDevTools },
        { type: 'separator' },
        { label: 'Toggle Sidebar', accelerator: 'CmdOrCtrl+B', click: toggleSidebar },
        {
          label: 'Theme',
          submenu: THEMES.map((theme) => ({
            label: THEME_LABELS[theme],
            type: 'radio',
            checked: state.theme === theme,
            click: () => setTheme(theme),
          })),
        },
        { type: 'separator' },
        ...[['Actual Size', 'CmdOrCtrl+0', 0], ['Zoom In', 'CmdOrCtrl+=', 0.5], ['Zoom Out', 'CmdOrCtrl+-', -0.5]].map(([label, accelerator, step]) => ({
          label,
          accelerator,
          click: () => {
            const wc = views.get(state.activeId)?.webContents;
            if (wc) wc.setZoomLevel(step ? wc.getZoomLevel() + step : 0);
          },
        })),
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Tools',
      submenu: [
        {
          label: 'Memory Brief & AI…',
          accelerator: 'CmdOrCtrl+Shift+M',
          click: () => openToolsWindow('memory'),
        },
        {
          label: 'Auto Handoff…',
          accelerator: 'CmdOrCtrl+Shift+H',
          click: () => openToolsWindow('handoff'),
        },
        { label: 'Login Tokens…', click: () => openToolsWindow('login') },
      ],
    },
    {
      label: 'Accounts',
      submenu: [
        ...accountItems,
        { type: 'separator' },
        { label: 'Next Account', accelerator: nextAccel, click: () => cycleAccount(1) },
        { label: 'Previous Account', accelerator: prevAccel, click: () => cycleAccount(-1) },
      ],
    },
  ];

  // Installed on every platform: it provides the keyboard shortcuts and the
  // submenus the custom top bar pops up. The bar itself is hidden.
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  if (!isDarwin && win && !win.isDestroyed()) win.setMenuBarVisibility(false);
}

/* ------------------------------------------------------------------------ */
/* IPC                                                                      */
/* ------------------------------------------------------------------------ */

function registerIpc() {
  // Settings handlers accept calls from the app shell only.
  const handle = (channel, fn) => ipcMain.handle(channel, async (event, ...args) => {
    if (event.sender !== win?.webContents) return { error: 'Not allowed' };
    try { return await fn(...args); } catch (error) { return { ok: false, error: error.message }; }
  });
  const settings = () => ({
    ...providerStore.list(),
    prefs: { ...DEFAULT_PREFS, ...state.prefs },
    ai: { providerRef: state.ai.providerRef || '', model: state.ai.model },
  });
  handle('settings:get', settings);
  handle('groups:get', () => accountGroups.all());
  handle('groups:assign', (ids, name) => {
    const known = new Set(state.accounts.map((a) => a.id));
    return accountGroups.assign((Array.isArray(ids) ? ids : []).filter((id) => known.has(id)), name);
  });
  handle('chat:providers', () => chatProviders());
  handle('chat:create', (options) => chatHistory.createSession(options && typeof options === 'object' ? options : {}));
  handle('chat:send', (input) => sendChat(input));
  handle('chat:sessions', () => chatHistory.all());
  handle('chat:search', (query) => chatHistory.search(query));
  handle('webchat:targets', () => webChatTargets());
  handle('webchat:send', (input) => sendWebChat(input && typeof input === 'object' ? input : {}));
  handle('webchat:stop', (sessionId) => stopWebChat(typeof sessionId === 'string' ? sessionId : ''));
  handle('usage:record', (event) => usageTracker.record(event));
  handle('usage:summary', (options) => usageTracker.summary(options || {}));
  handle('usage:sparkline', (options) => usageTracker.sparkline(options || {}));
  handle('usage:by-account', (options) => usageTracker.byAccount(options || {}));
  handle('usage:recent', (options) => usageTracker.recent(options || {}));
  handle('usage:overview', () => usageOverview());
  handle('routing:get', () => routingSnapshot());
  handle('routing:select', (options) => {
    const pick = routeBestAccount(options && typeof options === 'object' ? options : {});
    broadcastRouting();
    return pick;
  });
  handle('routing:set-disabled', (id, disabled) => {
    if (!router) return routingSnapshot();
    if (!state.accounts.some((a) => a.id === id)) throw new Error('Account not found');
    router.setDisabled(id, Boolean(disabled));
    broadcastRouting();
    return routingSnapshot();
  });
  handle('routing:reset', (id) => {
    if (router) router.reset(typeof id === 'string' && id ? id : undefined);
    if (typeof id === 'string' && id && limitedAccounts.has(id)) {
      const account = state.accounts.find((a) => a.id === id);
      if (account) clearAccountLimited(account);
    }
    broadcastRouting();
    return routingSnapshot();
  });
  const rulesetList = () => ({
    activeId: rulesets.getActive()?.id || null,
    rulesets: rulesets.loadAll().map(({ file, id, ruleset, valid, errors }) => ({ file: path.basename(file), id, ruleset, valid, errors })),
  });
  handle('rulesets:list', rulesetList);
  handle('rulesets:getActive', () => rulesets.getActive());
  handle('rulesets:setActive', (id) => ({ ok: true, ruleset: rulesets.setActive(id), routing: routingSnapshot() }));
  handle('rulesets:save', (id, ruleset) => {
    const result = rulesets.save(id, ruleset);
    broadcastRouting();
    return result;
  });
  handle('providers:save', (id, input) => ({ ok: true, id: providerStore.save(id, input) }));
  handle('providers:remove', (id) => {
    providerStore.remove(id);
    if (state.ai.providerRef === id && id.startsWith('custom-')) { state.ai.providerRef = ''; state.ai.model = ''; saveState(); }
    return { ok: true };
  });
  handle('providers:models', async (id) => ({ ok: true, models: await providerStore.fetchModels(id) }));
  handle('providers:test', (id, model) => providerStore.test(id, model));
  handle('providers:use', (id, model) => {
    if (!model) throw new Error('Pick or type a model first');
    const req = providerStore.request(id);
    Object.assign(state.ai, { engine: 'api', providerRef: id, baseUrl: req.base, model, presetId: 'custom', format: req.format });
    saveState();
    broadcastState();
    return { ok: true };
  });
  handle('prefs:save', (patch) => {
    state.prefs = { ...DEFAULT_PREFS, ...state.prefs };
    for (const key of Object.keys(DEFAULT_PREFS)) {
      if (typeof DEFAULT_PREFS[key] === 'boolean' && typeof patch?.[key] === 'boolean') state.prefs[key] = patch[key];
    }
    if (patch?.defaultSurface === 'chat' || patch?.defaultSurface === 'web') state.prefs.defaultSurface = patch.defaultSurface;
    if (typeof patch?.openAtLogin === 'boolean' && process.platform !== 'linux') {
      app.setLoginItemSettings({ openAtLogin: patch.openAtLogin, args: app.isPackaged ? [] : [app.getAppPath()] });
    }
    saveState();
    broadcastState();
    return { ok: true };
  });
  handle('ui:popup-menu', (label, x, y) => {
    const item = Menu.getApplicationMenu()?.items.find((entry) => entry.label === label);
    // Edit commands must act on the chat page, not the top bar button.
    if (label === 'Edit' && !modalOpen) views.get(state.activeId)?.webContents.focus();
    item?.submenu.popup({ window: win, x: Math.round(x), y: Math.round(y) });
  });

  ipcMain.handle('app:get-state', () => publicState());
  ipcMain.handle('accounts:add', (_event, name, service) => addAccount(name, service));
  ipcMain.handle('accounts:rename', (_event, id, name) => renameAccount(id, name));
  ipcMain.handle('accounts:remove', (_event, id) => removeAccount(id));
  // No options keeps the classic behaviour (show the provider page); the
  // renderer passes { background: true } when it opens the custom chat layer.
  ipcMain.handle('accounts:activate', (_event, id, options) => activateAccount(id, options && typeof options === 'object' ? options : { surface: 'web' }));
  ipcMain.handle('accounts:reload', (_event, id) => reloadAccount(id));
  ipcMain.handle('ui:modal-open', (_event, open) => setModalOpen(open));
  ipcMain.handle('ui:shell-view', (_event, open) => setShellView(open));
  ipcMain.handle('ui:toggle-sidebar', () => toggleSidebar());
  ipcMain.handle('ui:open-external', (_event, url) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  ipcMain.handle('ui:set-theme', (_event, theme) => setTheme(theme));
  ipcMain.handle('ui:edit-command', (_event, command) => {
    const view = views.get(state.activeId);
    if (view && !modalOpen) view.webContents.send('ui:edit-command', command);
  });
  ipcMain.handle('ui:zoom', (_event, percent) => {
    const view = views.get(state.activeId);
    if (view) view.webContents.setZoomFactor(percent / 100);
  });
  ipcMain.handle('ui:toggle-fullscreen', (_event) => {
    const view = views.get(state.activeId);
    if (view) view.webContents.toggleFullScreen();
  });
  ipcMain.handle('app:quit', () => win?.close());
  ipcMain.handle('ai:set-brief-route', (_event, route) => {
    const id = state.activeId;
    if (!id) return { ok: false, message: 'No active account' };
    if (route.engine === 'local') {
      state.briefs[id] = { engine: 'local' };
    } else if (route.engine === 'web') {
      state.briefs[id] = { engine: 'web', profileId: route.profileId };
    } else if (route.engine === 'api') {
      state.briefs[id] = { engine: 'api', model: route.model };
    }
    saveState();
    broadcastState();
    return { ok: true };
  });
  ipcMain.handle('ai:save-connection', async (_event, connection) => {
    if (state.ai.connections.length >= MAX_SAVED_CONNECTIONS) return { ok: false, error: 'Max connections reached' };
    const clean = sanitizeConnection(connection);
    if (!clean) return { ok: false, error: 'Invalid connection' };
    const exists = state.ai.connections.some((c) => c.id === clean.id);
    if (exists) return { ok: false, error: 'Connection already exists' };
    state.ai.connections.push(clean);
    clean.apiKey = typeof connection.apiKey === 'string' ? connection.apiKey.slice(0, 500).trim() : '';
    const connSealed = await encryptAiKey(clean.apiKey);
    if (connSealed) connectionKeyEnc.set(clean.id, connSealed);
    saveState();
    broadcastState();
    return { ok: true };
  });
  ipcMain.handle('ai:delete-connection', (_event, id) => {
    const index = state.ai.connections.findIndex((c) => c.id === id);
    if (index === -1) return { ok: false, error: 'Connection not found' };
    state.ai.connections.splice(index, 1);
    connectionKeyEnc.delete(id);
    saveState();
    broadcastState();
    return { ok: true };
  });
  ipcMain.handle('memory:get', () => memorySnapshot());
  ipcMain.handle('memory:save', (_event, scope, text) => saveMemory(scope, text));
  ipcMain.handle('memory:set-ai', (_event, config) => setAiConfig(config));
  ipcMain.handle('memory:test-ai', () => testAiSummary());
  ipcMain.handle('memory:scan', () => scanMemory());
  ipcMain.handle('memory:insert', (_event, text) => insertIntoChat(text));
  ipcMain.handle('memory:extract-facts', () => extractFactsFromPage());
  ipcMain.handle('memory:add-fact', (_event, accountId, content) => addManualFact(accountId, content));
  ipcMain.handle('memory:remove-fact', (_event, accountId, key) => removeFact(accountId, key));
  ipcMain.handle('memory:clear-facts', (_event, accountId) => clearFacts(accountId));
  ipcMain.handle('accounts:export-login', (_event, id) => exportAccountLogin(id));
  ipcMain.handle('accounts:import-login', (_event, id) => importAccountLogin(id));
  ipcMain.handle('accounts:import-browser-storage', (_event, id, text) => applyBrowserStorage(id, text));
  ipcMain.handle('accounts:copy-token', (_event, id) => copyAccountToken(id));
  ipcMain.handle('accounts:mass-export', (_event, ids, filePath) => massExportAccounts(ids, filePath));
  ipcMain.handle('accounts:mass-import', (_event, filePath) => massImportAccounts(filePath));
  ipcMain.handle('handoff:get', () => handoffSnapshot());
  ipcMain.handle('handoff:set', (_event, config) => setHandoffSettings(config));
  ipcMain.handle('handoff:run', (_event, id) => runHandoff(id || state.activeId, { automatic: false, phrase: 'manual handoff' }));
  ipcMain.handle('handoff:open-file', (_event, file) => openHandoffFile(file));
  ipcMain.handle('handoff:open-folder', () => openHandoffFolder());
  ipcMain.handle('handoff:clear-limits', () => { clearAllLimitFlags(); return handoffSnapshot(); });
  ipcMain.handle('handoff:clear-history', () => clearHandoffHistory());
  ipcMain.on('onOpenAdd', (_event) => addAccount());
}

/* ------------------------------------------------------------------------ */
/* Startup                                                                  */
/* ------------------------------------------------------------------------ */

function bringUpUi() {
  createWindow();
  const active = state.accounts.find((a) => a.id === state.activeId);
  if (active) ensureView(active);
  showActiveView();
}

async function captureShell(name) {
  const dir = process.env.CLAUDE_MULTI_CAPTURE;
  if (!dir || !win || win.isDestroyed()) return;
  const image = await win.webContents.capturePage();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.png`), image.toPNG());
}

function smokeLog(...args) {
  if (process.env.CLAUDE_MULTI_DEBUG) console.log('[smoke]', ...args);
}

function runSmokeTest() {
  const guard = setTimeout(() => {
    console.error('SMOKE TIMEOUT');
    if (SMOKE_DIR) {
      try { fs.rmSync(SMOKE_DIR, { recursive: true, force: true }); } catch { /* locked */ }
    }
    app.exit(1);
  }, 45000);

  const start = async () => {
    let ok = true;
    try {
      smokeLog('renderer ready');
      const preload = await win.webContents.executeJavaScript('Boolean(window.claudeMulti)');
      ok = ok && preload === true;
      smokeLog('preload', preload);

      addAccount('Smoke A', 'claude');
      addAccount('Smoke B', 'claude');
      ok = ok && state.accounts.length === 2 && views.size === 2 && state.activeId === state.accounts[1].id;
      ok = ok && state.accounts.every((a) => a.service === 'claude');

      activateAccount(state.accounts[0].id);
      ok = ok && state.activeId === state.accounts[0].id;

      // A shell dialog must detach the native view, then restore it.
      setModalOpen(true);
      ok = ok && attachedViews.size === 0;
      setModalOpen(false);
      ok = ok && attachedViews.has(state.activeId);

      renameAccount(state.accounts[0].id, 'Renamed');
      ok = ok && state.accounts[0].name === 'Renamed';

      smokeLog('accounts ok');
      // Themes: validated, persisted in state and pushed to the renderer.
      ok = ok && setTheme('midnight').theme === 'midnight' && state.theme === 'midnight';
      ok = ok && setTheme('sepia').theme === 'sepia' && state.theme === 'sepia';
      ok = ok && setTheme('neon-disco').theme === 'sepia';
      smokeLog('themes ok');

      // Memory briefs: one shared, one per profile.
      const briefAccountId = state.accounts[0].id;
      saveMemory('shared', 'Shared smoke context');
      saveMemory(briefAccountId, 'Account smoke context');
      ok = ok && state.memory.shared === 'Shared smoke context'
        && state.memory.accounts[briefAccountId] === 'Account smoke context';
      smokeLog('memory ok');

      // Agentic memory: regex fact extraction, upsert dedupe, budgeted
      // relevance retrieval, manual add/remove and snapshot exposure.
      const factSampleText = "I prefer TypeScript. I'll use Postgres for this project. I always commit before pushing. I don't like Python. My name is Alex. Remember that the deploy target is Fly. I prefer TypeScript!";
      const extractedFacts = extractFactsFromText(factSampleText);
      const factContents = extractedFacts.map((fact) => fact.content);
      ok = ok && extractedFacts.length === 6
        && factContents.includes('Prefers TypeScript')
        && factContents.includes('Will use Postgres for this project')
        && factContents.includes('Always commit before pushing')
        && factContents.includes('Dislikes Python')
        && factContents.includes('Name: Alex')
        && factContents.includes('Remembered: the deploy target is Fly')
        && new Set(extractedFacts.map((fact) => fact.key)).size === 6
        && extractedFacts.find((fact) => fact.content === 'Will use Postgres for this project').type === 'episodic'
        && extractedFacts.find((fact) => fact.content === 'Name: Alex').category === 'profile';
      const memoryFacts = extractFactsForAccount(briefAccountId, factSampleText);
      ok = ok && memoryFacts.extracted === 6 && memoryFacts.added === 6 && memoryFacts.total === 6;
      const againFacts = extractFactsForAccount(briefAccountId, factSampleText);
      ok = ok && againFacts.added === 0 && againFacts.updated === 0 && againFacts.total === 6;
      const rankedFacts = selectRelevantFacts(state.memory.facts[briefAccountId], 'Which database should I use for the Postgres migration?', { maxTokens: 100, maxItems: 5 });
      ok = ok && rankedFacts.length >= 1 && rankedFacts[0].content.includes('Postgres');
      ok = ok && selectRelevantFacts(state.memory.facts[briefAccountId], '', { maxTokens: 60, maxItems: 2 }).length <= 2;
      const factBlock = factsToText(rankedFacts);
      ok = ok && factBlock.startsWith('- (') && factBlock.includes('Postgres');
      ok = ok && (memorySnapshot().facts[briefAccountId] || []).length === 6;
      const manualFact = addManualFact(briefAccountId, 'Prefers concise answers');
      ok = ok && manualFact.ok && manualFact.added === 1 && manualFact.total === 7;
      const manualKey = manualFact.snapshot.facts[briefAccountId].find((fact) => fact.content === 'Prefers concise answers')?.key;
      const afterRemove = removeFact(briefAccountId, manualKey);
      ok = ok && !(afterRemove.facts[briefAccountId] || []).some((fact) => fact.content === 'Prefers concise answers');
      smokeLog('agentic memory facts ok', extractedFacts.length, rankedFacts[0]?.content);

      // Login token export / import round-trip using a fake claude.ai cookie.
      const smokeSession = session.fromPartition(partitionFor(state.accounts[0]));
      smokeLog('setting cookie');
      await smokeSession.cookies.set({
        url: 'https://claude.ai/',
        name: 'sessionKey',
        value: 'smoke-token-value',
        domain: '.claude.ai',
        path: '/',
        secure: true,
        httpOnly: true,
      });
      smokeLog('cookie set');
      const exportFile = path.join(SMOKE_DIR, 'smoke-login.json');
      const exported = await exportAccountLogin(briefAccountId, exportFile);
      smokeLog('exported', exported);
      ok = ok && exported.ok === true && exported.cookieCount >= 1 && fs.existsSync(exportFile);
      await smokeSession.cookies.remove('https://claude.ai/', 'sessionKey');
      smokeLog('removed');
      const clearedCookies = await smokeSession.cookies.get({ url: 'https://claude.ai/', name: 'sessionKey' });
      ok = ok && clearedCookies.length === 0;
      smokeLog('getting cleared');
      const imported = await importAccountLogin(briefAccountId, exportFile);
      smokeLog('imported', imported);
      const restoredCookies = await smokeSession.cookies.get({ url: 'https://claude.ai/', name: 'sessionKey' });
      ok = ok && imported.ok === true && imported.cookieCount >= 1
        && restoredCookies.length === 1 && restoredCookies[0].value === 'smoke-token-value';
      const badFile = path.join(SMOKE_DIR, 'smoke-bad-login.json');
      fs.writeFileSync(badFile, JSON.stringify({ format: 'not-a-login', cookies: [] }));
      const rejected = await importAccountLogin(briefAccountId, badFile);
      ok = ok && rejected.ok === false;
      smokeLog('login round-trip ok', exported, imported, rejected);

      // Browser cookie exports: Cookie-Editor JSON and Netscape cookies.txt can
      // be imported straight into a profile; wrong-site exports are rejected.
      ok = ok && normalizeSameSite('none') === 'no_restriction'
        && normalizeSameSite('Strict') === 'strict' && normalizeSameSite('') === 'unspecified';
      const cookieEditorFile = path.join(SMOKE_DIR, 'smoke-cookie-editor.json');
      fs.writeFileSync(cookieEditorFile, JSON.stringify([
        { domain: '.claude.ai', expirationDate: 1893456000, hostOnly: false, httpOnly: true, name: 'sessionKey', path: '/', sameSite: 'no_restriction', secure: true, session: false, storeId: '0', value: 'browser-export-token' },
        { domain: '.example.com', expirationDate: 1893456000, hostOnly: false, httpOnly: false, name: 'unrelated', path: '/', sameSite: 'lax', secure: false, session: false, storeId: '0', value: 'nope' },
      ]));
      const ceImport = await importAccountLogin(briefAccountId, cookieEditorFile);
      const ceCookies = await smokeSession.cookies.get({ url: 'https://claude.ai/', name: 'sessionKey' });
      ok = ok && ceImport.ok === true && ceImport.cookieCount === 1
        && ceCookies.length === 1 && ceCookies[0].value === 'browser-export-token' && ceCookies[0].httpOnly === true;
      const netscapeFile = path.join(SMOKE_DIR, 'smoke-cookies.txt');
      const futureExp = Math.floor(Date.now() / 1000) + 86400;
      fs.writeFileSync(netscapeFile, ['# Netscape HTTP Cookie File', `#HttpOnly_.claude.ai\tTRUE\t/\tTRUE\t${futureExp}\tsessionKey\tns-export-token`, ''].join('\n'));
      const nsImport = await importAccountLogin(briefAccountId, netscapeFile);
      const nsCookies = await smokeSession.cookies.get({ url: 'https://claude.ai/', name: 'sessionKey' });
      ok = ok && nsImport.ok === true && nsImport.cookieCount === 1
        && nsCookies.length === 1 && nsCookies[0].value === 'ns-export-token' && nsCookies[0].httpOnly === true;
      const wrongSiteFile = path.join(SMOKE_DIR, 'smoke-openai-cookies.json');
      fs.writeFileSync(wrongSiteFile, JSON.stringify([
        { domain: '.openai.com', name: 'session', value: 'x', path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
      ]));
      const wrongSite = await importAccountLogin(briefAccountId, wrongSiteFile);
      ok = ok && wrongSite.ok === false && /not Claude/.test(wrongSite.error);
      smokeLog('browser cookie import ok', ceImport.cookieCount, nsImport.cookieCount, wrongSite.error);

      // Multi-model: DeepSeek profile, per-site cookie round-trip, cross-site
      // import rejection, AI engine persistence and handoff helpers.
      const services = serviceList();
      ok = ok && services.length === 10 && services.some((s) => s.id === 'deepseek' && s.label === 'DeepSeek');
      const dsState = addAccount('DeepSeek smoke', 'deepseek');
      const dsAccount = dsState.accounts.find((a) => a.name === 'DeepSeek smoke');
      ok = ok && Boolean(dsAccount) && dsAccount.service === 'deepseek'
        && dsState.lastService === 'deepseek' && views.has(dsAccount.id);
      ok = ok && isServiceDomain('.deepseek.com', 'deepseek') && !isServiceDomain('.deepseek.com', 'claude')
        && isWatchableServiceUrl('https://chat.deepseek.com/a/chat/s/123', 'deepseek')
        && !isWatchableServiceUrl('https://claude.ai/settings', 'claude');
      const dsSession = session.fromPartition(partitionFor({ id: dsAccount.id }));
      await dsSession.cookies.set({
        url: 'https://chat.deepseek.com/',
        name: 'ds_session',
        value: 'ds-smoke-token',
        domain: '.deepseek.com',
        path: '/',
        secure: true,
        httpOnly: true,
      });
      const dsExportFile = path.join(SMOKE_DIR, 'smoke-deepseek-login.json');
      const dsExported = await exportAccountLogin(dsAccount.id, dsExportFile);
      const dsPayload = JSON.parse(fs.readFileSync(dsExportFile, 'utf8'));
      ok = ok && dsExported.ok === true && dsExported.service === 'deepseek'
        && dsExported.cookieCount >= 1 && dsPayload.service === 'deepseek';
      const crossImport = await importAccountLogin(briefAccountId, dsExportFile);
      ok = ok && crossImport.ok === false;
      await dsSession.cookies.remove('https://chat.deepseek.com/', 'ds_session');
      const dsImported = await importAccountLogin(dsAccount.id, dsExportFile);
      const dsRestored = await dsSession.cookies.get({ url: 'https://chat.deepseek.com/', name: 'ds_session' });
      ok = ok && dsImported.ok === true && dsRestored.length === 1 && dsRestored[0].value === 'ds-smoke-token'
        && dsImported.needsStorage === true && ceImport.needsStorage === false;
      smokeLog('deepseek service ok', dsExported, dsImported, crossImport);

      // Browser local storage import: DeepSeek's login token lives in
      // localStorage.userToken, which cookie exports never contain.
      const tokenInput = '{"value":"tok-123","__version":"0"}';
      const parsedToken = parseStorageInput(tokenInput);
      const parsedBare = parseStorageInput('opaque-token-value-123');
      const parsedMap = parseStorageInput('{"userToken":"{\\"value\\":\\"x\\"}","theme":"dark"}');
      const parsedString = parseStorageInput('"{\\"value\\":\\"y\\"}"');
      const parsedWrapped = parseStorageInput('{"localStorage":{"userToken":"{\\"value\\":\\"z\\"}"}}');
      const parsedBad = parseStorageInput('not a token!!');
      ok = ok && parsedToken.entries?.userToken === tokenInput
        && parsedBare.entries?.userToken === 'opaque-token-value-123'
        && parsedMap.entries?.theme === 'dark' && parsedMap.entries?.userToken === '{"value":"x"}'
        && parsedString.entries?.userToken === '{"value":"y"}'
        && parsedWrapped.entries?.userToken === '{"value":"z"}'
        && parseStorageInput('{"value":"v","__version":"0","extra":1}').entries?.userToken === '{"value":"v","__version":"0","extra":1}'
        && typeof parsedBad.error === 'string' && !parsedBad.entries
        && Boolean(parseStorageInput('   ').error) && Boolean(parseStorageInput('[1,2]').error)
        && Boolean(parseStorageInput('{}').error) && Boolean(parseStorageInput('{"":5}').error);
      const appliedStorage = await applyBrowserStorage(dsAccount.id, tokenInput);
      const appliedEmpty = await applyBrowserStorage(dsAccount.id, '   ');
      const appliedNoAccount = await applyBrowserStorage('missing-account', tokenInput);
      ok = ok && appliedStorage.ok === true && appliedStorage.keyCount === 1
        && appliedEmpty.ok === false && appliedNoAccount.ok === false;
      await dsSession.cookies.remove('https://chat.deepseek.com/', 'ds_session');
      const aiSaved = await setAiConfig({ engine: 'deepseek-web', profileId: dsAccount.id, baseUrl: '', model: '', apiKey: '' });
      ok = ok && aiSaved.engine === 'web' && aiSaved.profileId === dsAccount.id && state.ai.engine === 'web';
      const aiFallback = await setAiConfig({ engine: 'bogus-engine', profileId: dsAccount.id, baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'k' });
      ok = ok && aiFallback.engine === 'web';
      await setAiConfig({ engine: 'web', profileId: dsAccount.id, baseUrl: '', model: '', apiKey: '' });

      const hs = setHandoffSettings({ autoSend: false });
      ok = ok && hs.autoSend === false && handoffSnapshot().autoSend === false && Array.isArray(hs.limited);
      setHandoffSettings({ autoSend: false });
      const prompt = composeHandoffPrompt({ fromName: 'Smoke A', brief: '- goal one', lastPrompt: 'Finish the report', file: 'C:\\tmp\\handoff.md' });
      ok = ok && prompt.includes('Model Multi handoff') && prompt.includes('- goal one')
        && prompt.includes('Finish the report') && prompt.includes('handoff.md') && prompt.includes('Smoke A');
      const rendered = renderHandoffFile({
        account: state.accounts[0], date: new Date(), phrase: 'usage limit',
        transcript: '### 1. User\n\nHi', brief: '- goal one', lastPrompt: 'Finish it', usedAI: true, model: 'DeepSeek web',
      });
      ok = ok && rendered.includes('Model Multi handoff') && rendered.includes('- goal one') && rendered.includes('DeepSeek web');
      const factExample = [{ category: 'preference', content: 'Prefers TypeScript' }];
      const promptWithFacts = composeHandoffPrompt({ fromName: 'Smoke A', brief: '- b', lastPrompt: 'go', file: 'x.md', facts: factExample });
      ok = ok && promptWithFacts.includes('Known user facts') && promptWithFacts.includes('(preference) Prefers TypeScript');
      const renderedWithFacts = renderHandoffFile({
        account: state.accounts[0], date: new Date(), phrase: 'usage limit',
        transcript: 't', brief: '- b', lastPrompt: 'go', usedAI: false, model: '', facts: factExample,
      });
      ok = ok && renderedWithFacts.includes('## Known user facts') && renderedWithFacts.includes('Prefers TypeScript');
      extractFactsForAccount(dsAccount.id, 'I prefer dark mode for editors.');
      ok = ok && (state.memory.facts[dsAccount.id] || []).length === 1;
      const hFile = handoffFilePath(state.accounts[0], new Date());
      ok = ok && hFile.startsWith(path.join(SMOKE_DIR, 'handoffs')) && hFile.endsWith('.md');

      // OmniRoute-inspired quota-lock reset parsing, history, and encrypted keys.
      const resetNow = new Date(2026, 0, 10, 10, 0, 0);
      const plusMin = (ms) => new Date(resetNow.getTime() + ms).toISOString();
      ok = ok && parseLimitReset('Please try again in 2 hours 30 minutes.', resetNow) === plusMin(150 * 60000);
      const clockReset = new Date(parseLimitReset('Your limit resets at 5:00 PM', resetNow));
      ok = ok && clockReset.getHours() === 17 && clockReset.getMinutes() === 0 && clockReset.getDate() === 10;
      const zhReset = new Date(parseLimitReset('使用上限，3 小时后再试', resetNow));
      ok = ok && Math.abs(zhReset.getTime() - (resetNow.getTime() + 3 * 3600000)) < 1000;
      const tomorrowReset = new Date(parseLimitReset('Usage limit reached. Please try again tomorrow.', resetNow));
      ok = ok && tomorrowReset.getDate() === 11 && tomorrowReset.getHours() === 0 && tomorrowReset.getMinutes() === 5;
      ok = ok && parseLimitReset('usage limit reached', resetNow) === '';
      smokeLog('reset parsing ok');

      const lockAccount = state.accounts[0];
      const lockResetAt = new Date(Date.now() + 2 * 3600000).toISOString();
      markAccountLimited(lockAccount, 'try again in 2 hours', lockResetAt);
      const lockedSnap = handoffSnapshot();
      ok = ok && lockedSnap.limited.some((item) => item.id === lockAccount.id && item.resetAt === lockResetAt);
      ok = ok && refreshExpiredLimits(Date.now() + 3 * 3600000) === true;
      ok = ok && !handoffSnapshot().limited.some((item) => item.id === lockAccount.id);
      markAccountLimited(lockAccount, 'usage limit', '');
      ok = ok && handoffSnapshot().limited.length >= 1;

      // Routing engine is wired to the same limit locks: the locked account is
      // skipped, other accounts are selected per the active ruleset, routing
      // can be disabled per account and the snapshot reports health.
      const routeSnap = routingSnapshot();
      ok = ok && routeSnap.accounts.length === state.accounts.length
        && routeSnap.accounts.find((r) => r.id === lockAccount.id)?.health === 'rate-limited'
        && routeSnap.rateLimited >= 1
        && STRATEGY_TYPES.includes(routeSnap.strategy);
      const firstPick = routeBestAccount({ activate: false });
      const secondPick = routeBestAccount({ activate: false, exclude: [firstPick.account?.id] });
      ok = ok && firstPick.account && firstPick.account.id !== lockAccount.id
        && secondPick.account && secondPick.account.id !== lockAccount.id && secondPick.account.id !== firstPick.account.id;
      router.setDisabled(firstPick.account.id, true);
      ok = ok && routingSnapshot().accounts.find((r) => r.id === firstPick.account.id)?.health === 'disabled'
        && routeBestAccount({ activate: false, exclude: [firstPick.account.id] }).account?.id === secondPick.account.id;
      router.setDisabled(firstPick.account.id, false);
      ok = ok && rulesets.loadAll().every((entry) => entry.valid);
      smokeLog('routing engine ok', routeSnap.strategy, firstPick.account?.name, secondPick.account?.name);

      clearAllLimitFlags();
      ok = ok && handoffSnapshot().limited.length === 0;
      ok = ok && routingSnapshot().accounts.find((r) => r.id === lockAccount.id)?.health !== 'rate-limited';

      state.handoff.history.unshift({
        at: new Date().toISOString(), fromAccountId: lockAccount.id, fromAccountName: lockAccount.name,
        phrase: 'usage limit', status: 'ready', message: 'smoke', usedAI: false, aiError: '',
      });
      state.handoff.history.unshift({
        at: new Date().toISOString(), fromAccountId: lockAccount.id, fromAccountName: lockAccount.name,
        phrase: 'usage limit 2', status: 'ready', message: 'smoke 2', usedAI: false, aiError: '',
      });
      ok = ok && handoffSnapshot().history.length === 2;
      ok = ok && clearHandoffHistory().history.length === 0 && state.handoff.history.length === 0;
      smokeLog('history and limit locks ok');

      await setAiConfig({ engine: 'api', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'smoke-secret-key' });
      const savedRaw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      const keyEncrypted = await safeStorage.isAsyncEncryptionAvailable();
      ok = ok && (keyEncrypted
        ? (typeof savedRaw.ai.apiKeyEnc === 'string' && savedRaw.ai.apiKeyEnc.length > 0 && savedRaw.ai.apiKey === undefined)
        : savedRaw.ai.apiKey === 'smoke-secret-key');
      const readBack = await readAiKeyFromRaw(savedRaw.ai);
      ok = ok && readBack.key === 'smoke-secret-key' && (!keyEncrypted || readBack.enc === savedRaw.ai.apiKeyEnc);
      await setAiConfig({ engine: 'web', profileId: dsAccount.id, baseUrl: '', model: '', apiKey: '' });
      ok = ok && JSON.parse(fs.readFileSync(stateFile(), 'utf8')).ai.apiKeyEnc === undefined;
      smokeLog('api key at rest ok, encrypted:', keyEncrypted);

      // Summariser routing: oc_sk_ keys auto-route to OpenCode Go with the
      // session header; the API engine works against a local stub; provider
      // errors are surfaced cleanly; web chat can run in any profile.
      const ocRoute = apiRequestConfig('https://api.openai.com/v1', 'oc_sk_smoke_key');
      ok = ok && ocRoute.base === OPENCODE_GO_BASE
        && ocRoute.rawBase === 'https://api.openai.com/v1'
        && ocRoute.headers['x-opencode-session'] === OPENCODE_SESSION_ID
        && ocRoute.headers.Authorization === 'Bearer oc_sk_smoke_key';
      const plainRoute = apiRequestConfig('https://api.example.com/v1', 'sk-normal');
      ok = ok && plainRoute.base === 'https://api.example.com/v1'
        && plainRoute.headers['x-opencode-session'] === undefined
        && plainRoute.headers.Authorization === 'Bearer sk-normal';
      const opencodeSaved = await setAiConfig({ engine: 'api', baseUrl: 'https://api.openai.com/v1', model: 'deepseek-v4.1-flash', apiKey: 'oc_sk_smoke_key' });
      ok = ok && opencodeSaved.baseUrl === OPENCODE_GO_BASE && opencodeSaved.autoFixedBase === true
        && state.ai.baseUrl === OPENCODE_GO_BASE;
      const opencodeKept = await setAiConfig({ engine: 'api', baseUrl: OPENCODE_CONSOLE_BASE, model: 'deepseek-v4.1-flash-free', apiKey: 'oc_sk_smoke_key' });
      ok = ok && opencodeKept.baseUrl === OPENCODE_CONSOLE_BASE && !opencodeKept.autoFixedBase;
      await setAiConfig({ engine: 'web', profileId: dsAccount.id, baseUrl: '', model: '', apiKey: '' });

      const pickAuto = pickSummaryProfile(briefAccountId);
      ok = ok && pickAuto.profile && pickAuto.profile.id !== briefAccountId && pickAuto.profile.service === 'deepseek';
      const previousProfileId = state.ai.profileId;
      state.ai.profileId = state.accounts.find((a) => a.service === 'claude').id;
      const pickExplicit = pickSummaryProfile('');
      state.ai.profileId = previousProfileId;
      ok = ok && pickExplicit.profile && pickExplicit.profile.id === state.accounts.find((a) => a.service === 'claude').id;
      const claudeTarget = summaryTarget({ service: 'claude' });
      ok = ok && claudeTarget.newUrl === 'https://claude.ai/new'
        && claudeTarget.assistantSelector.includes('font-claude-response');
      const deepseekTarget = summaryTarget({ service: 'deepseek' });
      ok = ok && deepseekTarget.newUrl === 'https://chat.deepseek.com/' && deepseekTarget.assistantSelector === '.ds-markdown';
      const claudePickState = (() => {
        const saved = state.accounts;
        try {
          state.accounts = [{ id: 'only-claude', name: 'Only Claude', service: 'claude', color: '#000' }];
          state.activeId = 'only-claude';
          state.ai.profileId = '';
          return pickSummaryProfile('');
        } finally {
          state.accounts = saved;
        }
      })();
      ok = ok && claudePickState.profile && claudePickState.profile.id === 'only-claude';

      const http = require('node:http');
      const stubRequests = [];
      const stub = http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += chunk; });
        req.on('end', () => {
          let parsed = {};
          try { parsed = JSON.parse(body); } catch { /* ignore */ }
          stubRequests.push({ url: req.url, auth: req.headers.authorization || '', model: parsed.model });
          if (parsed.model === 'stub-fail') {
            res.writeHead(429, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: { message: 'Go usage limit reached (monthly, resets in 10d 9h)' } }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { content: '- Stub bullet one\n- Stub bullet two' } }] }));
        });
      });
      await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
      const stubPort = stub.address().port;
      await setAiConfig({ engine: 'api', baseUrl: `http://127.0.0.1:${stubPort}/v1`, model: 'stub-model', apiKey: 'sk-stub-key' });
      const apiOk = await apiBrief('Some page text to summarize.');
      ok = ok && apiOk.brief === '- Stub bullet one\n- Stub bullet two' && apiOk.model === 'stub-model'
        && stubRequests[0]?.url === '/v1/chat/completions' && stubRequests[0]?.auth === 'Bearer sk-stub-key';
      const summaryOk = await summarizeWithAi('Some page text to summarize.', { only: true });
      ok = ok && summaryOk.brief === '- Stub bullet one\n- Stub bullet two' && summaryOk.via === 'api';
      await setAiConfig({ engine: 'api', baseUrl: `http://127.0.0.1:${stubPort}/v1`, model: 'stub-fail', apiKey: '' });
      const apiFail = await apiBrief('Some page text.');
      ok = ok && apiFail.error === 'endpoint returned 429: Go usage limit reached (monthly, resets in 10d 9h)';
      await new Promise((resolve) => stub.close(resolve));
      await setAiConfig({ engine: 'local', baseUrl: '', model: '', apiKey: '' });
      const localTest = await testAiSummary();
      ok = ok && localTest.ok === true && localTest.engine === 'local' && localTest.brief.length > 10;
      const localSummary = await summarizeWithAi('text', { only: true });
      ok = ok && localSummary === null;
      await setAiConfig({ engine: 'web', profileId: dsAccount.id, baseUrl: '', model: '', apiKey: '' });
      smokeLog('summariser routing ok', ocRoute.base, apiOk.brief.length, apiFail.error);

      await removeAccount(dsAccount.id);
      ok = ok && !state.accounts.some((a) => a.service === 'deepseek') && !views.has(dsAccount.id)
        && state.ai.profileId === '' && state.accounts.length === 2
        && !state.memory.facts[dsAccount.id];
      smokeLog('handoff helpers ok', prompt.length, rendered.length);

      // Simulate a restart where the active account's view exists but the
      // fallback account has never been opened. Removing the active one must
      // create the fallback view instead of leaving a blank pane.
      const fallbackId = state.accounts[0].id;
      const activeId = state.accounts[1].id;
      const fallbackView = views.get(fallbackId);
      if (attachedViews.has(fallbackId)) {
        win.contentView.removeChildView(fallbackView);
        attachedViews.delete(fallbackId);
      }
      views.delete(fallbackId);
      fallbackView.webContents.close();
      setShellView(true);
      activateAccount(activeId);
      ok = ok && !shellViewOpen && attachedViews.has(activeId); // Home must not cover the account
      await removeAccount(activeId);
      ok = ok && state.activeId === fallbackId && views.has(fallbackId) && attachedViews.has(fallbackId);
      ok = ok && state.accounts.length === 1 && !views.has(activeId);

      const widthBefore = state.sidebarWidth;
      toggleSidebar();
      ok = ok && state.sidebarWidth !== widthBefore;

      await new Promise((resolve) => setTimeout(resolve, 200));
      const ui = await win.webContents.executeJavaScript(`({
        accounts: document.querySelectorAll('.account').length,
        collapsed: document.body.classList.contains('sidebar-collapsed'),
        activeName: document.querySelector('.account.active .account-name')?.textContent || null,
        theme: document.documentElement.dataset.theme || null,
        themeButton: Boolean(document.querySelector('#theme-toggle svg')),
        serviceMarks: document.querySelectorAll('.account .service-mark').length,
      })`);
      ok = ok && ui.accounts === 1 && ui.collapsed === true && ui.activeName === 'Renamed';
      ok = ok && ui.theme === 'sepia' && ui.themeButton && ui.serviceMarks === 1;

      // The account popover must anchor to the viewport so the scrolling
      // account list cannot clip it.
      toggleSidebar();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const menu = await win.webContents.executeJavaScript(`(() => {
        document.querySelector('.kebab')?.click();
        const el = document.querySelector('.account-menu');
        return el ? { position: el.style.position, top: el.style.top, left: el.style.left } : null;
      })()`);
      ok = ok && menu?.position === 'fixed' && menu.top.endsWith('px') && menu.left.endsWith('px');

      const capture = Boolean(process.env.CLAUDE_MULTI_CAPTURE);
      if (capture) {
        win.showInactive();
        await new Promise((resolve) => setTimeout(resolve, 300));
        await captureShell('shell-menu');
      }

      await win.webContents.executeJavaScript('document.body.click()');
      await new Promise((resolve) => setTimeout(resolve, 200));
      ok = ok && await win.webContents.executeJavaScript("document.querySelector('.account-menu') === null");

      // Open the dialog through the real preload/IPC path: the native view
      // must detach while the shell dialog is up, and return when it closes.
      await win.webContents.executeJavaScript("document.getElementById('add-account').click()");
      await new Promise((resolve) => setTimeout(resolve, 350));
      ok = ok && await win.webContents.executeJavaScript("Boolean(document.querySelector('.modal-overlay'))");
      ok = ok && attachedViews.size === 0;
      const addDialog = await win.webContents.executeJavaScript(`(() => {
        const sel = document.getElementById('dialog-select-trigger');
        sel?.click();
        const options = document.querySelectorAll('[role="option"]').length;
        sel?.click();
        return { hasSelect: Boolean(sel), options, value: sel?.value || '' };
      })()`);
      ok = ok && addDialog.hasSelect && addDialog.options === 10 && addDialog.value === 'deepseek';
      if (capture) await captureShell('shell-dialog');

      await win.webContents.executeJavaScript("document.querySelector('.modal-overlay')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))");
      await new Promise((resolve) => setTimeout(resolve, 200));
      ok = ok && attachedViews.has(state.activeId);

      toggleSidebar();
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (capture) await captureShell('shell-collapsed');

      // Memory/tools dialog loads saved briefs through the preload bridge and
      // detaches the native view like any other shell modal.
      await win.webContents.executeJavaScript("document.getElementById('tools-btn').click()");
      await new Promise((resolve) => setTimeout(resolve, 400));
      const tools = await win.webContents.executeJavaScript(`({
        open: Boolean(document.querySelector('.tools-modal')),
        tabs: document.querySelectorAll('.tools-tab').length,
        accountBrief: document.getElementById('brief-account')?.value || '',
        sharedBrief: document.getElementById('brief-shared')?.value || '',
        accountName: document.getElementById('brief-account-name')?.textContent || '',
        factsCount: document.querySelectorAll('#facts-list .fact-item').length,
        factCats: document.querySelectorAll('#facts-list .fact-cat').length,
        hasFactsControls: Boolean(
          document.getElementById('fact-input') && document.getElementById('add-fact')
          && document.getElementById('extract-facts') && document.getElementById('clear-facts')
        ),
      })`);
      smokeLog('tools ui', tools);
      ok = ok && tools.open && tools.tabs === 4 && attachedViews.size === 0;
      ok = ok && tools.accountBrief === 'Account smoke context'
        && tools.sharedBrief === 'Shared smoke context' && tools.accountName === 'Renamed'
        && tools.factsCount === 6 && tools.factCats === 6 && tools.hasFactsControls;

      // Facts can be added and removed through the real dialog controls.
      const factsUi = await win.webContents.executeJavaScript(`(async () => {
        const input = document.getElementById('fact-input');
        input.value = 'Likes unit tests with smoke coverage';
        document.getElementById('add-fact').click();
        await new Promise((r) => setTimeout(r, 300));
        const afterAdd = [...document.querySelectorAll('#facts-list .fact-text')].map((el) => el.textContent);
        const inputCleared = input.value === '';
        const row = [...document.querySelectorAll('#facts-list .fact-item')].find((el) => el.textContent.includes('Likes unit tests'));
        row?.querySelector('.fact-remove')?.click();
        await new Promise((r) => setTimeout(r, 300));
        const afterRemove = [...document.querySelectorAll('#facts-list .fact-text')].map((el) => el.textContent);
        return {
          afterAdd, afterRemove, inputCleared,
          bridgeFns: ['extractFacts', 'addFact', 'removeFact', 'clearFacts'].every((name) => typeof window.claudeMulti[name] === 'function'),
        };
      })()`);
      smokeLog('facts ui', factsUi);
      ok = ok && factsUi.afterAdd.length === 7 && factsUi.afterAdd.includes('Likes unit tests with smoke coverage')
        && factsUi.inputCleared && factsUi.afterRemove.length === 6
        && !factsUi.afterRemove.includes('Likes unit tests with smoke coverage') && factsUi.bridgeFns;

      // Saving the shared brief through the real preload path works and
      // switching tabs flips the visible pane.
      const bridgeMemory = await win.webContents.executeJavaScript(`(async () => {
        const saved = await window.claudeMulti.saveMemory('shared', 'Saved from renderer');
        document.querySelector('.tools-tab[data-tab="login"]').click();
        const pane = document.querySelector('.tools-pane[data-pane="login"]');
        return { shared: saved.shared, loginVisible: Boolean(pane && !pane.hidden) };
      })()`);
      ok = ok && bridgeMemory.shared === 'Saved from renderer' && bridgeMemory.loginVisible;
      const loginStorageUi = await win.webContents.executeJavaScript(`(async () => {
        const input = document.getElementById('browser-storage-input');
        const btn = document.getElementById('import-browser-storage');
        const status = document.getElementById('login-status');
        const bridge = typeof window.claudeMulti.importBrowserStorage === 'function';
        btn.click();
        await new Promise((r) => setTimeout(r, 200));
        const emptyText = status.textContent;
        input.value = '{"value":"tok-ui","__version":"0"}';
        btn.click();
        await new Promise((r) => setTimeout(r, 500));
        return { bridge, emptyText, okText: status.textContent, cleared: input.value === '' };
      })()`);
      smokeLog('login storage ui', loginStorageUi);
      ok = ok && loginStorageUi.bridge && /Paste the browser local storage/.test(loginStorageUi.emptyText)
        && /Saved 1 local storage entry/.test(loginStorageUi.okText) && loginStorageUi.cleared;
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (capture) await captureShell('tools-login');

      await win.webContents.executeJavaScript("document.querySelector('.tools-tab[data-tab=\"memory\"]').click()");
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (capture) await captureShell('tools-memory');

      await win.webContents.executeJavaScript("document.querySelector('.tools-tab[data-tab=\"ai\"]').click()");
      await new Promise((resolve) => setTimeout(resolve, 250));
      const aiPane = await win.webContents.executeJavaScript(`({
        engine: document.getElementById('ai-engine')?.value || '',
        webVisible: Boolean(document.getElementById('ai-web-section') && !document.getElementById('ai-web-section').hidden),
        apiHidden: Boolean(document.getElementById('ai-api-section')?.hidden),
        profileEmptyVisible: Boolean(document.getElementById('ai-profile-empty') && !document.getElementById('ai-profile-empty').hidden),
        profileOptions: (() => {
          const trigger = document.getElementById('ai-profile');
          trigger.click();
          const count = document.querySelectorAll('[role="option"]').length;
          trigger.click();
          return count;
        })(),
        presets: ['preset-opencode-go', 'preset-opencode-console'].every((id) => Boolean(document.getElementById(id))),
        hasTest: Boolean(document.getElementById('test-ai')),
        bridgeTest: typeof window.claudeMulti.testAiSummary === 'function',
      })`);
      ok = ok && aiPane.engine === 'web' && aiPane.webVisible && aiPane.apiHidden
        && !aiPane.profileEmptyVisible && aiPane.profileOptions >= 2
        && aiPane.presets && aiPane.hasTest && aiPane.bridgeTest;
      ok = ok && await win.webContents.executeJavaScript("typeof window.claudeMulti.getMemory === 'function' && typeof window.claudeMulti.saveMemory === 'function'");
      const aiPreset = await win.webContents.executeJavaScript(`(() => {
        const engine = document.getElementById('ai-engine');
        engine.value = 'api'; engine.dispatchEvent(new Event('change'));
        document.getElementById('preset-opencode-go').click();
        const out = {
          url: document.getElementById('ai-url').value,
          model: document.getElementById('ai-model').value,
          apiVisible: !document.getElementById('ai-api-section').hidden,
        };
        engine.value = 'web'; engine.dispatchEvent(new Event('change'));
        return out;
      })()`);
      ok = ok && aiPreset.apiVisible && aiPreset.url === 'https://opencode.ai/inference/go/openai/v1' && aiPreset.model === 'deepseek-v4.1-flash';
      const aiTestUi = await win.webContents.executeJavaScript(`(async () => {
        const engine = document.getElementById('ai-engine');
        const status = document.getElementById('ai-status');
        engine.value = 'local'; engine.dispatchEvent(new Event('change'));
        document.getElementById('save-ai').click();
        await new Promise((r) => setTimeout(r, 450));
        const savedText = status.textContent;
        document.getElementById('test-ai').click();
        await new Promise((r) => setTimeout(r, 700));
        const testText = status.textContent;
        engine.value = 'web'; engine.dispatchEvent(new Event('change'));
        document.getElementById('save-ai').click();
        await new Promise((r) => setTimeout(r, 450));
        return { savedText, testText };
      })()`);
      smokeLog('ai pane', aiPane, aiPreset, aiTestUi);
      ok = ok && /local summariser/i.test(aiTestUi.savedText) && /Works/.test(aiTestUi.testText);
      if (capture) await captureShell('tools-ai');

      await win.webContents.executeJavaScript("document.querySelector('.tools-tab[data-tab=\"handoff\"]').click()");
      await new Promise((resolve) => setTimeout(resolve, 300));
      const handoffPane = await win.webContents.executeJavaScript(`({
        visible: Boolean(document.querySelector('.tools-pane[data-pane="handoff"]') && !document.querySelector('.tools-pane[data-pane="handoff"]').hidden),
        toggles: document.querySelectorAll('.tools-pane[data-pane="handoff"] .toggle-row input[type="checkbox"]').length,
        enabledChecked: document.getElementById('handoff-enabled')?.checked === true,
        runDisabled: document.getElementById('handoff-run')?.disabled === true,
        hasLast: Boolean(document.getElementById('handoff-last')),
        hasFolder: Boolean(document.getElementById('handoff-folder')),
        hasLimited: Boolean(document.getElementById('handoff-limited')),
        hasHistory: Boolean(document.getElementById('handoff-history')),
        clearLimitsDisabled: document.getElementById('handoff-clear-limits')?.disabled === true,
        clearHistoryDisabled: document.getElementById('handoff-clear-history')?.disabled === true,
        limitedHidden: document.getElementById('handoff-limited')?.hidden === true,
        historyHidden: document.getElementById('handoff-history')?.hidden === true,
      })`);
      ok = ok && handoffPane.visible && handoffPane.toggles === 3 && !handoffPane.enabledChecked
        && !handoffPane.runDisabled && handoffPane.hasLast && handoffPane.hasFolder
        && handoffPane.hasLimited && handoffPane.hasHistory
        && handoffPane.clearLimitsDisabled && handoffPane.clearHistoryDisabled
        && handoffPane.limitedHidden && handoffPane.historyHidden;
      // Toggle persistence through the real preload bridge.
      const handoffBridge = await win.webContents.executeJavaScript(`(async () => {
        const before = await window.claudeMulti.getHandoff();
        const after = await window.claudeMulti.setHandoff({ autoSend: true });
        const restored = await window.claudeMulti.setHandoff({ autoSend: false });
        const cleared = await window.claudeMulti.clearLimitFlags();
        const history = await window.claudeMulti.clearHandoffHistory();
        return {
          before: before.autoSend, off: after.autoSend, on: restored.autoSend, dir: before.dir,
          clearedLimited: Array.isArray(cleared.limited) && cleared.limited.length === 0,
          clearedHistory: Array.isArray(history.history) && history.history.length === 0,
        };
      })()`);
      ok = ok && handoffBridge.before === false && handoffBridge.off === true && handoffBridge.on === false
        && handoffBridge.dir.startsWith(SMOKE_DIR) && handoffBridge.clearedLimited && handoffBridge.clearedHistory;
      if (capture) await captureShell('tools-handoff');

      // Theme toggle cycles through all four themes via IPC.
      const cycled = await win.webContents.executeJavaScript(`(async () => {
        const before = document.documentElement.dataset.theme;
        document.getElementById('theme-toggle').click();
        await new Promise((r) => setTimeout(r, 150));
        return { before, after: document.documentElement.dataset.theme };
      })()`);
      ok = ok && cycled.before === 'sepia' && cycled.after === 'light';
      await win.webContents.executeJavaScript("document.querySelector('.tools-tab[data-tab=\"memory\"]').click()");
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (capture) await captureShell('tools-light');

      setTheme('dark');
      await new Promise((resolve) => setTimeout(resolve, 300));
      ok = ok && state.theme === 'dark' && await win.webContents.executeJavaScript("document.documentElement.dataset.theme === 'dark'");
      if (capture) await captureShell('tools-dark');

      setTheme('midnight');
      await new Promise((resolve) => setTimeout(resolve, 300));
      ok = ok && state.theme === 'midnight' && await win.webContents.executeJavaScript("document.documentElement.dataset.theme === 'midnight'");
      if (capture) await captureShell('tools-midnight');
      setTheme('light');
      await new Promise((resolve) => setTimeout(resolve, 200));

      await win.webContents.executeJavaScript("document.querySelector('.tools-close')?.click()");
      await new Promise((resolve) => setTimeout(resolve, 250));
      ok = ok && attachedViews.has(state.activeId);

      // Home is a temporary shell view over the page area: it shows routing
      // health per card, detaches the native view and closes with Escape.
      await win.webContents.executeJavaScript("document.getElementById('topbar-home').click()");
      await new Promise((resolve) => setTimeout(resolve, 450));
      const homeUi = await win.webContents.executeJavaScript(`({
        open: !document.getElementById('home').hidden,
        cards: document.querySelectorAll('#home .home-card').length,
        health: document.querySelector('#home .home-health')?.textContent || '',
        summary: document.querySelector('#home .home-summary')?.textContent || '',
        routeNext: [...document.querySelectorAll('#home button')].some((b) => b.textContent === 'Route next'),
        buttons: [...document.querySelectorAll('#home button')].map((b) => b.textContent),
      })`);
      smokeLog('home ui', homeUi);
      ok = ok && homeUi.open && homeUi.cards === 1 && homeUi.routeNext
        && /routing:/.test(homeUi.summary) && /quota/.test(homeUi.health)
        && ['Copy Token', 'Mass export all', 'Mass import', 'Select all'].every((label) => homeUi.buttons.includes(label));
      ok = ok && attachedViews.size === 0;
      if (capture) await captureShell('home-view');
      await win.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
      await new Promise((resolve) => setTimeout(resolve, 250));
      ok = ok && await win.webContents.executeJavaScript("document.getElementById('home').hidden === true") && attachedViews.has(state.activeId);

      // Copy Token copies the token stored under the existing format keys
      // (here the claude.ai sessionKey cookie written earlier in the smoke run).
      clipboard.writeText('before-copy');
      const copied = await copyAccountToken(state.accounts[0].id);
      ok = ok && copied.ok === true && copied.kind === 'cookie' && copied.key === 'sessionKey'
        && (await clipboard.readText()) === 'ns-export-token';

      // Mass export writes the unchanged single-login keys per account; mass
      // import creates new isolated accounts from the bundle and restores
      // their cookies without touching existing accounts.
      const bundleFile = path.join(SMOKE_DIR, 'smoke-login-bundle.json');
      const countBeforeBundle = state.accounts.length;
      const bundleExport = await massExportAccounts([state.accounts[0].id], bundleFile);
      const bundleRaw = JSON.parse(fs.readFileSync(bundleFile, 'utf8'));
      const bundleEntry = bundleRaw.accounts?.[0] || {};
      ok = ok && bundleExport.ok === true && bundleExport.exported === 1
        && bundleRaw.format === LOGIN_BUNDLE_FORMAT && Array.isArray(bundleRaw.accounts)
        && bundleEntry.format === LOGIN_FORMAT && bundleEntry.version === LOGIN_VERSION
        && bundleEntry.service === 'claude' && bundleEntry.accountName === state.accounts[0].name
        && typeof bundleEntry.exportedAt === 'string'
        && Array.isArray(bundleEntry.cookies)
        && bundleEntry.cookies.some((c) => c.name === 'sessionKey' && c.value === 'ns-export-token');
      const bundleImport = await massImportAccounts(bundleFile);
      const importedAccount = state.accounts.find((a) => a.id === bundleImport.imported?.[0]?.id);
      const importedCookies = importedAccount
        ? await session.fromPartition(partitionFor(importedAccount)).cookies.get({ url: 'https://claude.ai/', name: 'sessionKey' })
        : [];
      ok = ok && bundleImport.ok === true && bundleImport.imported?.length === 1
        && state.accounts.length === countBeforeBundle + 1
        && importedAccount && importedAccount.name !== state.accounts[0].name && importedAccount.service === 'claude'
        && Object.keys(importedAccount).sort().join(',') === 'color,id,name,service'
        && importedCookies.length === 1 && importedCookies[0].value === 'ns-export-token';

      // Usage overview merges aggregate totals, per-account rows, events and
      // burn-rate warnings in the shape the usage view renders.
      const overview = usageOverview();
      ok = ok && Boolean(overview) && !overview.error
        && typeof overview.summary?.requests === 'number'
        && Array.isArray(overview.byAccount) && Array.isArray(overview.warnings) && Array.isArray(overview.recent);
      smokeLog('copy token, mass bundle and usage overview ok', copied, bundleExport.exported, bundleImport.imported?.length, overview?.warnings?.length);

      // Usage view: a web-session event for the first account shows up in the
      // per-account table, the recent events table and the top-bar counter.
      recordWebUsage(state.accounts[0], { inputText: 'hello '.repeat(400), outputText: 'reply '.repeat(600), request: true });
      await win.webContents.executeJavaScript("document.getElementById('topbar-usage').click()");
      await new Promise((resolve) => setTimeout(resolve, 600));
      const usageUi = await win.webContents.executeJavaScript(`({
        open: !document.getElementById('home').hidden,
        title: document.querySelector('#home h2')?.textContent || '',
        stats: document.querySelectorAll('#home .usage-stats > div').length,
        tables: document.querySelectorAll('#home .usage-table').length,
        accountRows: document.querySelectorAll('#home .usage-table')[0]?.querySelectorAll('tbody tr').length || 0,
        hasAccount: (document.querySelector('#home')?.textContent || '').includes(${JSON.stringify(state.accounts[0].name)}),
        counter: document.getElementById('topbar-usage').textContent,
      })`);
      smokeLog('usage ui', usageUi);
      ok = ok && usageUi.open && /Usage, last 24 hours/.test(usageUi.title) && usageUi.stats >= 8
        && usageUi.tables === 2 && usageUi.accountRows >= 1 && usageUi.hasAccount
        && usageUi.counter !== '0k' && attachedViews.size === 0;
      if (capture) await captureShell('usage-view');
      await win.webContents.executeJavaScript("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
      await new Promise((resolve) => setTimeout(resolve, 250));
      ok = ok && await win.webContents.executeJavaScript("document.getElementById('home').hidden === true") && attachedViews.has(state.activeId);

      // Custom web-session chat layer: a temporary shell view (never a tab)
      // that hides the provider page, groups history by account, renders
      // markdown + status cards with action buttons and offers the web surface.
      const chatAccount = state.accounts[0];
      const demoSession = chatHistory.createSession({
        engine: 'web', accountId: chatAccount.id, accountName: chatAccount.name, service: chatAccount.service,
      });
      chatHistory.append(demoSession.id, { role: 'user', content: 'Show me a quick example' });
      chatHistory.append(demoSession.id, {
        role: 'status', content: `Switched to ${state.accounts[1].name} (Claude) — it hit its usage limit.`,
        meta: { engine: 'web', kind: 'switch', accountId: state.accounts[1].id, accountName: state.accounts[1].name },
      });
      chatHistory.append(demoSession.id, {
        role: 'assistant',
        content: '# Example\n\nHere is **bold** text and `inline` code:\n\n```js\nconst answer = 42;\n```\n\n- one\n- two',
        meta: { engine: 'web', provider: chatAccount.service, model: 'web-session', accountId: chatAccount.id, accountName: chatAccount.name, elapsedMs: 1200, tokens: 96 },
      });
      chatHistory.append(demoSession.id, {
        role: 'status', content: 'Interrupted — stopped before a reply arrived.',
        meta: { engine: 'web', kind: 'interrupted', accountId: chatAccount.id, accountName: chatAccount.name },
      });

      // Opening an account uses the custom chat surface by default; a fresh
      // conversation is shown until a grouped history entry is picked.
      await win.webContents.executeJavaScript(`openAccount(${JSON.stringify(chatAccount.id)})`);
      await new Promise((resolve) => setTimeout(resolve, 800));
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('#chat-view .chat-session')].find((b) => b.textContent.includes('Show me a quick example'))?.click()`);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const chatUi = await win.webContents.executeJavaScript(`({
        open: !document.getElementById('home').hidden,
        hasView: Boolean(document.getElementById('chat-view')),
        mode: document.querySelector('#chat-view select[aria-label="Chat mode"]')?.value || '',
        accountOptions: [...(document.querySelector('#chat-view select[aria-label="Account"]')?.options || [])].map((o) => o.textContent),
        accountValue: document.querySelector('#chat-view select[aria-label="Account"]')?.value || '',
        thinking: [...(document.querySelector('#chat-view select[aria-label="Thinking / effort"]')?.options || [])].map((o) => o.textContent),
        pills: [...document.querySelectorAll('#chat-view .chat-pill')].map((s) => s.getAttribute('aria-label')),
        hiddenAccount: Boolean(document.querySelector('#chat-view select[aria-label="Account"]')?.closest('.chat-pill-wrap')?.hidden),
        groups: [...document.querySelectorAll('#chat-view .chat-group-label')].map((n) => n.textContent),
        sessions: [...document.querySelectorAll('#chat-view .chat-session-title')].map((n) => n.textContent),
        messages: document.querySelectorAll('#chat-view .chat-msg').length,
        cards: [...document.querySelectorAll('#chat-view .chat-card')].map((n) => n.textContent),
        codeBlocks: document.querySelectorAll('#chat-view .chat-code pre').length,
        actions: [...document.querySelectorAll('#chat-view .chat-action')].map((n) => n.textContent),
        roles: [...document.querySelectorAll('#chat-view .chat-msg.assistant .chat-role')].map((n) => n.textContent),
        hasWebButton: [...document.querySelectorAll('#chat-view button')].some((b) => b.textContent === 'Open web page'),
        hasComposer: Boolean(document.querySelector('#chat-view .chat-composer textarea')),
        usageChip: document.querySelector('#chat-view .chat-usage-chip')?.textContent || '',
      })`);
      smokeLog('chat ui', chatUi);
      ok = ok && chatUi.open && chatUi.hasView && chatUi.mode === 'web'
        && chatUi.accountOptions.some((label) => label.includes(chatAccount.name))
        && chatUi.accountOptions.some((label) => label.includes(state.accounts[1].name))
        && chatUi.accountValue === chatAccount.id
        && chatUi.thinking.length === 4 && chatUi.hiddenAccount === false
        && ['Chat mode', 'Account', 'Provider', 'Model', 'Web model', 'Thinking / effort'].every((label) => chatUi.pills.includes(label))
        && chatUi.groups.some((label) => label.includes(chatAccount.name))
        && chatUi.sessions.includes('Show me a quick example')
        && chatUi.messages >= 2 && chatUi.cards.some((text) => /Switched to/.test(text))
        && chatUi.cards.some((text) => /Interrupted/.test(text))
        && chatUi.codeBlocks === 1
        && ['Copy', 'Retry', 'Continue'].every((label) => chatUi.actions.includes(label))
        && chatUi.roles.some((label) => label.includes(chatAccount.name) && label.includes('web session'))
        && chatUi.hasWebButton && chatUi.hasComposer
        && /24h .*tokens/.test(chatUi.usageChip) && attachedViews.size === 0;
      if (capture) await captureShell('chat-view');

      // Bad web-chat requests fail gracefully without touching the history.
      const chatErrors = await win.webContents.executeJavaScript(`(async () => {
        const empty = await window.claudeMulti.webchatSend({});
        const missingAccount = await window.claudeMulti.webchatSend({ sessionId: ${JSON.stringify(demoSession.id)}, accountId: 'missing', prompt: 'Hello' });
        return { empty, missingAccount };
      })()`);
      ok = ok && chatErrors.empty?.ok === false && /Type a message/.test(chatErrors.empty.error || '')
        && chatErrors.missingAccount?.ok === false && /Pick an account/.test(chatErrors.missingAccount.error || '')
        && chatHistory.get(demoSession.id).messages.length === 4;

      // The provider's web page is still one click away ("Open web page").
      await win.webContents.executeJavaScript("[...document.querySelectorAll('#chat-view button')].find((b) => b.textContent === 'Open web page')?.click()");
      await new Promise((resolve) => setTimeout(resolve, 450));
      ok = ok && await win.webContents.executeJavaScript("document.getElementById('home').hidden === true")
        && attachedViews.has(chatAccount.id) && !shellViewOpen;

      // Main-side opens (menu, Ctrl+Tab, routing) ask the renderer to show the
      // chat layer for the account instead of the raw provider page.
      openAccountForUser(chatAccount.id);
      await new Promise((resolve) => setTimeout(resolve, 800));
      const chatReopened = await win.webContents.executeJavaScript(`({
        view: Boolean(document.getElementById('chat-view')),
        open: !document.getElementById('home').hidden,
        accountValue: document.querySelector('#chat-view select[aria-label="Account"]')?.value || '',
        composer: Boolean(document.querySelector('#chat-view .chat-composer textarea')),
      })`);
      smokeLog('chat reopened', chatReopened);
      ok = ok && chatReopened.view && chatReopened.open && chatReopened.composer
        && chatReopened.accountValue === chatAccount.id && attachedViews.size === 0 && shellViewOpen;

      // The default-surface preference can still send "Open" straight to the page.
      await win.webContents.executeJavaScript("window.claudeMulti.prefsSave({ defaultSurface: 'web' })");
      await new Promise((resolve) => setTimeout(resolve, 150));
      await win.webContents.executeJavaScript(`openAccount(${JSON.stringify(chatAccount.id)})`);
      await new Promise((resolve) => setTimeout(resolve, 450));
      ok = ok && state.prefs.defaultSurface === 'web'
        && await win.webContents.executeJavaScript("document.getElementById('home').hidden === true")
        && attachedViews.has(chatAccount.id) && !shellViewOpen;
      await win.webContents.executeJavaScript("window.claudeMulti.prefsSave({ defaultSurface: 'chat' })");
      await new Promise((resolve) => setTimeout(resolve, 150));
      ok = ok && state.prefs.defaultSurface === 'chat';
      if (capture) win.hide();
    } catch (error) {
      console.error('SMOKE ERROR', error);
      ok = false;
    }

    clearTimeout(guard);
    console.log(ok ? 'SMOKE OK' : 'SMOKE FAILED');
    if (SMOKE_DIR) {
      try { fs.rmSync(SMOKE_DIR, { recursive: true, force: true }); } catch { /* locked, temp will be cleaned */ }
    }
    app.exit(ok ? 0 : 1);
  };

  if (win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', () => setTimeout(start, 300));
  } else {
    setTimeout(start, 300);
  }
}

const gotLock = SMOKE || app.requestSingleInstanceLock();

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) {
      bringUpUi();
      return;
    }
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  app.whenReady().then(async () => {
    await loadState();
    rulesets.configure({ activePath: path.join(app.getPath('userData'), 'ruleset-active.json') });
    accountGroups.configure(path.join(app.getPath('userData'), 'account-groups.json'));
    usageTracker = new UsageTracker(path.join(app.getPath('userData'), 'usage.json'));
    chatHistory = new ChatHistory(path.join(app.getPath('userData'), 'chat-history.json'));
    router = new AccountRouter({ persistPath: path.join(app.getPath('userData'), 'router-state.json') });
    registerIpc();
    buildMenu();
    bringUpUi();
    if (SMOKE) runSmokeTest();
    else startUsageWatch();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    stopUsageWatch();
  });

  app.on('activate', () => {
    if (!win) bringUpUi();
  });

  app.on('quit', () => {
    if (!SMOKE_DIR) return;
    try { fs.rmSync(SMOKE_DIR, { recursive: true, force: true }); } catch { /* locked */ }
  });
}
