import assert from 'node:assert/strict';
import test from 'node:test';
import { BrowserBridge } from '../src/browserBridge.js';
import { BrowserExtensionHub } from '../src/browserExtensionHub.js';
import { connectExtensionClient } from './helpers/extensionClient.js';
import { EventEmitter } from 'node:events';
import { PromptLoopController, hasCompletionMarker } from '../src/turn/promptLoopController.js';
import { extendImportedPrefix } from '../src/turn/existingChatConnector.js';

class Manager extends EventEmitter {
  turns = [];
  sent = [];
  cancelled = [];
  sessionId = 'original';
  async createThread() { return this.getThread('new-thread'); }
  async getThread(id) { return { id, sessionId: this.sessionId }; }
  async listTurns() { return this.turns; }
  async startTurn(params, options) {
    this.sent.push({ params, options });
    const turn = { id: String(this.sent.length), status: 'running' };
    this.turns.push(turn);
    return { turn };
  }
  async getTurn(id) { return this.turns.find(turn => turn.id === id); }
  async getItems({ turnId }) { return [{ type: 'agent_message', status: 'completed', content: { text: (await this.getTurn(turnId)).answer } }]; }
  async cancelTurn(id) { this.cancelled.push(id); }
  finish(status, answer) {
    const turn = this.turns.at(-1);
    Object.assign(turn, { status, answer });
    this.emit('notification', { method: 'turn/' + status, params: { turnId: turn.id } });
  }
}

async function until(predicate) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for loop state');
}

test('loop continues from the conversation and stops only on a plain final marker', async () => {
  const manager = new Manager();
  const loop = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  await loop.start({ threadId: 'thread', message: 'Continue the plan', attachments: ['file'], maxIterations: 10 });
  const first = manager.sent[0].params;
  const marker = first.message.match(/BRIDGEDONE-[a-f0-9]+/)[0];
  assert.equal(hasCompletionMarker('Mention ' + marker, marker), false);
  assert.equal(hasCompletionMarker(marker + '\nmore work', marker), false);
  assert.equal(hasCompletionMarker('**' + marker + '**', marker), false);
  assert.equal(hasCompletionMarker('```\n' + marker, marker), false);
  manager.finish('completed', 'More work remains');
  await until(() => manager.sent.length === 2);
  assert.notEqual(manager.sent[1].params.message, first.message);
  assert.match(manager.sent[1].params.message, /Continue the original task/);
  assert.ok(manager.sent[1].params.message.includes(marker));
  assert.equal(manager.sent[1].params.sessionId, 'original');
  assert.deepEqual(manager.sent[1].params.attachments, []);
  manager.finish('completed', 'Complete\n' + marker);
  await until(() => loop.get('thread').status === 'completed');
  assert.equal(manager.sent.length, 2);
});

test('loop stops at limit, failure, and manual cancellation', async () => {
  for (const ending of ['limit', 'failed', 'stopped']) {
    const manager = new Manager();
    const loop = new PromptLoopController({ turnManager: manager });
    await loop.start({ threadId: 'thread', message: 'Continue', maxIterations: 1 });
    if (ending === 'stopped') await loop.stop('thread');
    else manager.finish(ending === 'failed' ? 'failed' : 'completed', 'Not done');
    await until(() => loop.get('thread').status === ending);
    assert.equal(manager.sent.length, 1);
    if (ending === 'stopped') assert.deepEqual(manager.cancelled, ['1']);
  }
});

test('active Loop edits raise the next-turn limit and append a one-shot instruction without changing the current turn', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  const { loop } = await controller.start({ threadId: 'thread', message: 'Original task', maxIterations: 1 });
  const first = manager.sent[0].params.message;
  const update = changes => controller.update({ threadId: 'thread', loopId: loop.id, expectedRevision: 0, ...changes });
  const edited = await update({ limits: { maxIterations: 3 }, instruction: { text: 'Check the totals', scope: 'next' } });
  assert.equal(edited.effectiveFrom, 2);
  assert.deepEqual(edited.loop.settingsHistory[0].changes, { maxIterations: 3, instruction: 'next' });
  assert.equal(manager.sent[0].params.message, first);
  await assert.rejects(() => update({ limits: { maxIterations: 4 } }), /settings changed/);
  assert.equal(manager.sent.length, 1);
  manager.finish('completed', 'More work');
  await until(() => manager.sent.length === 2);
  assert.match(manager.sent[1].params.message, /Check the totals/);
  manager.finish('completed', 'Still working');
  await until(() => manager.sent.length === 3);
  assert.doesNotMatch(manager.sent[2].params.message, /Check the totals/);
  manager.finish('completed', 'Still working');
  await until(() => controller.get('thread').status === 'limit');
  assert.equal(controller.get('thread').completedTurns, 3);
});

