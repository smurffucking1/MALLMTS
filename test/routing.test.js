'use strict';
// Plain `node --test` coverage for the pure modules: routing engine,
// ruleset validation and the usage tracker. No Electron needed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { AccountRouter, strategyOf, toMs, STRATEGIES, HEALTH } = require('../src/routing/engine');
const rulesets = require('../src/rulesets/loader');
const UsageTracker = require('../src/usage/tracker');

const A = { id: 'a', name: 'Alpha', service: 'claude' };
const B = { id: 'b', name: 'Beta', service: 'deepseek' };
const C = { id: 'c', name: 'Gamma', service: 'claude' };
const D = { id: 'd', name: 'Delta', service: 'chatgpt' };
const accounts = [A, B, C, D];

const ruleset = (strategy, extra = {}) => ({
  version: '1.0.0',
  id: 'test',
  strategy: typeof strategy === 'string' ? { type: strategy } : strategy,
  providers: [{ provider: 'openai', models: ['gpt-4o-mini'] }],
  ...extra,
});

test('strategyOf normalises strings, objects and defaults', () => {
  assert.equal(strategyOf(ruleset('round-robin')).type, 'round-robin');
  const s = strategyOf(ruleset({ type: 'bogus' }));
  assert.equal(s.type, 'fill-first');
  assert.equal(s.stickyLimit, 1);
  assert.equal(s.nearLimitPct, 85);
  assert.equal(s.failureThreshold, 3);
  assert.equal(s.baseCooldownMs, 60000);
  const custom = strategyOf(ruleset({
    type: 'random',
    stickyLimit: 4,
    healthThresholds: { nearLimitPct: 70, cooldownSeconds: 5, failureThreshold: 2 },
    pacing: { requestsPerMinute: 10, minIntervalMs: 500 },
  }));
  assert.equal(custom.type, 'random');
  assert.equal(custom.stickyLimit, 4);
  assert.equal(custom.nearLimitPct, 70);
  assert.equal(custom.baseCooldownMs, 5000);
  assert.equal(custom.failureThreshold, 2);
  assert.equal(custom.requestsPerMinute, 10);
  assert.equal(custom.minIntervalMs, 500);
  for (const type of STRATEGIES) assert.equal(strategyOf(ruleset(type)).type, type);
  assert.ok(toMs('2026-01-01T00:00:00.000Z') > 0);
  assert.equal(toMs('not a date'), 0);
});

test('fill-first drains the first eligible account, then falls through', () => {
  let now = 1_000_000;
  const router = new AccountRouter({ now: () => now });
  const rs = ruleset('fill-first');
  assert.equal(router.select(accounts, rs).account.id, 'a');
  assert.equal(router.select(accounts, rs).account.id, 'a');
  router.noteLimit('a', { phrase: 'limit', resetAt: new Date(now + 3600000).toISOString() });
  assert.equal(router.select(accounts, rs).account.id, 'b');
  router.setDisabled('b', true);
  assert.equal(router.select(accounts, rs).account.id, 'c');
  assert.deepEqual(router.select(accounts, rs, { exclude: ['a', 'b', 'c'] }).account.id, 'd');
  const none = router.select(accounts, rs, { exclude: ['a', 'b', 'c', 'd'] });
  assert.equal(none.account, null);
  assert.equal(none.reason, 'no-available-account');
  assert.ok(none.skipped.every((x) => x.reason === 'excluded'));
  // Without excluding the locked account the skip reasons show through.
  const skipped = router.select(accounts, rs, { exclude: ['c', 'd'] }).skipped;
  assert.equal(skipped.find((x) => x.id === 'a').reason, 'rate-limited');
  assert.equal(skipped.find((x) => x.id === 'b').reason, 'disabled');
  now += 1;
  assert.equal(none.strategy, 'fill-first');
});

test('round-robin rotates with sticky bursts and skips locked accounts', () => {
  const router = new AccountRouter({ now: () => 5000 });
  const rs = ruleset({ type: 'round-robin', stickyLimit: 2 });
  const picks = Array.from({ length: 8 }, () => router.select(accounts, rs).account.id);
  assert.deepEqual(picks, ['a', 'a', 'b', 'b', 'c', 'c', 'd', 'd']);
  router.noteLimit('c', { phrase: 'limit', resetAt: new Date(9000000).toISOString() });
  const after = Array.from({ length: 4 }, () => router.select(accounts, rs).account.id);
  assert.ok(!after.includes('c'), `locked account picked: ${after}`);

  const fast = new AccountRouter({ now: () => 5000 });
  const rs0 = ruleset({ type: 'round-robin', stickyLimit: 0 });
  assert.deepEqual(Array.from({ length: 4 }, () => fast.select(accounts, rs0).account.id), ['a', 'b', 'c', 'd']);
});

