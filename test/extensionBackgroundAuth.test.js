import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

function makeEvent() {
  const listeners = [];
  return {
    addListener(fn) { listeners.push(fn); },
    emit(...args) { for (const fn of listeners) fn(...args); },
    get listeners() { return listeners.slice(); },
  };
}

async function loadBackground({ fetchImpl, tabHooks = {}, localInitial = {}, downloadHooks = {} }) {
  const modulePaths = [
    'tools/chrome-bridge-extension/shared/commandManifest.js',
    'tools/chrome-bridge-extension/shared/protocolV5Manifest.js',
    'tools/chrome-bridge-extension/shared/tabClientIdentity.js',
    'tools/chrome-bridge-extension/background/stateV6Core.js',
    'tools/chrome-bridge-extension/background/stateV6LeaseReducer.js',
    'tools/chrome-bridge-extension/background/stateV6CommandReducer.js',
    'tools/chrome-bridge-extension/background/stateV6EffectReducer.js',
    'tools/chrome-bridge-extension/background/stateV6TransportReducer.js',
    'tools/chrome-bridge-extension/background/stateV6DownloadReducer.js',
    'tools/chrome-bridge-extension/background/stateV6Reducer.js',
    'tools/chrome-bridge-extension/background/stateV6Compaction.js',
    'tools/chrome-bridge-extension/background/stateV6Store.js',
    'tools/chrome-bridge-extension/background/protocolV5.js',
    'tools/chrome-bridge-extension/background/outboxV5.js',
    'tools/chrome-bridge-extension/background/tabOperationQueue.js',
    'tools/chrome-bridge-extension/background/operationPriorityPolicy.js',
    'tools/chrome-bridge-extension/background/serverEnvelopeRouter.js',
    'tools/chrome-bridge-extension/background/downloadCaptureIdentity.js',
    'tools/chrome-bridge-extension/background/downloadCoordinator.js',
    'tools/chrome-bridge-extension/background/maintenanceOperations.js',
    'tools/chrome-bridge-extension/background/extensionReloadCoordinator.js',
    'tools/chrome-bridge-extension/background/httpTransport.js',
    'tools/chrome-bridge-extension/background/authPreflight.js',
    'tools/chrome-bridge-extension/background/conversationFetchBudget.js',
    'tools/chrome-bridge-extension/background/connectionWatchdog.js',
    'tools/chrome-bridge-extension/background/tabController.js',
    'tools/chrome-bridge-extension/background/standaloneCommandRecovery.js',
    'tools/chrome-bridge-extension/background/tabActivity.js',
    'tools/chrome-bridge-extension/background/portRouter.js',
    'tools/chrome-bridge-extension/background/tabConnections.js',
    'tools/chrome-bridge-extension/background.js',
  ];
  const sources = await Promise.all(modulePaths.map((file) => fs.readFile(path.resolve(file), 'utf8')));
  const source = sources.join('\n')
    .replace(/^import\s+['"][^'"]+['"];?\s*$/gm, '')
    .replace(/^import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];\s*/gm, '')
    .replace(/\bexport\s+(?=(?:async\s+)?(?:const|class|function)\b)/g, '')
    .replace(/^export\s*\{[^}]*\};?\s*$/gm, '');
  const timeouts = [];
  class FakeWebSocket {
    static OPEN = 1;
    static urls = [];
    static instances = [];
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      this.sent = [];
      FakeWebSocket.urls.push(url);
      FakeWebSocket.instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    send(value) { this.sent.push(value); }
    close() { this.closed = true; }
    emit(type, event = {}) {
      for (const fn of this.listeners.get(type) || []) fn(event);
    }
  }

  const storage = new Map();
  const localStorage = new Map(Object.entries(localInitial));
  const tabCalls = [];
  const context = {
    URL,
    Date,
    AbortController,
    structuredClone,
    URLSearchParams,
    WebSocket: FakeWebSocket,
    fetch: fetchImpl,
    console,
    setTimeout(fn, delay) { const timer = { fn, delay }; timeouts.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cleared = true; },
    chrome: {
      runtime: { lastError: null, onMessage: makeEvent(), onConnect: makeEvent(), onInstalled: makeEvent(), reload() { tabCalls.push({ type: 'runtime.reload' }); } },
      downloads: {
        onCreated: makeEvent(),
        onChanged: makeEvent(),
        download(options, callback) {
          tabCalls.push({ type: 'downloads.download', options });
          downloadHooks.onDownload?.(options);
          callback(downloadHooks.downloadId ?? 73);
        },
        search(query, callback) {
          tabCalls.push({ type: 'downloads.search', query });
          callback(downloadHooks.searchItems || []);
        },
      },
      storage: {
        session: {
          async set(values) {
            tabCalls.push({ type: 'storage.set', values });
            for (const [key, value] of Object.entries(values || {})) storage.set(key, value);
            await tabHooks.onStorageSet?.(values);
          },
          async get(key) { return { [key]: storage.get(key) }; },
          async remove(key) { storage.delete(key); },
        },
        local: {
          async set(values) {
            tabCalls.push({ type: 'storage.local.set', values });
            for (const [key, value] of Object.entries(values || {})) localStorage.set(key, value);
          },
          async get(key) { return { [key]: localStorage.get(key) }; },
          async remove(key) { localStorage.delete(key); },
        },
      },
      windows: {
        async update(windowId, options) { tabCalls.push({ type: 'windows.update', windowId, options }); },
      },
      tabs: {
        onRemoved: makeEvent(),
        async query(query) {
          tabCalls.push({ type: 'tabs.query', query });
          return tabHooks.tabs || [];
        },
        async get(tabId) {
          tabCalls.push({ type: 'tabs.get', tabId });
          return (tabHooks.tabs || []).find((tab) => tab.id === tabId) || { id: tabId, url: 'https://chatgpt.com/' };
        },
        create(options, callback) {
          tabCalls.push({ type: 'tabs.create', options });
          const tab = { id: 42, ...options };
          callback?.(tab);
          return Promise.resolve(tab);
        },
        update(tabId, options, callback) {
          tabCalls.push({ type: 'tabs.update', tabId, options });
          const tab = { id: tabId, ...options };
          callback?.(tab);
          return Promise.resolve(tab);
        },
        async reload(tabId) { tabCalls.push({ type: 'tabs.reload', tabId }); },
        remove(tabId, callback) {
          tabCalls.push({ type: 'tabs.remove', tabId });
          callback?.();
          return Promise.resolve();
        },
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'background.js' });
  return { context, FakeWebSocket, timeouts, tabCalls, storage, localStorage };
}


