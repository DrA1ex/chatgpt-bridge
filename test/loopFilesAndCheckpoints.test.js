import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import timers from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { config } from '../src/config.js';
import { FileStore } from '../src/fileStore.js';
import { writeZip } from '../src/zipWriter.js';
import { LoopCheckpoints } from '../src/turn/loopCheckpoints.js';
import { LoopFiles } from '../src/turn/loopFiles.js';
import { BridgeCommandRegistry } from '../src/bridge/coordinator/bridgeCommandRegistry.js';
import { BridgeOperations } from '../src/bridge/coordinator/bridgeOperations.js';
import { BrowserTabCoordinator } from '../src/bridge/coordinator/browserTabCoordinator.js';
import { PromptLoopController } from '../src/turn/promptLoopController.js';
import { PromptLoopStore } from '../src/turn/promptLoopStore.js';
import { createPromptLoopRpc } from '../src/turn/promptLoopRpc.js';
import { normalizeLoopRules } from '../src/turn/promptLoopRules.js';
import { openLoopRollover } from '../src/turn/loopRollover.js';

async function makeStore(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-files-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  return { root, fileStore: new FileStore(root) };
}

const thread = { id: 'target', sessionId: 'original', metadata: {} };
const artifact = (id, name, requestId = 'turn2') => ({ id, name, requestId, kind: 'archive',
  phase: 'READY', sourceClientId: 'source', sourceTurnKey: `${requestId}_assistant` });
const turn = (id, artifacts, status = 'completed') => ({ id, threadId: 'target', status,
  output: { artifacts, response: { session: { id: 'original' }, sourceClientId: 'source', turnKey: `${id}_assistant` } } });

test('checkpoint tests order by finished turn, fail closed on ties, and retain verified ZIP bytes', async t => {
  const { root, fileStore } = await makeStore(t);
  const zipPath = path.join(root, 'sample.zip');
  await writeZip(zipPath, [{ name: 'project/hello.txt', data: 'hello\n' }]);
  const one = artifact('one', 'sample.zip', 'turn1');
  const two = { ...artifact('two', 'Sample [2].zip'), kind: 'action', downloadActionPresent: true };
  const generic = { ...two, id: 'generic', name: 'Download archive' };
  const turns = [turn('turn3', [artifact('not-final', 'ignore.zip', 'turn3')], 'running'), turn('turn2', [two, generic]), turn('turn1', [one])];
  const stored = await fileStore.importArtifactPath({ artifactId: two.id, filePath: zipPath, name: 'Sample [2] (1).zip', mime: 'application/zip', metadata: two });
  const fetched = [];
  const operations = new BridgeOperations({ fileStore, artifacts: new Map(), sendCommand: () => assert.fail('cached verified ZIP should not touch Chrome') });
  const checkpoints = new LoopCheckpoints({
    files: { threadHistory: async () => ({ thread, turns, items: [] }) }, fileStore,
    metadataStore: { getThread: async () => thread }, turnManager: { getTurn: async id => turns.find(candidate => candidate.id === id) },
    bridge: { fetchArtifact: (id, options) => { fetched.push(id); return operations.fetchArtifact(id, options); } },
  });
  const policy = { selector: 'glob', filename: '*.zip' };
  assert.equal((await checkpoints.select('target', policy, { preview: true })).file.artifactId, 'two');
  assert.equal((await checkpoints.select('target', { selector: 'exact', filename: 'sample.zip' }, { preview: true })).file.artifactId, 'one');
  assert.equal((await checkpoints.select('target', { selector: 'exact', filename: 'Sample [2].zip' }, { preview: true })).file.artifactId, 'two');
  assert.equal((await checkpoints.select('target', { selector: 'glob', filename: '*.tar' }, { preview: true })).state, 'none');
  assert.deepEqual(fetched, []);
  assert.equal((await checkpoints.select('target', { selector: 'sole' }, { preview: true })).file.artifactId, 'two');
  turns[1].output.artifacts.push({ ...two });
  assert.equal((await checkpoints.select('target', { selector: 'sole' }, { preview: true })).file.artifactId, 'two');
  turns[1].output.artifacts.pop();
  turns[1].output.artifacts.push({ ...two, name: 'same-id.zip' });
  const conflicted = await checkpoints.select('target', { selector: 'exact', filename: two.name }, { retain: true });
  assert.equal(conflicted.state, 'ambiguous');
  assert.deepEqual(conflicted.candidates.map(file => file.name), [two.name, 'same-id.zip']);
  assert.deepEqual(fetched, []);
  turns[1].output.artifacts.pop();
  turns[1].output.artifacts.push(artifact('other', 'backup.zip'));
  assert.equal((await checkpoints.select('target', { selector: 'sole' }, { preview: true })).state, 'ambiguous');
  turns[1].output.artifacts.pop();
  turns[1].output.artifacts.push(artifact('foreign', 'foreign.zip', 'unrelated-turn'));
  const selected = await checkpoints.select('target', policy, { retain: true });
  assert.equal(selected.state, 'matched', selected.message);
  assert.equal(selected.file.name, 'Sample [2].zip');
  assert.equal(selected.file.sha256, stored.sha256);
  assert.equal((await fileStore.get(selected.file.id)).kind, 'upload');
  assert.equal((await checkpoints.select('target', policy, { retain: true })).file.id, selected.file.id);
  await writeZip(zipPath, [{ name: 'project/hello.txt', data: 'hello\n', modifiedAt: '2021-06-01T04:00:00Z' }]);
  await fileStore.importArtifactPath({ artifactId: two.id, filePath: zipPath, name: two.name, mime: 'application/zip', metadata: two });
  const repacked = await checkpoints.select('target', policy);
  assert.notEqual(repacked.file.sha256, selected.file.sha256);
  assert.equal(repacked.progressDigest, selected.progressDigest);
  await fileStore.putArtifact({ artifactId: two.id, name: two.name, content: 'new bytes', metadata: artifact(two.id, two.name, 'another-request') });
  const wrongOwner = await checkpoints.select('target', policy, { retain: true });
  assert.equal(wrongOwner.state, 'invalid');
  assert.equal(wrongOwner.code, 'ARTIFACT_OWNER_MISMATCH');
  assert.equal((await fileStore.get(selected.file.id)).sha256, stored.sha256);
});

test('checkpoint preview reads history metadata and capture requires the exact source tab', async t => {
  const { root, fileStore } = await makeStore(t);
  const entry = { id: 'imported-checkpoint', name: 'checkpoint.txt', kind: 'file', phase: 'READY', url: 'sandbox:/checkpoint.txt' };
  const stored = await fileStore.putArtifact({ artifactId: entry.id, name: entry.name, content: 'verified bytes' });
  const importedThread = { ...thread, metadata: { importedChat: true, importedHistory: { source: 'conversation-record' },
    importedMessages: [{ id: 'assistant-native', role: 'assistant', status: 'completed' }] } };
  const content = { imported: true, sourceMessageId: 'assistant-native' };
  const items = [
    { type: 'agent_message', status: 'completed', turnId: 'imported-turn', content },
    { type: 'artifact', status: 'completed', turnId: 'imported-turn', content: { ...content, artifact: entry } },
  ];
  const tab = (id, sessionId) => ({ id, ready: true, session: { id: sessionId } });
  const composer = tab('composer', 'other-conversation');
  const source = tab('source', 'original');
  let clients = [];
  let navigateBeforeDispatch = false;
  const dispatched = [];
  const metadataStore = { rootDir: root, getThread: async id => id === thread.id ? importedThread : null };
  const turnManager = { listTurns: async () => [], getItems: async () => items };
  const existingChats = { historyView: async (_, selectedItems) => ({ items: selectedItems }) };
  const bridge = {
    health: () => ({ clients }),
    async fetchArtifact(id, options) {
      assert.equal(id, entry.id);
      assert.deepEqual(options.expectedArtifact.historySource, { sessionId: 'original', messageId: 'assistant-native' });
      if (navigateBeforeDispatch) clients = [composer, tab('source', 'changed-conversation')];
      options.validateDispatch(options.historySourceClientId);
      dispatched.push(options.historySourceClientId);
      return stored;
    },
  };
  const { methods } = createPromptLoopRpc({ turnManager, fileStore, metadataStore, existingChats, bridge });
  const previewCheckpoint = methods.get('loop/checkpoint/preview');
  const params = { threadId: 'target', checkpoint: { selector: 'exact', filename: entry.name } };
  const { checkpoint: preview } = await previewCheckpoint(params);
  assert.equal(preview.state, 'matched');
  assert.equal(preview.file.name, entry.name);
  const importedZip = { ...entry, id: 'imported-archive', name: 'AoE4_Unit_Control_HANDOFF_v682_COMPACT.zip' };
  items.push({ type: 'artifact', status: 'completed', turnId: 'imported-turn', content: { ...content, artifact: importedZip } });
  for (const filename of ['AoE4*HANDOFF_*.zip\u2060', String.raw`AoE4\*HANDOFF\_\*.zip` + '\u2060']) {
    const { checkpoint: archive } = await previewCheckpoint({ ...params, verify: true,
      checkpoint: { selector: 'glob', filename, checkArchiveLimits: true } });
    assert.equal(archive.state, 'matched');
    assert.equal(archive.file?.name, importedZip.name);
    assert.equal(archive.file.sha256, undefined);
  }
  await assert.rejects(previewCheckpoint({ ...params, checkpoint: { selector: 'glob', filename: '../*.zip' } }), /Invalid checkpoint filename glob/);
  items.pop();
  const { checkpoint: legacyPreview } = await previewCheckpoint({ ...params, verify: true });
  assert.deepEqual(legacyPreview, preview);
  assert.deepEqual(dispatched, []);

  const files = new LoopFiles({ metadataStore, turnManager, existingChats });
  const automatic = new LoopCheckpoints({ files, metadataStore, turnManager, fileStore, bridge });
  clients = [composer, source, tab('second', 'original')];
  const rejected = await automatic.select(params.threadId, params.checkpoint, { sourceClientId: composer.id, retain: true });
  assert.equal(rejected.code, 'CHECKPOINT_SOURCE_CHANGED');
  const explicit = await automatic.select(params.threadId, params.checkpoint, { sourceClientId: 'second', retain: true });
  assert.equal(explicit.state, 'matched');
  assert.equal(explicit.file.sha256, stored.sha256);
  assert.ok(explicit.file.id);
  assert.deepEqual(dispatched, ['second']);
  navigateBeforeDispatch = true;
  const changed = await automatic.select(params.threadId, params.checkpoint, { sourceClientId: source.id, retain: true });
  assert.equal(changed.code, 'CHECKPOINT_SOURCE_CHANGED');
  const disconnected = await automatic.select(params.threadId, params.checkpoint, { sourceClientId: source.id, retain: true });
  assert.equal(disconnected.code, 'CHECKPOINT_SOURCE_CHANGED');
  assert.deepEqual(dispatched, ['second']);
});

test('checkpoint selection refreshes older saved matches and blocks rollover when history is unavailable', async t => {
  const { fileStore } = await makeStore(t);
  const old = artifact('old', 'handoff-v752.zip', 'turn1');
  const turns = [turn('turn1', [old])];
  const latest = { name: 'handoff-v765.tar.xz', url: 'sandbox:/mnt/data/handoff-v765.tar.xz' };
  const registered = new Map();
  const fetched = [];
  let historyStatus = 'available';
  const bridge = {
    health: () => ({ clients: [{ id: 'source', ready: true, session: { id: 'original' }, releasePending: true }] }),
    async readConversationHistory(sessionId, options) {
      assert.equal(sessionId, 'original');
      assert.equal(options.sourceClientId, 'source');
      assert.equal(options.requireCurrentSession, true);
      return { status: historyStatus, source: 'conversation-record', messages: [
        { id: 'turn1_assistant', role: 'assistant' },
        { id: 'turn2_assistant', role: 'assistant', historyFiles: [latest] },
      ] };
    },
    registerObservedArtifacts(files) { for (const file of files) registered.set(file.id, file); },
    async fetchArtifact(id, options) {
      options.validateDispatch('source');
      const { name, historySource } = registered.get(id);
      assert.deepEqual(options.expectedArtifact.historySource, historySource);
      assert.equal(historySource.messageId, 'turn2_assistant');
      fetched.push(name);
      return fileStore.putArtifact({ artifactId: id, name, mime: 'application/x-xz', content: 'checkpoint bytes' });
    },
  };
  const checkpoints = new LoopCheckpoints({ fileStore, bridge, files: { threadHistory: async () => ({ thread, turns, items: [] }) } });
  const policy = { selector: 'glob', filename: 'handoff-*.*' };
  const options = { sourceClientId: 'source', requireFresh: true };
  const preview = await checkpoints.select(thread.id, policy, { ...options, preview: true });
  assert.equal(preview.file.name, latest.name);
  assert.deepEqual(fetched, []);
  const saved = await checkpoints.select(thread.id, policy, { ...options, retain: true });
  assert.equal(saved.file.name, latest.name);
  assert.deepEqual(fetched, [latest.name]);
  turns.unshift(turn('turn2', []));
  historyStatus = 'unavailable';
  const blocked = await checkpoints.select(thread.id, policy, { ...options, retain: true });
  assert.equal(blocked.state, 'invalid');
  assert.equal(blocked.code, 'CHECKPOINT_HISTORY_UNAVAILABLE');
  assert.deepEqual(fetched, [latest.name]);
});

