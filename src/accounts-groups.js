'use strict';
// Account groups live beside state.json, so the saved account format is unchanged
// and older builds simply ignore them.
const fs = require('node:fs');
const path = require('node:path');

let file = null;
let groups = {}; // accountId -> group name

function configure(target) {
  file = target;
  groups = {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [id, name] of Object.entries(raw?.groups || {})) {
      if (typeof name === 'string' && name) groups[id] = name;
    }
  } catch (error) {
    // Keep an unreadable file for recovery before anything overwrites it.
    if (error.code !== 'ENOENT') try { fs.copyFileSync(file, `${file}.bak-${Date.now()}`); } catch { /* unreadable */ }
  }
}

const all = () => ({ ...groups });

// An empty name removes the accounts from their group.
function assign(ids, name) {
  const clean = String(name ?? '').trim().slice(0, 40);
  for (const id of ids) {
    if (clean) groups[id] = clean;
    else delete groups[id];
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, groups }, null, 2)}\n`);
  fs.renameSync(`${file}.tmp`, file);
  return all();
}

module.exports = { configure, all, assign };
