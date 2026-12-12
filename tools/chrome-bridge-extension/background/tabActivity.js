import { CommandStatus, LeaseStatus } from './stateV6Core.js';

const UI_PICKER_READS = new Set(['models.list', 'efforts.list']);

function projectTabActivity(runtime) {
  const lease = runtime.lease;
  // Document attachment changes the status to reconciling even before cleanup has been recovered.
  if (lease?.status === LeaseStatus.QUARANTINED || (lease?.status === LeaseStatus.RECONCILING && lease.quarantinedAt)) {
    return { phase: LeaseStatus.QUARANTINED };
  }
  if (lease?.leaseId && lease.status !== LeaseStatus.IDLE) {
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
  return isLiveDocument(connection, runtime) ? projectTabActivity(runtime) : null;
}

export function publishTabActivity(connections, post, current, previous, event) {
  // Most commits acknowledge transport traffic and cannot change input ownership.
  if (current.lease === previous.lease && !String(event.type).startsWith('command.')) return;
  const next = projectTabActivity(current);
  const before = projectTabActivity(previous);
  if (next?.key === before?.key && next?.phase === before?.phase) return;
  for (const [port, connection] of connections) {
    if (connection.tabId === current.tabId && isLiveDocument(connection, current)) {
      post(port, { type: 'extension.tab_activity', activity: next });
    }
  }
}