test('checkpoint ZIP limits are opt-in and rejected checkpoints report the actual and allowed entry counts', async t => {
  const limit = config.zipMaxEntries || 5_000;
  if (limit >= 0xffff) return t.skip('The configured limit covers the classic ZIP entry range');
  const { root, fileStore } = await makeStore(t);
  const file = path.join(root, 'handoff.zip');
  await writeZip(file, Array.from({ length: limit + 1 }, (_, index) => ({ name: `src/file-${index}.txt`, data: '' })));
  const candidate = artifact('handoff', 'handoff.zip');
  const stored = await fileStore.importArtifactPath({ artifactId: candidate.id, filePath: file, name: candidate.name,
    mime: 'application/zip', metadata: candidate });
  const turns = [turn('turn2', [candidate])];
  const checkpoints = new LoopCheckpoints({ fileStore,
    files: { threadHistory: async () => ({ thread, turns, items: [] }) },
    bridge: { fetchArtifact: async () => stored },
  });
  const { checkpoint: policy } = normalizeLoopRules({ checkpoint: { enabled: true } });
  const unrestricted = await checkpoints.select(thread.id, policy, { retain: true });
  assert.equal(unrestricted.state, 'matched', unrestricted.message);
  assert.equal(unrestricted.file.sha256, stored.sha256);
  assert.match(unrestricted.progressDigest, /^zip:[0-9a-f]{64}$/);
  const { checkpoint: strictPolicy } = normalizeLoopRules({ checkpoint: { enabled: true, checkArchiveLimits: true } });
  const limited = await checkpoints.select(thread.id, strictPolicy, { retain: true });
  assert.equal(limited.state, 'invalid');
  assert.equal(limited.code, 'ZIP_ENTRY_LIMIT_EXCEEDED');
  assert.equal(limited.message, `The ZIP contains ${(limit + 1).toLocaleString('en-US')} entries. The limit is ${limit.toLocaleString('en-US')} entries.`);
});

test('file library lists the composer project and pins selections to the listed file and history', async t => {
  const { fileStore } = await makeStore(t);
  const local = await fileStore.putUpload({ name: 'explicit.txt', content: 'hello', source: 'webui-library' });
  const privateFile = await fileStore.putUpload({ name: 'project.zip', content: 'project', source: 'local-path' });
  const authorized = ['original', 'chat-without-file'];
  const upload = { id: 'earlier', kind: 'file', name: 'past.txt', size: 3,
    historySource: { sessionId: 'original', messageId: 'native-message', attachmentIndex: 2, uploadIdentity: 'a'.repeat(64) } };
  const imported = await fileStore.putArtifact({ artifactId: upload.id, name: upload.name, content: 'old', metadata: upload });
  let messageId = upload.historySource.messageId;
  let uploadIdentity = upload.historySource.uploadIdentity;
  let includeDuplicate = false;
  let navigateBeforeDispatch = false;
  let activeSession = 'original';
  let fetchCount = 0;
  const historyUpload = sourceMessageId => ({
    type: 'user_message', status: 'completed', content: { imported: true, sourceMessageId,
      historyAttachments: [{ artifactId: upload.id, name: upload.name, size: upload.size, attachmentIndex: 2, uploadIdentity }] },
  });
  const files = new LoopFiles({ fileStore, metadataStore: { getThread: async id => {
    assert.ok(authorized.includes(id));
    return { ...thread, id, cwd: id === 'original' ? '/disposable-project' : '' };
  } }, turnManager: { listTurns: async () => [], getItems: async ({ threadId }) => threadId === 'original'
    ? [historyUpload(messageId), ...(includeDuplicate ? [historyUpload('another-message')] : [])] : [] },
  existingChats: { historyView: async (_, items) => ({ items }) }, projectService: { listSnapshotFiles: async cwd =>
    cwd === '/disposable-project' ? [{ id: privateFile.id, sha256: privateFile.sha256 }] : [] }, bridge: {
    health: () => ({ clients: [{ id: 'source', ready: true, session: { id: activeSession } }] }),
    fetchArtifact: async (id, options) => {
      assert.equal(id, upload.id);
      assert.equal(options.historySourceClientId, 'source');
      assert.deepEqual(options.expectedArtifact, { name: upload.name, size: upload.size, historySource: upload.historySource });
      if (navigateBeforeDispatch) activeSession = 'another-chat';
      options.validateDispatch(options.historySourceClientId);
      fetchCount++;
      return imported;
    },
  } });
  assert.deepEqual((await files.list()).files.map(file => file.id), [local.id]);
  const fresh = await files.list('', '/disposable-project');
  assert.deepEqual(fresh.files.map(file => file.id), [privateFile.id, local.id]);
  const [projectFile] = fresh.files;
  const projectChoice = { cwd: '/disposable-project', id: projectFile.id, selectionIdentity: projectFile.selectionIdentity };
  assert.equal((await files.select(projectChoice)).sha256, privateFile.sha256);
  await assert.rejects(files.select({ ...projectChoice, cwd: '/outside-project' }), /Library view/);
  const listed = await files.list('original');
  assert.deepEqual(listed.files.map(file => file.source), ['project', 'history', 'bridge']);
  assert.equal(listed.remoteAvailable, false);
  const historical = listed.files.find(file => file.id === upload.id);
  const choice = { threadId: 'original', id: upload.id, sourceClientId: 'source', selectionIdentity: historical.selectionIdentity };
  assert.equal(Object.hasOwn(historical, 'owner'), false);
  assert.equal(Object.hasOwn(historical, 'uploadIdentity'), false);
  await assert.rejects(files.select({ ...choice, threadId: 'chat-without-file' }), /Library view/);
  await assert.rejects(files.select({ ...choice, sourceClientId: 'other' }), /selected tab/);
  messageId = 'changed-message';
  await assert.rejects(files.select(choice), /selection changed/);
  messageId = upload.historySource.messageId;
  includeDuplicate = true;
  assert.deepEqual((await files.list('original')).files.map(file => file.source), ['project', 'bridge']);
  await assert.rejects(files.select(choice), /Library view/);
  assert.equal(fetchCount, 0);
  includeDuplicate = false;
  uploadIdentity = undefined;
  assert.deepEqual((await files.list('original')).files.map(file => file.source), ['project', 'bridge']);
  await assert.rejects(files.select(choice), /Library view/);
  uploadIdentity = 'b'.repeat(64);
  await assert.rejects(files.select(choice), /selection changed/);
  uploadIdentity = upload.historySource.uploadIdentity;
  navigateBeforeDispatch = true;
  await assert.rejects(files.select(choice), { code: 'LIBRARY_SOURCE_CHANGED' });
  assert.equal(fetchCount, 0);
  navigateBeforeDispatch = false;
  activeSession = 'original';
  const retained = await files.select(choice);
  assert.equal(fetchCount, 1);
  const [captured] = await files.capture([retained.id]);
  assert.deepEqual(captured, retained);
  await fileStore.putArtifact({ artifactId: upload.id, name: upload.name, content: 'changed', metadata: upload });
  await files.verify([retained.id], [retained]);
  await assert.rejects(files.verify([retained.id], [{ ...retained, sha256: 'a'.repeat(64) }]), /hash/);
});

test('checkpoint actions cannot dispatch from the right tab in the wrong conversation', async () => {
  const action = { ...artifact('button', 'checkpoint.zip'), kind: 'action', downloadActionPresent: true };
  const clients = [{ id: 'source', ready: true, session: { id: 'different-conversation' } }];
  const hub = { clients, sendToActive: () => assert.fail('A download reached the wrong conversation') };
  const registry = new BridgeCommandRegistry({ hub });
  const operations = new BridgeOperations({ artifacts: new Map([[action.id, action]]), sendCommand: (...args) => registry.send(...args) });
  const completed = turn('turn2', [action]);
  const checkpoints = new LoopCheckpoints({
    metadataStore: { getThread: async () => thread }, turnManager: { getTurn: async () => completed },
    bridge: { health: () => ({ clients }), fetchArtifact: (...args) => operations.fetchArtifact(...args) },
  });
  const result = await checkpoints.select(thread.id, { selector: 'exact', filename: action.name }, { turnId: completed.id });
  assert.equal(result.state, 'invalid');
  assert.equal(result.code, 'CHECKPOINT_SOURCE_CHANGED');
  assert.equal(registry.size, 0);
});

class Manager extends EventEmitter {
  threads = new Map([['target', { ...thread }]]);
  turns = new Map();
  sends = [];
  async getThread(id) { return this.threads.get(id); }
  async createThread(input) { const result = { ...input, sessionId: '' }; this.threads.set(result.id, result); return result; }
  async getTurn(id) { return this.turns.get(id); }
  async listTurns({ threadId }) { return [...this.turns.values()].filter(turn => turn.threadId === threadId); }
  async getItems() { return []; }
  async startTurn(input, options) {
    this.sends.push({ input, options });
    const result = { id: input.id, threadId: input.threadId, status: 'running' };
    this.turns.set(result.id, result);
    return { turn: result };
  }
  async cancelTurn() {}
  finish(result) {
    const { input } = this.sends.at(-1);
    Object.assign(this.turns.get(input.id), result);
    this.emit('notification', { method: `turn/${result.status}`, params: { turnId: input.id } });
  }
}

async function until(predicate) {
  for (let i = 0; i < 80; i++) {
    const result = predicate();
    if (result) return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for the Loop transition');
}

const limit = { status: 'failed', error: { code: 'CHATGPT_CONVERSATION_LIMIT', message: 'Maximum length',
  extra: { conversationLimit: { sessionId: 'original', sourceClientId: 'source' } } } };

test('a pause before rollover survives a restart and delays opening the next chat until resume', async t => {
  const { root } = await makeStore(t);
  const manager = new Manager();
  let opened = 0;
  let published;
  const start = () => new PromptLoopController({ turnManager: manager, store: new PromptLoopStore(root), checkIntervalMs: 5,
    notify: loop => { published = loop; },
    rollover: { open: async () => { opened++; return { sourceClientId: 'replacement', browserTabId: 31 }; } } });
  const first = start();
  const { loop } = await first.start({ threadId: 'target', sourceClientId: 'source', message: 'Original prompt',
    rules: { rollover: { maxTurnsPerChat: 1 } } });
  const address = { threadId: 'target', loopId: loop.id };
  await first.setPaused(address, true);
  manager.finish({ status: 'completed', output: { answer: 'First step' } });
  const paused = await until(() => published?.phase === 'paused' && published);
  assert.equal(paused.completedTurns, 1);
  const controller = start();
  await controller.ready;
  assert.equal(controller.get('target').phase, 'paused');
  assert.equal(controller.get('target').decision.action, 'rollover');
  assert.equal(opened, 0);
  await controller.setPaused(address, false);
  await until(() => manager.sends.length === 2);
  assert.equal(opened, 1);
  assert.equal(manager.sends[1].input.sourceClientId, 'replacement');
  const destination = manager.sends[1].input.threadId;
  assert.equal(controller.isRunningIn('target'), false);
  assert.equal(controller.isRunningIn(destination), true);
  assert.equal(controller.list('target')[0].currentThreadId, destination);
  await assert.rejects(controller.setPaused(address, true), /no longer running/);
  await assert.rejects(controller.update({ ...address, expectedRevision: 0, limits: { maxIterations: 5 } }), /no longer running/);
  assert.equal((await controller.stop('target')).loop, null);
  const independent = await controller.start({ threadId: 'target', sourceClientId: 'source', message: 'Independent' });
  assert.equal(controller.get('target').id, independent.loop.id);
  await controller.stop('target');
  assert.equal(controller.get(destination).status, 'running');
  await controller.stop(destination);
});

test('lowering the per-chat limit while waiting applies to the next rollover opener', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 40,
    rollover: { open: async () => ({ sourceClientId: 'replacement', browserTabId: 31 }) } });
  const { loop } = await controller.start({ threadId: 'target', sourceClientId: 'source', message: 'Original prompt', rules: {
    rollover: { openerMode: 'template', template: 'Continue from {{previousSessionId}}' },
  } });
  manager.finish({ status: 'completed', output: { answer: 'First step' } });
  await until(() => controller.get('target').phase === 'waiting');
  await controller.update({ loopId: loop.id, threadId: 'target', expectedRevision: 0,
    limits: { maxTurnsPerChat: 1 }, instruction: { text: 'Verify the totals', scope: 'next' } });
  await until(() => manager.sends.length === 2);
  const { input } = manager.sends[1];
  assert.notEqual(input.threadId, 'target');
  assert.equal(input.sourceClientId, 'replacement');
  assert.match(input.message, /^Continue from original\n\nVerify the totals/);
  assert.deepEqual(controller.get('target').chats.map(chat => chat.completedTurns), [1, 0]);
  await controller.stop(input.threadId);
});

