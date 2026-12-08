import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeLoopEvidence } from '../scripts/e2e/diagnostics.js';
import { parseArgs } from '../scripts/e2e/cli.js';
import { mockBrowserBudgetEnvironment, resolveBridgeRuntime } from '../scripts/e2e/runtime.js';
import { inspectLoopBrowser, prepareIsolatedE2eTab } from '../scripts/e2e/startup-extension.js';
import { cleanupLoopEvidenceTab } from '../scripts/e2e/loop-tab-cleanup.js';
import { cleanRollover } from '../scripts/e2e/scenarios/loop-rollover.js';
import { EXTENSION_COMPATIBILITY } from '../src/extensionCompatibility.js';

test('mock E2E auto-start uses fresh isolated API and extension tokens', async () => {
  const inheritedApiToken = 'inherited-api-token';
  const inheritedBridgeToken = 'inherited-bridge-token';
  const first = await resolveBridgeRuntime({
    baseUrl: '',
    port: 0,
    autoStartServer: true,
    mockChatGpt: true,
    apiToken: inheritedApiToken,
    bridgeToken: inheritedBridgeToken,
  }, 'isolation-a', { publicBaseUrl: 'http://127.0.0.1:8080', dataDir: os.tmpdir() });
  const second = await resolveBridgeRuntime({
    baseUrl: '',
    port: 0,
    autoStartServer: true,
    mockChatGpt: true,
    apiToken: inheritedApiToken,
    bridgeToken: inheritedBridgeToken,
  }, 'isolation-b', { publicBaseUrl: 'http://127.0.0.1:8080', dataDir: os.tmpdir() });

  assert.notEqual(first.apiToken, inheritedApiToken);
  assert.notEqual(first.bridgeToken, inheritedBridgeToken);
  assert.notEqual(first.apiToken, second.apiToken);
  assert.notEqual(first.bridgeToken, second.bridgeToken);
  assert.match(first.apiToken, /^[A-Za-z0-9_-]{64}$/);
  assert.match(first.bridgeToken, /^[A-Za-z0-9_-]{64}$/);
  assert.equal(first.serverDataDir, path.join(os.tmpdir(), 'e2e', 'runtime', 'isolation-a'));
});

test('live or externally managed E2E keeps explicitly supplied credentials', async () => {
  const options = await resolveBridgeRuntime({
    baseUrl: 'http://127.0.0.1:9123',
    port: 9123,
    autoStartServer: false,
    mockChatGpt: false,
    apiToken: 'live-api',
    bridgeToken: 'live-bridge',
  }, 'live', { publicBaseUrl: 'http://127.0.0.1:9123', dataDir: os.tmpdir() });

  assert.equal(options.apiToken, 'live-api');
  assert.equal(options.bridgeToken, 'live-bridge');
});

test('only an auto-started mock Bridge receives synthetic budgets and explicit limits still apply', () => {
  const env = { BROWSER_READ_PER_SECOND: '1', BROWSER_WRITE_PER_MINUTE: '30' };
  assert.deepEqual(mockBrowserBudgetEnvironment({ mockChatGpt: true, autoStartServer: true }, env), {
    BROWSER_READ_PER_SECOND: '1',
    BROWSER_READ_PER_MINUTE: '600',
    BROWSER_WRITE_PER_SECOND: '12',
    BROWSER_WRITE_PER_MINUTE: '30',
  });
  assert.deepEqual(mockBrowserBudgetEnvironment({ mockChatGpt: true, autoStartServer: false }, env), {});
  assert.deepEqual(mockBrowserBudgetEnvironment({ mockChatGpt: false, autoStartServer: true }, env), {});
});

const exactTabClient = {
  id: 'tab', ready: true, pageReady: true, composerReady: true, chatMainReady: true,
  extensionVersion: EXTENSION_COMPATIBILITY.minExtensionVersion,
  clientVersion: EXTENSION_COMPATIBILITY.minContentVersion,
  extensionProtocolVersion: EXTENSION_COMPATIBILITY.protocolVersion,
  browserTabId: 20, launchToken: 'bridge-real-e2e-sample', url: 'https://chatgpt.com/',
  session: { id: 'new' }, capabilities: { browserTabs: true, sessionDeletion: true },
};

