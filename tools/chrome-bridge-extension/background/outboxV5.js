import { MessageType, isCriticalMessageType, makeEnvelope, messageDefinition } from './protocolV5.js';

export function createProtocolOutbox({ backgroundEpoch, backgroundState, post, summarize }) {
  const sendQueues = new Map();
  const retryTimers = new WeakMap();
  const pendingBySocket = new WeakMap();

  // Reserving a sequence and writing to the socket are one ordered operation.
  // This includes retries and download notifications outside the tab queue.
  function enqueueSend(state, operation) {
    const socket = state.ws;
    const previous = sendQueues.get(state.tabId) || Promise.resolve();
    const next = previous.then(() => operation(socket));
    const settled = next.catch(() => {}).finally(() => {
      if (sendQueues.get(state.tabId) === settled) sendQueues.delete(state.tabId);
    });
    sendQueues.set(state.tabId, settled);
    return next;
  }

  function sendDurable(state, socket, envelope) {
    const pending = pendingBySocket.get(socket) || new Map();
    pendingBySocket.set(socket, pending);
    const id = envelope.messageId;
    socket.send(JSON.stringify(envelope));
    // Lost ACKs retry only the stored envelope. A new socket replays immediately.
    const timer = setTimeout(() => {
      pending.delete(id);
      if (!state.closed && state.ws === socket) void flushCriticalOutbox(state);
    }, 15_000);
    timer.unref?.();
    pending.set(id, timer);
  }

  async function handleTransportAck(state, payload, runtime) {
    const id = String(payload.ackMessageId || '');
    if (!runtime.outbox.some(item => item.messageId === id)) return;
    const pending = pendingBySocket.get(state.ws);
    const accepted = payload.accepted !== false || payload.reason === 'duplicate_message';
    const ack = await backgroundState.transition(state.tabId, {
      type: accepted ? 'outbox.acknowledged' : 'transport.ack_rejected',
      messageId: id, sequence: Number(payload.acceptedSequence) || 0,
      reason: String(payload.reason || 'server_rejected'), contentEpoch: state.contentEpoch,
    });
    if (!ack.accepted && ack.reason !== 'outbox_message_missing') throw new Error(`Transport ACK rejected: ${ack.reason}`);
    if (accepted) {
      clearTimeout(pending?.get(id));
      pending?.delete(id);
    } else if (pending?.has(id) && !['canonical_commit_failed', 'stale_sequence'].includes(payload.reason)) {
      // A permanent rejection needs a new handshake before another attempt.
      clearTimeout(pending.get(id));
      pending.set(id, null);
    }
  }

  async function materialize(state, messageType, body, options = {}) {
    const sequenceOutcome = await backgroundState.transition(state.tabId, {
      type: 'transport.outbound.next', contentEpoch: state.contentEpoch || '',
    });
    if (!sequenceOutcome.accepted) throw new Error(`Unable to advance protocol sequence: ${sequenceOutcome.reason}`);
    const runtime = sequenceOutcome.state;
    const envelopeLease = Object.hasOwn(options, 'lease') ? options.lease : runtime.lease;
    return makeEnvelope(messageType, body, {
      clientId: state.clientId,
      tabId: state.tabId,
      backgroundEpoch,
      contentEpoch: runtime.contentEpoch,
      lease: envelopeLease,
    }, runtime.transport.outboundSequence, options);
  }

  function createEnvelopeDraft(state, messageType, body, options = {}) {
    const definition = messageDefinition(messageType);
    if (!definition) throw new Error(`Unsupported protocol messageType: ${messageType}`);
    const envelopeLease = Object.hasOwn(options, 'lease') ? options.lease : options.runtimeLease;
    return makeEnvelope(messageType, body, {
      clientId: state.clientId,
      tabId: state.tabId,
      backgroundEpoch,
      contentEpoch: state.contentEpoch || '',
      lease: envelopeLease || null,
    }, 0, options);
  }

  function sendProtocolMessage(state, messageType, body, options = {}) {
    return enqueueSend(state, socket => sendMessage(state, socket, messageType, body, options));
  }

  async function sendMessage(state, socket, messageType, body, options) {
    const envelope = await materialize(state, messageType, body, options);
    const critical = options.critical === true || isCriticalMessageType(messageType);
    if (critical && options.persisted !== true) {
      const stored = await backgroundState.transition(state.tabId, {
        type: 'outbox.enqueued', envelope, contentEpoch: state.contentEpoch || '',
      });
      if (!stored.accepted) throw new Error(`Unable to persist critical extension message: ${stored.reason}`);
    }
    if (!state.closed && socket === state.ws && socket?.readyState === WebSocket.OPEN
      && (state.protocolReady !== false || messageType === MessageType.TRANSPORT_HELLO)) {
      if (!critical) socket.send(JSON.stringify(envelope));
      else {
        try { sendDurable(state, socket, envelope); }
        catch (error) { scheduleFlushRetry(state, error); }
      }
    } else post(state.port, { type: 'extension.status', status: 'extension queueing', detail: JSON.stringify(summarize(body)) });
    return envelope;
  }

  function replayCriticalOutbox(state) {
    return enqueueSend(state, socket => replay(state, socket));
  }

  async function replay(state, socket) {
    const ready = () => !state.closed && state.protocolReady !== false && state.ws === socket && socket?.readyState === WebSocket.OPEN;
    if (!ready()) return;
    const runtime = await backgroundState.read(state.tabId);
    for (const persisted of runtime.outbox) {
      if (!ready()) return;
      if (pendingBySocket.get(socket)?.has(persisted.messageId)) continue;
      const sequenceOutcome = await backgroundState.transition(state.tabId, {
        type: 'transport.outbound.next', contentEpoch: state.contentEpoch || runtime.contentEpoch || '',
      });
      if (!sequenceOutcome.accepted) throw new Error(`Unable to resequence critical extension message: ${sequenceOutcome.reason}`);
      const current = sequenceOutcome.state;
      const envelope = {
        ...persisted,
        sentAt: Date.now(),
        source: {
          ...persisted.source,
          clientId: state.clientId,
          backgroundEpoch,
          contentEpoch: current.contentEpoch,
          sequence: current.transport.outboundSequence,
        },
      };
      const resequenced = await backgroundState.transition(state.tabId, {
        type: 'outbox.resequenced', envelope, contentEpoch: current.contentEpoch,
      });
      if (!resequenced.accepted) {
        if (resequenced.reason === 'outbox_message_missing') continue;
        throw new Error(`Unable to persist replay sequence: ${resequenced.reason}`);
      }
      if (!ready()) return;
      sendDurable(state, socket, envelope);
    }
  }

  function scheduleFlushRetry(state, error) {
    if (retryTimers.has(state) || state.closed) return;
    post(state.port, {
      type: 'extension.status',
      status: 'extension queueing',
      detail: `Critical outbox flush deferred: ${error?.message || error}`,
      code: String(error?.code || 'CRITICAL_OUTBOX_FLUSH_DEFERRED'),
    });
    const timer = setTimeout(() => {
      retryTimers.delete(state);
      if (!state.closed) void flushCriticalOutbox(state);
    }, 500);
    timer.unref?.();
    retryTimers.set(state, timer);
  }

  async function flushCriticalOutbox(state) {
    try {
      await replayCriticalOutbox(state);
      return { flushed: true };
    } catch (error) {
      scheduleFlushRetry(state, error);
      return {
        flushed: false,
        error: {
          code: String(error?.code || 'CRITICAL_OUTBOX_FLUSH_DEFERRED'),
          message: String(error?.message || error),
        },
      };
    }
  }

  return Object.freeze({ createEnvelopeDraft, replayCriticalOutbox, flushCriticalOutbox, sendProtocolMessage, handleTransportAck });
}
