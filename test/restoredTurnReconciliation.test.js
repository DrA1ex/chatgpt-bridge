import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BrowserBridge } from '../src/browserBridge.js';
import { MetadataStore } from '../src/metadataStore.js';
import { TurnManager } from '../src/turnManager.js';
import { createRestoredTurnReconciler } from '../src/turn/restoredTurnReconciliation.js';

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-restart-observation-'));
  const metadataStore = new MetadataStore(dir);
  const lease = { requestId: 'original', ownerServerInstanceId: 'previous-server', leaseId: 'previous-lease', responseEpoch: 0 };
  const client = {
    id: 'tab', contentEpoch: 'reloaded', serverInstanceId: 'current-server', ready: true, compatible: true,
    session: { id: 'conversation' }, pageReady: true, activeRequest: { ...lease, submittedUserTurnKey: '', assistantTurnKey: '' },
    tabObservation: {
      observerId: 'observer', revision: 3, observedAt: Date.now(), stableForMs: 2000, stableSince: 1,
      generation: { state: 'stopped' }, blocker: { state: 'none' }, turn: { key: '', userKey: '' }, output: { state: 'none' },
      conversationId: 'conversation', activeRequest: { ...lease },
    },
  };
  const history = {
    status: 'available', source: 'conversation-record', conversationId: client.session.id,
    messages: [{ role: 'user', id: 'submitted', text: 'Continue' }, { role: 'assistant', id: 'answer', text: 'Finished' }],
    completedAssistantIds: ['answer'],
  };
  const hub = Object.assign(new EventEmitter(), { serverInstanceId: client.serverInstanceId, clients: [client], activeClient: client });
  const commands = [];
  hub.sendToClientWithDelivery = (clientId, payload, { request }) => {
    commands.push({ clientId, payload, request });
    queueMicrotask(() => {
      const sourceRequestActive = Boolean(client.activeRequest);
      const reply = { commandId: payload.commandId, type: 'command.result' };
      if (payload.type === 'response.recover.list') {
        Object.assign(reply, { resultType: 'response.recovered.list', history: { ...history, partial: sourceRequestActive },
          session: client.session, sourceGenerating: false, sourceRequestActive });
        hub.onRead?.(sourceRequestActive, reply);
      } else {
        assert.equal(payload.type, 'request.release');
        assert.equal(payload.recoveryMode, 'stale_lease');
        assert.deepEqual(request, lease);
        if (!hub.quarantine) {
          client.activeRequest = null;
          client.tabObservation = { ...client.tabObservation, activeRequest: null, stableForMs: 0 };
        }
        Object.assign(reply, { type: hub.quarantine ? 'lease.quarantined' : 'lease.released', activeRequest: client.activeRequest });
      }
      hub.emit('client.message', { clientId, payload: reply, envelope: { request } });
    });
    return { client, delivered: Promise.resolve() };
  };
  const bridge = new BrowserBridge(hub, null, null, { dataDir: dir });
  t.after(async () => {
    await bridge.close();
    await metadataStore.db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const turnManager = new TurnManager({ metadataStore, bridge });
  const { id: threadId } = await turnManager.createThread();
  const turnId = lease.requestId;
  await metadataStore.createTurn({ id: turnId, threadId, status: 'running',
    input: { sessionId: '', sourceClientId: client.id, output: { expected: 'text' }, metadata: { promptLoopId: 'loop' } } });
  await metadataStore.createItem({ id: 'progress', turnId, threadId, type: 'progress', status: 'in_progress', content: { active: true } });
  await turnManager.recordTurnEvent(turnId, 'prompt.sent', { submittedUserTurnKey: 'submitted', clientId: client.id });
  const reconcile = createRestoredTurnReconciler({ bridge, turnManager });
  const observe = (type = 'tab.observation') => reconcile({ client: structuredClone(client), payload: { type } });
  return { client, hub, commands, observe, history, bridge, turnManager, turnId, threadId };
}

test('reloading the server and tab repairs an unbound running turn using the saved submission and fresh history', async t => {
  const { client, commands, observe, bridge, turnManager, turnId, threadId } = await setup(t);
  assert.equal(bridge.health().pendingRequests, 0);
  assert.equal(turnManager.isTurnActive(turnId), true);
  await observe('hello');
  await observe('page.status');
  assert.equal(commands.length, 0);
  await Promise.all([observe(), observe()]);
  await observe();
  assert.deepEqual(commands.map(({ payload }) => payload.type), ['response.recover.list', 'request.release', 'response.recover.list']);
  for (const { clientId, payload } of commands.filter(({ request }) => !request)) {
    assert.equal(clientId, client.id);
    assert.equal(payload.historyRequireCurrentSession, true);
    assert.equal(payload.historyBackground, true);
  }
  assert.equal(turnManager.isTurnActive(turnId), false);
  assert.equal((await turnManager.getThread(threadId)).sessionId, 'conversation');
  const turn = await turnManager.getTurn(turnId);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.output.answer, 'Finished');
  const items = await turnManager.getItems({ turnId });
  assert.equal(items.find(item => item.type === 'progress').status, 'completed');
  assert.deepEqual(items.filter(item => item.type === 'agent_message').map(item => item.content.sourceMessageId), ['answer']);
});

