'use strict';
// Pure helpers that drive one turn of a provider's web chat inside its
// (off-screen) page: snapshot the visible conversation, submit the prompt,
// then poll until the new assistant reply stops growing. The page is touched
// only through a small adapter passed in, so the loop is unit-testable without
// Electron or network access.

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assistantTexts(messages) {
  return (Array.isArray(messages) ? messages : [])
    .filter((m) => m && m.role === 'assistant' && typeof m.text === 'string' && m.text.trim())
    .map((m) => m.text.trim());
}

// Returns the text of the assistant reply that was not part of the baseline
// snapshot, or null when no reply is visible yet. Works both for sites that
// append messages and for sites that replace the conversation (new chat URL);
// if the page rewrites an older message in place, the grown text wins.
function findNewAssistantText(baselineMessages, currentMessages) {
  const before = assistantTexts(baselineMessages);
  const now = assistantTexts(currentMessages);
  if (!now.length) return null;

  // Consume one baseline occurrence per matching current message, in order.
  const counts = new Map();
  for (const text of before) counts.set(text, (counts.get(text) || 0) + 1);
  const fresh = [];
  for (const text of now) {
    const seen = counts.get(text) || 0;
    if (seen > 0) counts.set(text, seen - 1);
    else fresh.push(text);
  }
  if (fresh.length) return fresh[fresh.length - 1];

  // No brand-new message, but a reused streaming node may simply have grown.
  if (before.length && now.length === before.length) {
    const lastBefore = before[before.length - 1];
    const lastNow = now[now.length - 1];
    if (lastNow.length > lastBefore.length && lastNow.startsWith(lastBefore)) return lastNow;
  }
  return null;
}

class WebChatTurn {
  // adapter: { readMessages(), isStreaming(), submit(), isCancelled(), probeNotice?() }
  // callbacks: onStatus(name), onText(fullTextSoFar)
  // probeNotice is optional: while no reply text is visible it is asked
  // (throttled) for a usage-limit / notice string shown outside the message
  // list; a non-empty answer ends the turn with { limit: true }.
  constructor(options = {}) {
    this.readMessages = options.readMessages || (async () => []);
    this.isStreaming = options.isStreaming || (async () => false);
    this.submit = options.submit || (async () => ({ ok: true }));
    this.isCancelled = options.isCancelled || (() => false);
    this.probeNotice = options.probeNotice || null;
    this.noticeEveryMs = Number.isFinite(options.noticeEveryMs) ? options.noticeEveryMs : 5000;
    this.onStatus = options.onStatus || (() => {});
    this.onText = options.onText || (() => {});
    this.sleep = options.sleep || defaultSleep;
    this.now = options.now || (() => Date.now());
    this.pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 700;
    this.quietMs = Number.isFinite(options.quietMs) ? options.quietMs : 3000;
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 300000;
    this.silentMs = Number.isFinite(options.silentMs) ? options.silentMs : 90000;
    this.stopGraceMs = Number.isFinite(options.stopGraceMs) ? options.stopGraceMs : 1500;
  }

  status(name) {
    try { this.onStatus(name); } catch { /* UI listeners must not break a turn */ }
  }

  // Runs one turn. Resolves { ok, text, interrupted?, reason?, error? }.
  async run() {
    this.status('preparing');
    let before = [];
    try { before = await this.readMessages(); } catch { before = []; }

    this.status('sending');
    let submitted;
    try {
      submitted = await this.submit();
    } catch (error) {
      return { ok: false, text: '', error: error?.message || 'Could not send the prompt.' };
    }
    if (submitted && submitted.ok === false) {
      return { ok: false, text: '', error: submitted.error || 'Could not send the prompt.' };
    }

    const baseline = Array.isArray(before) ? before : [];
    const startedAt = this.now();
    let lastText = '';
    let lastChangeAt = startedAt;
    let lastNoticeAt = startedAt;
    let streamingSeen = false;
    let sawText = false;
    this.status('waiting');

    for (;;) {
      await this.sleep(this.pollMs);
      if (this.isCancelled()) {
        return { ok: false, interrupted: true, reason: 'stopped', text: lastText };
      }
      const current = this.now();

      let streaming = false;
      try { streaming = Boolean(await this.isStreaming()); } catch { streaming = false; }
      if (streaming) streamingSeen = true;

      let messages = null;
      try { messages = await this.readMessages(); } catch { messages = null; }
      const found = messages ? findNewAssistantText(baseline, messages) : null;
      if (found && found !== lastText) {
        lastText = found;
        lastChangeAt = current;
        if (!sawText) {
          sawText = true;
          this.status('streaming');
        }
        try { this.onText(found); } catch { /* ignore listener errors */ }
      }

      // No reply text yet: check (throttled) for a usage-limit notice that
      // the site shows outside its message list, e.g. a banner or dialog.
      if (!sawText && this.probeNotice && current - lastNoticeAt >= this.noticeEveryMs) {
        lastNoticeAt = current;
        let notice = '';
        try { notice = await this.probeNotice(); } catch { notice = ''; }
        if (notice) return { ok: false, limit: true, text: String(notice), error: '' };
      }

      const stableFor = current - lastChangeAt;
      // A reply is complete once text exists, the page no longer shows its
      // stop control and the text has stopped changing for quietMs.
      if (sawText && found && !streaming && stableFor >= this.quietMs) {
        return { ok: true, text: lastText };
      }
      // The page showed a stop control, the control disappeared, but no reply
      // text ever became visible (site changed its DOM or reply was empty).
      if (!sawText && streamingSeen && !streaming && stableFor >= this.stopGraceMs) {
        return { ok: false, text: '', error: 'The page finished without a visible reply.' };
      }
      if (current - startedAt >= this.timeoutMs) {
        return {
          ok: false, interrupted: true, reason: 'timeout', text: lastText,
          error: sawText ? '' : 'Timed out waiting for the reply.',
        };
      }
      if (!sawText && !streamingSeen && current - startedAt >= this.silentMs) {
        return { ok: false, interrupted: true, reason: 'timeout', text: '', error: 'Timed out waiting for the reply.' };
      }
    }
  }
}

module.exports = { WebChatTurn, findNewAssistantText, assistantTexts };