test('edits saved during the continuation delay can stop the next turn', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 40 });
  const { loop } = await controller.start({ threadId: 'thread', message: 'Original task', maxIterations: 3 });
  manager.finish('completed', 'First step');
  await until(() => controller.get('thread').phase === 'waiting');
  await controller.update({ threadId: 'thread', loopId: loop.id, expectedRevision: 0, limits: { maxIterations: 1 } });
  await until(() => controller.get('thread').status === 'limit');
  assert.equal(manager.sent.length, 1);
  assert.deepEqual(manager.cancelled, []);
});

test('pause waits for the current turn, retains it, and resumes the same Loop', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5, continuationDelayMs: 5 });
  const { loop } = await controller.start({ threadId: 'thread', message: 'Original task', rules: { maxMinutes: 1 } });
  const address = { threadId: 'thread', loopId: loop.id };
  await assert.rejects(() => controller.setPaused({ ...address, loopId: 'old-run' }, true), /no longer running/);
  const requested = (await controller.setPaused(address, true)).loop;
  assert.equal(requested.pauseRequested, true);
  assert.equal(requested.phase, 'turn');
  assert.deepEqual(manager.cancelled, []);
  manager.finish('completed', 'Saved first answer');
  await until(() => controller.get('thread').phase === 'paused');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(manager.sent.length, 1);
  assert.equal((await manager.getTurn('1')).answer, 'Saved first answer');
  const resumed = (await controller.setPaused(address, false)).loop;
  assert.equal(resumed.id, loop.id);
  assert.equal(resumed.pauseRequested, false);
  assert.ok(resumed.deadlineAt > requested.deadlineAt);
  await until(() => manager.sent.length === 2);
  assert.equal(manager.sent[1].params.sessionId, 'original');
  await controller.stop('thread');
});

test('a committed pause survives repeated restarts and Resume sends the next turn once', async () => {
  const manager = new Manager();
  let saved;
  const store = { loadRuns: async () => saved ? [structuredClone(saved)] : [], saveRun: async run => { saved = run; } };
  const bridge = { health: () => ({ clients: [{ id: 'tab', ready: true, session: { id: 'original' } }] }) };
  const start = () => new PromptLoopController({ turnManager: manager, bridge, store, continuationDelayMs: 5 });
  const first = start();
  const { loop } = await first.start({ threadId: 'thread', message: 'Keep working', sourceClientId: 'tab', rules: { maxMinutes: 1 } });
  await first.setPaused({ threadId: 'thread', loopId: loop.id }, true);
  manager.finish('completed', 'Saved answer');
  await until(() => saved.phase === 'paused');
  // The downtime is longer than the original time limit.
  saved.pausedAt = Date.now() - 120_000;
  saved.deadlineAt = saved.pausedAt + 30_000;
  const restarted = start();
  await restarted.ready;
  assert.equal(saved.status, 'running');
  assert.equal(restarted.activity().get('thread').status, 'paused');
  const restored = start();
  await restored.ready;
  const status = restored.get('thread');
  assert.equal(status.phase, 'paused');
  assert.equal(status.pauseRequested, true);
  assert.equal(status.canContinueHere, undefined);
  manager.emit('notification', { method: 'turn/completed', params: { turnId: status.turnId } });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(manager.sent.length, 1);
  const address = { threadId: 'thread', loopId: loop.id };
  const before = Date.now();
  await Promise.all([restored.setPaused(address, false), restored.setPaused(address, false)]);
  await until(() => manager.sent.length === 2);
  const resumed = restored.get('thread');
  assert.equal(resumed.id, loop.id);
  assert.equal(resumed.iteration, 2);
  assert.equal(resumed.chats.length, 1);
  assert.equal(resumed.completedTurns, 1);
  assert.ok(resumed.deadlineAt >= before + 30_000);
  assert.equal(manager.sent.length, 2);
  assert.deepEqual(manager.sent[1].options.loopBinding, { sourceClientId: 'tab', sessionId: 'original' });
  await restored.stop('thread');
});

