import assert from 'node:assert/strict';
import { on } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MetadataStore } from '../src/metadataStore.js';
import { FileStore } from '../src/fileStore.js';
import { TurnManager } from '../src/turnManager.js';
import { CodexRpcServer } from '../src/codexRpcServer.js';
import { RequestTerminalCode } from '../src/bridge/state/requestEvents.js';

async function waitForTurnStatus(manager, turnId, expectedStatus = 'completed', { timeoutMs = 1500, intervalMs = 25 } = {}) {
  const startedAt = Date.now();
  let turn = null;
  while (Date.now() - startedAt <= timeoutMs) {
    turn = await manager.getTurn(turnId);
    if (turn?.status === expectedStatus) return turn;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`Timed out waiting for turn ${turnId} to become ${expectedStatus}; last status: ${turn?.status || 'unknown'}`);
}

function fakeBridge() {
  return {
    async listModels() { return { models: [{ label: 'GPT Test' }], current: null }; },
    async listEfforts() { return { efforts: [{ label: 'high' }], current: null }; },
    async sendRequest(request, callbacks) {
      callbacks.onThinkingUpdate?.('thinking');
      callbacks.onAnswerUpdate?.('answer');
      callbacks.onArtifactUpdate?.([]);
      return { id: request.requestId, answer: 'answer', thinking: 'thinking', artifacts: [], session: { id: 'session_test' } };
    },
    cancelActive() { return 1; },
    async fetchArtifact() { throw new Error('not used'); },
  };
}

test('only a canonical limit from the expected new Loop source binds an unbound thread', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-limit-binding-'));
  const metadataStore = new MetadataStore(root);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  let evidence;
  const manager = new TurnManager({ metadataStore, bridge: { async sendRequest() {
    if (evidence.concurrentSession) await metadataStore.updateThread(evidence.threadId, { sessionId: evidence.concurrentSession });
    throw Object.assign(new Error('ChatGPT reached the conversation length limit'), {
      code: 'CHATGPT_CONVERSATION_LIMIT', canonicalTerminal: { code: evidence.terminal },
      extra: { conversationLimit: { sessionId: evidence.sessionId, sourceClientId: evidence.sourceClientId } },
    });
  } } });
  for (const [changes, expected] of [
    [{}, 'new-conversation'],
    [{ sourceClientId: 'other-tab' }, ''],
    [{ sessionId: 'already-used' }, ''],
    [{ terminal: 'effect_failed' }, ''],
    [{ concurrentSession: 'bound-elsewhere' }, 'bound-elsewhere'],
  ]) {
    const thread = await manager.createThread({ title: 'Rollover source' });
    evidence = { threadId: thread.id, sourceClientId: 'owned-tab', sessionId: 'new-conversation',
      terminal: RequestTerminalCode.CHATGPT_CONVERSATION_LIMIT, ...changes };
    const turnId = `limit-${thread.id}`;
    const events = on(manager, `turn:${turnId}`, { signal: AbortSignal.timeout(5_000) });
    await manager.startTurn({ id: turnId, threadId: thread.id, message: 'A new Loop message', newSession: true,
      sourceClientId: 'owned-tab', metadata: { promptLoopId: 'test-loop' } }, {
      signal: new AbortController().signal,
      loopBinding: { sourceClientId: 'owned-tab', previousSessionIds: ['already-used'] },
    });
    for await (const [event] of events) {
      if (event.type === 'turn/failed') break;
    }
    const failed = await manager.getTurn(turnId);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error.code, 'CHATGPT_CONVERSATION_LIMIT');
    assert.equal((await manager.getThread(thread.id)).sessionId, expected);
  }
});

test('MetadataStore stores threads, turns, and items', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-meta-'));
  const store = new MetadataStore(dir);
  await store.ready;
  const thread = await store.createThread({ id: 'thread_test', title: 'Test', cwd: '/tmp/project' });
  assert.equal(thread.id, 'thread_test');

  const turn = await store.createTurn({ id: 'turn_test', threadId: thread.id, input: { message: 'hello' } });
  assert.equal(turn.threadId, thread.id);

  const item = await store.createItem({ id: 'item_test', threadId: thread.id, turnId: turn.id, type: 'user_message', content: { text: 'hello' } });
  assert.equal(item.type, 'user_message');

  assert.equal((await store.listThreads()).length, 1);
  assert.equal((await store.listTurns({ threadId: thread.id })).length, 1);
  assert.equal((await store.listItems({ turnId: turn.id })).length, 1);
});

test('JSON metadata updates preserve legacy history without rewriting the snapshot', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-json-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const basePath = path.join(dir, 'metadata.json');
  const base = JSON.stringify({
    threads: { original: { id: 'original', title: 'Imported chat' } },
    turnEvents: { first: [{ type: 'turn/queued', data: {} }] },
  });
  await fs.writeFile(basePath, base);
  await fs.writeFile(path.join(dir, 'metadata.sqlite'), 'A pre-existing database with an unsupported format');
  const store = new MetadataStore(dir);
  await store.ready;
  assert.equal(store.mode, 'json');
  await store.createTurn({ id: 'first', threadId: 'original', idempotencyKey: 'submit-1' });
  await store.createItem({ id: 'answer', turnId: 'first', threadId: 'original', type: 'agent_message' });
  await Promise.all([
    store.addTurnEvent('first', { type: 'prompt.sent', data: { accepted: true } }),
    store.addTurnEvent('first', { type: 'turn/completed' }),
    store.updateItem('answer', { content: { text: 'Ready' } }),
  ]);
  assert.deepEqual(await Promise.all([
    store.bindUnboundThreadSession('original', 'retained-session'),
    store.bindUnboundThreadSession('original', 'later-session'),
  ]), [true, false]);
  assert.equal(await fs.readFile(basePath, 'utf8'), base);

  const eventsDirectory = path.join(dir, 'metadata-records');
  const journal = (await fs.readdir(eventsDirectory)).find(name => name.endsWith('.jsonl'));
  await fs.appendFile(path.join(eventsDirectory, journal), '{"unfinished":');
  const reopened = new MetadataStore(dir);
  await reopened.ready;
  assert.equal((await reopened.getThread('original')).title, 'Imported chat');
  assert.equal((await reopened.getThread('original')).sessionId, 'retained-session');
  assert.equal((await reopened.getTurnByIdempotencyKey('submit-1')).id, 'first');
  assert.equal((await reopened.getItem('answer')).content.text, 'Ready');
  assert.deepEqual((await reopened.listTurnEvents('first')).map(event => event.type), ['turn/queued', 'prompt.sent', 'turn/completed']);
  await reopened.addTurnEvent('first', { type: 'test/reopened' });
  const next = new MetadataStore(dir);
  await next.ready;
  assert.equal((await next.listTurnEvents('first')).at(-1).type, 'test/reopened');
});

test('TurnManager creates a queued turn and completes it through the bridge', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-turn-'));
  const metadataStore = new MetadataStore(dir);
  const manager = new TurnManager({ bridge: fakeBridge(), metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const thread = await manager.createThread({ title: 'Thread' });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'hello' });
  assert.equal(turn.status, 'queued');

  const completed = await waitForTurnStatus(manager, turn.id, 'completed');
  assert.equal(completed.status, 'completed');
  const items = await manager.getItems({ turnId: turn.id });
  assert.ok(items.some((item) => item.type === 'user_message'));
  assert.ok(items.some((item) => item.type === 'agent_message'));
});

test('CodexRpcServer supports initialize and thread/create', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-rpc-'));
  const metadataStore = new MetadataStore(dir);
  const manager = new TurnManager({ bridge: fakeBridge(), metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge: fakeBridge(), fileStore: {}, metadataStore });

  const init = await rpc.handleMessage({ id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.capabilities.threads, true);

  const created = await rpc.handleMessage({ id: 2, method: 'thread/create', params: { title: 'RPC Thread' } }, { trusted: true });
  assert.match(created.result.thread.id, /^thread_/);
});

test('Codex RPC applies reasoning effort immediately to the selected ChatGPT tab', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-rpc-intelligence-'));
  const metadataStore = new MetadataStore(dir);
  const calls = [];
  const bridge = {
    ...fakeBridge(),
    async applyIntelligence(settings, target) {
      calls.push({ settings, target });
      return { effortApplied: true, intelligence: { selectedEffort: { id: settings.effort } } };
    },
  };
  const turnManager = new TurnManager({ bridge, metadataStore });
  const server = new CodexRpcServer({ turnManager, bridge, metadataStore });
  const apply = params => server.handleMessage({ id: 1, method: 'intelligence/apply', params }, { trusted: true });

  assert.match((await apply({ effort: 'medium' })).error.message, /Choose a ChatGPT tab/);
  assert.equal((await apply({ sourceClientId: 'target-tab', effort: 'medium' })).result.intelligence.selectedEffort.id, 'medium');
  assert.deepEqual(calls, [{ settings: { model: '', effort: 'medium' }, target: { sourceClientId: 'target-tab' } }]);
  assert.deepEqual(await turnManager.listTurns({}), []);
});

