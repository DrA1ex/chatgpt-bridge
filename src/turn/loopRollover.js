import { browserLaunchMetadataFromUrl, safeChatGptUrl } from '../browserLaunch.js';
import { clientMatchesSession } from '../bridge/clientSelection.js';
import { renderRolloverOpener } from './promptLoopRules.js';
import { missingRolloverFile } from './loopContinuation.js';

export function planLoopRollover(policy, { attachments = [], workflowAttachments = [], prompt, sessionId, checkpoint }) {
  const mode = policy.rollover.checkpoint;
  const carryInitial = policy.rollover.openerMode === 'original' && mode === 'none';
  const base = !carryInitial && workflowAttachments.length ? workflowAttachments : attachments;
  const plan = planLoopRolloverAttachments(base, mode, checkpoint);
  const opener = renderRolloverOpener(policy, { prompt, sessionId,
    checkpointName: checkpoint?.state === 'matched' ? checkpoint.file?.name : '' });
  if (!plan.blockedReason && policy.rollover.openerMode === 'template' && !opener.trim()) {
    plan.blockedReason = 'The rollover opener is empty with these template values';
  }
  return { opener, ...plan };
}

function rolloverCheckpointClient(bridge, sessionId, ...preferredIds) {
  const clients = (bridge?.health?.()?.clients || []).filter(client => client.ready
    && client.compatible !== false && client.compatibility?.compatible !== false && !client.quarantined
    && (!client.activeRequest?.requestId || client.releasePending) && clientMatchesSession(client, sessionId));
  return preferredIds.find(id => clients.some(client => client.id === id)) || (clients.length === 1 ? clients[0].id : '');
}

export async function prepareLoopRollover(loop, request, { turnManager, bridge, files, checkpoints }) {
  const { policy, currentThreadId, sessionId } = loop;
  const { sourceClientId, offerAlternative, confirmedAlternative } = request;
  const thread = await turnManager.getThread(currentThreadId);
  if (!thread || thread.archived || (sessionId && thread.sessionId !== sessionId)) {
    throw new Error('The saved Loop source conversation is unavailable.');
  }
  const mayChoose = missingRolloverFile(loop) && loop.checkpointStatus.state === 'none'
    && request.threadId === currentThreadId && policy.checkpoint.enabled && policy.checkpoint.selector !== 'sole';
  if (confirmedAlternative !== undefined && !mayChoose) throw new Error('This Loop cannot use a different checkpoint.');
  let checkpoint = null;
  if (policy.rollover.checkpoint !== 'none') {
    if (!checkpoints) throw new Error('Checkpoint storage is unavailable');
    const manualChoice = mayChoose && (offerAlternative === true || confirmedAlternative !== undefined)
      ? { turnId: loop.turnId, loopId: loop.id, confirmed: confirmedAlternative } : null;
    checkpoint = await checkpoints.select(currentThreadId, policy.checkpoint, { retain: true, requireFresh: true,
      manualChoice,
      sourceClientId: rolloverCheckpointClient(bridge, thread.sessionId, sourceClientId, loop.sourceClientId) });
    if (checkpoint.alternative) return { alternative: checkpoint.alternative, message: checkpoint.message };
  }
  const { opener, effectiveAttachments, blockedReason } = planLoopRollover(policy, {
    ...loop, prompt: loop.params.message, sessionId: thread.sessionId || '', checkpoint,
  });
  if (blockedReason) throw Object.assign(new Error(blockedReason), {
    code: checkpoint?.code, ...(checkpoint?.rateLimit ? { extra: { rateLimit: checkpoint.rateLimit } } : {}),
  });
  if (files) await files.verify(effectiveAttachments.map(file => file.id), effectiveAttachments);
  return { opener, attachments: effectiveAttachments, checkpoint: checkpoint?.state === 'matched' ? checkpoint.file : null };
}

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
    expectedSourceSessionId: sessionId, url: 'https://chatgpt.com/', active: true, allowSystemFallback: false });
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
