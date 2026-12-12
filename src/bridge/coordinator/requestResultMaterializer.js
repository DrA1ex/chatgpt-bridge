import { config } from '../../config.js';
import { log } from '../../logger.js';
import { appendOnlyDelta } from '../../protocol.js';
import {
  abortError,
  completedReasoningRecords,
  makeEvent,
  mergeProgressRecords,
  requiredArtifactExpectation,
  requiredOutputArtifactMissing,
} from '../requestState.js';
import {
  ArtifactState,
  RequestEventType,
  RequestTerminalCode,
  SubmissionState,
} from '../state/requestEvents.js';
import { createRequestEffectDescriptor } from '../requestExecutionPlan.js';
import { canonicalGenerationActive, isRequestRuntimeFinished, markRequestRuntimeFinished } from './requestRuntimeProjection.js';

/**
 * Materializes canonical request outcomes into the public bridge response.
 * It does not decide completion: it consumes accepted canonical transitions
 * and publishes the exact output snapshot selected by the request reducer.
 */
export class RequestResultMaterializer {
  constructor(owner) {
    this.owner = owner;
  }

  ingestTerminalPayload(state, clientId, payload = {}, source = 'browser_terminal_observation') {
    const { artifacts: artifactStore } = this.owner;
    const artifacts = Array.isArray(payload.artifacts)
      ? payload.artifacts.map((artifact) => ({
        ...artifact,
        requestId: state.requestId,
        sourceClientId: artifact.sourceClientId || clientId,
      }))
      : state.artifacts;
    for (const artifact of artifacts) {
      if (artifact.id) artifactStore.set(artifact.id, artifact);
    }
    state.artifacts = artifacts;
    state.session = payload.session || state.session;
    const answer = String(payload.answer ?? state.answer ?? '');
    if (answer && answer !== state.answer) {
      const delta = appendOnlyDelta(state.answer, answer);
      state.answer = answer;
      if (delta) state.callbacks.onAnswerUpdate?.(state.answer, payload);
    }
    const finalProgressItems = mergeProgressRecords(state.progressItems, payload.progressItems);
    state.progressItems = finalProgressItems;
    state.reasoningHistory = mergeProgressRecords(
      state.reasoningHistory,
      payload.reasoningHistory,
      completedReasoningRecords(finalProgressItems),
    );
    state.responseBlocks = Array.isArray(payload.responseBlocks) ? payload.responseBlocks : state.responseBlocks;
    state.codeBlocks = Array.isArray(payload.codeBlocks) ? payload.codeBlocks : state.codeBlocks;
    state.codeBlockDiagnostics = Array.isArray(payload.codeBlockDiagnostics) ? payload.codeBlockDiagnostics : state.codeBlockDiagnostics;
    state.parserAudit = payload.parserAudit && typeof payload.parserAudit === 'object' ? payload.parserAudit : state.parserAudit;
    const metadata = {
      thinking: String(payload.thinking ?? state.thinking ?? ''),
      reasoningHistory: state.reasoningHistory,
      progressItems: finalProgressItems,
      responseBlocks: state.responseBlocks,
      codeBlocks: state.codeBlocks,
      codeBlockDiagnostics: state.codeBlockDiagnostics,
      parserAudit: state.parserAudit,
      artifacts,
      session: state.session,
      url: payload.url,
      title: payload.title,
      finishReason: payload.finishReason || source,
      turnKey: payload.turnKey || '',
      messageId: payload.messageId || '',
      userTurnKey: payload.userTurnKey || payload.submittedUserTurnKey || '',
      turnIndex: payload.turnIndex ?? -1,
      format: payload.format || '',
      reason: payload.reason || '',
      completionEvidence: payload.completionEvidence || null,
    };
    this.requestCanonicalCompletion(state, answer, metadata, source);
  }

  canonicalArtifactStatus(state, artifacts = state?.artifacts || []) {
    if (!state?.expectedOutput?.required) return ArtifactState.NOT_EXPECTED;
    return requiredOutputArtifactMissing(state, artifacts) ? ArtifactState.PENDING : ArtifactState.READY;
  }

