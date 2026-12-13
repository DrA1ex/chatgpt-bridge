import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { BrowserTabCoordinator } from '../src/bridge/coordinator/browserTabCoordinator.js';
import { EXTENSION_COMPATIBILITY } from '../src/extensionCompatibility.js';
import { createTabController } from '../tools/chrome-bridge-extension/background/tabController.js';

test('system browser launch failure recommends the current compatible extension versions', async () => {
  const coordinator = new BrowserTabCoordinator({
    hub: { clients: [] },
    runtimeOptions: {
      publicBaseUrl: 'http://127.0.0.1:3589',
      openExternalUrl: async () => {},
    },
    sendCommand: async () => {},
    rankClients: () => [],
  });
  coordinator.waitForBrowserClient = async () => {
    throw new Error('Timed out waiting for the new ChatGPT browser tab after 250ms');
  };

  await assert.rejects(
    () => coordinator.openSystemBrowserTab({
      url: 'https://chatgpt.com/',
      launchToken: 'bridge-test-launch-token',
      timeoutMs: 250,
    }),
    (error) => {
      const expectedVersions = `ChatGPT Bridge extension ${EXTENSION_COMPATIBILITY.recommendedExtensionVersion} with content runtime ${EXTENSION_COMPATIBILITY.minContentVersion} installed and configured`;
      assert.ok(error.message.includes(expectedVersions), error.message);
      assert.doesNotMatch(error.message, /2\.3\.14|4\.3\.12/);
      return true;
    },
  );
});

test('a Bridge-owned tab starts in the foreground of the opener window', async (t) => {
  const actions = [];
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  globalThis.chrome = {
    runtime: {},
    tabs: {
      async get(id) { return { id, windowId: 5 }; },
      create(options, callback) {
        actions.push(['create', options]);
        callback({ id: 8, windowId: 5 });
      },
      update(id, options, callback) {
        actions.push(['navigate', id, options]);
        callback({ id, active: options.active });
      },
    },
    windows: { async update(id, options) { actions.push(['focus', id, options]); } },
  };
  const controller = createTabController({
    connections: new Map(), safeBridgeServerUrl: value => value,
    rememberLaunchedTab: async id => { actions.push(['remember', id]); },
    readLaunchedTab() {}, forgetLaunchedTab() {}, isStableLaunchToken() {},
  });
  const port = { sender: { tab: { id: 7, windowId: 1863787764 } } };
  const url = 'https://chatgpt.com/';
  const opened = await controller.openBridgeTab(port, { url });
  assert.equal(opened.tabId, 8);
  assert.deepEqual(actions, [
    ['create', { url: 'about:blank', active: true, windowId: 5 }],
    ['remember', 8],
    ['focus', 5, { focused: true }],
    ['navigate', 8, { url, active: true }],
  ]);
  actions.length = 0;
  assert.equal((await controller.openBridgeTab(port, { url, active: false })).active, false);
  assert.equal(actions.some(([action]) => action === 'focus'), false);
});

