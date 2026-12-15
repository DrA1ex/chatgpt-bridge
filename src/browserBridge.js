import fs from 'node:fs';
import path from 'node:path';
import { ArtifactRegistry, publishArtifactSettlement } from './bridge/artifacts/artifactRegistry.js';
import { CHATGPT_LIBRARY_REFERENCE, readLibraryFileReference, withAttachmentIntegrity } from './bridge/attachmentTransport.js';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { makeRequestId } from './protocol.js';
import { safeBridgeServerUrl } from './browserLaunch.js';
import { openExternalBrowserUrl } from './bridge/externalBrowser.js';
import {
  compactRequestState,
  makeEvent,
} from './bridge/requestState.js';
import { GenerationState, RequestEffectType, SubmissionState } from './bridge/state/requestEvents.js';
import { BridgeOperations } from './bridge/coordinator/bridgeOperations.js';
import { RequestLifecycleCoordinator } from './bridge/coordinator/requestLifecycleCoordinator.js';
import { BridgeClientEventRouter } from './bridge/coordinator/bridgeClientEventRouter.js';
import { BrowserClientCoordinator } from './bridge/coordinator/browserClientCoordinator.js';
import { ObservedTurnJournal } from './bridge/observedTurns/observedTurnJournal.js';
import { BridgeCommandRegistry } from './bridge/coordinator/bridgeCommandRegistry.js';
import { BrowserOperationLimiter, browserOperation, normalizeBrowserRateLimits } from './bridge/browserOperationLimiter.js';
import { RequestSubmissionCoordinator } from './bridge/coordinator/requestSubmissionCoordinator.js';
import { RequestControlCoordinator } from './bridge/coordinator/requestControlCoordinator.js';
import { StaleRequestReleaseCoordinator } from './bridge/coordinator/staleRequestReleaseCoordinator.js';
import { PassivePromptService } from './bridge/passivePromptService.js';
import { compareVersions, LIBRARY_FILE_LIST_MIN_CONTENT_VERSION, LIBRARY_FILE_RESOLVE_MIN_CONTENT_VERSION } from './extensionCompatibility.js';

export { browserLaunchUrl } from './browserLaunch.js';
export { openExternalBrowserUrl } from './bridge/externalBrowser.js';
export {
  removeCapturedBrowserDownload,
  resolveBrowserDownloadedPath,
} from './bridge/browserDownloads.js';

export class BrowserBridge {
  #hub;
  #fileStore;
  #eventBus;
  #pending = new Map();
  #artifacts;
  #observedTurnJournal = new ObservedTurnJournal({ limit: 200 });
  #lifecycle;
  #browserClients;
  #clientEvents;
  #operations;
  #commandRegistry;
  #browserLimits;
  #defaultBrowserRateLimits;
  #rateLimitsFile = '';
  #submission;
  #controls;
  #staleRequestRelease;
  #passivePrompts;
  #runtimeOptions;
  #serverInstanceId;