test('rollover preview distinguishes a required file from optional fallback and ambiguity', async () => {
  const manager = new Manager();
  const checkpoint = { state: 'none', message: 'No eligible checkpoint' };
  const controller = new PromptLoopController({ turnManager: manager, checkpoints: {
    select: async (id, _rule, options) => {
      assert.equal(id, 'target');
      assert.equal(options.preview, true);
      return checkpoint;
    },
  } });
  const params = { threadId: 'target', message: 'Original prompt', rules: {
    checkpoint: { enabled: true }, rollover: { checkpoint: 'required' },
  } };
  const required = await controller.preview(params);
  assert.equal(required.opener, 'Original prompt');
  assert.equal(required.blockedReason, 'No eligible checkpoint');
  params.rules.rollover.checkpoint = 'optional';
  assert.equal((await controller.preview(params)).blockedReason, '');
  Object.assign(checkpoint, { state: 'ambiguous', message: 'Two files matched' });
  assert.equal((await controller.preview(params)).blockedReason, 'Two files matched');
  assert.equal(manager.sends.length, 0);
});

test('rollover verifies same-named checkpoints before deduplicating the opener attachments', async t => {
  for (const sameBytes of [true, false]) {
    await t.test(sameBytes ? 'same bytes' : 'different bytes', async () => {
      const manager = new Manager();
      const original = { id: 'initial-snapshot', name: 'snapshot.zip', size: 12, sha256: 'a'.repeat(64) };
      const retained = { id: 'checkpoint-snapshot', name: original.name, size: original.size,
        sha256: sameBytes ? original.sha256 : 'b'.repeat(64) };
      let candidateSize = retained.size;
      let openCount = 0;
      const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5,
        files: { capture: async () => [original], verify: async () => {} },
        checkpoints: { select: async (_id, _rule, { preview }) => ({ state: 'matched',
          file: preview ? { artifactId: 'snapshot', name: retained.name, size: candidateSize } : retained }) },
        rollover: { open: async () => { openCount++; return { sourceClientId: 'replacement', browserTabId: 31 }; } },
      });
      const params = { threadId: 'target', sourceClientId: 'source', message: 'Keep this project going', attachments: [original.id], rules: {
        contextLimitAction: 'rollover', checkpoint: { enabled: true }, rollover: { checkpoint: 'required' },
      } };
      const pending = await controller.preview(params);
      assert.deepEqual(pending.effectiveAttachments.map(file => file.id), [original.id]);
      assert.equal(pending.checkpoint.file.name, retained.name);
      assert.match(pending.attachmentNotice, /shares a starting file’s name/);
      assert.equal(pending.blockedReason, '');
      candidateSize++;
      const conflict = await controller.preview(params);
      assert.match(conflict.blockedReason, /same name as a different original attachment/);
      assert.deepEqual(conflict.effectiveAttachments.map(file => file.id), [original.id]);
      candidateSize = retained.size;
      await controller.start(params);
      manager.finish(limit);
      if (sameBytes) {
        await until(() => manager.sends.length === 2);
        const { input } = manager.sends[1];
        assert.deepEqual(input.attachments, [original.id]);
        assert.equal(openCount, 1);
        manager.threads.get(input.threadId).sessionId = 'replacement-chat';
        manager.finish({ status: 'completed', output: { answer: input.metadata.promptLoopMarker,
          response: { session: { id: 'replacement-chat' }, sourceClientId: 'replacement' } } });
        await until(() => controller.get('target').status === 'completed');
      } else {
        await until(() => controller.get('target').status === 'blocked');
        assert.equal(openCount, 0);
        assert.equal(manager.sends.length, 1);
        assert.equal(controller.get('target').reason, conflict.blockedReason);
      }
    });
  }
});

test('an optional missing checkpoint cannot turn a template into an empty rollover opener', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager,
    checkpoints: { select: async () => ({ state: 'none', message: 'No eligible checkpoint' }) },
    rollover: { open: () => assert.fail('An empty opener cannot open a replacement tab') },
  });
  const params = { threadId: 'target', sourceClientId: 'source', message: 'Work in the initial chat', rules: {
    contextLimitAction: 'rollover', checkpoint: { enabled: true },
    rollover: { checkpoint: 'optional', openerMode: 'template', template: '{{checkpointName}}' },
  } };
  const preview = await controller.preview(params);
  assert.equal(preview.opener, '');
  assert.match(preview.blockedReason, /opener is empty/);
  await controller.start(params);
  manager.finish(limit);
  await until(() => controller.get('target').status === 'blocked');
  assert.equal(controller.get('target').reason, preview.blockedReason);
  assert.equal(manager.sends.length, 1);
});

test('a failed checkpoint download is journaled and rollover makes no second download or tab request', async t => {
  const { root, fileStore } = await makeStore(t);
  const manager = new Manager();
  const store = new PromptLoopStore(root);
  let fetchCount = 0;
  const checkpoints = new LoopCheckpoints({
    fileStore, metadataStore: manager, turnManager: manager, files: { threadHistory: async id => ({
      thread: await manager.getThread(id), turns: await manager.listTurns({ threadId: id }), items: [],
    }) }, bridge: { fetchArtifact: async () => {
      fetchCount++;
      throw Object.assign(new Error('The download receipt could not be confirmed'), { code: 'COMMAND_TIMEOUT' });
    } },
  });
  let published;
  const controller = new PromptLoopController({ turnManager: manager, store, checkpoints, notify: loop => { published = loop; },
    rollover: { open: () => assert.fail('A required checkpoint could not be verified') },
  });
  const { loop, turn: initial } = await controller.start({ threadId: 'target', message: 'Save a checkpoint', sourceClientId: 'source', rules: {
    checkpoint: { enabled: true, selector: 'exact', filename: 'snapshot.zip', every: 1 },
    rollover: { checkpoint: 'required' },
    signals: [{ name: 'New chat', instruction: 'Continue the work in a new chat.', action: 'rollover' }],
  } });
  const download = { ...artifact('checkpoint', 'snapshot.zip', initial.id), kind: 'action', downloadActionPresent: true };
  const finished = turn(initial.id, [download]);
  finished.output.answer = loop.signals.custom[0].marker;
  manager.finish(finished);
  await until(() => published?.status === 'blocked');
  assert.equal(fetchCount, 1);
  assert.equal(manager.sends.length, 1);
  assert.equal(published.rollovers, 0);
  const [recorded] = await store.loadRuns();
  assert.equal(recorded.checkpointFailures.length, 1);
  assert.equal(recorded.checkpointFailures[0].code, 'COMMAND_TIMEOUT');
  assert.equal(recorded.checkpointFailures[0].file.name, 'snapshot.zip');
  assert.match(recorded.reason, /receipt could not be confirmed/);
});

test('typed context limit rolls exactly once with the original attachments and the verified checkpoint', async () => {
  const manager = new Manager();
  const routes = [];
  const original = { id: 'original-file', name: 'README.txt', sha256: 'a'.repeat(64) };
  const archive = { id: 'archive-file', name: 'snapshot.zip', sha256: 'b'.repeat(64) };
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5, continuationDelayMs: 5,
    files: { verify: async (ids, ...groups) => assert.ok(ids.every(id => groups.flat().some(file => file.id === id))), capture: async () => [original] },
    checkpoints: { select: async () => ({ state: 'matched', file: archive }) },
    rollover: { open: async target => { routes.push(target); return { sourceClientId: 'new-tab', browserTabId: 31 }; } },
  });
  await controller.start({ threadId: 'target', message: 'Original task', attachments: [original.id], sourceClientId: 'source', rules: {
    contextLimitAction: 'rollover', checkpoint: { enabled: true },
    rollover: { checkpoint: 'required', openerMode: 'template', template: 'Resume {{originalPrompt}} using {{checkpointName}}' },
  } });
  manager.finish(limit);
  await until(() => manager.sends.length === 2);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].sourceClientId, 'source');
  assert.equal(routes[0].sessionId, 'original');
  const opener = manager.sends[1];
  assert.equal(opener.input.sourceClientId, 'new-tab');
  assert.equal(opener.input.sessionId, '');
  assert.equal(opener.input.autoOpenTab, false);
  assert.equal(opener.options.loopBinding.launchToken, routes[0].launchToken);
  assert.deepEqual(opener.input.attachments, [original.id, archive.id]);
  assert.match(opener.input.message, /^Resume Original task using snapshot\.zip/);
  manager.threads.get(opener.input.threadId).sessionId = 'replacement';
  manager.finish({ status: 'completed', output: { answer: 'Done\n' + opener.input.metadata.promptLoopMarker,
    response: { session: { id: 'replacement' }, sourceClientId: 'new-tab' } } });
  const completed = await until(() => controller.get('target').status === 'completed' && controller.get('target'));
  assert.deepEqual(completed.chats.map(chat => chat.sessionId), ['original', 'replacement']);
  assert.equal(completed.checkpoints[0].sha256, archive.sha256);
  assert.equal(completed.history[0].errorCode, 'CHATGPT_CONVERSATION_LIMIT');
  assert.equal(manager.sends.length, 2);
});

test('a workflow and its one-run files stay separate across saves and Loop starts', async t => {
  const { root, fileStore } = await makeStore(t);
  const manager = new Manager();
  const { methods, loops } = createPromptLoopRpc({ turnManager: manager, fileStore, metadataStore: { rootDir: root } });
  const fixed = await fileStore.putUpload({ name: 'reference.txt', content: 'Reusable reference' });
  const input = await fileStore.putUpload({ name: 'input.txt', content: 'One run only' });
  const { scenario } = await methods.get('loop/scenarios/save')({ name: 'Reusable task', attachments: [fixed.id] });
  const [cached] = scenario.attachments;
  assert.notEqual(cached.id, fixed.id);
  assert.equal(cached.sha256, fixed.sha256);
  await fileStore.remove(fixed.id);
  const store = new PromptLoopStore(root);
  assert.deepEqual((await store.scenarios()).find(saved => saved.id === scenario.id).attachments, [cached]);
  const params = { threadId: 'target', scenarioId: scenario.id, message: 'Task' };
  const selected = { ...params, workflowAttachments: [cached.id], attachments: [input.id] };
  assert.deepEqual(await methods.get('loop/files/preflight')(selected), { verified: 2 });

  const first = await loops.start(selected);
  assert.deepEqual(first.loop.attachments.map(file => file.id), [cached.id, input.id]);
  assert.deepEqual(manager.sends[0].input.attachments, [cached.id, input.id]);
  manager.finish({ status: 'completed', output: { answer: manager.sends[0].input.metadata.promptLoopMarker } });
  await until(() => loops.get('target').status === 'completed');

  const overwritten = await methods.get('loop/scenarios/save')({ id: scenario.id, name: scenario.name, attachments: [cached.id] });
  assert.deepEqual(overwritten.scenario.attachments, [cached]);
  const next = await loops.start(params);
  assert.deepEqual(next.loop.attachments.map(file => file.id), [cached.id]);
  manager.finish({ status: 'completed', output: { answer: manager.sends[1].input.metadata.promptLoopMarker } });
  await until(() => loops.get('target').status === 'completed');

  const draft = await loops.preview({ ...params, workflowAttachments: [], attachments: [input.id] });
  assert.deepEqual(draft.attachments.map(file => file.id), [input.id]);
  const saved = await loops.preview(params);
  assert.deepEqual(saved.attachments.map(file => file.id), [cached.id]);
  await fileStore.remove(cached.id);
  await assert.rejects(methods.get('loop/files/preflight')(selected), /no longer available: reference\.txt/);
  await assert.rejects(loops.start(selected), /no longer available: reference\.txt/);
  assert.equal(manager.sends.length, 2);
});

