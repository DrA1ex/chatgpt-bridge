import { MessageType } from './protocolV5.js';
import { TabOperationPriority } from './tabOperationQueue.js';

export function serverEnvelopeQueueOptions(envelope = {}) {
  const type = String(envelope.body?.type || '');
  let priority = TabOperationPriority.REQUEST;
  let critical = false;
  if (envelope.messageType === MessageType.TRANSPORT_ACK || envelope.messageType === MessageType.TRANSPORT_HELLO) {
    priority = TabOperationPriority.OWNER_INVALIDATION;
    critical = true;
  } else if (['request.release', 'prompt.cancel', 'command.cancel'].includes(type)) {
    priority = TabOperationPriority.RELEASE;
    critical = true;
  } else if (['request.resume', 'request.effect.reconcile'].includes(type)
    || (type === 'browser.tab.reload' && Boolean(envelope.request))) {
    priority = TabOperationPriority.RECONCILE;
    critical = true;
  } else if (type === 'extension.reload') {
    priority = TabOperationPriority.MAINTENANCE;
  }
  return {
    label: `server:${envelope.messageType}:${type || 'unknown'}`,
    priority,
    critical,
    serialGroup: 'server',
    order: Number(envelope.source?.sequence) || 0,
    meta: {
      type,
      requestId: String(envelope.request?.requestId || ''),
      commandId: String(envelope.commandId || envelope.body?.commandId || ''),
    },
  };
}

export function contentMessageQueueOptions(message = {}) {
  const type = String(message.type || '');
  let priority = TabOperationPriority.REQUEST;
  let critical = false;
  if (type === 'bridge.connect') {
    priority = TabOperationPriority.OWNER_INVALIDATION;
    critical = true;
  } else if ([
    'bridge.effect.begin',
    'bridge.effect.settle',
    'bridge.effect.reconcile_result',
    'bridge.release.cleanup_settled',
    'bridge.payload',
  ].includes(type)) {
    priority = type === 'bridge.release.cleanup_settled'
      ? TabOperationPriority.RELEASE
      : TabOperationPriority.RECONCILE;
    // Replaceable observations must not consume slots reserved for release and recovery.
    critical = type !== 'bridge.payload' || !['tab.observation', 'diagnostic', 'page.status', 'page.changed', 'pong'].includes(message.payload?.type);
  } else if (type === 'bridge.extension.reload' || type === 'bridge.tab.reload') {
    priority = TabOperationPriority.MAINTENANCE;
  } else if (type.includes('.cancel') || type.includes('.release')) {
    priority = TabOperationPriority.RELEASE;
    critical = true;
  }
  return {
    label: `content:${type || 'unknown'}`,
    priority,
    critical,
    serialGroup: 'content',
    meta: { type, requestId: String(message.browserRequestId || message.requestId || '') },
  };
}