test('requesting pause during a live turn does not restore a resumable pause on restart', async () => {
  const manager = new Manager();
  let saved;
  const store = { loadRuns: async () => saved ? [structuredClone(saved)] : [], saveRun: async run => { saved = run; } };
  const first = new PromptLoopController({ turnManager: manager, store });
  const { loop } = await first.start({ threadId: 'thread', message: 'Task' });
  const address = { threadId: 'thread', loopId: loop.id };
  await first.setPaused(address, true);
  const restored = new PromptLoopController({ turnManager: manager, store });
  await restored.ready;
  assert.equal(restored.get('thread').status, 'interrupted');
  await assert.rejects(restored.setPaused(address, false), /no longer running/);
  assert.equal(manager.sent.length, 1);
  await first.stop('thread');
});

test('an interrupted Loop needs an exact completed step and no pending write for the same-chat shortcut', async () => {
  const step = { iteration: 42, turnId: 'saved', threadId: 'thread', sessionId: 'chat', turnStatus: 'completed', action: 'continue' };
  const run = { id: 'loop', currentThreadId: 'thread', sessionId: 'chat', iteration: 42, turnId: 'saved',
    status: 'interrupted', phase: 'waiting', finishedAt: 123, params: { message: 'Task' }, policy: { rollover: {} },
    history: [step], decision: { action: 'continue', rule: 'Continue' }, chats: [{ threadId: 'thread', sessionId: 'chat' }] };
  for (const change of [{}, { phase: 'turn' }, { phase: 'submitting' }, { pendingTurnId: 'next' }, { turnId: 'next' },
    { sessionId: 'other' }, { maxIterations: 42 }, { deadlineAt: 120 }, { history: [{ ...step, threadId: 'other' }] },
    { history: [step, { ...step, turnStatus: 'failed' }] }]) {
    const controller = new PromptLoopController({ store: { loadRuns: async () => [{ ...run, ...change }] } });
    await controller.ready;
    assert.equal(Boolean(controller.get('thread').canContinueHere), !Object.keys(change).length, JSON.stringify(change));
  }
});

test('pausing between turns holds the next send and stopping the paused Loop cancels no turn', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 40 });
  const { loop } = await controller.start({ threadId: 'thread', message: 'Original task' });
  manager.finish('completed', 'Saved first answer');
  await until(() => controller.get('thread').phase === 'waiting');
  const paused = (await controller.setPaused({ threadId: 'thread', loopId: loop.id }, true)).loop;
  assert.equal(paused.phase, 'paused');
  await new Promise(resolve => setTimeout(resolve, 55));
  assert.equal(manager.sent.length, 1);
  await controller.stop('thread');
  assert.deepEqual(manager.cancelled, []);
});

test('completion still finishes a Loop that is about to pause', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager });
  const { loop } = await controller.start({ threadId: 'thread', message: 'Original task' });
  await controller.setPaused({ threadId: 'thread', loopId: loop.id }, true);
  manager.finish('completed', `Done\n${loop.signals.completion}`);
  await until(() => controller.get('thread').status === 'completed');
  assert.equal(controller.get('thread').pauseRequested, false);
  assert.equal(manager.sent.length, 1);
  assert.deepEqual(manager.cancelled, []);
});

test('proved-unsent retries keep their original message and leave pending instructions for a new prompt', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  const { loop } = await controller.start({ threadId: 'thread', message: 'Original task', rules: { maxErrors: 2 } });
  await controller.update({ threadId: 'thread', loopId: loop.id, expectedRevision: 0,
    instruction: { text: 'Check the totals', scope: 'remaining' } });
  manager.turns[0].error = { delivery: 'proved_not_started', message: 'Not sent' };
  manager.finish('failed', '');
  await until(() => manager.sent.length === 2);
  assert.equal(manager.sent[1].params.message, manager.sent[0].params.message);
  manager.finish('completed', 'First step');
  await until(() => manager.sent.length === 3);
  assert.match(manager.sent[2].params.message, /Check the totals/);
  manager.finish('completed', 'Second step');
  await until(() => manager.sent.length === 4);
  assert.match(manager.sent[3].params.message, /Check the totals/);
  await controller.stop('thread');
});