async function flushBackgroundQueue(cycles = 8) {
  for (let index = 0; index < cycles; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makePort(tabId = 7) {
  return {
    sender: { tab: { id: tabId } },
    name: 'chatgpt-bridge-tab',
    messages: [],
    onMessage: makeEvent(),
    onDisconnect: makeEvent(),
    postMessage(message) { this.messages.push(message); },
  };
}

test('conversation and auth reads share pacing and Retry-After across extension tabs', async (t) => {
  const source = await fs.readFile('tools/chrome-bridge-extension/content/conversationReconciliation.js', 'utf8');
  const start = Date.UTC(2026, 11, 8);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const { context } = await loadBackground({ fetchImpl: async () => assert.fail('background must not fetch the conversation') });
  const calls = [];
  const url = 'https://chatgpt.com/c/conversation';
  const tabs = [7, 8].map(tabId => {
    const chrome = { runtime: { async sendMessage(message) {
      let reservation;
      context.chrome.runtime.onMessage.emit(message, { tab: { id: tabId }, frameId: 0, url }, value => { reservation = value; });
      return reservation;
    } } };
    const sandbox = vm.createContext({ URL, Date, AbortController, setTimeout, clearTimeout, chrome });
    vm.runInContext(source, sandbox);
    return sandbox.ChatGptConversationReconciliation;
  });
  const fetch = async (target, options) => {
    const pathname = new URL(target).pathname;
    calls.push({ at: Date.now() - start, pathname });
    if (pathname === '/api/auth/session') return Response.json({ accessToken: 'test-token' });
    return new Response('', { status: options.headers?.Authorization ? 500 : 404 });
  };
  const pending = Array.from({ length: 3 }, (_, index) => tabs[index % 2].readHistory('conversation', { url, fetch }));
  await flushBackgroundQueue();
  assert.deepEqual(calls.map(call => call.at), [0, 0, 0, 0, 0]);
  assert.equal(calls.filter(call => call.pathname === '/api/auth/session').length, 2);

  const cancelled = new AbortController();
  const waiting = tabs[1].readHistory('conversation', { url, fetch, signal: cancelled.signal });
  await flushBackgroundQueue();
  cancelled.abort();
  assert.equal((await waiting).reason, 'cancelled');
  t.mock.timers.tick(1_099);
  await flushBackgroundQueue();
  assert.equal(calls.length, 5);
  t.mock.timers.tick(1);
  await Promise.all(pending);
  assert.deepEqual(calls.map(call => call.at), [0, 0, 0, 0, 0, 1_100, 1_100, 1_100, 1_100]);

  const limited = await tabs[0].readHistory('conversation', { url, fetch: async () => new Response('', {
    status: 429, headers: { 'Retry-After': '12' },
  }) });
  assert.equal(limited.rateLimit.retryAt, start + 13_100);
  const otherTab = () => tabs[1].readHistory('other', { url, fetch: async () => {
    calls.push({ at: Date.now() - start });
    return new Response('', { status: 500 });
  } });
  const paused = await otherTab();
  assert.equal(paused.stage, 'rate_limit_backoff');
  assert.equal(paused.rateLimit.retryAt, limited.rateLimit.retryAt);
  t.mock.timers.tick(11_999);
  assert.equal((await otherTab()).reason, 'http_429');
  assert.equal(calls.length, 9);
  t.mock.timers.tick(1);
  assert.equal((await otherTab()).reason, 'http_500');
  assert.equal(calls.at(-1).at, 13_100);
});

test('extension background stops reconnecting and reports a clear auth error when BRIDGE_TOKEN is rejected', async () => {
  const fetchCalls = [];
  const { context, FakeWebSocket, timeouts } = await loadBackground({
    async fetchImpl(url) {
      fetchCalls.push(String(url));
      return {
        ok: false,
        status: 403,
        async text() { return JSON.stringify({ detail: 'Invalid BRIDGE_TOKEN' }); },
      };
    },
  });

  const port = makePort();
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({ type: 'bridge.connect', serverUrl: 'http://127.0.0.1:8080', token: 'wrong-token', clientId: 'client-1', page: { contentEpoch: 'content-test-1' } });
  await flushBackgroundQueue();

  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0], /\/extension\/auth\/check\?token=wrong-token/);
  assert.equal(FakeWebSocket.urls.length, 0);
  assert.equal(timeouts.filter((timer) => !timer.cleared && timer.delay === 1500).length, 0);
  assert.equal(port.messages.at(-1).type, 'extension.auth_error');
  assert.equal(port.messages.at(-1).httpStatus, 403);
  assert.match(port.messages.at(-1).detail, /BRIDGE_TOKEN was rejected/i);
});

