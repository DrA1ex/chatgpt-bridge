import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserExtensionHub } from '../src/browserExtensionHub.js';
import { connectExtensionClient } from './helpers/extensionClient.js';
import { ExtensionMessageType, createExtensionEnvelope } from '../src/bridge/protocol/v5.js';
import { createPromptExecutionPlan } from '../src/bridge/requestExecutionPlan.js';
import { readBundledExtensionInfo } from '../src/extensionStartup.js';

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for extension client state');
}

test('hub exposes server identity and preserves only immutable request routing ownership', async () => {
  const bundledExtension = await readBundledExtensionInfo();
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-a',
    url: 'https://chatgpt.com/c/session-a',
    transportHealth: { outbox: { size: 2, observationCoalesced: 4 }, tabQueue: { pending: 1, highWater: 3 } },
    activeRequest: {
      requestId: 'turn-a',
      leaseId: 'lease-a',
      ownerServerInstanceId: 'server-other',
      responseEpoch: 2,
      submittedUserTurnKey: 'user-a',
      assistantTurnKey: 'assistant-a',
    },
  });
  try {
    const client = hub.clients.find((item) => item.id === 'tab-a');
    assert.equal(hub.serverInstanceId, 'server-current');
    assert.equal(client.serverInstanceId, 'server-current');
    assert.equal(client.extensionBundleId, bundledExtension.bundleId);
    assert.equal(client.backgroundEpoch, 'test-background-epoch');
    assert.equal(client.contentEpoch, 'test-content-epoch');
    assert.equal(client.activeRequest.ownerServerInstanceId, 'server-other');
    assert.equal(client.transportHealth.outbox.observationCoalesced, 4);
    assert.equal(client.transportHealth.tabQueue.highWater, 3);
    assert.equal(client.activeRequest.leaseId, 'lease-a');
    assert.equal(client.activeRequest.responseEpoch, 2);
    assert.equal(client.activeRequest.submittedUserTurnKey, 'user-a');
    assert.equal(client.activeRequest.assistantTurnKey, 'assistant-a');
    assert.equal(client.activeRequest.generating, undefined);
    assert.equal(client.activeRequest.stopButtonVisible, undefined);
  } finally {
    await clientConnection.close();
  }
});

test('hub recovers a launch token from the ChatGPT URL when the extension handshake omits it', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-launched',
    url: 'https://chatgpt.com/#chatgpt-bridge-launch=bridge-real-e2e-a1b2c3d4e5f6&chatgpt-bridge-server=http%3A%2F%2F127.0.0.1%3A18181',
    launchToken: '',
  });
  try {
    const client = hub.clients.find((item) => item.id === 'tab-launched');
    assert.equal(client.launchToken, 'bridge-real-e2e-a1b2c3d4e5f6');
    assert.equal(client.requestedUrl, 'https://chatgpt.com/');
  } finally {
    await clientConnection.close();
  }
});

