import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { CodexRpcServer } from '../src/codexRpcServer.js';
import { MetadataStore } from '../src/metadataStore.js';
import { TurnManager } from '../src/turnManager.js';
import { PromptLoopStore } from '../src/turn/promptLoopStore.js';
import { normalizeLoopRules } from '../src/turn/promptLoopRules.js';

const sessionId = 'original-chat';
const sourceClientId = 'extension:tab:42';
const user = (id, text = 'Loop prompt') => ({ role: 'user', id, text });
const assistant = (id, text) => ({ role: 'assistant', id, text });
const answer = (request, index, text) => ({ requestId: request.requestId, sourceClientId, session: { id: sessionId },
  messageId: `answer-${index}`, userTurnKey: `user-${index}`, answer: text, artifacts: [] });
const marker = request => request.message.match(/BRIDGEDONE-[a-f0-9]+/)[0];

async function until(read, predicate) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(10);
  }
  assert.fail('Timed out waiting for Loop recovery');
}

async function fixture(t, outcomes, resultResolver, { json = false } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-recovery-'));
  if (json) await fs.mkdir(path.join(root, 'metadata-records'));
  const metadataStore = new MetadataStore(root);
  const client = { id: sourceClientId, ready: true, session: { id: sessionId } };
  const sent = [];
  const reads = [];
  const opened = [];
  const observed = (generation, userKey, messageId = '') => {
    client.tabObservation = { conversationId: client.session.id, observedAt: Date.now(), generation: { state: generation },
      turn: { userKey, messageId, key: messageId && `dom:${messageId}` } };
  };
  const history = { status: 'available', source: 'conversation-record', conversationId: sessionId,
    partial: false, messages: [], completedAssistantIds: [] };
  const bridge = {
    health: () => ({ clients: [client] }),
    async selectSession(id, options) {
      assert.equal(options.sourceClientId, sourceClientId);
      assert.equal(options.onlyIfIdle, true);
      opened.push(id);
      client.session = { id };
      return { session: client.session };
    },
    async readConversationHistory(id, options) {
      assert.equal(id, sessionId);
      if (options.background !== false) assert.equal(options.requireCurrentSession, true);
      assert.equal(options.sourceClientId, client.id);
      reads.push(id);
      return structuredClone(history);
    },
    async recoverResponseByTurnKey({ turnKey }) {
      const last = history.messages.at(-1);
      assert.ok([last.id, `dom:${last.id}`].includes(turnKey));
      throw Object.assign(new Error('The exact answer is virtualized'), { code: 'BROWSER_COMMAND_FAILED' });
    },
    registerObservedArtifacts: artifacts => artifacts,
    async sendRequest(request, callbacks) {
      sent.push(request);
      const index = sent.length;
      const outcome = outcomes[index - 1];
      assert.ok(outcome, 'Unexpected prompt submission');
      if (outcome !== 'unsent' && outcome !== 'unknown') {
        await callbacks.onEvent({ type: 'prompt.sent', clientId: sourceClientId, submittedUserTurnKey: `user-${index}` });
      }
      if (outcome === 'complete' || outcome === 'continue') {
        const text = outcome === 'complete' ? `Done\n${marker(request)}` : 'More work remains';
        history.messages.push(user(`user-${index}`, request.message), assistant(`answer-${index}`, text));
        history.completedAssistantIds.push(`answer-${index}`);
        return answer(request, index, text);
      }
      if (outcome === 'changed') await callbacks.onAnswerUpdate('Partial answer');
      throw Object.assign(new Error('Bound ChatGPT conversation changed'), {
        code: outcome === 'unsent' ? 'LOOP_SOURCE_CHANGED' : 'CANONICAL_CONVERSATION_CHANGED',
        ...(outcome === 'unsent' ? { delivery: 'proved_not_started' } : {}),
      });
    },
  };
  const turnManager = new TurnManager({ metadataStore, bridge, resultResolver });
  let rpc;
  async function restart() {
    rpc?.close();
    rpc = new CodexRpcServer({ turnManager, bridge, metadataStore });
    await Promise.all([metadataStore.ready, rpc.promptLoops.ready]);
    rpc.promptLoops.checkIntervalMs = 10;
    rpc.promptLoops.continuationDelayMs = 1;
  }
  await restart();
  const thread = await turnManager.createThread({ sessionId });
  const readLoop = () => rpc.promptLoops.get(thread.id);
  const call = async (method, params) => {
    const response = await rpc.handleMessage({ id: 1, method, params: { threadId: thread.id, ...params } }, { trusted: true });
    assert.equal(response.error, undefined, response.error?.message);
    return response.result;
  };
  const recover = (loop, fromIteration) => call('loop/recover', { loopId: loop.id, turnId: loop.turnId, fromIteration });
  t.after(async () => {
    await rpc.promptLoops.stop(thread.id);
    await metadataStore.db?.close();
    await fs.rm(root, { force: true, recursive: true });
  });
  return { client, observed, sent, reads, opened, readLoop, history, turnManager, recover, call, restart, thread, metadataStore,
    rebuild: ({ legacy = false } = {}) => legacy ? rpc.existingChats.rebuild({ threadId: thread.id, sourceClientId })
      : call('thread/rebuild', { sourceClientId }),
    start: params => call('loop/start', { sourceClientId, message: 'Continue the plan', maxIterations: 5, ...params }) };
}

