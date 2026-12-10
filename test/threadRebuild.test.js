import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MetadataStore } from '../src/metadataStore.js';
import { MetadataJsonStore } from '../src/metadataJsonStore.js';
import { FileStore } from '../src/fileStore.js';
import { TurnManager } from '../src/turnManager.js';
import { CodexRpcServer } from '../src/codexRpcServer.js';

async function createRebuildFixture(t, { bridge } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-thread-rebuild-'));
  const metadataStore = new MetadataStore(root);
  const fileStore = new FileStore(path.join(root, 'files'));
  await Promise.all([metadataStore.ready, fileStore.ready]);
  const turnManager = new TurnManager({ metadataStore, fileStore, bridge });
  const rpc = new CodexRpcServer({ turnManager, bridge, fileStore, metadataStore });
  t.after(async () => {
    await rpc.promptLoops?.ready?.catch?.(() => {});
    await metadataStore.db?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { root, rpc, turnManager, metadataStore };
}

test('thread/rebuild fails closed without mutating state when session is missing or unavailable', async (t) => {
  let historyResult = { status: 'unavailable', reason: 'not-found', messages: [] };
  const bridge = {
    health: () => ({
      clients: [
        { id: 'tab-1', ready: true, compatible: true, session: { id: 'sess-123' } },
      ],
      selectedClientId: 'tab-1',
    }),
    readConversationHistory: async () => historyResult,
    selectSession: async () => ({}),
  };
  const { rpc, metadataStore } = await createRebuildFixture(t, { bridge });

  // 1. Unlinked thread should fail immediately
  const unlinked = await metadataStore.createThread({ id: 'thr_unlinked', title: 'New chat', sessionId: '' });
  const unlinkedRes = await rpc.handleMessage({ id: 1, method: 'thread/rebuild', params: { threadId: unlinked.id } }, { trusted: true });
  assert.ok(unlinkedRes.error);
  assert.match(unlinkedRes.error.message, /not linked/i);

  // 2. Linked thread with unavailable history should fail AND preserve existing local turns/items
  const linked = await metadataStore.createThread({ id: 'thr_linked', title: 'Linked chat', sessionId: 'sess-123' });
  await metadataStore.createTurn({ id: 'turn_old', threadId: linked.id, status: 'running', input: { message: 'stuck prompt' } });
  await metadataStore.createItem({ id: 'item_old', threadId: linked.id, turnId: 'turn_old', type: 'user_message', content: { text: 'stuck prompt' } });

  const unavailRes = await rpc.handleMessage({ id: 2, method: 'thread/rebuild', params: { threadId: linked.id } }, { trusted: true });
  assert.ok(unavailRes.error);
  assert.match(unavailRes.error.message, /unavailable/i);

  // Verify existing local state was untouched
  const turnsAfterFail = await metadataStore.listTurns({ threadId: linked.id });
  const itemsAfterFail = await metadataStore.listItems({ threadId: linked.id });
  assert.equal(turnsAfterFail.length, 1);
  assert.equal(turnsAfterFail[0].id, 'turn_old');
  assert.equal(itemsAfterFail.length, 1);
  assert.equal(itemsAfterFail[0].id, 'item_old');
});

test('thread/rebuild clears stuck local turns/items and rebuilds history from live ChatGPT session', async (t) => {
  const bridge = {
    health: () => ({
      clients: [
        { id: 'tab-1', ready: true, compatible: true, session: { id: 'sess-live' } },
      ],
      selectedClientId: 'tab-1',
    }),
    readConversationHistory: async () => ({
      status: 'available',
      source: 'conversation-record',
      partial: false,
      messages: [
        { id: 'u1', role: 'user', text: 'First prompt' },
        { id: 'a1', role: 'assistant', text: 'First live reply' },
        { id: 'u2', role: 'user', text: 'Second prompt' },
        { id: 'a2', role: 'assistant', text: 'Second live reply' },
      ],
    }),
    selectSession: async () => ({}),
  };
  const { rpc, metadataStore, turnManager } = await createRebuildFixture(t, { bridge });

  const thread = await metadataStore.createThread({
    id: 'thr_stuck',
    title: 'Stuck chat',
    sessionId: 'sess-live',
    metadata: { chatTitleSource: 'chatgpt', supersededMessageIds: ['old-id'] },
  });
  await metadataStore.createTurn({ id: 'turn_stuck', threadId: thread.id, status: 'running', input: { message: 'Second prompt' } });
  await metadataStore.createItem({ id: 'item_stuck', threadId: thread.id, turnId: 'turn_stuck', type: 'user_message', content: { text: 'Second prompt' } });
  const controller = new AbortController();
  turnManager.controllers.set('turn_stuck', controller);

  const res = await rpc.handleMessage({ id: 3, method: 'thread/rebuild', params: { threadId: thread.id } }, { trusted: true });
  assert.equal(res.error, undefined);
  assert.equal(res.result.rebuilt, true);
  assert.equal(res.result.messageCount, 4);
  assert.equal(res.result.turnsRemoved, 1);
  assert.equal(res.result.itemsRemoved, 1);
  assert.equal(controller.signal.aborted, true);
  assert.equal(turnManager.controllers.has('turn_stuck'), false);

  const turns = await metadataStore.listTurns({ threadId: thread.id });
  const items = await metadataStore.listItems({ threadId: thread.id });
  assert.equal(turns.length, 0);
  assert.equal(items.length, 0);

  const getRes = await rpc.handleMessage({ id: 4, method: 'thread/get', params: { threadId: thread.id, includeItems: true } }, { trusted: true });
  assert.equal(getRes.error, undefined);
  assert.equal(getRes.result.turns.length, 0);
  assert.equal(getRes.result.items.length, 4);
  assert.equal(getRes.result.items[3].content.text, 'Second live reply');

  const storedThread = await metadataStore.getThread(thread.id);
  assert.equal(storedThread.metadata.chatTitleSource, 'chatgpt');
  assert.equal(storedThread.metadata.supersededMessageIds, undefined);
  assert.equal(storedThread.metadata.importedChat, true);
});

test('MetadataJsonStore.remove persists tombstones across reload', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-json-remove-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const store = new MetadataJsonStore(root);
  await store.load();
  await store.put('turns', 'turn_1', { id: 'turn_1', threadId: 'thr_1', idempotencyKey: 'key_1', status: 'running' });
  await store.put('items', 'item_1', { id: 'item_1', threadId: 'thr_1', turnId: 'turn_1' });
  await store.appendEvent('turn_1', { type: 'turn/started' });

  await store.remove('items', 'item_1');
  await store.remove('turns', 'turn_1');
  assert.equal(store.state.items.item_1, undefined);
  assert.equal(store.state.turns.turn_1, undefined);
  assert.equal(store.state.turns['idempotency:key_1'], undefined);

  const reloaded = new MetadataJsonStore(root);
  await reloaded.load();
  assert.equal(reloaded.state.items.item_1, undefined);
  assert.equal(reloaded.state.turns.turn_1, undefined);
  assert.equal(reloaded.state.turns['idempotency:key_1'], undefined);
  assert.equal(reloaded.state.turnEvents.turn_1, undefined);
});