test('history extension prepends only a uniquely aligned prefix', () => {
  const old = [{ id: 'old', role: 'user', text: 'Previous question' }];
  const earlier = { id: 'new', role: 'assistant', text: 'Older answer' };
  const duplicate = { id: 'another', role: 'user', text: 'Previous question' };
  assert.deepEqual(extendImportedPrefix(old, [earlier, duplicate]), [earlier, ...old]);
  assert.equal(extendImportedPrefix(old, [earlier, duplicate, old[0]]), null);
  assert.equal(extendImportedPrefix(old, [earlier]), null);
});

test('loops cannot run concurrently in duplicate local threads for the same conversation', async () => {
  const manager = new Manager();
  const loop = new PromptLoopController({ turnManager: manager });
  await loop.start({ threadId: 'first', message: 'Continue' });
  await assert.rejects(() => loop.start({ threadId: 'second', message: 'Continue' }), /already running/);
  await loop.stop('first');
});

test('artifact-only RPC server can initialize without a turn manager', async () => {
  const loop = new PromptLoopController({});
  assert.equal(loop.get('thread'), null);
  await assert.rejects(() => loop.start({ threadId: 'thread', message: 'Continue' }), /unavailable/);
});

test('partial history windows can prepend older messages without reimporting local turns', () => {
  const previous = [
    { id: 'visible:0', role: 'user', text: 'Continue' },
    { id: 'visible:1', role: 'assistant', text: 'First answer' },
    { id: 'visible:2', role: 'user', text: 'Continue' },
    { id: 'visible:3', role: 'assistant', text: 'Second answer' },
  ];
  const older = { id: 'earlier', role: 'assistant', text: 'Earlier answer' };
  const partial = [older, { ...previous[0], id: 'u1' }, { ...previous[1], id: 'a1' }];
  assert.deepEqual(extendImportedPrefix(previous, partial), [older, ...previous]);
  assert.equal(extendImportedPrefix(previous, [older, { ...previous[0], id: 'u1' }]), null);
});


test('loop advances from persisted completion even when terminal notification is missing', async () => {
  const manager = new Manager();
  const loop = new PromptLoopController({ turnManager: manager, checkIntervalMs: 5, continuationDelayMs: 5 });
  await loop.start({ threadId: 'thread', message: 'Continue' });
  Object.assign(manager.turns[0], { status: 'completed', answer: 'First step finished' });
  await until(() => manager.sent.length === 2);
  manager.emit('notification', { method: 'turn/completed', params: { turnId: '1' } });
  const marker = manager.sent[0].params.message.match(/BRIDGEDONE-[a-f0-9]+/)[0];
  Object.assign(manager.turns[1], { status: 'completed', answer: '', output: { type: 'text', text: 'Finished\n' + marker } });
  await until(() => loop.get('thread').status === 'completed');
  assert.equal(manager.sent.length, 2);
});

test('loop stops rather than blindly repeating after completion without a saved answer', async () => {
  const manager = new Manager();
  const loop = new PromptLoopController({ turnManager: manager });
  await loop.start({ threadId: 'thread', message: 'Continue' });
  manager.finish('completed', '');
  await until(() => loop.get('thread').status === 'failed');
  assert.match(loop.get('thread').reason, /without a saved response/);
  assert.equal(manager.sent.length, 1);
});


test('loop accepts the fileIds attachment alias only on its first iteration', async () => {
  const manager = new Manager();
  const loop = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  await loop.start({ threadId: 'thread', message: 'Continue', fileIds: ['file'] });
  assert.deepEqual(manager.sent[0].params.attachments, ['file']);
  manager.finish('completed', 'More work');
  await until(() => manager.sent.length === 2);
  assert.deepEqual(manager.sent[1].params.attachments, []);
  assert.deepEqual(manager.sent[1].params.fileIds, []);
  await loop.stop('thread');
});

test('new loop binds later iterations to the observed conversation and browser client', async () => {
  const manager = new Manager();
  manager.sessionId = '';
  const loop = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  const params = { message: 'Two steps', idempotencyKey: 'submission', project: { mode: 'package' } };
  const first = await loop.start(params);
  const replay = await loop.start(params);
  assert.equal(replay.turn.id, first.turn.id);
  assert.equal(manager.sent[0].params.newSession, true);
  assert.equal(manager.sent[0].params.sessionId, '');
  assert.equal(manager.sent.length, 1);
  manager.sessionId = 'created-conversation';
  manager.turns[0].output = {
    answer: 'Step one',
    response: { session: { id: manager.sessionId }, sourceClientId: 'extension:tab:42' },
  };
  manager.finish('completed', 'Step one');
  await until(() => manager.sent.length === 2);
  assert.equal(manager.sent[1].params.sessionId, manager.sessionId);
  assert.equal(manager.sent[1].params.sourceClientId, 'extension:tab:42');
  assert.equal(manager.sent[1].params.newSession, false);
  assert.equal(manager.sent[1].params.project, null);
  await loop.stop('new-thread');
});

