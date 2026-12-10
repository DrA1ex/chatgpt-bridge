import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MetadataStore } from '../src/metadataStore.js';
import { FileStore } from '../src/fileStore.js';
import { TurnManager } from '../src/turnManager.js';
import { CodexRpcServer } from '../src/codexRpcServer.js';

async function createRpcFixture(t, { bridge, extensionUpdater }) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-ext-update-rpc-'));
  const metadataStore = new MetadataStore(root);
  const fileStore = new FileStore(path.join(root, 'files'));
  await Promise.all([metadataStore.ready, fileStore.ready]);
  const turnManager = new TurnManager({ metadataStore, fileStore, bridge });
  const rpc = new CodexRpcServer({ turnManager, bridge, fileStore, metadataStore, extensionUpdater });
  t.after(async () => {
    await rpc.promptLoops?.ready?.catch?.(() => {});
    await metadataStore.db?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { rpc, turnManager, metadataStore };
}

test('browser/extension/status reports up-to-date and outdated clients accurately', async (t) => {
  const bundled = { version: '2.9.19', contentVersion: '4.9.19', bundleId: 'bundle-new' };
  let clients = [
    {
      id: 'ext-1',
      ready: true,
      extensionProtocolVersion: 5,
      extensionVersion: '2.9.19',
      clientVersion: '4.9.19',
      extensionBundleId: 'bundle-new',
      compatible: true,
    },
  ];
  let activeRequests = [];
  const bridge = {
    health: () => ({ clients, activeRequests, selectedClientId: 'ext-1' }),
    reloadExtension: async () => ({ reconnected: { extensionVersion: '2.9.19', clientVersion: '4.9.19', extensionBundleId: 'bundle-new' } }),
  };
  const { rpc } = await createRpcFixture(t, {
    bridge,
    extensionUpdater: {
      readBundledExtensionInfo: async () => bundled,
      maybeReloadExtensionAtStartup: async () => ({ status: 'reloaded' }),
    },
  });

  const currentRes = await rpc.handleMessage({ id: 1, method: 'browser/extension/status', params: {} }, { trusted: true });
  assert.equal(currentRes.error, undefined);
  assert.equal(currentRes.result.updateAvailable, false);
  assert.equal(currentRes.result.incompatible, false);
  assert.equal(currentRes.result.canReload, true);
  assert.equal(currentRes.result.bundledVersion, '2.9.19');
  assert.equal(currentRes.result.connectedVersion, '2.9.19');
  assert.equal(currentRes.result.activeRequestsCount, 0);
  assert.equal(currentRes.result.browserLeasesCount, 0);

  clients = [
    {
      id: 'ext-1',
      ready: true,
      extensionProtocolVersion: 5,
      extensionVersion: '2.9.18',
      clientVersion: '4.9.18',
      extensionBundleId: 'bundle-old',
      compatible: false,
      activeRequest: { requestId: 'browser-only-lease' },
    },
  ];
  const outdatedRes = await rpc.handleMessage({ id: 2, method: 'browser/extension/status', params: {} }, { trusted: true });
  assert.equal(outdatedRes.error, undefined);
  assert.equal(outdatedRes.result.updateAvailable, true);
  assert.equal(outdatedRes.result.incompatible, true);
  assert.equal(outdatedRes.result.outdatedCount, 1);
  assert.equal(outdatedRes.result.connectedVersion, '2.9.18');
  assert.equal(outdatedRes.result.bundledVersion, '2.9.19');
  assert.equal(outdatedRes.result.activeRequestsCount, 0);
  assert.equal(outdatedRes.result.browserLeasesCount, 1);

  activeRequests = [{ requestId: 'req-1' }];
  const activeRes = await rpc.handleMessage({ id: 3, method: 'browser/extension/status', params: {} }, { trusted: true });
  assert.equal(activeRes.result.activeRequestsCount, 1);
});

test('browser/extension/update invokes startup reload helper and returns reconnected version', async (t) => {
  const calls = [];
  const bridge = {
    health: () => ({ clients: [] }),
    reloadExtension: async (options) => ({ options }),
  };
  const { rpc } = await createRpcFixture(t, {
    bridge,
    extensionUpdater: {
      readBundledExtensionInfo: async () => ({ version: '2.9.19', contentVersion: '4.9.19', bundleId: 'bundle-new' }),
      maybeReloadExtensionAtStartup: async (options) => {
        calls.push(options);
        return {
          status: 'reloaded',
          version: '2.9.19',
          contentVersion: '4.9.19',
          reconnectedVersion: '2.9.19',
          reconnectedContentVersion: '4.9.19',
          deployment: { deployed: true },
        };
      },
    },
  });

  const res = await rpc.handleMessage({ id: 3, method: 'browser/extension/update', params: { reloadTabs: true } }, { trusted: true });
  assert.equal(res.error, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].policy, 'always');
  assert.equal(calls[0].mode, 'webui');
  assert.equal(calls[0].reloadTabs, true);
  assert.deepEqual(res.result, {
    status: 'reloaded',
    reason: '',
    bundledVersion: '2.9.19',
    bundledContentVersion: '4.9.19',
    reconnectedVersion: '2.9.19',
    reconnectedContentVersion: '4.9.19',
    deployed: true,
  });
});
