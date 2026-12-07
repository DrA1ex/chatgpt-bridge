import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForSteerReadiness } from '../src/bridge/coordinator/steerReadiness.js';

test('steer readiness does not open on generation-start alone', async () => {
  const state = { done: false, answer: '', thinking: '', progressText: '', progress: {} };
  const lifecycle = { getState() { return { submission: 'submitted', generation: 'active' }; } };
  setTimeout(() => { state.thinking = 'first reasoning progress'; }, 40);
  const ready = await waitForSteerReadiness({
    requestId: 'steer-progress', state, lifecycle, timeoutMs: 1_000, steerReadyTimeoutMs: 1_000, pollMs: 5,
  });
  assert.equal(ready.steerReadiness.semanticProgress, true);
});

test('explicit send control can prove steer readiness before text projection arrives', async () => {
  const state = { done: false, answer: '', thinking: '', progressText: '', progress: { sendButtonVisible: true } };
  const lifecycle = { getState() { return { submission: 'submitted', generation: 'active' }; } };
  const ready = await waitForSteerReadiness({
    requestId: 'steer-control', state, lifecycle, timeoutMs: 100, steerReadyTimeoutMs: 100, pollMs: 5,
  });
  assert.equal(ready.steerReadiness.explicitControl, true);
});

test('a scoped Stop control allows staging a draft only after the prompt was submitted', async () => {
  const state = { progress: { stopButtonVisible: true } };
  let submission = 'pending';
  const lifecycle = { getState() { return { submission, generation: 'active' }; } };
  setTimeout(() => { submission = 'submitted'; }, 40);
  const ready = await waitForSteerReadiness({ requestId: 'steer-draft', state, lifecycle, pollMs: 5 });

  assert.equal(ready.submission, 'submitted');
  assert.deepEqual(ready.steerReadiness, { semanticProgress: false, explicitControl: false, stopControl: true });
});

test('a configured steering window can extend past the default readiness timeout', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const state = { progress: {} };
  const lifecycle = { getState() { return { submission: 'submitted', generation: 'active' }; } };
  const ready = waitForSteerReadiness({ requestId: 'steer-slow', state, lifecycle, steerReadyTimeoutMs: 45_000 });
  const capped = assert.rejects(waitForSteerReadiness({
    requestId: 'steer-capped', state, lifecycle, steerReadyTimeoutMs: 45_000, timeoutMs: 30_000,
  }), (error) => error.code === 'STEER_UI_NOT_READY');

  t.mock.timers.tick(35_000);
  await capped;
  state.progress.stopButtonVisible = true;
  t.mock.timers.tick(50);
  assert.equal((await ready).steerReadiness.stopControl, true);
});

test('steer readiness reports completion before a steer window opens', async () => {
  const state = { runtime: { finished: true }, answer: '', thinking: '', progressText: '', progress: {} };
  const lifecycle = { getState() { return { submission: 'submitted', generation: 'stopped' }; } };
  await assert.rejects(() => waitForSteerReadiness({
    requestId: 'steer-finished', state, lifecycle, timeoutMs: 100, steerReadyTimeoutMs: 100, pollMs: 5,
  }), (error) => error.code === 'REQUEST_COMPLETED_BEFORE_STEER');
});

test('a canonical terminal outcome closes steering before public materialization finishes', async () => {
  const state = { runtime: { finished: false }, thinking: 'old progress', progress: { sendButtonVisible: true } };
  const lifecycle = { getState() { return { submission: 'submitted', generation: 'active', terminal: { code: 'cancelled' } }; } };
  await assert.rejects(waitForSteerReadiness({ requestId: 'finished', state, lifecycle }),
    (error) => error.code === 'REQUEST_COMPLETED_BEFORE_STEER');
});
