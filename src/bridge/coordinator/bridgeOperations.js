import fs from 'node:fs/promises';
import path from 'node:path';
import { isImageArtifact, normalizeImageArtifact } from '../../results/artifactImage.js';
import { config } from '../../config.js';
import { log } from '../../logger.js';
import { makeRequestId } from '../../protocol.js';
import { normalizeConversationId } from '../clientSelection.js';
import { assertArtifactOwner, registerObservedArtifact } from '../artifacts/artifactOwner.js';
import { completedReasoningRecords, mergeProgressRecords } from '../requestState.js';
import {
  removeCapturedBrowserDownload,
  resolveBrowserDownloadedPath,
} from '../browserDownloads.js';

export class BridgeOperations {
  #sendCommand;
  #fileStore;
  #eventBus;
  #artifacts;
  #historyArtifactClient;
  #downloads = new Map();

  constructor(options = {}) {
    if (typeof options.sendCommand !== 'function') throw new TypeError('BridgeOperations requires sendCommand');
    this.#sendCommand = options.sendCommand;
    this.#fileStore = options.fileStore || null;
    this.#eventBus = options.eventBus || null;
    this.#artifacts = options.artifacts || new Map();
    this.#historyArtifactClient = options.historyArtifactClient;
  }

  async deleteSession(sessionId, expectedUrl, options = {}) {
    const normalizedSessionId = normalizeConversationId(sessionId);
    if (!normalizedSessionId) throw new Error('A concrete ChatGPT sessionId is required for deletion');
    if (!String(expectedUrl || '').trim()) throw new Error('expectedUrl is required for safe ChatGPT session deletion');
    return await this.#sendCommand('sessions.delete', {
      sessionId: normalizedSessionId,
      expectedUrl: String(expectedUrl),
    }, { ...options, timeoutMs: Number(options.timeoutMs) || 30_000 });
  }

  async listSessions(options = {}) {
    const response = await this.#sendCommand('sessions.list', {}, options);
    return response.sessions || [];
  }

  async newSession(options = {}) {
    return await this.#sendCommand('sessions.new', {}, options);
  }

  async selectSession(sessionId, options = {}) {
    if (!sessionId) throw new Error('No sessionId provided');
    return await this.#sendCommand('sessions.select', { sessionId, ...(options.onlyIfIdle ? { onlyIfIdle: true } : {}) }, options);
  }

  async listModels(options = {}) {
    const response = await this.#sendCommand('models.list', options.allowPartial ? { allowPartial: true } : {}, options);
    return { models: response.models || [], current: response.current || null, intelligence: response.intelligence || null };
  }

  async listEfforts(options = {}) {
    const response = await this.#sendCommand('efforts.list', {}, options);
    return { efforts: response.efforts || [], current: response.current || null, intelligence: response.intelligence || null };
  }

  async applyIntelligence({ model = '', effort = '' } = {}, options = {}) {
    const response = await this.#sendCommand('intelligence.apply', {
      options: { model: String(model || ''), effort: String(effort || '') },
    }, { ...options, timeoutMs: Math.max(5_000, Number(options.timeoutMs) || 15_000) });
    return {
      model: String(response.model || model || ''),
      effort: String(response.effort || effort || ''),
      modelApplied: Boolean(response.modelApplied),
      effortApplied: Boolean(response.effortApplied),
      warnings: Array.isArray(response.warnings) ? response.warnings : [],
      intelligence: response.intelligence || null,
    };
  }

  async identifyBrowserTab(options = {}) {
    const sourceClientId = String(options.sourceClientId || options.clientId || '').trim();
    if (!sourceClientId) throw new Error('A source client id is required to identify a browser tab');
    return await this.#sendCommand('browser.tab.identify', {
      label: String(options.label || '').trim().slice(0, 120),
      durationMs: Math.max(1_000, Math.min(15_000, Number(options.durationMs) || 8_000)),
    }, {
      ...options,
      sourceClientId,
      timeoutMs: Math.max(2_000, Number(options.timeoutMs) || 5_000),
    });
  }

  async clearComposerAttachments(options = {}) {
    return await this.#sendCommand('composer.attachments.clear', {}, options);
  }

  async readConversationHistory(sessionId, options = {}) {
    const response = await this.#sendCommand('response.recover.list', {
      historySessionId: sessionId,
      historyBackground: Boolean(options.background),
      ...(options.requireCurrentSession ? { historyRequireCurrentSession: true } : {}),
      ...(options.observeGeneration ? { historyObserveGeneration: true } : {}),
      ...(options.allowUnlisted ? { historyAllowUnlisted: true } : {}),
      ...(options.sourceMessageId ? { historyMessageId: options.sourceMessageId } : {}),
      ...(options.filesOnly ? { historyFilesOnly: true } : {}),
    }, { ...options, timeoutMs: options.sourceMessageId ? 7_000 : 40_000 });
    const history = response.history;
    if (history?.conversationId !== sessionId || !['available', 'unavailable'].includes(history?.status)
      || (history.status === 'available' && !Array.isArray(history.messages))
      || ((options.requireCurrentSession || history.source === 'visible-dom') && response.session?.id !== sessionId)) {
      throw new Error('ChatGPT history response has the wrong conversation or requires an extension update');
    }
    if (history.live && (response.session?.id !== sessionId || !Array.isArray(history.live.messages))) {
      throw new Error('Live history response has the wrong conversation');
    }
    const retryAt = history.rateLimit?.retryAt;
    const rateLimit = history.reason === 'http_429' && history.rateLimit?.source === 'chatgpt'
      && Number.isSafeInteger(retryAt) && retryAt > Date.now() && retryAt <= 8.64e15 ? { source: 'chatgpt', retryAt } : undefined;
    const details = {
      sessionId, sourceClientId: options.sourceClientId || '', source: history.source || 'conversation-record',
      status: history.status, reason: history.reason || '', initialStatus: history.initialStatus,
      authRetry: history.authRetry, stage: history.stage, elapsedMs: history.elapsedMs,
      partial: Boolean(history.partial), messageCount: history.messages?.length || 0,
      sourceGenerating: Boolean(response.sourceGenerating),
      sourceRequestActive: Boolean(response.sourceRequestActive),
      ...(rateLimit ? { rateLimit } : {}),
    };
    this.#eventBus?.emitDebug({ type: 'conversation.history.read', data: details });
    log('Conversation history read', details);
    return { ...history, rateLimit, sourceGenerating: details.sourceGenerating, sourceRequestActive: details.sourceRequestActive };
  }

  async regenerateResponse({ sessionId, userMessageId, assistantMessageId }, options = {}) {
    const result = await this.#sendCommand('response.regenerate', { sessionId, userMessageId, assistantMessageId }, {
      ...options, timeoutMs: 16_000,
    });
    if (result.type !== 'response.regenerated' || result.sessionId !== sessionId || result.userMessageId !== userMessageId
      || result.assistantMessageId !== assistantMessageId || result.replacementMessageId === assistantMessageId) {
      throw Object.assign(new Error('ChatGPT has not confirmed the retry. Refresh history before trying again.'), {
        code: 'CHATGPT_REGENERATE_UNCERTAIN', uncertain: true,
      });
    }
    return result;
  }

  async editUserMessage({ sessionId, userMessageId, message }, options = {}) {
    const result = await this.#sendCommand('user_message.edit', { sessionId, userMessageId, message }, {
      ...options, timeoutMs: 16_000,
    });
    if (result.type !== 'user_message.edited' || result.sessionId !== sessionId || result.userMessageId !== userMessageId
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(result.replacementUserMessageId || '') || result.replacementUserMessageId === userMessageId) {
      throw Object.assign(new Error('ChatGPT has not confirmed the edit. Refresh history before trying again.'), {
        code: 'CHATGPT_EDIT_UNCERTAIN', uncertain: true,
      });
    }
    return result;
  }

  async readConversationVersion({ sessionId, userMessageId, index }, options = {}) {
    const result = await this.#sendCommand('conversation.version.read', { sessionId, userMessageId, index }, {
      ...options, timeoutMs: 20_000,
    });
    const version = result.version;
    if (result.type !== 'conversation.version' || result.sessionId !== sessionId || result.userMessageId !== userMessageId
      || (version !== null && (version?.index !== index || typeof version.current !== 'boolean'
        || typeof version.hasNext !== 'boolean' || !Array.isArray(version.messages) || !version.messages.length
        || version.messages.some(message => !['user', 'assistant'].includes(message?.role) || typeof message.text !== 'string')))) {
      throw new Error('ChatGPT version response has the wrong conversation or message');
    }
    return { version };
  }

  async recoverResponses(options = {}) {
    const limit = Math.max(1, Math.min(10, Number(options.limit) || 5));
    const response = await this.#sendCommand('response.recover.list', { limit }, { ...options, timeoutMs: options.timeoutMs || 30_000 });
    const candidates = Array.isArray(response.candidates) ? response.candidates : [];
    return await Promise.all(candidates.map((candidate, index) => this.#normalizeRecoveredResponse({
      ...candidate,
      candidateIndex: index + 1,
      session: response.session || candidate.session,
      url: response.url || candidate.url,
      title: response.title || candidate.title,
    }, options)));
  }

  async recoverLatestResponse(options = {}) {
    const index = Math.max(1, Number(options.index) || 1);
    const response = await this.#sendCommand('response.recover.latest', {
      index,
      limit: Math.max(index, Number(options.limit) || 5),
      reconcileConversation: options.reconcileConversation,
    }, { ...options, timeoutMs: options.timeoutMs || 30_000 });
    return this.#normalizeRecoveredResponse(response, { ...options, index });
  }

  async recoverResponseByTurnKey(options = {}) {
    const turnKey = String(options.turnKey || '');
    if (!turnKey) throw new Error('No turnKey provided for response recovery');
    const response = await this.#sendCommand('response.recover.turnKey', { turnKey, reconcileConversation: options.reconcileConversation }, { ...options, timeoutMs: options.timeoutMs || 30_000 });
    return this.#normalizeRecoveredResponse(response, { ...options, turnKey });
  }

  registerObservedArtifacts(artifacts = [], metadata = {}) {
    const normalized = Array.isArray(artifacts) ? artifacts.map((artifact) => ({
      ...artifact,
      observed: true,
      requestId: artifact.requestId || '',
      sourceClientId: artifact.sourceClientId || metadata.sourceClientId || '',
      sourceTurnKey: artifact.sourceTurnKey || metadata.turnKey || '',
      sessionId: artifact.sessionId || metadata.sessionId || '',
    })) : [];
    for (const artifact of normalized) registerObservedArtifact(this.#artifacts, artifact);
    return normalized;
  }

  async submitPassivePrompt({ requestId = '', message, sessionId = '', effort = '', model = '', sourceClientId = '', timeoutMs = 60_000 } = {}) {
    const text = String(message || '').trim();
    if (!text) {
      const error = new Error('Passive prompt message is required');
      error.submissionStatus = 'REJECTED_BEFORE_SUBMIT';
      throw error;
    }
    // Keep the content-side readiness wait inside the server command deadline.
    // Otherwise an invalid/deleted conversation can leave the extension waiting
    // on a missing composer until the server times out, leaving the durable
    // passive-prompt ledger INFLIGHT forever.
    const commandTimeoutMs = Math.max(5_000, Number(timeoutMs) || 60_000);
    // The controller intentionally gives a freshly launched Edge page time to
    // hydrate its composer.  A fixed 30 s cap can expire at the same moment
    // the composer becomes ready (especially on a cold profile), causing a
    // false REJECTED_BEFORE_SUBMIT before the browser write boundary.  Keep
    // readiness inside the command deadline while reserving a small tail for
    // the actual command/response settlement.
    const pageReadyTimeoutMs = Math.max(5_000, commandTimeoutMs - 2_000);
    const result = await this.#sendCommand('passive.prompt.submit', {
      message: text,
      options: {
        sessionId: String(sessionId || ''),
        effort: String(effort || ''),
        model: String(model || ''),
        pageReadyTimeoutMs,
      },
    }, {
      sourceClientId: String(sourceClientId || ''),
      commandId: String(requestId || ''),
      timeoutMs: commandTimeoutMs,
    });
    const actualSession = String(result?.session?.id || result?.sessionId || result?.conversationId || '');
    if (result?.type !== 'passive.prompt.submitted' || !result?.submittedUserTurnKey
        || (sessionId && actualSession !== String(sessionId))
        || (sourceClientId && String(result.sourceClientId || result.commandClientId || '') !== String(sourceClientId))) {
      const error = new Error('Passive prompt returned no matching submission proof');
      error.submissionStatus = 'UNCERTAIN_AFTER_SUBMIT';
      throw error;
    }
    return result;
  }

  async reloadBrowserTab(options = {}) {
    const sourceClientId = String(options.sourceClientId || options.clientId || '');
    return await this.#sendCommand('browser.tab.reload', {
      requestId: String(options.requestId || ''),
      reason: String(options.reason || 'workflow refresh'),
    }, {
      sourceClientId,
      timeoutMs: Math.max(2_000, Number(options.timeoutMs) || 8_000),
      request: options.request || null,
    });
  }

  async capturePageLayout(options = {}) {
    const sourceClientId = String(options.sourceClientId || options.clientId || '');
    const response = await this.#sendCommand('debug.layout.capture', {
      requestId: String(options.requestId || ''),
      options: {
        maxNodes: Math.max(500, Math.min(30_000, Number(options.maxNodes) || 15_000)),
        maxBytes: Math.max(100_000, Math.min(5_000_000, Number(options.maxBytes) || 2_000_000)),
      },
    }, { sourceClientId, timeoutMs: Math.max(2_000, Number(options.timeoutMs) || 15_000) });
    return {
      html: String(response.html || ''),
      metadata: response.metadata && typeof response.metadata === 'object' ? response.metadata : {},
      sourceClientId: String(response.sourceClientId || sourceClientId),
    };
  }

  async fetchArtifact(artifactId, options = {}) {
    const isHistorical = Boolean(this.#artifacts.get(artifactId)?.historySource);
    const hint = isHistorical ? options.historySourceClientId || options.sourceClientId || options.clientId || '' : '';
    const key = JSON.stringify([artifactId, hint, options.expectedArtifact || null]);
    if (this.#downloads.has(key)) return await this.#downloads.get(key);
    const pending = this.#fetchArtifact(artifactId, options);
    this.#downloads.set(key, pending);
    try { return await pending; }
    finally { this.#downloads.delete(key); }
  }

  async #fetchArtifact(artifactId, options = {}) {
    options.signal?.throwIfAborted();
    const artifact = this.#artifacts.get(artifactId);
    if (!artifact) {
      const stored = await this.#fileStore?.getReadable(artifactId);
      if (stored?.kind === 'artifact') {
        assertArtifactOwner(stored.metadata, options.expectedArtifact);
        const image = isImageArtifact(stored.metadata);
        if (image || !options.force) {
          const stat = await fs.stat(stored.absolutePath).catch(() => null);
          if (stat?.isFile()) return image ? await this.#verifiedStoredImage(stored, stored.metadata) : stored;
        }
      }
      throw new Error(`Unknown artifact: ${artifactId}`);
    }
    assertArtifactOwner(artifact, options.expectedArtifact);
    if (artifact.materializationError) {
      throw Object.assign(new Error(artifact.materializationError.message), { code: artifact.materializationError.code });
    }

    if ((artifact.storedFileId || artifact.historySource || isImageArtifact(artifact))
      && this.#fileStore && (!options.force || isImageArtifact(artifact))) {
      const existing = await this.#fileStore.getReadable(artifact.storedFileId || artifactId).catch(() => null);
      if (existing?.absolutePath && (!artifact.historySource || existing.kind === 'artifact')) {
        assertArtifactOwner(existing.metadata, options.expectedArtifact);
        const stat = await fs.stat(existing.absolutePath).catch(() => null);
        if (stat?.isFile()) return isImageArtifact(artifact)
          ? await this.#verifiedStoredImage(existing, artifact) : existing;
      }
    }

    const requested = String(options.sourceClientId || options.clientId || '');
    const sourceClientId = artifact.historySource
      ? this.#historyArtifactClient(artifact.historySource.sessionId, String(options.historySourceClientId || requested))
      : requested || String(artifact.sourceClientId || '');
    this.#eventBus?.emitUser({ type: 'artifact.download.started', data: { artifactId, name: artifact.name || '', kind: artifact.kind || '', sourceClientId } });
    if (artifact.kind === 'image') {
      this.#eventBus?.emitUser({ type: 'image.artifact.download.started', data: {
        artifactId, name: artifact.name || '', mime: artifact.mime || '', sourceClientId, requestId: artifact.requestId || '',
      } });
    }
    const command = artifact.historySource ? 'artifact.history.read'
      : isImageArtifact(artifact) ? 'artifact.image.read' : 'artifact.fetch';
    const response = await this.#sendCommand(command, {
      artifact: { ...artifact, ...(isImageArtifact(artifact) ? { kind: 'image' } : {}), chunkSize: 256 * 1024 },
    }, { ...options, sourceClientId, timeoutMs: options.timeoutMs || config.artifactChunkTimeoutMs });

    const uploaded = Number.isInteger(artifact.historySource?.attachmentIndex);
    if (artifact.historySource && response.name !== artifact.name) throw new Error('ChatGPT returned a different file name');
    if (uploaded && Number.isSafeInteger(artifact.size) && response.size !== artifact.size) {
      throw new Error('ChatGPT returned a different file size');
    }
    if (response.filePath) return await this.#storeArtifactPath(artifactId, artifact, response, sourceClientId);
    const bytes = response.bytes ?? (typeof response.contentBase64 === 'string' ? Buffer.from(response.contentBase64, 'base64') : null);
    const emptyUpload = uploaded && artifact.size === 0 && bytes?.length === 0;
    if (!bytes?.length && !emptyUpload) throw new Error(`Artifact did not return downloadable content or file path: ${artifactId}`);

    if (!this.#fileStore) {
      const file = { ...artifact, name: response.name || artifact.name,
        mime: isImageArtifact(artifact) ? artifact.mime : response.mime || artifact.mime };
      const normalized = uploaded ? file : normalizeImageArtifact(bytes, file);
      return {
        id: artifactId,
        metadata: { ...artifact, kind: normalized.kind },
        source: { captureSource: response.captureSource || 'direct-fetch' },
        size: bytes.length,
        name: normalized.name || artifactId,
        mime: normalized.mime || 'application/octet-stream',
        contentBase64: response.contentBase64 ?? bytes.toString('base64'),
      };
    }

    const stored = await this.#fileStore.putArtifact({
      artifactId,
      name: response.name || artifact.name || artifactId,
      mime: response.mime || artifact.mime || 'application/octet-stream',
      bytes,
      source: { url: artifact.url || artifact.src || artifact.downloadUrl || '', requestId: artifact.requestId || '', captureSource: response.captureSource || 'direct-fetch' },
      metadata: artifact,
    });
    this.#rememberStoredArtifact(artifactId, artifact, stored.id);
    this.#eventBus?.emitUser({ type: 'artifact.download.done', data: { artifactId, fileId: stored.id, name: stored.name, mime: stored.mime, size: stored.size, kind: artifact.kind || '', source: response.captureSource || 'direct-fetch', sourceClientId, requestId: artifact.requestId || '' } });
    if (artifact.kind === 'image') {
      this.#eventBus?.emitUser({ type: 'image.artifact.download.done', data: {
        artifactId, fileId: stored.id, name: stored.name, mime: stored.mime, size: stored.size,
        source: response.captureSource || 'direct-fetch', sourceClientId, requestId: artifact.requestId || '',
      } });
    }
    return stored;
  }

  async #verifiedStoredImage(stored, artifact) {
    const bytes = await fs.readFile(stored.absolutePath);
    const normalized = normalizeImageArtifact(bytes, { ...artifact, kind: 'image', name: stored.name });
    if (stored.mime === normalized.mime && stored.name === normalized.name) return stored;
    return await this.#fileStore.putArtifact({ artifactId: stored.id, name: normalized.name,
      mime: normalized.mime, bytes, source: stored.source,
      metadata: { ...stored.metadata, ...artifact, kind: 'image' } });
  }

  async #normalizeRecoveredResponse(response = {}, options = {}) {
    const sourceClientId = String(options.sourceClientId || options.clientId || response.sourceClientId || '');
    let artifacts = Array.isArray(response.artifacts) ? response.artifacts.map((artifact) => ({
      ...artifact,
      requestId: options.requestId || response.requestId || 'recovered',
      sourceClientId: artifact.sourceClientId || sourceClientId,
    })) : [];
    for (const artifact of artifacts) if (artifact.id) this.#artifacts.set(artifact.id, artifact);
    if (this.#artifacts.settled) artifacts = await this.#artifacts.settled(artifacts);
    return {
      id: options.requestId || response.requestId || makeRequestId(),
      requestId: options.requestId || response.requestId || '',
      answer: String(response.answer || ''),
      response: String(response.answer || ''),
      thinking: String(response.thinking || ''),
      reasoningHistory: mergeProgressRecords(response.reasoningHistory, completedReasoningRecords(response.progressItems)),
      progressItems: Array.isArray(response.progressItems) ? response.progressItems : [],
      responseBlocks: Array.isArray(response.responseBlocks) ? response.responseBlocks : [],
      codeBlocks: Array.isArray(response.codeBlocks) ? response.codeBlocks : [],
      codeBlockDiagnostics: Array.isArray(response.codeBlockDiagnostics) ? response.codeBlockDiagnostics : [],
      parserAudit: response.parserAudit && typeof response.parserAudit === 'object' ? response.parserAudit : null,
      reconciliation: response.reconciliation || null,
      artifacts,
      session: response.session || null,
      url: response.url || '',
      title: response.title || '',
      sourceClientId,
      finishReason: 'recovered',
      recovered: true,
      recoveredAt: response.recoveredAt || new Date().toISOString(),
      source: response.source || 'latest-assistant-turn',
      format: response.format || '',
      reason: response.reason || '',
      turnKey: response.turnKey || '',
      messageId: String(response.messageId || ''),
      userTurnKey: String(response.userTurnKey || ''),
      turnIndex: response.turnIndex ?? -1,
      candidateIndex: response.candidateIndex ?? options.index ?? 1,
      events: [],
      createdAt: new Date().toISOString(),
    };
  }

  async #storeArtifactPath(artifactId, artifact, response, sourceClientId) {
    const resolvedDownload = await resolveBrowserDownloadedPath(response.filePath, response.name || artifact.name || artifactId, {
      size: response.size || 0,
      browserDownloadStartTime: response.browserDownloadStartTime || '',
      browserDownloadEndTime: response.browserDownloadEndTime || '',
      browserCaptureStartedAt: response.browserCaptureStartedAt || 0,
      browserCapturedAt: response.browserCapturedAt || 0,
      browserActualName: response.name || '',
      browserExpectedNames: Array.isArray(response.browserExpectedNames) ? response.browserExpectedNames : [],
      captureSource: response.captureSource || '',
      downloadId: response.downloadId ?? null,
    });
    const resolvedFilePath = resolvedDownload.path;
    const resolvedName = path.basename(resolvedFilePath) || response.name || artifact.name || artifactId;
    if (resolvedFilePath !== path.resolve(response.filePath)) {
      this.#eventBus?.emitUser({ type: 'artifact.download.renamed', data: { artifactId, requestedPath: response.filePath, resolvedPath: resolvedFilePath, resolution: resolvedDownload.resolution } });
    }
    if (!this.#fileStore) {
      const bytes = await fs.readFile(resolvedFilePath);
      const normalized = normalizeImageArtifact(bytes, { ...artifact, name: resolvedName,
        mime: isImageArtifact(artifact) ? artifact.mime : response.mime || artifact.mime });
      return { id: artifactId, name: normalized.name, mime: normalized.mime || 'application/octet-stream',
        metadata: { ...artifact, kind: normalized.kind }, source: { captureSource: response.captureSource || 'chrome-downloads' },
        filePath: resolvedFilePath, requestedFilePath: response.filePath, size: bytes.length };
    }
    const stored = await this.#fileStore.importArtifactPath({
      artifactId,
      filePath: resolvedFilePath,
      name: resolvedName,
      mime: response.mime || artifact.mime || 'application/octet-stream',
      source: { url: artifact.url || artifact.src || artifact.downloadUrl || '', requestId: artifact.requestId || '', browserDownloadPath: resolvedFilePath, requestedBrowserDownloadPath: response.filePath, captureSource: response.captureSource || 'chrome-downloads' },
      metadata: artifact,
      removeSource: false,
    });
    const cleanup = await removeCapturedBrowserDownload(resolvedDownload).catch((error) => ({ removed: false, reason: error.message || String(error), path: resolvedFilePath }));
    this.#eventBus?.emitUser({
      type: cleanup.removed ? 'artifact.download.source_removed' : 'artifact.download.source_cleanup_skipped',
      data: {
        artifactId,
        fileId: stored.id,
        name: resolvedName,
        path: cleanup.path || resolvedFilePath,
        reason: cleanup.reason || '',
        downloadId: response.downloadId ?? null,
        sourceClientId,
        capturedStatIdentity: resolvedDownload.statIdentity,
        captureIdentity: resolvedDownload.captureIdentity,
      },
    });
    this.#rememberStoredArtifact(artifactId, artifact, stored.id);
    this.#eventBus?.emitUser({ type: 'artifact.download.done', data: { artifactId, fileId: stored.id, name: stored.name, mime: stored.mime, size: stored.size, kind: stored.metadata?.kind || artifact.kind || '', source: response.captureSource || 'chrome-downloads', sourceClientId, requestId: artifact.requestId || '' } });
    return stored;
  }

  #rememberStoredArtifact(artifactId, artifact, storedFileId) {
    artifact.storedFileId = storedFileId;
    this.#artifacts.set(artifactId, { ...artifact, storedFileId });
  }
}