test('health-aware samples two candidates and takes the healthier one', () => {
  let now = 5000;
  // random() = 0 -> candidates are the first two usable accounts.
  const router = new AccountRouter({ now: () => now, random: () => 0 });
  const rs = ruleset({ type: 'health-aware' }, { quota: { estimatedTokensPerAccount: 1000 } });
  const ctx = { usageTokens: { a: 900, b: 100, c: 400, d: 500 } };
  // a is near-limit (90%), so the pool is [b, c, d]. random()=0 samples b and
  // c; b has less usage (10% vs 40%): b wins even though a is first overall.
  assert.equal(router.select(accounts, rs, ctx).account.id, 'b');
  assert.equal(router.healthOf(A, { ...ctx, ruleset: rs }).state, HEALTH.NEAR_LIMIT);
  assert.equal(router.healthOf(B, { ...ctx, ruleset: rs }).state, HEALTH.AVAILABLE);
  // Failures push the score up.
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  router.noteFailure('b');
  const pick = router.select(accounts, ruleset('health-aware'), { usageTokens: { a: 0, b: 0 } });
  // a has no failures, b has 10 -> a wins.
  assert.equal(pick.account.id, 'a');
});

test('quota-aware picks the lowest local usage and prefers available over near-limit', () => {
  const router = new AccountRouter({ now: () => 5000 });
  const rs = ruleset('quota-aware', { quota: { estimatedTokensPerAccount: 1000 } });
  const pick = router.select(accounts, rs, { usageTokens: { a: 500, b: 200, c: 50, d: 900 } });
  assert.equal(pick.account.id, 'c');
  assert.equal(pick.reason, 'lowest-usage');
  assert.equal(pick.usagePct, 5);
  // With c/a/b all near-limit and d available, d wins despite higher usage.
  const pick2 = router.select(accounts, rs, { usageTokens: { a: 950, b: 950, c: 950, d: 100 } });
  assert.equal(pick2.account.id, 'd');
});

test('random strategy draws from eligible accounts using the injected rng', () => {
  let value = 0;
  const router = new AccountRouter({ now: () => 5000, random: () => value });
  const rs = ruleset('random');
  assert.equal(router.select(accounts, rs).account.id, 'a');
  value = 0.99;
  assert.equal(router.select(accounts, rs).account.id, 'd');
  value = 0.5;
  router.setDisabled('c', true);
  router.noteLimit('b', { phrase: 'limit', resetAt: new Date(60000000).toISOString() });
  assert.equal(router.select(accounts, rs).account.id, 'd');
});

test('group targeting, exclusion, service preference and ruleset groups', () => {
  const router = new AccountRouter({ now: () => 5000 });
  const groups = { a: 'work', b: 'personal', c: 'work', d: '' };
  const rs = ruleset({
    type: 'fill-first',
    groups: { include: ['work', 'team'], exclude: [] },
    preferredServices: ['deepseek'],
  });
  assert.equal(router.select(accounts, rs, { groups }).account.id, 'a');
  const only = router.select(accounts, rs, { groups: { ...groups, a: 'other' } });
  assert.equal(only.account.id, 'c');
  const none = router.select(accounts, rs, { groups: { a: 'x', b: 'y', c: 'z', d: 'w' } });
  assert.equal(none.account, null);
  assert.ok(none.skipped.every((x) => x.reason === 'group'));

  const excluded = ruleset({ type: 'fill-first', groups: { exclude: ['personal'] } });
  assert.equal(router.select(accounts, excluded, { groups }).account.id, 'a');
  router.setDisabled('a', true);
  assert.equal(router.select(accounts, excluded, { groups }).account.id, 'c');

  // Preferred service wins across accounts.
  const prefer = ruleset({ type: 'fill-first', preferredServices: ['deepseek', 'chatgpt'] });
  assert.equal(router.select(accounts, prefer).account.id, 'b');
  // groupOf callback also works.
  const byFn = router.select(accounts, rs, { groupOf: (acc) => (acc.id === 'd' ? 'work' : '') });
  assert.equal(byFn.account.id, 'd');
  assert.equal(byFn.skipped.find((x) => x.id === 'a').reason, 'group');
});