  constructor(hub, fileStore = null, eventBus = null, runtimeOptions = {}) {
    this.#hub = hub;
    this.#serverInstanceId = String(runtimeOptions.serverInstanceId || hub?.serverInstanceId || randomUUID());
    this.#fileStore = fileStore;
    this.#eventBus = eventBus;
    this.#runtimeOptions = {
      autoOpenTab: typeof runtimeOptions.autoOpenTab === 'boolean' ? runtimeOptions.autoOpenTab : config.autoOpenTab,
      autoOpenTabTimeoutMs: Math.max(5_000, Number(runtimeOptions.autoOpenTabTimeoutMs) || config.autoOpenTabTimeoutMs),
      autoOpenTabBootstrapWaitMs: Math.max(0, Number(runtimeOptions.autoOpenTabBootstrapWaitMs ?? config.autoOpenTabBootstrapWaitMs) || 0),
      passivePromptReviewAfterMs: Math.max(1_000, Number(runtimeOptions.passivePromptReviewAfterMs ?? config.passivePromptReviewAfterMs) || config.passivePromptReviewAfterMs),
      passivePromptNow: typeof runtimeOptions.passivePromptNow === 'function' ? runtimeOptions.passivePromptNow : () => Date.now(),
      openExternalUrl: typeof runtimeOptions.openExternalUrl === 'function' ? runtimeOptions.openExternalUrl : openExternalBrowserUrl,
      publicBaseUrl: safeBridgeServerUrl(runtimeOptions.publicBaseUrl || config.publicBaseUrl),
    };
    this.#defaultBrowserRateLimits = runtimeOptions.browserRateLimits || config.browserRateLimits;
    this.#rateLimitsFile = runtimeOptions.browserRateLimits
      ? ''
      : path.join(runtimeOptions.dataDir || config.dataDir, 'browser-rate-limits.json');
    let initialLimits = this.#defaultBrowserRateLimits;
    if (this.#rateLimitsFile) {
      try {
        if (fs.existsSync(this.#rateLimitsFile)) {
          initialLimits = normalizeBrowserRateLimits(JSON.parse(fs.readFileSync(this.#rateLimitsFile, 'utf8')), this.#defaultBrowserRateLimits);
        }
      } catch {
        initialLimits = this.#defaultBrowserRateLimits;
      }
    }
    this.#browserLimits = new BrowserOperationLimiter({
      limits: initialLimits,
      notify: (data) => this.#eventBus?.emitUser({ type: 'browser.rate_limit', requestId: data.requestId, data }),
    });
    this.#commandRegistry = new BridgeCommandRegistry({ hub: this.#hub, eventBus: this.#eventBus, limiter: this.#browserLimits });
    this.#artifacts = new ArtifactRegistry({
      capture: (id) => this.#operations.fetchArtifact(id),
      onSettled: (artifact) => publishArtifactSettlement(artifact, {
        pending: this.#pending, lifecycle: this.#lifecycle, eventBus: this.#eventBus,
      }),
    });
    this.#operations = new BridgeOperations({
      sendCommand: async (type, data, options) => await this.#sendCommand(type, data, options),
      fileStore: this.#fileStore,
      eventBus: this.#eventBus,
      artifacts: this.#artifacts,
      historyArtifactClient: (sessionId, requested) => this.#historyArtifactClient(sessionId, requested),
    });
    this.#passivePrompts = new PassivePromptService({
      operations: this.#operations,
      metadataStore: runtimeOptions.metadataStore || null,
      now: this.#runtimeOptions.passivePromptNow,
      reviewAfterMs: this.#runtimeOptions.passivePromptReviewAfterMs,
    });
    this.#lifecycle = new RequestLifecycleCoordinator({
      hub: this.#hub,
      pending: this.#pending,
      artifacts: this.#artifacts,
      eventBus: this.#eventBus,
      sendCommand: async (type, data, options) => await this.#sendCommand(type, data, options),
      resumePrompt: (sourceClientId, payload, options) => this.#dispatchPromptStep(sourceClientId, payload, options),
    });
    this.#browserClients = new BrowserClientCoordinator({
      hub: this.#hub,
      pending: this.#pending,
      lifecycle: this.#lifecycle,
      runtimeOptions: this.#runtimeOptions,
      sendCommand: async (type, data, options) => await this.#sendCommand(type, data, options),
      releaseCoordinator: this.#commandRegistry,
      recoverStaleLease: (identity) => this.#staleRequestRelease.releaseStaleRequestLease(identity),
    });
    this.#staleRequestRelease = new StaleRequestReleaseCoordinator({
      activeRequestCandidates: () => this.#browserClients.activeRequestCandidates(),
      serverInstanceId: this.#serverInstanceId,
      pending: this.#pending,
      isReleasePending: (clientId) => this.#commandRegistry.isReleasePending(clientId),
      getCanonicalRequestState: (requestId) => this.#lifecycle.getState(requestId),
      sendCommand: async (type, data, options) => await this.#sendCommand(type, data, options),
      observationFreshnessMs: config.clientStaleMs,
    });
    this.#submission = new RequestSubmissionCoordinator({
      pending: this.#pending,
      lifecycle: this.#lifecycle,
      browserClients: this.#browserClients,
      eventBus: this.#eventBus,
      hub: this.#hub,
      serverInstanceId: this.#serverInstanceId,
      sendCommand: async (type, data, options) => await this.#sendCommand(type, data, options),
      resolveAttachments: async (attachments) => await this.#resolveAttachments(attachments),
      schedulePromptDispatch: (payload, context, dispatch) => this.#browserLimits.schedule(browserOperation('prompt.send', payload), context, dispatch),
    });
    this.#controls = new RequestControlCoordinator({
      pending: this.#pending,
      lifecycle: this.#lifecycle,
      operations: this.#operations,
      sendCommand: async (type, data, options) => await this.#sendCommand(type, data, options),
    });
    this.#clientEvents = new BridgeClientEventRouter({
      pending: this.#pending,
      commands: this.#commandRegistry.commands,
      artifacts: this.#artifacts,
      lifecycle: this.#lifecycle,
      eventBus: this.#eventBus,
      publishObservedTurn: (turn) => this.#publishObservedTurn(turn),
      registerObservedArtifacts: (artifacts, defaults) => this.registerObservedArtifacts(artifacts, defaults),
      handleCommandResponse: (clientId, payload, envelope) => this.#commandRegistry.handleResponse(clientId, payload, envelope),
      sendCommand: async (type, data, options) => await this.#sendCommand(type, data, options),
    });
    const canonicalHandler = async ({ eventName, data }) => {
      if (eventName === 'client.message') return await this.#clientEvents.handleClientMessage(data.clientId, data.payload, data.envelope);
      if (eventName === 'client.activity') return await this.#clientEvents.handleClientActivity(data.clientId, data.client, data.payload, data.envelope);
      return undefined;
    };
    if (typeof this.#hub.setCanonicalMessageHandler === 'function') this.#hub.setCanonicalMessageHandler(canonicalHandler);
    else {
      this.#hub.on?.('client.message', (data) => canonicalHandler({ eventName: 'client.message', data }));
      this.#hub.on?.('client.activity', (data) => canonicalHandler({ eventName: 'client.activity', data }));
    }
    this.#hub.on?.('client.ready', (client) => this.#clientEvents.handleClientReady(client));
    this.#hub.on?.('client.changed', (client) => this.#clientEvents.handleClientChanged(client));
    this.#hub.on?.('client.closed', (client) => this.#lifecycle.handleClientClosed(client));
  }

  get pageUrl() {
    return this.#hub.activeClient?.url || null;
  }

  canAutoOpenPromptTab(options = {}) {
    return this.#browserClients.canAutoOpenPromptTab(options);
  }

  activeRequestCandidates() {
    return this.#browserClients.activeRequestCandidates();
  }

  async releaseStaleRequestLease(input) {
    return await this.#staleRequestRelease.releaseStaleRequestLease(input);
  }

  findActiveRequest(options = {}) {
    return this.#browserClients.findActiveRequest(options);
  }

  async openBrowserTab(options = {}) {
    return await this.#browserClients.openBrowserTab(options);
  }

  async closeBrowserTab(options = {}) {
    return await this.#browserClients.closeBrowserTab(options);
  }

  async closeOwnedBrowserTab(options = {}) { return await this.#browserClients.closeOwnedBrowserTab(options); }

  async reloadExtension(options = {}) {
    return await this.#browserClients.reloadExtension(options);
  }

  async connectBrowser() {
    if (!this.#hub.activeClient) {
      const incompatibleClients = Array.from(this.#hub.clients || []).filter((client) => client.compatible === false || client.compatibility?.compatible === false);
      if (incompatibleClients.length) {
        const details = incompatibleClients.map((client) => `${client.id}: ${client.compatibility?.message || 'extension update required'}`).join('; ');
        throw new Error(`Connected browser extension is incompatible. ${details}`);
      }
      throw new Error('No browser extension client connected. Open ChatGPT with the ChatGPT Bridge extension enabled.');
    }
  }

  health() {
    const active = this.#hub.activeClient;
    const clients = Array.from(this.#hub.clients || []).map((client) => {
      const releasePending = this.#commandRegistry.isReleasePending(client.id);
      return {
        ...client,
        releasePending,
        releaseState: client.quarantined ? 'quarantined' : releasePending ? 'pending' : 'idle',
      };
    });
    return {
      ok: Boolean(active),
      transport: active ? `${active.runtime === 'extension' || active.transport === 'extension' ? 'extension' : 'browser'}:${active.transport || 'unknown'}` : 'extension:disconnected',
      clients,
      activeClient: active ? clients.find((client) => client.id === active.id) : null,
      selectedClientId: this.#hub.selectedClientId,
      needsSelection: this.#hub.needsSelection,
      pendingRequests: this.#pending.size,
      pendingCommands: this.#commandRegistry.size,
      browserRateLimits: this.browserRateLimits(),
      artifacts: this.#artifacts.size,
      activeRequests: this.requestDiagnostics(),
      canonicalRequestState: {
        enabled: true,
        tracked: this.#lifecycle.trackedCount(),
        authoritativeLifecycle: true,
        extensionProtocol: 'v5-only',
        scheduledDeadlines: this.#lifecycle.deadlines().length,
      },
      serverInstanceId: this.#serverInstanceId,
      autoOpenTab: Boolean(this.#runtimeOptions.autoOpenTab),
    };
  }

  browserRateLimits() { return this.#browserLimits.status(); }

  updateBrowserRateLimits(params = {}) {
    const reset = params?.reset === true;
    const status = this.#browserLimits.updateLimits(reset ? this.#defaultBrowserRateLimits : params);
    if (this.#rateLimitsFile) {
      try {
        if (reset) {
          fs.rmSync(this.#rateLimitsFile, { force: true });
        } else {
          fs.mkdirSync(path.dirname(this.#rateLimitsFile), { recursive: true });
          const payload = {
            read: { perSecond: status.read.second.limit, perMinute: status.read.minute.limit },
            write: { perSecond: status.write.second.limit, perMinute: status.write.minute.limit },
            maxWaitMs: status.maxWaitMs,
          };
          fs.writeFileSync(this.#rateLimitsFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        }
      } catch {}
    }
    return status;
  }

  requestDiagnostics() {
    return Array.from(this.#pending.values()).map((state) => {
      const canonicalState = this.#lifecycle.snapshot(state.requestId);
      const observationData = canonicalState?.lastObservation?.data || null;
      const observation = observationData?.observation || null;
      const activeRequest = observation?.activeRequest || null;
      return {
        ...compactRequestState(state, canonicalState),
        phase: canonicalState?.displayPhase || canonicalState?.lifecycle || state.progress?.phase || 'unknown',
        sourceUrl: canonicalState?.source?.url || state.progress?.url || '',
        sourceSession: canonicalState?.source?.conversationId
          ? { id: canonicalState.source.conversationId }
          : state.progress?.session || state.session || null,
        submittedUserTurnKey: String(activeRequest?.submittedUserTurnKey || canonicalState?.response?.userTurnKey || ''),
        submittedUserTurnIndex: Number(activeRequest?.submittedUserTurnIndex ?? -1),
        assistantTurnKey: String(observationData?.turnKey || activeRequest?.assistantTurnKey || ''),
        assistantTurnIndex: Number(observationData?.turnIndex ?? activeRequest?.assistantTurnIndex ?? -1),
        currentGenerationActive: canonicalState?.generation === 'active',
        canonicalState,
        canonicalDeadlines: this.#lifecycle.deadlines(state.requestId),
      };
    });
  }

  requestStateDiagnostics(requestId = '') {
    return this.#lifecycle.diagnostics(requestId);
  }

  turnActivity(requestId) {
    const state = this.#lifecycle.getState(requestId);
    const pending = this.#pending.get(requestId);
    const upload = state?.effect?.browser;
    const total = upload?.activeType === 'attachments.upload'
      ? pending?.promptPayload?.attachments?.filter(file => !file.libraryReference).length : 0;
    const progress = pending?.attachmentUpload;
    const activeProgress = progress?.at >= upload?.startedAt ? progress : null;
    return {
      submitted: state?.submission === SubmissionState.SUBMITTED,
      generating: state?.generation === GenerationState.ACTIVE,
      ...(total ? {
        attachmentUpload: {
          total,
          ready: activeProgress ? Math.max(0, Math.min(total, activeProgress.ready)) : null,
          ...(activeProgress?.percent != null ? { percent: Math.max(0, Math.min(100, Math.round(activeProgress.percent))) } : {}),
        },
      } : {}),
    };
  }

  async requestForcedSnapshot(requestId, options = {}) {
    const state = this.#pending.get(String(requestId || ''));
    if (!state) throw new Error(`No pending request for forced snapshot: ${requestId}`);
    return await this.#lifecycle.runRequestEffect(state, {
      id: `${state.requestId}:manual-snapshot:${randomUUID()}`,
      type: RequestEffectType.RESPONSE_SNAPSHOT,
      data: { reason: options.reason || 'manual_forced_snapshot', manual: true },
      execute: async () => await this.#lifecycle.requestForcedSnapshotForState(
        state,
        options.reason || 'manual_forced_snapshot',
        { manual: true, force: true },
      ),
    });
  }


  async steerRequest(requestId, message, options = {}) {
    return await this.#controls.steerRequest(requestId, message, options);
  }

  selectClient(clientId) {
    return this.#hub.selectClient(clientId);
  }

  async identifyBrowserTab(clientId = '', options = {}) {
    const sourceClientId = String(clientId || options.sourceClientId || this.#hub.activeClient?.id || '').trim();
    if (!sourceClientId) throw new Error('No active browser tab is available to identify');
    return await this.#operations.identifyBrowserTab({ ...options, sourceClientId });
  }

  clearSelectedClient() {
    this.#hub.clearSelectedClient();
  }

  dropClient(clientId) {
    return this.#hub.dropClient(clientId);
  }

  setClientQuarantineForE2E(clientId, options = {}) {
    return this.#hub.setClientQuarantineForE2E(clientId, options);
  }


  debugEvents() {
    return this.#hub.debugEvents;
  }

  onClientLifecycle(handler) {
    if (typeof handler !== 'function') return () => {};
    const events = ['client.ready', 'client.changed', 'client.closed'];
    for (const event of events) this.#hub.on(event, handler);
    return () => {
      for (const event of events) this.#hub.off(event, handler);
    };
  }


  validateBridgeToken(token) {
    return this.#hub.validateToken(token);
  }

  isLocalRequest(req) {
    return this.#hub.isLocalRequest(req);
  }

  listKnownArtifacts() {
    return Array.from(this.#artifacts.values());
  }

  cancelActive(reason = 'Cancelled by user') {
    const pending = Array.from(this.#pending.values());
    for (const state of pending) {
      this.#lifecycle.cancelState(state, reason);
    }
    return pending.length;
  }

  cancelRequest(requestId, reason = 'Cancelled by client') {
    const state = this.#pending.get(String(requestId || ''));
    if (!state) return false;
    this.#lifecycle.cancelState(state, reason);
    return true;
  }


  async resumeActiveRequest(callbacks = {}, options = {}) {
    return await this.#submission.resumeActiveRequest(callbacks, options);
  }

  async sendToChatGPT(message, callbacks = {}, options = {}) {
    return await this.#submission.sendToChatGPT(message, callbacks, options);
  }

  updateLoopActivity(loopId, activity) {
    this.#hub.updateLoopActivity?.(loopId, activity);
  }

  async sendRequest(request, callbacks = {}, options = {}) {
    return await this.#submission.sendRequest(request, callbacks, options);
  }

  async deleteSession(sessionId, expectedUrl, options = {}) {
    return await this.#operations.deleteSession(sessionId, expectedUrl, options);
  }

  async listSessions(options = {}) {
    return await this.#operations.listSessions(options);
  }

  async newSession(options = {}) {
    return await this.#operations.newSession(options);
  }

  async selectSession(sessionId, options = {}) {
    return await this.#operations.selectSession(sessionId, options);
  }

  async listModels(options = {}) {
    return await this.#operations.listModels(options);
  }

  async listEfforts(options = {}) {
    return await this.#operations.listEfforts(options);
  }

  async applyIntelligence(values = {}, options = {}) {
    return await this.#operations.applyIntelligence(values, options);
  }

  async clearComposerAttachments(options = {}) {
    return await this.#operations.clearComposerAttachments(options);
  }

  async readConversationHistory(sessionId, options = {}) {
    return await this.#operations.readConversationHistory(sessionId, options);
  }

  async resolveLibraryFile(libraryId, { accountId, sourceClientId } = {}) {
    const file = await this.#sendLibraryCommand('library.file.resolve', { libraryId, accountId }, sourceClientId, LIBRARY_FILE_RESOLVE_MIN_CONTENT_VERSION);
    if (file.type !== 'library.file.resolved' || file.libraryId !== libraryId) throw new Error('ChatGPT did not return the requested Library file');
    return file;
  }

  async listLibraryFiles({ query = '', cursor = '', sourceClientId } = {}) {
    const result = await this.#sendLibraryCommand('library.files.list', { query, cursor }, sourceClientId, LIBRARY_FILE_LIST_MIN_CONTENT_VERSION);
    if (result.type !== 'library.files.listed' || !Array.isArray(result.items)) throw new Error('ChatGPT did not return a Library listing');
    return result;
  }

  async #sendLibraryCommand(type, body, sourceClientId = this.#hub.activeClient?.id, minimumVersion) {
    const validateDispatch = id => {
      const client = this.#hub.clients?.find(candidate => candidate.id === id);
      if (!client || !client.ready || client.quarantined) throw new Error('Connect a ChatGPT tab to use its Library');
      if ((compareVersions(client.clientVersion, minimumVersion) ?? -1) < 0) {
        throw new Error('Update the Chrome extension and reload the ChatGPT tab to use this Library feature');
      }
    };
    validateDispatch(sourceClientId);
    return await this.#sendCommand(type, body, { sourceClientId, timeoutMs: 15_000, validateDispatch });
  }

  async regenerateResponse(target, options) {
    return await this.#operations.regenerateResponse(target, options);
  }

  async editUserMessage(target, options) {
    return await this.#operations.editUserMessage(target, options);
  }

  async readConversationVersion(target, options) {
    return await this.#operations.readConversationVersion(target, options);
  }

  async recoverResponses(options = {}) {
    return await this.#operations.recoverResponses(options);
  }

  async recoverLatestResponse(options = {}) {
    return await this.#operations.recoverLatestResponse(options);
  }

  async recoverResponseByTurnKey(options = {}) {
    return await this.#operations.recoverResponseByTurnKey(options);
  }

  async fetchArtifact(artifactId, options = {}) {
    return await this.#operations.fetchArtifact(artifactId, options);
  }

  onObservedTurn(listener) { return this.#observedTurnJournal.onTurn(listener); }

  onObservedTurnEnvelope(listener) { return this.#observedTurnJournal.onEnvelope(listener); }

  listObservedTurns(options = {}) { return this.#observedTurnJournal.list(options); }

  observedTurnStreamState(options = {}) { return { ...this.#observedTurnJournal.classifyCursor(options), serverInstanceId: this.#serverInstanceId }; }

  registerObservedArtifacts(artifacts = [], metadata = {}) {
    return this.#operations.registerObservedArtifacts(artifacts, metadata);
  }

  async submitPassivePrompt(options = {}) {
    return await this.#passivePrompts.submit(options);
  }

  async getPassivePromptStatus(requestId = '') {
    return await this.#passivePrompts.status(requestId);
  }

  async reconcilePassivePrompt(requestId = '', options = {}) {
    return await this.#passivePrompts.reconcileOwnerNotSent(requestId, options);
  }

  async reloadBrowserTab(options = {}) {
    return await this.#controls.reloadBrowserTab(options);
  }

  async capturePageLayout(options = {}) {
    const sourceClientId = String(options.sourceClientId || options.clientId || '').trim();
    const active = sourceClientId ? this.findActiveRequest({ sourceClientId }) : null;
    return await this.#operations.capturePageLayout({
      ...options,
      sourceClientId,
      requestId: String(options.requestId || active?.activeRequest?.requestId || ''),
    });
  }

  async close({ cancelPending = true } = {}) {
    if (cancelPending) {
      for (const state of this.#pending.values()) {
        this.#lifecycle.cancelState(state, 'Bridge shutting down');
      }
    }
    this.#pending.clear();
    this.#lifecycle.close();

    this.#commandRegistry.close('Bridge shutting down');
  }

  #publishObservedTurn(turn = {}) {
    if (turn.artifacts?.some((artifact) => artifact.phase === 'MATERIALIZING')) {
      // Do not await on the inbound Protocol 5 queue: capture results use it too.
      void this.#artifacts.settled(turn.artifacts).then((artifacts) => this.#publishObservedTurn({ ...turn, artifacts }));
      return null;
    }
    const envelope = this.#observedTurnJournal.publish(turn);
    this.#eventBus?.emitDebug?.({
      type: 'watch.turn.journaled',
      data: { streamEpoch: envelope.streamEpoch, sequence: envelope.sequence, turnKey: envelope.turn?.turnKey || '' },
    });
    return envelope;
  }

  async #resolveAttachments(rawAttachments) {
    const result = [];
    for (const raw of rawAttachments) {
      if (!raw) continue;
      if (typeof raw === 'string') {
        if (!this.#fileStore) throw new Error('FileStore is not configured');
        result.push(await this.#readAttachmentForTransport(raw));
        continue;
      }

      if (typeof raw === 'object') {
        const fileId = raw.fileId || raw.id;
        if (fileId && !raw.contentBase64 && !raw.content && this.#fileStore) {
          result.push(await this.#readAttachmentForTransport(fileId));
          continue;
        }
        if (raw.url && !raw.contentBase64 && !raw.content) {
          result.push({ id: raw.id || raw.fileId || `url_${makeRequestId()}`, name: raw.name || 'attachment',
            mime: raw.mime || raw.type || 'application/octet-stream',
            ...(raw.size === undefined ? {} : { size: raw.size }),
            sha256: raw.sha256 || '',
            url: raw.url,
          });
          continue;
        }
        if (raw.contentBase64 || raw.content) {
          result.push({
            id: raw.id || raw.fileId || `inline_${makeRequestId()}`,
            name: raw.name || 'attachment',
            mime: raw.mime || raw.type || 'application/octet-stream',
            contentBase64: raw.contentBase64 || Buffer.from(String(raw.content || ''), 'utf8').toString('base64'),
          });
        }
      }
    }
    return result.map(withAttachmentIntegrity);
  }

  async #readAttachmentForTransport(fileId) {
    const record = await this.#fileStore.get(fileId);
    if (!record) throw new Error(`File not found: ${fileId}`);
    if (record.source?.type === CHATGPT_LIBRARY_REFERENCE) {
      const { href } = readLibraryFileReference(record.source.href);
      return { id: record.id, name: record.name, mime: record.mime, libraryReference: href };
    }
    if (config.attachmentTransport === 'base64') return await this.#fileStore.readForTransport(fileId);
    const url = new URL(`/extension/files/${encodeURIComponent(fileId)}/download`, this.#runtimeOptions.publicBaseUrl);
    return { id: record.id, name: record.name,
      mime: record.mime || 'application/octet-stream',
      size: record.size,
      sha256: record.sha256,
      url: url.toString(),
    };
  }

  #sendCommand(type, payload = {}, options = {}) {
    if (type === 'prompt.steer') {
      const requestSignal = this.#pending.get(options.request?.requestId)?.dispatchAbort?.signal;
      const dispatchSignal = requestSignal && options.signal ? AbortSignal.any([requestSignal, options.signal]) : requestSignal || options.signal;
      return this.#commandRegistry.send(type, payload, {
        ...options, dispatchSignal,
        validateDispatch: (sourceClientId) => {
          const canonical = this.#assertCurrentDispatch(sourceClientId, options.request);
          if (canonical.generation !== GenerationState.ACTIVE) throw new Error('ChatGPT finished generating before the steer could be sent');
        },
      });
    }
    return this.#commandRegistry.send(type, payload, options);
  }

  #assertCurrentDispatch(sourceClientId, request) {
    const state = this.#pending.get(request?.requestId);
    const canonical = state && this.#lifecycle.getState(state.requestId);
    const current = state && this.#lifecycle.requestIdentity(state);
    if (!canonical || canonical.terminal || state.dispatchAbort?.signal.aborted || state.clientId !== sourceClientId
      || current?.leaseId !== request.leaseId || current?.ownerServerInstanceId !== request.ownerServerInstanceId
      || current?.responseEpoch !== request.responseEpoch || this.#commandRegistry.isReleasePending(sourceClientId)) {
      throw Object.assign(new Error('Browser request ownership changed before dispatch'), { code: 'BROWSER_REQUEST_SOURCE_CHANGED' });
    }
    return canonical;
  }

  async #dispatchPromptStep(sourceClientId, payload, options = {}) {
    const state = this.#pending.get(String(payload.requestId || ''));
    const request = this.#lifecycle.requestIdentity(state, payload.responseEpoch);
    let client;
    return this.#browserLimits.schedule(browserOperation('prompt.send', payload), {
      signal: state?.dispatchAbort?.signal, timeoutMs: options.timeoutMs, sourceClientId, requestId: payload.requestId,
      validate: () => {
        this.#assertCurrentDispatch(sourceClientId, request);
        client = Array.from(this.#hub.clients || []).find(candidate => candidate.id === sourceClientId);
        const lease = client?.activeRequest;
        if (!client || client.ready === false || client.quarantined || (lease?.requestId && (lease.requestId !== request.requestId
          || (lease.leaseId && lease.leaseId !== request.leaseId)
          || (lease.ownerServerInstanceId && lease.ownerServerInstanceId !== request.ownerServerInstanceId)))) {
          throw Object.assign(new Error('Exact browser lease is unavailable for prompt continuation'), { code: 'BROWSER_REQUEST_SOURCE_CHANGED' });
        }
      },
    }, () => this.#browserClients.sendPromptToClient(client, payload, { ...options, request }).delivered);
  }

  #historyArtifactClient(sessionId, requested) {
    const health = this.health();
    const clients = health.clients.filter(client => client.ready !== false
      && client.compatible !== false && client.compatibility?.compatible !== false && !client.quarantined);
    const selected = clients.find(client => client.id === health.selectedClientId);
    const matches = clients.filter(client => client.session?.id === sessionId);
    const source = requested ? clients.find(client => client.id === requested)
      : (matches.length === 1 ? matches[0] : null) || selected || (clients.length === 1 ? clients[0] : null);
    if (!source) {
      throw new Error(clients.length ? 'Select a connected ChatGPT tab with access to this conversation'
        : 'Connect a signed-in ChatGPT tab to download this file');
    }
    return source.id;
  }
}
