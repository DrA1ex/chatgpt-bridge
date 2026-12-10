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
  const port = { sender: { tab: { id: 7, windowId: 5 } } };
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
