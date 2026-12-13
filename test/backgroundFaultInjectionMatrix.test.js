import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BackgroundStateStore,
  DownloadStatus,
} from '../tools/chrome-bridge-extension/background/stateV6.js';
import { createExtensionEnvelope, ExtensionMessageType } from '../src/bridge/protocol/v5.js';

function memoryStorage() {
  const values = {};
  let failNextSet = false;
  return {
    values,
    failNext() { failNextSet = true; },
    async get(key) {
      if (key === null) return structuredClone(values);
      return { [key]: structuredClone(values[key]) };
    },
    async set(patch) {
      if (failNextSet) {
        failNextSet = false;
        throw new Error('injected storage failure');
      }
      Object.assign(values, structuredClone(patch));
    },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete values[key];
    },
  };
}

const lease = {
  requestId: 'request-fault',
  leaseId: 'lease-fault',
  ownerServerInstanceId: 'server-fault',
  responseEpoch: 0,
  contentEpoch: 'content-fault',
};

const envelope = createExtensionEnvelope(ExtensionMessageType.EFFECT_SUCCEEDED, {
  requestId: lease.requestId,
  effectId: 'effect-fault',
  effectType: 'prompt.delivery',
}, {
  messageId: 'outbox-fault',
  source: {
    clientId: 'client-fault', tabId: 41, backgroundEpoch: 'background-fault', contentEpoch: lease.contentEpoch, sequence: 1,
  },
  request: { requestId: lease.requestId, leaseId: lease.leaseId, ownerServerInstanceId: lease.ownerServerInstanceId, responseEpoch: 0 },
  effectId: 'effect-fault',
});
const commandAcceptedEnvelope = createExtensionEnvelope(ExtensionMessageType.COMMAND_ACCEPTED, {
  commandId: 'command-fault', requestId: lease.requestId, commandMode: 'result',
}, {
  messageId: 'command-accepted-fault', commandId: 'command-fault',
  source: { clientId: 'client-fault', tabId: 41, backgroundEpoch: 'background-fault', contentEpoch: lease.contentEpoch, sequence: 0 },
  request: lease,
});
const releaseRecoveryAcceptedEnvelope = createExtensionEnvelope(ExtensionMessageType.COMMAND_ACCEPTED, {
  commandId: 'release-recovery-fault', commandType: 'request.release', requestId: lease.requestId,
  commandScope: 'request', commandMode: 'release',
}, {
  messageId: 'release-recovery-accepted-fault', commandId: 'release-recovery-fault',
  source: { clientId: 'client-fault', tabId: 41, backgroundEpoch: 'background-fault', contentEpoch: lease.contentEpoch, sequence: 0 },
  request: lease,
});
const releaseRecoveryTerminalEnvelope = createExtensionEnvelope(ExtensionMessageType.LEASE_RELEASED, {
  commandId: 'release-recovery-fault', requestId: lease.requestId, released: true, activeRequest: null,
}, {
  messageId: 'release-recovery-terminal-fault', commandId: 'release-recovery-fault',
  source: { clientId: 'client-fault', tabId: 41, backgroundEpoch: 'background-fault', contentEpoch: lease.contentEpoch, sequence: 0 },
  request: lease,
});


