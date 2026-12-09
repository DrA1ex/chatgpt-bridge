import test from 'node:test';
import assert from 'node:assert/strict';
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
    sendRequest(_input, _callbacks, { signal }) {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error(String(signal.reason))), { once: true });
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
  assert.match(runtime.entries.at(-1).body, /Cancelled by \/stop/);
  await runtime.submitLine('/stop');
  assert.match(runtime.entries.at(-1).body, /No active console request/);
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
