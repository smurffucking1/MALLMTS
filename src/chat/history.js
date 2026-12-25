'use strict';
// Persistent API chat history (chat-history.json).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const UNTITLED = 'New chat';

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

  createSession({ workspace = 'default', title = UNTITLED } = {}) {
    const session = { id: crypto.randomUUID(), workspace, title, createdAt: new Date().toISOString(), messages: [] };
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

  search(query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return this.sessions;
    return this.sessions.filter((s) => s.title.toLowerCase().includes(needle)
      || s.messages.some((m) => m.content.toLowerCase().includes(needle)));
  }

  byWorkspace(ws) { return this.sessions.filter((s) => s.workspace === ws); }
}

module.exports = ChatHistory;
