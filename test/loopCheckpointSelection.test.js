import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileStore } from '../src/fileStore.js';
import { LoopCheckpoints } from '../src/turn/loopCheckpoints.js';

const thread = { id: 'thread', sessionId: 'original' };
const sourceClientId = 'source';
const rollover = { sourceClientId, requireFresh: true, retain: true };
const pattern = { selector: 'glob', filename: 'HANDOFF_v*.*' };
const reply = (id, ...names) => ({ id, role: 'assistant',
  historyFiles: names.map(name => ({ name, url: 'sandbox:/mnt/data/' + name })) });
const history = (...messages) => ({ status: 'available', source: 'conversation-record', conversationId: thread.sessionId, messages });

function fixture(record, fileStore) {
  const turn = { id: 'turn', status: 'completed', threadId: thread.id, output: { artifacts: [],
    response: { sourceClientId, session: { id: thread.sessionId }, messageId: 'current', turnKey: 'assistant:current' } } };
  const reads = [];
  const downloads = [];
  const bridge = {
    health: () => ({ clients: [{ id: sourceClientId, session: { id: thread.sessionId }, ready: true }] }),
    async readConversationHistory(sessionId, options) {
      reads.push({ sessionId, ...options });
      return record;
    },
    async fetchArtifact(id, options) {
      const owner = options.expectedArtifact;
      downloads.push(owner);
      options.validateDispatch(sourceClientId);
      return fileStore.putArtifact({ artifactId: id, name: owner.name, content: 'verified bytes' });
    },
  };
  const checkpoints = new LoopCheckpoints({ bridge, fileStore,
    files: { threadHistory: async () => ({ thread, turns: [turn], items: [] }) },
    metadataStore: { getThread: async () => thread }, turnManager: { getTurn: async () => turn },
  });
  return { turn, reads, downloads, select: (options, rule = pattern) => checkpoints.select(thread.id, rule, options) };
}

test('a strict checkpoint mismatch names the rule and bounded examples from the latest eligible reply', async () => {
  const { select, downloads } = fixture(history(
    reply('old', 'WORK_v1.tar.xz'), reply('current', 'WORK_v2.tar.xz', 'a.csv', 'b.csv', 'c.csv'),
    reply('unsafe', '../outside.zip'), { ...reply('draft', 'HANDOFF_v3.tar.xz'), status: 'in_progress' },
    { ...reply('upload', 'HANDOFF_v4.tar.xz'), role: 'user' },
  ));
  for (const rule of [pattern, { selector: 'exact', filename: 'HANDOFF_v2.tar.xz' }]) {
    const result = await select(rollover, rule);
    assert.equal(result.state, 'none');
    assert.equal(result.code, 'CHECKPOINT_NAME_MISMATCH');
    assert.ok(result.message.includes(rule.filename));
    assert.ok(result.message.includes('WORK_v2.tar.xz'));
    assert.doesNotMatch(result.message, /WORK_v1|c\.csv|outside|HANDOFF_v[34]/);
  }
  assert.deepEqual(downloads, []);
});

test('only an eligible local candidate on the current branch can explain a mismatch', async () => {
  const record = history(reply('current'));
  const { select, turn, downloads } = fixture(record);
  const local = { id: 'local', name: 'WORK_v2.tar.xz', kind: 'file', phase: 'READY', requestId: turn.id,
    sourceClientId, sourceTurnKey: turn.output.response.turnKey };
  turn.output.artifacts = [local, { ...local, name: 'HANDOFF_v1.zip', requestId: 'foreign' }];
  const result = await select(rollover);
  assert.equal(result.code, 'CHECKPOINT_NAME_MISMATCH');
  assert.ok(result.message.includes(local.name));
  assert.ok(!result.message.includes('HANDOFF_v1.zip'));
  record.messages = [reply('other')];
  const empty = await select(rollover);
  assert.equal(empty.state, 'none');
  assert.equal(empty.code, undefined);
  assert.match(empty.message, /No eligible checkpoint matched/);
  assert.ok(!empty.message.includes(local.name));
  assert.deepEqual(downloads, []);
});

test('a failed source refresh without a saved match is distinct from an empty history', async () => {
  const rateLimit = { source: 'chatgpt', retryAt: Date.now() + 30_000 };
  const record = { status: 'available', source: 'visible-dom', partial: true, messages: [], rateLimit };
  const { select, turn, downloads } = fixture(record);
  const unavailable = await select(rollover);
  assert.equal(unavailable.state, 'invalid');
  assert.equal(unavailable.code, 'CHECKPOINT_HISTORY_UNAVAILABLE');
  assert.deepEqual(unavailable.rateLimit, rateLimit);
  const local = { id: 'local', name: 'HANDOFF_v2.tar.xz', kind: 'file', phase: 'READY', requestId: turn.id,
    sourceClientId, sourceTurnKey: turn.output.response.turnKey };
  turn.output.artifacts.push(local);
  const preview = await select({ ...rollover, preview: true });
  assert.equal(preview.file.artifactId, local.id);
  assert.deepEqual(downloads, []);
});

test('a non-retained progress check verifies history bytes only for the exact completed reply', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-progress-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const store = new FileStore(root);
  const record = history(reply('old', 'HANDOFF_v1.tar.xz'), reply('current', 'WORK_v2.tar.xz'), reply('newer', 'HANDOFF_v3.tar.xz'));
  const { select, turn, reads, downloads } = fixture(record, store);
  const progress = { turnId: turn.id, sourceClientId, retain: false };
  await select({ ...progress, sourceClientId: 'wrong-tab' });
  assert.equal(reads.length, 0);
  const mismatch = await select(progress);
  assert.equal(mismatch.code, 'CHECKPOINT_NAME_MISMATCH');
  assert.ok(mismatch.message.includes('WORK_v2.tar.xz'));
  assert.doesNotMatch(mismatch.message, /HANDOFF_v[13]/);
  assert.deepEqual(downloads, []);
  record.messages[1] = reply('current', 'HANDOFF_v2.tar.xz');
  const verified = await select(progress);
  assert.equal(verified.state, 'matched', verified.message);
  assert.equal(verified.file.name, 'HANDOFF_v2.tar.xz');
  assert.equal(verified.progressDigest, 'file:' + verified.file.sha256);
  assert.deepEqual(downloads.map(owner => owner.historySource), [{ sessionId: thread.sessionId, messageId: 'current' }]);
  assert.ok(reads.every(read => read.sessionId === thread.sessionId && read.requireCurrentSession && read.sourceClientId === sourceClientId));
  assert.deepEqual(await store.listFiles(), []);
});