test('a fresh Loop carries its selected source through the first physical dispatch', async () => {
  const manager = new Manager();
  manager.sessionId = '';
  const controller = new PromptLoopController({ turnManager: manager });
  await controller.start({ threadId: 'fresh-thread', message: 'Draft a sample', sourceClientId: 'owned-tab' });
  const first = manager.sent[0];
  assert.equal(first.params.newSession, true);
  assert.deepEqual(first.options.loopBinding, { sourceClientId: 'owned-tab', sessionId: '' });
  await controller.stop('fresh-thread');
});

test('stop during the continuation delay prevents the next submission', async () => {
  const manager = new Manager();
  const loop = new PromptLoopController({ turnManager: manager, continuationDelayMs: 40 });
  await loop.start({ threadId: 'thread', message: 'Two steps' });
  manager.finish('completed', 'First step');
  await until(() => loop.get('thread').nextIterationAt > 0);
  await loop.stop('thread');
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(manager.sent.length, 1);
  assert.deepEqual(manager.cancelled, []);
});

test('ordered custom signals use exact standalone lines and preserve success precedence', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  await controller.start({ threadId: 'thread', message: 'Work', rules: {
    signals: [
      { name: 'Blocked', action: 'blocked', instruction: 'Report a missing prerequisite.' },
      { name: 'Done', action: 'complete', instruction: 'Report an approved final result.' },
    ],
  } });
  const markers = manager.sent[0].params.message.match(/BRIDGESIGNAL-[a-f0-9]+/g);
  manager.finish('completed', `> ${markers[0]}\n- ${markers[1]}\n~~~md\n${markers[0]}\n~~~`);
  await until(() => manager.sent.length === 2);
  manager.finish('completed', `${markers[1]}\n${markers[0]}`);
  await until(() => controller.get('thread').status === 'blocked');
  assert.equal(controller.get('thread').decision.rule, 'Blocked');
  assert.equal(controller.get('thread').history.length, 2);
});

test('new text alone does not reset the configured no-progress budget', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  await controller.start({ threadId: 'thread', message: 'Work', rules: { maxNoProgress: 2 } });
  manager.finish('completed', 'First narrative');
  await until(() => manager.sent.length === 2);
  manager.finish('completed', 'Entirely different narrative');
  await until(() => controller.get('thread').status === 'blocked');
  assert.equal(controller.get('thread').decision.rule, 'No-progress limit');
});

test('only proved non-delivery can enter the consecutive failure retry budget', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  await controller.start({ threadId: 'thread', message: 'Work', rules: { maxErrors: 3 } });
  manager.turns[0].error = { delivery: 'proved_not_started', message: 'Browser verified the send never started' };
  manager.finish('failed', '');
  await until(() => manager.sent.length === 2);
  assert.equal(manager.sent[0].params.message, manager.sent[1].params.message);
  manager.turns[1].error = { delivery: 'unconfirmed', message: 'Unconfirmed send' };
  manager.finish('failed', '');
  await until(() => controller.get('thread').status === 'failed');
  assert.equal(manager.sent.length, 2);
  assert.equal(controller.get('thread').prompt, 'Work');
});

test('unlimited turns loop continues past multiple turns until completion marker', async () => {
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, continuationDelayMs: 5 });
  await controller.start({ threadId: 'thread', message: 'Long task', rules: { maxIterations: 0, maxNoProgress: 0 } });
  assert.equal(controller.get('thread').maxIterations, 0);
  const marker = manager.sent[0].params.metadata.promptLoopMarker;
  manager.finish('completed', 'Turn 1');
  await until(() => manager.sent.length === 2);
  manager.finish('completed', 'Turn 2');
  await until(() => manager.sent.length === 3);
  manager.finish('completed', `Done\n${marker}`);
  await until(() => controller.get('thread').status === 'completed');
  assert.equal(controller.get('thread').iteration, 3);
});

