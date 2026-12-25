'use strict';
// Provider registry and encrypted credential store (provider-credentials.json).
// Secrets stay in the main process: list() only ever returns masked values.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const F = (name, label, env, secret = false) => ({ name, label, env, secret });
const P = (id, label, group, env, baseUrl, extra = {}) => ({
  id, label, group, baseUrl, format: 'openai', auth: 'bearer', models: [],
  fields: [F('apiKey', 'API key', env, true), F('baseUrl', 'Base URL', [])],
  ...extra,
});
const A = 'Major', G = 'GPU / fast inference', E = 'Aggregators & enterprise', L = 'Local & custom';

const PROVIDERS = [
  P('anthropic', 'Anthropic / Claude', A, ['ANTHROPIC_API_KEY'], 'https://api.anthropic.com/v1', { format: 'anthropic', auth: 'x-api-key' }),
  P('openai', 'OpenAI', A, ['OPENAI_API_KEY'], 'https://api.openai.com/v1'),
  P('gemini', 'Google Gemini', A, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], 'https://generativelanguage.googleapis.com/v1beta/openai'),
  P('deepseek', 'DeepSeek', A, ['DEEPSEEK_API_KEY'], 'https://api.deepseek.com/v1'),
  P('xai', 'xAI / Grok', A, ['XAI_API_KEY'], 'https://api.x.ai/v1'),
  P('mistral', 'Mistral AI', A, ['MISTRAL_API_KEY'], 'https://api.mistral.ai/v1'),
  P('cohere', 'Cohere', A, ['COHERE_API_KEY'], 'https://api.cohere.ai/compatibility/v1'),
  P('perplexity', 'Perplexity', A, ['PERPLEXITY_API_KEY'], 'https://api.perplexity.ai', { models: ['sonar', 'sonar-pro'] }),
  P('nvidia', 'NVIDIA NIM', G, ['NVIDIA_API_KEY'], 'https://integrate.api.nvidia.com/v1'),
  P('groq', 'Groq', G, ['GROQ_API_KEY'], 'https://api.groq.com/openai/v1'),
  P('cerebras', 'Cerebras', G, ['CEREBRAS_API_KEY'], 'https://api.cerebras.ai/v1'),
  P('together', 'Together AI', G, ['TOGETHER_API_KEY'], 'https://api.together.xyz/v1'),
  P('fireworks', 'Fireworks AI', G, ['FIREWORKS_API_KEY'], 'https://api.fireworks.ai/inference/v1'),
  P('deepinfra', 'DeepInfra', G, ['DEEPINFRA_API_KEY'], 'https://api.deepinfra.com/v1/openai'),
  P('sambanova', 'SambaNova', G, ['SAMBANOVA_API_KEY'], 'https://api.sambanova.ai/v1'),
  P('replicate', 'Replicate', G, ['REPLICATE_API_TOKEN'], '', { storeOnly: true }),
  P('huggingface', 'Hugging Face', G, ['HF_TOKEN', 'HUGGINGFACE_API_KEY'], 'https://router.huggingface.co/v1'),
  P('openrouter', 'OpenRouter', E, ['OPENROUTER_API_KEY'], 'https://openrouter.ai/api/v1'),
  P('azure', 'Azure OpenAI', E, [], '', {
    auth: 'api-key',
    fields: [F('apiKey', 'API key', ['AZURE_OPENAI_API_KEY'], true), F('endpoint', 'Endpoint', ['AZURE_OPENAI_ENDPOINT']), F('deployment', 'Deployment', ['AZURE_OPENAI_DEPLOYMENT'])],
  }),
  P('bedrock', 'AWS Bedrock', E, [], '', {
    storeOnly: true,
    fields: [F('accessKey', 'Access key ID', ['AWS_ACCESS_KEY_ID'], true), F('secretKey', 'Secret access key', ['AWS_SECRET_ACCESS_KEY'], true), F('region', 'Region', ['AWS_REGION', 'AWS_DEFAULT_REGION'])],
  }),
  P('vertex', 'Google Vertex AI', E, [], '', {
    storeOnly: true,
    fields: [F('serviceAccount', 'Service account JSON', ['GOOGLE_APPLICATION_CREDENTIALS'], true), F('projectId', 'Project ID', ['GOOGLE_CLOUD_PROJECT'])],
  }),
  P('ollama', 'Ollama', L, [], 'http://localhost:11434/v1', { keyOptional: true }),
  P('lmstudio', 'LM Studio', L, [], 'http://localhost:1234/v1', { keyOptional: true }),
];

