import { browserLaunchMetadataFromUrl, safeChatGptUrl } from '../browserLaunch.js';
import { clientMatchesSession } from '../bridge/clientSelection.js';

export async function openLoopRollover(bridge, { launchToken, sourceClientId, sessionId, signal, onTabCreated }) {
  signal?.throwIfAborted();
  const source = bridge.health().clients?.find(client => client.id === sourceClientId && client.ready
    && client.compatible !== false && !client.quarantined && clientMatchesSession(client, sessionId));
  if (!source || !sessionId) {
    throw Object.assign(new Error('The exact Loop source tab or conversation is unavailable'), {
      code: 'LOOP_SOURCE_CHANGED', delivery: 'proved_not_started',
    });
  }
  const opened = await bridge.openBrowserTab({ launchToken, sourceClientId, signal, requireExactAdmission: true, onTabCreated,
    expectedSourceSessionId: sessionId, url: 'https://chatgpt.com/', active: false, allowSystemFallback: false });
  const client = opened.client;
  if (!client?.id || client.id === sourceClientId || opened.openedBy !== 'extension'
    || opened.launchToken !== launchToken || opened.sourceClientId !== sourceClientId
    || !Number.isInteger(opened.tabId) || client.browserTabId !== opened.tabId
    || (client.launchToken || browserLaunchMetadataFromUrl(client.url).launchToken) !== launchToken
    || new URL(safeChatGptUrl(client.url)).pathname !== '/' || client.activeRequest?.requestId
    || (client.session?.id && client.session.id !== 'new' && !/^WEB:/i.test(client.session.id))) {
    throw new Error('A new, empty ChatGPT tab could not be verified against the exact launch receipt');
  }
  return { sourceClientId: client.id, browserTabId: opened.tabId };
}
