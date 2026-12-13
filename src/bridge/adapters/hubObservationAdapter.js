import { RequestEventType, createRequestEvent } from '../state/requestEvents.js';

export function activityRequest(client, payload, observation) {
  if (observation && Object.hasOwn(observation, 'activeRequest')) return observation.activeRequest;
  if (payload && Object.hasOwn(payload, 'activeRequest')) return payload.activeRequest;
  return client?.activeRequest || null;
}

export function hubActivityToCanonicalEvent(requestId, clientId, client = {}, payload = {}, at = 0) {
  // Presence can arrive between navigation and the first fresh observation.
  // It proves connectivity, but cannot move the request to another conversation.
  const presence = ['page.changed', 'page.status', 'pong'].includes(payload.type);
  const observation = presence ? null : payload.observation || payload.tabObservation || client?.tabObservation || null;
  const executor = activityRequest(client, payload, observation);
  if (executor?.requestId && executor.requestId !== requestId) return null;
  return createRequestEvent(RequestEventType.HEARTBEAT, requestId, {
    clientId,
    ...(!presence && {
      url: observation?.url || client?.url || payload?.url || '',
      conversationId: observation?.conversationId || client?.session?.id || payload?.session?.id || '',
      generating: observation?.generation?.state === 'active',
    }),
  }, {
    source: 'hub_activity',
    occurredAt: at,
    receivedAt: at,
  });
}