test('extension background validates token before opening the bridge WebSocket', async () => {
  const { context, FakeWebSocket } = await loadBackground({
    async fetchImpl() {
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    },
  });

  const port = makePort();
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({ type: 'bridge.connect', serverUrl: 'http://127.0.0.1:8080', token: 'good-token', clientId: 'client-1', page: { contentEpoch: 'content-test-2' } });
  await flushBackgroundQueue();

  assert.equal(FakeWebSocket.urls.length, 1);
  assert.match(FakeWebSocket.urls[0], /^ws:\/\/127\.0\.0\.1:8080\/extension\/ws\?/);
  assert.match(FakeWebSocket.urls[0], /token=good-token/);
});

test('extension background authenticates a private file fetch from the matching connected tab', async () => {
  const fetchCalls = [];
  const { context } = await loadBackground({
    async fetchImpl(url, options = {}) {
      fetchCalls.push({ url: String(url), options });
      if (String(url).includes('/extension/auth/check')) {
        return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
      }
      return {
        ok: true,
        status: 200,
        headers: { get(name) { return String(name).toLowerCase() === 'content-type' ? 'application/zip' : ''; } },
        async arrayBuffer() { return new Uint8Array([1, 2, 3]).buffer; },
      };
    },
  });

  const port = makePort(17);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.connect', serverUrl: 'http://127.0.0.1:18181', token: 'connected-token', clientId: 'client-http',
    page: { contentEpoch: 'content-http' },
  });
  await flushBackgroundQueue();

  const response = await new Promise((resolve) => {
    context.chrome.runtime.onMessage.emit({
      type: 'bridge.http',
      requestId: 'http-private-file',
      request: {
        method: 'GET',
        url: 'http://127.0.0.1:18181/extension/files/context/download',
        responseType: 'blob',
        headers: {},
      },
    }, { tab: { id: 17 } }, resolve);
  });

  assert.equal(response.result.status, 200);
  assert.deepEqual(Array.from(response.result.data), [1, 2, 3]);
  assert.equal(fetchCalls[1].options.headers['x-bridge-token'], 'connected-token');
});


test('extension persists the E2E launch token before navigating the new ChatGPT tab', async () => {
  const { context, tabCalls } = await loadBackground({
    tabHooks: { tabs: [{ id: 7, windowId: 29 }] },
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });

  const port = makePort();
  port.sender.tab.windowId = 1863787764;
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.tab.open',
    requestId: 'open-1',
    url: 'https://chatgpt.com/',
    launchToken: 'token-before-navigation',
    active: true,
  });
  await flushBackgroundQueue();

  assert.deepEqual(tabCalls.shift(), { type: 'tabs.get', tabId: 7 });
  assert.deepEqual(tabCalls.map((call) => call.type), ['tabs.create', 'storage.set', 'windows.update', 'tabs.update']);
  assert.equal(tabCalls[0].options.url, 'about:blank');
  assert.equal(tabCalls[0].options.active, true);
  assert.equal(tabCalls[0].options.windowId, 29);
  assert.equal(tabCalls[1].values['chatgptBridgeLaunchedTab:42'].launchToken, 'token-before-navigation');
  assert.equal(tabCalls[2].windowId, 29);
  assert.equal(tabCalls[2].options.focused, true);
  assert.equal(tabCalls[3].options.url, 'https://chatgpt.com/');
  assert.equal(tabCalls[3].options.active, true);
  assert.deepEqual(JSON.parse(JSON.stringify(port.messages.at(-1))), {
    type: 'extension.response',
    requestId: 'open-1',
    result: {
      tabId: 42,
      launchToken: 'token-before-navigation',
      requestedUrl: 'https://chatgpt.com/',
      bridgeServerUrl: '',
      active: true,
      openerTabId: 7,
    },
  });
});

test('extension background adopts an OS-opened bridge launch token from the content handshake', async () => {
  const { context, tabCalls } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });

  const port = makePort(91);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.connect',
    serverUrl: 'http://127.0.0.1:8080',
    token: 'good-token',
    clientId: 'os-opened-client',
    page: {
      contentEpoch: 'content-os-opened',
      launchToken: 'bridge-auto-a1b2c3d4e5f6',
      requestedUrl: 'https://chatgpt.com/',
      url: 'https://chatgpt.com/',
    },
  });
  await flushBackgroundQueue();
  await flushBackgroundQueue();

  const stored = tabCalls.find((call) => call.type === 'storage.set');
  assert.ok(stored);
  assert.equal(stored.values['chatgptBridgeLaunchedTab:91'].launchToken, 'bridge-auto-a1b2c3d4e5f6');
  assert.equal(stored.values['chatgptBridgeLaunchedTab:91'].requestedUrl, 'https://chatgpt.com/');
  assert.equal(stored.values['chatgptBridgeLaunchedTab:91'].serverUrl, '');
});