test('Codex RPC opens a source-bound tab, sends a new chat, and records only confirmed steering', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-rpc-chat-'));
  const metadataStore = new MetadataStore(dir);
  let allowCompletion;
  const finish = new Promise(resolve => { allowCompletion = resolve; });
  let recordSubmission;
  const submitted = new Promise(resolve => { recordSubmission = resolve; });
  const actions = [];
  const bridge = {
    async openBrowserTab(options) {
      actions.push(options);
      return { tabId: 7, client: { id: 'tab-test', launchToken: 'internal' } };
    },
    async sendRequest(request) {
      recordSubmission(request);
      await finish;
      return { answer: 'Confirmed', artifacts: [], session: { id: 'session-new' } };
    },
    async steerRequest(turnId, message) {
      if (message === 'rejected') throw new Error('Browser did not confirm the correction');
      actions.push([turnId, message]);
    },
  };
  const turnManager = new TurnManager({ bridge, metadataStore, resultResolver: {
    async resolve() { return { type: 'text', text: 'Confirmed' }; },
  } });
  const fileStore = { async get() { return { name: 'weather.txt', mime: 'text/plain', size: 12, path: '/private/file' }; } };
  const server = new CodexRpcServer({ turnManager, bridge, metadataStore, fileStore });
  const rpc = (method, params) => server.handleMessage({ id: 1, method, params }, { trusted: true });

  const tab = await rpc('browser/tabs/open', { sourceClientId: 'original-tab' });
  assert.deepEqual(tab.result, { sourceClientId: 'tab-test', browserTabId: 7 });
  assert.deepEqual(actions.shift(), { sourceClientId: 'original-tab', allowSystemFallback: true, active: true });
  await rpc('browser/tabs/open', { sourceClientId: 'original-tab', active: false });
  assert.deepEqual(actions.shift(), { sourceClientId: 'original-tab', allowSystemFallback: true, active: false });
  const { result: { turn } } = await rpc('turn/start', {
    message: 'New chat', newSession: true, autoOpenTab: true, attachments: ['weather-upload'],
  });
  try {
    const request = await submitted;
    assert.equal(request.newSession, true);
    assert.equal(request.autoOpenTab, true);
    assert.equal(request.sessionId, '');
    assert.match((await rpc('turn/steer', { turnId: turn.id, message: 'rejected' })).error.message, /did not confirm/);
    assert.equal((await rpc('turn/steer', { turnId: turn.id, message: 'Use metric units' })).result.item.type, 'steering_message');
    assert.deepEqual(actions, [[turn.id, 'Use metric units']]);
    const { result } = await rpc('turn/get', { turnId: turn.id, view: 'chat' });
    assert.deepEqual(result.items.find(item => item.type === 'user_message').attachments,
      [{ fileId: 'weather-upload', name: 'weather.txt', mime: 'text/plain', size: 12 }]);
    assert.deepEqual(result.items.filter(item => item.type === 'steering_message').map(item => item.content.text),
      ['Use metric units']);
  } finally {
    allowCompletion();
    await waitForTurnStatus(turnManager, turn.id);
  }
});

test('CodexRpcServer reconciles historical artifacts only from the thread session tab', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-rpc-reconcile-'));
  const metadataStore = new MetadataStore(dir);
  await metadataStore.ready;
  const thread = await metadataStore.createThread({ id: 'thread_images', title: 'Images', sessionId: 'session-images' });
  const calls = [];
  const bridge = {
    health() {
      return {
        selectedClientId: '',
        clients: [
          { id: 'tab-other', compatible: true, session: { id: 'session-other' } },
          { id: 'tab-images', compatible: true, session: { id: 'session-images' } },
        ],
      };
    },
    async recoverResponses(options) {
      calls.push(options);
      return [{ turnKey: 'assistant-image', artifacts: [{ id: 'image-one', kind: 'image' }] }];
    },
  };
  const rpc = new CodexRpcServer({
    turnManager: { getThread: (id) => metadataStore.getThread(id), on() {} },
    bridge,
    fileStore: {},
    metadataStore,
  });

  const response = await rpc.handleMessage({
    id: 1,
    method: 'thread/reconcile',
    params: { threadId: thread.id, limit: 7, timeoutMs: 9_000 },
  }, { trusted: true });

  assert.equal(response.result.available, true);
  assert.equal(response.result.sourceClientId, 'tab-images');
  assert.deepEqual(response.result.candidates[0].artifacts.map((artifact) => artifact.id), ['image-one']);
  assert.deepEqual(calls, [{ sourceClientId: 'tab-images', limit: 7, timeoutMs: 9_000 }]);
});

test('TurnManager stores final answer from done response even without answer snapshots', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-turn-final-answer-'));
  const metadataStore = new MetadataStore(dir);
  const bridge = {
    async sendRequest(request, callbacks) {
      callbacks.onArtifactUpdate?.([]);
      return { id: request.requestId, requestId: request.requestId, answer: 'final only answer', thinking: '', artifacts: [], session: { id: 'session_final' } };
    },
    cancelActive() { return 1; },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer, answer: response.answer }; } } });
  const thread = await manager.createThread({ title: 'Thread' });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'hello' });

  const completed = await waitForTurnStatus(manager, turn.id, 'completed');
  assert.equal(completed.status, 'completed');
  const items = await manager.getItems({ turnId: turn.id });
  const message = items.find((item) => item.type === 'agent_message');
  assert.equal(message?.content?.text, 'final only answer');
});

test('TurnManager preserves structured response blocks and multiple reasoning phases from bridge progress', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-turn-structured-'));
  const metadataStore = new MetadataStore(dir);
  const phaseA = { id: 'phase-a', key: 'phase-a', kind: 'thinking', text: 'First visible phase', revision: 2, state: 'completed', active: false, visible: false };
  const phaseBActive = { id: 'phase-b', key: 'phase-b', kind: 'thinking', text: 'Second visible phase', revision: 1, state: 'active', active: true, visible: true };
  const phaseBDone = { ...phaseBActive, revision: 2, state: 'completed', active: false, visible: false };
  const responseBlocks = [
    { index: 0, type: 'paragraph', text: 'Use `x`.', inlineCode: ['x'], markdown: 'Use `x`.' },
    { index: 1, type: 'code_block', language: 'javascript', code: 'const x = 1;', markdown: '```javascript\nconst x = 1;\n```' },
  ];
  const codeBlockDiagnostics = [{ index: 1, language: 'javascript', source: 'preceding-sibling', domContext: '<div>JavaScript</div>' }];
  const parserAudit = { version: 1, coverage: { visibleTextLeaves: 4, contentLeaves: 3, interfaceLeaves: 1, unknownLeaves: 0, unknownVisualElements: 0, duplicateLeaves: 0, classifiedLeaves: 4, coveragePercent: 100 }, unknownItems: [] };
  const bridge = {
    async sendRequest(request, callbacks) {
      callbacks.onThinkingUpdate?.('First visible phase', { type: 'thinking.snapshot' });
      callbacks.onProgressUpdate?.('', { type: 'assistant.progress.snapshot', items: [phaseA, phaseBActive] });
      callbacks.onThinkingUpdate?.('', { type: 'thinking.snapshot' });
      callbacks.onProgressUpdate?.('', { type: 'assistant.progress.snapshot', items: [phaseA, phaseBDone] });
      return {
        id: request.requestId,
        requestId: request.requestId,
        answer: 'Use `x`.\n\n```javascript\nconst x = 1;\n```',
        thinking: '',
        reasoningHistory: [phaseA, phaseBDone],
        progressItems: [phaseA, phaseBDone],
        responseBlocks,
        codeBlocks: [{ index: 1, language: 'javascript', code: 'const x = 1;', markdown: '```javascript\nconst x = 1;\n```' }],
        codeBlockDiagnostics,
        parserAudit,
        artifacts: [],
        session: { id: 'session_structured' },
        format: 'markdown',
      };
    },
    cancelActive() { return 1; },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const thread = await manager.createThread({ title: 'Structured Thread' });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'show structured output' });
  await waitForTurnStatus(manager, turn.id, 'completed');
  const items = await manager.getItems({ turnId: turn.id });
  const reasoning = items.filter((item) => item.type === 'reasoning');
  const message = items.find((item) => item.type === 'agent_message');
  assert.deepEqual(reasoning.map((item) => item.content.logicalId), ['phase-a', 'phase-b']);
  assert.deepEqual(reasoning.map((item) => item.content.text), ['First visible phase', 'Second visible phase']);
  assert.ok(reasoning.every((item) => item.status === 'completed'));
  assert.deepEqual(message.content.blocks, responseBlocks);
  assert.equal(message.content.codeBlocks[0].code, 'const x = 1;');
  assert.deepEqual(message.content.codeBlockDiagnostics, codeBlockDiagnostics);
  assert.deepEqual(message.content.parserAudit, parserAudit);
  assert.equal(message.content.format, 'markdown');
});

