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

  // sinceMs is an epoch timestamp; the last-hour rates ignore it.
  summary({ sinceMs = 0 } = {}) {
    const out = { inputTokens: 0, outputTokens: 0, costUsd: 0, requests: 0, requestsLastHour: 0, requestsPerMin: 0, costPerMin: 0 };
    const hourAgo = Date.now() - HOUR;
    let hourCost = 0;
    for (const e of this.events) {
      if (e.ts >= hourAgo) { out.requestsLastHour += 1; hourCost += e.costUsd; }
      if (e.ts < sinceMs) continue;
      out.requests += 1;
      out.inputTokens += e.inputTokens;
      out.outputTokens += e.outputTokens;
      out.costUsd += e.costUsd;
    }
    out.requestsPerMin = out.requestsLastHour / 60;
    out.costPerMin = hourCost / 60;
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
