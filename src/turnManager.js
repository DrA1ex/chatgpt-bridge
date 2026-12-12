import { EventEmitter } from 'node:events';
import { VisibleProgressTracker } from './visibleProgressTracker.js';
import { TurnQueueCoordinator } from './turn/turnQueueCoordinator.js';
import { loopCompletesTask } from './turn/promptLoopRules.js';
import { bindSubmittedChat, completionStatusForResult, createAdoptedRecoveryTurn, resolveExpectedOutput } from './turn/turnManagerRecoverySupport.js';
import { recoverTurnFromLatestResponse, recoverUntrackedTextTurns, resumeActiveTurn, saveRecoveredLoopResponse } from './turn/turnRecoveryService.js';
import {
  clean,
  compactId,
  createAgentMessageWriter,
  normalizeAttachments,
  normalizeInputParts,
  nowIso,
  publicThread,
  publicTurn,
  publishResponseReferences,
  persistTurnFailure,
  textFromInput,
  TurnItemWrites,
} from './turn/turnManagerSupport.js';
export class TurnManager extends EventEmitter {
  constructor({ bridge, metadataStore, resultResolver, eventBus, projectService = null }) {
    super();
    this.bridge = bridge;
    this.metadataStore = metadataStore;
    this.resultResolver = resultResolver;
    this.eventBus = eventBus;
    this.projectService = projectService;
    this.controllers = new Map();
    this.ready = metadataStore.ready;
    this.runtimeOptions = new Map();
    this.turnQueue = new TurnQueueCoordinator({ runTurn: (turnId) => this.#runTurn(turnId) });
}
  async createThread(input = {}) {
    await this.ready;
    const cwd = clean(input.cwd || input.projectRoot);
    const title = clean(input.title || input.name) || (cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : 'New thread') || 'New thread';
    const thread = await this.metadataStore.createThread({
      id: input.id || compactId('thread'),
      title,
      cwd,
      sessionId: clean(input.sessionId || input.conversationId),
      metadata: input.metadata && typeof input.metadata === 'object' ? input.metadata : {},
    });
    this.#notify('thread/created', { thread: publicThread(thread) });
    return publicThread(thread);
  }
  async listThreads(filter = {}) {
    return (await this.metadataStore.listThreads(filter)).map(publicThread);
  }

  async getThread(id) {
    const thread = await this.metadataStore.getThread(id);
    return publicThread(thread);
  }

  async getTurn(id, options) {
    const turn = await this.metadataStore.getTurn(id, options);
    return publicTurn(turn);
  }

  async listTurns(filter = {}) {
    return (await this.metadataStore.listTurns(filter)).map(publicTurn);
  }

  async getItems(filter = {}) {
    return await this.metadataStore.listItems(filter);
  }

  async getTurnEvents(turnId, options = {}) {
    return await this.metadataStore.listTurnEvents(turnId, options);
  }

  isTurnTracked(id = '') {
    const turnId = clean(id);
    return Boolean(turnId && (this.controllers.has(turnId) || this.turnQueue.has(turnId)));
  }

  isTurnActive(id) {
    return Boolean(id && (this.isTurnTracked(id)
      || this.bridge.findActiveRequest?.({ expectedRequestId: id })?.activeRequest?.requestId === id));
  }

  async recordTurnEvent(turnId, type, data = {}) {
    await this.ready;
    if (!turnId) throw new Error('No turn id provided for event recording');
    return await this.#record(turnId, type, data);
  }

  async startTurn(input = {}, { idempotencyKey = '', confirmClientSelection = null, signal, beforeBrowserDispatch, loopBinding } = {}) {
    await this.ready;
    signal?.throwIfAborted();
    if (idempotencyKey) {
      const existing = await this.metadataStore.getTurnByIdempotencyKey(idempotencyKey);
      if (existing) return { turn: publicTurn(existing), reused: true };
    }
    let threadId = clean(input.threadId || input.thread_id);
    if (!threadId) {
      const thread = await this.createThread({ title: input.title || input.projectName || 'ChatGPT bridge thread', cwd: input.cwd, sessionId: input.sessionId });
      threadId = thread.id;
    }
    const thread = await this.metadataStore.getThread(threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    if (thread.archived) throw new Error('This chat has been removed from the sidebar.');

    if (thread.metadata?.importedChat && (input.newSession || ['new_per_turn', 'new'].includes(input.sessionPolicy)
      || (input.sessionId && input.sessionId !== thread.sessionId) || (input.conversationId && input.conversationId !== thread.sessionId))) {
      throw new Error('An attached chat must continue its original ChatGPT session');
    }
    const message = clean(input.message || input.prompt || textFromInput(input.input));
    const turnInput = {
      input: normalizeInputParts(input.input || message),
      message,
      cwd: clean(input.cwd || thread.cwd),
      model: clean(input.model),
      effort: clean(input.effort || input.reasoning_effort),
      attachments: normalizeAttachments(input.attachments || input.fileIds),
      sessionId: clean(input.sessionId || input.conversationId || thread.sessionId),
      sessionPolicy: clean(input.sessionPolicy) || (input.newSession ? 'new_per_turn' : 'reuse'),
      sourceClientId: clean(input.sourceClientId || input.clientId),
      ...(typeof input.autoOpenTab === 'boolean' ? { autoOpenTab: input.autoOpenTab } : {}),
      project: input.project && typeof input.project === 'object' ? input.project : null,
      output: input.output && typeof input.output === 'object' ? input.output : { expected: clean(input.outputFormat) || 'text', required: false },
      metadata: input.metadata && typeof input.metadata === 'object' ? input.metadata : {},
    };
    if (!turnInput.message) throw new Error('No turn input message provided');

    signal?.throwIfAborted();
    const turn = await this.metadataStore.createTurn({
      id: input.id || compactId('turn'),
      threadId,
      idempotencyKey,
      status: 'queued',
      input: turnInput,
    });
    await this.metadataStore.createItem({
      id: compactId('item'),
      threadId,
      turnId: turn.id,
      type: 'user_message',
      status: 'completed',
      content: { text: turnInput.message, input: turnInput.input, attachments: turnInput.attachments },
    });
    this.runtimeOptions.set(turn.id, { confirmClientSelection, beforeBrowserDispatch, signal, loopBinding });
    const controller = new AbortController();
    this.controllers.set(turn.id, controller);
    if (signal) {
      const abort = () => controller.abort('Loop cancelled');
      signal.addEventListener('abort', abort, { once: true });
      this.runtimeOptions.get(turn.id).detachAbort = () => signal.removeEventListener('abort', abort);
      if (signal.aborted) abort();
    }
    try {
      await this.#record(turn.id, 'turn/queued', { threadId, turnId: turn.id });
      if (signal?.aborted) await this.cancelTurn(turn.id, 'Loop cancelled before browser dispatch');
      else this.turnQueue.enqueue(turn.id, turnInput.sourceClientId);
    } catch (error) {
      this.#clearTurnRuntime(turn.id, controller);
      throw error;
    }
    return { turn: publicTurn(turn), reused: false };
  }

  async cancelTurn(id, reason = 'Interrupted by client') {
    const turn = await this.metadataStore.getTurn(id);
    if (!turn) return null;
    if (['completed', 'completed_without_artifact', 'failed', 'interrupted', 'cancelled'].includes(turn.status)) return publicTurn(turn);
    const controller = this.controllers.get(id);
    if (controller && !controller.signal.aborted) controller.abort(reason);
    const removedFromQueue = this.turnQueue.remove(id);
    if (removedFromQueue) this.#clearTurnRuntime(id, controller);
    const status = reason.toLowerCase().includes('cancel') ? 'cancelled' : 'interrupted';
    const updated = await this.metadataStore.updateTurn(id, { status, completedAt: nowIso(), error: { code: status === 'cancelled' ? 'TURN_CANCELLED' : 'TURN_INTERRUPTED', message: reason } });
    await this.#record(id, status === 'cancelled' ? 'turn/cancelled' : 'turn/interrupted', { reason });
    this.turnQueue.pump();
    return publicTurn(updated);
  }

  async steerTurn(id, message) {
    const turnId = clean(id);
    const text = clean(message);
    if (!turnId || !text) throw new Error('A turn ID and steering message are required');
    const turn = await this.getTurn(turnId);
    if (turn?.status !== 'running' || !this.isTurnActive(turnId)) {
      throw new Error('This turn must be running to accept a steering message');
    }

    await this.bridge.steerRequest(turnId, text, { steerReadyTimeoutMs: 45_000, submitTimeoutMs: 45_000 });
    const item = await this.metadataStore.createItem({
      id: compactId('item'), threadId: turn.threadId, turnId,
      type: 'steering_message', status: 'completed', content: { text },
    });
    await this.#record(turnId, 'item/steering/created', { item });
    return { item };
  }

  async recoverTurnFromLatestResponse(id = '', options = {}) {
    return await recoverTurnFromLatestResponse(this.#recoveryRuntime(), id, options);
  }

  async recoverUntrackedTextTurns(thread, history, sourceClientId) {
    return await recoverUntrackedTextTurns(this.#recoveryRuntime(), thread, history, sourceClientId);
  }

  async resumeActiveTurn(id = '', options = {}) {
    return await resumeActiveTurn(this.#recoveryRuntime(), id, options);
  }

  async saveRecoveredLoopResponse(turnId, response, signal, restoredTurn) {
    return await saveRecoveredLoopResponse(this.#recoveryRuntime(), turnId, response, signal, restoredTurn);
  }

  #recoveryRuntime() {
    return {
      ready: this.ready,
      bridge: this.bridge,
      metadataStore: this.metadataStore,
      controllers: this.controllers,
      isTurnActive: (id) => this.isTurnActive(id),
      claimTurn: (turnId, sourceClientId) => this.turnQueue.claim(turnId, sourceClientId),
      releaseTurn: (turnId) => this.turnQueue.release(turnId),
      pump: () => this.turnQueue.pump(),
      record: (turnId, type, data) => this.#record(turnId, type, data),
      createAdoptedRecoveryTurn: (options) => createAdoptedRecoveryTurn({
        metadataStore: this.metadataStore,
        record: (turnId, type, data) => this.#record(turnId, type, data),
        options,
      }),
      resolveExpectedOutput: (turnId, output, response, extra) => resolveExpectedOutput({
        resultResolver: this.resultResolver,
        record: (type, data) => this.#record(turnId, type, data),
        turnId,
        output,
        response,
        extra,
      }),
      completionStatusForResult,
    };
  }

  #clearTurnRuntime(turnId, controller) {
    if (!controller || this.controllers.get(turnId) === controller) this.controllers.delete(turnId);
    this.runtimeOptions.get(turnId)?.detachAbort?.();
    this.runtimeOptions.delete(turnId);
  }

  async #runTurn(turnId) {
    const controller = this.controllers.get(turnId) || new AbortController();
    if (!this.controllers.has(turnId)) this.controllers.set(turnId, controller);
    let turn;
    let thread;
    try {
      turn = await this.metadataStore.getTurn(turnId);
      if (!turn || turn.status !== 'queued' || controller.signal.aborted) {
        this.#clearTurnRuntime(turnId, controller);
        return;
      }
      thread = await this.metadataStore.getThread(turn.threadId);
      turn = await this.metadataStore.getTurn(turnId);
      if (!turn || turn.status !== 'queued' || controller.signal.aborted) {
        this.#clearTurnRuntime(turnId, controller);
        return;
      }
    } catch (error) {
      this.#clearTurnRuntime(turnId, controller);
      throw error;
    }
    const runtimeOptions = this.runtimeOptions.get(turnId) || {};
    const startedAt = nowIso();
    turn = await this.metadataStore.updateTurn(turnId, { status: 'running', startedAt });
    if (controller.signal.aborted) {
      const latest = await this.metadataStore.getTurn(turnId);
      if (latest && !['completed', 'completed_without_artifact', 'failed', 'interrupted', 'cancelled'].includes(latest.status)) {
        const reason = String(controller.signal.reason || 'Interrupted by client');
        const status = reason.toLowerCase().includes('cancel') ? 'cancelled' : 'interrupted';
        await this.metadataStore.updateTurn(turnId, {
          status,
          completedAt: nowIso(),
          error: { code: status === 'cancelled' ? 'TURN_CANCELLED' : 'TURN_INTERRUPTED', message: reason },
        });
      }
      this.#clearTurnRuntime(turnId, controller);
      return;
    }
    await this.#record(turnId, 'turn/started', { threadId: turn.threadId, turnId });

    const artifactItemIds = new Map();
    const observedArtifacts = new Map();
    let artifactUpdateTail = Promise.resolve();
    const writes = new TurnItemWrites();
    let normalDoneReceived = false;
    let normalPipelineStarted = false;
    const answerWriter = createAgentMessageWriter({
      metadataStore: this.metadataStore,
      threadId: turn.threadId,
      turnId,
      record: (type, data) => this.#record(turnId, type, data),
    });
    const reasoningTracker = new VisibleProgressTracker({
      metadataStore: this.metadataStore,
      threadId: turn.threadId,
      turnId,
      createId: () => compactId('item'),
      record: (type, data) => this.#record(turnId, type, data),
    });

    try {
      const req = { ...(turn.input || {}) };
      let projectPack = null;
      if (req.project?.mode === 'package' || req.project?.package === true) {
        if (!this.projectService) throw new Error('Project packaging is not available in this server instance');
        const cwd = req.cwd || thread?.cwd || req.project.cwd || '';
        await this.#record(turnId, 'project/scanStarted', { cwd });
        projectPack = await this.projectService.pack(cwd, {
          threadId: turn.threadId,
          skills: req.project.skills || [],
          useGitignore: req.project.useGitignore !== false,
          snapshotPolicy: req.project.snapshotPolicy || 'reuse-if-unchanged',
          force: Boolean(req.project.force),
        });
        await this.#record(turnId, 'project/scanCompleted', {
          cwd,
          snapshotId: projectPack.snapshotId,
          files: projectPack.scan.files.length,
          ignored: projectPack.scan.ignored.length,
          totalBytes: projectPack.scan.totalBytes,
        });
        await this.#record(turnId, 'project/packageCreated', {
          snapshotId: projectPack.snapshotId,
          fileId: projectPack.file?.id || '',
          name: projectPack.file?.name || '',
          size: projectPack.file?.size || 0,
          attached: projectPack.shouldAttach,
          reused: projectPack.alreadyUploaded,
        });
        req.output = req.output || { expected: 'zip', required: true };
        req.message = this.projectService.buildTaskMessage({ message: req.message, pack: projectPack, output: req.output });
        req.attachments = [...(req.attachments || []), ...(projectPack.attachmentIds || [])];
      }

      const newSession = req.sessionPolicy === 'new_per_turn' || req.sessionPolicy === 'new';
      const loopMarker = req.metadata?.promptLoopMarker;
      if (runtimeOptions.beforeBrowserDispatch) {
        await runtimeOptions.beforeBrowserDispatch({ message: req.message, attachments: req.attachments,
          projectFileId: projectPack?.file?.id, turnId });
      }
      if (runtimeOptions.signal?.aborted || controller.signal.aborted) {
        const error = new Error('Loop cancelled before browser dispatch');
        error.name = 'AbortError';
        throw error;
      }
      const response = await this.bridge.sendRequest({
        requestId: turnId,
        message: req.message,
        attachments: req.attachments || [],
        model: req.model || '',
        effort: req.effort || '',
        sessionId: newSession ? '' : req.sessionId || thread?.sessionId || '',
        newSession,
        output: loopMarker ? { expected: 'text', required: false } : req.output || { expected: 'text', required: false },
        sourceClientId: req.sourceClientId || '',
        autoOpenTab: typeof req.autoOpenTab === 'boolean' ? req.autoOpenTab : undefined,
        captureDomTimeline: Boolean(req.captureDomTimeline || req.metadata?.captureDomTimeline),
        ...(loopMarker || runtimeOptions.loopBinding ? { loopTarget: req.sessionId ? 'existing' : runtimeOptions.loopBinding?.launchToken ? 'empty' : 'new' } : {}),
      }, {
        onEvent: event => {
          writes.track(bindSubmittedChat(this.metadataStore, turn.threadId, newSession ? '' : req.sessionId, event,
            thread => this.#notify('thread/updated', { thread: publicThread(thread) })));
          return this.#record(turnId, event.type || 'chat/event', event);
        },
        onThinkingUpdate: (text, payload) => writes.track(reasoningTracker.updateThinking(text, payload)),
        onProgressUpdate: (_text, payload) => writes.track(reasoningTracker.updateItems(payload?.items || payload?.progressItems || [], payload)),
        onAnswerUpdate: (text) => writes.track(answerWriter.update(text)),
        onArtifactUpdate: (artifacts) => {
          const task = artifactUpdateTail.then(async () => {
            for (const artifact of artifacts || []) {
              if (!artifact?.id) continue;
              const merged = { ...(observedArtifacts.get(artifact.id) || {}), ...artifact };
              observedArtifacts.set(artifact.id, merged);
              await this.#record(turnId, 'artifact/updatePropagated', {
                artifactId: merged.id,
                kind: merged.kind || '',
                name: merged.name || '',
                sourceTurnKey: merged.sourceTurnKey || '',
              });
              const status = merged.phase === 'MATERIALIZING' ? 'in_progress' : merged.phase === 'FAILED' ? 'failed' : 'completed';
              const existingItemId = artifactItemIds.get(artifact.id);
              if (existingItemId) {
                const item = await this.metadataStore.updateItem(existingItemId, { status, content: { artifact: merged } });
                await this.#record(turnId, 'item/artifact/updated', { item, artifact: merged });
                continue;
              }
              const item = await this.metadataStore.createItem({ id: compactId('item'), threadId: turn.threadId, turnId, type: 'artifact', status, artifactId: artifact.id, content: { artifact: merged } });
              artifactItemIds.set(artifact.id, item.id);
              await this.#record(turnId, 'item/artifact/created', { item, artifact: merged });
            }
          });
          artifactUpdateTail = task.catch(() => {});
          return writes.track(task);
        },
      }, { signal: controller.signal, fullResponse: true,
        confirmClientSelection: runtimeOptions.confirmClientSelection, loopBinding: runtimeOptions.loopBinding });

      await writes.drain();
      if (observedArtifacts.size) {
        const finalArtifacts = new Map((Array.isArray(response.artifacts) ? response.artifacts : [])
          .filter((artifact) => artifact?.id)
          .map((artifact) => [artifact.id, artifact]));
        for (const [artifactId, artifact] of observedArtifacts) {
          finalArtifacts.set(artifactId, { ...(artifact || {}), ...(finalArtifacts.get(artifactId) || {}) });
        }
        response.artifacts = [...finalArtifacts.values()];
      }
      await this.#record(turn.id, 'normal.done.received', {
        requestId: response.requestId || response.id || turn.id,
        answerLength: String(response.answer || '').length,
        thinkingLength: String(response.thinking || '').length,
        artifactCount: Array.isArray(response.artifacts) ? response.artifacts.length : 0,
        sourceClientId: response.sourceClientId || '',
        turnKey: response.turnKey || '',
      });
      normalDoneReceived = true;

