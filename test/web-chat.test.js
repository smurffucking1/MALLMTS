'use strict';
// Unit tests for the custom web-session chat layer's pure helpers: the turn
// loop that reads replies out of a provider page and the chat history store.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebChatTurn, findNewAssistantText } = require('../src/chat/web-session');
const ChatHistory = require('../src/chat/history');

function turnHarness({ baseline = [], snapshots = [], streaming = [], cancelledAfter = Infinity, submitResult = { ok: true }, options = {} } = {}) {
  let clock = 0;
  let reads = 0;
  let streams = 0;
  let submits = 0;
  const statuses = [];
  const texts = [];
  const turn = new WebChatTurn({
    readMessages: async () => {
      if (submits === 0) return baseline;
      const index = Math.min(reads, snapshots.length - 1);
      reads += 1;
      return index >= 0 ? snapshots[index] : [];
    },
    isStreaming: async () => {
      if (submits === 0) return false;
      const value = streaming[Math.min(streams, streaming.length - 1)];
      streams += 1;
      return Boolean(value);
    },
    submit: async () => { submits += 1; return submitResult; },
    isCancelled: () => reads >= cancelledAfter,
    onStatus: (name) => statuses.push(name),
    onText: (text) => texts.push(text),
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    pollMs: 10,
    quietMs: 30,
    stopGraceMs: 10,
    silentMs: 400,
    timeoutMs: 2000,
    ...options,
  });
  return { turn, statuses, texts, submitCount: () => submits };
}

test('findNewAssistantText returns only replies that are new since the baseline', () => {
  const user = { role: 'user', text: 'Hi' };
  assert.equal(findNewAssistantText([], []), null);
  assert.equal(findNewAssistantText([user], [user, { role: 'assistant', text: 'Hello' }]), 'Hello');
  assert.equal(findNewAssistantText(
    [user, { role: 'assistant', text: 'First' }],
    [user, { role: 'assistant', text: 'First' }, user, { role: 'assistant', text: 'Second' }],
  ), 'Second');
  // A repeated identical reply counts as new; the baseline copies are consumed in order.
  assert.equal(findNewAssistantText(
    [{ role: 'assistant', text: 'Same' }],
    [{ role: 'assistant', text: 'Same' }, { role: 'assistant', text: 'Same' }],
  ), 'Same');
  // A streaming node that grew in place.
  assert.equal(findNewAssistantText(
    [{ role: 'assistant', text: 'Hel' }],
    [{ role: 'assistant', text: 'Hello there' }],
  ), 'Hello there');
  // Unchanged conversation, or a brand-new conversation with no assistant yet.
  assert.equal(findNewAssistantText([{ role: 'assistant', text: 'Hi' }], [{ role: 'assistant', text: 'Hi' }]), null);
  assert.equal(findNewAssistantText([{ role: 'assistant', text: 'Old' }], [user]), null);
  // Empty / non-assistant entries are ignored.
  assert.equal(findNewAssistantText([], [{ role: 'page', text: 'Loading' }, { role: 'assistant', text: '   ' }]), null);
});

test('WebChatTurn streams a reply, polls until it settles and reports statuses', async () => {
  const baseline = [{ role: 'user', text: 'Hi' }];
  const harness = turnHarness({
    baseline,
    snapshots: [
      [...baseline],
      [...baseline, { role: 'assistant', text: 'Hel' }],
      [...baseline, { role: 'assistant', text: 'Hello' }],
      [...baseline, { role: 'assistant', text: 'Hello' }],
      [...baseline, { role: 'assistant', text: 'Hello' }],
    ],
    streaming: [true, true, true, false, false],
  });
  const result = await harness.turn.run();
  assert.deepEqual(result, { ok: true, text: 'Hello' });
  assert.equal(harness.submitCount(), 1);
  assert.deepEqual(harness.texts, ['Hel', 'Hello']);
  assert.deepEqual(harness.statuses, ['preparing', 'sending', 'waiting', 'streaming']);
});

test('WebChatTurn reports an error when the stop control vanishes without a reply', async () => {
  const harness = turnHarness({
    baseline: [{ role: 'user', text: 'Hi' }],
    snapshots: [[{ role: 'user', text: 'Hi' }]],
    streaming: [true, true, false, false],
  });
  const result = await harness.turn.run();
  assert.equal(result.ok, false);
  assert.equal(result.text, '');
  assert.match(result.error, /without a visible reply/);
});

test('WebChatTurn stops when cancelled and keeps partial text', async () => {
  const baseline = [{ role: 'user', text: 'Hi' }];
  const harness = turnHarness({
    baseline,
    snapshots: [
      [...baseline, { role: 'assistant', text: 'Par' }],
      [...baseline, { role: 'assistant', text: 'Partial' }],
      [...baseline, { role: 'assistant', text: 'Partial' }],
    ],
    streaming: [true, true, true, true],
    cancelledAfter: 2,
  });
  const result = await harness.turn.run();
  assert.equal(result.ok, false);
  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'stopped');
  assert.ok(['Par', 'Partial'].includes(result.text));
});