test('OS-opened E2E tab overrides the stored bridge URL only for that tab', async () => {
  const { context, FakeWebSocket, tabCalls } = await loadBackground({
    async fetchImpl(url) {
      assert.match(String(url), /^http:\/\/127\.0\.0\.1:18181\/extension\/auth\/check/);
      return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
    },
  });

  const port = makePort(92);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.connect',
    serverUrl: 'http://127.0.0.1:8080',
    token: 'good-token',
    clientId: 'isolated-e2e-client',
    page: {
      contentEpoch: 'content-isolated-e2e',
      launchToken: 'bridge-real-e2e-a1b2c3d4e5f6',
      launchServerUrl: 'http://127.0.0.1:18181',
      requestedUrl: 'https://chatgpt.com/',
      url: 'https://chatgpt.com/',
    },
  });
  await flushBackgroundQueue();
  await flushBackgroundQueue();

  assert.equal(FakeWebSocket.urls.length, 1);
  assert.match(FakeWebSocket.urls[0], /^ws:\/\/127\.0\.0\.1:18181\/extension\/ws\?/);
  const stored = tabCalls.find((call) => call.type === 'storage.set');
  assert.equal(stored.values['chatgptBridgeLaunchedTab:92'].serverUrl, 'http://127.0.0.1:18181');
});


test('reload compatibility launch metadata is consumed without becoming a persistent tab setting', async () => {
  const { context, storage, tabCalls } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });
  const port = makePort(92);
  const adopted = await context.adoptPageLaunchMetadata(port, {
    launchToken: 'bridge-reload-mtemporary1',
    launchServerUrl: 'http://127.0.0.1:18181',
    requestedUrl: 'https://chatgpt.com/c/e2e-session',
  });

  assert.equal(adopted.serverUrl, 'http://127.0.0.1:18181');
  assert.equal(adopted.launchToken, '');
  assert.equal(storage.has('chatgptBridgeLaunchedTab:92'), false);
  assert.equal(tabCalls.some((call) => call.type === 'storage.set'), false);
});



test('extension reload persists owned-tab identity before restarting the background', async () => {
  const { context, localStorage } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
    tabHooks: { tabs: [{ id: 92, url: 'https://chatgpt.com/c/e2e-session' }] },
  });
  await flushBackgroundQueue();
  await context.rememberLaunchedTab(92, {
    launchToken: 'bridge-real-e2e-preserved123',
    requestedUrl: 'https://chatgpt.com/',
    createdAt: Date.now(),
    serverUrl: 'http://127.0.0.1:18181',
  });

  const port = makePort(92);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.extension.reload',
    requestId: 'extension-reload-preserve',
    reloadTabs: true,
    expectedVersion: '2.0.0',
    sourceTabId: 92,
    sourceLaunchToken: 'bridge-real-e2e-preserved123',
    temporaryServerUrl: 'http://127.0.0.1:18181',
    commandId: 'extension-reload-command-preserve',
  });
  await flushBackgroundQueue();
  const result = port.messages.find((message) => message.requestId === 'extension-reload-preserve')?.result;
  const pending = localStorage.get('bridgePendingExtensionReload');
  assert.equal(result.preservedLaunchCount, 1);
  assert.equal(pending.sourceTabId, 92);
  assert.equal(pending.commandId, 'extension-reload-command-preserve');
  assert.equal(pending.temporaryServerUrl, 'http://127.0.0.1:18181');
  assert.equal(pending.launchRecords['92'].launchToken, 'bridge-real-e2e-preserved123');
});

test('onInstalled recovery reloads existing ChatGPT tabs and preserves cleanup ownership', async () => {
  const { context, tabCalls, localStorage, storage } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
    tabHooks: { tabs: [{ id: 92, url: 'https://chatgpt.com/c/e2e-session' }] },
  });
  await flushBackgroundQueue();
  localStorage.set('bridgePendingExtensionReload', {
    tabIds: [92],
    expectedVersion: '1.0.14',
    sourceTabId: 92,
    temporaryServerUrl: 'http://127.0.0.1:18181',
    launchRecords: {
      92: {
        launchToken: 'bridge-real-e2e-preserved123',
        requestedUrl: 'https://chatgpt.com/',
        createdAt: Date.now(),
        serverUrl: 'http://127.0.0.1:18181',
      },
    },
    requestedAt: Date.now(),
  });

  context.chrome.runtime.onInstalled.emit({ reason: 'update' });
  await flushBackgroundQueue();
  await flushBackgroundQueue();

  const sourceUpdate = tabCalls.find((call) => call.type === 'tabs.update' && call.tabId === 92);
  assert.ok(sourceUpdate, 'updated background should reload the existing ChatGPT page automatically');
  const hash = new URLSearchParams(new URL(sourceUpdate.options.url).hash.replace(/^#/, ''));
  assert.equal(hash.get('chatgpt-bridge-launch'), 'bridge-real-e2e-preserved123');
  assert.equal(hash.get('chatgpt-bridge-server'), 'http://127.0.0.1:18181');
  assert.equal(storage.get('chatgptBridgeLaunchedTab:92').launchToken, 'bridge-real-e2e-preserved123');
  assert.equal(localStorage.has('bridgePendingExtensionReload'), false);

  const port = makePort(92);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.connect', serverUrl: 'http://127.0.0.1:8080', token: 'good-token', clientId: 'reloaded',
    page: {
      contentEpoch: 'content-reloaded',
      launchToken: 'bridge-real-e2e-preserved123',
      launchServerUrl: 'http://127.0.0.1:18181',
      requestedUrl: 'https://chatgpt.com/',
      url: 'https://chatgpt.com/',
    },
  });
  await flushBackgroundQueue();
  port.onMessage.emit({ type: 'bridge.tab.close', requestId: 'close-after-reload', expectedLaunchToken: 'bridge-real-e2e-preserved123' });
  await flushBackgroundQueue();
  const response = port.messages.find((message) => message.requestId === 'close-after-reload');
  assert.equal(response.error, undefined);
  assert.equal(response.result.launchToken, 'bridge-real-e2e-preserved123');
});