test('TurnManager publishes the exact completed message sources without delaying turn completion', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-turn-sources-'));
  const metadataStore = new MetadataStore(dir);
  const bridge = fakeBridge();
  const send = bridge.sendRequest;
  bridge.sendRequest = async (...args) => ({
    ...await send(...args),
    parserAudit: { hasCitationControls: true }, messageId: 'native-assistant', sourceClientId: 'source-tab',
  });
  let releaseHistory;
  const historyReady = new Promise(resolve => { releaseHistory = resolve; });
  const sources = [{ label: 'First source', url: 'https://example.com/source' }];
  bridge.readConversationHistory = async (sessionId, options) => {
    assert.equal(sessionId, 'session_test');
    assert.deepEqual(options, { sourceClientId: 'source-tab', sourceMessageId: 'native-assistant', background: true });
    await historyReady;
    return { status: 'available', source: 'conversation-record', conversationId: sessionId, messages: [
      { id: 'unrelated', role: 'assistant', sources: [{ label: 'Other', url: 'https://example.org' }] },
      { id: 'native-assistant', role: 'assistant', sources },
    ] };
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: {
    async resolve(_job, response) { return { type: 'text', text: response.answer }; },
  } });
  const { id: threadId } = await manager.createThread();
  const { turn } = await manager.startTurn({ threadId, input: 'Show sources' });
  await waitForTurnStatus(manager, turn.id, 'completed');
  const before = (await manager.getItems({ turnId: turn.id })).find(item => item.type === 'agent_message');
  assert.equal(before.content.sources, undefined);
  const published = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Missing sources notification')), 1500);
    const check = ({ method, params }) => {
      if (method !== 'item/agentMessage/sources') return;
      clearTimeout(timer);
      manager.off('notification', check);
      resolve(params);
    };
    manager.on('notification', check);
  });
  releaseHistory();
  assert.equal((await published).itemId, before.id);
  assert.deepEqual((await metadataStore.getItem(before.id)).content, { ...before.content, sources });
});

test('TurnManager serializes rapid answer snapshots into one agent message', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-turn-answer-race-'));
  const metadataStore = new MetadataStore(dir);
  await metadataStore.ready;
  const createItem = metadataStore.createItem.bind(metadataStore);
  metadataStore.createItem = async (input) => {
    if (input?.type === 'agent_message') await new Promise((resolve) => setTimeout(resolve, 20));
    return await createItem(input);
  };
  const bridge = {
    async sendRequest(request, callbacks) {
      callbacks.onAnswerUpdate?.('MODEL');
      callbacks.onAnswerUpdate?.('MODEL_EFFORT');
      callbacks.onAnswerUpdate?.('MODEL_EFFORT_OK');
      return {
        id: request.requestId,
        requestId: request.requestId,
        answer: 'MODEL_EFFORT_OK',
        thinking: '',
        artifacts: [],
        session: { id: 'session_answer_race' },
      };
    },
    cancelActive() { return 1; },
  };
  const manager = new TurnManager({
    bridge,
    metadataStore,
    resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } },
  });
  const thread = await manager.createThread({ title: 'Answer race' });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'answer exactly' });
  await waitForTurnStatus(manager, turn.id, 'completed');
  const messages = (await manager.getItems({ turnId: turn.id })).filter((item) => item.type === 'agent_message');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].status, 'completed');
  assert.equal(messages[0].content.text, 'MODEL_EFFORT_OK');
});

test('attaching an existing chat imports its history once and sends follow-ups to the same session', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-existing-chat-'));
  const metadataStore = new MetadataStore(dir);
  const calls = [];
  const bridge = {
    ...fakeBridge(),
    health: () => ({ clients: [{ id: 'tab', session: { id: 'new' }, activeRequest: { requestId: 'running-other-chat' } }] }),
    async listSessions(options) {
      assert.equal(options.sourceClientId, 'tab');
      return [{ id: 'new' }, { id: 'other_session', title: 'Existing chat' }, { id: 'session_test', title: 'Existing chat' }];
    },
    async selectSession(id, options) { calls.push(['select', id, options.sourceClientId]); },
    async readConversationHistory(id, options) {
      calls.push(['history', id, options.sourceClientId, options.allowUnlisted]);
      return { status: 'available', source: 'conversation-record', messages: [{ id: 'u1', role: 'user', text: 'Earlier question' }, { id: 'a1', role: 'assistant', text: 'Earlier answer' }] };
    },
    async sendRequest(request, callbacks) {
      calls.push(['send', request.sessionId]);
      return fakeBridge().sendRequest(request, callbacks);
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const list = await call('thread/existing/list', { sourceClientId: 'tab' });
  assert.deepEqual(list.result.chats, [{ id: 'other_session', title: 'Existing chat' }, { id: 'session_test', title: 'Existing chat' }]);
  const params = { sessionId: 'session_test', sourceClientId: 'tab' };
  const attached = await call('thread/attach', params);
  const threadId = attached.result.thread.id;
  assert.equal(attached.result.thread.sessionId, 'session_test');
  assert.equal(attached.result.thread.metadata.importedMessages, undefined);
  const reused = await call('thread/attach', params);
  assert.equal(reused.result.thread.id, threadId);
  assert.equal(reused.result.reused, true);
  assert.ok((await call('thread/attach', { ...params, sessionId: 'missing' })).error);
  const before = await call('thread/get', { threadId, includeItems: true });
  assert.deepEqual(before.result.items.map(item => item.content.text), ['Earlier question', 'Earlier answer']);
  assert.deepEqual(before.result.turns, []);
  assert.ok((await call('turn/start', { threadId, message: 'wrong', newSession: true })).error);
  const started = await call('turn/start', { threadId, message: 'Follow up', sourceClientId: 'tab' });
  await waitForTurnStatus(manager, started.result.turn.id);
  const after = await call('thread/get', { threadId, includeItems: true });
  assert.deepEqual(after.result.items.filter(item => ['user_message', 'agent_message'].includes(item.type)).map(item => item.content.text), ['Earlier question', 'Earlier answer', 'Follow up', 'answer']);
  assert.deepEqual(calls, [['history', 'session_test', 'tab', false], ['send', 'session_test']]);
  const unlisted = { ...params, sessionId: 'unlisted', conversationUrl: 'https://chatgpt.com/c/unlisted' };
  assert.match((await call('thread/attach', { ...unlisted, sessionId: 'other_session' })).error.message, /does not match/);
  assert.equal((await call('thread/attach', unlisted)).result.thread.sessionId, 'unlisted');
  assert.deepEqual(calls.at(-1), ['history', 'unlisted', 'tab', true]);
});

test('imported history keeps same-name files with their respective answers', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-history-files-'));
  const metadataStore = new MetadataStore(dir);
  const descriptors = new Map();
  const historyFiles = [{ name: 'result.csv', url: 'sandbox:/mnt/data/result.csv' }];
  const historyAttachments = [{ name: 'seed.txt', size: 12, mime: 'text/plain', attachmentIndex: 0 }];
  const bridge = {
    ...fakeBridge(),
    health: () => ({ clients: [{ id: 'tab', session: { id: 'session_test' } }] }),
    async listSessions() { return [{ id: 'session_test', title: 'Existing chat' }]; },
    async readConversationHistory() {
      return { status: 'available', source: 'conversation-record', messages: [
        { id: 'u1', role: 'user', text: '', historyAttachments },
        { id: 'a1', role: 'assistant', text: 'First file', historyFiles },
        { id: 'u2', role: 'user', text: 'Again' },
        { id: 'a2', role: 'assistant', text: 'Second file', historyFiles },
      ] };
    },
    registerObservedArtifacts(files) { for (const file of files) descriptors.set(file.id, file); },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: {} });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const attached = await call('thread/attach', { sessionId: 'session_test', sourceClientId: 'tab' });
  const params = { threadId: attached.result.thread.id, includeItems: true, view: 'chat' };
  const { result: { items } } = await call('thread/get', params);
  assert.deepEqual(items.map(item => item.type), ['user_message', 'agent_message', 'artifact', 'user_message', 'agent_message', 'artifact']);
  const [upload] = items[0].attachments;
  assert.deepEqual(upload, { name: 'seed.txt', size: 12, mime: 'text/plain', artifactId: upload.artifactId });
  assert.match(upload.artifactId, /^history_upload_/);
  assert.equal(items[2].turnId, items[1].turnId);
  assert.equal(items[5].turnId, items[4].turnId);
  assert.notEqual(items[2].artifactId, items[5].artifactId);
  assert.deepEqual([...descriptors.values()].map(file => file.historySource), [
    { sessionId: 'session_test', messageId: 'u1', attachmentIndex: 0 },
    { sessionId: 'session_test', messageId: 'a1' }, { sessionId: 'session_test', messageId: 'a2' },
  ]);
  assert.deepEqual((await call('thread/get', params)).result.items, items);
  const uploadIdentity = 'a'.repeat(64);
  historyAttachments[0].uploadIdentity = uploadIdentity;
  await call('thread/history/refresh', { threadId: params.threadId, sourceClientId: 'tab' });
  const { result: { items: refreshed } } = await call('thread/get', params);
  const [verifiedUpload] = refreshed[0].attachments;
  assert.notEqual(verifiedUpload.artifactId, upload.artifactId);
  assert.deepEqual(verifiedUpload, { ...upload, artifactId: verifiedUpload.artifactId });
  assert.ok(!JSON.stringify(refreshed).includes(uploadIdentity));
  assert.deepEqual(descriptors.get(verifiedUpload.artifactId).historySource,
    { sessionId: 'session_test', messageId: 'u1', attachmentIndex: 0, uploadIdentity });
  assert.deepEqual(refreshed.slice(1), items.slice(1));
});