test('circuit breaker opens after consecutive failures with exponential backoff and recovers', () => {
  let now = 1_000_000;
  const router = new AccountRouter({ now: () => now });
  const rs = ruleset({
    type: 'fill-first',
    circuitBreaker: { failureThreshold: 2, baseCooldownSeconds: 10, maxCooldownSeconds: 45 },
  });
  router.noteFailure('a');
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.AVAILABLE);
  router.noteFailure('a');
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.RATE_LIMITED);
  assert.equal(router.healthOf(A, { ruleset: rs }).cooldownUntil, now + 10000);
  assert.equal(router.select(accounts, rs).account.id, 'b');

  now += 9999;
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.RATE_LIMITED);
  now += 1;
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.AVAILABLE);

  router.noteFailure('a'); // third failure: 20s
  assert.equal(router.healthOf(A, { ruleset: rs }).cooldownUntil, now + 20000);
  router.noteFailure('a'); // fourth: 40s, still under max
  assert.equal(router.healthOf(A, { ruleset: rs }).cooldownUntil, now + 40000);
  router.noteFailure('a'); // would be 80s, capped at 45s
  assert.equal(router.healthOf(A, { ruleset: rs }).cooldownUntil, now + 45000);

  router.noteSuccess('a');
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.AVAILABLE);
  assert.equal(router.healthOf(A, { ruleset: rs }).failures, 0);
});

test('pacing limits requests per minute and minimum interval', () => {
  let now = 1_000_000;
  const router = new AccountRouter({ now: () => now });
  const rpm = ruleset({ type: 'fill-first', pacing: { requestsPerMinute: 2 } });
  router.noteRequest('a', { at: now });
  router.noteRequest('a', { at: now + 1000 });
  assert.equal(router.healthOf(A, { ruleset: rpm }).state, HEALTH.AVAILABLE);
  const paced = router.select(accounts, rpm);
  assert.equal(paced.account.id, 'b');
  assert.ok(paced.skipped.some((x) => x.id === 'a' && x.reason === 'pacing'));
  now += 59_999;
  assert.equal(router.select(accounts, rpm).account.id, 'b');
  now += 1; // oldest request aged out
  assert.equal(router.select(accounts, rpm).account.id, 'a');

  const gap = ruleset({ type: 'fill-first', pacing: { minIntervalMs: 5000 } });
  router.noteRequest('a', { at: now });
  assert.equal(router.select(accounts, gap).account.id, 'b');
  now += 4999;
  assert.equal(router.select(accounts, gap).account.id, 'b');
  now += 1;
  assert.equal(router.select(accounts, gap).account.id, 'a');
});

test('usage limits lock an account until its reset time or manual clear', () => {
  let now = 2_000_000;
  const router = new AccountRouter({ now: () => now });
  const rs = ruleset('fill-first');
  const resetAt = new Date(now + 60000).toISOString();
  router.noteLimit('a', { phrase: 'weekly limit reached', resetAt });
  let health = router.healthOf(A, { ruleset: rs });
  assert.equal(health.state, HEALTH.RATE_LIMITED);
  assert.equal(health.limitResetAt, resetAt);
  assert.equal(health.limitPhrase, 'weekly limit reached');
  assert.equal(router.select(accounts, rs).account.id, 'b');
  now += 59999;
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.RATE_LIMITED);
  now += 1;
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.AVAILABLE);
  assert.equal(router.select(accounts, rs).account.id, 'a');

  // No reset time: locked until cleared.
  router.noteLimit('a', { phrase: 'usage limit' });
  now += 7 * 86400000;
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.RATE_LIMITED);
  assert.equal(router.clearLimit('a'), true);
  assert.equal(router.healthOf(A, { ruleset: rs }).state, HEALTH.AVAILABLE);
  // External limit source (existing limitedAccounts map in main.js) is honoured.
  assert.equal(router.healthOf(A, { ruleset: rs, isLimited: (id) => id === 'a' }).state, HEALTH.RATE_LIMITED);
});

test('health thresholds mark near-limit accounts and fill-first still drains them', () => {
  const router = new AccountRouter({ now: () => 5000 });
  const rs = ruleset('fill-first', { quota: { estimatedTokensPerAccount: 1000, windowHours: 24 } });
  const ctx = { usageTokens: { a: 850, b: 100 } };
  assert.equal(router.healthOf(A, { ...ctx, ruleset: rs }).state, HEALTH.NEAR_LIMIT);
  assert.equal(router.healthOf(A, { ...ctx, ruleset: rs }).usagePct, 85);
  const pick = router.select(accounts, rs, ctx);
  assert.equal(pick.account.id, 'a');
  assert.equal(pick.health, HEALTH.NEAR_LIMIT);
});