test('hub stores always-on tab observations and rejects stale revisions within one observer epoch', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-observer',
    url: 'https://chatgpt.com/c/session-a',
  });
  const canonical = [];
  hub.setCanonicalMessageHandler(({ data }) => canonical.push(data.payload.observation.revision));
  const activities = [];
  hub.on('client.activity', (event) => activities.push(event));

  try {
    clientConnection.send({
      type: 'tab.observation',
      observation: {
        observerId: 'observer-a', revision: 2, observedAt: 20,
        url: 'https://chatgpt.com/c/session-a', conversationId: 'session-a', activeRequest: null,
        document: { readyState: 'complete', chatMainReady: true, pageReady: true },
        composer: { ready: true }, visibility: 'visible', focused: true,
      },
    });
    await waitFor(() => activities.length === 1);
    clientConnection.send({
      type: 'tab.observation',
      observation: {
        observerId: 'observer-a', revision: 1, observedAt: 10,
        url: 'https://chatgpt.com/c/stale', conversationId: 'stale', activeRequest: { requestId: 'stale-request' },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    let client = hub.clients.find((item) => item.id === 'tab-observer');
    assert.equal(client.tabObservation.revision, 2);
    assert.equal(client.session.id, 'session-a');
    assert.equal(client.activeRequest, null);
    assert.equal(activities.length, 1);

    clientConnection.send({
      type: 'tab.observation',
      observation: {
        observerId: 'observer-b', revision: 1, observedAt: 30,
        url: 'https://chatgpt.com/c/session-b', conversationId: 'session-b', activeRequest: null,
      },
    });
    await waitFor(() => activities.length === 2);
    client = hub.clients.find((item) => item.id === 'tab-observer');
    assert.equal(client.tabObservation.observerId, 'observer-b');
    assert.equal(client.tabObservation.revision, 1);
    assert.equal(client.session.id, 'session-b');
    assert.deepEqual(canonical, [2, 1]);
  } finally {
    await clientConnection.close();
  }
});

test('hub caps retained observation diagnostics and still emits the full live event', async () => {
  const hub = new BrowserExtensionHub();
  const connection = await connectExtensionClient(hub, { clientId: 'tab-large-observations' });
  const text = 'x'.repeat(1024 * 1024);
  let lastEvent;
  hub.on('debug.event', event => { if (event.type === 'tab.observation') lastEvent = event; });
  try {
    for (let revision = 1; revision <= 5; revision++) {
      connection.send({ type: 'tab.observation', observation: { observerId: 'observer', revision, text } });
      await waitFor(() => lastEvent?.payload.observation.revision === revision);
    }
    assert.equal(lastEvent.payload.observation.text, text);
    const observations = hub.debugEvents.filter(event => event.type === 'tab.observation');
    assert.deepEqual(observations.map(event => event.payload.observation.revision), [3, 4, 5]);
  } finally {
    await connection.close();
  }
});

test('hub rejects every command, including reload, from a non-protocol-5 client', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-outdated',
    extensionVersion: '0.9.0',
    clientVersion: '3.0.14',
    extensionProtocolVersion: 3,
  });
  try {
    const client = hub.clients.find((item) => item.id === 'tab-outdated');
    assert.equal(client.compatible, false);
    assert.throws(() => hub.sendToClient('tab-outdated', { type: 'request.snapshot' }), /incompatible/);

    assert.throws(() => hub.sendToClient('tab-outdated', { type: 'extension.reload', commandId: 'reload-outdated' }), /incompatible/);
    assert.throws(() => hub.sendReloadControlToClient('tab-outdated', { type: 'extension.reload', commandId: 'reload-outdated' }), /incompatible/);
  } finally {
    await clientConnection.close();
  }
});

test('hub permits only extension.reload to bypass version compatibility for protocol 5', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-outdated-v5',
    extensionVersion: '2.0.1',
    clientVersion: '4.0.1',
    extensionProtocolVersion: 5,
  });
  try {
    const client = hub.clients.find((item) => item.id === 'tab-outdated-v5');
    assert.equal(client.compatible, false);
    assert.throws(() => hub.sendToClient('tab-outdated-v5', { type: 'request.snapshot' }), /incompatible/);
    assert.throws(() => hub.sendToClient('tab-outdated-v5', { type: 'extension.reload', commandId: 'ordinary-reload' }), /incompatible/);
    assert.throws(() => hub.sendReloadControlToClient('tab-outdated-v5', { type: 'request.snapshot' }), /Unsupported compatibility-bypass command/);

    const received = new Promise((resolve) => {
      const onMessage = (data) => {
        const envelope = JSON.parse(String(data));
        if (envelope.body?.type !== 'extension.reload') return;
        clientConnection.ws.off('message', onMessage);
        resolve(envelope);
      };
      clientConnection.ws.on('message', onMessage);
    });
    hub.sendReloadControlToClient('tab-outdated-v5', { type: 'extension.reload', commandId: 'reload-v5' });
    const envelope = await received;
    assert.equal(envelope.protocolVersion, 5);
    assert.equal(envelope.messageType, 'command.execute');
    assert.equal(envelope.body.commandId, 'reload-v5');
  } finally {
    await clientConnection.close();
  }
});


test('hub sends ordinary correlated commands as standalone transport operations', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-standalone-command',
    url: 'https://chatgpt.com/c/session-command',
  });
  try {
    const received = new Promise((resolve) => {
      const onMessage = (data) => {
        const envelope = JSON.parse(String(data));
        if (envelope.body?.type !== 'models.list') return;
        clientConnection.ws.off('message', onMessage);
        resolve(envelope);
      };
      clientConnection.ws.on('message', onMessage);
    });
    hub.sendToClient('tab-standalone-command', { type: 'models.list', commandId: 'models-command' });
    const envelope = await received;
    assert.equal(envelope.messageType, 'command.execute');
    assert.equal(envelope.request, null);
    assert.equal(envelope.body.commandScope, 'standalone');
  } finally {
    await clientConnection.close();
  }
});

test('hub public projection exposes observations but no release lifecycle owner', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-no-release-owner',
    url: 'https://chatgpt.com/c/session-release',
  });
  try {
    const client = hub.clients.find((item) => item.id === 'tab-no-release-owner');
    assert.equal(Object.hasOwn(client, 'releasingRequestId'), false);
    assert.equal(Object.hasOwn(client, 'releaseStatus'), false);
    assert.equal(typeof hub.beginRequestRelease, 'undefined');
    assert.equal(typeof hub.waitForClientRelease, 'undefined');
  } finally {
    await clientConnection.close();
  }
});

