import test from 'node:test';
import assert from 'node:assert/strict';
import { TerlioInteractiveRuntime } from '../src/interactiveTerlio.js';
import { makeDefaultState } from '../src/interactive/state.js';

function createConsole(bridge) {
  const runtime = new TerlioInteractiveRuntime({
    bridge: { health: () => ({ ok: true, selectedClientId: 'selected-tab' }), ...bridge },
    fileStore: {},
  }, makeDefaultState());
  runtime.saveState = async () => {};
  return runtime;
}

test('/recover lists and displays browser answers and makes their artifacts available', async () => {
  const artifact = { id: 'result', name: 'result.zip' };
  const answer = 'Full answer '.repeat(220);
  const runtime = createConsole({
    async recoverResponses({ limit }) {
      assert.equal(limit, 5);
      return [{ answer: 'Latest answer' }, { answer }];
    },
    async recoverLatestResponse({ index }) {
      assert.equal(index, 2);
      return { answer, artifacts: [artifact] };
    },
  });

  await runtime.submitLine('/recover');
  assert.match(runtime.entries.at(-1).body, /\[1\] Latest answer/);
  await runtime.submitLine('/recover 2');
  assert.ok(runtime.entries.at(-1).body.includes(answer.trim()));
  assert.deepEqual(runtime.state.lastArtifacts, [artifact]);
  await runtime.submitLine('/recover 2 --apply');
  assert.equal(runtime.entries.at(-1).body, 'Usage: /recover [list|n]');
});

test('/resume streams a request from the selected browser tab without consuming the attachment queue', async () => {
  const runtime = createConsole({
    async resumeActiveRequest(callbacks, options) {
      assert.equal(options.sourceClientId, 'selected-tab');
      assert.equal(options.fullResponse, true);
      callbacks.onAnswerUpdate('In progress');
      return { answer: 'Resumed answer', session: { id: 'chat-resumed' } };
    },
  });
  runtime.state.pendingAttachments = [{ id: 'queued' }];
  await runtime.submitLine('/resume');

  assert.deepEqual(runtime.entries.filter((entry) => entry.kind === 'assistant').map((entry) => entry.body), ['Resumed answer']);
  assert.equal(runtime.state.sessionId, 'chat-resumed');
  assert.deepEqual(runtime.state.pendingAttachments, [{ id: 'queued' }]);
  assert.equal(runtime.busy, false);
});