test('history fallback navigates only an idle tab and refreshes only the imported prefix', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-existing-fallback-'));
  const metadataStore = new MetadataStore(dir);
  let current = 'other';
  let generating = true;
  let activeRequest = { requestId: 'busy' };
  let reads = 0;
  let navigations = 0;
  const bridge = {
    ...fakeBridge(),
    health: () => ({ clients: [{ id: 'tab', session: { id: current }, activeRequest }] }),
    async listSessions() { return [{ id: 'session_test', title: 'Branch' }]; },
    async readConversationHistory() {
      reads++;
      if (current !== 'session_test') return { status: 'unavailable', reason: 'http_404', sourceGenerating: generating };
      return { status: 'available', source: 'visible-dom', partial: true, reason: 'http_404',
        messages: [{ id: 'u1', role: 'user', text: `Question ${reads}` }] };
    },
    async selectSession(id, options) {
      assert.equal(options.onlyIfIdle, true);
      navigations++;
      current = id;
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const params = { sessionId: 'session_test', sourceClientId: 'tab' };
  assert.match((await call('thread/attach', params)).error.message, /http_404/);
  assert.equal(navigations, 0);
  assert.equal((await metadataStore.listThreads()).length, 0);
  generating = false;
  activeRequest = null;
  const attached = await call('thread/attach', params);
  const threadId = attached.result.thread.id;
  assert.equal(navigations, 1);
  assert.equal(attached.result.thread.metadata.importedHistory.partial, true);
  assert.equal((await call('thread/attach', { ...params, refreshHistory: true })).result.refreshed, true);
  const before = await call('thread/get', { threadId, includeItems: true });
  assert.deepEqual(before.result.items.map(item => item.content.text), ['Question 4']);
  const started = await call('turn/start', { threadId, message: 'Continue', sourceClientId: 'tab' });
  await waitForTurnStatus(manager, started.result.turn.id);
  const refreshed = await call('thread/attach', { ...params, refreshHistory: true });
  assert.match(refreshed.error.message, /Cannot safely align/);
  assert.equal(reads, 5);
  assert.equal(navigations, 1);
});

test('loops on different browser clients progress independently and stop only their own request', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-parallel-loops-'));
  const metadataStore = new MetadataStore(dir);
  const calls = [];
  const aborted = [];
  const bridge = {
    ...fakeBridge(),
    async sendRequest(request, _callbacks, { signal }) {
      return await new Promise((resolve, reject) => {
        const finish = answer => {
          signal.removeEventListener('abort', abort);
          resolve({ id: request.requestId, answer, artifacts: [], session: { id: request.sessionId } });
        };
        const abort = () => {
          aborted.push(request.sourceClientId);
          reject(Object.assign(new Error(String(signal.reason || 'cancelled')), { name: 'AbortError' }));
        };
        calls.push({ request, finish });
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
      });
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const a = await manager.createThread({ sessionId: 'session-a' });
  const b = await manager.createThread({ sessionId: 'session-b' });
  const until = async predicate => {
    const end = Date.now() + 6000;
    while (Date.now() < end) {
      if (await predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('Timed out waiting for independent loop progress');
  };
  const marker = entry => entry.request.message.match(/BRIDGEDONE-[a-f0-9]+/)[0];
  const loopStatus = async threadId => (await call('loop/get', { threadId })).result.loop.status;
  try {
    const first = await call('loop/start', { threadId: a.id, sourceClientId: 'tab-a', message: 'Continue A' });
    const second = await call('loop/start', { threadId: b.id, sourceClientId: 'tab-b', message: 'Continue B' });
    assert.ok(first.result?.turn.id);
    assert.ok(second.result?.turn.id);
    await until(() => calls.length === 2);
    const firstA = calls.find(entry => entry.request.sourceClientId === 'tab-a');
    const firstB = calls.find(entry => entry.request.sourceClientId === 'tab-b');
    assert.equal(firstA.request.sessionId, 'session-a');
    assert.equal(firstB.request.sessionId, 'session-b');
    assert.notEqual(marker(firstA), marker(firstB));
    firstA.finish('Work remains');
    await until(() => calls.length === 3);
    const nextA = calls[2];
    assert.equal(nextA.request.sourceClientId, 'tab-a');
    assert.equal(nextA.request.sessionId, 'session-a');
    assert.match(nextA.request.message, /^Continue the original task/);
    assert.equal(marker(nextA), marker(firstA));
    // Duplicate notification from the completed turn must not enqueue a third A turn.
    manager.emit('notification', { method: 'turn/completed', params: { turnId: first.result.turn.id } });
    firstB.finish('Done\n' + marker(firstB));
    await until(async () => await loopStatus(b.id) === 'completed');
    assert.equal(await loopStatus(a.id), 'running');
    const stopped = await call('loop/stop', { threadId: a.id });
    assert.equal(stopped.result.loop.status, 'stopped');
    await until(() => aborted.length === 1);
    assert.deepEqual(aborted, ['tab-a']);
    assert.equal(calls.length, 3);
    assert.equal(await loopStatus(b.id), 'completed');
  } finally {
    await call('loop/stop', { threadId: a.id });
    await call('loop/stop', { threadId: b.id });
  }
});

test('canonical refresh replaces obsolete six-message DOM import, retains local items and shows external turns', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-canonical-history-'));
  const metadataStore = new MetadataStore(dir);
  const old = Array.from({ length: 6 }, (_, index) => ({
    id: 'visible:' + index, role: index % 2 ? 'assistant' : 'user', text: 'Obsolete ' + index,
  }));
  const canonical = Array.from({ length: 45 }, (_, index) => ({
    id: 'remote-' + index, role: index % 2 ? 'assistant' : 'user', text: 'Historical ' + index,
  }));
  canonical.push({ id: 'local-u', role: 'user', text: 'Follow up' },
    { id: 'local-a', role: 'assistant', text: 'Updated final answer' },
    { id: 'external-u', role: 'user', text: 'External question' },
    { id: 'external-a', role: 'assistant', text: 'External final answer' });
  let record = false;
  let live = false;
  let historyReads = 0;
  const bridge = {
    ...fakeBridge(),
    health: () => ({ clients: [{ id: 'tab', session: { id: 'session_test' } }] }),
    async listSessions() { return [{ id: 'session_test', title: 'Existing chat' }]; },
    async readConversationHistory() {
      historyReads++;
      if (!record) return { status: 'available', source: 'visible-dom', partial: true, messages: old };
      return { status: 'available', source: 'conversation-record', partial: live, messages: live ? canonical.slice(0, -1) : canonical,
        ...(live ? { live: { generating: true, messages: [
          { id: 'external-u', role: 'user', text: 'External question' },
          { id: 'external-a', role: 'assistant', text: 'Interim answer' },
        ] } } : {}) };
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const attached = await call('thread/attach', { sessionId: 'session_test', sourceClientId: 'tab' });
  const threadId = attached.result.thread.id;
  const started = await call('turn/start', { threadId, message: 'Follow up', sourceClientId: 'tab' });
  await waitForTurnStatus(manager, started.result.turn.id);
  const original = await manager.getItems({ turnId: started.result.turn.id });
  record = true;
  live = true;
  const during = (await call('thread/history/refresh', { threadId, background: true, includeItems: true })).result;
  assert.equal(during.refreshed, true);
  assert.equal(historyReads, 2);
  assert.equal(during.historyLive.generating, true);
  assert.equal(during.items.find(item => item.content?.text === 'Interim answer')?.status, 'in_progress');
  const unchanged = (await call('thread/history/refresh', { threadId, background: true, includeItems: true })).result;
  assert.equal(unchanged.refreshed, false);
  assert.equal(unchanged.items, undefined);
  assert.equal(historyReads, 3);
  live = false;
  const after = (await call('thread/history/refresh', { threadId, includeItems: true })).result;
  assert.equal(after.refreshed, true);
  assert.equal(historyReads, 4);
  const messages = after.items.filter(item => ['user_message', 'agent_message'].includes(item.type));
  assert.equal(messages.length, 49);
  assert.deepEqual(messages.map(item => item.content.text), canonical.map(message => message.text));
  assert.equal(after.historyLive, null);
  assert.equal(messages.find(item => item.content.text === 'Updated final answer').turnId, started.result.turn.id);
  assert.deepEqual(await manager.getItems({ turnId: started.result.turn.id }), original);
});

test('ChatGPT history rate limits preserve saved messages and report when the tab can retry', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-rate-limited-history-'));
  const metadataStore = new MetadataStore(dir);
  const rateLimit = { source: 'chatgpt', retryAt: Date.now() + 30_000 };
  const browserRateLimit = { ...rateLimit, sourceClientId: 'tab' };
  const messages = [
    { id: 'user', role: 'user', text: 'Saved question' },
    { id: 'assistant', role: 'assistant', text: 'Saved answer' },
  ];
  let history = { source: 'visible-dom', status: 'available', partial: true, messages };
  const bridge = {
    ...fakeBridge(),
    health: () => ({ clients: [{ id: 'tab', session: { id: 'saved' } }] }),
    async listSessions() { return [{ id: 'saved', title: 'Saved chat' }, { id: 'another', title: 'Another chat' }]; },
    async readConversationHistory() { return history; },
    async selectSession() { assert.fail('rate-limited history should not navigate the tab'); },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: {} });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const attached = await call('thread/attach', { sessionId: 'saved', sourceClientId: 'tab' });
  const threadId = attached.result.thread.id;
  const readThread = async () => (await call('thread/get', { threadId, includeItems: true })).result;
  const original = await readThread();
  history = { ...history, messages: [messages[1]], rateLimit, reason: 'http_429' };
  const visible = await call('thread/history/refresh', { threadId, background: true });
  assert.deepEqual(visible.result.rateLimit, browserRateLimit);
  assert.equal(visible.result.refreshed, false);
  assert.deepEqual(await readThread(), original);

  history = { source: 'conversation-record', status: 'unavailable', reason: 'http_429', rateLimit };
  const unavailable = await call('thread/history/refresh', { threadId });
  assert.deepEqual(unavailable.result.rateLimit, browserRateLimit);
  assert.equal(unavailable.result.refreshed, false);
  assert.deepEqual(await readThread(), original);
  const another = await call('thread/attach', { sessionId: 'another', sourceClientId: 'tab' });
  assert.equal(another.error.code, 'CHATGPT_RATE_LIMIT');
  assert.deepEqual(another.error.data.rateLimit, browserRateLimit);

  history = { source: 'conversation-record', status: 'available', messages: [...messages,
    { id: 'new', role: 'user', text: 'New question' },
  ] };
  const resumed = await call('thread/history/refresh', { threadId });
  assert.equal(resumed.result.refreshed, true);
  assert.equal(resumed.result.rateLimit, undefined);
  assert.deepEqual((await readThread()).items.map(item => item.content.text), ['Saved question', 'Saved answer', 'New question']);
});

test('regeneration streams the same prompt from the exact tab before fetching the final branch', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { ExistingChatConnector } = await import('../src/turn/existingChatConnector.js');
  const user = { id: 'f53a2a3a-6bfb-435a-831d-a64210d61121', role: 'user', text: 'Write a guide' };
  const original = { id: 'af38aadf-4baa-401c-a8ea-d39723701a27', role: 'assistant', text: 'Original guide' };
  const replacement = { id: '889cd778-08c4-4649-b54b-c3839a5a584d', role: 'assistant', text: 'New guide' };
  let thread = { id: 'thread', sessionId: 'native-session', metadata: {} };
  let reads = 0;
  let dispatched = 0;
  const client = { id: 'tab', session: { id: thread.sessionId } };
  const connector = new ExistingChatConnector({
    bridge: {
      health: () => ({ clients: [client] }),
      async readConversationHistory() {
        const answer = reads++ ? replacement : original;
        return { source: 'conversation-record', status: 'available', messages: [user, answer], completedAssistantIds: [answer.id] };
      },
      async regenerateResponse(params, options) {
        assert.deepEqual(params, { sessionId: thread.sessionId, userMessageId: user.id, assistantMessageId: original.id });
        assert.equal(options.sourceClientId, client.id);
        dispatched++;
      },
    },
    metadataStore: {
      async getThread() { return thread; },
      async listTurns() { return []; },
      async updateThread(_threadId, change) { thread = { ...thread, ...change }; return thread; },
    },
  });
  await connector.regenerate({ threadId: thread.id, assistantMessageId: original.id, sourceClientId: client.id });
  assert.equal(dispatched, 1);
  client.tabObservation = {
    conversationId: thread.sessionId, turn: { userKey: user.id, messageId: replacement.id },
    observedAt: Date.now(), generation: { state: 'active' },
    output: { state: 'streaming', answer: 'First words' },
  };
  await connector.refresh({ threadId: thread.id, background: true });
  assert.equal(reads, 1);
  const live = await connector.historyView(thread, []);
  assert.ok(live.historyLive.regenerating);
  assert.deepEqual(live.items.map(item => [item.status, item.content.text]), [
    ['completed', user.text], ['in_progress', 'First words'],
  ]);
  client.tabObservation.generation = { state: 'stopped' };
  t.mock.timers.tick(60_000);
  assert.equal(connector.isBranchChanging(thread.id), true);
  await connector.refresh({ threadId: thread.id, background: true });
  const final = await connector.historyView(thread, []);
  assert.equal(reads, 2);
  assert.equal(final.historyLive, null);
  assert.deepEqual(final.items.map(item => item.content.sourceMessageId), [user.id, replacement.id]);
});

test('editing an earlier native message streams its new branch and preserves the previous local executions', async () => {
  const { ExistingChatConnector } = await import('../src/turn/existingChatConnector.js');
  const native = (number, role, text) => ({ id: `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`, role, text });
  const prefix = [native(1, 'user', 'Introduce the guide'), native(2, 'assistant', 'Introduction')];
  const oldSuffix = [native(3, 'user', 'Write an amber guide'), native(4, 'assistant', 'Amber guide'),
    native(5, 'user', 'Give a second example'), native(6, 'assistant', 'Second example')];
  const oldBranch = [...prefix, ...oldSuffix];
  const edited = native(7, 'user', 'Write a golden guide');
  const replacement = native(8, 'assistant', 'Golden guide');
  let thread = { id: 'thread', sessionId: 'native-session', metadata: {} };
  const source = { id: 'source', session: { id: thread.sessionId } };
  const otherSource = { id: 'other', session: { id: thread.sessionId } };
  const asRecord = messages => ({ source: 'conversation-record', status: 'available', messages,
    completedAssistantIds: messages.filter(item => item.role === 'assistant').map(item => item.id) });
  let history = { source: 'visible-dom', status: 'available', partial: true, reason: 'http_429',
    messages: [{ ...prefix[0], id: 'visible:0' }, ...oldBranch.map(item => ({ ...item, id: `${item.role}:${item.id}` }))],
  };
  let reads = 0;
  let writes = 0;
  const connector = new ExistingChatConnector({
    bridge: {
      health: () => ({ clients: [source, otherSource] }),
      async readConversationHistory(sessionId, options) {
        assert.equal(sessionId, thread.sessionId);
        assert.equal(options.sourceClientId, source.id);
        reads++;
        return history;
      },
      async editUserMessage(params, options) {
        assert.deepEqual(params, { sessionId: thread.sessionId, userMessageId: oldSuffix[0].id, message: edited.text });
        assert.equal(options.sourceClientId, source.id);
        writes++;
        return { replacementUserMessageId: edited.id };
      },
    },
    metadataStore: {
      async getThread() { return thread; },
      async listTurns() { return []; },
      async updateThread(_threadId, change) { thread = { ...thread, ...change }; return thread; },
    },
  });
  const localItems = oldBranch.map((message, index) => ({
    id: `local-${index}`, threadId: thread.id, turnId: `turn-${Math.floor(index / 2)}`,
    type: message.role === 'user' ? 'user_message' : 'agent_message', status: 'completed',
    content: { text: message.text, ...(message.role === 'assistant'
      ? { sourceMessageId: message.id, sourceUserMessageId: oldBranch[index - 1].id } : {}) },
  }));
  const savedExecutions = structuredClone(localItems);
  const extra = { id: 'unsent', threadId: thread.id, turnId: 'no-native-turn', type: 'user_message', delivery: { state: 'not_sent' }, content: { text: 'Not submitted' } };
  const view = () => connector.historyView(thread, [...localItems, extra]);
  await connector.editUserMessage({ threadId: thread.id, sourceClientId: source.id, userMessageId: oldSuffix[0].id, message: edited.text });
  assert.equal(writes, 1);
  assert.ok(connector.isBranchChanging(thread.id));
  const observation = {
    conversationId: thread.sessionId, turn: { userKey: edited.id, messageId: replacement.id },
    observedAt: Date.now(), generation: { state: 'active' }, output: { state: 'streaming', answer: 'First golden words' },
  };
  otherSource.tabObservation = observation;
  assert.deepEqual((await view()).items.map(item => item.content.text), [prefix[0].text, prefix[1].text, edited.text, 'Not submitted']);
  source.tabObservation = observation;
  await connector.refresh({ threadId: thread.id, background: true });
  assert.equal(reads, 1);
  const live = await view();
  assert.equal(live.historyLive.editing, true);
  assert.deepEqual(live.items.map(item => item.content.text), [prefix[0].text, prefix[1].text, edited.text, 'First golden words', 'Not submitted']);
  assert.equal(live.items.find(item => item.content.sourceMessageId === replacement.id).status, 'in_progress');

  source.tabObservation = { ...observation, generation: { state: 'stopped' }, output: { state: 'final', answer: replacement.text } };
  history = asRecord(oldBranch);
  assert.equal((await connector.refresh({ threadId: thread.id, background: true })).refreshed, false, 'a stale record must not restore the superseded visible branch');
  const rateLimit = { source: 'chatgpt', retryAt: Date.now() + 30_000 };
  history = { source: 'visible-dom', status: 'unavailable', reason: 'http_429', rateLimit };
  const settled = await connector.refresh({ threadId: thread.id, background: true });
  assert.equal(settled.refreshed, true);
  assert.deepEqual(settled.rateLimit, { ...rateLimit, sourceClientId: source.id });
  assert.equal((await view()).historyLive, null);
  assert.equal(thread.metadata.importedHistory.partial, true);
  assert.deepEqual((await view()).items.map(item => item.content.text), [prefix[0].text, prefix[1].text, edited.text, replacement.text, 'Not submitted']);
  assert.deepEqual(localItems, savedExecutions);

  history = asRecord(oldBranch);
  await connector.refresh({ threadId: thread.id, sourceClientId: source.id, background: true });
  assert.deepEqual((await view()).items.map(item => item.content.text), [...oldBranch.map(item => item.text), 'Not submitted']);
  assert.deepEqual(localItems, savedExecutions);
});


test('background history refresh requires an exact idle conversation tab', async () => {
  const { ExistingChatConnector } = await import('../src/turn/existingChatConnector.js');
  const thread = { id: 'thread', sessionId: 'session', metadata: { importedChat: true } };
  let local = [{ status: 'running' }];
  const client = { id: 'tab', ready: true, session: { id: 'session' }, releasePending: false };
  const unrelated = { id: 'other-tab', ready: true, session: { id: 'other-session' } };
  let reads = 0;
  const connector = new ExistingChatConnector({
    bridge: {
      health: () => ({ clients: [unrelated, client] }),
      async readConversationHistory(sessionId, options) {
        assert.equal(sessionId, thread.sessionId);
        assert.equal(options.sourceClientId, client.id);
        assert.equal(options.requireCurrentSession, true);
        reads++;
        return { source: 'conversation-record', status: 'available', messages: [] };
      },
    },
    metadataStore: {
      async getThread() { return thread; },
      async listTurns() { return local; },
      async updateThread(_id, patch) { return Object.assign(thread, patch); },
    },
  });
  const refresh = sourceClientId => connector.refresh({ threadId: thread.id, sourceClientId, background: true });
  assert.equal((await refresh()).refreshed, false);
  assert.equal(reads, 0);
  local = [{ status: 'completed' }];
  client.releasePending = true;
  assert.equal((await refresh()).refreshed, false);
  assert.equal(reads, 0);
  client.releasePending = false;
  assert.equal((await refresh(unrelated.id)).refreshed, false);
  client.ready = false;
  assert.equal((await refresh()).refreshed, false);
  client.ready = true;
  client.session.id = 'navigated';
  assert.equal((await refresh(client.id)).refreshed, false);
  assert.equal(reads, 0);
  client.session.id = thread.sessionId;
  assert.equal((await refresh()).refreshed, true);
  assert.equal(reads, 1);
});

test('background refresh skips a saved final chat until the observed branch changes', async () => {
  const { ExistingChatConnector } = await import('../src/turn/existingChatConnector.js');
  const first = 'f53a2a3a-6bfb-435a-831d-a64210d61121';
  const next = 'af38aadf-4ba3-4310-b0bc-60931f3efec5';
  const observation = {
    conversationId: 'session', document: { state: 'ready' }, generation: { state: 'stopped' },
    blocker: { state: 'none' }, output: { state: 'final' },
    turn: { messageId: first, index: 1, count: 2 },
  };
  const replies = new Map([
    [first, { id: first, role: 'assistant', text: 'Original answer' }],
    [next, { id: next, role: 'assistant', text: 'Regenerated answer' }],
  ]);
  const thread = { id: 'thread', sessionId: 'session', metadata: { importedChat: true,
    importedHistory: { source: 'conversation-record', partial: false }, importedMessages: [replies.get(first)] } };
  const client = { id: 'tab', ready: true, session: { id: 'session' }, tabObservation: observation };
  let reads = 0;
  const connector = new ExistingChatConnector({
    bridge: {
      health: () => ({ clients: [client] }),
      async readConversationHistory() {
        reads++;
        return { status: 'available', source: 'conversation-record', messages: [replies.get(observation.turn.messageId)] };
      },
    },
    metadataStore: {
      async getThread() { return thread; },
      async listTurns() { return []; },
      async updateThread(_id, patch) { return Object.assign(thread, patch); },
    },
  });
  const refresh = (background = true) => connector.refresh({ threadId: thread.id, background });
  await Promise.all([refresh(), refresh(), refresh()]);
  assert.equal(reads, 0);

  observation.turn.messageId = next;
  const [changed, duplicate] = await Promise.all([refresh(), refresh()]);
  assert.equal(changed.refreshed, true);
  assert.equal(duplicate.refreshed, false);
  assert.equal(reads, 1);
  assert.equal(thread.metadata.importedMessages.at(-1).id, next);

  await refresh(false);
  assert.equal(reads, 2, 'manual refresh reads the canonical record');
  observation.turn.count++;
  await refresh();
  assert.equal(reads, 3, 'a visible turn after the saved assistant may change the history');
  observation.turn.count--;
  replies.set(next, { ...replies.get(next), historyFiles: [{ name: 'late.zip', url: 'sandbox:/mnt/data/late.zip' }] });
  await connector.refresh({ threadId: thread.id, background: true, checkFiles: true });
  assert.equal(thread.metadata.importedMessages.at(-1).historyFiles[0].name, 'late.zip');
  await refresh();
  assert.equal(reads, 4, 'one file check after a failed rollover bypasses the unchanged message ID');
});

test('refresh repairs an abandoned running turn in place using its confirmed answer on the same conversation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-abandoned-history-'));
  const metadataStore = new MetadataStore(dir);
  const userId = 'c4418cc5-4650-43a5-b13b-705428da61c9';
  const assistantId = '3fcd5e5f-8b87-4f75-bceb-0986285c8402';
  const conversationId = 'conversation';
  const messages = [
    { id: userId, role: 'user', text: 'Continue' },
    { id: assistantId, role: 'assistant', text: 'Complete Markdown **answer**' },
    { id: 'later-user', role: 'user', text: 'Continue' },
    { id: 'later-assistant', role: 'assistant', text: 'Answer from a different request' },
  ];
  const client = { id: 'tab', session: { id: conversationId }, activeRequest: { requestId: 'abandoned' } };
  let completedAssistantIds = ['later-assistant'];
  let reads = 0;
  const bridge = {
    health: () => ({ clients: [client] }),
    findActiveRequest: ({ expectedRequestId }) => client.activeRequest?.requestId === expectedRequestId ? client : null,
    async readConversationHistory() {
      reads++;
      return { source: 'conversation-record', status: 'available', conversationId,
        messages, completedAssistantIds };
    },
  };
  const manager = new TurnManager({ bridge, metadataStore });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const { id: threadId } = await manager.createThread({ sessionId: conversationId, metadata: { importedChat: true } });
  const turnId = 'abandoned';
  await metadataStore.createTurn({ id: turnId, threadId, status: 'running', input: { sessionId: conversationId } });
  await metadataStore.createItem({ id: 'local-user', threadId, turnId, type: 'user_message', status: 'completed', content: { text: 'Continue' } });
  await metadataStore.createItem({ id: 'existing-answer', threadId, turnId, type: 'agent_message', status: 'in_progress', content: { text: 'Partial draft' } });
  await metadataStore.createItem({ id: 'existing-progress', threadId, turnId, type: 'progress', status: 'in_progress', content: { text: 'Saved progress', active: true } });
  await manager.recordTurnEvent(turnId, 'prompt.sent', { submittedUserTurnKey: userId });
  assert.equal((await call('turn/get', { turnId })).result.turn.active, true);
  assert.equal((await call('thread/history/refresh', { threadId })).result.refreshed, false);
  assert.equal(reads, 0);

  client.activeRequest = null;
  assert.equal((await call('turn/get', { turnId })).result.turn.active, false);
  assert.match((await call('turn/interrupt', { turnId })).error.message, /no longer running/);
  await call('thread/history/refresh', { threadId });
  assert.equal((await manager.getTurn(turnId)).status, 'running');
  completedAssistantIds = [assistantId, 'later-assistant'];
  assert.equal((await call('thread/history/refresh', { threadId })).result.refreshed, true);
  const { result } = await call('thread/get', { threadId, includeItems: true });
  assert.equal(result.turns[0].status, 'completed');
  assert.equal(result.turns[0].output.answer, messages[1].text);
  const local = await manager.getItems({ turnId });
  assert.deepEqual(local.filter(item => item.type === 'agent_message').map(item => [item.id, item.status, item.content.text]),
    [['existing-answer', 'completed', messages[1].text]]);
  assert.equal(local.find(item => item.id === 'existing-progress').content.text, 'Saved progress');
  assert.deepEqual(result.items.filter(item => ['user_message', 'agent_message'].includes(item.type)).map(item => item.content.text),
    messages.map(message => message.text));
  assert.equal((await call('thread/history/refresh', { threadId })).result.refreshed, false);
});