  requestCanonicalCompletion(state, answer = '', metadata = {}, source = 'browser_terminal_snapshot') {
    const owner = this.owner;
    if (!state || isRequestRuntimeFinished(state)) return null;
    const artifacts = Array.isArray(metadata.artifacts) ? metadata.artifacts : state.artifacts;
    const missingRequiredArtifact = requiredOutputArtifactMissing(state, artifacts);
    const now = Date.now();
    const artifactWaitStarted = missingRequiredArtifact && !state.requiredArtifactWaitSince;
    state.deferredDone = { answer: String(answer || ''), metadata: { ...metadata, artifacts } };
    if (artifactWaitStarted) state.requiredArtifactWaitSince = now;
    owner.updateProgress(state, {
      phase: missingRequiredArtifact ? 'artifact_settle' : 'final_snapshot_ready',
      requestId: state.requestId,
      clientId: state.clientId,
      meaningful: true,
      generating: false,
      stopButtonVisible: false,
      answerLength: String(answer || '').length,
      artifactCount: artifacts.length,
    }, { emit: false });

    if (artifactWaitStarted) {
      owner.emitRequestEvent(state, makeEvent('artifact.required_wait_started', {
        requestId: state.requestId,
        expected: requiredArtifactExpectation(state),
        source: 'canonical_completion_guard',
        limitMs: Math.max(1_500, Number(config.requiredArtifactSettleMs) || 30_000),
        sourceClientId: state.clientId || '',
        assistantTurnKey: metadata.turnKey || state.progress?.assistantTurnKey || '',
      }), { canonical: false });
    }

    return owner.ingestRequestTransition(state, owner.canonicalEvent(state, RequestEventType.TERMINAL_SNAPSHOT_OBSERVED, {
      authoritative: true,
      completionSource: source,
      answerLength: String(answer || '').length,
      artifactCount: artifacts.length,
      artifacts,
      artifactStatus: this.canonicalArtifactStatus(state, artifacts),
      artifactSettleDeadlineAt: missingRequiredArtifact ? now + Math.max(1_500, Number(config.requiredArtifactSettleMs) || 30_000) : 0,
      artifactProbeAt: missingRequiredArtifact ? now + 500 : 0,
      message: 'Browser response reached an authoritative terminal snapshot',
      finishReason: metadata.finishReason || source,
    }, 'bridge_completion', now));
  }