test('updated background restores the custom source-tab port from structured v4 reload state', async () => {
  const pending = {
    tabIds: [91, 92],
    expectedVersion: '2.0.0',
    sourceTabId: 92,
    temporaryServerUrl: 'http://127.0.0.1:18181',
    requestedAt: Date.now(),
  };
  const { context, tabCalls, localStorage } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
    localInitial: { bridgePendingExtensionReload: pending },
    tabHooks: {
      tabs: [
        { id: 91, url: 'https://chatgpt.com/c/ordinary' },
        { id: 92, url: 'https://chatgpt.com/c/e2e-session' },
      ],
    },
  });
  await flushBackgroundQueue();
  await flushBackgroundQueue();

  const sourceUpdate = tabCalls.find((call) => call.type === 'tabs.update' && call.tabId === 92);
  assert.ok(sourceUpdate);
  const updatedUrl = new URL(sourceUpdate.options.url);
  const hash = new URLSearchParams(updatedUrl.hash.replace(/^#/, ''));
  assert.equal(hash.get('chatgpt-bridge-server'), 'http://127.0.0.1:18181');
  assert.match(hash.get('chatgpt-bridge-launch'), /^bridge-reload-/);
  assert.ok(tabCalls.some((call) => call.type === 'tabs.reload' && call.tabId === 91));
  assert.equal(tabCalls.some((call) => call.type === 'tabs.reload' && call.tabId === 92), false);
  assert.equal(localStorage.has('bridgePendingExtensionReload'), false);
});

test('extension reload preserves the original one-time launch identity while using a temporary server URL', async () => {
  const { context, FakeWebSocket } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });
  const port = makePort(93);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.connect', serverUrl: 'http://127.0.0.1:18181', token: 'good-token', clientId: 'original',
    page: { contentEpoch: 'content-original', launchToken: 'bridge-auto-original123', requestedUrl: 'https://chatgpt.com/', url: 'https://chatgpt.com/' },
  });
  await flushBackgroundQueue();
  const first = FakeWebSocket.urls.at(-1);
  assert.match(first, /^ws:\/\/127\.0\.0\.1:18181/);

  const reloaded = makePort(93);
  context.chrome.runtime.onConnect.emit(reloaded);
  reloaded.onMessage.emit({
    type: 'bridge.connect', serverUrl: 'http://127.0.0.1:8080', token: 'good-token', clientId: 'reloaded',
    page: { contentEpoch: 'content-transition', launchToken: 'bridge-reload-transition123', launchServerUrl: 'http://127.0.0.1:18181', requestedUrl: 'https://chatgpt.com/', url: 'https://chatgpt.com/' },
  });
  await flushBackgroundQueue();
  const ws = FakeWebSocket.urls.at(-1);
  assert.match(ws, /^ws:\/\/127\.0\.0\.1:18181/);
  const socket = FakeWebSocket.instances.at(-1);
  socket.readyState = FakeWebSocket.OPEN;
  socket.emit('open');
  await flushBackgroundQueue();
  const connected = reloaded.messages.findLast((message) => message.type === 'extension.connected');
  assert.equal(connected.launchToken, 'bridge-auto-original123');
  assert.equal(connected.serverUrl, 'http://127.0.0.1:18181');
  assert.ok(FakeWebSocket.instances.length >= 2);
});

test('a reconnected replacement tab may close the exact stale owned tab by id and launch token', async () => {
  const { context, timeouts, tabCalls } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });
  await flushBackgroundQueue();
  await context.rememberLaunchedTab(42, {
    launchToken: 'bridge-real-e2e-staleowned123',
    requestedUrl: 'https://chatgpt.com/',
    createdAt: Date.now(),
    serverUrl: 'http://127.0.0.1:18181',
  });
  const replacement = makePort(77);
  context.chrome.runtime.onConnect.emit(replacement);
  replacement.onMessage.emit({
    type: 'bridge.tab.close-owned', requestId: 'close-stale', tabId: 42,
    expectedLaunchToken: 'bridge-real-e2e-staleowned123',
  });
  await flushBackgroundQueue();

  const response = replacement.messages.find((message) => message.requestId === 'close-stale');
  assert.equal(response.error, undefined);
  assert.equal(response.result.tabId, 42);
  assert.equal(response.result.launchToken, 'bridge-real-e2e-staleowned123');
  const closeTimer = timeouts.find((timer) => timer.delay === 150);
  assert.ok(closeTimer);
  closeTimer.fn();
  await flushBackgroundQueue();
  assert.ok(tabCalls.some((call) => call.type === 'tabs.remove' && call.tabId === 42));
});

test('closing another tab fails closed when the launch token does not match', async () => {
  const { context } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });
  await flushBackgroundQueue();
  await context.rememberLaunchedTab(42, {
    launchToken: 'bridge-real-e2e-ownedcorrect123',
    requestedUrl: 'https://chatgpt.com/',
    createdAt: Date.now(),
    serverUrl: 'http://127.0.0.1:18181',
  });
  const replacement = makePort(77);
  context.chrome.runtime.onConnect.emit(replacement);
  replacement.onMessage.emit({
    type: 'bridge.tab.close-owned', requestId: 'close-stale-wrong', tabId: 42,
    expectedLaunchToken: 'bridge-real-e2e-ownedwrong123',
  });
  await flushBackgroundQueue();
  const response = replacement.messages.find((message) => message.requestId === 'close-stale-wrong');
  assert.match(response.error, /launch token does not match/);
});

