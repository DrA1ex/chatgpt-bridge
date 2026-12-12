import test from 'node:test';
import assert from 'node:assert/strict';
import { abortError } from '../src/bridge/requestState.js';
import { TerlioInteractiveRuntime } from '../src/interactiveTerlio.js';
import { makeDefaultState } from '../src/interactive/state.js';

function createConsole(bridge, preferences = {}) {
  const state = { ...makeDefaultState(), ...preferences };
  const runtime = new TerlioInteractiveRuntime({
    bridge: { health: () => ({ ok: true }), ...bridge },
    fileStore: {},
  }, state);
  runtime.saveState = async () => {};
  return runtime;
}

test('tab selection reuses a completed lifecycle snapshot and listing effort opens the picker once', async () => {
  const calls = [];
  const client = { id: 'tab', contentEpoch: 'first' };
  const runtime = createConsole({
    health: () => ({ clients: [client], activeClient: client }),
    selectClient: () => client,
    async identifyBrowserTab() {
      await runtime.intelligenceSync.sync('browser tab connected or changed');
    },
    async listModels() {
      calls.push('models');
      return { intelligence: { selectedEffort: { id: 'high' } } };
    },
    async listEfforts() {
      calls.push('efforts');
      return { efforts: [{ id: 'high' }], current: { id: 'high' } };
    },
  });
  await runtime.runCommand('/tab 1');
  assert.equal(runtime.state.currentEffort, 'high');
  assert.deepEqual(calls, ['models']);
  await runtime.runCommand('/effort list');
  assert.deepEqual(calls, ['models', 'efforts']);
  client.contentEpoch = 'reloaded';
  await runtime.intelligenceSync.sync('browser tab connected or changed');
  assert.deepEqual(calls, ['models', 'efforts', 'models']);
});

test('plain text and /chat stream through the same request path with queued files', async () => {
  const requests = [];
  const runtime = createConsole({
    async sendRequest(input, callbacks) {
      requests.push(input);
      callbacks.onEvent({ type: 'assistant.progress.snapshot', items: [{ id: 'step', kind: 'tool_status', text: 'Reading notes', state: 'completed' }] });
      callbacks.onAnswerUpdate('Draft');
      return { answer: 'Final answer', artifacts: [{ id: 'reply-file', name: 'reply.txt' }], session: { id: 'chat-1' } };
    },
  }, {
    model: 'test-model',
    effort: 'high',
    pendingAttachments: [{ id: 'notes', name: 'notes.txt' }],
  });
  await runtime.submitLine('First line\nSecond line');
  await runtime.submitLine('/chat Follow-up');

  assert.deepEqual(requests, [
    { message: 'First line\nSecond line', sessionId: '', model: 'test-model', effort: 'high', attachments: ['notes'] },
    { message: 'Follow-up', sessionId: 'chat-1', model: 'test-model', effort: 'high', attachments: [] },
  ]);
  assert.deepEqual(runtime.entries.filter((entry) => entry.kind === 'assistant').map((entry) => entry.body), ['Final answer', 'Final answer']);
  assert.ok(runtime.entries.some((entry) => entry.kind === 'artifact' && entry.body.includes('reply.txt')));
  assert.deepEqual(runtime.state.pendingAttachments, []);
});

test('removed slash commands are rejected without sending a prompt', async () => {
  const runtime = createConsole({
    sendRequest() { assert.fail('Unexpected prompt'); },
  });
  for (const command of ['/project', '/workflow', '/task edit files', '/apply result.zip']) {
    await runtime.submitLine(command);
    assert.equal(runtime.entries.at(-1).kind, 'error');
    assert.match(runtime.entries.at(-1).body, /Unknown command/);
  }
});

test('/stop interrupts the console request and keeps its attachment queue', async () => {
  const runtime = createConsole({
    sendRequest(_input, callbacks, { signal }) {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          const error = abortError(String(signal.reason));
          callbacks.onEvent({ type: 'request.error', name: error.name, message: error.message, finishReason: 'cancelled' });
          reject(error);
        }, { once: true });
      });
    },
    cancelActive() { assert.fail('Must not cancel other clients’ requests'); },
  }, { pendingAttachments: [{ id: 'draft', name: 'draft.txt' }] });
  const pending = runtime.submitLine('Send attachment');
  await runtime.submitLine('/chat Send again');
  assert.match(runtime.entries.at(-1).body, /Use \/stop/);
  await runtime.submitLine('/stop');
  await pending;
  assert.equal(runtime.busy, false);
  assert.deepEqual(runtime.state.pendingAttachments.map((file) => file.id), ['draft']);
  assert.equal(runtime.entries.at(-1).title, 'Request cancelled');
  assert.equal(runtime.entries.at(-1).kind, 'system');
  assert.match(runtime.entries.at(-1).body, /Cancelled by \/stop/);
  assert.ok(runtime.entries.every((entry) => entry.title !== 'Error'));
  await runtime.submitLine('/stop');
  assert.match(runtime.entries.at(-1).body, /No active console request/);
});

test('artifact discovery snapshots stay in diagnostics while the chat shows the generated file', async () => {
  const artifacts = [{ id: 'output', name: 'output.txt' }];
  const runtime = createConsole({
    async sendRequest(_input, callbacks) {
      callbacks.onArtifactUpdate(artifacts);
      callbacks.onEvent({ type: 'artifact.snapshot', artifacts });
      return { answer: 'Here is your file.', artifacts };
    },
  });

  await runtime.submitLine('Make a file');

  assert.ok(runtime.eventLines.some((line) => line === '[artifact] discovered 1'));
  assert.ok(runtime.entries.every((entry) => !entry.body?.includes('[artifact] discovered')));
  assert.deepEqual(runtime.entries.slice(-2).map((entry) => entry.title), ['Assistant', 'Artifacts (1)']);
});

test('/session new releases the previous conversation for the next prompt', async () => {
  const requests = [];
  const runtime = createConsole({
    async newSession() { return { session: { id: 'new' } }; },
    async sendRequest(input) {
      requests.push(input);
      return { answer: 'Hello', session: { id: 'new-chat-id' } };
    },
  }, { sessionId: 'old-chat-id' });
  await runtime.submitLine('/session new');
  await runtime.submitLine('Hello');
  assert.equal(requests[0].sessionId, '');
  assert.equal(runtime.state.sessionId, 'new-chat-id');
});
