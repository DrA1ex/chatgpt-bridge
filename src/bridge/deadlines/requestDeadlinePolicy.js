import {
  GenerationState,
  RequestDeadlineKind,
  RequestEventType,
  RequestLifecycle,
  SourceConnection,
  SubmissionState,
} from '../state/requestEvents.js';

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function requestTime(state, field, fallback = 0) {
  return positive(state?.timestamps?.[field], fallback);
}

function timeoutForState(state, options) {
  const postGeneration = state.lifecycle === RequestLifecycle.FINALIZING
    || state.lifecycle === RequestLifecycle.ARTIFACT_SETTLING;
  return postGeneration ? options.postGenerationTimeoutMs : options.meaningfulProgressTimeoutMs;
}

function intent(state, kind, dueAt, details = {}) {
  const normalizedDueAt = Math.max(0, Number(dueAt) || 0);
  return {
    id: `${kind}:${state.requestId}:${normalizedDueAt}`,
    kind,
    type: kind,
    dueAt: normalizedDueAt,
    scheduledRevision: Number(state.revision) || 0,
    ...details,
  };
}


function hasActiveEffect(state = {}) {
  return Boolean(state.effect?.browser?.activeId || state.effect?.coordinator?.activeId);
}

export function normalizeRequestDeadlineOptions(options = {}) {
  return {
    meaningfulProgressTimeoutMs: positive(options.meaningfulProgressTimeoutMs, 120_000),
    postGenerationTimeoutMs: positive(options.postGenerationTimeoutMs, 60_000),
    hardLivenessTimeoutMs: positive(options.hardLivenessTimeoutMs, 60_000),
    forcedSnapshotAfterMs: positive(options.forcedSnapshotAfterMs, 90_000),
    forcedSnapshotCooldownMs: positive(options.forcedSnapshotCooldownMs, 60_000),
    recoveryTimeoutMs: positive(options.recoveryTimeoutMs, 30_000),
  };
}