test('extension background starts a captured artifact download without navigating the ChatGPT tab', async () => {
  const url = 'https://chatgpt.com/backend-api/estuary/content?id=file-test&fn=project.zip&cd=attachment';
  const { context, tabCalls } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
    downloadHooks: {
      downloadId: 91,
      searchItems: [{ id: 91, url, finalUrl: url, filename: '/Downloads/project.zip', state: 'in_progress' }],
    },
  });
  const port = makePort(17);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({
    type: 'bridge.download.capture.begin',
    requestId: 'capture-begin',
    timeoutMs: 45_000,
    expectedName: 'project.zip',
  });
  await flushBackgroundQueue();
  const capture = port.messages.find((message) => message.requestId === 'capture-begin')?.result;
  assert.ok(capture?.captureId);

  port.onMessage.emit({
    type: 'bridge.download.capture.start',
    requestId: 'capture-start',
    captureId: capture.captureId,
    url,
  });
  await flushBackgroundQueue();
  await flushBackgroundQueue();

  const started = port.messages.find((message) => message.requestId === 'capture-start');
  assert.deepEqual(JSON.parse(JSON.stringify(started)), {
    type: 'extension.response',
    requestId: 'capture-start',
    result: {
      captureId: capture.captureId,
      downloadId: 91,
      bound: true,
      artifactIdentity: {
        requirementId: '',
        candidateId: '',
        sourceTurnKey: '',
        name: 'project.zip',
        kind: '',
      },
    },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(tabCalls.find((call) => call.type === 'downloads.download')?.options)), { url, saveAs: false });
  assert.equal(tabCalls.some((call) => call.type === 'tabs.update'), false);
});

test('extension background scopes cloned content client ids to the actual Chrome tab', async () => {
  const { context, FakeWebSocket } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });
  const first = makePort(401);
  const second = makePort(402);
  context.chrome.runtime.onConnect.emit(first);
  first.onMessage.emit({
    type: 'bridge.connect', serverUrl: 'http://127.0.0.1:8080', token: 'good-token', clientId: 'ext-cloned-session',
    page: { contentEpoch: 'content-401' },
  });
  context.chrome.runtime.onConnect.emit(second);
  second.onMessage.emit({
    type: 'bridge.connect', serverUrl: 'http://127.0.0.1:8080', token: 'good-token', clientId: 'ext-cloned-session',
    page: { contentEpoch: 'content-402' },
  });
  await flushBackgroundQueue();

  const [firstSocket, secondSocket] = FakeWebSocket.instances.slice(-2);
  for (const socket of [firstSocket, secondSocket]) {
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
  }
  first.onMessage.emit({ type: 'bridge.payload', payload: { type: 'hello', clientId: 'ext-cloned-session', browserTabId: 401, url: 'https://chatgpt.com/' } });
  second.onMessage.emit({ type: 'bridge.payload', payload: { type: 'hello', clientId: 'ext-cloned-session', browserTabId: 402, url: 'https://chatgpt.com/' } });
  await flushBackgroundQueue();

  const firstHello = JSON.parse(firstSocket.sent.find((entry) => JSON.parse(entry).messageType === 'transport.hello'));
  const secondHello = JSON.parse(secondSocket.sent.find((entry) => JSON.parse(entry).messageType === 'transport.hello'));
  assert.equal(firstHello.body.clientId, 'ext-cloned-session');
  assert.equal(secondHello.body.clientId, 'ext-cloned-session');
  assert.equal(firstHello.source.clientId, 'extension:tab:401');
  assert.equal(secondHello.source.clientId, 'extension:tab:402');
});