test('snapshot reports counts, per-account rows and pacing without moving round-robin', () => {
  let now = 1_000_000;
  const router = new AccountRouter({ now: () => now });
  const rs = ruleset({ type: 'round-robin', stickyLimit: 2, pacing: { requestsPerMinute: 1 } });
  router.noteLimit('a', { phrase: 'usage limit', resetAt: new Date(now + 3600000).toISOString() });
  router.setDisabled('d', true);
  router.noteRequest('c', { at: now });
  const snap = router.snapshot(accounts, rs, {});
  assert.equal(snap.strategy, 'round-robin');
  assert.equal(snap.rateLimited, 1);
  assert.equal(snap.disabled, 1);
  assert.equal(snap.available, 1); // b
  assert.equal(snap.accounts.length, 4);
  const rowA = snap.accounts.find((r) => r.id === 'a');
  assert.equal(rowA.health, HEALTH.RATE_LIMITED);
  assert.equal(rowA.eligible, false);
  const rowC = snap.accounts.find((r) => r.id === 'c');
  assert.equal(rowC.pacing, true);
  assert.equal(rowC.requestsLastHour, 1);
  // Snapshot must not advance the cursor: first real select still starts at a usable account.
  assert.equal(router.select(accounts, rs).account.id, 'b');
});

test('disabled list persists to disk and is reloaded', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mallmts-router-'));
  const file = path.join(dir, 'router-state.json');
  try {
    const one = new AccountRouter({ persistPath: file });
    one.setDisabled('b', true);
    one.setDisabled('d', true);
    one.setDisabled('d', false);
    const two = new AccountRouter({ persistPath: file });
    assert.equal(two.isDisabled('b'), true);
    assert.equal(two.isDisabled('d'), false);
    const snap = two.snapshot(accounts, ruleset('fill-first'), {});
    assert.equal(snap.accounts.find((r) => r.id === 'b').health, HEALTH.DISABLED);
    two.reset();
    assert.equal(two.select(accounts, ruleset('fill-first')).account.id, 'a');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rulesets: bundled files validate and reject malformed routing fields', () => {
  const dir = path.join(__dirname, '..', 'rulesets');
  const all = rulesets.loadAll();
  const ids = all.map((entry) => entry.id).sort();
  assert.ok(ids.includes('default') && ids.includes('economy') && ids.includes('web-rotation'), `ids: ${ids}`);
  for (const entry of all) assert.deepEqual(entry.errors, [], `${entry.id} should be valid`);
  assert.deepEqual(rulesets.validate(JSON.parse(fs.readFileSync(path.join(dir, 'web-rotation.json'), 'utf8'))), []);
  // Legacy shape: strategy with only a type stays valid.
  assert.deepEqual(rulesets.validate(ruleset('round-robin')), []);
  const bad = ruleset({
    type: 'fill-first',
    stickyLimit: 1.5,
    healthThresholds: { nearLimitPct: 0, cooldownSeconds: -1, failureThreshold: 0 },
    circuitBreaker: { failureThreshold: 0, baseCooldownSeconds: 30, maxCooldownSeconds: 10 },
    pacing: { requestsPerMinute: -1, minIntervalMs: 1.2 },
    groups: { include: 'work', exclude: [1] },
    preferredServices: 'claude',
  }, { quota: { estimatedTokensPerAccount: 0, windowHours: -2 }, handoff: { autoSwitch: 'yes', summarizer: { engine: 'cloud' } }, budget: { warnBurnRatePerMin: -1 } });
  const errors = rulesets.validate(bad);
  for (const needle of [
    'strategy.stickyLimit', 'nearLimitPct', 'cooldownSeconds', 'failureThreshold',
    'maxCooldownSeconds', 'requestsPerMinute', 'minIntervalMs', 'groups.include',
    'groups.exclude', 'preferredServices', 'estimatedTokensPerAccount', 'windowHours',
    'handoff.autoSwitch', 'summarizer.engine', 'warnBurnRatePerMin',
  ]) assert.ok(errors.some((e) => e.includes(needle)), `missing error for ${needle}: ${errors.join(' | ')}`);
  assert.ok(rulesets.validate({ ...ruleset('fill-first'), providers: [{ provider: 'x', models: ['m'], pacing: { requestsPerMinute: -3 } }] })
    .some((e) => e.includes('providers[0].pacing.requestsPerMinute')));
});