test('chat history transports the transcript and artifact links without sending saved diagnostics', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-chat-view-'));
  const metadataStore = new MetadataStore(dir);
  const manager = new TurnManager({ bridge: {}, metadataStore });
  const rpc = new CodexRpcServer({ turnManager: manager, metadataStore });
  const call = async (method, params) => (await rpc.handleMessage({ id: 1, method, params }, { trusted: true })).result;
  const { id: threadId } = await manager.createThread();
  const turnId = 'saved-turn';
  const artifact = { id: 'artifact-1', name: 'example.zip' };
  await metadataStore.createTurn({ id: turnId, threadId, status: 'completed', input: { sessionId: 'original' } });
  await metadataStore.updateTurn(turnId, { output: { answer: 'Saved answer', response: {
    artifacts: [artifact], events: [{ parserAudit: { sourceHtml: 'diagnostic payload'.repeat(10_000) } }],
  } } });
  await metadataStore.createItem({ id: 'saved-item', threadId, turnId, type: 'agent_message',
    content: { text: 'Saved answer', parserAudit: { sourceHtml: '<p>audit</p>' } } });

  const full = await call('turn/get', { turnId });
  assert.equal(full.turn.output.response.events.length, 1);
  assert.equal(full.items[0].content.parserAudit.sourceHtml, '<p>audit</p>');
  const chat = await call('turn/get', { turnId, view: 'chat' });
  assert.deepEqual(chat.turn.output.response.artifacts, [artifact]);
  assert.equal(chat.turn.output.response.events, undefined);
  assert.deepEqual(chat.items[0].content, { text: 'Saved answer' });
  const history = await call('thread/get', { threadId, includeItems: true, view: 'chat' });
  assert.deepEqual(history.turns[0].output, chat.turn.output);
  assert.equal(history.items[0].content.text, 'Saved answer');
  assert.ok(JSON.stringify(history).length < 2_000);
});