test('a native Library file reference is reusable across workflow saves without copying the remote file', async t => {
  const { root, fileStore } = await makeStore(t);
  const manager = new Manager();
  const libraryId = `libfile_${'a'.repeat(32)}`;
  const fileId = `file_${'b'.repeat(32)}`;
  const resolved = [];
  const bridge = { async resolveLibraryFile(id, options) {
    resolved.push([id, options]);
    if (id !== libraryId) throw new Error('Library file unavailable');
    return { libraryId, fileId, mimeType: 'application/zip', artifactType: 'other', name: 'assets.zip' };
  } };
  const services = { turnManager: manager, fileStore, metadataStore: { rootDir: root }, bridge };
  const { methods } = createPromptLoopRpc(services);
  const href = `chatgpt-library-file://${libraryId}?fileId=${fileId}&mimeType=application%2Fzip&libraryArtifactType=other&entrypoint=composer_library_picker`;
  const add = methods.get('file/library/reference');
  await assert.rejects(add({ name: 'assets.zip', href: 'https://example.test/assets.zip' }), /valid ChatGPT Library/);
  await assert.rejects(add({ href: `https://chatgpt.com.evil.test/space/file/${libraryId}` }), /valid ChatGPT Library/);
  await assert.rejects(add({ href: `https://chatgpt.com/space/file/libfile_${'f'.repeat(32)}` }), /file unavailable/);
  assert.deepEqual(await fileStore.listFiles(), []);
  resolved.length = 0;
  const [{ file }, share] = await Promise.all([
    add({ href: `https://chatgpt.com/space/file/${libraryId}`, sourceClientId: 'chosen-tab' }),
    add({ href: `https://chatgpt.com/library/share/${libraryId}?account_id=personal`, sourceClientId: 'chosen-tab' }),
  ]);
  assert.equal(file.libraryReference, true);
  assert.equal(file.name, 'assets.zip');
  assert.equal(file.size, Buffer.byteLength(href));
  assert.equal(share.file.id, file.id);
  assert.equal((await add({ name: 'assets.zip', href: href.replaceAll('&', '&amp;') })).file.id, file.id);
  assert.equal((await add({ name: 'assets.zip', href: href.replace('libraryArtifactType=', 'artifactType=') })).file.id, file.id);
  assert.deepEqual(resolved, [[libraryId, { accountId: '', sourceClientId: 'chosen-tab' }],
    [libraryId, { accountId: 'personal', sourceClientId: 'chosen-tab' }]]);
  assert.equal((await fileStore.get(file.id)).source.href, href);
  const { scenario } = await methods.get('loop/scenarios/save')({ name: 'Library reference', attachments: [file.id] });
  assert.deepEqual(scenario.attachments, [file]);

  const { methods: reloaded, loops } = createPromptLoopRpc(services);
  assert.deepEqual((await reloaded.get('loop/scenarios/list')({})).scenarios[0].attachments, [file]);
  const picker = await reloaded.get('file/library/list')({ view: 'cached', query: 'assets' });
  assert.equal(picker.files[0].source, 'reference');
  const started = await loops.start({ threadId: 'target', scenarioId: scenario.id, message: 'Task' });
  assert.deepEqual(started.loop.attachments, [file]);
  assert.deepEqual(manager.sends[0].input.attachments, [file.id]);
  manager.finish({ status: 'completed', output: { answer: manager.sends[0].input.metadata.promptLoopMarker } });
  await until(() => loops.get('target').status === 'completed');
});

test('the account picker searches the connected Library and saves a verified reference from a later page', async t => {
  const { root, fileStore } = await makeStore(t);
  const libraryId = `libfile_${'c'.repeat(32)}`;
  const item = { libraryId, fileId: `file_${'d'.repeat(32)}`, name: 'account-only.zip', mimeType: 'application/zip', artifactType: 'other' };
  const listRequests = [];
  let resolution = item;
  const bridge = {
    async listLibraryFiles(request) {
      listRequests.push(request);
      return request.cursor ? { items: [item] } : { items: [], cursor: 'next-page' };
    },
    async resolveLibraryFile(id, options) {
      assert.equal(id, libraryId);
      assert.equal(options.sourceClientId, 'chosen-tab');
      return resolution;
    },
  };
  const { methods } = createPromptLoopRpc({ turnManager: new Manager(), fileStore, metadataStore: { rootDir: root }, bridge });
  const list = methods.get('file/library/list');
  const context = { sourceClientId: 'chosen-tab', view: 'account', query: 'account-only' };
  const first = await list(context);
  assert.deepEqual(first.files, []);
  const { files: [entry] } = await list({ ...context, cursor: first.cursor });
  assert.deepEqual(listRequests, [{ sourceClientId: 'chosen-tab', query: 'account-only', cursor: '' },
    { sourceClientId: 'chosen-tab', query: 'account-only', cursor: 'next-page' }]);
  assert.equal(entry.name, item.name);
  assert.equal(entry.libraryReference, true);
  const select = methods.get('file/library/select');
  const selected = { ...context, id: entry.id, selectionIdentity: entry.selectionIdentity };
  resolution = { ...item, fileId: `file_${'e'.repeat(32)}` };
  await assert.rejects(select(selected), /Library file changed/);
  assert.deepEqual(await fileStore.listFiles(), []);
  resolution = item;
  const { file } = await select(selected);
  assert.equal(file.libraryReference, true);
  assert.ok(file.size < 512);
  const cached = await list({ view: 'cached', query: 'account-only' });
  assert.equal(cached.files[0].id, file.id);
});

test('the original rollover opener and its files survive scenario edits after run admission', async t => {
  const { root, fileStore } = await makeStore(t);
  const store = new PromptLoopStore(root);
  const manager = new Manager();
  const files = new LoopFiles({ fileStore });
  const reusable = await fileStore.putUpload({ name: 'reusable.txt', content: 'Reusable' });
  const starting = await fileStore.putUpload({ name: 'starting.txt', content: 'Starting' });
  const savedAttachments = await files.capture([reusable.id]);
  const scenario = await store.saveScenario({ name: 'Continue the original task', savedAttachments,
    rules: { contextLimitAction: 'rollover', rollover: { checkpoint: 'none', openerMode: 'original' } } });
  let published;
  const controller = new PromptLoopController({ turnManager: manager, store, files, checkIntervalMs: 5,
    notify: loop => { published = loop; },
    rollover: { open: async () => ({ sourceClientId: 'replacement-tab', browserTabId: 31 }) } });
  const message = 'Keep the initiating prompt.\nUse the selected files.';
  const params = { threadId: 'target', sourceClientId: 'source', scenarioId: scenario.id,
    message, attachments: [starting.id] };
  const preview = await controller.preview(params);
  assert.equal(preview.opener, message);
  assert.deepEqual(preview.effectiveAttachments.map(file => file.id), [reusable.id, starting.id]);
  const startTurn = manager.startTurn.bind(manager);
  manager.startTurn = async (input, options) => {
    const [recorded] = await store.loadRuns();
    assert.equal(recorded.params.message, message);
    assert.deepEqual(recorded.attachments, preview.effectiveAttachments);
    return startTurn(input, options);
  };
  await controller.start(params);
  await store.saveScenario({ id: scenario.id, name: scenario.name, savedAttachments: [],
    rules: { contextLimitAction: 'stop', rollover: { openerMode: 'template', template: 'Edited scenario text' } } });
  manager.finish(limit);
  await until(() => manager.sends.length === 2);
  const { input } = manager.sends[1];
  assert.equal(input.metadata.promptLoopTask, message);
  assert.deepEqual(input.attachments, [reusable.id, starting.id]);
  manager.threads.get(input.threadId).sessionId = 'replacement-chat';
  manager.finish({ status: 'completed', output: { answer: input.metadata.promptLoopMarker,
    response: { session: { id: 'replacement-chat' }, sourceClientId: 'replacement-tab' } } });
  await until(() => published?.status === 'completed');
});

test('a saved Loop continues in a connected chat without uploading its starting files until rollover', async t => {
  const { root, fileStore } = await makeStore(t);
  const store = new PromptLoopStore(root);
  const manager = new Manager();
  const files = new LoopFiles({ fileStore });
  const starting = await fileStore.putUpload({ name: 'starting.txt', content: 'Starting material' });
  const checkpoint = await fileStore.putUpload({ name: 'checkpoint.zip', content: 'Checkpoint material' });
  const [checkpointFile] = await files.capture([checkpoint.id]);
  const settings = { contextLimitAction: 'rollover', checkpoint: { enabled: true },
    rollover: { checkpoint: 'required', max: 1 } };
  const first = new PromptLoopController({ turnManager: manager, store, files, continuationDelayMs: 1, checkIntervalMs: 5 });
  const { loop } = await first.start({ threadId: 'target', sourceClientId: 'source', rules: settings,
    message: 'Continue the original plan.', attachments: [starting.id] });
  for (const answer of ['First result', 'Second result']) {
    const count = manager.sends.length;
    manager.finish({ status: 'completed', output: { answer } });
    await until(() => manager.sends.length > count);
  }
  manager.finish({ status: 'interrupted' });
  const saved = await until(() => first.get('target').status === 'stopped' && first.get('target'));
  Object.assign(manager.threads.get('target'), { title: 'Archived source', archived: true });
  const destination = { id: 'destination', sessionId: 'connected-chat', metadata: { importedChat: true } };
  manager.threads.set(destination.id, destination);
  const client = { id: 'destination-tab', ready: true, session: { id: destination.sessionId } };
  const controller = new PromptLoopController({ turnManager: manager, store, files, checkIntervalMs: 5,
    bridge: { health: () => ({ clients: [client] }) },
    checkpoints: { select: async () => ({ state: 'matched', file: checkpointFile }) },
    rollover: { open: async () => ({ sourceClientId: 'replacement-tab', browserTabId: 31 }) } });

  assert.deepEqual((await controller.listContinuations({ threadId: destination.id })).loops, [{
    id: loop.id, title: 'Archived source', status: 'stopped', finishedAt: saved.finishedAt, inDestination: false,
  }]);
  const address = { threadId: destination.id, loopId: loop.id, finishedAt: saved.finishedAt };
  const { message, sessionId } = await controller.previewContinuation(address);
  assert.match(message, /Continue the original plan\./);
  assert.match(message, /Second result/);
  const params = { ...address, sessionId, sourceClientId: client.id, message, idempotencyKey: 'continuation' };
  await assert.rejects(() => controller.continueSaved({ ...params, finishedAt: 0 }), /saved Loop changed/);
  await assert.rejects(() => controller.continueSaved({ ...params, sourceClientId: 'source' }), /destination conversation/);
  client.activeRequest = { requestId: 'someone-else' };
  await assert.rejects(() => controller.continueSaved(params), /finish in the destination tab/);
  delete client.activeRequest;
  const [resumed, replay] = await Promise.all([controller.continueSaved(params), controller.continueSaved(params)]);
  assert.equal(manager.sends.length, 4);
  assert.equal(resumed.loop.id, loop.id);
  assert.equal(replay.turn.id, resumed.turn.id);
  assert.equal(resumed.loop.iteration, 3);
  assert.equal(resumed.loop.completedTurns, 2);
  assert.equal(resumed.loop.currentThreadId, destination.id);
  assert.deepEqual(resumed.loop.policy, saved.policy);
  assert.deepEqual(manager.sends[3].input.attachments, []);
  assert.equal(manager.sends[3].input.project, null);
  assert.deepEqual(manager.sends[3].options.loopBinding, { sourceClientId: client.id, sessionId });
  assert.notEqual(manager.sends[3].input.id, manager.sends[2].input.id);
  assert.deepEqual((await store.loadRuns())[0].attachments.map(file => file.id), [starting.id]);

  manager.finish({ status: 'failed', error: { ...limit.error,
    extra: { conversationLimit: { sessionId, sourceClientId: client.id } },
  } });
  await until(() => manager.sends.length === 5);
  const { input } = manager.sends[4];
  assert.deepEqual(input.attachments, [starting.id, checkpoint.id]);
  assert.equal(input.metadata.promptLoopTask, 'Continue the original plan.');
  await controller.stop(input.threadId);
});