const scenarios = [
  {
    name: 'content attach',
    setup: [],
    event: { type: 'content.attached', contentEpoch: lease.contentEpoch },
    verify(state) { assert.equal(state.contentEpoch, ''); },
  },
  {
    name: 'lease claim',
    setup: [{ type: 'content.attached', contentEpoch: lease.contentEpoch }],
    event: { type: 'lease.claim', ...lease },
    verify(state) { assert.equal(state.lease, null); },
  },
  {
    name: 'command registration',
    setup: [
      { type: 'content.attached', contentEpoch: lease.contentEpoch },
      { type: 'lease.claim', ...lease },
    ],
    event: { type: 'command.registered', ...lease, commandId: 'command-fault', commandType: 'prompt.send' },
    verify(state) { assert.equal(state.commands['command-fault'], undefined); },
  },
  {
    name: 'command dispatch',
    setup: [
      { type: 'content.attached', contentEpoch: lease.contentEpoch },
      { type: 'lease.claim', ...lease },
      { type: 'command.registered', ...lease, commandId: 'command-fault', commandType: 'prompt.send' },
    ],
    event: { type: 'command.dispatched', ...lease, commandId: 'command-fault', acceptedEnvelope: commandAcceptedEnvelope },
    verify(state) { assert.equal(state.commands['command-fault'].status, 'registered'); },
  },
  {
    name: 'effect intent',
    setup: [
      { type: 'content.attached', contentEpoch: lease.contentEpoch },
      { type: 'lease.claim', ...lease },
    ],
    event: { type: 'effect.planned', ...lease, effectId: 'effect-fault', kind: 'prompt.delivery', idempotencyKey: 'idem-fault', preconditionsHash: 'hash-fault' },
    verify(state) { assert.equal(state.effects['effect-fault'], undefined); },
  },
  {
    name: 'effect dispatch',
    setup: [
      { type: 'content.attached', contentEpoch: lease.contentEpoch },
      { type: 'lease.claim', ...lease },
      { type: 'effect.planned', ...lease, effectId: 'effect-fault', kind: 'prompt.delivery', idempotencyKey: 'idem-fault', preconditionsHash: 'hash-fault' },
    ],
    event: { type: 'effect.dispatched', ...lease, effectId: 'effect-fault', idempotencyKey: 'idem-fault' },
    verify(state) { assert.equal(state.effects['effect-fault'].status, 'planned'); },
  },
  {
    name: 'critical outbox enqueue',
    setup: [{ type: 'content.attached', contentEpoch: lease.contentEpoch }],
    event: { type: 'outbox.enqueued', contentEpoch: lease.contentEpoch, envelope },
    verify(state) { assert.equal(state.outbox.length, 0); },
  },
  {
    name: 'download plan',
    setup: [
      { type: 'content.attached', contentEpoch: lease.contentEpoch },
      { type: 'lease.claim', ...lease },
    ],
    event: {
      type: 'download.transition', ...lease, captureId: 'capture-fault', status: DownloadStatus.PLANNED,
      effectId: 'effect-fault', artifactCandidateId: 'candidate-fault', expectedNames: ['result.zip'],
    },
    verify(state) { assert.equal(state.downloads['capture-fault'], undefined); },
  },
  {
    name: 'lease release',
    setup: [
      { type: 'content.attached', contentEpoch: lease.contentEpoch },
      { type: 'lease.claim', ...lease },
      { type: 'lease.releasing', ...lease },
    ],
    event: { type: 'lease.release', ...lease },
    verify(state) { assert.equal(state.lease.status, 'releasing'); },
  },
  {
    name: 'stale lease release recovery',
    setup: [
      { type: 'content.attached', contentEpoch: lease.contentEpoch },
      { type: 'lease.claim', ...lease },
      { type: 'lease.quarantine', ...lease, reason: 'release outcome is unresolved' },
    ],
    event: {
      type: 'lease.release_recover', ...lease,
      commandId: 'release-recovery-fault', commandType: 'request.release', scope: 'request', mode: 'release',
      causationId: 'release-recovery-causation-fault', idempotencyKey: 'release-recovery-fault',
      retryPolicy: 'always', reconcilePolicy: 'lease_cleanup', operation: 'control',
      preconditions: { commandType: 'request.release' },
      acceptedEnvelope: releaseRecoveryAcceptedEnvelope,
      terminalEnvelope: releaseRecoveryTerminalEnvelope,
    },
    verify(state) {
      assert.equal(state.lease.status, 'quarantined');
      assert.equal(state.lease.releaseRecoveryUsed, undefined);
      assert.equal(state.commands['release-recovery-fault'], undefined);
    },
    verifyRetry(state) {
      assert.equal(state.lease.status, 'releasing');
      assert.equal(state.lease.releaseRecoveryUsed, true);
      assert.equal(state.commands['release-recovery-fault'].status, 'dispatched');
      assert.equal(state.outbox.some((entry) => entry.messageId === releaseRecoveryAcceptedEnvelope.messageId), true);
    },
  },
];