test('unsent local prompts remain red candidates until dismissed or explicitly retried', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-unsent-history-'));
  const metadataStore = new MetadataStore(dir);
  const remote = [{ id: 'existing-u', role: 'user', text: 'Continue' }, { id: 'existing-a', role: 'assistant', text: 'Old answer' }];
  const bridge = {
    ...fakeBridge(),
    health: () => ({ clients: [{ id: 'tab', session: { id: 'session_test' } }] }),
    async listSessions() { return [{ id: 'session_test', title: 'Existing chat' }]; },
    async readConversationHistory() { return { status: 'available', source: 'conversation-record', messages: remote }; },
    async sendRequest() { throw new Error('Browser disconnected before submit could be confirmed'); },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: { async resolve(_job, response) { return { type: 'text', text: response.answer }; } } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const threadId = (await call('thread/attach', { sessionId: 'session_test', sourceClientId: 'tab' })).result.thread.id;
  const start = () => call('turn/start', { threadId, message: 'Continue', model: 'GPT Test', effort: 'high', sourceClientId: 'tab' });
  const first = (await start()).result.turn;
  await waitForTurnStatus(manager, first.id, 'failed');
  const view = async () => (await call('thread/get', { threadId, includeItems: true })).result.items;
  const user = items => items.find(item => item.turnId === first.id && item.type === 'user_message');
  assert.equal(user(await view()).delivery.state, 'unconfirmed');
  assert.equal((await view()).filter(item => item.type === 'user_message').length, 2);
  assert.match((await call('thread/history/retry', { threadId, turnId: first.id })).error.message, /Confirm before retrying/);
  const next = (await call('thread/history/retry', { threadId, turnId: first.id, confirmUncertain: true })).result.turn;
  await waitForTurnStatus(manager, next.id, 'failed');
  assert.equal(next.input.message, first.input.message);
  assert.equal(next.input.model, first.input.model);
  assert.equal(next.input.effort, first.input.effort);
  assert.equal(next.input.sessionId, first.input.sessionId);
  assert.equal(user(await view()), undefined);
  assert.equal((await manager.getTurn(first.id)).status, 'failed');
  assert.equal((await manager.getItems({ turnId: first.id })).find(item => item.type === 'user_message').content.historyDismissed, true);
  assert.ok((await call('thread/history/dismiss', { threadId, turnId: next.id })).result.dismissed);
  await call('thread/history/refresh', { threadId });
  assert.deepEqual((await view()).filter(item => item.type === 'user_message').map(item => item.content.text), ['Continue']);
  assert.match((await call('thread/history/retry', { threadId, turnId: next.id, confirmUncertain: true })).error.message, /no longer/);
});