test('opening a tab recovers only a confirmed window move and never duplicates an uncertain launch', async t => {
  const previousChrome = globalThis.chrome;
  t.after(() => { globalThis.chrome = previousChrome; });
  const port = { sender: { tab: { id: 7, windowId: 1 } } };
  const created = [], remembered = [], navigated = [], focused = [];
  const controller = createTabController({
    connections: new Map(), safeBridgeServerUrl: value => value,
    rememberLaunchedTab: async id => remembered.push(id),
    readLaunchedTab() {}, forgetLaunchedTab() {}, isStableLaunchToken() {},
  });
  let windowId = 5;
  let refusal = 'No window with id: 5.';
  globalThis.chrome = {
    runtime: {},
    tabs: {
      async get(id) { return { id, windowId }; },
      create(options, callback) {
        created.push(options.windowId);
        if (!refusal) return callback({ id: 8, windowId });
        windowId++;
        globalThis.chrome.runtime.lastError = { message: refusal };
        refusal = '';
        callback();
        delete globalThis.chrome.runtime.lastError;
      },
      update(id, options, callback) { navigated.push(id); callback({ id, ...options }); },
    },
    windows: {
      async update(id) {
        focused.push(id);
        if (id === 6) {
          windowId = 7;
          throw new Error('No window with id: 6.');
        }
      },
    },
  };
  assert.equal((await controller.openBridgeTab(port)).tabId, 8);
  assert.deepEqual(created, [5, 6]);
  assert.deepEqual(remembered, [8]);
  assert.deepEqual(focused, [6, 7]);
  assert.deepEqual(navigated, [8]);

  refusal = 'Connection lost';
  await assert.rejects(controller.openBridgeTab(port), /Connection lost/);
  refusal = 'No window with id: 1.';
  await assert.rejects(controller.openBridgeTab(port), /No window/);
  globalThis.chrome.tabs.get = async () => { throw new Error('No tab with id: 7.'); };
  await assert.rejects(controller.openBridgeTab(port), /No tab/);
  assert.deepEqual(created, [5, 6, 7, 8]);
  assert.deepEqual(navigated, [8]);
});

function tabHarness(clients = []) {
  const hub = Object.assign(new EventEmitter(), { clients });
  const launched = [];
  const tabs = new BrowserTabCoordinator({
    hub,
    runtimeOptions: { openExternalUrl: async url => launched.push(url) },
    rankClients: candidates => candidates,
    sendCommand: async (_type, { launchToken }) => ({ tabId: 42, launchToken }),
  });
  return { hub, tabs, launched };
}

test('aborting while looking for an opener never launches a fallback or leaves listeners', async () => {
  const { hub, tabs, launched } = tabHarness();
  const controller = new AbortController();
  const pending = tabs.openBrowserTab({ allowSystemFallback: true, bootstrapWaitMs: 2000, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual(launched, []);
  assert.equal(hub.listenerCount('client.ready'), 0);
  assert.equal(hub.listenerCount('client.activity'), 0);
});

test('open waits for the created tab and accepts launch metadata arriving after hello', async () => {
  const launchToken = 'bridge-test-cloned-launch-token';
  const client = { id: 'target', browserTabId: 42, ready: true };
  const { hub, tabs } = tabHarness([
    { id: 'source', browserTabId: 40, ready: true, capabilities: { browserTabs: true } },
    { id: 'clone', browserTabId: 41, ready: true, launchToken },
    client,
  ]);
  const pending = tabs.openBrowserTab({ launchToken });
  await new Promise(resolve => setImmediate(resolve));
  hub.emit('client.activity', { client: { ...client, launchToken: 'bridge-other-token',
    url: 'https://chatgpt.com/#chatgpt-bridge-launch=' + launchToken } });
  hub.emit('client.activity', { client: { ...client, launchToken } });
  const opened = await pending;
  assert.equal(opened.client.id, client.id);
  assert.equal(opened.client.launchToken, launchToken);
  assert.equal(hub.listenerCount('client.ready'), 0);
  assert.equal(hub.listenerCount('client.activity'), 0);
});

test('reload ignores a same-worker reconnect and a different tab with the same client ID', async () => {
  const source = { id: 'source', ready: true, browserTabId: 9, backgroundEpoch: 'original' };
  const { hub, tabs } = tabHarness([source]);
  const pending = tabs.reloadExtension({ sourceClientId: source.id });
  hub.emit('client.ready', { ...source });
  hub.emit('client.ready', { ...source, browserTabId: 10, backgroundEpoch: 'different' });
  hub.emit('client.ready', { ...source, backgroundEpoch: 'updated' });
  assert.equal((await pending).reconnected.backgroundEpoch, 'updated');
  assert.equal(hub.listenerCount('client.ready'), 0);
});
