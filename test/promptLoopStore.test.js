import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PromptLoopController } from '../src/turn/promptLoopController.js';
import { PromptLoopStore } from '../src/turn/promptLoopStore.js';

async function temporaryStore(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  return root;
}

test('scenarios survive restarts, detach saved rules and guard duplicate names', async t => {
  const root = await temporaryStore(t);
  const store = new PromptLoopStore(root);
  const first = await store.saveScenario({
    name: 'Project',
    rules: { maxNoProgress: 10 },
    promptTemplate: 'Follow the iterative research checklist and update the ZIP each turn.',
  });
  const second = await store.saveScenario({ name: 'Research' });
  first.rules.maxNoProgress = 100;
  await assert.rejects(() => store.saveScenario({ name: 'project' }), /already has this name/);
  const fresh = new PromptLoopStore(root);
  assert.deepEqual((await fresh.scenarios()).map(s => s.name), ['Project', 'Research']);
  assert.equal((await fresh.scenarios())[0].rules.maxNoProgress, 10);
  assert.equal((await fresh.scenarios())[0].promptTemplate, 'Follow the iterative research checklist and update the ZIP each turn.');
  const updated = await fresh.saveScenario({ id: first.id, name: 'Project', rules: { maxNoProgress: 4 } });
  assert.equal(updated.promptTemplate, 'Follow the iterative research checklist and update the ZIP each turn.');
  assert.deepEqual(await fresh.deleteScenario(second.id), { deleted: true });
  assert.deepEqual((await new PromptLoopStore(root).scenarios()).map(s => s.name), ['Project']);
});

test('restart preserves the pending rollover and blocks any automatic replay', async t => {
  const root = await temporaryStore(t);
  const store = new PromptLoopStore(root);
  await store.saveRun({ id: 'a'.repeat(32), threadId: 'original', currentThreadId: 'original',
    startKey: 'same-operation', status: 'running', startedAt: 123, phase: 'opening_tab',
    turnId: 'first', chats: [{ threadId: 'original', sessionId: 'previous-chat' }],
    pendingRollover: { launchToken: 'bridge-loop-12345678', fromSessionId: 'previous-chat', task: 'Private opener' },
    params: { message: 'Private prompt', token: 'test-transport-credential' } });
  const manager = new EventEmitter();
  manager.getTurn = async id => ({ id });
  manager.startTurn = () => assert.fail('restored run must not dispatch');
  const controller = new PromptLoopController({ turnManager: manager, store: new PromptLoopStore(root) });
  await controller.ready;
  const run = controller.get('original');
  assert.equal(run.status, 'interrupted');
  assert.equal(run.pendingRollover.fromSessionId, 'previous-chat');
  assert.equal(run.pendingRollover.task, undefined);
  assert.equal(run.params, undefined);
  assert.equal((await controller.start({ idempotencyKey: 'same-operation' })).turn.id, 'first');
  await assert.rejects(controller.start({ idempotencyKey: 'same-operation', threadId: 'other' }), /different start/);
  assert.equal((await store.loadRuns())[0].params.token, undefined);
});
