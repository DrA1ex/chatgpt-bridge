import { CommandStatus, LeaseStatus } from './stateV6Core.js';

const UI_PICKER_READS = new Set(['models.list', 'efforts.list']);

function projectTabActivity(runtime, connection) {
  const lease = runtime.lease;
  // Older persisted runtimes may have marked a quarantined lease as reconciling.
  if (lease?.status === LeaseStatus.QUARANTINED || (lease?.status === LeaseStatus.RECONCILING && lease.quarantinedAt)) {
    return { phase: LeaseStatus.QUARANTINED };
  }
  const loop = connection.loopActivity;
  const leased = lease?.leaseId && lease.status !== LeaseStatus.IDLE;
  if (loop && connection.loopExpiresAt > Date.now() && (!leased || lease.requestId === loop.turnId)) {
    return { key: `loop:${loop.id}`, phase: leased ? lease.status : 'loop', loop };
  }
  if (leased) {
    return { key: `lease:${lease.leaseId}`, phase: lease.status };
  }
  const command = Object.values(runtime.commands || {}).find((entry) =>
    entry.scope === 'standalone' && (entry.operation === 'write' || UI_PICKER_READS.has(entry.commandType))
    && !entry.commandType.startsWith('browser.tab.')
    && entry.status === CommandStatus.DISPATCHED && entry.dispatchedContentEpoch === runtime.contentEpoch);
  return command ? { key: `command:${command.commandId}`, phase: 'updating' } : null;
}

function isLiveDocument(connection, runtime) {
  return connection && !connection.closed && connection.ws?.readyState === WebSocket.OPEN
    && runtime.contentEpoch === connection.contentEpoch && runtime.transport.connectionEpoch === connection.connectionEpoch;
}

export async function readTabActivity({ connections, backgroundState }, port) {
  const connection = connections.get(port);
  if (!connection) return null;
  const runtime = await backgroundState.read(connection.tabId);
  return isLiveDocument(connection, runtime) ? projectTabActivity(runtime, connection) : null;
}

export function applyLoopActivity(connection, runtime, payload, post) {
  if (!isLiveDocument(connection, runtime)) return;
  connection.loopActivity = payload.loop;
  connection.loopExpiresAt = Date.now() + payload.validForMs;
  post(connection.port, { type: 'extension.tab_activity', activity: projectTabActivity(runtime, connection) });
}

export function publishTabActivity(connections, post, current, previous, event) {
  // Most commits acknowledge transport traffic and cannot change input ownership.
  if (current.lease === previous.lease && !String(event.type).startsWith('command.')) return;
  for (const [port, connection] of connections) {
    if (connection.tabId === current.tabId && isLiveDocument(connection, current)) {
      const next = projectTabActivity(current, connection);
      const before = projectTabActivity(previous, connection);
      if (next?.key === before?.key && next?.phase === before?.phase) continue;
      post(port, { type: 'extension.tab_activity', activity: next });
    }
  }
}
