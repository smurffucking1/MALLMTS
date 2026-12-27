'use strict';
// Account rotation and routing for web-session accounts.
//
// Pure Node module (no Electron imports) so it can be unit-tested with
// `node --test`. The ideas follow OmniRoute v3.8.55 (account pools, rotation
// strategies, circuit breakers, pacing, per-account health) adapted to
// MALLMTS's Electron web-session model.
//
// Health states: available | near-limit | rate-limited | disabled.
// Strategies:   fill-first | round-robin | health-aware | quota-aware | random.

const fs = require('node:fs');
const path = require('node:path');

const STRATEGIES = ['fill-first', 'round-robin', 'health-aware', 'quota-aware', 'random'];
const HEALTH = Object.freeze({
  AVAILABLE: 'available',
  NEAR_LIMIT: 'near-limit',
  RATE_LIMITED: 'rate-limited',
  DISABLED: 'disabled',
});

const DEFAULTS = Object.freeze({
  strategy: 'fill-first',
  stickyLimit: 1,
  nearLimitPct: 85,
  cooldownSeconds: 60,
  failureThreshold: 3,
  maxCooldownSeconds: 3600,
  quotaTokens: 200000,
  quotaWindowHours: 24,
});

const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback);

// Reads the optional ruleset sections into one normalised strategy object.
// Missing fields fall back to safe defaults, so older rulesets keep working.
function strategyOf(ruleset) {
  const raw = ruleset && ruleset.strategy;
  const type = typeof raw === 'string' ? raw : raw && raw.type;
  const s = raw && typeof raw === 'object' ? raw : {};
  const thresholds = s.healthThresholds && typeof s.healthThresholds === 'object' ? s.healthThresholds : {};
  const breaker = s.circuitBreaker && typeof s.circuitBreaker === 'object' ? s.circuitBreaker : {};
  const pacing = s.pacing && typeof s.pacing === 'object' ? s.pacing : {};
  const groups = s.groups && typeof s.groups === 'object' ? s.groups : {};
  const quota = ruleset && ruleset.quota && typeof ruleset.quota === 'object' ? ruleset.quota : {};
  const list = (value) => (Array.isArray(value) ? value.filter((x) => typeof x === 'string' && x) : []);

  const failureThreshold = Math.max(1, Math.floor(finite(breaker.failureThreshold, finite(thresholds.failureThreshold, DEFAULTS.failureThreshold))));
  const baseCooldownSeconds = Math.max(0, finite(breaker.baseCooldownSeconds, finite(thresholds.cooldownSeconds, DEFAULTS.cooldownSeconds)));
  const maxCooldownSeconds = Math.max(baseCooldownSeconds, finite(breaker.maxCooldownSeconds, DEFAULTS.maxCooldownSeconds));

  return {
    type: STRATEGIES.includes(type) ? type : DEFAULTS.strategy,
    stickyLimit: Math.max(0, Math.floor(finite(s.stickyLimit, DEFAULTS.stickyLimit))),
    nearLimitPct: Math.min(100, Math.max(1, finite(thresholds.nearLimitPct, DEFAULTS.nearLimitPct))),
    cooldownSeconds: baseCooldownSeconds,
    failureThreshold,
    baseCooldownMs: baseCooldownSeconds * 1000,
    maxCooldownMs: maxCooldownSeconds * 1000,
    requestsPerMinute: Math.max(0, finite(pacing.requestsPerMinute, 0)),
    minIntervalMs: Math.max(0, finite(pacing.minIntervalMs, 0)),
    includeGroups: list(groups.include),
    excludeGroups: list(groups.exclude),
    preferredServices: list(s.preferredServices),
    quotaTokens: Math.max(1, finite(quota.estimatedTokensPerAccount, DEFAULTS.quotaTokens)),
    quotaWindowHours: Math.max(0.001, finite(quota.windowHours, DEFAULTS.quotaWindowHours)),
  };
}