test('after a browser restart a new tab can verify the exact saved Loop reply without submitting anything', async t => {
  const { call, client, history, metadataStore, opened, readLoop, restart, sent, thread, turnManager } =
    await fixture(t, [], undefined, { json: true });
  const store = new PromptLoopStore(metadataStore.rootDir);
  const id = 'a'.repeat(32);
  const turnId = 'turn_loop_' + id + '_17';
  const threadId = thread.id;
  const loop = { id, threadId, currentThreadId: threadId, sessionId, sourceClientId, turnId,
    status: 'running', phase: 'turn', iteration: 17, completedTurns: 16, noProgress: 0, errors: 0, rollovers: 0,
    signals: { completion: 'DONE', custom: [] }, params: { message: 'Continue the plan' }, policy: normalizeLoopRules({}),
    history: [{ turnId: 'previous', threadId, sessionId, iteration: 16, turnStatus: 'completed', action: 'continue' }],
    chats: [{ threadId, sessionId, completedTurns: 16, turnsAtReset: 15 }] };
  await store.saveRun(loop);
  await metadataStore.createTurn({ id: turnId, threadId, status: 'running', input: {
    sessionId, sourceClientId, message: 'Continue', output: { expected: 'text' },
    metadata: { promptLoopId: id, promptLoopIteration: 17, promptLoopMarker: 'DONE' },
  } });
  await turnManager.recordTurnEvent(turnId, 'prompt.sent', { submittedUserTurnKey: 'submitted', clientId: sourceClientId });
  client.id = 'extension:tab:99';
  await restart();
  const [interrupted] = await store.loadRuns();
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(readLoop().canContinueHere, undefined);
  const refresh = () => call('thread/history/refresh', { sourceClientId: client.id, background: true, includeItems: true });
  history.messages.push(user('submitted'), assistant('reply', 'Step 17 is complete'));
  await refresh();
  assert.equal(readLoop().canContinueHere, undefined);
  history.completedAssistantIds.push('reply');
  await refresh();
  assert.equal((await turnManager.getTurn(turnId)).output.response.sourceClientId, client.id);
  const restored = await until(readLoop, run => run.canContinueHere);
  assert.equal(restored.completedTurns, 17);
  assert.equal(restored.chats[0].completedTurns, 17);
  assert.equal(restored.chats[0].turnsAtReset, 15);
  assert.equal(restored.history.at(-1).turnId, turnId);
  assert.equal(restored.status, 'interrupted');
  assert.equal(restored.phase, 'recovered');

  // Older Bridge versions could persist the reply but leave the Loop interrupted.
  await store.saveRun(interrupted);
  await restart();
  assert.equal(readLoop().canContinueHere, true);
  await restart();
  assert.equal(readLoop().completedTurns, 17);
  assert.equal(readLoop().history.length, 2);
  const draft = await call('loop/continuation/preview', { loopId: id, finishedAt: readLoop().finishedAt });
  assert.equal(draft.sessionId, sessionId);
  assert.deepEqual(sent, []);
  assert.deepEqual(opened, []);
});

test('recovers the exact finished answer after reopening the original chat and replaces its partial response', async t => {
  const { client, history, opened, readLoop, recover, sent, start, turnManager } = await fixture(t, ['changed']);
  const { loop: started, turn } = await start({ sourceClientId: '' });
  const failed = await until(readLoop, loop => loop.status === 'failed');
  assert.equal(failed.canRecover, true);
  client.session = { id: 'different-chat' };
  const text = `Done\n${marker(sent[0])}`;
  history.messages.push(user('user-1'), assistant('answer-1', text));
  history.completedAssistantIds.push('answer-1');
  await recover(failed);
  const completed = await until(readLoop, loop => loop.status === 'completed');
  assert.equal(completed.id, started.id);
  assert.equal(completed.turnId, turn.id);
  assert.equal(completed.completedTurns, 1);
  assert.deepEqual(completed.history.map(item => item.turnStatus), ['failed', 'completed']);
  assert.deepEqual(opened, [sessionId]);
  assert.equal(sent.length, 1);
  const items = (await turnManager.getItems({ turnId: turn.id })).filter(item => item.type === 'agent_message');
  assert.equal(items.length, 1);
  assert.equal(items[0].content.sourceMessageId, 'answer-1');
  assert.equal(items[0].content.text, text);
});