test('Loop preflight uses only public status and requires a compatible Bridge and idle extension', async () => {
  const status = { extensionCompatibility: { ...EXTENSION_COMPATIBILITY }, clients: [
    { ...exactTabClient, id: 'leased', activeRequest: { requestId: 'running' } },
    { ...exactTabClient, id: 'outdated', clientVersion: '4.9.4' },
    { ...exactTabClient, id: 'no-tab-id', browserTabId: null },
    { ...exactTabClient, id: 'no-deletion', capabilities: { browserTabs: true } },
    exactTabClient,
  ] };
  const api = async (options, route, request) => {
    assert.equal(options.apiToken, '');
    assert.equal(route, '/setup/status');
    assert.equal(request.method, undefined);
    return status;
  };
  assert.deepEqual(await inspectLoopBrowser({ apiToken: 'unused' }, api),
    { result: 'ready', connected: 5, eligible: 1, openerId: 'tab' });
  status.clients.pop();
  assert.equal((await inspectLoopBrowser({}, api)).result, 'no_compatible_idle_browser');
  status.extensionCompatibility.minExtensionVersion = '2.9.4';
  assert.equal((await inspectLoopBrowser({}, api)).result, 'bridge_incompatible');
});

test('Loop preflight opens from the pinned test window and refuses other or ambiguous tabs', async () => {
  const testWindow = { ...exactTabClient, id: 'test-window', browserTabId: 21 };
  const clients = [exactTabClient, testWindow];
  const api = async () => ({ extensionCompatibility: EXTENSION_COMPATIBILITY, clients });
  assert.equal((await inspectLoopBrowser({}, api)).result, 'ambiguous_browser_opener');
  assert.equal((await inspectLoopBrowser({ openerBrowserTabId: 21 }, api)).openerId, 'test-window');
  assert.equal((await inspectLoopBrowser({ openerBrowserTabId: 22 }, api)).openerId, '');
  testWindow.releasePending = true;
  assert.deepEqual(await inspectLoopBrowser({ openerBrowserTabId: 21 }, api),
    { result: 'no_compatible_idle_browser', connected: 2, eligible: 0, openerId: '' });
  clients.push({ ...exactTabClient, id: 'conflicting-client', browserTabId: 21 });
  assert.equal((await inspectLoopBrowser({ openerBrowserTabId: 21 }, api)).result, 'ambiguous_browser_opener');
});

test('a foreground evidence source requires a pinned authenticated Chrome opener', () => {
  const args = ['--evidence-only', '--scenario', 'loop-rollover', '--foreground-test-tab'];
  assert.throws(() => parseArgs(args), /requires an exact --opener-tab-id/);
  const options = parseArgs([...args, '--opener-tab-id', '25']);
  assert.equal(options.openerBrowserTabId, 25);
  assert.equal(options.foregroundTestTab, true);
});