export function deadlineIntentsForRequest(state, rawOptions = {}) {
  if (!state || state.terminal) return [];
  const options = normalizeRequestDeadlineOptions(rawOptions);
  const intents = [];
  const createdAt = requestTime(state, 'createdAt', 0);
  const meaningfulAt = requestTime(state, 'meaningfulProgressAt', createdAt);
  const timeoutMs = timeoutForState(state, options);

  const result = state.effect?.browser?.lastResult;
  if (state.source?.connection === SourceConnection.RECONCILING && result?.type === RequestEventType.EFFECT_UNCERTAIN) {
    const { effectId, effectType, recoveryTimeoutMs, message } = result.data;
    const wait = Math.max(5_000, positive(recoveryTimeoutMs, options.recoveryTimeoutMs));
    const uploadInterrupted = effectType === 'attachments.upload' && state.submission !== SubmissionState.SUBMITTED;
    intents.push(intent(state, RequestDeadlineKind.RECOVERY, result.at + wait, {
      effectId, effectType, timeoutMs: wait,
      ...(uploadInterrupted ? { code: 'ATTACHMENT_UPLOAD_UNCONFIRMED' } : {}),
      message: uploadInterrupted
        ? 'ChatGPT could not confirm the interrupted attachment upload. The prompt was not sent.'
        : message || `Could not confirm the outcome of ${effectType}.`,
    }));
    return intents;
  }

  if (state.source?.connection === SourceConnection.DISCONNECTED) {
    intents.push(intent(
      state,
      RequestDeadlineKind.SOURCE_RECONNECT,
      positive(state.source.disconnectedAt, requestTime(state, 'transitionedAt', createdAt)) + timeoutMs,
      {
        timeoutMs,
        message: `Source ChatGPT tab/client remained disconnected in phase ${state.lifecycle}`,
      },
    ));
    return intents;
  }

  const heartbeatAt = requestTime(state, 'heartbeatAt', 0);
  if (state.source?.clientId && heartbeatAt > 0) {
    intents.push(intent(
      state,
      RequestDeadlineKind.HARD_LIVENESS,
      heartbeatAt + options.hardLivenessTimeoutMs,
      {
        timeoutMs: options.hardLivenessTimeoutMs,
        message: 'Source ChatGPT tab/client stopped sending heartbeats',
      },
    ));
  }

  const upload = state.effect?.browser;
  if (upload?.activeId && upload.activeType === 'attachments.upload' && upload.uploadWaitMs > 0) {
    // Let Chrome report the upload outcome first. The server still bounds a
    // stuck executor and enforces the separate tab heartbeat deadline.
    intents.push(intent(state, RequestDeadlineKind.EFFECT, (upload.progressAt || upload.startedAt) + upload.uploadWaitMs + timeoutMs, {
      effectDomain: 'browser', effectType: upload.activeType, effectId: upload.activeId,
      code: 'ATTACHMENT_UPLOAD_UNCONFIRMED',
      message: 'ChatGPT stopped making progress on the attachment upload. The prompt was not sent.',
    }));
    return intents;
  }

  if (state.responseRetry?.status === 'scheduled' && Number(state.responseRetry?.dueAt) > 0) {
    intents.push(intent(
      state,
      RequestDeadlineKind.RESPONSE_RETRY,
      Number(state.responseRetry.dueAt),
      {
        attempt: Math.max(1, Number(state.responseRetry.scheduledAttempt) || 1),
        failedUserTurnKey: String(state.responseRetry.failedUserTurnKey || ''),
        message: `Retry ChatGPT request after transient UI failure (${state.responseRetry.scheduledAttempt}/${state.responseRetry.maxRetries})`,
      },
    ));
  }

  if (state.lifecycle === RequestLifecycle.ARTIFACT_SETTLING) {
    const completionDeadline = positive(state.completion?.deadlineAt, 0);
    const nextProbeAt = positive(state.completion?.nextProbeAt, 0);
    if (completionDeadline > 0) {
      intents.push(intent(
        state,
        RequestDeadlineKind.ARTIFACT_SETTLE,
        completionDeadline,
        {
          timeoutMs: Math.max(0, completionDeadline - Number(state.completion?.requestedAt || 0)),
          message: 'Required artifact did not become ready before the settle deadline',
        },
      ));
    }
    if (nextProbeAt > 0 && (!completionDeadline || nextProbeAt < completionDeadline) && !hasActiveEffect(state)) {
      intents.push(intent(
        state,
        RequestDeadlineKind.ARTIFACT_PROBE,
        nextProbeAt,
        {
          attempt: Number(state.completion?.probeAttempt || 0) + 1,
          delayMs: Math.max(0, nextProbeAt - Number(state.completion?.lastProbeAt || state.completion?.requestedAt || 0)),
          message: 'Probe the source tab for the required artifact',
        },
      ));
    }
    return intents;
  }

  if (state.source?.clientId && !hasActiveEffect(state)) {
    const lastForcedAt = positive(state.liveness?.lastForcedSnapshotAt, 0);
    const dueAt = Math.max(
      meaningfulAt + options.forcedSnapshotAfterMs,
      lastForcedAt ? lastForcedAt + options.forcedSnapshotCooldownMs : 0,
    );
    intents.push(intent(
      state,
      RequestDeadlineKind.FORCED_SNAPSHOT,
      dueAt,
      {
        generationActive: state.generation === GenerationState.ACTIVE,
        message: state.generation === GenerationState.ACTIVE
          ? 'Generation is active without visible progress; request a source-bound snapshot'
          : 'Meaningful request progress stalled; request a source-bound snapshot',
      },
    ));
  }

  // Once the browser has confirmed that it accepted the user turn, missing
  // visible assistant progress is not proof that generation is stuck. Keep
  // the request lease until completion or a real source-liveness failure;
  // callers can then refuse overlapping prompts while this turn is active.
  if (state.submission !== SubmissionState.SUBMITTED && state.generation !== GenerationState.ACTIVE) {
    intents.push(intent(
      state,
      RequestDeadlineKind.PROGRESS_LIVENESS,
      meaningfulAt + timeoutMs,
      {
        timeoutMs,
        phase: state.lifecycle,
        message: `Timed out waiting for ChatGPT request progress after ${timeoutMs}ms in phase ${state.lifecycle}`,
      },
    ));
  }

  return intents;
}