test('a Loop that could not select a tab retries in the same local chat with saved files and rules', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-selection-retry-'));
  const metadataStore = new MetadataStore(dir);
  const fileStore = new FileStore(dir);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const sent = [];
  const bridge = {
    ...fakeBridge(),
    async sendRequest(request) {
      sent.push(request);
      if (!request.sourceClientId) throw Object.assign(new Error('Multiple idle tabs. Use /tab list.'), { code: 'CLIENT_SELECTION_REQUIRED' });
      return { answer: request.message.match(/BRIDGEDONE-[a-f0-9]+/)[0], session: { id: 'continued-chat' }, sourceClientId: 'chosen-tab' };
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: {
    async resolve(_expected, response) { return { type: 'text', text: response.answer }; },
  } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const threadId = (await call('thread/create', {})).result.thread.id;
  const file = await fileStore.putUpload({ name: 'checkpoint.zip', content: 'checkpoint fixture' });
  const first = (await call('loop/start', { threadId, message: 'Continue the work', attachments: [file.id],
    rules: { maxIterations: 20, maxErrors: 3, rollover: { maxTurnsPerChat: 4 } } })).result;
  const awaitLoop = async status => {
    for (let attempt = 0; attempt < 75; attempt++) {
      const { result } = await call('loop/get', { threadId });
      if (result.loop?.status === status) return result.loop;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`Loop did not reach ${status}`);
  };
  assert.equal((await awaitLoop('failed')).decision.errorCode, 'CLIENT_SELECTION_REQUIRED');
  assert.equal(sent.length, 1, 'repeating without an explicit tab cannot resolve the failure');
  assert.equal((await manager.getTurn(first.turn.id)).error.delivery, undefined, 'legacy record has no delivery field');
  const detail = await call('thread/get', { threadId, includeItems: true, view: 'chat' });
  assert.deepEqual(detail.result.items[0].delivery, {
    state: 'not_sent', sourceMessageId: '', reason: 'Multiple idle tabs. Use /tab list.', code: 'CLIENT_SELECTION_REQUIRED', loop: true,
  });
  const retry = params => call('thread/history/retry', { threadId, turnId: first.turn.id, ...params });
  assert.match((await retry()).error.message, /Choose a ChatGPT tab/);
  const { result, error } = await retry({ sourceClientId: 'chosen-tab' });
  assert.equal(error, undefined);
  assert.equal(result.turn.threadId, threadId);
  assert.notEqual(result.loop.id, first.loop.id);
  assert.deepEqual(result.loop.policy, first.loop.policy);
  assert.equal((await awaitLoop('completed')).sessionId, 'continued-chat');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].sourceClientId, 'chosen-tab');
  assert.match(sent[1].message, /^Continue the work\n\n\[Completion protocol\]/);
  assert.deepEqual(sent[1].attachments, first.loop.attachments.map(attachment => attachment.id));
  assert.equal((await call('thread/list', {})).result.threads.length, 1);
});

test('renaming a linked chat updates its local title and preserves its conversation binding', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-rename-chat-'));
  const metadataStore = new MetadataStore(dir);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const bridge = fakeBridge();
  const manager = new TurnManager({ bridge, metadataStore });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const { id: threadId } = await manager.createThread({
    title: 'Imported chat', sessionId: 'original-conversation', metadata: { importedChat: true },
  });

  const renamed = await call('thread/rename', { threadId, title: '  Orbital totals  ' });
  assert.equal(renamed.result.thread.title, 'Orbital totals');
  for (const title of ['', '   ', 'Two\nlines', 'x'.repeat(161), 42]) {
    assert.match((await call('thread/rename', { threadId, title })).error.message, /single-line chat name/);
  }
  assert.match((await call('thread/rename', { threadId: 'missing', title: 'Valid title' })).error.message, /Thread not found/);
  const [stored] = (await call('thread/list', {})).result.threads;
  assert.equal(stored.title, 'Orbital totals');
  assert.equal(stored.sessionId, 'original-conversation');
  assert.equal(stored.metadata.importedChat, true);
});

test('a generated title follows the bound ChatGPT tab until the user renames the chat', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-generated-title-'));
  const metadataStore = new MetadataStore(dir);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const client = { ready: true, session: { id: 'new-conversation' }, title: 'ChatGPT' };
  const other = { ready: true, session: { id: 'other-conversation' }, title: 'Other tab' };
  let release;
  const generation = new Promise(resolve => { release = resolve; });
  const bridge = {
    ...fakeBridge(), health: () => ({ clients: [client, other] }),
    async sendRequest(request, callbacks) {
      callbacks.onEvent({ type: 'request.effect.succeeded', effectType: 'prompt.submit',
        result: { submittedUserTurnKey: 'submitted-turn', session: client.session } });
      await generation;
      return { id: request.requestId, answer: 'done', session: client.session };
    },
  };
  const turnManager = new TurnManager({ bridge, metadataStore });
  const rpc = new CodexRpcServer({ turnManager, bridge, metadataStore });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const { id } = await turnManager.createThread({ title: 'New thread' });
  const listTitle = async () => (await call('thread/list', { includeActivity: true })).result.threads[0].title;
  assert.equal(await listTitle(), 'New thread');
  const notifications = on(turnManager, 'notification', { signal: AbortSignal.timeout(2_000) });
  const { turn } = await turnManager.startTurn({ threadId: id, message: 'Find the orbit', newSession: true });
  try {
    for await (const [{ method }] of notifications) if (method === 'thread/updated') break;
    assert.equal((await turnManager.getTurn(turn.id)).status, 'running');
    client.title = 'Orbital calculations';
    assert.equal(await listTitle(), 'Orbital calculations');
    assert.equal((await metadataStore.getThread(id)).title, client.title);
    client.title = 'Updated orbital calculations';
    assert.equal(await listTitle(), client.title);
    await call('thread/rename', { threadId: id, title: 'New chat' });
    client.title = 'One more update';
    assert.equal(await listTitle(), 'New chat');
  } finally {
    release();
    await waitForTurnStatus(turnManager, turn.id);
  }
});