// Accepts epoch milliseconds, numeric strings, ISO strings or Date objects.
// Returns 0 when no usable reset time is known.
function toMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : 0;
  if (typeof value === 'string') {
    if (/^\d+$/.test(value.trim())) return Number(value);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

class AccountRouter {
  constructor({ now = () => Date.now(), random = Math.random, persistPath = null } = {}) {
    this.now = now;
    this.random = random;
    this.persistPath = persistPath || null;
    this.records = new Map(); // accountId -> runtime record
    this.rr = { index: -1, stickyId: null, stickyCount: 0 };
    this.disabled = new Set();
    if (this.persistPath) this.load();
  }

  /* ---- persistence (only the disabled list survives restarts) ---------- */

  load() {
    if (!this.persistPath) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      if (Array.isArray(raw && raw.disabled)) {
        for (const id of raw.disabled) if (typeof id === 'string' && id) this.disabled.add(id);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        try { fs.renameSync(this.persistPath, `${this.persistPath}.corrupt-${Date.now()}`); } catch { /* ignore */ }
      }
    }
  }

  save() {
    if (!this.persistPath) return;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      const tmp = `${this.persistPath}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, disabled: [...this.disabled].sort() }, null, 2)}\n`);
      fs.renameSync(tmp, this.persistPath);
    } catch { /* bookkeeping must never break routing */ }
  }

  _rec(id) {
    let rec = this.records.get(id);
    if (!rec) {
      rec = { failures: 0, cooldownUntil: 0, lastUsedAt: 0, lastFailureAt: 0, requestTimes: [], limit: null };
      this.records.set(id, rec);
    }
    return rec;
  }

  /* ---- runtime signals -------------------------------------------------- */

  setDisabled(id, disabled) {
    if (typeof id !== 'string' || !id) return false;
    if (disabled) this.disabled.add(id);
    else this.disabled.delete(id);
    this.save();
    return this.disabled.has(id);
  }

  isDisabled(id) { return this.disabled.has(id); }

  // Records a usage-limit lock. resetAt may be empty (stays locked until cleared).
  noteLimit(id, { phrase = '', resetAt = '', at } = {}) {
    if (typeof id !== 'string' || !id) return null;
    const when = finite(at, this.now());
    const rec = this._rec(id);
    const resetMs = toMs(resetAt);
    const limit = {
      at: when,
      phrase: String(phrase || '').slice(0, 200),
      resetAt: resetMs ? new Date(resetMs).toISOString() : '',
      resetMs,
    };
    rec.limit = limit;
    // A rate limit replaces any open error-breaker backoff for this account.
    rec.cooldownUntil = 0;
    return limit;
  }

  clearLimit(id) {
    const rec = this.records.get(id);
    if (!rec || !rec.limit) return false;
    rec.limit = null;
    rec.failures = 0;
    rec.cooldownUntil = 0;
    return true;
  }

  // A limit whose reset time has passed unlocks automatically.
  _activeLimit(id, at) {
    const rec = this.records.get(id);
    if (!rec || !rec.limit) return null;
    if (rec.limit.resetMs && rec.limit.resetMs <= at) {
      rec.limit = null;
      return null;
    }
    return rec.limit;
  }

  // Records a failed request/page. Opens (or extends) an exponential backoff
  // circuit breaker once failures reach the ruleset threshold.
  noteFailure(id, { at, cooldownMs } = {}) {
    if (typeof id !== 'string' || !id) return null;
    const when = finite(at, this.now());
    const rec = this._rec(id);
    rec.failures += 1;
    rec.lastFailureAt = when;
    return rec;
  }

  noteSuccess(id) {
    const rec = this.records.get(id);
    if (!rec) return;
    rec.failures = 0;
    rec.cooldownUntil = 0;
  }

  // Records that a request was actually sent (used for pacing + quota stats).
  noteRequest(id, { at } = {}) {
    if (typeof id !== 'string' || !id) return;
    const when = finite(at, this.now());
    const rec = this._rec(id);
    rec.lastUsedAt = when;
    rec.requestTimes.push(when);
    const cutoff = when - 3600000;
    while (rec.requestTimes.length && rec.requestTimes[0] < cutoff) rec.requestTimes.shift();
    if (rec.requestTimes.length > 2000) rec.requestTimes.splice(0, rec.requestTimes.length - 2000);
  }

  requestsLastHour(id, at) {
    const rec = this.records.get(id);
    if (!rec) return 0;
    const cutoff = finite(at, this.now()) - 3600000;
    return rec.requestTimes.reduce((n, ts) => n + (ts >= cutoff ? 1 : 0), 0);
  }

  // Clears failures, breaker and limit for one account (or all).
  reset(id) {
    if (typeof id === 'string') {
      this.records.delete(id);
      if (this.rr.stickyId === id) this.rr = { index: -1, stickyId: null, stickyCount: 0 };
    } else {
      this.records.clear();
      this.rr = { index: -1, stickyId: null, stickyCount: 0 };
    }
  }

  /* ---- breaker + pacing ------------------------------------------------- */

  // Current breaker backoff in ms: doubles for each failure past the threshold.
  breakerMs(rec, s) {
    if (!rec || rec.failures < s.failureThreshold || !s.baseCooldownMs) return 0;
    const steps = Math.min(20, rec.failures - s.failureThreshold);
    return Math.min(s.maxCooldownMs, s.baseCooldownMs * (2 ** steps));
  }

  _pacingBlocked(rec, s, at) {
    if (s.requestsPerMinute > 0) {
      // Sliding one-minute window: a request exactly 60s old has aged out.
      const cutoff = at - 60000;
      let count = 0;
      for (const ts of rec.requestTimes) if (ts > cutoff) count += 1;
      if (count >= s.requestsPerMinute) return true;
    }
    if (s.minIntervalMs > 0 && rec.lastUsedAt && at - rec.lastUsedAt < s.minIntervalMs) return true;
    return false;
  }

  /* ---- health ----------------------------------------------------------- */

  usagePct(id, ctx = {}, s = null) {
    const strategy = s || strategyOf(ctx.ruleset);
    const tokens = Number.isFinite(ctx.usageTokens && ctx.usageTokens[id]) ? ctx.usageTokens[id] : 0;
    if (strategy.quotaTokens <= 0) return 0;
    return Math.min(100, Math.round((tokens / strategy.quotaTokens) * 1000) / 10);
  }

  healthOf(account, ctx = {}) {
    const id = account && account.id;
    const at = finite(ctx.now, this.now());
    const s = ctx.strategy || strategyOf(ctx.ruleset);
    const rec = id ? this._rec(id) : { failures: 0, cooldownUntil: 0, lastUsedAt: 0, requestTimes: [], limit: null };
    const usagePct = this.usagePct(id, ctx, s);
    const base = { failures: rec.failures, usagePct, lastUsedAt: rec.lastUsedAt, requestsLastHour: this.requestsLastHour(id, at) };

    if (id && this.disabled.has(id)) return { state: HEALTH.DISABLED, ...base };
    const limit = id ? this._activeLimit(id, at) : null;
    const externalLimited = Boolean(ctx.isLimited && ctx.isLimited(id));
    const breaker = this.breakerMs(rec, s);
    const breakerUntil = breaker ? Math.max(rec.cooldownUntil, rec.lastFailureAt + breaker) : 0;
    if (limit || externalLimited || breakerUntil > at) {
      return {
        state: HEALTH.RATE_LIMITED,
        ...base,
        limitResetAt: limit ? limit.resetAt : '',
        limitPhrase: limit ? limit.phrase : '',
        cooldownUntil: breakerUntil > at ? breakerUntil : 0,
      };
    }
    if (usagePct >= s.nearLimitPct) return { state: HEALTH.NEAR_LIMIT, ...base };
    return { state: HEALTH.AVAILABLE, ...base };
  }

  /* ---- selection -------------------------------------------------------- */

  _evaluate(accounts, ruleset, ctx = {}) {
    const at = finite(ctx.now, this.now());
    const s = strategyOf(ruleset);
    const exclude = new Set(Array.isArray(ctx.exclude) ? ctx.exclude : []);
    const groups = ctx.groups || {};
    const groupOf = (account) => {
      if (typeof ctx.groupOf === 'function') return ctx.groupOf(account) || '';
      return account && groups[account.id] ? String(groups[account.id]) : '';
    };
    const prefer = s.preferredServices;
    const usable = [];
    const skipped = [];

    (Array.isArray(accounts) ? accounts : []).forEach((account, index) => {
      if (!account || typeof account.id !== 'string' || !account.id) return;
      const group = groupOf(account);
      const skip = (reason) => skipped.push({ id: account.id, name: account.name || account.id, reason });
      if (exclude.has(account.id)) { skip('excluded'); return; }
      if (s.includeGroups.length && !s.includeGroups.includes(group)) { skip('group'); return; }
      if (group && s.excludeGroups.includes(group)) { skip('group'); return; }

      const health = this.healthOf(account, { ...ctx, now: at, strategy: s });
      if (health.state === HEALTH.DISABLED) { skip('disabled'); return; }
      if (health.state === HEALTH.RATE_LIMITED) { skip('rate-limited'); return; }
      const rec = this._rec(account.id);
      if (this._pacingBlocked(rec, s, at)) { skip('pacing'); return; }

      const serviceRank = prefer.length ? (prefer.includes(account.service) ? prefer.indexOf(account.service) : prefer.length) : 0;
      const groupRank = s.includeGroups.length ? s.includeGroups.indexOf(group) : 0;
      usable.push({ account, index, group, health, serviceRank, groupRank });
    });

    return { s, at, usable, skipped };
  }

  // Returns { account, strategy, health, usagePct, reason, candidates, skipped }.
  select(accounts, ruleset, ctx = {}) {
    const { s, usable, skipped } = this._evaluate(accounts, ruleset, ctx);
    const base = { strategy: s.type, rulesetId: ruleset && ruleset.id ? ruleset.id : null, candidates: usable.map((e) => e.account.id), skipped };
    if (!usable.length) return { account: null, health: null, usagePct: null, reason: 'no-available-account', ...base };

    const available = usable.filter((e) => e.health.state === HEALTH.AVAILABLE);
    const near = usable.filter((e) => e.health.state === HEALTH.NEAR_LIMIT);
    // fill-first deliberately drains an account even when it is near its limit;
    // every other strategy prefers fully available accounts first.
    const pool = s.type === 'fill-first' ? usable : (available.length ? available : near);
    const priority = (a, b) => (a.groupRank - b.groupRank) || (a.serviceRank - b.serviceRank) || (a.index - b.index);
    const done = (entry, reason) => ({
      account: entry.account,
      health: entry.health.state,
      usagePct: entry.health.usagePct,
      reason,
      ...base,
    });

    if (s.type === 'fill-first') {
      const ordered = [...pool].sort(priority);
      return done(ordered[0], 'fill-first');
    }

    if (s.type === 'quota-aware') {
      const ordered = [...pool].sort((a, b) => (a.health.usagePct - b.health.usagePct) || priority(a, b));
      return done(ordered[0], 'lowest-usage');
    }

    if (s.type === 'health-aware') {
      if (pool.length === 1) return done(pool[0], 'only-candidate');
      // Power of two choices: sample two distinct candidates, take the healthier.
      const first = Math.min(pool.length - 1, Math.floor(this.random() * pool.length));
      let second = Math.min(pool.length - 2, Math.floor(this.random() * (pool.length - 1)));
      if (second >= first) second += 1;
      const score = (e) => e.health.usagePct
        + (e.health.failures * 5)
        + (e.health.state === HEALTH.NEAR_LIMIT ? 25 : 0)
        + (e.serviceRank * 2)
        + (e.health.requestsLastHour * 0.25);
      const a = pool[first];
      const b = pool[second];
      const pick = (score(a) < score(b) || (score(a) === score(b) && priority(a, b) <= 0)) ? a : b;
      return done(pick, 'p2c');
    }

    if (s.type === 'random') {
      const pick = pool[Math.min(pool.length - 1, Math.floor(this.random() * pool.length))];
      return done(pick, 'random');
    }

    // round-robin with sticky limit, scanning forward over the original order.
    const usableIds = new Set(usable.map((e) => e.account.id));
    const poolIds = new Set(pool.map((e) => e.account.id));
    const list = (Array.isArray(accounts) ? accounts : []).filter((a) => a && usableIds.has(a.id));
    const indexOf = (id) => (Array.isArray(accounts) ? accounts : []).findIndex((a) => a && a.id === id);
    const maxSticky = Math.max(1, s.stickyLimit);
    if (this.rr.stickyId && poolIds.has(this.rr.stickyId) && this.rr.stickyCount < maxSticky) {
      const entry = pool.find((e) => e.account.id === this.rr.stickyId);
      if (entry) {
        this.rr.stickyCount += 1;
        return done(entry, 'sticky');
      }
    }
    const start = Math.max(-1, indexOf(this.rr.stickyId) >= 0 ? indexOf(this.rr.stickyId) : this.rr.index);
    const total = Array.isArray(accounts) ? accounts.length : list.length;
    for (let step = 1; step <= total; step += 1) {
      const at = ((start + step) % total + total) % total;
      const candidate = accounts[at];
      if (!candidate || !poolIds.has(candidate.id)) continue;
      const entry = pool.find((e) => e.account.id === candidate.id);
      if (!entry) continue;
      this.rr.index = at;
      this.rr.stickyId = candidate.id;
      this.rr.stickyCount = 1;
      return done(entry, 'round-robin');
    }
    return done(pool[0], 'fallback');
  }

  // Per-account health for the UI. Does not mutate the round-robin cursor.
  snapshot(accounts, ruleset, ctx = {}) {
    const { s, at, usable, skipped } = this._evaluate(accounts, ruleset, ctx);
    const usableIds = new Set(usable.map((e) => e.account.id));
    const healthById = new Map(usable.map((e) => [e.account.id, e.health]));
    const skipReasons = new Map(skipped.map((item) => [item.id, item.reason]));
    const rows = (Array.isArray(accounts) ? accounts : []).filter((a) => a && a.id).map((account) => {
      const health = healthById.get(account.id) || this.healthOf(account, { ...ctx, now: at, strategy: s });
      return {
        id: account.id,
        health: health.state,
        usagePct: health.usagePct,
        failures: health.failures,
        disabled: this.disabled.has(account.id),
        cooldownUntil: health.cooldownUntil || 0,
        limitResetAt: health.limitResetAt || '',
        limitPhrase: health.limitPhrase || '',
        lastUsedAt: health.lastUsedAt || 0,
        requestsLastHour: health.requestsLastHour || 0,
        pacing: skipReasons.get(account.id) === 'pacing',
        eligible: usableIds.has(account.id),
      };
    });
    return {
      rulesetId: ruleset && ruleset.id ? ruleset.id : null,
      strategy: s.type,
      stickyLimit: s.stickyLimit,
      nearLimitPct: s.nearLimitPct,
      quotaTokens: s.quotaTokens,
      quotaWindowHours: s.quotaWindowHours,
      includeGroups: [...s.includeGroups],
      preferredServices: [...s.preferredServices],
      // "available" means routable right now: not paced out either.
      available: rows.filter((r) => r.health === HEALTH.AVAILABLE && r.eligible).length,
      nearLimit: rows.filter((r) => r.health === HEALTH.NEAR_LIMIT).length,
      rateLimited: rows.filter((r) => r.health === HEALTH.RATE_LIMITED).length,
      disabled: rows.filter((r) => r.health === HEALTH.DISABLED).length,
      accounts: rows,
    };
  }
}

module.exports = { AccountRouter, strategyOf, toMs, STRATEGIES, HEALTH, DEFAULTS };