for (const scenario of scenarios) {
  test(`background persistence fault at ${scenario.name} leaves the prior revision authoritative and is retryable`, async () => {
    const storage = memoryStorage();
    const store = new BackgroundStateStore(storage, 'background-fault');
    for (const setupEvent of scenario.setup) {
      const outcome = await store.transition(41, setupEvent);
      assert.equal(outcome.accepted, true, `${scenario.name}: setup ${setupEvent.type}`);
    }
    const before = structuredClone(await store.read(41));
    storage.failNext();
    await assert.rejects(
      store.transition(41, scenario.event),
      (error) => error?.code === 'BACKGROUND_STATE_PERSIST_FAILED' && error?.eventType === scenario.event.type,
    );
    const afterFailure = await store.read(41);
    assert.deepEqual(afterFailure, before);
    scenario.verify(afterFailure);

    const retry = await store.transition(41, scenario.event);
    assert.equal(retry.accepted, true, `${scenario.name}: physical retry must apply once`);
    assert.equal(retry.state.revision, before.revision + 1);
    scenario.verifyRetry?.(retry.state);
  });
}

test('negative ACK retains critical outbox data while a later positive ACK removes it exactly once', async () => {
  const storage = memoryStorage();
  const store = new BackgroundStateStore(storage, 'background-fault');
  await store.transition(41, { type: 'content.attached', contentEpoch: lease.contentEpoch });
  await store.transition(41, { type: 'outbox.enqueued', contentEpoch: lease.contentEpoch, envelope });
  const rejected = await store.transition(41, {
    type: 'transport.ack_rejected', contentEpoch: lease.contentEpoch, messageId: envelope.messageId, reason: 'canonical_commit_failed',
  });
  assert.equal(rejected.state.outbox.length, 1);
  assert.equal(rejected.state.transport.rejectedAckCount, 1);
  const acknowledged = await store.transition(41, {
    type: 'outbox.acknowledged', contentEpoch: lease.contentEpoch, messageId: envelope.messageId, sequence: 7,
  });
  assert.equal(acknowledged.state.outbox.length, 0);
  assert.equal(acknowledged.state.transport.ackCursor, 7);
  const duplicate = await store.transition(41, {
    type: 'outbox.acknowledged', contentEpoch: lease.contentEpoch, messageId: envelope.messageId, sequence: 8,
  });
  assert.equal(duplicate.accepted, false);
  assert.equal(duplicate.reason, 'outbox_message_missing');
  assert.equal(duplicate.state.transport.ackCursor, 7);
});

test('concurrent cold reads and attachment cannot overwrite the committed document', async () => {
  const storage = memoryStorage();
  const get = storage.get;
  let resume;
  let reads = 0;
  storage.get = async key => {
    const snapshot = await get(key);
    if (++reads === 1) await new Promise(resolve => { resume = resolve; });
    return snapshot;
  };
  const store = new BackgroundStateStore(storage, 'background');
  const first = store.read(41);
  await new Promise(resolve => setImmediate(resolve));
  const attaching = store.transition(41, { type: 'content.attached', contentEpoch: 'new-document' });
  await new Promise(resolve => setImmediate(resolve));
  resume();
  await Promise.all([first, attaching]);
  assert.equal((await store.read(41)).contentEpoch, 'new-document');
  assert.equal(reads, 1);
});

test('closing a tab during persistence cannot resurrect its stored state', async () => {
  const storage = memoryStorage();
  const set = storage.set;
  let resume;
  storage.set = async patch => {
    await new Promise(resolve => { resume = resolve; });
    await set(patch);
  };
  const store = new BackgroundStateStore(storage, 'background');
  const writing = store.transition(41, { type: 'content.attached', contentEpoch: 'gone' });
  await new Promise(resolve => setImmediate(resolve));
  const closing = store.remove(41);
  await new Promise(resolve => setImmediate(resolve));
  resume();
  await Promise.all([writing, closing]);
  assert.deepEqual(storage.values, {});
  assert.equal((await store.read(41)).contentEpoch, '');
});

test('an idle cleanup scan cannot delete a lease acquired after the scan started', async () => {
  const storage = memoryStorage();
  const store = new BackgroundStateStore(storage, 'background');
  await store.transition(41, { type: 'content.attached', contentEpoch: lease.contentEpoch });
  const get = storage.get;
  let resume;
  storage.get = async key => {
    const snapshot = await get(key);
    if (key === null) await new Promise(resolve => { resume = resolve; });
    return snapshot;
  };
  const cleaning = store.cleanupIdleState();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await store.transition(41, { type: 'lease.claim', ...lease })).accepted, true);
  resume();
  assert.deepEqual((await cleaning).removed, []);
  const restored = new BackgroundStateStore(storage, 'next-worker');
  assert.equal((await restored.read(41)).lease.requestId, lease.requestId);
});