test('WebChatTurn times out with partial text when the site never stops streaming', async () => {
  const baseline = [{ role: 'user', text: 'Hi' }];
  const harness = turnHarness({
    baseline,
    snapshots: [[...baseline, { role: 'assistant', text: 'Partial answer' }]],
    streaming: [true],
    options: { timeoutMs: 50, quietMs: 1000 },
  });
  const result = await harness.turn.run();
  assert.equal(result.ok, false);
  assert.equal(result.interrupted, true);
  assert.equal(result.reason, 'timeout');
  assert.equal(result.text, 'Partial answer');
  assert.equal(result.error, '');
});

test('WebChatTurn times out quietly when nothing ever appears and honours submit failures', async () => {
  const silent = turnHarness({
    baseline: [],
    snapshots: [[]],
    streaming: [false],
    options: { silentMs: 40 },
  });
  const timedOut = await silent.turn.run();
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.interrupted, true);
  assert.equal(timedOut.reason, 'timeout');
  assert.match(timedOut.error, /Timed out/);

  const failedSubmit = turnHarness({ submitResult: { ok: false, error: 'Chat box missing' } });
  const failed = await failedSubmit.turn.run();
  assert.deepEqual(failed, { ok: false, text: '', error: 'Chat box missing' });
});

test('WebChatTurn ends with limit when the page shows a usage-limit notice outside the messages', async () => {
  let probes = 0;
  const harness = turnHarness({
    baseline: [{ role: 'user', text: 'Hi' }],
    snapshots: [[{ role: 'user', text: 'Hi' }]],
    streaming: [false],
    options: {
      noticeEveryMs: 10,
      silentMs: 1000,
      probeNotice: async () => { probes += 1; return probes >= 3 ? 'You have reached your usage limit' : ''; },
    },
  });
  const result = await harness.turn.run();
  assert.equal(result.ok, false);
  assert.equal(result.limit, true);
  assert.match(result.text, /usage limit/);
  assert.equal(probes, 3);
});

test('ChatHistory keeps older files working and stores optional web-session metadata', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mallmts-chat-'));
  const store = path.join(dir, 'chat-history.json');
  const legacy = {
    sessions: [{
      id: 'legacy-1', workspace: 'default', title: 'Old chat', createdAt: '2026-01-01T00:00:00.000Z',
      messages: [
        { role: 'user', content: 'Hello legacy' },
        { role: 'assistant', content: 'Hi', meta: { provider: 'deepseek', model: 'deepseek-chat' } },
      ],
    }],
  };
  fs.writeFileSync(store, JSON.stringify(legacy));

  const history = new ChatHistory(store);
  assert.equal(history.all().length, 1);
  assert.equal(history.get('legacy-1').title, 'Old chat');
  history.append('legacy-1', { role: 'user', content: 'Another question' });
  assert.equal(history.get('legacy-1').messages.length, 3);
  assert.equal(history.get('legacy-1').title, 'Old chat');

  const web = history.createSession({
    engine: 'web', accountId: 'acc-1', accountName: 'Work Claude', service: 'claude', model: 'site default', unknownKey: 'ignored',
  });
  assert.equal(web.engine, 'web');
  assert.equal(web.accountId, 'acc-1');
  assert.equal(web.accountName, 'Work Claude');
  assert.equal(web.title, 'New chat');
  assert.equal('unknownKey' in web, false);
  history.append(web.id, { role: 'user', content: 'Summarise the release notes' });
  history.append(web.id, { role: 'status', content: 'Switched to Smoke B (Claude) — it hit its usage limit.' });
  history.append(web.id, {
    role: 'assistant', content: 'Here you go',
    meta: { engine: 'web', provider: 'claude', accountId: 'acc-1', accountName: 'Work Claude' },
  });
  assert.equal(history.get(web.id).title, 'Summarise the release notes');

  // Search matches account metadata and message text, not just titles.
  assert.deepEqual(history.search('work claude').map((s) => s.id), [web.id]);
  assert.deepEqual(history.search('legacy').map((s) => s.id), ['legacy-1']);
  assert.equal(history.search('').length, 2);

  // Persistence round-trip keeps the legacy and web sessions intact.
  const reloaded = new ChatHistory(store);
  assert.equal(reloaded.get('legacy-1').messages.length, 3);
  const restored = reloaded.get(web.id);
  assert.equal(restored.engine, 'web');
  assert.equal(restored.messages[1].role, 'status');
  assert.equal(restored.messages[2].meta.accountName, 'Work Claude');

  // Workspaces group and search too (non-default names only).
  const wsSession = history.createSession({ workspace: 'Project X', engine: 'api', provider: 'deepseek' });
  assert.deepEqual(history.search('project x').map((s) => s.id), [wsSession.id]);
  assert.equal(history.byWorkspace('Project X').length, 1);
  assert.equal(history.byWorkspace('Project X')[0].workspace, 'Project X');
  fs.rmSync(dir, { recursive: true, force: true });
});