      await reasoningTracker.finalize(response);
      const answerItemId = await answerWriter.finish(response);
      if (answerItemId && (response.parserAudit?.hasCitationControls || response.parserAudit?.hasLayoutDownloadControls)
        && response.messageId && response.session?.id && response.sourceClientId) {
        void publishResponseReferences({ bridge: this.bridge, metadataStore: this.metadataStore, turn, itemId: answerItemId,
          response, record: (type, data) => this.#record(turn.id, type, data) }).catch(() => {});
      }
      if (response.session?.id) await this.metadataStore.updateThread(turn.threadId, { sessionId: response.session.id });
      if (projectPack?.shouldAttach && projectPack.file?.id) {
        await this.projectService.markSnapshotUploaded({
          cwd: projectPack.scan.root,
          projectId: projectPack.project.id,
          threadId: turn.threadId,
          snapshotId: projectPack.snapshotId,
          fileId: projectPack.file.id,
          sha256: projectPack.sha256 || projectPack.zip?.sha256 || '',
          source: 'attached',
        }).catch(() => null);
      }

      const output = !loopMarker || loopCompletesTask(response.answer, loopMarker, req.metadata.promptLoopSignals) ? req.output || {} : {};
      await this.#record(turnId, 'normal.pipeline.started', {
        requestId: response.requestId || response.id || turnId,
        expected: output.expected || output.format || '',
        required: Boolean(output.required),
        artifactCount: Array.isArray(response.artifacts) ? response.artifacts.length : 0,
        sourceClientId: response.sourceClientId || '',
      });
      normalPipelineStarted = true;
      const result = await resolveExpectedOutput({
        resultResolver: this.resultResolver,
        record: (type, data) => this.#record(turnId, type, data),
        turnId,
        output,
        response,
      });
      if (projectPack?.threadId && result?.type === 'zip' && result.sha256 && projectPack.sha256 && result.sha256 === projectPack.sha256) {
        await this.projectService.markSnapshotUploaded({
          cwd: projectPack.scan.root,
          projectId: projectPack.project.id,
          threadId: turn.threadId,
          snapshotId: projectPack.snapshotId,
          fileId: projectPack.file?.id || '',
          sha256: projectPack.sha256,
          source: 'assistant-artifact-same-as-snapshot',
        }).catch(() => null);
        await this.#record(turnId, 'project/packageReusedFromAssistantArtifact', { snapshotId: projectPack.snapshotId, sha256: projectPack.sha256 });
      }
      const completionStatus = completionStatusForResult(result);
      if (result.type === 'zip' && response.session?.id) result.sessionId = response.session.id;
      const updated = await this.metadataStore.updateTurn(turnId, { status: completionStatus, completedAt: nowIso(), output: result, error: null });
      await this.#record(turnId, completionStatus === 'completed_without_artifact' ? 'turn/completed_without_artifact' : 'turn/completed', { turn: updated, output: result });
    } catch (err) {
      if (normalDoneReceived && !normalPipelineStarted) {
        await this.#record(turnId, 'normal.pipeline.missing_after_done', { message: err.message || String(err), recoverable: true });
      } else if (normalPipelineStarted) {
        await this.#record(turnId, 'normal.pipeline.failed', { message: err.message || String(err), code: err.code || '', recoverable: true });
      }
      await persistTurnFailure({ metadataStore: this.metadataStore, turn, cause: err, runtimeOptions, signal: controller.signal,
        record: (type, data) => this.#record(turnId, type, data) });
    } finally {
      this.#clearTurnRuntime(turnId, controller);
    }
  }

  async #record(turnId, type, data = {}) {
    const event = await this.metadataStore.addTurnEvent(turnId, { type, data });
    this.emit(`turn:${turnId}`, event);
    this.emit('turn:event', { turnId, event });
    this.eventBus?.emitUser({ type, requestId: turnId, data: { turnId, ...data } });
    this.#notify(type, { turnId, ...data, event });
    return event;
  }

  #notify(method, params = {}) {
    this.emit('notification', { method, params });
  }
}
