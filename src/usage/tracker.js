'use strict';
// Local record of official API calls: tokens and estimated cost.
const fs = require('node:fs');
const path = require('node:path');

const MAX_EVENTS = 50000;
const HOUR = 3600000;
const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0);

class UsageTracker {
  constructor(storePath) {
    this.storePath = storePath;
    this.events = [];
    try {
      const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (Array.isArray(data.events)) this.events = data.events.slice(-MAX_EVENTS);
    } catch (error) {
      // Keep an unreadable file for inspection instead of overwriting it.
      if (error.code !== 'ENOENT') try { fs.renameSync(storePath, `${storePath}.corrupt`); } catch { /* ignore */ }
    }
  }

  record({ ts, provider, model, accountId, inputTokens, outputTokens, costUsd, source } = {}) {
    const event = {
      ts: num(ts) || Date.now(),
      provider: String(provider || 'unknown').slice(0, 80),
      model: String(model || 'unknown').slice(0, 200),
      inputTokens: num(inputTokens),
      outputTokens: num(outputTokens),
      costUsd: num(costUsd),
    };
    if (accountId) event.accountId = String(accountId).slice(0, 80);
    if (source) event.source = String(source).slice(0, 40);
    this.events.push(event);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    this.save();
    return event;
  }

  save() {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ events: this.events }));
    fs.renameSync(tmp, this.storePath);
  }

  // sinceMs is an epoch timestamp; the last-hour rates ignore it. Pass
  // accountId to aggregate a single web account instead of everything.
  summary({ sinceMs = 0, accountId = '' } = {}) {
    const out = { inputTokens: 0, outputTokens: 0, costUsd: 0, requests: 0, requestsLastHour: 0, requestsPerMin: 0, costPerMin: 0, tokensPerMin: 0 };
    const hourAgo = Date.now() - HOUR;
    const filter = typeof accountId === 'string' && accountId ? accountId : '';
    let hourCost = 0;
    let hourTokens = 0;
    for (const e of this.events) {
      if (filter && e.accountId !== filter) continue;
      if (e.ts >= hourAgo) {
        out.requestsLastHour += 1;
        hourCost += e.costUsd;
        hourTokens += e.inputTokens + e.outputTokens;
      }
      if (e.ts < sinceMs) continue;
      out.requests += 1;
      out.inputTokens += e.inputTokens;
      out.outputTokens += e.outputTokens;
      out.costUsd += e.costUsd;
    }
    out.requestsPerMin = out.requestsLastHour / 60;
    out.costPerMin = hourCost / 60;
    out.tokensPerMin = hourTokens / 60;
    return out;
  }

  // Per-account aggregate for events that carry accountId (web sessions and
  // API calls made on behalf of a web account).
  byAccount({ sinceMs = 0 } = {}) {
    const hourAgo = Date.now() - HOUR;
    const map = new Map();
    for (const e of this.events) {
      if (!e.accountId) continue;
      let row = map.get(e.accountId);
      if (!row) {
        row = { accountId: e.accountId, requests: 0, requestsLastHour: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, lastAt: 0 };
        map.set(e.accountId, row);
      }
      if (e.ts >= hourAgo) row.requestsLastHour += 1;
      if (e.ts > row.lastAt) row.lastAt = e.ts;
      if (e.ts < sinceMs) continue;
      row.requests += 1;
      row.inputTokens += e.inputTokens;
      row.outputTokens += e.outputTokens;
      row.costUsd += e.costUsd;
    }
    return [...map.values()].sort((a, b) => b.requests - a.requests || a.accountId.localeCompare(b.accountId));
  }

  // Total tokens for one account since an epoch timestamp (quota windows).
  tokensSince(accountId, sinceMs = 0) {
    let total = 0;
    for (const e of this.events) {
      if (e.accountId === accountId && e.ts >= sinceMs) total += e.inputTokens + e.outputTokens;
    }
    return total;
  }

  // Newest events first, optionally for one account.
  recent({ limit = 50, accountId = '' } = {}) {
    const count = Math.min(1000, Math.max(1, Math.floor(num(limit) || 50)));
    const out = [];
    for (let i = this.events.length - 1; i >= 0 && out.length < count; i -= 1) {
      const e = this.events[i];
      if (accountId && e.accountId !== accountId) continue;
      out.push({ ...e });
    }
    return out;
  }

  // Tokens per time bucket, oldest first.
  sparkline({ windowMs = 24 * HOUR, buckets = 24 } = {}) {
    const count = Math.min(200, Math.max(1, Math.floor(buckets)));
    const span = num(windowMs) || 24 * HOUR;
    const start = Date.now() - span;
    const out = new Array(count).fill(0);
    for (const e of this.events) {
      if (e.ts < start) continue;
      out[Math.min(count - 1, Math.floor(((e.ts - start) / span) * count))] += e.inputTokens + e.outputTokens;
    }
    return out;
  }

  static costFromPricing(model, inputTokens, outputTokens, pricing) {
    const price = pricing?.[model];
    if (!price) return 0;
    return (num(inputTokens) * num(price.inputPer1M) + num(outputTokens) * num(price.outputPer1M)) / 1e6;
  }

  // Anthropic reports input/output_tokens; OpenAI-compatible APIs report prompt/completion_tokens.
  static tokensFrom(usage) {
    return {
      inputTokens: num(usage?.input_tokens ?? usage?.prompt_tokens),
      outputTokens: num(usage?.output_tokens ?? usage?.completion_tokens),
    };
  }
}

module.exports = UsageTracker;