test('following a verified generation restores Running and advances the same Loop once', async t => {
  const { history, readLoop, recover, observed, reads, sent, start } = await fixture(t, ['changed', 'complete']);
  await start();
  const failed = await until(readLoop, loop => loop.status === 'failed');
  observed('active', 'user-1');
  await Promise.all([recover(failed), recover(failed)]);
  const waiting = await until(readLoop, loop => loop.recovery?.following);
  assert.equal(waiting.status, 'running');
  assert.equal(waiting.turnId, failed.turnId);
  assert.equal(reads.length, 0);
  assert.equal(sent.length, 1);
  history.messages.push(user('user-1'), assistant('answer-1', 'Continue working'));
  history.completedAssistantIds.push('answer-1');
  observed('stopped', 'user-1', 'answer-1');
  const completed = await until(readLoop, loop => loop.status === 'completed');
  assert.equal(completed.id, failed.id);
  assert.equal(completed.completedTurns, 2);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].sessionId, sessionId);
});

test('a recovered completion passes its exact history artifact to the usual ZIP result pipeline', async t => {
  const { history, readLoop, recover, sent, start, turnManager } = await fixture(t, ['changed'], {
    async resolve(operation, response) {
      assert.equal(operation.request.output.required, true);
      assert.equal(operation.id, response.requestId);
      const [artifact] = response.artifacts;
      assert.deepEqual(artifact.historySource, { sessionId, messageId: 'answer-1' });
      assert.equal(artifact.sourceTurnKey, response.turnKey);
      return { type: 'zip', artifactId: artifact.id };
    },
  });
  const { turn } = await start({ output: { expected: 'zip', required: true } });
  const failed = await until(readLoop, loop => loop.status === 'failed');
  history.messages.push(user('user-1'), { ...assistant('answer-1', marker(sent[0])),
    historyFiles: [{ name: 'result.zip', url: 'sandbox:/mnt/data/result.zip' }] });
  history.completedAssistantIds.push('answer-1');
  await recover(failed);
  await until(readLoop, loop => loop.status === 'completed');
  assert.equal((await turnManager.getTurn(turn.id)).output.type, 'zip');
  assert.equal(sent.length, 1);
});

test('retries a proved-unsent prompt on the same logical step and preserves its prompt and attachments', async t => {
  const { readLoop, recover, sent, start } = await fixture(t, ['unsent', 'complete']);
  await start({ attachments: ['file-1'] });
  const failed = await until(readLoop, loop => loop.status === 'failed');
  await recover(failed);
  const completed = await until(readLoop, loop => loop.status === 'completed');
  assert.equal(completed.id, failed.id);
  assert.equal(completed.iteration, failed.iteration);
  assert.notEqual(completed.turnId, failed.turnId);
  assert.equal(sent[1].message, sent[0].message);
  assert.deepEqual(sent[1].attachments, ['file-1']);
});

test('requires a current matching branch and never resends an ambiguous prompt', async t => {
  for (const outcome of ['unknown', 'changed']) {
    const { history, readLoop, recover, sent, start } = await fixture(t, [outcome]);
    await start();
    const failed = await until(readLoop, loop => loop.status === 'failed');
    history.messages.push(user('user-1'), assistant('answer-1', 'Old answer'), user('later-user'));
    history.completedAssistantIds.push('answer-1');
    await recover(failed);
    const blocked = await until(readLoop, loop => loop.status === 'failed' && loop.recovery?.message);
    assert.match(blocked.recovery.message, outcome === 'unknown' ? /belongs to the interrupted turn/ : /latest request/);
    assert.equal(blocked.recovery.fromIteration, undefined);
    assert.equal(sent.length, 1);
  }
});

test('continues past an interrupted step only after the previous turn and explicit choice are verified', async t => {
  const { history, readLoop, recover, sent, start } = await fixture(t, ['continue', 'changed', 'complete']);
  await start();
  const failed = await until(readLoop, loop => loop.status === 'failed');
  history.messages.push(user('user-2'));
  await recover(failed);
  const needsChoice = await until(readLoop, loop => loop.recovery?.fromIteration === 1);
  assert.equal(sent.length, 2);
  await recover(needsChoice, 1);
  const completed = await until(readLoop, loop => loop.status === 'completed');
  assert.equal(completed.id, failed.id);
  assert.equal(completed.iteration, 3);
  assert.equal(completed.completedTurns, 2);
  assert.deepEqual(completed.history.map(item => item.turnStatus), ['completed', 'failed', 'completed']);
  assert.equal(sent[2].sessionId, sessionId);
});