test('tab input activity follows durable lease and UI command transitions only for the owning document', async () => {
  const { context, FakeWebSocket } = await loadBackground({
    async fetchImpl() { return { ok: true, status: 200, async text() { return '{"ok":true}'; } }; },
  });
  const busy = makePort(501);
  const idle = makePort(502);
  for (const port of [busy, idle]) {
    context.chrome.runtime.onConnect.emit(port);
    port.onMessage.emit({
      type: 'bridge.connect', token: 'test-token', clientId: 'content', page: { contentEpoch: `document-${port.sender.tab.id}` },
    });
  }
  await flushBackgroundQueue();
  for (const socket of FakeWebSocket.instances) {
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
  }
  await flushBackgroundQueue();

  const state = vm.runInContext('backgroundState', context);
  const envelope = vm.runInContext('(port, type, body) => createEnvelopeDraft(connections.get(port), type, body, { commandId: body.commandId })', context);
  async function commit(type, data) {
    const outcome = await state.transition(501, { type, contentEpoch: 'document-501', ...data });
    assert.equal(outcome.accepted, true, outcome.reason);
  }
  const updates = () => busy.messages.filter((message) => message.type === 'extension.tab_activity');
  const lease = { requestId: 'test-request', leaseId: 'one', ownerServerInstanceId: 'server', responseEpoch: 0 };
  await commit('lease.claim', lease);
  await commit('lease.executing', lease);
  assert.deepEqual(updates().map((message) => message.activity.phase), ['claimed', 'executing']);

  for (const port of [busy, idle]) port.onMessage.emit({ type: 'bridge.tab.activity', requestId: 'check', tabId: 501 });
  await flushBackgroundQueue();
  assert.equal(busy.messages.find((message) => message.requestId === 'check')?.result.activity.key, 'lease:one');
  assert.equal(idle.messages.find((message) => message.requestId === 'check')?.result.activity, null);
  assert.equal(idle.messages.some((message) => message.type === 'extension.tab_activity'), false);

  await commit('lease.releasing', lease);
  await commit('lease.release', lease);
  assert.equal(updates().at(-1).activity, null);

  for (const [commandType, operation] of [['sessions.list', 'read'], ['sessions.select', 'write']]) {
    const command = { commandId: commandType, scope: 'standalone', commandType, operation, mode: 'result' };
    const before = updates().length;
    await commit('command.registered', command);
    assert.equal(updates().length, before, 'registration alone does not take input');
    const accepted = { commandId: command.commandId, commandType, commandMode: 'result', commandScope: 'standalone' };
    await commit('command.dispatched', { ...command, acceptedEnvelope: envelope(busy, 'command.accepted', accepted) });
    if (operation === 'write') assert.equal(updates().at(-1).activity.key, 'command:sessions.select');
    else assert.equal(updates().length, before);
    const rejected = { commandId: command.commandId, code: 'TEST_REJECTION', message: 'Test command failed' };
    await commit('command.rejected', { ...command, terminalEnvelope: envelope(busy, 'command.rejected', rejected) });
    assert.equal(updates().at(-1).activity, null);
  }

  await commit('lease.claim', lease);
  await commit('lease.releasing', lease);
  await commit('lease.quarantine', lease);
  assert.equal(updates().at(-1).activity.phase, 'quarantined');
  const reloaded = makePort(501);
  context.chrome.runtime.onConnect.emit(reloaded);
  reloaded.onMessage.emit({ type: 'bridge.connect', token: 'test-token', clientId: 'content', page: { contentEpoch: 'reloaded' } });
  await flushBackgroundQueue();
  const replacementSocket = FakeWebSocket.instances.at(-1);
  replacementSocket.readyState = FakeWebSocket.OPEN;
  replacementSocket.emit('open');
  await flushBackgroundQueue();
  reloaded.onMessage.emit({ type: 'bridge.tab.activity', requestId: 'after-reload' });
  await flushBackgroundQueue();
  const reloadedActivity = reloaded.messages.find((message) => message.requestId === 'after-reload')?.result.activity;
  assert.equal(reloadedActivity?.phase, 'quarantined');
  assert.equal(reloadedActivity?.key, undefined, 'reattachment alone never restores stale input protection');
});

test('a replaced document cannot reconnect, close the current socket or start tab operations', async () => {
  const { context, FakeWebSocket, timeouts, tabCalls } = await loadBackground({ fetchImpl: async () => ({ ok: true }) });
  async function connect(contentEpoch) {
    const port = makePort(501);
    context.chrome.runtime.onConnect.emit(port);
    port.onMessage.emit({ type: 'bridge.connect', token: 'test-token', page: { contentEpoch } });
    await flushBackgroundQueue();
    const socket = FakeWebSocket.instances.at(-1);
    socket.readyState = FakeWebSocket.OPEN;
    socket.emit('open');
    await flushBackgroundQueue();
    return { port, socket };
  }
  const first = await connect('old');
  const second = await connect('current');
  assert.equal(first.socket.closed, true);
  first.socket.emit('close');
  first.port.onMessage.emit({ type: 'bridge.tab.open', requestId: 'stale' });
  await flushBackgroundQueue();
  assert.equal(tabCalls.some(call => call.type === 'tabs.create'), false);
  assert.equal(timeouts.some(timer => !timer.cleared && timer.delay === 1500), false);
  assert.equal(vm.runInContext('connections.size', context), 1);
  assert.equal(second.socket.closed, undefined);
  assert.equal((await vm.runInContext('backgroundState.read(501)', context)).transport.connected, true);
});

test('disconnect before queued connect leaves no orphan socket', async () => {
  const { context, FakeWebSocket } = await loadBackground({ fetchImpl: async () => ({ ok: true }) });
  const port = makePort();
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({ type: 'bridge.connect', token: 'test-token', page: { contentEpoch: 'gone' } });
  port.onDisconnect.emit();
  await flushBackgroundQueue();
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(vm.runInContext('connections.size', context), 0);
});