test('a proved length alert on the replacement opener retains its chat and respects the rollover ceiling', async () => {
  const manager = new Manager();
  let opens = 0;
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5, rollover: {
    async open() { opens++; return { sourceClientId: 'replacement-tab', browserTabId: 31 }; },
  } });
  await controller.start({ threadId: 'target', message: 'Original task', sourceClientId: 'source', rules: {
    contextLimitAction: 'rollover', rollover: { max: 1, checkpoint: 'none' },
  } });
  manager.finish(limit);
  await until(() => manager.sends.length === 2);
  const { input, options } = manager.sends[1];
  assert.deepEqual(options.loopBinding.previousSessionIds, ['original']);
  manager.threads.get(input.threadId).sessionId = 'replacement-chat';
  manager.finish({ status: 'failed', error: { ...limit.error,
    extra: { conversationLimit: { sessionId: 'replacement-chat', sourceClientId: 'replacement-tab' } },
  } });
  const run = await until(() => controller.get('target').status === 'blocked' && controller.get('target'));
  assert.equal(run.decision.rule, 'Rollover limit');
  assert.equal(run.pendingRollover, undefined);
  assert.deepEqual(run.chats.map(chat => chat.sessionId), ['original', 'replacement-chat']);
  assert.equal(run.history.at(-1).sessionId, 'replacement-chat');
  assert.equal(run.history.at(-1).errorCode, 'CHATGPT_CONVERSATION_LIMIT');
  assert.equal(opens, 1);
});

test('a typed limit with the wrong source cannot open a replacement tab', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5, rollover: {
    async open() { assert.fail('Unexpected replacement tab for a mismatched source'); },
  } });
  await controller.start({ threadId: 'target', message: 'Original task', sourceClientId: 'source', rules: { contextLimitAction: 'rollover' } });
  manager.finish({ status: 'failed', error: { ...limit.error,
    extra: { conversationLimit: { sessionId: 'original', sourceClientId: 'wrong-tab' } },
  } });
  const run = await until(() => controller.get('target').status === 'blocked' && controller.get('target'));
  assert.match(run.reason, /Could not verify the conversation/);
  assert.equal(run.history.at(-1).errorCode, 'CHATGPT_CONVERSATION_LIMIT');
  assert.equal(run.rollovers, 0);
  assert.equal(manager.sends.length, 1);
});

test('an exhausted tab-open budget records a blocked rollover with a proved pre-dispatch diagnostic', async () => {
  const manager = new Manager();
  const rateLimit = { source: 'bridge', operation: 'browser.tab.open', category: 'write', retryAt: Date.now() + 50_000 };
  let requests = 0;
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5, rollover: {
    async open() {
      requests++;
      throw Object.assign(new Error('Bridge write budget delayed the replacement tab'), {
        code: 'BRIDGE_BROWSER_RATE_LIMIT', delivery: 'proved_not_started', extra: { rateLimit },
      });
    },
  } });
  await controller.start({ threadId: 'target', message: 'Original task', sourceClientId: 'source', rules: { contextLimitAction: 'rollover' } });
  manager.finish(limit);
  const run = await until(() => controller.get('target').status === 'blocked' && controller.get('target'));
  assert.equal(run.pendingRollover.openDelivery, 'proved_not_started');
  assert.deepEqual(run.pendingRollover.rateLimit, rateLimit);
  assert.equal(run.decision.rule, 'Bridge browser rate limit');
  assert.equal(run.decision.errorCode, 'BRIDGE_BROWSER_RATE_LIMIT');
  assert.equal(run.history.at(-1).rule, 'Conversation length limit');
  assert.deepEqual(run.chats.map(chat => chat.sessionId), ['original']);
  assert.equal(requests, 1);
  assert.equal(manager.sends.length, 1);
});

test('required missing checkpoint, ambiguous open and stop during open cannot produce a second write', async () => {
  for (const boundary of ['checkpoint', 'open', 'cancel']) {
    const manager = new Manager();
    let opened = 0;
    let releaseOpen;
    const waitOpen = new Promise(resolve => { releaseOpen = resolve; });
    const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5,
      checkpoints: { select: async () => ({ state: 'ambiguous', message: 'Several ZIPs' }) },
      rollover: { open: async () => {
        opened++;
        if (boundary === 'open') throw new Error('Unconfirmed browser tab creation');
        await waitOpen;
        return { sourceClientId: 'replacement', browserTabId: 22 };
      } },
    });
    await controller.start({ threadId: 'target', message: 'First prompt', sourceClientId: 'source', rules: {
      contextLimitAction: 'rollover', checkpoint: { enabled: true }, rollover: { checkpoint: boundary === 'checkpoint' ? 'required' : 'none' },
    } });
    manager.finish(limit);
    if (boundary === 'cancel') {
      await until(() => opened === 1);
      await controller.stop('target');
      releaseOpen();
      await until(() => controller.get('target').pendingRollover?.target);
    }
    await until(() => controller.get('target').status !== 'running');
    if (boundary === 'open') assert.equal(controller.get('target').pendingRollover.openError, 'Unconfirmed browser tab creation');
    assert.equal(opened, boundary === 'checkpoint' ? 0 : 1);
    assert.equal(manager.sends.length, 1);
  }
});

test('stopping during checkpoint attachment verification leaves no planned tab or extra turn', async () => {
  const manager = new Manager();
  const archive = { id: 'archive-file', name: 'snapshot.zip', sha256: 'b'.repeat(64) };
  let releaseVerification;
  const verification = new Promise(resolve => { releaseVerification = resolve; });
  let verifying = false;
  let opened = 0;
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5,
    files: { capture: async () => [], async verify(ids) {
      if (!ids.includes(archive.id)) return;
      verifying = true;
      await verification;
    } },
    checkpoints: { select: async () => ({ state: 'matched', file: archive }) },
    rollover: { async open() { opened++; } },
  });
  await controller.start({ threadId: 'target', message: 'First prompt', sourceClientId: 'source', rules: {
    contextLimitAction: 'rollover', checkpoint: { enabled: true }, rollover: { checkpoint: 'required' },
  } });
  manager.finish(limit);
  await until(() => verifying);
  const stopped = await controller.stop('target');
  releaseVerification();
  await new Promise(resolve => setImmediate(resolve));
  const entry = controller.get('target');
  assert.equal(entry.status, 'stopped');
  assert.equal(entry.phase, stopped.loop.phase);
  assert.equal(entry.rollovers, 0);
  assert.equal(entry.pendingRollover, undefined);
  assert.equal(opened, 0);
  assert.equal(manager.sends.length, 1);
});

test('stopping during an unconfirmed open retains its diagnostic without opening or submitting again', async () => {
  const manager = new Manager();
  let opened = 0;
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5,
    rollover: { open: async ({ signal }) => {
      opened++;
      await new Promise((resolve, reject) => signal.addEventListener('abort',
        () => reject(new Error('Browser tab wait cancelled')), { once: true }));
    } },
  });
  await controller.start({ threadId: 'target', message: 'First prompt', sourceClientId: 'source', rules: {
    contextLimitAction: 'rollover', rollover: { checkpoint: 'none' },
  } });
  manager.finish(limit);
  await until(() => opened === 1);
  await controller.stop('target');
  await until(() => controller.get('target').pendingRollover?.openError);
  const entry = controller.get('target');
  assert.equal(entry.status, 'stopped');
  assert.equal(entry.pendingRollover.openError, 'Browser tab wait cancelled');
  assert.equal(entry.pendingRollover.target, undefined);
  assert.deepEqual(entry.chats.map(chat => chat.sessionId), ['original']);
  assert.equal(opened, 1);
  assert.equal(manager.sends.length, 1);
});

test('cancellation after Chrome creates a tab preserves the receipt before content admission', async t => {
  const { root } = await makeStore(t);
  const store = new PromptLoopStore(root);
  const manager = new Manager();
  const hub = new EventEmitter();
  hub.clients = [{ id: 'source', browserTabId: 4, ready: true, session: { id: 'original' }, capabilities: { browserTabs: true } }];
  let openCount = 0;
  const tabs = new BrowserTabCoordinator({ hub, runtimeOptions: {}, rankClients: clients => clients,
    sendCommand: async (method, { launchToken }, { validateDispatch }) => {
      assert.equal(method, 'browser.tab.open');
      validateDispatch();
      openCount++;
      return { tabId: 8, launchToken };
    },
  });
  let published;
  const bridge = { health: () => ({ clients: hub.clients }), openBrowserTab: options => tabs.openBrowserTab(options) };
  const controller = new PromptLoopController({ turnManager: manager, store,
    rollover: { open: opts => openLoopRollover(bridge, opts) }, notify: loop => { published = loop; },
  });
  await controller.start({ threadId: 'target', message: 'First prompt', sourceClientId: 'source', rules: {
    contextLimitAction: 'rollover', rollover: { checkpoint: 'none' },
  } });
  manager.finish(limit);
  await until(() => published?.pendingRollover?.createdBrowserTabId === 8);
  const [beforeStop] = await store.loadRuns();
  assert.equal(beforeStop.pendingRollover.createdBrowserTabId, 8);
  assert.equal(beforeStop.pendingRollover.target, undefined);
  assert.equal(published.pendingRollover.launchToken, undefined);
  await controller.stop('target');
  await until(() => published?.pendingRollover?.openError);
  const [stopped] = await store.loadRuns();
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.pendingRollover.createdBrowserTabId, 8);
  assert.equal(stopped.pendingRollover.target, undefined);
  assert.deepEqual(stopped.chats.map(chat => chat.sessionId), ['original']);
  assert.equal(openCount, 1);
  assert.equal(manager.sends.length, 1);
  assert.equal(hub.listenerCount('client.ready'), 0);
});

test('rollover accepts only an exact extension receipt and an empty tab', async () => {
  const source = { id: 'source', ready: true, session: { id: 'original' } };
  const launchToken = 'bridge-loop-disposable';
  const target = { id: 'new', browserTabId: 5, launchToken, url: 'https://chatgpt.com/', session: { id: 'new' } };
  const receipt = { launchToken, sourceClientId: 'source', tabId: 5, client: target, openedBy: 'extension' };
  const options = { launchToken, sourceClientId: 'source', sessionId: 'original' };
  const bridge = { health: () => ({ clients: [source] }), openBrowserTab: async request => {
    assert.equal(request.allowSystemFallback, false);
    assert.equal(request.requireExactAdmission, true);
    assert.equal(request.active, true);
    return receipt;
  } };
  assert.deepEqual(await openLoopRollover(bridge, options), { sourceClientId: 'new', browserTabId: 5 });
  receipt.tabId++;
  await assert.rejects(openLoopRollover(bridge, options), /exact launch/);
  receipt.tabId--;
  target.url = 'https://chatgpt.com/c/already-existing';
  await assert.rejects(openLoopRollover(bridge, options), /empty ChatGPT tab/);
  await assert.rejects(openLoopRollover(bridge, { ...options, sourceClientId: 'missing' }), /exact Loop source/);
});

test('library reuses locally cached historical attachments without re-fetching from Chrome', async t => {
  const { root, fileStore } = await makeStore(t);
  const stored = await fileStore.putArtifact({ artifactId: 'hist-art-1', name: 'trip.pdf', content: 'pdf-bytes-123' });
  const importedThread = { ...thread, metadata: { importedChat: true, importedHistory: { source: 'conversation-record' } } };
  const items = [
    { type: 'user_message', status: 'completed', turnId: 'u1', content: {
      imported: true, sourceMessageId: 'user-msg-1',
      historyAttachments: [{
        artifactId: 'hist-art-1', name: 'trip.pdf', size: stored.size, attachmentIndex: 0,
        uploadIdentity: 'a'.repeat(64),
      }],
    } },
  ];
  const metadataStore = { rootDir: root, getThread: async id => (id === thread.id ? importedThread : null) };
  const turnManager = { listTurns: async () => [], getItems: async () => items };
  const existingChats = { historyView: async (_, selectedItems) => ({ items: selectedItems }) };
  let fetchCalls = 0;
  const bridge = {
    health: () => ({ clients: [{ id: 'source', ready: true, session: { id: 'original' } }] }),
    async fetchArtifact(id) {
      fetchCalls++;
      assert.equal(id, 'hist-art-1');
      return stored;
    },
  };
  const files = new LoopFiles({ fileStore, metadataStore, turnManager, existingChats, bridge });
  const before = await files.list('target');
  const histEntry = before.files.find(file => file.source === 'history');
  assert.ok(histEntry);
  assert.equal(histEntry.cached, false);

  const first = await files.select({ threadId: 'target', id: histEntry.id, selectionIdentity: histEntry.selectionIdentity, sourceClientId: 'source' });
  assert.equal(fetchCalls, 1);
  assert.equal(first.name, 'trip.pdf');

  const after = await files.list('target');
  const cachedEntry = after.files.find(file => file.id === histEntry.id);
  assert.equal(cachedEntry.cached, true);

  const second = await files.select({ threadId: 'target', id: histEntry.id, selectionIdentity: histEntry.selectionIdentity, sourceClientId: 'source' });
  assert.equal(fetchCalls, 1, 'second select must reuse local verified cache without calling Chrome');
  assert.equal(second.id, first.id);
  assert.equal(second.sha256, first.sha256);
});