function interruptedFixture() {
  const manager = new Manager();
  manager.getTurnEvents = async () => [{ type: 'prompt.sent', data: { submittedUserTurnKey: 'user' } }];
  const reply = { source: 'conversation-record', recovered: true, requestId: 'first', session: { id: 'original' },
    userTurnKey: 'user', messageId: 'response', sourceClientId: 'tab', answer: 'First step done' };
  const turn = { id: 'first', threadId: 'thread', status: 'completed', output: { response: reply },
    input: { metadata: { promptLoopId: 'loop', promptLoopIteration: 1, promptLoopMarker: 'DONE' } } };
  manager.turns.push(turn);
  const loop = { id: 'loop', currentThreadId: 'thread', threadId: 'thread', sessionId: '', iteration: 1, turnId: 'first',
    status: 'interrupted', phase: 'turn', finishedAt: 123, params: { message: 'Task' }, policy: { rollover: {}, checkpoint: {} },
    signals: { completion: 'DONE', custom: [] }, sourceClientId: 'tab', completedTurns: 0, noProgress: 0, errors: 0,
    history: [], chats: [{ threadId: 'thread', sessionId: '', completedTurns: 0 }] };
  const store = { loadRuns: async () => [structuredClone(loop)], saveRun: async run => Object.assign(loop, run) };
  const client = { id: 'tab', ready: true, session: { id: 'original' } };
  const bridge = { health: () => ({ clients: [client] }) };
  const start = notify => new PromptLoopController({ turnManager: manager, bridge, store, notify });
  return { manager, loop, start, turn, reply, client };
}

test('restart accounts for the recovered first answer once and prepares the next same-chat iteration', async () => {
  const { manager, loop, start } = interruptedFixture();
  const controller = start();
  await controller.ready;
  const restored = controller.get('thread');
  assert.equal(restored.canContinueHere, true);
  assert.equal(restored.status, 'interrupted');
  assert.equal(restored.sessionId, 'original');
  assert.equal(restored.chats[0].completedTurns, 1);
  assert.equal(restored.history[0].turnId, 'first');
  assert.equal(restored.completedTurns, 1);
  const restarted = start();
  await restarted.ready;
  assert.equal(restarted.get('thread').history.length, 1);
  const params = { threadId: 'thread', loopId: loop.id, finishedAt: loop.finishedAt };
  const draft = await restarted.previewContinuation(params);
  assert.equal(draft.sessionId, 'original');
  assert.equal(manager.sent.length, 0);
  const next = await restarted.continueSaved({ ...params, ...draft, sourceClientId: 'tab', idempotencyKey: 'reviewed' });
  assert.equal(next.loop.iteration, 2);
  assert.equal(next.loop.chats.length, 1);
  assert.equal(manager.sent.length, 1);
  assert.deepEqual(manager.sent[0].options.loopBinding, { sourceClientId: 'tab', sessionId: 'original' });
  await restarted.stop('thread');
});

test('only explicit continuation selects a new idle tab after a restart', async () => {
  const { manager, loop, start, turn, reply, client } = interruptedFixture();
  turn.input.sourceClientId = loop.sourceClientId;
  reply.sourceClientId = 'history-reader';
  client.id = 'reopened-tab';
  const controller = start();
  await controller.ready;
  assert.equal(controller.get('thread').canContinueHere, true);
  assert.equal(loop.sourceClientId, 'tab');
  const params = { threadId: 'thread', loopId: loop.id, finishedAt: loop.finishedAt };
  const draft = await controller.previewContinuation(params);
  const request = { ...params, ...draft, sourceClientId: client.id, idempotencyKey: 'confirmed' };
  client.activeRequest = { requestId: 'busy' };
  await assert.rejects(controller.continueSaved(request), /Wait for ChatGPT/);
  client.activeRequest = null;
  client.session.id = 'unrelated';
  await assert.rejects(controller.continueSaved(request), /Open the destination/);
  assert.equal(manager.sent.length, 0);
  client.session.id = 'original';
  const next = await controller.continueSaved(request);
  assert.equal(next.loop.iteration, 2);
  assert.equal(manager.sent.length, 1);
  assert.deepEqual(manager.sent[0].options.loopBinding, { sourceClientId: client.id, sessionId: 'original' });
  await controller.stop('thread');
});

