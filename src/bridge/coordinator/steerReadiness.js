import { abortError } from '../requestState.js';
import { isRequestRuntimeFinished } from './requestRuntimeProjection.js';

/**
 * Waits until the canonical request proves that a prompt was submitted,
 * generation is active. The scoped Stop control also allows the browser to
 * stage the draft on pages that reveal Send only after typing. The browser
 * still waits for the enabled Send control and confirms a new native user turn.
 */
export async function waitForSteerReadiness({
  requestId,
  state,
  lifecycle,
  signal = null,
  timeoutMs,
  steerReadyTimeoutMs = 30_000,
  pollMs = 50,
} = {}) {
  const limit = Math.max(1_000, Math.min(Number(steerReadyTimeoutMs) || 30_000, Number(timeoutMs) || 120_000));
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw abortError(signal.reason || 'Steer cancelled');
    const canonical = lifecycle.getState(requestId);
    if (isRequestRuntimeFinished(state) || canonical?.terminal) {
      const error = new Error(`Request ${requestId} completed before steering became possible`);
      error.code = 'REQUEST_COMPLETED_BEFORE_STEER';
      throw error;
    }
    const progress = state?.progress && typeof state.progress === 'object' ? state.progress : {};
    const semanticProgress = String(state?.thinking || '').length > 0
      || String(state?.answer || '').length > 0
      || String(state?.progressText || '').length > 0
      || Number(progress.thinkingLength || 0) > 0
      || Number(progress.answerLength || 0) > 0
      || Number(progress.progressLength || 0) > 0;
    const explicitControl = progress.sendButtonVisible === true || progress.steerControlVisible === true;
    const stopControl = progress.stopButtonVisible === true;
    if (canonical?.submission === 'submitted' && canonical?.generation === 'active'
      && (semanticProgress || explicitControl || stopControl)) {
      return { ...canonical, steerReadiness: { semanticProgress, explicitControl, stopControl } };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  const error = new Error(`Request ${requestId} did not expose assistant progress or active composer controls before the steer deadline`);
  error.code = 'STEER_UI_NOT_READY';
  throw error;
}