test('sanitized Loop startup tests the exact receipt without selecting a global tab', async () => {
  const options = { evidenceOnly: true, extensionReloadPolicy: 'never', autoOpenBrowser: false };
  const calls = [];
  const admitted = [];
  const receipt = { openedBy: 'extension', sourceClientId: 'idle-opener', tabId: 20,
    launchToken: exactTabClient.launchToken, client: exactTabClient };
  const context = {
    openerId: 'idle-opener', runId: 'sample', step: () => {}, testLog: () => {}, waitUntil: check => check(),
    onOwnedTabAdmitted: tab => admitted.push(tab),
    async api(callOptions, route, { body } = {}) {
      calls.push(route);
      if (route === '/browser/clients') return { clients: [exactTabClient] };
      assert.equal(route, '/browser/tabs/open');
      assert.equal(body.sourceClientId, 'idle-opener');
      assert.equal(body.requireExactAdmission, true);
      assert.equal(body.active, callOptions.foregroundTestTab === true);
      assert.equal(body.select, false);
      return receipt;
    },
  };
  assert.equal((await prepareIsolatedE2eTab(options, context)).client, exactTabClient);
  assert.deepEqual(calls, ['/browser/tabs/open', '/browser/clients']);
  receipt.tabId++;
  await assert.rejects(prepareIsolatedE2eTab(options, context), /exact extension-owned tab receipt/);
  assert.equal(calls.at(-1), '/browser/tabs/open');
  assert.deepEqual(admitted, [{ browserTabId: exactTabClient.browserTabId, launchToken: exactTabClient.launchToken }]);
  receipt.tabId--;
  assert.equal((await prepareIsolatedE2eTab({ ...options, foregroundTestTab: true }, context)).client, exactTabClient);
  assert.equal(admitted.length, 2);
});

test('Loop evidence can close a proved source tab when startup is interrupted or the composer fails readiness', async () => {
  for (const interrupt of [true, false]) {
    const options = { evidenceOnly: true, extensionReloadPolicy: 'never', autoOpenBrowser: false };
    const controller = new AbortController();
    const failure = new Error(interrupt ? 'Interrupted during open' : 'Composer never became ready');
    let ownedTab;
    const source = { ...exactTabClient, composerReady: false };
    const other = { ...source, id: 'idle-opener', browserTabId: 21, launchToken: 'bridge-other-owned-tab' };
    let clients = [other];
    let opens = 0;
    async function api(_options, route, request) {
      if (route === '/browser/tabs/open') {
        opens++;
        assert.equal(request.ignoreRunAbort, true);
        clients.push(source);
        if (interrupt) controller.abort(failure);
        return { openedBy: 'extension', sourceClientId: other.id, tabId: source.browserTabId,
          launchToken: source.launchToken, client: source };
      }
      if (route === '/browser/clients') return { clients };
      assert.equal(route, '/browser/tabs/close');
      assert.equal(request.ignoreRunAbort, true);
      assert.equal(request.body.sourceClientId, source.id);
      assert.equal(request.body.expectedLaunchToken, source.launchToken);
      clients = clients.filter(client => client !== source);
      return { tabId: source.browserTabId, closing: true };
    }
    await assert.rejects(prepareIsolatedE2eTab(options, {
      api, openerId: other.id, runId: 'sample', step: () => {}, signal: controller.signal,
      onOwnedTabAdmitted: receipt => { ownedTab = receipt; },
      async waitUntil(check) {
        assert.equal(interrupt, false);
        assert.equal(await check(), null);
        throw failure;
      },
    }), error => error === failure);
    const waitUntil = async check => {
      const current = await check();
      assert.ok(current);
      return current;
    };
    assert.deepEqual(await cleanupLoopEvidenceTab({ options, api, waitUntil }, ownedTab), { deleted: false, tabClosed: true });
    assert.deepEqual(clients, [other]);
    assert.equal(opens, 1);
  }
});

