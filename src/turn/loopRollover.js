import { browserLaunchMetadataFromUrl, safeChatGptUrl } from '../browserLaunch.js';
import { clientMatchesSession } from '../bridge/clientSelection.js';

export function planLoopRolloverAttachments(attachments, mode, checkpoint) {
  const plan = { effectiveAttachments: attachments, blockedReason: '', attachmentNotice: '' };
  if (mode === 'none') return plan;
  if (checkpoint?.state === 'invalid' || checkpoint?.state === 'ambiguous'
    || (mode === 'required' && checkpoint?.state !== 'matched')) {
    plan.blockedReason = checkpoint?.message || 'A matching checkpoint is required in the source chat';
    return plan;
  }
  if (checkpoint?.state !== 'matched') return plan;
  const file = checkpoint.file;
  if (!file) return { ...plan, blockedReason: 'The matched checkpoint has no file identity' };
  const named = attachments.filter(original => original.name === file.name);
  if (named.some(original => (file.sha256 && file.sha256 !== original.sha256)
    || (Number.isSafeInteger(file.size) && Number.isSafeInteger(original.size) && file.size !== original.size))) {
    plan.blockedReason = 'The checkpoint has the same name as a different original attachment';
    return plan;
  }
  if (named.length) {
    if (!file.sha256) {
      plan.attachmentNotice = 'The checkpoint shares a starting file’s name. Bridge will attach it once if the bytes match and stop rollover if they differ.';
    }
    return plan;
  }
  plan.effectiveAttachments = [...attachments, file];
  return plan;
}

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