test('watchdog cannot overlap an in-flight authentication or reopen a live socket', async () => {
  let finish;
  let checks = 0;
  const { context, FakeWebSocket } = await loadBackground({ fetchImpl: () => {
    checks++;
    return new Promise(resolve => { finish = resolve; });
  } });
  const port = makePort();
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({ type: 'bridge.connect', token: 'test-token', page: { contentEpoch: 'current' } });
  await flushBackgroundQueue();
  const retry = vm.runInContext('connectionWatchdog.run()', context);
  finish({ ok: true });
  assert.equal(checks, 1);
  assert.equal(await retry, 0);
  await flushBackgroundQueue();
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('attachment and transport persistence failures recover on the same content port', async () => {
  const { context, FakeWebSocket, timeouts } = await loadBackground({ fetchImpl: async () => ({ ok: true }) });
  const session = context.chrome.storage.session;
  const save = session.set;
  let fail = true;
  session.set = async values => {
    if (fail && Object.values(values).some(value => value?.transport)) {
      fail = false;
      throw new Error('Temporary session write failure');
    }
    await save(values);
  };
  const port = makePort();
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({ type: 'bridge.connect', token: 'test-token', page: { contentEpoch: 'document' } });
  await flushBackgroundQueue();
  assert.equal(FakeWebSocket.instances.length, 0);
  assert.equal(await vm.runInContext('connectionWatchdog.run()', context), 1);
  const first = FakeWebSocket.instances[0];
  fail = true;
  first.readyState = FakeWebSocket.OPEN;
  first.emit('open');
  await flushBackgroundQueue();
  assert.equal(first.closed, true);
  assert.equal(port.messages.some(m => m.type === 'extension.connected'), false);
  const retries = timeouts.filter(timer => timer.delay === 1500 && !timer.cleared);
  assert.equal(retries.length, 1);
  retries[0].fn();
  await flushBackgroundQueue();
  const second = FakeWebSocket.instances[1];
  second.readyState = FakeWebSocket.OPEN;
  second.emit('open');
  first.emit('close');
  await flushBackgroundQueue();
  assert.equal(port.messages.filter(m => m.type === 'extension.connected').length, 1);
  port.onDisconnect.emit();
  await flushBackgroundQueue();
  assert.equal((await vm.runInContext('backgroundState.read(7)', context)).transport.connected, false);
});

test('invalid replacement cannot displace a valid port and a missing content hello expires', async () => {
  const { context, FakeWebSocket, timeouts } = await loadBackground({ fetchImpl: async () => ({ ok: true }) });
  const connect = async page => {
    const port = makePort();
    context.chrome.runtime.onConnect.emit(port);
    port.onMessage.emit({ type: 'bridge.connect', token: 'test-token', page });
    await flushBackgroundQueue();
    return port;
  };
  const port = await connect({ contentEpoch: 'document' });
  const socket = FakeWebSocket.instances[0];
  socket.readyState = FakeWebSocket.OPEN;
  socket.emit('open');
  await flushBackgroundQueue();
  const invalid = await connect({});
  assert.equal(socket.closed, undefined);
  assert.equal(invalid.messages.at(-1).type, 'extension.error');
  const deadline = timeouts.find(timer => timer.delay === 20000 && !timer.cleared);
  deadline.fn();
  await flushBackgroundQueue();
  assert.equal(socket.closed, true);
  assert.equal(port.messages.at(-1).status, 'extension disconnected');
  assert.equal(timeouts.filter(timer => timer.delay === 1500 && !timer.cleared).length, 1);
});

test('Loop display bridges released leases only on the current tab and expires without a renewal', async t => {
  const { context, FakeWebSocket } = await loadBackground({ fetchImpl: async () => ({ ok: true }) });
  const port = makePort(501);
  context.chrome.runtime.onConnect.emit(port);
  port.onMessage.emit({ type: 'bridge.connect', token: 'test-token', page: { contentEpoch: 'document' } });
  await flushBackgroundQueue();
  const socket = FakeWebSocket.instances[0];
  socket.readyState = FakeWebSocket.OPEN;
  socket.emit('open');
  await flushBackgroundQueue();

  const state = vm.runInContext('backgroundState', context);
  const loop = { id: 'one', phase: 'turn', turnId: 'turn-1', iteration: 1, maxIterations: 3 };
  const last = () => port.messages.findLast(message => message.type === 'extension.tab_activity')?.activity;
  async function push(sequence, snapshot, tabId = 501) {
    socket.emit('message', { data: JSON.stringify({
      protocolVersion: 5, messageId: 'loop-' + sequence, messageType: 'tab.loop_activity',
      source: { clientId: 'bridge-server', tabId, sequence, backgroundEpoch: 'server' },
      body: { loop: snapshot, validForMs: 30_000 },
    }) });
    await flushBackgroundQueue();
  }
  async function commit(type, requestId) {
    const result = await state.transition(501, {
      type, requestId, leaseId: 'lease-' + requestId, ownerServerInstanceId: 'server', responseEpoch: 0, contentEpoch: 'document',
    });
    assert.ok(result.accepted, result.reason);
  }
  await push(1, loop, 502);
  assert.equal(last(), undefined);
  await commit('lease.claim', 'turn-1');
  await push(2, loop);
  assert.equal(last().key, 'loop:one');
  await commit('lease.releasing', 'turn-1');
  await commit('lease.release', 'turn-1');
  assert.equal(last().key, 'loop:one');
  assert.equal((await state.read(501)).lease, null);
  await push(3, { ...loop, phase: 'waiting' });
  assert.equal(last().loop.phase, 'waiting');
  await push(4, { ...loop, iteration: 2, turnId: 'turn-2' });
  await commit('lease.claim', 'turn-2');
  assert.equal(last().key, 'loop:one');
  assert.equal(last().loop.iteration, 2);
  await push(5, null);
  assert.equal(last().key, 'lease:lease-turn-2');
  await commit('lease.releasing', 'turn-2');
  await commit('lease.release', 'turn-2');
  assert.equal(last(), null);

  await push(6, loop);
  const future = Date.now() + 31_000;
  t.mock.method(Date, 'now', () => future);
  port.onMessage.emit({ type: 'bridge.tab.activity', requestId: 'expired' });
  await flushBackgroundQueue();
  assert.equal(port.messages.find(message => message.requestId === 'expired')?.result.activity, null);
});
