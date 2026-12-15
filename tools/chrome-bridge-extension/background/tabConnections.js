import { createRuntimeEpoch } from './stateV6.js';
import { isProtocol5Envelope } from './protocolV5.js';
import { TabOperationPriority } from './tabOperationQueue.js';
import { serverEnvelopeQueueOptions } from './operationPriorityPolicy.js';
import { handleServerEnvelope } from './serverEnvelopeRouter.js';
import { checkBridgeAuth } from './authPreflight.js';
import { socketAlive } from './connectionWatchdog.js';
import { tabScopedClientId } from '../shared/tabClientIdentity.js';

function wsUrl(serverUrl, token) {
  const base = String(serverUrl || 'http://127.0.0.1:8080').replace(/\/$/, '').replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
  const url = new URL('/extension/ws', base);
  if (token) url.searchParams.set('token', token);
  url.searchParams.set('runtime', 'extension');
  return url.toString();
}

// A document owns a port. A port can outlive several consecutive WebSockets.
// Check the concrete socket again when queued work actually runs.
export function createTabConnections({
  connections, backgroundEpoch, backgroundState, tabOperations, safeBridgeServerUrl, readLaunchedTab,
  restoreDownloadCapturesForPort, post, sendProtocolMessage, createEnvelopeDraft, flushCriticalOutbox,
  handleTransportAck, scheduleReleaseDeadline,
}) {
  function closeConnection(port, reason = 'reconnect') {
    const state = connections.get(port);
    if (!state) return;
    state.closed = true;
    clearTimeout(state.reconnectTimer);
    clearTimeout(state.handshakeTimer);
    if (reason !== 'tab-removed' && state.attached) recordDisconnect(state);
    try { state.ws?.close?.(1000, reason); } catch {}
    connections.delete(port);
  }

  function recordDisconnect(state) {
    // The store serializes this before the next attach, even for the same document.
    void backgroundState.transition(state.tabId, {
      type: 'transport.disconnected', contentEpoch: state.contentEpoch,
    }).catch(() => {});
  }

  function connectWebSocket(port, config) {
    const tabId = port?.sender?.tab?.id ?? null;
    for (const [previous, connection] of connections) {
      if (previous === port || (Number.isInteger(tabId) && tabId === connection.tabId)) closeConnection(previous, 'replace');
    }
    const contentClientId = String(config.clientId || '');
    const state = {
      port,
      serverUrl: safeBridgeServerUrl(config.serverUrl) || 'http://127.0.0.1:8080',
      token: String(config.token || ''),
      clientId: tabScopedClientId(contentClientId, tabId),
      contentClientId,
      reconnectTimer: null,
      ws: null,
      closed: false,
      tabId,
      contentEpoch: String(config.page?.contentEpoch || ''),
      attached: false,
      opening: false,
      protocolReady: false, preHelloPayloads: [],
      launchMetaPromise: readLaunchedTab(port?.sender?.tab?.id ?? null),
    };
    connections.set(port, state);
    void openConnection(state);
  }

  async function openConnection(state) {
    if (state.closed || state.opening || socketAlive(state)) return;
    state.opening = true;
    let auth;
    try {
      if (!state.attached) {
        const outcome = await backgroundState.transition(state.tabId, {
          type: 'content.attached', contentEpoch: state.contentEpoch,
        });
        if (state.closed) return;
        if (!outcome.accepted) throw new Error(`Unable to attach content runtime: ${outcome.reason}`);
        restoreDownloadCapturesForPort(state.port, outcome.state);
        state.attached = true;
      }
      post(state.port, { type: 'extension.status', status: 'checking bridge token', detail: 'Validating BRIDGE_TOKEN before opening WebSocket' });
      auth = await checkBridgeAuth(state);
    } catch (error) {
      if (state.closed) return;
      post(state.port, { type: 'extension.error', message: error.message || String(error) });
      scheduleReconnect(state);
      return;
    } finally {
      state.opening = false;
    }
    if (state.closed) return;
    if (!auth.ok) {
      if (auth.authError) {
        post(state.port, { type: 'extension.auth_error', status: 'auth failed', detail: auth.message, httpStatus: auth.status });
        return;
      }
      post(state.port, { type: 'extension.status', status: auth.offline ? 'server unreachable' : 'bridge auth check failed', detail: `${auth.message}; reconnecting` });
      scheduleReconnect(state);
      return;
    }
    let ws;
    try {
      state.connectionEpoch = createRuntimeEpoch('connection');
      state.loopActivity = null;
      state.protocolReady = false;
      ws = new WebSocket(wsUrl(state.serverUrl, state.token));
      state.ws = ws;
    } catch (err) {
      post(state.port, { type: 'extension.error', message: err.message || String(err) });
      scheduleReconnect(state);
      return;
    }
    const current = () => !state.closed && state.ws === ws;
    function disconnect(detail) {
      if (!current()) return;
      clearTimeout(state.handshakeTimer);
      state.ws = null;
      state.protocolReady = false;
      recordDisconnect(state);
      post(state.port, { type: 'extension.status', status: 'extension disconnected', detail: `${detail}; reconnecting` });
      scheduleReconnect(state);
    }
    function failHandshake(error) {
      if (!current()) return;
      disconnect(error.message || String(error));
      try { ws.close(4000, 'handshake failed'); } catch {}
    }
    state.handshakeTimer = setTimeout(() => {
      if (!state.protocolReady) failHandshake(new Error('Extension handshake timed out'));
    }, 20_000);
    ws.addEventListener('open', () => {
      void tabOperations.run(state.tabId, async () => {
        if (!current()) return;
        const connected = await backgroundState.transition(state.tabId, {
          type: 'transport.connected', connectionEpoch: state.connectionEpoch, contentEpoch: state.contentEpoch,
        });
        if (!connected.accepted) throw new Error(`Unable to persist transport connection: ${connected.reason}`);
        const [launchMeta, runtime] = await Promise.all([state.launchMetaPromise, backgroundState.read(state.tabId)]);
        if (!current()) return;
        post(state.port, {
          type: 'extension.connected',
          serverUrl: state.serverUrl,
          browserTabId: state.tabId,
          launchToken: launchMeta?.launchToken || '',
          requestedUrl: launchMeta?.requestedUrl || '',
          backgroundEpoch,
          contentEpoch: runtime.contentEpoch,
          recovery: {
            lease: runtime.lease,
            effects: runtime.effectOrder.map((id) => runtime.effects[id]).filter(Boolean),
            acknowledgedSequence: runtime.transport.ackCursor,
          },
          health: {
            outbox: { size: runtime.outbox.length, ...runtime.metrics },
            tabQueue: tabOperations.metrics(state.tabId),
          },
        });
      }, { label: 'transport.open', priority: TabOperationPriority.OWNER_INVALIDATION, critical: true }).catch(failHandshake);
    });
    ws.addEventListener('message', (event) => {
      if (!current()) return;
      let envelope = null;
      try { envelope = JSON.parse(String(event.data)); } catch {}
      if (!isProtocol5Envelope(envelope, { direction: 'server_to_extension', requireClientId: true })) {
        failHandshake(new Error('Bridge sent an invalid protocol 5 envelope'));
        return;
      }
      void tabOperations.run(state.tabId, () => current() && handleServerEnvelope({
        state,
        envelope,
        backgroundState,
        sendProtocolMessage,
        createEnvelopeDraft,
        flushCriticalOutbox,
        handleTransportAck,
        scheduleReleaseDeadline,
        post,
      }), serverEnvelopeQueueOptions(envelope)).catch((error) => {
        post(state.port, { type: 'extension.error', message: error.message || String(error) });
      });
    });
    ws.addEventListener('close', (event) => {
      disconnect(`WebSocket closed${event?.code ? ` (${event.code})` : ''}`);
    });
    ws.addEventListener('error', () => {
      if (!current()) return;
      post(state.port, { type: 'extension.status', status: 'extension websocket error', detail: 'WebSocket failed after token preflight; reconnecting' });
    });
  }

  function scheduleReconnect(state) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null;
      void openConnection(state);
    }, 1500);
  }

  return { connectWebSocket, closeConnection, openConnection };
}
