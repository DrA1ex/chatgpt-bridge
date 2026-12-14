import { sameChatContinuation } from './loopContinuation.js';
import { isLoopConversationFailure } from './promptLoopRecovery.js';

export function runRecord(loop) {
  const { timer, abort, deadlineTimer, checking, transitions, ...record } = loop;
  return structuredClone(record);
}

export function publicLoop(loop) {
  if (!loop) return null;
  const { params, startKey, continueRequest, checkpointDigests, attempt, pendingRollover, ...status } = runRecord(loop);
  if (params?.message) status.prompt = params.message;
  if (['failed', 'interrupted'].includes(loop.status) && isLoopConversationFailure(loop.decision)) status.canRecover = true;
  Object.assign(status, sameChatContinuation(loop));
  if (pendingRollover) {
    const { task, launchToken, ...target } = pendingRollover;
    status.pendingRollover = target;
  }
  return status;
}