test('a new Loop composer can list and select uncached uploads from the chosen ChatGPT tab', async t => {
  const { fileStore } = await makeStore(t);
  const registered = new Map();
  const uploadIdentity = 'e'.repeat(64);
  let session = 'open-chat';
  let reads = 0;
  const bridge = {
    health: () => ({ clients: [{ id: 'tab', ready: true, session: { id: session } }] }),
    async readConversationHistory(sessionId, options) {
      assert.equal(sessionId, session);
      assert.deepEqual(options, { sourceClientId: 'tab', background: true });
      reads++;
      return { status: 'available', messages: [{ id: 'message', role: 'user', text: 'My sources', historyAttachments: [
        { name: 'live.txt', size: 3, attachmentIndex: 0, uploadIdentity },
      ] }] };
    },
    registerObservedArtifacts(artifacts) {
      for (const artifact of artifacts) registered.set(artifact.id, artifact);
    },
    async fetchArtifact(id, options) {
      options.validateDispatch(options.historySourceClientId);
      const { name, historySource } = registered.get(id);
      assert.deepEqual(historySource, { sessionId: 'open-chat', messageId: 'message', attachmentIndex: 0, uploadIdentity });
      assert.deepEqual(options.expectedArtifact, { name, size: 3, historySource });
      return fileStore.putArtifact({ artifactId: id, name, content: 'abc' });
    },
  };
  const files = new LoopFiles({ fileStore, bridge });
  assert.deepEqual((await files.list()).files, []);
  const [listed] = (await files.list('', '', 'tab')).files;
  assert.equal(listed.name, 'live.txt');
  assert.equal(listed.cached, false);
  assert.equal(Object.hasOwn(listed, 'owner'), false);
  const selection = { id: listed.id, selectionIdentity: listed.selectionIdentity, sourceClientId: 'tab' };
  session = 'other-chat';
  await assert.rejects(files.select(selection), /Library view/);
  session = 'open-chat';
  const retained = await files.select(selection);
  assert.equal(retained.name, 'live.txt');
  assert.equal((await files.list('', '', 'tab')).files[0].cached, true);
  assert.equal(reads, 4);
});

test('the cached picker searches and reuses a verified attachment from a different chat without Chrome', async t => {
  const { fileStore } = await makeStore(t);
  const original = await fileStore.putArtifact({ artifactId: 'original-attachment', name: 'budget.csv', content: 'amount\n42' });
  const expected = await fileStore.retainVerifiedFile(original.id, { expected: original, source: {
    type: 'history_attachment', artifactId: original.id, sessionId: 'old-chat', messageId: 'message',
    attachmentIndex: 0, uploadIdentity: 'a'.repeat(64),
  } });
  await fileStore.putUpload({ name: 'other.txt', content: 'other' });
  const metadataStore = {
    getThread: async id => id === 'target' ? thread : null,
    listThreads: async () => [{ sessionId: 'old-chat', title: 'Quarterly planning' }],
  };
  const files = new LoopFiles({ fileStore, metadataStore, bridge: { health: () => assert.fail('cached files must not consult Chrome') } });
  const result = await files.list('target', '', 'other-tab', { view: 'cached', query: 'PLANNING' });
  assert.equal(result.total, 1);
  assert.equal(result.files[0].chatTitle, 'Quarterly planning');
  const { id, selectionIdentity } = result.files[0];
  assert.equal(id, expected.id);
  await assert.rejects(files.select({ threadId: 'target', id, view: 'cached', selectionIdentity: 'stale' }), /changed/);
  assert.deepEqual(await files.select({ threadId: 'target', id, view: 'cached', selectionIdentity }), {
    id: expected.id, name: expected.name, size: expected.size, sha256: expected.sha256, mime: expected.mime,
  });
  assert.equal((await files.list('', '', '', { view: 'cached', query: 'other' })).files[0].name, 'other.txt');

  const downloaded = await fileStore.putArtifact({ artifactId: 'old-download', name: 'brief.txt', content: 'brief', metadata: {
    id: 'old-download', historySource: { sessionId: 'old-chat', messageId: 'message', attachmentIndex: 1, uploadIdentity: 'b'.repeat(64) },
  } });
  const [unretained] = (await files.list('target', '', '', { view: 'cached', query: 'brief' })).files;
  assert.equal(unretained.id, downloaded.id);
  const request = { threadId: 'target', id: unretained.id, view: 'cached', selectionIdentity: unretained.selectionIdentity };
  const reuse = await files.select(request);
  assert.notEqual(reuse.id, downloaded.id);
  assert.equal(reuse.sha256, downloaded.sha256);
  assert.equal((await files.select(request)).id, reuse.id);
  assert.equal((await files.list('target', '', '', { view: 'cached', query: 'brief' })).total, 1);
});

test('manual rollover prepares the saved opener and retains the matching file from the source history', async t => {
  const { root, fileStore } = await makeStore(t);
  const manager = new Manager();
  const files = new LoopFiles({ fileStore });
  const workflow = await fileStore.putUpload({ name: 'workflow.md', content: 'Rules' });
  const seed = await fileStore.putUpload({ name: 'seed.md', content: 'Initial context' });
  const store = new PromptLoopStore(root);
  const scenario = await store.saveScenario({
    name: 'File handoff',
    savedAttachments: await files.capture([workflow.id]),
    rules: { maxIterations: 1, checkpoint: { enabled: true, selector: 'glob', filename: 'handoff-*.tar.xz' },
      rollover: { checkpoint: 'required', openerMode: 'template', template: 'Continue {{originalPrompt}} from {{previousSessionId}} with {{checkpointName}}' } },
  });
  const name = 'handoff-02.tar.xz';
  const registered = new Map();
  let hasCheckpoint = true;
  const bridge = {
    health: () => ({ clients: [{ id: 'returned-source', ready: true, url: 'https://chatgpt.com/c/original' }] }),
    registerObservedArtifacts(artifacts) { for (const artifact of artifacts) registered.set(artifact.id, artifact); },
    async readConversationHistory(sessionId, options) {
      assert.equal(sessionId, 'original');
      assert.equal(options.sourceClientId, 'returned-source');
      return { status: 'available', source: 'conversation-record', messages: [
        { id: 'answer-1', role: 'assistant', historyFiles: hasCheckpoint ? [{ name, url: `sandbox:/mnt/data/${name}` }] : [] },
        { id: 'answer-2', role: 'assistant', historyFiles: [{ name: 'other.csv', url: 'sandbox:/mnt/data/other.csv' }] },
      ] };
    },
    async fetchArtifact(id, options) {
      const artifact = registered.get(id);
      assert.deepEqual(options.expectedArtifact.historySource, { sessionId: 'original', messageId: 'answer-1' });
      options.validateDispatch('returned-source');
      return fileStore.putArtifact({ artifactId: id, name: artifact.name, content: 'checkpoint bytes' });
    },
  };
  const { loops, methods } = createPromptLoopRpc({ turnManager: manager, bridge, fileStore,
    metadataStore: { rootDir: root, getThread: id => manager.getThread(id) },
    existingChats: { historyView: async () => ({ items: [] }) } });
  const { loop } = await loops.start({ threadId: 'target', sourceClientId: 'source', scenarioId: scenario.id,
    message: 'the task', attachments: [seed.id] });
  manager.finish({ status: 'completed', output: { answer: 'First step' } });
  const saved = await until(() => {
    const current = loops.get('target');
    return current.status === 'limit' && current;
  });
  assert.deepEqual(saved.checkpoints, []);
  const prepare = methods.get('loop/rollover/prepare');
  const request = { threadId: 'target', loopId: loop.id, finishedAt: saved.finishedAt, sourceClientId: 'unrelated-tab' };
  const draft = await prepare(request);
  assert.equal(draft.opener, `Continue the task from original with ${name}`);
  assert.deepEqual(draft.attachments.map(file => file.id), [workflow.id, draft.checkpoint.id]);
  const retained = await fileStore.get(draft.checkpoint.id);
  assert.equal(retained.kind, 'upload');
  assert.equal(retained.sha256, draft.checkpoint.sha256);
  assert.equal((await prepare(request)).checkpoint.id, retained.id);
  assert.equal(manager.sends.length, 1);
  assert.equal(manager.threads.size, 1);

  await assert.rejects(prepare({ ...request, finishedAt: 0 }), /saved Loop changed/);
  hasCheckpoint = false;
  await assert.rejects(prepare(request), /No eligible checkpoint matched/);
});

test('multi-rollover checkpoint loop falls back to live conversation history and carries only workflow files plus checkpoint', async t => {
  const { root, fileStore } = await makeStore(t);
  const store = new PromptLoopStore(root);
  const manager = new Manager();
  const files = new LoopFiles({
    fileStore, metadataStore: manager, turnManager: manager,
    existingChats: { historyView: async () => ({ items: [] }) },
  });
  const wf1 = await fileStore.putUpload({ name: 'spec.md', content: 'Spec' });
  const wf2 = await fileStore.putUpload({ name: 'rules.md', content: 'Rules' });
  const seed = await fileStore.putUpload({ name: 'init-only.txt', content: 'Only for chat 1' });
  const savedAttachments = await files.capture([wf1.id, wf2.id]);
  const scenario = await store.saveScenario({
    name: 'Long AoE4 chain',
    savedAttachments,
    rules: {
      maxIterations: 0,
      contextLimitAction: 'rollover',
      checkpoint: { enabled: true, selector: 'glob', filename: 'AoE4*HANDOFF*.zip' },
      rollover: { unlimited: true, maxTurnsPerChat: 1, checkpoint: 'required', openerMode: 'template', template: 'Continue from {{checkpointName}}' },
    },
  });
  const historyBySession = new Map([
    ['chat-1', [{
      id: 'msg-1', role: 'assistant', status: 'finished_successfully',
      text: 'Saved [AoE4_s1_HANDOFF_01.zip](sandbox:/mnt/data/AoE4_s1_HANDOFF_01.zip)',
      historyFiles: [{ name: 'AoE4_s1_HANDOFF_01.zip', url: 'sandbox:/mnt/data/AoE4_s1_HANDOFF_01.zip' }],
    }]],
    ['chat-2', [{
      id: 'msg-2', role: 'assistant', status: 'finished_successfully',
      text: 'Saved [AoE4_s2_HANDOFF_02.zip](sandbox:/mnt/data/AoE4_s2_HANDOFF_02.zip)',
      historyFiles: [{ name: 'AoE4_s2_HANDOFF_02.zip', url: 'sandbox:/mnt/data/AoE4_s2_HANDOFF_02.zip' }],
    }]],
  ]);
  const registered = new Map();
  let activeSession = 'chat-1';
  let activeClient = 'tab-1';
  const bridge = {
    health: () => ({ clients: [{ id: activeClient, ready: true, url: `https://chatgpt.com/c/${activeSession}` }] }),
    registerObservedArtifacts: artifacts => { for (const a of artifacts) registered.set(a.id, a); },
    readConversationHistory: async sessionId => ({ status: 'available', source: 'conversation-record', messages: historyBySession.get(sessionId) || [] }),
    fetchArtifact: async id => {
      const a = registered.get(id);
      const zipPath = path.join(root, a.name);
      await writeZip(zipPath, [{ name: 'handoff.txt', data: `state-for-${a.name}` }]);
      return fileStore.importArtifactPath({ artifactId: id, filePath: zipPath, name: a.name, mime: 'application/zip', metadata: a });
    },
  };
  const checkpoints = new LoopCheckpoints({ files, turnManager: manager, fileStore, bridge, metadataStore: manager });
  let nextTab = 2;
  const controller = new PromptLoopController({
    turnManager: manager, store, files, checkpoints, checkIntervalMs: 5, continuationDelayMs: 5,
    rollover: {
      open: async () => {
        const clientId = `tab-${nextTab++}`;
        activeClient = clientId;
        return { sourceClientId: clientId, browserTabId: nextTab * 10 };
      },
    },
  });
  manager.threads.get('target').sessionId = 'chat-1';
  await controller.start({
    threadId: 'target', sourceClientId: 'tab-1', scenarioId: scenario.id,
    message: 'Start task', attachments: [seed.id],
  });
  assert.deepEqual(manager.sends[0].input.attachments, [wf1.id, wf2.id, seed.id]);

  // Turn 1 completes with NO DOM artifacts on the turn; rollover 1 must find AoE4_s1_HANDOFF_01.zip from live history.
  manager.finish({ status: 'completed', output: { answer: 'Phase 1 done', artifacts: [], sessionId: 'chat-1', sourceClientId: 'tab-1' } });
  await until(() => manager.sends.length === 2);
  const send2 = manager.sends[1].input;
  assert.equal(send2.metadata.promptLoopTask, 'Continue from AoE4_s1_HANDOFF_01.zip');
  assert.equal(send2.attachments.length, 3);
  assert.deepEqual(send2.attachments.slice(0, 2), [wf1.id, wf2.id]);
  assert.ok(!send2.attachments.includes(seed.id));
  const cp1Record = await fileStore.get(send2.attachments[2]);
  assert.equal(cp1Record.name, 'AoE4_s1_HANDOFF_01.zip');

  // Turn 2 completes in chat-2; rollover 2 must find AoE4_s2_HANDOFF_02.zip and open chat-3.
  activeSession = 'chat-2';
  manager.threads.get(send2.threadId).sessionId = 'chat-2';
  manager.finish({ status: 'completed', output: { answer: 'Phase 2 done', artifacts: [], sessionId: 'chat-2', sourceClientId: 'tab-2' } });
  await until(() => manager.sends.length === 3);
  const send3 = manager.sends[2].input;
  assert.equal(send3.metadata.promptLoopTask, 'Continue from AoE4_s2_HANDOFF_02.zip');
  assert.equal(send3.attachments.length, 3);
  assert.deepEqual(send3.attachments.slice(0, 2), [wf1.id, wf2.id]);
  assert.ok(!send3.attachments.includes(seed.id));
  const cp2Record = await fileStore.get(send3.attachments[2]);
  assert.equal(cp2Record.name, 'AoE4_s2_HANDOFF_02.zip');
  await controller.stop(send3.threadId);
});