test('thread activity distinguishes active requests, failed turns and idle chats', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-thread-activity-'));
  const metadataStore = new MetadataStore(dir);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const bridge = {
    ...fakeBridge(),
    findActiveRequest: ({ expectedRequestId }) => expectedRequestId === 'executing' ? { activeRequest: { requestId: 'executing' } } : null,
  };
  const manager = new TurnManager({ bridge, metadataStore });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  for (const id of ['active', 'failure', 'idle', 'older-error']) await manager.createThread({ id });
  await metadataStore.createTurn({ id: 'executing', threadId: 'active', status: 'running' });
  await metadataStore.createTurn({ id: 'stale', threadId: 'idle', status: 'running' });
  await metadataStore.createTurn({ id: 'error', threadId: 'failure', status: 'failed' });
  await metadataStore.createTurn({ id: 'earlier-error', threadId: 'older-error', status: 'failed', createdAt: '2025-01-01T00:00:00.000Z' });
  await metadataStore.createTurn({ id: 'newer-success', threadId: 'older-error', status: 'completed' });
  const { result } = await call('thread/list', { includeActivity: true });
  assert.deepEqual(Object.fromEntries(result.threads.map(thread => [thread.id, thread.activity])), {
    active: 'running', failure: 'failed', idle: undefined, 'older-error': undefined,
  });
  assert.ok((await call('thread/list', {})).result.threads.every(thread => !('activity' in thread)));
});

test('removing a local chat archives it and prevents new turns while keeping its history', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-remove-chat-'));
  const metadataStore = new MetadataStore(dir);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const bridge = fakeBridge();
  const manager = new TurnManager({ bridge, metadataStore });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const call = (method, params) => rpc.handleMessage({ id: 1, method, params }, { trusted: true });
  const { result: { thread } } = await call('thread/create', { title: 'Unused chat' });
  const { result } = await call('thread/delete', { threadId: thread.id });
  assert.equal(result.thread.archived, true);
  assert.deepEqual((await call('thread/list', {})).result.threads, []);
  assert.equal((await call('thread/list', { includeArchived: true })).result.threads[0].id, thread.id);
  assert.match((await call('turn/start', { threadId: thread.id, message: 'Hello' })).error.message, /removed from the sidebar/);
});

test('historical artifact reconciliation never scans a busy or explicitly different browser tab', async () => {
  const thread = { id: 'thread', sessionId: 'session' };
  const client = { id: 'tab', session: { id: 'session' } };
  let calls = 0;
  const rpc = new CodexRpcServer({
    turnManager: { getThread: async () => thread, on() {} },
    bridge: { health: () => ({ clients: [client] }), async recoverResponses() { calls++; return []; } },
    metadataStore: {}, fileStore: {},
  });
  const reconcile = params => rpc.handleMessage({ id: 1, method: 'thread/reconcile', params: { threadId: thread.id, ...params } }, { trusted: true });
  client.activeRequest = { requestId: 'running' };
  assert.equal((await reconcile()).result.reason, 'session_client_busy');
  client.activeRequest = null;
  client.releasePending = true;
  assert.equal((await reconcile()).result.reason, 'session_client_busy');
  client.releasePending = false;
  assert.equal((await reconcile({ sourceClientId: 'another-tab' })).result.available, false);
  assert.equal(calls, 0);
  assert.equal((await reconcile()).result.available, true);
  assert.equal(calls, 1);
});

test('a WebUI recovers a missing file on a busy tab and serves it from stored history on reopen', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-history-files-'));
  const metadataStore = new MetadataStore(root);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const thread = await metadataStore.createThread({ id: 'thread', sessionId: 'session' });
  const client = { id: 'tab', session: { id: 'session' }, activeRequest: { requestId: 'later-turn' } };
  const messageId = 'c0ffee00-1111-2222-3333-444444444444';
  const liveId = 'd0ffee00-1111-2222-3333-444444444444';
  const file = { name: 'result.tar.xz', url: 'sandbox:/mnt/data/result.tar.xz' };
  const sources = [{ label: 'Existing source', url: 'https://example.test/' }];
  for (const [id, turnId, status, content] of [
    ['answer', 'recorded-turn', 'completed', { sourceMessageId: messageId, text: 'Скачать архив', sources }],
    ['later', 'later-turn', 'in_progress', { sourceMessageId: liveId }],
  ]) await metadataStore.createItem({ id, threadId: thread.id, turnId, type: 'agent_message', status, content });
  let connected = true;
  let reads = 0;
  const bridge = {
    health: () => ({ clients: connected ? [client] : [] }),
    async recoverResponses() { assert.fail('DOM scan ran over an active lease'); },
    async readConversationHistory(sessionId, options) {
      reads++;
      assert.equal(sessionId, thread.sessionId);
      assert.deepEqual(options, { sourceClientId: client.id, filesOnly: true, background: true, requireCurrentSession: true });
      return { status: 'available', source: 'conversation-record', conversationId: sessionId, messages: [
        { role: 'assistant', id: messageId, historyFiles: [file] },
        { role: 'assistant', id: liveId, historyFiles: [file] },
      ] };
    },
    registerObservedArtifacts(artifacts) { return artifacts; },
  };
  const createRpc = () => new CodexRpcServer({ turnManager: new TurnManager({ bridge, metadataStore }),
    bridge, metadataStore, fileStore: {} });
  const rpc = createRpc();
  const call = (server, method, params) => server.handleMessage({ id: 1, method,
    params: { threadId: thread.id, ...params } }, { trusted: true });
  const reconcile = () => call(rpc, 'thread/reconcile', { historyFilesOnly: true });
  const { result } = await reconcile();
  assert.equal(result.available, true);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].turnId, 'recorded-turn');
  assert.deepEqual(result.candidates[0].artifacts[0].historySource, { sessionId: thread.sessionId, messageId });
  assert.equal(result.candidates[0].artifacts[0].url, file.url);
  assert.deepEqual((await metadataStore.getItem('answer')).content, { sourceMessageId: messageId, text: 'Скачать архив', sources,
    historyFiles: [file] });
  assert.equal((await metadataStore.getItem('later')).content.historyFiles, undefined);
  assert.deepEqual((await reconcile()).result.candidates, []);
  connected = false;
  const reopened = await call(createRpc(), 'thread/get', { view: 'chat', includeItems: true });
  const cards = reopened.result.items.filter(item => item.type === 'artifact');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].turnId, 'recorded-turn');
  assert.equal(cards[0].content.artifact.id, result.candidates[0].artifacts[0].id);
  assert.equal(reads, 1);
});

test('a Bridge-created chat can refresh the exact history and update its file cards without replacing local turns', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-history-'));
  const metadataStore = new MetadataStore(root);
  t.after(async () => {
    await metadataStore.db?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const sessionId = 'session_test';
  const client = { id: 'tab', ready: true, session: { id: sessionId } };
  const messageId = 'b501333e-39a3-4f2f-baf5-b14e8bba3839';
  const history = { status: 'available', source: 'conversation-record', conversationId: sessionId, partial: true,
    messages: [
      { id: 'native-user', role: 'user', text: 'Start task' },
      { id: messageId, role: 'assistant', text: 'Finished', historyFiles: [{ name: 'one.zip', url: 'sandbox:/mnt/data/one.zip' }] },
    ] };
  let reads = 0;
  const registered = [];
  const base = fakeBridge();
  const bridge = {
    ...base,
    health: () => ({ clients: [client] }),
    async sendRequest(...args) { return { ...await base.sendRequest(...args), messageId }; },
    async readConversationHistory(id, options) {
      reads++;
      assert.equal(id, sessionId);
      assert.equal(options.sourceClientId, client.id);
      if (options.background) assert.equal(options.requireCurrentSession, true);
      return structuredClone(history);
    },
    registerObservedArtifacts(files) { registered.push(...files); return files; },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver: {
    async resolve(_job, response) { return { type: 'text', text: response.answer }; },
  } });
  const rpc = new CodexRpcServer({ turnManager: manager, bridge, metadataStore, fileStore: {} });
  const { id: threadId } = await manager.createThread({ sessionId, metadata: { promptLoopId: 'original-loop' } });
  const { turn } = await manager.startTurn({ threadId, message: 'Start task', sourceClientId: client.id });
  await waitForTurnStatus(manager, turn.id);
  const original = await manager.getItems({ turnId: turn.id });
  const refresh = (background = true) => rpc.handleMessage({ id: 1, method: 'thread/history/refresh',
    params: { threadId, includeItems: true, background, sourceClientId: client.id } }, { trusted: true });
  client.releasePending = true;
  assert.equal((await refresh()).result.refreshed, false);
  client.releasePending = false;
  client.session.id = 'other-chat';
  assert.equal((await refresh()).result.refreshed, false);
  assert.equal(reads, 0);
  client.session.id = sessionId;
  assert.equal((await refresh()).result.refreshed, false);
  history.partial = false;
  history.conversationId = 'other-chat';
  assert.match((await refresh(false)).error.message, /verify the full/);
  assert.equal((await manager.getThread(threadId)).metadata.importedChat, undefined);
  history.conversationId = sessionId;
  const first = (await refresh()).result;
  assert.equal(first.refreshed, true);
  assert.equal(first.thread.metadata.promptLoopId, 'original-loop');
  assert.equal(first.items.filter(item => item.type === 'user_message').length, 1);
  assert.deepEqual(first.items.filter(item => item.type === 'artifact').map(item => item.content.artifact.name), ['one.zip']);
  assert.deepEqual(registered[0].historySource, { sessionId, messageId });
  history.messages.at(-1).historyFiles = [{ name: 'two.zip', url: 'sandbox:/mnt/data/two.zip' }];
  const updated = (await refresh(false)).result;
  assert.deepEqual(updated.items.filter(item => item.type === 'artifact').map(item => item.content.artifact.name), ['two.zip']);
  assert.equal(updated.items.find(item => item.type === 'artifact').turnId, turn.id);
  assert.deepEqual(await manager.getItems({ turnId: turn.id }), original);
  assert.equal((await manager.getTurn(turn.id)).status, 'completed');
});