test('hub ACKs critical input only after canonical handling succeeds and allows exact retry', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  let attempts = 0;
  hub.setCanonicalMessageHandler(async ({ eventName }) => {
    if (eventName !== 'client.activity') return;
    attempts += 1;
    if (attempts === 1) throw new Error('simulated canonical store failure');
  });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-transactional-ack',
    browserTabId: 77,
    url: 'https://chatgpt.com/c/session-a',
  });
  const envelope = createExtensionEnvelope(ExtensionMessageType.TAB_OBSERVATION, {
    type: 'tab.observation',
    observation: {
      observerId: 'observer-ack', revision: 1, observedAt: 10,
      url: 'https://chatgpt.com/c/session-b', conversationId: 'session-b', activeRequest: null,
    },
  }, {
    source: {
      clientId: 'tab-transactional-ack', tabId: 77,
      backgroundEpoch: 'test-background-epoch', contentEpoch: 'test-content-epoch', sequence: 2,
    },
    messageId: 'transactional-message-1',
  });
  const ackFor = () => new Promise((resolve) => {
    const onMessage = (data) => {
      const value = JSON.parse(String(data));
      if (value.messageType !== ExtensionMessageType.TRANSPORT_ACK || value.body?.ackMessageId !== envelope.messageId) return;
      clientConnection.ws.off('message', onMessage);
      resolve(value.body);
    };
    clientConnection.ws.on('message', onMessage);
  });
  try {
    let ackPromise = ackFor();
    clientConnection.ws.send(JSON.stringify(envelope));
    let ack = await ackPromise;
    assert.equal(ack.accepted, false);
    assert.equal(ack.reason, 'canonical_commit_failed');
    assert.equal(hub.clients.find((item) => item.id === 'tab-transactional-ack').session.id, 'session-a');

    ackPromise = ackFor();
    clientConnection.ws.send(JSON.stringify(envelope));
    ack = await ackPromise;
    assert.equal(ack.accepted, true);
    await waitFor(() => hub.clients.find((item) => item.id === 'tab-transactional-ack')?.session?.id === 'session-b');
    assert.equal(attempts, 2);
  } finally {
    await clientConnection.close();
  }
});


test('hub assigns a durable command identity to request-scoped prompt delivery', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const clientConnection = await connectExtensionClient(hub, {
    clientId: 'tab-prompt-command-id',
    url: 'https://chatgpt.com/',
  });
  try {
    const received = new Promise((resolve) => {
      const onMessage = (data) => {
        const envelope = JSON.parse(String(data));
        if (envelope.body?.type !== 'prompt.send') return;
        clientConnection.ws.off('message', onMessage);
        resolve(envelope);
      };
      clientConnection.ws.on('message', onMessage);
    });
    hub.sendToClientWithDelivery('tab-prompt-command-id', {
      type: 'prompt.send',
      requestId: 'request-prompt-command-id',
      message: 'Bootstrap prompt',
      options: {},
      attachments: [],
      executionPlan: createPromptExecutionPlan({
        request: {
          requestId: 'request-prompt-command-id',
          leaseId: 'lease-prompt-command-id',
          ownerServerInstanceId: 'server-current',
          responseEpoch: 0,
        },
        message: 'Bootstrap prompt',
        options: {},
        attachments: [],
      }),
      executionStepOnly: true,
    }, {
      request: {
        requestId: 'request-prompt-command-id',
        leaseId: 'lease-prompt-command-id',
        ownerServerInstanceId: 'server-current',
        responseEpoch: 0,
      },
    });
    const envelope = await received;
    assert.equal(envelope.messageType, 'command.execute');
    assert.ok(envelope.commandId);
    assert.equal(envelope.body.commandId, envelope.commandId);
    assert.equal(envelope.request.requestId, 'request-prompt-command-id');
    assert.ok(envelope.request.leaseId);
  } finally {
    await clientConnection.close();
  }
});