test('Current chat library view does not query browser history for a brand-new Bridge chat without a sessionId', async t => {
  const { fileStore } = await makeStore(t);
  let historyReads = 0;
  const metadataStore = {
    getThread: async id => id === 'fresh-thread' ? { id: 'fresh-thread', sessionId: '', archived: false } : null,
  };
  const turnManager = {
    listTurns: async () => [],
    getItems: async () => [],
  };
  const bridge = {
    health: () => ({ clients: [{ id: 'tab-1', ready: true, url: 'https://chatgpt.com/c/unrelated-chat' }] }),
    readConversationHistory: async () => { historyReads += 1; return { status: 'available', messages: [] }; },
  };
  const files = new LoopFiles({
    fileStore, metadataStore, turnManager, bridge,
    existingChats: { historyView: async () => ({ items: [] }) },
  });
  const result = await files.list('fresh-thread', '', 'tab-1', { view: 'chat' });
  assert.deepEqual(result.files, []);
  assert.equal(historyReads, 0);
});

test('a failed replacement open can continue the saved Loop in its original chat without replaying the opener', async t => {
  const { root } = await makeStore(t);
  const manager = new Manager();
  let opens = 0;
  const dependencies = { turnManager: manager, store: new PromptLoopStore(root), checkIntervalMs: 5, continuationDelayMs: 5,
    bridge: { health: () => ({ clients: [{ id: 'source', ready: true, session: { id: 'original' } }] }) },
    rollover: { async open() { opens++; throw new Error('No window with id: 1863787764.'); } } };
  let published;
  const first = new PromptLoopController({ ...dependencies, notify: run => { published = run; } });
  const { loop } = await first.start({ threadId: 'target', sourceClientId: 'source', message: 'Original prompt',
    rules: { rollover: { maxTurnsPerChat: 2, unlimited: true } } });
  manager.finish({ status: 'completed', output: { answer: 'First result' } });
  await until(() => manager.sends.length === 2);
  manager.finish({ status: 'completed', output: { answer: 'Second result' } });
  const failed = await until(() => published?.status === 'failed' && published);
  assert.equal(failed.canContinueHere, true);
  assert.equal(failed.decision.rule, 'Turns per chat');
  const controller = new PromptLoopController(dependencies);
  await controller.ready;
  assert.equal(controller.get('target').canContinueHere, true);
  const address = { threadId: 'target', loopId: loop.id, finishedAt: failed.finishedAt };
  const draft = await controller.previewContinuation(address);
  assert.equal(draft.sessionId, 'original');
  assert.equal(manager.sends.length, 2);
  const resumed = await controller.continueSaved({ ...address, ...draft, sourceClientId: 'source', idempotencyKey: 'same-chat' });
  assert.equal(manager.sends.length, 3);
  assert.equal(resumed.loop.iteration, 3);
  assert.equal(resumed.loop.completedTurns, 2);
  assert.equal(resumed.loop.chats.length, 1);
  assert.equal(resumed.loop.pendingRollover, undefined);
  assert.equal(resumed.loop.canContinueHere, undefined);
  assert.equal(opens, 1);
  assert.deepEqual(manager.sends[2].options.loopBinding, { sourceClientId: 'source', sessionId: 'original' });
  manager.finish({ status: 'completed', output: { answer: 'Continued here' } });
  await until(() => manager.sends.length === 4 || opens > 1);
  assert.equal(opens, 1);
  assert.equal(manager.sends[3].input.threadId, 'target');
  const [stored] = await dependencies.store.loadRuns();
  assert.equal(stored.chats[0].completedTurns, 3);
  assert.equal(stored.chats[0].turnsAtReset, 2);
  manager.finish({ status: 'completed', output: { answer: 'Next interval finished' } });
  await until(() => controller.get('target').status === 'failed');
  assert.equal(opens, 2);
  assert.equal(controller.get('target').iteration, 4);
});

test('Loop keeps the exact checkpoint path when a repeated link has no download for its message', async t => {
  const { fileStore } = await makeStore(t);
  const reference = { name: 'state.tar.zst', url: 'sandbox:/mnt/data/run/state.tar.zst' };
  const other = { name: 'older.tar.zst', url: 'sandbox:/mnt/data/older.tar.zst' };
  const answer = (id, ...historyFiles) => ({ id, role: 'assistant', historyFiles });
  const original = answer('original-link', reference);
  const latest = answer('repeat', reference);
  const messages = [answer('different-version', other), original, answer('middle', reference), latest];
  const attempted = [];
  let failure = 'HISTORY_FILE_NOT_FOUND';
  const bridge = {
    health: () => ({ clients: [{ id: 'tab', ready: true, session: { id: thread.sessionId } }] }),
    readConversationHistory: async () => ({ status: 'available', source: 'conversation-record', messages }),
    async fetchArtifact(id, options) {
      options.validateDispatch('tab');
      const { historySource, url, name } = options.expectedArtifact;
      assert.equal(historySource.sessionId, thread.sessionId);
      assert.equal(url, reference.url);
      attempted.push(historySource.messageId);
      if (historySource.messageId !== original.id) throw Object.assign(new Error('Read failed'), { code: failure });
      return fileStore.putArtifact({ artifactId: id, name, content: 'verified original' });
    },
  };
  const completed = turn('last', []);
  completed.output.response.messageId = latest.id;
  completed.output.response.sourceClientId = 'tab';
  const checkpoints = new LoopCheckpoints({ fileStore, bridge, files: {
    threadHistory: async () => ({ thread, turns: [completed], items: [] }),
  }, metadataStore: { getThread: async () => thread }, turnManager: { getTurn: async () => completed } });
  const policy = { selector: 'glob', filename: '*.tar.zst' };
  const select = options => checkpoints.select(thread.id, policy, { sourceClientId: 'tab', retain: true, ...options });
  const selected = await select({ turnId: completed.id });
  assert.equal(selected.state, 'matched');
  assert.equal(selected.file.turnId, 'target:history:original-link');
  assert.equal((await fileStore.get(selected.file.id)).name, reference.name);
  assert.deepEqual(attempted.splice(0), ['repeat', 'middle', 'original-link']);
  const rollover = await select({ previousFailures: selected.missingReferences });
  assert.equal(rollover.file.id, selected.file.id);
  assert.deepEqual(attempted.splice(0), ['original-link']);

  for (const code of ['COMMAND_TIMEOUT', 'CHATGPT_RATE_LIMIT', 'ARTIFACT_MATERIALIZATION_FAILED', 'TRANSFER_INTEGRITY_INVALID']) {
    failure = code;
    assert.equal((await select()).code, failure);
    assert.deepEqual(attempted.splice(0), ['repeat']);
  }
  failure = 'HISTORY_FILE_NOT_FOUND';
  for (const barrier of [answer('version', other), answer('tie', reference, other),
    answer('other-path', { ...reference, url: 'sandbox:/mnt/data/different/state.tar.zst' })]) {
    messages[2] = barrier;
    assert.equal((await select()).state, 'invalid');
    assert.deepEqual(attempted.splice(0), ['repeat']);
  }
  messages.splice(1, 2);
  assert.equal((await select()).state, 'invalid');
  assert.deepEqual(attempted, ['repeat']);
});

for (const transient of [true, false]) {
  const name = transient ? 'a delayed checkpoint becomes available before rollover' : 'a repeated checkpoint falls back to the verified original after three retries';
  test(name, async t => {
    const delays = [];
    t.mock.method(timers, 'setTimeout', async ms => { delays.push(ms); });
    const { root, fileStore } = await makeStore(t);
    const store = new PromptLoopStore(root);
    const manager = new Manager();
    const files = new LoopFiles({ metadataStore: manager, turnManager: manager, fileStore,
      existingChats: { historyView: async () => ({ items: [] }) } });
    const link = { name: 'deliverable.tar.xz', url: 'sandbox:/mnt/data/deliverable.tar.xz' };
    const registry = new Map();
    const reads = [];
    const operations = new BridgeOperations({ fileStore, artifacts: registry, sendCommand: async (method, { artifact }) => {
      assert.equal(method, 'artifact.history.read');
      const message = artifact.historySource.messageId;
      reads.push(message);
      if (message === 'repeat' && (!transient || reads.length < 4)) {
        throw Object.assign(new Error('Unavailable'), { code: 'HISTORY_FILE_NOT_FOUND' });
      }
      return { name: link.name, bytes: Buffer.from('original bytes'), mime: 'application/x-xz' };
    }, historyArtifactClient: (sessionId, requested) => {
      assert.equal(sessionId, 'original');
      assert.equal(requested, 'source');
      return requested;
    } });
    const client = { id: 'source', ready: true, session: { id: 'original' } };
    const bridge = {
      health: () => ({ clients: [client] }),
      readConversationHistory: async () => ({ status: 'available', source: 'conversation-record',
        messages: ['owner', 'repeat'].map(id => ({ id, role: 'assistant', historyFiles: [link] })) }),
      registerObservedArtifacts: list => list.forEach(artifact => registry.set(artifact.id, artifact)),
      fetchArtifact: (id, opts) => operations.fetchArtifact(id, opts),
    };
    const checkpoints = new LoopCheckpoints({ bridge, files, turnManager: manager, metadataStore: manager, fileStore });
    let opens = 0;
    const controller = new PromptLoopController({ turnManager: manager, files, checkpoints, store, checkIntervalMs: 5,
      rollover: { open: async () => { opens++; return { sourceClientId: 'new-tab', browserTabId: 31 }; } } });
    await controller.start({ threadId: 'target', sourceClientId: 'source', message: 'Continue', rules: {
      checkpoint: { enabled: true, selector: 'glob', filename: '*.tar.xz', every: 1 },
      rollover: { maxTurnsPerChat: 1, checkpoint: 'required' },
    } });
    manager.finish({ status: 'completed', output: { answer: 'Continue', artifacts: [],
      response: { session: { id: 'original' }, sourceClientId: 'source', messageId: 'repeat' } } });
    await until(() => manager.sends.length === 2 || controller.get('target').status !== 'running');
    const current = controller.get('target');
    assert.equal(current.status, 'running', current.reason);
    assert.equal(opens, 1);
    assert.deepEqual(delays, [2000, 5000, 10000]);
    assert.deepEqual(reads, ['repeat', 'repeat', 'repeat', 'repeat', ...(transient ? [] : ['owner'])]);
    assert.equal(current.checkpointFailures.length, transient ? 0 : 1);
    assert.equal(current.checkpoints[0].turnId, transient ? 'target:history:repeat' : 'target:history:owner');
    assert.deepEqual(current.checkpoints.map(entry => entry.reason), ['Interval', 'Rollover']);
    assert.equal(current.checkpoints[0].id, current.checkpoints[1].id);
    assert.deepEqual(manager.sends[1].input.attachments, [current.checkpoints[0].id]);
    await controller.stop(manager.sends[1].input.threadId);
  });
}