test('a late history repair refreshes the interrupted banner without restarting the Loop', async () => {
  const { manager, loop, start, turn } = interruptedFixture();
  loop.status = 'running';
  turn.status = 'running';
  const updates = [];
  const controller = start(value => updates.push(value));
  await controller.ready;
  assert.equal(controller.get('thread').canContinueHere, undefined);
  turn.status = 'completed';
  for (let i = 0; i < 2; i++) manager.emit('notification', { method: 'turn/completed', params: { turnId: 'first' } });
  await until(() => updates.length);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].canContinueHere, true);
  assert.equal(loop.history.length, 1);
  assert.equal(manager.sent.length, 0);
});

test('only an exact recovered Loop step can grant continuation and completion and limits still apply', async () => {
  for (const change of [
    ({ loop }) => { loop.pendingTurnId = 'possibly-sent'; },
    ({ loop }) => { loop.pendingRollover = { target: {} }; },
    ({ manager }) => { manager.sessionId = 'different'; },
    ({ turn }) => { turn.input.metadata.promptLoopIteration++; },
    ({ turn }) => { turn.input.metadata.promptLoopId = 'unrelated'; },
    ({ turn }) => { turn.input.sessionId = 'different'; },
    ({ turn }) => { turn.input.sourceClientId = 'different'; },
    ({ manager, turn }) => {
      turn.input.sourceClientId = 'tab';
      manager.getTurnEvents = async () => [{ type: 'prompt.sent', data: { submittedUserTurnKey: 'user', clientId: 'another-tab' } }];
    },
    ({ manager }) => {
      manager.getThread = async id => ({ id, sessionId: 'original', metadata: { supersededMessageIds: ['response'] } });
    },
    ({ reply }) => { reply.sourceClientId = 'different-tab'; },
    ({ reply }) => { reply.requestId = 'different-request'; },
    ({ manager }) => { manager.getTurnEvents = async () => []; },
    ({ reply }) => { reply.userTurnKey = 'other'; },
    ({ reply }) => { reply.recovered = false; },
  ]) {
    const fixture = interruptedFixture();
    change(fixture);
    const controller = fixture.start();
    await controller.ready;
    assert.equal(controller.get('thread').canContinueHere, undefined);
    assert.equal(fixture.loop.history.length, 0);
  }
  for (const outcome of ['completed', 'limit']) {
    const { loop, reply, start } = interruptedFixture();
    if (outcome === 'completed') reply.answer = 'Task finished\nDONE';
    else loop.policy.maxIterations = loop.maxIterations = 1;
    const controller = start();
    await controller.ready;
    assert.equal(controller.get('thread').status, outcome);
    assert.equal(controller.get('thread').canContinueHere, undefined);
  }
});

test('Loop notifies the resolved tab across waits, pause, resume and stop without sharing prompt data', async t => {
  const hub = new BrowserExtensionHub();
  const bridge = new BrowserBridge(hub);
  const client = await connectExtensionClient(hub, { clientId: 'auto-selected', capabilities: { loopActivity: true } });
  t.after(async () => { await bridge.close(); await client.close(); });
  const updates = [];
  client.ws.on('message', data => {
    const envelope = JSON.parse(String(data));
    if (envelope.messageType === 'tab.loop_activity') updates.push(envelope);
  });
  const manager = new Manager();
  const controller = new PromptLoopController({ turnManager: manager, bridge, continuationDelayMs: 60_000 });
  const { loop, turn } = await controller.start({ threadId: 'thread', message: 'Private task', maxIterations: 8 });
  const binding = { threadId: 'thread', loopId: loop.id };
  manager.emit('notification', { method: 'client.target.resolved', params: { clientId: 'auto-selected', turnId: turn.id } });
  await until(() => updates.length > 0);
  assert.deepEqual(updates[0].body.loop, { id: loop.id, turnId: turn.id, phase: 'turn', iteration: 1, maxIterations: 8 });
  assert.equal(updates[0].request, null);
  manager.finish('completed', 'More work');
  await until(() => updates.at(-1)?.body.loop?.phase === 'waiting');
  await controller.setPaused(binding, true);
  await until(() => updates.at(-1)?.body.loop === null);
  await controller.setPaused(binding, false);
  await until(() => updates.at(-1)?.body.loop?.phase === 'waiting');
  await controller.stop('thread');
  await until(() => updates.at(-1)?.body.loop === null);
  assert.ok(!JSON.stringify(updates).includes('Private task'));
});
