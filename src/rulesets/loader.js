'use strict';
// Loads, validates and saves the JSON rulesets in rulesets/. No dependencies.
const fs = require('node:fs');
const path = require('node:path');

const STRATEGIES = ['fill-first', 'round-robin', 'health-aware', 'quota-aware', 'random'];
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/; // ids become file names

let dir = path.join(__dirname, '..', '..', 'rulesets');
let activePath = null; // where the chosen id is remembered
let activeId = 'default';

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function configure(options = {}) {
  if (options.dir) dir = options.dir;
  if (options.activePath) {
    activePath = options.activePath;
    try { activeId = JSON.parse(fs.readFileSync(activePath, 'utf8')).id || activeId; } catch { /* first run */ }
  }
}

const nonNeg = (v) => Number.isFinite(v) && v >= 0;
const nonNegInt = (v) => Number.isInteger(v) && v >= 0;
const posInt = (v) => Number.isInteger(v) && v >= 1;
const stringList = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim());

// Optional routing-related fields on strategy. Older rulesets that only set
// `type` (and maybe stickyLimit / healthThresholds) stay valid.
function validateStrategyExtras(s, errors) {
  if (s.stickyLimit !== undefined && !nonNegInt(s.stickyLimit)) errors.push('strategy.stickyLimit must be an integer >= 0');
  if (s.healthThresholds !== undefined) {
    const t = s.healthThresholds;
    if (!isObject(t)) errors.push('strategy.healthThresholds must be an object');
    else {
      if (t.nearLimitPct !== undefined && !(Number.isFinite(t.nearLimitPct) && t.nearLimitPct > 0 && t.nearLimitPct <= 100)) errors.push('strategy.healthThresholds.nearLimitPct must be a number in (0, 100]');
      if (t.cooldownSeconds !== undefined && !nonNeg(t.cooldownSeconds)) errors.push('strategy.healthThresholds.cooldownSeconds must be a number >= 0');
      if (t.failureThreshold !== undefined && !posInt(t.failureThreshold)) errors.push('strategy.healthThresholds.failureThreshold must be an integer >= 1');
    }
  }
  if (s.circuitBreaker !== undefined) {
    const cb = s.circuitBreaker;
    if (!isObject(cb)) errors.push('strategy.circuitBreaker must be an object');
    else {
      if (cb.failureThreshold !== undefined && !posInt(cb.failureThreshold)) errors.push('strategy.circuitBreaker.failureThreshold must be an integer >= 1');
      if (cb.baseCooldownSeconds !== undefined && !nonNeg(cb.baseCooldownSeconds)) errors.push('strategy.circuitBreaker.baseCooldownSeconds must be a number >= 0');
      if (cb.maxCooldownSeconds !== undefined && !nonNeg(cb.maxCooldownSeconds)) errors.push('strategy.circuitBreaker.maxCooldownSeconds must be a number >= 0');
      if (nonNeg(cb.baseCooldownSeconds) && nonNeg(cb.maxCooldownSeconds) && cb.maxCooldownSeconds < cb.baseCooldownSeconds) {
        errors.push('strategy.circuitBreaker.maxCooldownSeconds must be >= baseCooldownSeconds');
      }
    }
  }
  if (s.pacing !== undefined) {
    const p = s.pacing;
    if (!isObject(p)) errors.push('strategy.pacing must be an object');
    else {
      if (p.requestsPerMinute !== undefined && !nonNeg(p.requestsPerMinute)) errors.push('strategy.pacing.requestsPerMinute must be a number >= 0');
      if (p.minIntervalMs !== undefined && !nonNegInt(p.minIntervalMs)) errors.push('strategy.pacing.minIntervalMs must be an integer >= 0');
    }
  }
  if (s.groups !== undefined) {
    const g = s.groups;
    if (!isObject(g)) errors.push('strategy.groups must be an object');
    else {
      for (const key of ['include', 'exclude']) {
        if (g[key] !== undefined && !stringList(g[key])) errors.push(`strategy.groups.${key} must be an array of group names`);
      }
    }
  }
  if (s.preferredServices !== undefined && !stringList(s.preferredServices)) {
    errors.push('strategy.preferredServices must be an array of website ids');
  }
}