test('a missing rollover file blocks the tab but allows an explicit same-chat continuation and later verification', async () => {
  const manager = new Manager();
  const client = { id: 'source', ready: true, session: { id: 'original' } };
  const file = { artifactId: 'history_latest', turnId: 'target:history:latest', name: 'checkpoint.tar.zst' };
  let opens = 0;
  let available = false;
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5,
    bridge: { health: () => ({ clients: [client] }) },
    checkpoints: { select: async (_id, _policy, { previousFailures }) => {
      if (!available) return { state: 'invalid', code: 'HISTORY_FILE_NOT_FOUND', message: 'Unavailable', file };
      assert.deepEqual(previousFailures, []);
      return { state: 'matched', file: { ...file, id: 'verified' } };
    } },
    rollover: { open: async () => { opens++; return { sourceClientId: 'new-tab', browserTabId: 31 }; } },
  });
  const { loop } = await controller.start({ threadId: 'target', sourceClientId: client.id, message: 'Continue', rules: {
    checkpoint: { enabled: true }, rollover: { maxTurnsPerChat: 1, checkpoint: 'required' },
  } });
  manager.finish({ status: 'completed', output: { answer: 'First step' } });
  const blocked = await until(() => controller.get('target').status === 'blocked' && controller.get('target'));
  assert.equal(opens, 0);
  assert.equal(blocked.canContinueHere, true);
  assert.equal(blocked.checkpointFailures.length, 1);
  const address = { threadId: 'target', loopId: loop.id, finishedAt: blocked.finishedAt };
  const draft = await controller.previewContinuation(address);
  assert.equal(manager.sends.length, 1);
  const result = await controller.continueSaved({ ...address, ...draft, sourceClientId: client.id, idempotencyKey: 'stay' });
  assert.equal(result.loop.iteration, 2);
  assert.equal(result.loop.id, loop.id);
  available = true;
  manager.finish({ status: 'completed', output: { answer: 'New step' } });
  await until(() => manager.sends.length === 3);
  assert.equal(opens, 1);
  assert.deepEqual(manager.sends[2].input.attachments, ['verified']);
  assert.equal(controller.get('target').checkpointFailures.length, 1);
  await controller.stop(manager.sends[2].input.threadId);
});

test('Loop gives the model the checkpoint rule and schedules snapshots by completed turns, even after a retry', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5, continuationDelayMs: 2 });
  const start = rules => controller.start({ threadId: 'target', sourceClientId: 'source', message: 'Keep working', rules });
  await assert.rejects(start({ checkpoint: { enabled: true, selector: 'exact', filename: 'a\nb.txt' } }), /safe checkpoint/);
  assert.equal(manager.sends.length, 0);
  const { loop } = await start({ maxErrors: 2, maxNoProgress: 0,
    checkpoint: { enabled: true, selector: 'glob', filename: String.raw`HANDOFF\_v\*.\*`, every: 2 },
    rollover: { maxTurnsPerChat: 3, checkpoint: 'required' },
  });
  const prompt = () => manager.sends.at(-1).input.message;
  assert.ok(prompt().includes('HANDOFF_v*.*'));
  assert.doesNotMatch(prompt(), /scheduled checkpoint|last planned turn/i);
  manager.finish({ status: 'completed', output: { answer: 'First step' } });
  await until(() => manager.sends.length === 2);
  const interval = prompt();
  assert.match(interval, /scheduled checkpoint/i);
  assert.match(interval, /downloadable/i);
  assert.ok(interval.includes(loop.signals.completion));
  manager.finish({ status: 'failed', error: { delivery: 'proved_not_started', message: 'Transient failure' } });
  await until(() => manager.sends.length === 3);
  assert.equal(prompt(), interval);
  manager.finish({ status: 'completed', output: { answer: 'Second step' } });
  await until(() => manager.sends.length === 4);
  assert.match(prompt(), /last planned turn/i);
  assert.ok(prompt().includes('HANDOFF_v*.*'));
  assert.doesNotMatch(prompt(), /scheduled checkpoint/i);
  await controller.stop('target');
});

test('a blocked filename mismatch survives restart and offers the exact last file only for a confirmed manual draft', async t => {
  const { root, fileStore } = await makeStore(t);
  const manager = new Manager();
  const store = new PromptLoopStore(root);
  const name = 'WORK_v15.tar.xz';
  const file = { name, url: 'sandbox:/mnt/data/' + name };
  const last = { id: 'answer-15', role: 'assistant', historyFiles: [file] };
  const record = { status: 'available', source: 'conversation-record', messages: [last] };
  const downloads = [];
  const bridge = {
    health: () => ({ clients: [{ id: 'source', session: { id: 'original' }, ready: true }] }),
    readConversationHistory: async () => record,
    async fetchArtifact(id, options) {
      options.validateDispatch('source');
      downloads.push(options.expectedArtifact);
      return fileStore.putArtifact({ artifactId: id, name, content: 'verified checkpoint bytes' });
    },
  };
  const files = new LoopFiles({ metadataStore: manager, turnManager: manager, fileStore,
    existingChats: { historyView: async () => ({ items: [] }) } });
  const checkpoints = new LoopCheckpoints({ bridge, files, turnManager: manager, metadataStore: manager, fileStore });
  const create = () => new PromptLoopController({ turnManager: manager, files, checkpoints, bridge, store, checkIntervalMs: 5,
    rollover: { open: () => assert.fail('No automatic transfer of a different file') } });
  const first = create();
  const rules = { maxNoProgress: 0, checkpoint: { enabled: true, selector: 'glob', filename: 'HANDOFF_v*.*', every: 10 },
    rollover: { checkpoint: 'required', maxTurnsPerChat: 1, openerMode: 'template', template: 'Resume from {{checkpointName}}' } };
  const { loop } = await first.start({ threadId: 'target', sourceClientId: 'source', message: 'Build the archive', rules });
  manager.finish({ status: 'completed', input: manager.sends[0].input, output: { answer: 'Checkpoint', artifacts: [],
    response: { session: { id: 'original' }, sourceClientId: 'source', messageId: last.id } } });
  await until(() => first.get('target').status === 'blocked');
  const blocked = first.get('target');
  assert.equal(blocked.checkpointStatus.code, 'CHECKPOINT_NAME_MISMATCH');
  assert.ok(blocked.reason.includes(name));
  assert.equal(blocked.canContinueHere, true);
  assert.deepEqual(downloads, []);

  // The actual saved run predates structured mismatch codes.
  const [saved] = await store.loadRuns();
  saved.checkpointStatus = { state: 'none', message: 'No eligible checkpoint matched in a completed turn' };
  await store.saveRun(saved);
  const restored = create();
  await restored.ready;
  assert.equal(restored.get('target').canContinueHere, true);
  const request = { threadId: 'target', loopId: loop.id, finishedAt: saved.finishedAt, sourceClientId: 'source' };
  const continuation = await restored.previewContinuation(request);
  assert.ok(continuation.message.includes('HANDOFF_v*.*'));
  await assert.rejects(restored.prepareRollover(request), /No eligible checkpoint matched/);
  const offered = await restored.prepareRollover({ ...request, offerAlternative: true });
  assert.equal(offered.alternative.name, name);
  assert.equal(offered.attachments, undefined);
  const confirm = () => restored.prepareRollover({ ...request, confirmedAlternative: offered.alternative });
  await assert.rejects(restored.prepareRollover({ ...request, confirmedAlternative: { ...offered.alternative, name: 'other' } }));
  record.messages = [{ ...last, id: 'other' }];
  await assert.rejects(confirm());
  record.messages = [last, { id: 'next', role: 'user' }];
  await assert.rejects(confirm());
  record.messages = [last];
  last.historyFiles.push({ name: 'extra.csv', url: 'sandbox:/mnt/data/extra.csv' });
  await assert.rejects(confirm());
  last.historyFiles.pop();
  last.historyFiles[0] = { ...file, url: 'sandbox:/mnt/data/another/' + name };
  await assert.rejects(confirm());
  last.historyFiles[0] = file;
  record.partial = true;
  await assert.rejects(confirm());
  record.partial = false;
  assert.deepEqual(downloads, []);
  const draft = await confirm();
  assert.equal(draft.opener, 'Resume from ' + name);
  assert.equal(draft.checkpoint.artifactId, offered.alternative.artifactId);
  assert.equal(draft.checkpoint.turnId, offered.alternative.turnId);
  assert.equal(draft.attachments[0].name, name);
  assert.equal((await fileStore.get(draft.checkpoint.id)).sha256, draft.checkpoint.sha256);
  assert.deepEqual(downloads, [{ name, url: file.url, historySource: { sessionId: 'original', messageId: last.id } }]);
  assert.deepEqual((await store.loadRuns())[0], saved);
  assert.equal(manager.threads.size, 1);
  assert.equal(manager.sends.length, 1);
  const resumed = await restored.continueSaved({ ...request, ...continuation, idempotencyKey: 'same-chat' });
  assert.equal(resumed.loop.id, loop.id);
  assert.equal(resumed.loop.iteration, 2);
  assert.equal(manager.sends[1].input.sessionId, 'original');
  assert.equal(resumed.loop.policy.checkpoint.filename, rules.checkpoint.filename);
  await restored.stop('target');
});

test('Loop corrects a missed name on the next prompt and counts a history-only file without saving a snapshot', async t => {
  const { fileStore } = await makeStore(t);
  const manager = new Manager();
  const messages = [];
  const bridge = {
    health: () => ({ clients: [{ id: 'source', session: { id: 'original' }, ready: true }] }),
    readConversationHistory: async () => ({ status: 'available', source: 'conversation-record', messages }),
    async fetchArtifact(id, { expectedArtifact }) {
      assert.equal(expectedArtifact.historySource.messageId, 'second');
      return fileStore.putArtifact({ artifactId: id, name: expectedArtifact.name, content: 'updated work' });
    },
  };
  const checkpoints = new LoopCheckpoints({ bridge, turnManager: manager, metadataStore: manager, fileStore });
  const controller = new PromptLoopController({ turnManager: manager, checkpoints, bridge, continuationDelayMs: 1 });
  const finish = (messageId, name) => {
    messages.push({ role: 'assistant', id: messageId, historyFiles: [{ name, url: 'sandbox:/mnt/data/' + name }] });
    manager.finish({ status: 'completed', output: { answer: 'Progress', artifacts: [],
      response: { session: { id: 'original' }, sourceClientId: 'source', messageId } } });
  };
  await controller.start({ threadId: 'target', message: 'Keep working', rules: {
    maxNoProgress: 2, checkpoint: { enabled: true, selector: 'exact', filename: 'state.txt', every: 0 },
  } });
  const unexpected = 'Do something unrelated.txt';
  finish('first', unexpected);
  await until(() => manager.sends.length === 2);
  assert.match(manager.sends[1].input.message, /did not match.*exact filename "state.txt"/);
  assert.ok(!manager.sends[1].input.message.includes(unexpected));
  finish('second', 'state.txt');
  await until(() => manager.sends.length === 3);
  assert.doesNotMatch(manager.sends[2].input.message, /did not match/);
  const active = controller.get('target');
  assert.equal(active.noProgress, 0);
  assert.equal(active.checkpointStatus.state, 'matched');
  assert.deepEqual(active.checkpoints, []);
  await controller.stop('target');
});