test('Loop evidence cleanup can close a created replacement only while its exact tab is empty', async () => {
  const loopId = 'c'.repeat(32);
  const launchToken = `bridge-loop-${loopId}-1`;
  const loop = { id: loopId, rollovers: 1, chats: [{ sessionId: 'original' }], pendingRollover: { createdBrowserTabId: 7 } };
  for (const [url, canClose] of [['https://chatgpt.com/', true], ['https://chatgpt.com/c/unconfirmed', false]]) {
    const target = { url, id: 'target', browserTabId: 7, launchToken, ready: true };
    const other = { ...target, id: 'other', browserTabId: 8 };
    const source = { ...target, id: 'source', browserTabId: 5, launchToken: 'bridge-other-launch-token' };
    let clients = [other, source, target];
    let closes = 0;
    const context = {
      options: {},
      async waitUntil(check, { ignoreRunAbort }) {
        assert.equal(ignoreRunAbort, true);
        const found = await check();
        assert.ok(found);
        return found;
      },
      async api(_, endpoint, request) {
        assert.equal(request.ignoreRunAbort, true);
        if (endpoint === '/browser/clients') return { clients };
        assert.equal(endpoint, '/browser/tabs/close');
        assert.deepEqual(request.body, { sourceClientId: 'target', expectedLaunchToken: launchToken,
          expectedUrl: 'https://chatgpt.com/', timeoutMs: 10_000 });
        closes++;
        clients = clients.filter(client => client !== target);
        return { tabId: target.browserTabId, closing: true };
      },
    };
    assert.equal(await cleanRollover(context, { ...loop, pendingRollover: {} }, 1), undefined);
    if (canClose) {
      assert.deepEqual(await cleanRollover(context, loop, 1), { deleted: false, tabClosed: true });
      assert.deepEqual(clients, [other, source]);
    } else {
      await assert.rejects(cleanRollover(context, loop, 1), /unconfirmed conversation/);
      assert.deepEqual(clients, [other, source, target]);
    }
    assert.equal(closes, canClose ? 1 : 0);
  }
});

test('Loop evidence excludes raw diagnostic and conversation data', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-evidence-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const privateText = 'private-test-field';
  const report = {
    runId: '012345abcdef', status: 'failed', mockChatGpt: false,
    sourceTabAdmitted: true, sourceComposerReady: false,
    sessionId: privateText,
    browserPreflight: { result: 'bridge_incompatible', connected: 2, eligible: 0, openerId: privateText },
    bootstrap: { sessionId: privateText }, error: { message: privateText },
    bridgeEvents: [{ data: privateText }], cleanup: { failed: true, clientId: privateText },
    scenarios: [{ id: 'loop-rollover', status: 'failed', data: {
      markerAttempt: { status: 'blocked', phase: 'verifying_checkpoint', iterations: 1,
        rollovers: 0, verifiedCheckpoints: 0, errorCode: privateText, reason: privateText },
      marker: { completion: true, iterations: 2, checkpointSize: privateText, attachmentId: privateText },
    } }],
  };
  const file = await writeLoopEvidence(directory, report);
  assert.deepEqual(await fs.readdir(directory), ['loop-evidence.json']);
  const saved = await fs.readFile(file, 'utf8');
  assert.ok(!saved.includes(privateText));
  const evidence = JSON.parse(saved);
  assert.equal(evidence.transport, 'chrome');
  assert.deepEqual(evidence.browserPreflight, { result: 'bridge_incompatible', connected: 2, eligible: 0 });
  assert.equal(evidence.bootstrapCompleted, true);
  assert.equal(evidence.sourceTabAdmitted, true);
  assert.equal(evidence.sourceComposerReady, false);
  assert.equal(evidence.sourceConversationBound, true);
  assert.deepEqual(evidence.markerAttempt, { status: 'blocked', phase: 'verifying_checkpoint',
    errorCode: null, iterations: 1, rollovers: 0, verifiedCheckpoints: 0 });
  assert.equal(evidence.markerRollover.iterations, 2);
  assert.equal(evidence.markerRollover.checkpointSize, null);
  assert.equal(evidence.cleanup.failed, true);
});

test('Loop evidence preserves a known local rate limit and terminal failure state', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-evidence-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = await writeLoopEvidence(directory, {
    status: 'failed', scenarios: [{ id: 'loop-rollover', status: 'failed', data: {
      markerAttempt: { status: 'failed', phase: 'opening_tab', errorCode: 'BRIDGE_BROWSER_RATE_LIMIT',
        iterations: 1, rollovers: 0, verifiedCheckpoints: 1 },
    } }],
  });
  const evidence = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(evidence.markerAttempt.status, 'failed');
  assert.equal(evidence.markerAttempt.errorCode, 'BRIDGE_BROWSER_RATE_LIMIT');
});
