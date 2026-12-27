'use strict';
// Persistent chat history (chat-history.json) shared by API-key chat and the
// custom web-session chat layer. Existing session/message keys are unchanged;
// engine/account fields are additive and optional so older files keep loading.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const UNTITLED = 'New chat';
const text = (value, max = 120) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined);

class ChatHistory {
  constructor(storePath) {
    this.storePath = storePath;
    this.sessions = [];
    try {
      const data = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      if (Array.isArray(data.sessions)) this.sessions = data.sessions;
    } catch (error) {
      // Keep an unreadable file for recovery instead of overwriting it.
      if (error.code !== 'ENOENT') try { fs.renameSync(storePath, `${storePath}.corrupt-${Date.now()}`); } catch { /* ignore */ }
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ sessions: this.sessions }), { mode: 0o600 });
    fs.renameSync(tmp, this.storePath);
  }

  // Optional extra fields describe where a new chat lives (web account or API
  // provider); they are only written when supplied.
  createSession({ workspace = 'default', title = UNTITLED, engine, accountId, accountName, service, provider, model } = {}) {
    const session = {
      id: crypto.randomUUID(),
      workspace: text(workspace, 60) || 'default',
      title: text(title, 120) || UNTITLED,
      createdAt: new Date().toISOString(),
      messages: [],
    };
    if (engine === 'web' || engine === 'api') session.engine = engine;
    const extras = {
      accountId: text(accountId, 80),
      accountName: text(accountName, 120),
      service: text(service, 40),
      provider: text(provider, 80),
      model: text(model, 120),
    };
    for (const [key, value] of Object.entries(extras)) if (value) session[key] = value;
    this.sessions.unshift(session);
    this.save();
    return session;
  }

  get(id) { return this.sessions.find((s) => s.id === id) || null; }

  append(sessionId, { role, content, meta } = {}) {
    const session = this.get(sessionId);
    if (!session) throw new Error('Chat session not found');
    session.messages.push({ role, content: String(content ?? ''), ...(meta ? { meta } : {}) });
    if (session.title === UNTITLED && role === 'user') session.title = String(content).trim().replace(/\s+/g, ' ').slice(0, 60) || UNTITLED;
    this.save();
    return session;
  }

  all() { return this.sessions; }

  // Matches titles, message text and string metadata (account name, provider,
  // model) so chats can be found by the account or model they used.
  search(query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return this.sessions;
    return this.sessions.filter((s) => String(s.title || '').toLowerCase().includes(needle)
      || (s.workspace && s.workspace !== 'default' && String(s.workspace).toLowerCase().includes(needle))
      || s.messages.some((m) => String(m.content || '').toLowerCase().includes(needle)
        || Object.values(m.meta || {}).some((value) => typeof value === 'string' && value.toLowerCase().includes(needle))));
  }

  byWorkspace(ws) { return this.sessions.filter((s) => s.workspace === ws); }
}

module.exports = ChatHistory;