  async finishFromCanonicalState(state, canonicalState, outcome = {}) {
    const owner = this.owner;
    if (!state || isRequestRuntimeFinished(state) || !canonicalState?.terminal) return;
    const terminal = canonicalState.terminal;
    const code = terminal.code;

    // Release is a canonical terminal effect. The Hub owns no release state.
    if (code === RequestTerminalCode.COMPLETED) {
      const evidence = terminal.evidence || {};
      // A completed canonical observation can carry the full final text even
      // if the runtime projection was lost. Never substitute arbitrary cached
      // streaming text for missing terminal evidence.
      const deferred = state.deferredDone || (typeof evidence.answer === 'string' && evidence.answer.trim()
        ? { answer: evidence.answer, metadata: { ...evidence, userTurnKey: evidence.submittedUserTurnKey } } : null);
      if (!deferred) {
        const error = Object.assign(new Error('Canonical completion has no final response snapshot'), { code: 'FINAL_RESPONSE_MISSING' });
        this.finish(state, error);
        return;
      }
      if (outcome.previousState?.completion?.pending) {
        owner.emitRequestEvent(state, makeEvent('artifact.required_wait_satisfied', {
          requestId: state.requestId,
          expected: requiredArtifactExpectation(state),
          source: outcome.event?.type || 'canonical_state',
          waitedMs: Date.now() - (state.requiredArtifactWaitSince || Date.now()),
          artifactCount: state.artifacts.length,
        }), { canonical: false });
      }
      try {
        if (owner.artifacts.settled) state.artifacts = await owner.artifacts.settled(state.artifacts);
      } catch (cause) {
        const error = Object.assign(new Error('Final response artifact settlement failed', { cause }), { code: 'FINAL_ARTIFACT_SETTLEMENT_FAILED' });
        this.finish(state, error);
        return;
      }
      state.deferredDone = null;
      this.finish(state, null, String(deferred.answer || ''), {
        ...(deferred.metadata || {}),
        userTurnKey: deferred.metadata?.userTurnKey || canonicalState.response?.userTurnKey || '',
        artifacts: state.artifacts,
        finishReason: deferred.metadata?.finishReason || 'canonical_completion',
      });
      return;
    }

    if (code === RequestTerminalCode.CANCELLED) {
      this.finish(state, abortError(terminal.message || 'Request cancelled'), '', { finishReason: 'cancelled' });
      return;
    }

    if (code === RequestTerminalCode.REQUIRED_ARTIFACT_MISSING) {
      owner.emitRequestEvent(state, makeEvent('artifact.required_wait_expired', {
        requestId: state.requestId,
        expected: requiredArtifactExpectation(state),
        source: 'canonical_deadline',
        waitedMs: Date.now() - (state.requiredArtifactWaitSince || Date.now()),
        limitMs: Number(config.requiredArtifactSettleMs) || 30_000,
        attempts: Number(canonicalState.completion?.probeAttempt || 0),
      }), { canonical: false });
    }

    const error = new Error(String(terminal.message || code || 'Request failed'));
    error.name = 'CanonicalRequestStateError';
    error.code = (code === RequestTerminalCode.EFFECT_FAILED && terminal.evidence?.code ? String(terminal.evidence.code) : '')
      || String(terminal.evidence?.code || '')
      || `CANONICAL_${String(code || 'failed').toUpperCase()}`;
    error.phase = canonicalState.lifecycle || state.progress?.phase || '';
    error.canonicalTerminal = terminal;
    const rateLimit = terminal.evidence?.evidence?.rateLimit;
    if (rateLimit) {
      error.extra = { rateLimit };
      error.statusCode = 429;
    }
    const localDispatchDenied = terminal.evidence?.promptDispatchDenied === true && rateLimit?.source === 'bridge';
    const physicalNonDelivery = terminal.evidence?.safeToRetryAsNewRequest === true && terminal.evidence?.effectType === 'prompt.submit';
    const uploadStoppedBeforeSubmit = terminal.evidence?.effectType === 'attachments.upload'
      && ['ATTACHMENT_UPLOAD_FAILED', 'ATTACHMENT_UPLOAD_UNCONFIRMED'].includes(error.code);
    const targetSelectionRejected = terminal.evidence?.code === 'CLIENT_SELECTION_REQUIRED';
    const composerRejected = ['LOOP_SOURCE_CHANGED', 'ATTACHMENTS_MISSING_BEFORE_SUBMIT'].includes(error.code)
      && terminal.evidence?.effectType === 'prompt.submit'
      && terminal.evidence?.provenNotExecuted === true;
    if (canonicalState.submission !== SubmissionState.SUBMITTED && !state.promptPayload?.responseRetry
      && (localDispatchDenied || physicalNonDelivery || uploadStoppedBeforeSubmit || targetSelectionRejected || composerRejected)) {
      error.delivery = 'proved_not_started';
    }
    if (code === RequestTerminalCode.CHATGPT_CONVERSATION_LIMIT) {
      error.extra = { conversationLimit: { sourceClientId: state.clientId,
        sessionId: String(terminal.evidence?.conversationId || '') } };
    }
    if (code === RequestTerminalCode.SOURCE_LOST) error.recoverable = true;
    if (code === RequestTerminalCode.DEADLINE_EXCEEDED && state.clientId) {
      try {
        const request = owner.requestIdentity(state);
        const effect = createRequestEffectDescriptor({
          request,
          kind: 'prompt.cancel',
          logicalId: `${state.requestId}:prompt.cancel:deadline:responseEpoch:${request.responseEpoch}`,
          causationId: `${state.requestId}:deadline-cancel`,
          preconditions: {
            terminalCode: String(code || ''),
            terminalRevision: Math.max(0, Number(canonicalState.revision) || 0),
          },
        });
        await owner.sendCommand('prompt.cancel', {
          requestId: state.requestId,
          reason: terminal.message,
          effect,
        }, {
          sourceClientId: state.clientId,
          timeoutMs: 10_000,
          request,
        });
      } catch (cancelError) {
        owner.eventBus?.emitDebug({
          type: 'request.deadline.cancel_failed',
          requestId: state.requestId,
          data: { message: cancelError?.message || String(cancelError) },
        });
      }
    }
    this.finish(state, error, '', {
      finishReason: code === RequestTerminalCode.SOURCE_LOST ? 'recoverable_failed' : 'canonical_state_failure',
    });
  }