test('rebuild preserves recoverable Loop turns, events and items in both metadata stores', async t => {
  for (const json of [false, true]) {
    const { call, history, metadataStore, readLoop, rebuild, recover, sent, start, thread, turnManager } =
      await fixture(t, ['continue', 'changed'], undefined, { json });
    await metadataStore.createTurn({ id: 'old-turn', threadId: thread.id, status: 'completed', createdAt: '2020-01-01' });
    await start();
    const failed = await until(readLoop, loop => loop.status === 'failed');
    const text = `Done\n${marker(sent[1])}`;
    history.messages.push(user('user-2', sent[1].message), assistant('answer-2', text));
    history.completedAssistantIds.push('answer-2');

    const rebuilt = await rebuild();
    assert.equal(rebuilt.turnsRemoved, 1);
    assert.ok(await turnManager.getTurn(failed.turnId));
    assert.ok(await turnManager.getTurn(failed.history[0].turnId));
    assert.ok((await turnManager.getTurnEvents(failed.turnId)).some(event => event.type === 'prompt.sent'));
    assert.ok((await turnManager.getItems({ turnId: failed.turnId })).length);
    await recover(failed);
    await until(readLoop, loop => loop.status === 'completed');
    assert.equal((await call('turn/get', { turnId: failed.turnId })).turn.output.answer, text);
    assert.equal(sent.length, 2);
  }
});

test('resumes a previously rebuilt Loop after restart and follows its exact repeated request', async t => {
  const { call, history, observed, readLoop, rebuild, recover, restart, sent, start, turnManager } =
    await fixture(t, ['continue', 'continue', 'changed', 'complete'], undefined, { json: true });
  await start();
  const failed = await until(readLoop, loop => loop.status === 'failed');
  assert.equal(sent[1].message, sent[2].message);
  history.messages.push(user('user-3', sent[2].message));
  await rebuild({ legacy: true });
  assert.equal(await turnManager.getTurn(failed.turnId), null);
  await restart();
  assert.equal(readLoop().canRecover, true);

  history.partial = true;
  history.sourceGenerating = true;
  observed('active', 'user-3');
  await recover(failed);
  await until(readLoop, loop => loop.recovery?.following);
  assert.equal(sent.length, 3);

  history.partial = false;
  history.sourceGenerating = false;
  history.messages.push(assistant('answer-3', 'Continue working'));
  history.completedAssistantIds.push('answer-3');
  observed('stopped', 'user-3', 'answer-3');
  const completed = await until(readLoop, loop => loop.status === 'completed');
  assert.equal(completed.id, failed.id);
  assert.equal(completed.completedTurns, 4);
  const recovered = await call('turn/get', { turnId: failed.turnId });
  assert.equal(recovered.turn.output.answer, 'Continue working');
  assert.equal(recovered.items.find(item => item.type === 'user_message').content.sourceMessageId, 'user-3');
  assert.equal(sent.length, 4);
});

test('a rebuilt Loop with a later browser request stays interrupted', async t => {
  const { history, readLoop, rebuild, recover, sent, start, turnManager } = await fixture(t, ['continue', 'changed']);
  await start();
  const failed = await until(readLoop, loop => loop.status === 'failed');
  history.messages.push(user('user-2', sent[1].message), assistant('answer-2', 'Loop answer'), user('later-user', 'A different request'));
  history.completedAssistantIds.push('answer-2');
  await rebuild({ legacy: true });

  await recover(failed);
  const blocked = await until(readLoop, loop => loop.status === 'failed' && loop.recovery?.message);
  assert.match(blocked.recovery.message, /could not verify.*rebuilt history/i);
  assert.equal(blocked.recovery.fromIteration, undefined);
  assert.equal(await turnManager.getTurn(failed.turnId), null);
  assert.equal(sent.length, 2);
});

test('a legacy rebuild can continue from its verified prefix after explicit confirmation', async t => {
  const { readLoop, rebuild, recover, sent, start } = await fixture(t, ['continue', 'changed', 'complete']);
  await start();
  const failed = await until(readLoop, loop => loop.status === 'failed');
  await rebuild({ legacy: true });

  await recover(failed);
  const needsChoice = await until(readLoop, loop => loop.status === 'failed' && loop.recovery?.fromIteration === 1);
  assert.equal(sent.length, 2);
  await recover(needsChoice, 1);
  const completed = await until(readLoop, loop => loop.status === 'completed');
  assert.equal(completed.id, failed.id);
  assert.equal(completed.iteration, 3);
  assert.equal(sent.length, 3);
});