test('hub keeps cloned content identities separate by authoritative Protocol 5 tab source', async () => {
  const hub = new BrowserExtensionHub(null, { serverInstanceId: 'server-current' });
  const first = await connectExtensionClient(hub, {
    clientId: 'ext-cloned-session',
    sourceClientId: 'ext-cloned-session:tab:41',
    browserTabId: 41,
    url: 'https://chatgpt.com/',
  });
  const second = await connectExtensionClient(hub, {
    clientId: 'ext-cloned-session',
    sourceClientId: 'ext-cloned-session:tab:42',
    browserTabId: 42,
    url: 'https://chatgpt.com/',
  }, { server: first.server });
  try {
    const ids = hub.clients.map((client) => client.id).sort();
    assert.deepEqual(ids, ['ext-cloned-session:tab:41', 'ext-cloned-session:tab:42']);
    assert.deepEqual(hub.clients.map((client) => client.contentClientId), ['ext-cloned-session', 'ext-cloned-session']);
  } finally {
    await second.close();
    await first.close();
  }
});

test('late socket close cannot evict the replacement document or clear its tab selection', async (t) => {
  const hub = new BrowserExtensionHub();
  const hello = { clientId: 'extension:tab:81', browserTabId: 81 };
  const first = await connectExtensionClient(hub, hello);
  t.after(() => first.close());
  hub.selectClient(hello.clientId);
  const closed = [];
  hub.on('client.closed', client => closed.push(client.contentEpoch));
  const disconnected = new Promise(resolve => first.ws.once('close', resolve));
  const second = await connectExtensionClient(hub, hello, { server: first.server, contentEpoch: 'replacement' });
  t.after(() => second.close());
  await disconnected;
  second.send({ type: 'pong', title: 'Still connected' });
  await waitFor(() => hub.clients.some(client => client.title === 'Still connected'));
  assert.equal(hub.selectedClientId, hello.clientId);
  assert.equal(hub.activeClient.contentEpoch, 'replacement');
  assert.deepEqual(closed, ['test-content-epoch']);
});

test('diagnostics and unrelated command results cannot change lease ownership', async (t) => {
  const hub = new BrowserExtensionHub();
  const activeRequest = { requestId: 'busy', leaseId: 'lease', ownerServerInstanceId: 'owner', responseEpoch: 0 };
  const connection = await connectExtensionClient(hub, { activeRequest });
  t.after(() => connection.close());
  connection.send({ type: 'diagnostic', diagnosticType: 'lease.quarantined' });
  connection.send({ type: 'command.result', commandId: 'read', resultType: 'models.list', activeRequest: null });
  connection.send({ type: 'pong', title: 'After read' });
  await waitFor(() => hub.activeClient?.title === 'After read');
  assert.equal(hub.activeClient.quarantined, false);
  assert.equal(hub.activeClient.activeRequest?.requestId, 'busy');
});

test('handshake publishes quarantine before selection and never carries turn keys across attempts', async t => {
  const hub = new BrowserExtensionHub();
  const activeRequest = { requestId: 'r', leaseId: 'l', ownerServerInstanceId: 'server', responseEpoch: 1 };
  const connection = await connectExtensionClient(hub, {
    quarantined: true, quarantineReason: 'unproven', activeRequest: { ...activeRequest, assistantTurnKey: 'old' },
  });
  t.after(() => connection.close());
  assert.equal(hub.clients[0].quarantined, true);
  assert.equal(hub.clients[0].quarantineReason, 'unproven');
  connection.send({ type: 'tab.observation', observation: {
    observerId: 'observer', revision: 1, activeRequest: { ...activeRequest, responseEpoch: 2 },
  } });
  await waitFor(() => hub.clients[0].activeRequest.responseEpoch === 2);
  assert.equal(hub.clients[0].activeRequest.assistantTurnKey, '');
  assert.equal(hub.clients[0].quarantined, true);
});

test('page presence from older clients cannot replay an observation after navigation', async t => {
  const hub = new BrowserExtensionHub();
  const connection = await connectExtensionClient(hub, { clientId: 'page-presence' });
  t.after(() => connection.close());
  const received = [];
  hub.setCanonicalMessageHandler(({ data }) => received.push(data.payload));
  const observation = { observerId: 'o', revision: 3, url: 'https://chatgpt.com/c/first', activeRequest: null };
  connection.send({ type: 'tab.observation', observation });
  const url = 'https://chatgpt.com/c/next';
  connection.send({ type: 'diagnostic', diagnosticType: 'page.changed', url, tabObservation: observation });
  connection.send({ type: 'diagnostic', diagnosticType: 'page.status', url, pageReady: true,
    tabObservation: { ...observation, revision: 2 } });
  await waitFor(() => received.length === 3);
  assert.deepEqual(received.map(item => item.type), ['tab.observation', 'page.changed', 'page.status']);
  assert.deepEqual(received.map(item => (item.observation || item.tabObservation)?.revision), [3, undefined, undefined]);
  assert.equal(hub.clients[0].url, url);
  assert.equal(hub.clients[0].pageReady, true);
});