  #publishTerminalEvent(state, event) {
    try { this.owner.emitRequestEvent(state, event, { canonical: false }); }
    catch (error) {
      log('Request terminal event subscriber failed', { requestId: state.requestId, message: error.message || String(error) });
    }
  }

  finish(state, err, answer = '', metadata = {}) {
    const owner = this.owner;
    if (!markRequestRuntimeFinished(state)) return;
    this.cleanupState(state);
    owner.pending.delete(state.requestId);

    if (err) {
      const eventType = err.recoverable || metadata.finishReason === 'recoverable_failed' ? 'request.recoverable_failed' : 'request.error';
      this.#publishTerminalEvent(state, makeEvent(eventType, {
        requestId: state.requestId,
        message: err.message,
        phase: err.phase || state.progress?.phase || '',
        recoverable: Boolean(err.recoverable),
        finishReason: metadata.finishReason || '',
        code: err.code || '',
        name: err.name || '',
      }));
      for (const follower of state.followers || []) {
        if (follower.done) continue;
        follower.detach?.();
        follower.reject(err);
      }
      state.followers?.clear();
      state.reject(err);
      return;
    }

    const finalAnswer = answer || state.answer;
    state.answer = finalAnswer;
    state.thinking = metadata.thinking || state.thinking;
    state.progressText = metadata.progressText || metadata.progress || state.progressText || '';
    const response = {
      id: state.requestId,
      requestId: state.requestId,
      answer: finalAnswer,
      response: finalAnswer,
      thinking: state.thinking,
      reasoningHistory: mergeProgressRecords(state.reasoningHistory, metadata.reasoningHistory),
      progressItems: mergeProgressRecords(state.progressItems, metadata.progressItems),
      responseBlocks: Array.isArray(metadata.responseBlocks) ? metadata.responseBlocks : state.responseBlocks || [],
      codeBlocks: Array.isArray(metadata.codeBlocks) ? metadata.codeBlocks : state.codeBlocks || [],
      codeBlockDiagnostics: Array.isArray(metadata.codeBlockDiagnostics) ? metadata.codeBlockDiagnostics : state.codeBlockDiagnostics || [],
      parserAudit: metadata.parserAudit && typeof metadata.parserAudit === 'object' ? metadata.parserAudit : state.parserAudit || null,
      progressText: state.progressText || '',
      artifacts: metadata.artifacts || state.artifacts,
      session: metadata.session || state.session,
      model: state.model || undefined,
      effort: state.effort || undefined,
      url: metadata.url,
      title: metadata.title,
      finishReason: metadata.finishReason || 'stop',
      turnKey: metadata.turnKey || '',
      messageId: metadata.messageId || '',
      userTurnKey: metadata.userTurnKey || '',
      turnIndex: metadata.turnIndex ?? -1,
      format: metadata.format || '',
      reason: metadata.reason || '',
      progress: state.progress || null,
      sourceClientId: state.clientId || '',
      events: state.events,
      createdAt: new Date().toISOString(),
    };
    this.#publishTerminalEvent(state, makeEvent('request.done', {
      requestId: state.requestId,
      answerLength: finalAnswer.length,
      thinkingLength: state.thinking.length,
      progressLength: state.progressText.length,
      artifactCount: Array.isArray(response.artifacts) ? response.artifacts.length : 0,
      artifacts: response.artifacts,
      sourceClientId: response.sourceClientId || state.clientId || '',
      turnKey: response.turnKey || '',
      progressText: state.progressText || '',
      session: response.session,
      finishReason: response.finishReason,
    }));
    response.events = state.events;
    for (const follower of state.followers || []) {
      if (follower.done) continue;
      follower.detach?.();
      follower.resolve(response);
    }
    state.followers?.clear();
    state.resolve(response);
  }

  cleanupState(state) {
    state.dispatchAbort?.abort('Request finished');
    this.owner.runtime.clear(state.requestId);
    clearTimeout(state.timer);
    state.timer = null;

    if (state.abortSignal && state.abortHandler) {
      state.abortSignal.removeEventListener('abort', state.abortHandler);
      state.abortHandler = null;
    }
  }
}