test('usage tracker aggregates overall and per account with burn rate', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mallmts-usage-'));
  const file = path.join(dir, 'usage.json');
  try {
    let now = 10_000_000;
    const realNow = Date.now;
    const tracker = new UsageTracker(file);
    const base = Date.now();
    tracker.record({ ts: base - 7200000, provider: 'openai', model: 'gpt-4o-mini', inputTokens: 1000, outputTokens: 500, costUsd: 0.01, source: 'chat' });
    tracker.record({ ts: base - 60000, provider: 'claude', model: 'web-session', accountId: 'a', inputTokens: 400, outputTokens: 100, costUsd: 0, source: 'web' });
    tracker.record({ ts: base - 30000, provider: 'deepseek', model: 'web-session', accountId: 'b', inputTokens: 200, outputTokens: 0, costUsd: 0, source: 'web' });
    tracker.record({ ts: base - 10000, provider: 'claude', model: 'web-session', accountId: 'a', inputTokens: 50, outputTokens: 250, costUsd: 0, source: 'web' });

    const all = tracker.summary();
    assert.equal(all.requests, 4);
    assert.equal(all.inputTokens, 1650);
    assert.equal(all.outputTokens, 850);
    assert.ok(Math.abs(all.costUsd - 0.01) < 1e-12);
    assert.equal(all.requestsLastHour, 3);
    assert.equal(all.tokensPerMin, 1000 / 60);

    const onlyA = tracker.summary({ accountId: 'a' });
    assert.equal(onlyA.requests, 2);
    assert.equal(onlyA.inputTokens, 450);
    assert.equal(onlyA.outputTokens, 350);
    assert.equal(onlyA.requestsLastHour, 2);
    assert.equal(onlyA.tokensPerMin, 800 / 60);

    const day = tracker.summary({ sinceMs: base - 3600000 });
    assert.equal(day.requests, 3);
    assert.equal(day.inputTokens, 650);

    const by = tracker.byAccount();
    assert.deepEqual(by.map((r) => r.accountId), ['a', 'b']);
    assert.equal(by[0].requests, 2);
    assert.equal(by[0].requestsLastHour, 2);
    assert.equal(by[0].inputTokens, 450);
    assert.equal(by[1].requests, 1);

    assert.equal(tracker.tokensSince('a', base - 60000), 800);
    assert.equal(tracker.tokensSince('a', 0), 800);
    assert.equal(tracker.tokensSince('b', 0), 200);
    assert.equal(tracker.recent({ limit: 2 }).length, 2);
    assert.equal(tracker.recent({ limit: 2 })[0].inputTokens, 50);
    assert.equal(tracker.recent({ limit: 10, accountId: 'b' }).length, 1);
    assert.equal(tracker.recent({ accountId: 'b' })[0].accountId, 'b');

    // Reload from disk keeps the events.
    const again = new UsageTracker(file);
    assert.equal(again.events.length, 4);
    assert.equal(again.summary({ accountId: 'a' }).requests, 2);
    void now; void realNow;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage tracker overview reports quota burn, burn-rate and budget warnings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mallmts-overview-'));
  const file = path.join(dir, 'usage.json');
  try {
    const tracker = new UsageTracker(file);
    const base = Date.now();
    // Account a: 300 tokens 10 min ago -> 5 tokens/min, well below quota.
    tracker.record({ ts: base - 600000, provider: 'claude', model: 'web-session', accountId: 'a', inputTokens: 200, outputTokens: 100, costUsd: 0, source: 'web' });
    // Account b: 500 tokens 30s ago -> 500 tokens/min; quota 1000 -> runs out in ~1h.
    tracker.record({ ts: base - 30000, provider: 'deepseek', model: 'web-session', accountId: 'b', inputTokens: 300, outputTokens: 200, costUsd: 0, source: 'web' });
    // Account c: 900 tokens 20 min ago -> 45 tokens/min; 90% of a 1000 quota used.
    tracker.record({ ts: base - 1200000, provider: 'chatgpt', model: 'web-session', accountId: 'c', inputTokens: 500, outputTokens: 400, costUsd: 0, source: 'web' });
    // API event in the last hour with cost: $0.6/hour = $0.01/min.
    tracker.record({ ts: base - 60000, provider: 'openai', model: 'gpt-4o-mini', inputTokens: 100, outputTokens: 50, costUsd: 0.6, source: 'chat' });

    // Generous quota and short warning horizons: nothing is burning too fast.
    // tokens/min = tokens in the last hour / 60: a = 300/60 = 5, b = 500/60,
    // c = 900/60 = 15.
    const quiet = tracker.overview({ quotaTokens: 100000, quotaWindowHours: 24, warnBurnRatePerMin: 1, warnHours: 2, criticalHours: 1, now: base });
    assert.equal(quiet.byAccount.length, 3);
    assert.equal(quiet.warnings.length, 0, JSON.stringify(quiet.warnings));
    const rowA = quiet.byAccount.find((r) => r.accountId === 'a');
    assert.equal(rowA.tokensInWindow, 300);
    assert.equal(rowA.usagePct, 0.3);
    assert.equal(rowA.hoursToExhaust, Math.round(((100000 - 300) / 5 / 60) * 10) / 10);
    const rowB = quiet.byAccount.find((r) => r.accountId === 'b');
    assert.equal(rowB.usagePct, 0.5);
    assert.equal(rowB.hoursToExhaust, Math.round(((100000 - 500) / (500 / 60) / 60) * 10) / 10);
    assert.equal(rowB.hoursToExhaust, 199);

    const loud = tracker.overview({ quotaTokens: 1000, quotaWindowHours: 24, warnBurnRatePerMin: 0.01, hardStopUsdPerDay: 0.5, now: base });
    // b: 500/1000 used, average 500/60 tokens/min -> ~1h left -> critical burn.
    // c: 90% of quota used and only ~0.1h left -> critical near-limit + fast.
    // a: 30% used, ~2.3h left -> warning (> criticalHours 2, <= warnHours 6).
    // Pool spend is $0.01/min (>= $0.01 warning) and $0.6 >= $0.5 hard stop.
    const bWarn = loud.warnings.find((w) => w.accountId === 'b');
    assert.equal(bWarn.level, 'critical');
    assert.match(bWarn.message, /Burning fast/);
    const cWarn = loud.warnings.find((w) => w.accountId === 'c');
    assert.equal(cWarn.level, 'critical');
    assert.match(cWarn.message, /Near estimated quota \(90% of the 24h window\)/);
    assert.match(cWarn.message, /burning fast/);
    const aWarn = loud.warnings.find((w) => w.accountId === 'a');
    assert.equal(aWarn.level, 'warning');
    assert.match(aWarn.message, /Burning fast.*2\.3h/);
    assert.ok(loud.warnings.some((w) => w.scope === 'pool' && w.level === 'warning' && /burn-rate warning/.test(w.message)));
    assert.ok(loud.warnings.some((w) => w.scope === 'pool' && w.level === 'critical' && /day ceiling/.test(w.message)));
    assert.equal(loud.recent.length, 4);
    assert.equal(loud.quotaTokens, 1000);

    // No quota configured: rows keep their plain aggregate fields and only
    // budget warnings can fire.
    const plain = tracker.overview({ now: base });
    assert.equal(plain.quotaTokens, 0);
    assert.equal(plain.warnings.length, 0);
    assert.equal(plain.byAccount.find((r) => r.accountId === 'b').usagePct, undefined);
    // Window excludes older events: a 1-hour window drops the 20-minute old c?
    // No: 20 minutes < 1 hour, so it stays; an event 5 hours old drops out.
    tracker.record({ ts: base - 5 * 3600000, provider: 'claude', model: 'web-session', accountId: 'a', inputTokens: 1000, outputTokens: 0, costUsd: 0, source: 'web' });
    const short = tracker.overview({ quotaTokens: 1000, quotaWindowHours: 1, now: base });
    assert.equal(short.byAccount.find((r) => r.accountId === 'a').tokensInWindow, 300);
    assert.equal(short.byAccount.find((r) => r.accountId === 'a').usagePct, 30);
    const long = tracker.overview({ quotaTokens: 1000, quotaWindowHours: 24, now: base });
    assert.equal(long.byAccount.find((r) => r.accountId === 'a').tokensInWindow, 1300);
    assert.equal(long.byAccount.find((r) => r.accountId === 'a').usagePct, 130);
    assert.ok(long.warnings.some((w) => w.accountId === 'a' && w.level === 'critical' && /used up/.test(w.message)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
