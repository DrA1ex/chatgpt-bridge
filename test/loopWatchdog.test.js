import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';
import { commandResult, emitPromptSubmitted, emitTabObservation } from './support/bridgeObservation.js';

// Run the real deadline, request, turn and Loop controllers. Only Chrome and
// the conversation endpoint are simulated. No manual snapshot or resume.
process.env.FORCED_SNAPSHOT_AFTER_MS = '100';
process.env.FORCED_SNAPSHOT_COOLDOWN_MS = '150';
const { BrowserBridge } = await import('../src/browserBridge.js');
const { MetadataStore } = await import('../src/metadataStore.js');
const { TurnManager } = await import('../src/turnManager.js');
const { PromptLoopController } = await import('../src/turn/promptLoopController.js');

const session = { id: 'conversation-1' };
const url = 'https://chatgpt.com/c/conversation-1';
const finalText = 'Finished the first part. More work remains.';

class LoopTab extends EventEmitter {
  activeClient = { id: 'client-1', ready: true, session, url };
  clients = [this.activeClient];
  sent = [];

  sendToClient(clientId, payload) {
    assert.equal(clientId, this.activeClient.id);
    this.sent.push(payload);
    if (payload.type === 'request.release') {
      setImmediate(() => this.emit('client.message', { clientId, payload: {
        type: 'lease.released', commandId: payload.commandId, released: true, activeRequest: null,
      } }));
    }
    return this.activeClient;
  }

  sendToClientWithDelivery(clientId, payload) {
    return { client: this.sendToClient(clientId, payload), delivered: Promise.resolve() };
  }
}

async function recoveryFor(hub, request, parser) {
  const record = { conversation_id: session.id, current_node: 'answer', mapping: {
    prompt: { parent: null, message: { author: { role: 'user' }, id: request.submittedUserTurnKey } },
    answer: { parent: 'prompt', message: { author: { role: 'assistant' }, id: 'final-id',
      status: 'finished_successfully', end_turn: true, content: { content_type: 'text', parts: [finalText] } } },
  } };
  const sandbox = vm.createContext({ location: new URL(url), document: { title: 'Fixture' },
    URL, AbortController, setTimeout, clearTimeout, fetch: async () => Response.json(record) });
  for (const name of ['requestSnapshotPolicy', 'requestState', 'conversationReconciliation', 'responseRecovery']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/content/${name}.js`, 'utf8'), sandbox);
  }
  return sandbox.ChatGptResponseRecovery.createResponseRecovery({
    ...parser.snapshots, getActiveRequest: () => request, getCurrentSession: () => session,
    publicRequestStatus: sandbox.ChatGptRequestState.publicRequestStatus,
    REQUEST_SNAPSHOT_POLICY: sandbox.ChatGptRequestSnapshotPolicy, isGenerating: () => false, diagnostic() {},
    send({ type, commandId, ...data }) {
      assert.equal(type, 'request.snapshot', data.message);
      hub.emit('client.message', { clientId: hub.activeClient.id, payload: commandResult(commandId, type, data) });
    },
  });
}

test('Loop advances once when a streaming answer leaves an empty final body with its native ID', t =>
  runLoop(t, html => html.replace('The sums match.', ''), true));

test('Loop advances once when the completed row loses its response body marker', t =>
  runLoop(t, html => html.replace('data-response-body="final-id"', ''), false));

test('Loop recovers the answer instead of accepting remaining activity rows as final', t =>
  runLoop(t, html => html.replaceAll(' aria-hidden="true"', '').replace(/<!-- final row -->.*?<!-- end final row -->/s, ''), false));

async function runLoop(t, afterStreaming, hasFinalBody) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'loop-watchdog-'));
  const hub = new LoopTab();
  const bridge = new BrowserBridge(hub);
  const metadataStore = new MetadataStore(dir);
  const turnManager = new TurnManager({ metadataStore, bridge });
  const loop = new PromptLoopController({ turnManager, bridge, continuationDelayMs: 20, checkIntervalMs: 100 });
  const thread = await turnManager.createThread({ sessionId: session.id });
  t.after(async () => {
    await loop.stop(thread.id);
    await bridge.close();
    await metadataStore.db?.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const parser = await createAssistantFixtureParser();
  const html = await fs.readFile(new URL('./fixtures/chat-dom/grouped-sibling-rows.html', import.meta.url), 'utf8');
  const start = await loop.start({ threadId: thread.id, sourceClientId: hub.activeClient.id, message: 'Test task', maxIterations: 2 });
  let recovery;
  let index = 0;
  let prompts = 0;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && loop.get(thread.id).status === 'running') {
    await delay(10);
    while (index < hub.sent.length) {
      const command = hub.sent[index++];
      const { requestId } = command;
      if (command.type === 'response.snapshot.request') {
        await recovery.handleResponseSnapshotRequest(command);
        continue;
      }
      if (command.type !== 'prompt.send') continue;
      const userTurnKey = ++prompts === 1 ? 'fixture-user' : 'next-user';
      emitPromptSubmitted(hub, { requestId, submittedUserTurnKey: userTurnKey });
      if (prompts === 1) {
        const { source } = bridge.requestStateDiagnostics(requestId).state;
        const request = { requestId, submittedUserTurnKey: userTurnKey, leaseId: source.leaseId,
          ownerServerInstanceId: source.ownerServerInstanceId, responseEpoch: 0, phase: 'waiting_for_assistant_turn' };
        const stream = parser.parseRequestWithoutAssistant(html.replace('state="complete"', 'state="in_progress"'), request);
        assert.equal(stream.answer, 'The sums match.');
        assert.equal(stream.streamingVisible, true);
        request.assistantTurnKey = stream.turnKey;
        emitTabObservation(hub, { requestId, userTurnKey, assistantTurnKey: stream.turnKey, generation: 'active', answer: stream.answer });
        const empty = parser.parseRequestWithoutAssistant(afterStreaming(html), request);
        assert.equal(empty.hasFinalMessage, hasFinalBody);
        assert.equal(empty.answer, '');
        assert.equal(empty.messageId, hasFinalBody ? 'final-id' : '');
        emitTabObservation(hub, { requestId, userTurnKey, assistantTurnKey: empty.turnKey, answer: empty.answer });
        recovery = await recoveryFor(hub, request, parser);
      } else {
        assert.match(command.message, /Continue the original task/);
        const marker = command.message.match(/BRIDGEDONE-[a-f0-9]+/)[0];
        emitTabObservation(hub, { requestId, userTurnKey, assistantTurnKey: 'assistant-2', answer: 'Done\n' + marker });
      }
    }
  }
  const end = loop.get(thread.id);
  assert.equal(end.status, 'completed', end.reason || end.phase);
  assert.equal(end.completedTurns, 2);
  assert.equal(prompts, 2);
  assert.equal((await turnManager.getTurn(start.turn.id)).output.response.answer, finalText);
  assert.equal(hub.sent.filter(command => command.type === 'request.release').length, 2);
}
