import assert from 'node:assert/strict';
import { safeChatGptUrl } from '../../src/browserLaunch.js';
import { compareVersions, EXTENSION_COMPATIBILITY } from '../../src/extensionCompatibility.js';
import { maybeReloadExtensionAtStartup } from '../../src/extensionStartup.js';

export async function maybeReloadE2eExtension(options, { api, testLog, preferredClientId = '', bootstrapClient = null } = {}) {
  return await maybeReloadExtensionAtStartup({
    policy: options.extensionReloadPolicy,
    mode: 'real E2E',
    // The real-browser matrix owns one launch-token-bound tab. Reload only
    // that source tab: unrelated user ChatGPT tabs may legitimately hold
    // active leases and must neither block nor be refreshed by an E2E update.
    reloadTabs: false,
    preferredClientId,
    bootstrapClient,
    waitTimeoutMs: 5_000,
    reloadTimeoutMs: Math.max(20_000, Number(options.tabReadyTimeoutMs) || 30_000),
    getHealth: async () => await api(options, '/browser/clients'),
    reload: async (payload) => await api(options, '/browser/extension/reload', {
      method: 'POST',
      timeoutMs: payload.timeoutMs,
      body: payload,
    }),
    log: (level, message) => testLog(level === 'action' ? 'action' : level === 'warn' ? 'warn' : 'ok', 'extension-reload', message),
  });
}

function sameBootstrappedTab(candidate, opened) {
  const tabId = Number(opened.client?.browserTabId);
  if (Number.isInteger(tabId)) return Number(candidate.browserTabId) === tabId;
  return Boolean(opened.client?.id && candidate.id === opened.client.id);
}

function versionAtLeast(value, minimum) {
  return (compareVersions(value, minimum) ?? -1) >= 0;
}

export async function inspectLoopBrowser(options, api) {
  const status = await api({ ...options, apiToken: '' }, '/setup/status', { timeoutMs: 5_000 });
  const { minExtensionVersion, minContentVersion, protocolVersion } = EXTENSION_COMPATIBILITY;
  const compatibleBridge = versionAtLeast(status.extensionCompatibility?.minExtensionVersion, minExtensionVersion)
    && versionAtLeast(status.extensionCompatibility?.minContentVersion, minContentVersion);
  const clients = Array.isArray(status.clients) ? status.clients : [];
  const pinned = Number.isSafeInteger(options.openerBrowserTabId);
  const candidates = pinned ? clients.filter(client => client.browserTabId === options.openerBrowserTabId) : clients;
  const eligible = candidates.filter(client => client.id && client.ready
    && Number.isInteger(client.browserTabId) && client.browserTabId >= 0
    && client.capabilities?.browserTabs === true && client.capabilities?.sessionDeletion === true
    && !client.activeRequest && !client.releasePending && !client.quarantined
    && client.compatible !== false && client.compatibility?.compatible !== false
    && client.extensionProtocolVersion === protocolVersion
    && versionAtLeast(client.extensionVersion, minExtensionVersion)
    && versionAtLeast(client.clientVersion, minContentVersion));
  const ambiguous = eligible.length > 1 || (pinned && candidates.length > 1);
  const result = !compatibleBridge ? 'bridge_incompatible'
    : ambiguous ? 'ambiguous_browser_opener' : eligible.length ? 'ready' : 'no_compatible_idle_browser';
  return {
    result,
    connected: clients.length,
    eligible: eligible.length,
    openerId: result === 'ready' ? eligible[0].id : '',
  };
}