const CUSTOM = (id, label) => P(id, label, L, [], '', {
  keyOptional: true, custom: true,
  fields: [F('label', 'Name', []), F('baseUrl', 'Base URL', []), F('apiKey', 'API key', [], true),
    F('headers', 'Custom headers (JSON)', [], true), F('models', 'Models (comma separated)', [])],
});

const mask = (value) => (value.length > 8 ? `••••${value.slice(-4)}` : '••••');

function createStore({ dir, safeStorage, env = process.env, onUsage = () => {} }) {
  const file = () => path.join(dir(), 'provider-credentials.json');

  function read() {
    try {
      return JSON.parse(fs.readFileSync(file(), 'utf8')).providers || {};
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      // Never overwrite a file we cannot parse.
      throw new Error(`Cannot read provider-credentials.json: ${error.message}`);
    }
  }
  function write(providers) {
    fs.mkdirSync(dir(), { recursive: true });
    const tmp = `${file()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, providers }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file());
  }
  const canSeal = () => { try { return safeStorage.isEncryptionAvailable(); } catch { return false; } };
  const seal = (values) => (canSeal()
    ? { sealed: safeStorage.encryptString(JSON.stringify(values)).toString('base64') }
    : { plain: values });
  function open(entry) {
    if (!entry) return {};
    if (entry.plain) return { ...entry.plain };
    try { return JSON.parse(safeStorage.decryptString(Buffer.from(entry.sealed, 'base64'))); } catch { return {}; }
  }

  const definition = (id, all) => PROVIDERS.find((p) => p.id === id)
    || (/^custom-[a-f0-9]{8}$/.test(id) && all[id] ? CUSTOM(id, open(all[id]).label || 'Custom endpoint') : null);

  // Saved values win, field by field; environment variables fill the gaps.
  function values(def, entry) {
    const saved = open(entry);
    const out = {}, source = {};
    for (const field of def.fields) {
      const envName = field.env.find((name) => env[name]);
      if (saved[field.name]) { out[field.name] = saved[field.name]; source[field.name] = 'saved'; }
      else if (envName) { out[field.name] = env[envName]; source[field.name] = envName; }
    }
    return { out, source };
  }

  function describe(def, entry) {
    const { out, source } = values(def, entry);
    const main = def.fields.find((f) => f.secret && f.name !== 'headers');
    const needs = def.fields.filter((f) => (f.secret && !def.keyOptional) || ['endpoint', 'deployment', 'region', 'projectId'].includes(f.name));
    const configured = def.custom ? Boolean(out.baseUrl)
      : def.keyOptional ? Boolean(entry)
        : needs.every((f) => out[f.name]);
    return {
      id: def.id, label: def.label, group: def.group, custom: Boolean(def.custom), storeOnly: Boolean(def.storeOnly),
      defaultBaseUrl: def.baseUrl, configured, saved: Boolean(entry), source: source[main.name] || '',
      fields: def.fields.map((f) => ({
        name: f.name, label: f.label, env: f.env, secret: f.secret,
        value: f.secret ? '' : (out[f.name] || ''),
        masked: f.secret && out[f.name] ? mask(out[f.name]) : '',
      })),
      models: entry?.models?.length ? entry.models
        : (out.models ? out.models.split(',').map((m) => m.trim()).filter(Boolean) : (out.deployment ? [out.deployment] : def.models)),
      test: entry?.test || null,
    };
  }

  function list() {
    const all = read();
    const defs = [...PROVIDERS, ...Object.keys(all).filter((id) => id.startsWith('custom-')).map((id) => definition(id, all))];
    return { encrypted: canSeal(), providers: defs.filter(Boolean).map((d) => describe(d, all[d.id])) };
  }

  // Blank fields keep the stored value, so a key can be rotated on its own.
  function save(id, input) {
    const all = read();
    const realId = id === 'new-custom' ? `custom-${crypto.randomBytes(4).toString('hex')}` : id;
    const def = id === 'new-custom' ? CUSTOM(realId, 'Custom endpoint') : definition(realId, all);
    if (!def) throw new Error('Unknown provider');
    const next = open(all[realId]);
    for (const field of def.fields) {
      const value = typeof input?.[field.name] === 'string' ? input[field.name].trim().slice(0, 20000) : '';
      if (value) next[field.name] = value;
    }
    for (const url of [next.baseUrl, next.endpoint]) {
      if (url && !/^https?:\/\/[^\s]+$/i.test(url)) throw new Error('URLs must start with http:// or https://');
    }
    if (def.custom && !next.baseUrl) throw new Error('A base URL is required');
    if (next.headers) {
      let parsed;
      try { parsed = JSON.parse(next.headers); } catch { parsed = null; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Custom headers must be a JSON object');
    }
    all[realId] = seal(next);
    write(all);
    return realId;
  }

  function remove(id) {
    const all = read();
    delete all[id];
    write(all);
  }

  function request(id) {
    const all = read();
    const def = definition(id, all);
    if (!def) throw new Error('Provider no longer exists');
    if (def.storeOnly) throw new Error(`${def.label} keys are stored, but requests are not supported yet`);
    const info = describe(def, all[id]);
    const { out } = values(def, all[id]);
    if (!info.configured && !def.keyOptional) throw new Error(`${def.label} is not configured`);
    let base = (out.baseUrl || def.baseUrl).replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/i, '');
    if (id === 'azure') base = `${out.endpoint.replace(/\/+$/, '')}/openai/v1`;
    const headers = { 'Content-Type': 'application/json' };
    for (const [name, value] of Object.entries(out.headers ? JSON.parse(out.headers) : {})) {
      if (/^[a-z0-9-]+$/i.test(name) && !/^(host|content-length)$/i.test(name)) headers[name] = String(value);
    }
    if (out.apiKey) {
      if (def.auth === 'bearer') headers.Authorization = `Bearer ${out.apiKey}`;
      else headers[def.auth] = out.apiKey;
    }
    if (def.format === 'anthropic') headers['anthropic-version'] = '2023-06-01';
    return { id, base, headers, format: def.format, models: info.models, secret: out.apiKey || '' };
  }

  function annotate(id, patch) {
    const all = read();
    all[id] = { ...(all[id] || seal({})), ...patch };
    write(all);
  }

  async function call(req, suffix, body) {
    const response = await fetch(`${req.base}${suffix}`, {
      method: body ? 'POST' : 'GET', headers: req.headers, signal: AbortSignal.timeout(30000),
      redirect: 'error', ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    if (!response.ok) {
      const clean = req.secret ? text.split(req.secret).join('••••') : text;
      throw new Error(`${response.status}: ${clean.slice(0, 200)}`);
    }
    return JSON.parse(text);
  }

  async function fetchModels(id) {
    const data = await call(request(id), '/models');
    const models = (data.data || data.models || []).map((m) => m.id || m.name).filter(Boolean).slice(0, 1000);
    if (!models.length) throw new Error('The provider returned no models');
    annotate(id, { models });
    return models;
  }

  // A real completion, because several /models endpoints are public and prove nothing about the key.
  async function test(id, model) {
    let result;
    try {
      if (!model) throw new Error('Pick or type a model first');
      const req = request(id);
      const messages = [{ role: 'user', content: 'Reply with OK.' }];
      const reply = req.format === 'anthropic'
        ? await call(req, '/messages', { model, messages, max_tokens: 5 })
        : await call(req, '/chat/completions', { model, messages });
      onUsage({ provider: id, model, usage: reply?.usage });
      result = { ok: true, message: `Connected (${model})` };
    } catch (error) {
      result = { ok: false, message: error.message };
    }
    annotate(id, { test: { ...result, at: new Date().toISOString() } });
    return result;
  }

  return { list, save, remove, request, fetchModels, test };
}

module.exports = { createStore, PROVIDERS };
