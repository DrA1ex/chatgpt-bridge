import { sameLeaseIdentity } from '../bridge/leaseIdentity.js';
import { isConcreteChatSessionId } from '../browserLaunch.js';
import { config } from '../config.js';
import { submittedUserTurn } from './conversationHistoryView.js';

function idleDocument(client, sessionId, stable = true) {
  const view = client?.tabObservation;
  const age = Date.now() - view?.observedAt;
  const generation = view?.generation;
  return client?.ready && client.compatible !== false && !client.quarantined && !client.releasePending
    && client.pageReady && client.session?.id === sessionId && view?.conversationId === sessionId
    && !view.degraded && (!stable || view.stableForMs >= 1500) && age >= 0 && age <= config.clientStaleMs
    && !view.error?.explicit && view.blocker?.state === 'none' && ['stopped', 'idle'].includes(generation?.state)
    && !generation.stopVisible && !generation.streamingVisible && !generation.activeTool;
}

function completedReply(history, sessionId, userKey) {
  if (history.status !== 'available' || history.source !== 'conversation-record'
    || history.conversationId !== sessionId || history.sourceGenerating || history.rateLimit) return null;
  const last = history.messages.at(-1);
  if (history.messages.findLast(message => message.role === 'user')?.id !== userKey
    || last?.role !== 'assistant' || !last.id || !history.completedAssistantIds?.includes(last.id)) return null;
  return last;
}

// Subscribe to accepted tab observations, never to the cached hello projection.
// Do not await browser commands on the hub's per-tab message queue: it must
// remain free to process the history and release replies.
export function createRestoredTurnReconciler({ bridge, turnManager, eventBus }) {
  const checking = new Set();
  const lastCheck = new Map();

  function read(clientId, sessionId) {
    return bridge.readConversationHistory(sessionId, {
      sourceClientId: clientId, requireCurrentSession: true, background: true, observeGeneration: true,
    });
  }

  const current = clientId => bridge.health().clients.find(item => item.id === clientId);

  async function recover(clientId, check) {
    const { sessionId, contentEpoch, lease: { requestId }, confirmed } = check;
    const available = () => {
      const tab = current(clientId);
      const turn = tab?.tabObservation?.turn;
      return idleDocument(tab, sessionId, false) && tab.contentEpoch === contentEpoch && !tab.activeRequest
        && (!turn?.userKey || turn.userKey === confirmed.key) && (!turn?.messageId || turn.messageId === confirmed.replyId)
        && !turnManager.isTurnActive(requestId);
    };
    if (!available()) return;
    // The extension marks all history read under a lease as partial.
    // Re-read after confirmed cleanup before publishing anything locally.
    const settled = await read(clientId, sessionId);
    if (settled.status !== 'available' || settled.source !== 'conversation-record'
      || settled.partial || settled.sourceRequestActive || !available()) return;
    if (completedReply(settled, sessionId, confirmed.key)?.id === confirmed.replyId) {
      await turnManager.recoverUntrackedTextTurns({ id: confirmed.threadId }, settled, clientId, requestId);
    }
    lastCheck.delete(clientId);
  }

  async function reconcile(clientId, check) {
    const { lease, contentEpoch, sessionId } = check;
    const { requestId, leaseId, ownerServerInstanceId, responseEpoch } = lease;
    const turn = await turnManager.getTurn(requestId);
    if (!turn || (turn.input?.sourceClientId && turn.input.sourceClientId !== clientId)
      || (isConcreteChatSessionId(turn.input?.sessionId) && turn.input.sessionId !== sessionId)) return;
    const thread = await turnManager.getThread(turn.threadId);
    if (!thread || thread.archived || (isConcreteChatSessionId(thread.sessionId) && thread.sessionId !== sessionId)) return;
    const events = await turnManager.getTurnEvents(requestId);
    const { key } = submittedUserTurn(events);
    const sent = events.findLast(event => ['prompt.sent', 'request.retry.accepted'].includes(event.type)
      && event.data?.submittedUserTurnKey === key);
    if (!key || (sent?.data.clientId && sent.data.clientId !== clientId)) return;
    const owns = tab => idleDocument(tab, sessionId) && tab.contentEpoch === contentEpoch && sameLeaseIdentity(tab.activeRequest, lease)
      && sameLeaseIdentity(tab.tabObservation.activeRequest, lease)
      && (!tab.activeRequest.submittedUserTurnKey || tab.activeRequest.submittedUserTurnKey === key)
      && (!tab.tabObservation.turn?.userKey || tab.tabObservation.turn.userKey === key)
      && !turnManager.isTurnTracked(requestId);
    if (!owns(current(clientId))) return;

    // A reloaded executor can have neither anchor. An idle composer alone
    // cannot distinguish a finished answer from a still-hydrating chat.
    const history = await read(clientId, sessionId);
    const reply = completedReply(history, sessionId, key);
    const tab = current(clientId);
    if (!reply || !owns(tab) || (tab.tabObservation.turn?.messageId && tab.tabObservation.turn.messageId !== reply.id)) return;
    if (history.partial && !history.sourceRequestActive) return;
    check.dispatched = true;
    const release = await bridge.releaseStaleRequestLease({ clientId, requestId, leaseId, ownerServerInstanceId, responseEpoch });
    if (release.status === 'rejected') check.dispatched = false;
    if (release.status !== 'confirmed' || turn.status !== 'running') return;

    check.confirmed = { threadId: thread.id, key, replyId: reply.id };
    await recover(clientId, check);
  }

  return async function onActivity({ client, payload }) {
    if (payload?.type !== 'tab.observation' || checking.has(client.id)) return;
    const { id, activeRequest: lease, contentEpoch, serverInstanceId } = client;
    const sessionId = client.session?.id;
    const previous = lastCheck.get(id);
    if (!lease && !previous) return;
    if (!isConcreteChatSessionId(sessionId) || !idleDocument(client, sessionId)) return;
    const stableSince = client.tabObservation.stableSince;
    let check;
    if (!lease) {
      // Only a read may repeat if the post-release history was unavailable.
      if (!previous?.confirmed || previous.sessionId !== sessionId || previous.contentEpoch !== contentEpoch) {
        lastCheck.delete(id);
        return;
      }
      if (previous.nextRead > Date.now()) return;
      check = previous;
    } else {
      if (!serverInstanceId || lease.ownerServerInstanceId === serverInstanceId
        || !sameLeaseIdentity(lease, client.tabObservation.activeRequest) || turnManager.isTurnTracked(lease.requestId)) return;
      if (sameLeaseIdentity(previous?.lease, lease) && (previous.dispatched
        || (previous.contentEpoch === contentEpoch && previous.sessionId === sessionId
          && previous.stableSince === stableSince && previous.nextRead > Date.now()))) return;
      check = { lease, sessionId, contentEpoch, stableSince };
    }
    check.nextRead = Date.now() + 30_000;
    checking.add(id);
    lastCheck.set(id, check);
    try {
      if (lease) await reconcile(id, check);
      else await recover(id, check);
    } catch (error) {
      eventBus?.emitDebug({ type: 'turn.restart_reconciliation.failed', requestId: check.lease.requestId,
        data: { clientId: client.id, code: error.code || 'RECONCILIATION_FAILED' } });
    } finally {
      checking.delete(client.id);
    }
  };
}