export async function prepareIsolatedE2eTab(options, {
  api, waitUntil, testLog, step, runId, openerId = '', signal, onOwnedTabAdmitted,
} = {}) {
  const launchToken = `bridge-real-e2e-${runId}`;
  signal?.throwIfAborted();
  const opened = await api(options, '/browser/tabs/open', {
    method: 'POST',
    // Let an admitted open return its receipt during graceful interruption.
    // The server can spend 15s on the command before its 45s admission wait.
    timeoutMs: options.evidenceOnly ? 65_000 : 55_000,
    ignoreRunAbort: options.evidenceOnly,
    body: {
      url: 'https://chatgpt.com/',
      active: !options.evidenceOnly || options.foregroundTestTab === true,
      launchToken,
      bridgeServerUrl: options.baseUrl,
      select: false,
      timeoutMs: 45_000,
      bootstrapWaitMs: options.bootstrapWaitMs,
      allowSystemFallback: options.autoOpenBrowser,
      allowIncompatibleClient: !options.evidenceOnly,
      ...(options.evidenceOnly ? { requireExactAdmission: true, sourceClientId: openerId } : {}),
    },
  });
  assert(opened.client?.id, 'Bridge opened a tab but did not return its source client');
  assert.equal(opened.client.launchToken, launchToken, `Opened tab launch token mismatch: expected ${launchToken}, got ${opened.client.launchToken || '(empty)'}`);
  if (options.evidenceOnly) {
    assert(opened.openedBy === 'extension' && opened.launchToken === launchToken
      && openerId && opened.sourceClientId === openerId && opened.client.id !== openerId
      && Number.isInteger(opened.tabId) && opened.tabId >= 0 && opened.client.browserTabId === opened.tabId,
      'Loop evidence requires an exact extension-owned tab receipt');
    onOwnedTabAdmitted?.({ browserTabId: opened.tabId, launchToken });
  }
  signal?.throwIfAborted();

  const extensionStartupReload = await maybeReloadE2eExtension(options, {
    api,
    testLog,
    preferredClientId: opened.client.id,
    bootstrapClient: async () => opened,
  });
  if (extensionStartupReload?.status === 'blocked') {
    throw new Error(extensionStartupReload.compatibility?.message || `Extension startup update was blocked: ${extensionStartupReload.reason || 'unknown reason'}`);
  }
  if (['always', 'if-needed'].includes(String(options.extensionReloadPolicy || ''))
    && !['reloaded', 'skipped'].includes(String(extensionStartupReload?.status || ''))) {
    throw new Error(`Extension startup update did not complete: ${extensionStartupReload?.status || 'missing result'}`);
  }

  step(`Waiting for ChatGPT composer in the startup tab`);
  const readyClient = await waitUntil(async () => {
    const snapshot = await api(options, '/browser/clients');
    const candidate = snapshot.clients?.find((item) => sameBootstrappedTab(item, opened)
      && (!options.evidenceOnly || item.launchToken === launchToken));
    if (!candidate?.ready || !candidate.pageReady || !candidate.composerReady || !candidate.chatMainReady) return null;
    return candidate;
  }, {
    timeoutMs: options.tabReadyTimeoutMs,
    intervalMs: 250,
    message: 'ChatGPT page readiness after startup extension reload',
  });

  assert(readyClient.compatible !== false && readyClient.compatibility?.compatible !== false,
    readyClient.compatibility?.message || `Extension ${readyClient.extensionVersion || 'unknown'} is incompatible with this bridge`);
  if (options.evidenceOnly) {
    const destination = new URL(safeChatGptUrl(readyClient.url));
    assert(destination.pathname === '/' && (!readyClient.session?.id || readyClient.session.id === 'new')
      && !readyClient.activeRequest && !readyClient.releasePending && !readyClient.quarantined,
      'Loop evidence requires an idle new ChatGPT chat on the exact owned tab');
  }
  const readinessVersion = compareVersions(readyClient.clientVersion || '', EXTENSION_COMPATIBILITY.minContentVersion);
  assert(readinessVersion !== null && readinessVersion >= 0,
    `Real E2E requires content runtime ${EXTENSION_COMPATIBILITY.minContentVersion}+ from extension ${EXTENSION_COMPATIBILITY.minExtensionVersion}+; got ${readyClient.clientVersion || 'unknown'}. Reload the unpacked extension and reload ChatGPT tabs.`);

  if (extensionStartupReload?.status === 'reloaded') {
    assert.equal(Number(readyClient.browserTabId), Number(opened.client.browserTabId),
      'Extension reload replaced the startup browser tab instead of automatically refreshing the original page');
    assert.equal(extensionStartupReload?.result?.recovery?.used === true, false,
      `Extension reload required replacement recovery: ${extensionStartupReload?.result?.recovery?.reason || 'unknown'}`);
    assert(readyClient.backgroundEpoch, 'Extension reload reconnected without a background runtime epoch');
    assert(readyClient.contentEpoch, 'Extension reload reconnected without a content runtime epoch');
    assert.notEqual(readyClient.backgroundEpoch, opened.client.backgroundEpoch,
      'Extension reload did not replace the background service worker epoch');
    assert.notEqual(readyClient.contentEpoch, opened.client.contentEpoch,
      'Extension reload did not replace the page content runtime; automatic page refresh did not complete');
    if (readyClient.mock?.enabled) {
      assert(Number(readyClient.mock.trampolineReloadCount || 0) > 0,
        'Mock extension reload did not pass through the independent Bridge reload trampoline');
    }
    testLog('ok', 'extension-reload', 'Automatic page refresh replaced both extension runtime epochs', {
      backgroundEpoch: readyClient.backgroundEpoch,
      contentEpoch: readyClient.contentEpoch,
    });
  }

  if (!options.evidenceOnly) await api(options, '/browser/select', { method: 'POST', body: { clientId: readyClient.id } });
  if (options.tabSettleMs) {
    step(`ChatGPT composer is ready; settling for ${options.tabSettleMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, options.tabSettleMs));
  }

  return {
    client: readyClient,
    launchToken: String(readyClient.launchToken || extensionStartupReload?.result?.recovery?.launchToken || launchToken),
    openedBy: opened.openedBy || 'extension',
    bootstrapClientId: opened.sourceClientId || '',
    targetUrl: opened.targetUrl || opened.requestedUrl || '',
    extensionStartupReload,
  };
}