function validate(rs) {
  if (!isObject(rs)) return ['ruleset must be a JSON object'];
  const errors = [];
  if (typeof rs.version !== 'string' || !SEMVER.test(rs.version)) errors.push('version must be semver, such as 1.0.0');
  if (typeof rs.id !== 'string' || !SAFE_ID.test(rs.id) || rs.id === 'schema') errors.push('id is required: letters, numbers, - or _ (not "schema")');
  if (!isObject(rs.strategy) || !STRATEGIES.includes(rs.strategy.type)) errors.push(`strategy.type must be one of ${STRATEGIES.join(', ')}`);
  if (isObject(rs.strategy)) validateStrategyExtras(rs.strategy, errors);
  if (rs.quota !== undefined) {
    if (!isObject(rs.quota)) errors.push('quota must be an object');
    else {
      if (rs.quota.estimatedTokensPerAccount !== undefined && !(Number.isFinite(rs.quota.estimatedTokensPerAccount) && rs.quota.estimatedTokensPerAccount > 0)) {
        errors.push('quota.estimatedTokensPerAccount must be a positive number');
      }
      if (rs.quota.windowHours !== undefined && !(Number.isFinite(rs.quota.windowHours) && rs.quota.windowHours > 0)) {
        errors.push('quota.windowHours must be a positive number');
      }
    }
  }
  if (rs.handoff !== undefined) {
    if (!isObject(rs.handoff)) errors.push('handoff must be an object');
    else {
      for (const key of ['autoSwitch', 'autoSend']) {
        if (rs.handoff[key] !== undefined && typeof rs.handoff[key] !== 'boolean') errors.push(`handoff.${key} must be true or false`);
      }
      if (rs.handoff.summarizer !== undefined) {
        const sum = rs.handoff.summarizer;
        if (!isObject(sum)) errors.push('handoff.summarizer must be an object');
        else {
          if (sum.engine !== undefined && !['web', 'api', 'local'].includes(sum.engine)) errors.push('handoff.summarizer.engine must be web, api or local');
          for (const key of ['profileId', 'model']) {
            if (sum[key] !== undefined && typeof sum[key] !== 'string') errors.push(`handoff.summarizer.${key} must be a string`);
          }
        }
      }
    }
  }
  if (rs.budget !== undefined) {
    if (!isObject(rs.budget)) errors.push('budget must be an object');
    else for (const key of ['warnBurnRatePerMin', 'hardStopUsdPerDay']) {
      if (rs.budget[key] !== undefined && !(Number.isFinite(rs.budget[key]) && rs.budget[key] >= 0)) errors.push(`budget.${key} must be a non-negative number`);
    }
  }
  const declared = new Set();
  if (!Array.isArray(rs.providers) || !rs.providers.length) errors.push('providers must be a non-empty array');
  else {
    rs.providers.forEach((p, i) => {
      if (!isObject(p) || typeof p.provider !== 'string' || !p.provider) errors.push(`providers[${i}].provider is required`);
      else declared.add(p.provider);
      if (!Array.isArray(p?.models) || !p.models.length || !p.models.every((m) => typeof m === 'string' && m)) {
        errors.push(`providers[${i}].models must be a non-empty array of model names`);
      }
      if (p?.pacing !== undefined) {
        if (!isObject(p.pacing)) errors.push(`providers[${i}].pacing must be an object`);
        else {
          if (p.pacing.requestsPerMinute !== undefined && !nonNeg(p.pacing.requestsPerMinute)) errors.push(`providers[${i}].pacing.requestsPerMinute must be a number >= 0`);
          if (p.pacing.minIntervalMs !== undefined && !nonNegInt(p.pacing.minIntervalMs)) errors.push(`providers[${i}].pacing.minIntervalMs must be an integer >= 0`);
        }
      }
    });
  }
  if (rs.fallbackOrder !== undefined) {
    if (!Array.isArray(rs.fallbackOrder)) errors.push('fallbackOrder must be an array');
    else for (const name of rs.fallbackOrder) if (!declared.has(name)) errors.push(`fallbackOrder names undeclared provider "${name}"`);
  }
  if (rs.pricing !== undefined) {
    if (!isObject(rs.pricing)) errors.push('pricing must be an object');
    else for (const [model, price] of Object.entries(rs.pricing)) {
      const ok = isObject(price) && ['inputPer1M', 'outputPer1M'].every((k) => Number.isFinite(price[k]) && price[k] >= 0);
      if (!ok) errors.push(`pricing.${model} needs non-negative inputPer1M and outputPer1M`);
    }
  }
  return errors;
}

function loadAll() {
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && n !== 'schema.json').sort(); } catch { return []; }
  const seen = new Set();
  return names.map((name) => {
    const file = path.join(dir, name);
    let ruleset = null;
    let errors;
    try {
      ruleset = JSON.parse(fs.readFileSync(file, 'utf8'));
      errors = validate(ruleset);
    } catch (error) {
      errors = [`cannot read JSON: ${error.message}`];
    }
    const id = typeof ruleset?.id === 'string' ? ruleset.id : name.slice(0, -5);
    if (seen.has(id)) errors.push(`duplicate id "${id}"`);
    seen.add(id);
    return { file, id, ruleset, valid: !errors.length, errors };
  });
}

function getActive() {
  const all = loadAll().filter((entry) => entry.valid);
  return (all.find((e) => e.id === activeId) || all.find((e) => e.id === 'default'))?.ruleset || null;
}

function setActive(id) {
  const entry = loadAll().find((e) => e.id === id && e.valid);
  if (!entry) throw new Error(`No valid ruleset with id "${id}"`);
  activeId = id;
  if (activePath) writeAtomic(activePath, { id });
  return entry.ruleset;
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function save(id, rs) {
  const errors = validate(rs);
  if (!errors.length && rs.id !== id) errors.push(`id in the JSON ("${rs.id}") does not match "${id}"`);
  if (errors.length) return { ok: false, errors };
  const existing = loadAll().find((e) => e.id === id);
  const file = existing ? existing.file : path.join(dir, `${id}.json`);
  writeAtomic(file, rs);
  return { ok: true, file };
}

function watch(cb) {
  let timer = null;
  const watcher = fs.watch(dir, () => {
    clearTimeout(timer);
    timer = setTimeout(() => cb(loadAll()), 100);
  });
  return () => { clearTimeout(timer); watcher.close(); };
}

module.exports = { configure, loadAll, validate, setActive, getActive, save, watch };