test('current, tracked, quarantined, stale or still generating requests do not start cleanup', async t => {
  const { client, commands, observe, turnManager, turnId } = await setup(t);
  const observation = client.tabObservation;
  const initial = structuredClone(client);
  for (const patch of [
    { serverInstanceId: client.activeRequest.ownerServerInstanceId }, { quarantined: true }, { pageReady: false },
    ...[{ degraded: true }, { activeRequest: null }, { stableForMs: 0 }, { observedAt: 1 }, { generation: { state: 'active' } },
      { generation: { state: 'stopped', stopVisible: true } }, { blocker: { state: 'confirmation' } },
      { activeRequest: { ...client.activeRequest, responseEpoch: 1 } }, { turn: { userKey: 'other' } }]
      .map(value => ({ tabObservation: { ...observation, ...value } })),
  ]) {
    Object.assign(client, initial, patch);
    await observe();
  }
  Object.assign(client, initial);
  client.tabObservation.stableSince++;
  turnManager.controllers.set(turnId, new AbortController());
  await observe();
  assert.deepEqual(commands, []);
});

test('a later idle observation rechecks a previously generating turn and refuses another branch', async t => {
  const { client, history, commands, observe, turnManager, turnId } = await setup(t);
  client.tabObservation.generation.state = 'active';
  await observe();
  assert.equal(commands.length, 0);
  client.tabObservation.generation.state = 'stopped';
  history.messages[0].id = 'unrelated';
  await observe();
  assert.equal(commands.length, 1);
  history.messages[0].id = 'submitted';
  history.completedAssistantIds = [];
  client.tabObservation.stableSince++;
  await observe();
  assert.deepEqual(commands.map(c => c.payload.type), ['response.recover.list', 'response.recover.list']);
  assert.equal((await turnManager.getTurn(turnId)).status, 'running');
  history.completedAssistantIds = ['answer'];
  client.tabObservation.stableSince++;
  await observe();
  assert.equal((await turnManager.getTurn(turnId)).status, 'completed');
});

test('a document change during history verification cannot release a replacement tab', async t => {
  const { client, hub, commands, observe } = await setup(t);
  hub.onRead = () => { client.contentEpoch = 'replacement'; };
  await observe();
  assert.deepEqual(commands.map(c => c.payload.type), ['response.recover.list']);
});

test('ambiguous cleanup cannot repeat or publish the provisional read', async t => {
  const { client, hub, commands, observe, turnManager, turnId } = await setup(t);
  hub.quarantine = true;
  await observe();
  client.tabObservation.stableSince++;
  await observe();
  assert.deepEqual(commands.map(c => c.payload.type), ['response.recover.list', 'request.release']);
  assert.equal((await turnManager.getTurn(turnId)).status, 'running');
});

test('a changed reply after release cannot be committed as the original result', async t => {
  const { hub, observe, turnManager, turnId, threadId } = await setup(t);
  hub.onRead = (active, reply) => {
    if (!active) reply.history.completedAssistantIds = [];
  };
  await observe();
  assert.equal(turnManager.isTurnActive(turnId), false);
  assert.equal((await turnManager.getTurn(turnId)).status, 'running');
  assert.equal((await turnManager.getThread(threadId)).sessionId, '');
});

test('transient missing history after release retries only the read on a later fresh observation', async t => {
  const { client, commands, hub, observe, turnManager, turnId } = await setup(t);
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: started });
  hub.onRead = (active, reply) => {
    if (!active) reply.history = { status: 'unavailable', conversationId: 'conversation' };
  };
  await observe();
  assert.equal(turnManager.isTurnActive(turnId), false);
  assert.equal((await turnManager.getTurn(turnId)).status, 'running');
  hub.onRead = null;
  client.tabObservation.stableForMs = 2000;
  await observe();
  assert.equal(commands.length, 3);
  t.mock.timers.tick(31_000);
  client.tabObservation.observedAt = Date.now();
  await observe();
  assert.deepEqual(commands.map(c => c.payload.type),
    ['response.recover.list', 'request.release', 'response.recover.list', 'response.recover.list']);
  assert.equal((await turnManager.getTurn(turnId)).status, 'completed');
});
