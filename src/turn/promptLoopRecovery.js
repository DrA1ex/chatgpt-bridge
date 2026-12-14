import { submittedUserTurn } from './conversationHistoryView.js';
import { registerHistoryFiles } from './existingChatConnector.js';
import { isConcreteChatSessionId } from '../browserLaunch.js';
import { turnsSinceChatLimitReset } from './loopContinuation.js';
import { CONVERSATION_LIMIT, evaluateLoopTurn, loopPrompt } from './promptLoopRules.js';
import { AsyncMutex } from '../mutex.js';

function hasSavedPause(loop) {
  // A requested pause during submission or generation is not yet a pause.
  if (loop.phase !== 'paused' || !loop.pauseRequested || !(loop.pausedAt > 0) || !(loop.nextIterationAt > 0)
    || loop.pendingTurnId || !loop.turnId || !loop.currentThreadId) return false;
  const last = loop.history?.at(-1);
  const chat = loop.chats?.at(-1);
  if (last?.turnId !== loop.turnId || last.iteration !== loop.iteration || last.action !== loop.decision?.action
    || last.threadId !== loop.currentThreadId || last.sessionId !== loop.sessionId
    || chat?.threadId !== loop.currentThreadId || chat.sessionId !== loop.sessionId) return false;
  if (last.action === 'retry') {
    return last.turnStatus === 'failed' && loop.attempt
      && (!loop.pendingRollover || (loop.attempt.rollover && loop.pendingRollover.target));
  }
  if (loop.pendingRollover) return false;
  if (last.action === 'rollover') return last.turnStatus === 'completed' || last.errorCode === CONVERSATION_LIMIT;
  return last.turnStatus === 'completed' && ['continue', 'checkpoint'].includes(last.action);
}

export function restoreRunningLoop(loop) {
  if (hasSavedPause(loop)) {
    loop.abort = new AbortController();
    loop.transitions = new AsyncMutex();
    return;
  }
  loop.status = 'interrupted';
  loop.pauseRequested = false;
  loop.reason = 'Bridge restarted. A pending browser action may require inspection.';
  loop.nextIterationAt = 0;
  loop.finishedAt = Date.now();
}

// History reconciliation may finish after the Loop was interrupted, or
// before the next server starts. Account for the exact saved reply once.
// No browser action or continuation timer is started during restoration.
export async function reconcileInterruptedStep(turnManager, loop) {
  if (loop.status !== 'interrupted' || loop.phase !== 'turn' || !loop.turnId || !loop.finishedAt
    || loop.pendingTurnId || loop.pendingRollover || !loop.signals?.completion || !loop.policy?.rollover
    || !turnManager?.getTurn || !Array.isArray(loop.history)) return null;
  const chat = loop.chats?.at(-1);
  if (!chat || chat.threadId !== loop.currentThreadId || loop.history.some(step =>
    step.turnId === loop.turnId || (step.turnStatus === 'completed' && step.iteration >= loop.iteration))) return null;
  const turn = await turnManager.getTurn(loop.turnId);
  const meta = turn?.input?.metadata;
  const reply = turn?.output?.response;
  if (turn?.status !== 'completed' || turn.id !== loop.turnId || turn.threadId !== loop.currentThreadId
    || meta?.promptLoopId !== loop.id || meta.promptLoopIteration !== loop.iteration
    || meta.promptLoopMarker !== loop.signals.completion || reply?.recovered !== true || reply.source !== 'conversation-record'
    || reply.requestId !== turn.id || !reply.userTurnKey || !reply.messageId
    || typeof reply.answer !== 'string' || !reply.answer.trim()) return null;

  const sessionId = reply.session?.id;
  if (!isConcreteChatSessionId(sessionId) || !reply.sourceClientId
    || (isConcreteChatSessionId(turn.input.sessionId) && turn.input.sessionId !== sessionId)
    || (loop.sessionId && loop.sessionId !== sessionId) || (chat.sessionId && chat.sessionId !== sessionId)) return null;
  const thread = await turnManager.getThread(loop.currentThreadId);
  if (!thread || thread.archived || thread.id !== turn.threadId || thread.sessionId !== sessionId) return null;
  const { key, clientId } = submittedUserTurn(await turnManager.getTurnEvents(turn.id));
  if (key !== reply.userTurnKey) return null;

  // After Chrome restarts, the tab reading the verified record may have a new ID.
  // Check the original sender here. Only explicit continuation binds a new tab.
  const sourceClientId = clientId || turn.input.sourceClientId || reply.sourceClientId;
  if ((loop.sourceClientId && loop.sourceClientId !== sourceClientId)
    || (turn.input.sourceClientId && turn.input.sourceClientId !== sourceClientId)) return null;
  const superseded = thread.metadata?.supersededMessageIds;
  if (superseded?.includes(key) || superseded?.includes(reply.messageId)) return null;

  const restored = { ...loop, sessionId, sourceClientId, errors: 0, completedTurns: loop.completedTurns + 1,
    noProgress: loop.noProgress + 1, chats: [...loop.chats.slice(0, -1), { ...chat, sessionId, completedTurns: chat.completedTurns + 1 }] };
  const decision = evaluateLoopTurn({ ...restored, turn, answer: reply.answer, completedTurnsInChat: turnsSinceChatLimitReset(restored) });
  const step = { at: Date.parse(turn.completedAt) || loop.finishedAt, iteration: loop.iteration, turnId: turn.id,
    threadId: thread.id, sessionId, turnStatus: turn.status, recovered: true, ...decision };
  const status = decision.action === 'complete' ? 'completed'
    : ['blocked', 'limit'].includes(decision.action) ? decision.action : 'interrupted';
  return { ...restored, status, phase: 'recovered', history: [...loop.history, step], decision,
    reason: status === 'interrupted' ? 'Last reply restored.' : decision.reason };
}

const CONVERSATION_FAILURES = new Set(['CANONICAL_CONVERSATION_CHANGED', 'LOOP_SOURCE_CHANGED']);
const messageId = key => String(key || '').replace(/^(user|assistant):/, '');
const blocked = message => ({ state: 'blocked', message });
const idle = client => !client.activeRequest?.requestId && !client.releasePending
  && client.tabObservation?.generation?.state !== 'active';
const normalizePrompt = value => String(value || '').replace(/\s+/g, ' ').trim();

export function isLoopConversationFailure(decision) {
  return CONVERSATION_FAILURES.has(decision?.errorCode);
}

export function loopAttemptMessage(loop, attempt) {
  return attempt.effective?.message || loopPrompt(attempt.task, loop.signals.completion, 1, loop.signals.custom, attempt.checkpointInstruction);
}

function isEarlierCompletedStep(loop, entry) {
  return entry.turnStatus === 'completed' && entry.threadId === loop.currentThreadId && entry.iteration < loop.iteration;
}

export function lastCompletedLoopStep(loop) {
  return loop.history.findLast(entry => isEarlierCompletedStep(loop, entry));
}

// Older rebuilds removed all execution records but left the Loop. Its unique
// marker identifies the run, and the completed steps distinguish repeated prompts.
function rebuiltLoopPosition(loop, { messages, completedAssistantIds = [] }) {
  if (!loop.attempt || !loop.signals?.completion) return {};
  const steps = new Set(loop.history.filter(entry => isEarlierCompletedStep(loop, entry)).map(entry => entry.iteration));
  if (steps.size !== loop.chats.at(-1)?.completedTurns) return {};
  const requests = messages.flatMap((message, index) => message.role === 'user' ? [{ ...message, index }] : []);
  const first = requests.findIndex(request => request.text.includes(loop.signals.completion));
  if (first < 0) return {};
  const run = requests.slice(first);
  if (run.length < steps.size || run.length > steps.size + 1
    || run.some(request => !request.text.includes(loop.signals.completion))) return {};

  const completed = new Set(completedAssistantIds);
  for (let index = 0; index < steps.size; index++) {
    const last = messages[(run[index + 1]?.index ?? messages.length) - 1];
    if (last?.role !== 'assistant' || !completed.has(last.id)) return {};
  }
  const user = run[steps.size];
  if (user && normalizePrompt(user.text) !== normalizePrompt(loopAttemptMessage(loop, loop.attempt))) return {};
  return { user, confirmedPrefix: Boolean(steps.size) };
}

function restoredTurn(loop, userId, sourceClientId, sessionId) {
  const { params, attempt } = loop;
  return {
    id: loop.turnId, threadId: loop.currentThreadId, status: 'failed',
    input: {
      message: loopAttemptMessage(loop, attempt), sessionId, sourceClientId, sessionPolicy: 'reuse',
      attachments: attempt.effective?.attachments || attempt.attachments,
      output: params.output || { expected: params.outputFormat || 'text', required: false },
      metadata: { ...params.metadata, promptLoopId: loop.id, promptLoopIteration: loop.iteration,
        promptLoopMarker: loop.signals.completion, promptLoopTask: attempt.task,
        promptLoopSignals: loop.signals.custom.map(({ marker, action }) => ({ marker, action })),
        restoredUserMessageId: userId },
    },
  };
}

function currentObservation(client, sessionId) {
  const observation = client.tabObservation;
  return client.session?.id === sessionId && observation?.conversationId === sessionId
    && Date.now() - observation.observedAt < 30_000 ? observation : null;
}

function exactGeneration(client, observation, requestId, userId) {
  if (!userId) return false;
  const observed = messageId(observation?.turn?.userKey);
  return observed ? observed === userId : client.activeRequest?.requestId === requestId
    && messageId(client.activeRequest.submittedUserTurnKey) === userId;
}

async function matchesPreviousTurn(turnManager, previous, messages, completed) {
  const priorTurn = await turnManager.getTurn(previous.turnId);
  if (priorTurn?.status !== 'completed') return false;
  const items = await turnManager.getItems({ turnId: previous.turnId });
  const assistantId = messageId(priorTurn.output?.response?.messageId
    || items.findLast(item => item.type === 'agent_message' && item.status === 'completed')?.content?.sourceMessageId);
  const { key } = submittedUserTurn(await turnManager.getTurnEvents(previous.turnId, { limit: 1000 }));
  return Boolean(assistantId && completed.includes(assistantId) && messages.at(-1)?.id === assistantId
    && messages.findLast(message => message.role === 'user')?.id === messageId(key));
}

async function readRecoveredAnswer(bridge, { sessionId, sourceClientId, turn, userId, assistant, observation, signal }) {
  const turnKey = observation?.turn?.messageId === assistant.id && observation.turn.key || assistant.id;
  const snapshot = await bridge.recoverResponseByTurnKey({ requestId: turn.id, turnKey, sourceClientId, signal })
    .catch(error => {
      signal.throwIfAborted();
      // The exact message can be virtualized. Its verified conversation record can still supply the answer.
      if (error.code === 'BROWSER_COMMAND_FAILED') return null;
      throw error;
    });
  if (snapshot && (snapshot.session?.id !== sessionId || snapshot.messageId !== assistant.id
    || (snapshot.userTurnKey && messageId(snapshot.userTurnKey) !== userId))) {
    throw new Error('ChatGPT changed the response while checking this turn');
  }
  const artifacts = snapshot?.artifacts || [];
  const historyFiles = (assistant.historyFiles || []).filter(file => !artifacts.some(artifact => artifact.name === file.name
    && artifact.phase === 'READY' && artifact.downloadable !== false));
  const historyArtifacts = historyFiles.length ? registerHistoryFiles(bridge, sessionId, { ...assistant, historyFiles }, {
    requestId: turn.id, sourceClientId, turnKey,
  }) : [];
  return { ...snapshot, requestId: turn.id, sourceClientId, session: { ...snapshot?.session, id: sessionId },
    answer: snapshot?.answer || assistant.text, messageId: assistant.id, userTurnKey: userId, turnKey,
    artifacts: [...artifacts, ...historyArtifacts], format: snapshot?.format || 'markdown', sources: assistant.sources,
    source: 'conversation-record', recovered: true };
}

export async function inspectLoopRecovery({ bridge, turnManager, loop, turn, sessionId, signal }) {
  const requestId = loop.turnId;
  const events = turn ? await turnManager.getTurnEvents(requestId, { limit: 1000 }) : [];
  const { key, accepted } = submittedUserTurn(events);
  let userId = messageId(key || turn?.input?.metadata?.restoredUserMessageId);
  // LOOP_SOURCE_CHANGED is emitted at the pre-click admission check. Older stored turns may lack the delivery field.
  const unsent = !userId && !accepted && (turn?.error?.delivery === 'proved_not_started' || turn?.error?.code === 'LOOP_SOURCE_CHANGED');
  if (turn && !userId && !unsent) return blocked('Could not verify which message belongs to the interrupted turn.');

  const clients = () => bridge.health().clients.filter(client => client.ready && client.compatible !== false);
  const sourceId = loop.sourceClientId || turn?.input?.sourceClientId || events.findLast(event =>
    ['prompt.sent', 'request.retry.accepted'].includes(event.type) && event.data?.submittedUserTurnKey === key)?.data?.clientId;
  const matches = clients().filter(client => sourceId ? client.id === sourceId : client.session?.id === sessionId);
  if (matches.length !== 1) return blocked('Open the original conversation in its connected ChatGPT tab, then check again.');
  let [client] = matches;
  const sourceClientId = client.id;
  const readClient = () => clients().find(candidate => candidate.id === sourceClientId);
  if (client.quarantined) return blocked('The original ChatGPT tab is unavailable. Reconnect it and check again.');

  if (client.session?.id !== sessionId) {
    if (loop.recovery.following) return blocked('Return to the original conversation in ChatGPT, then check again.');
    if (client.releasePending && (!client.activeRequest || client.activeRequest.requestId === requestId)) return { state: 'settling' };
    if (!idle(client)) return blocked('Return to the original conversation in ChatGPT, then check again.');
    const selected = await bridge.selectSession(sessionId, { sourceClientId, signal, onlyIfIdle: true });
    if (selected.session?.id !== sessionId) return blocked('Could not reopen the original ChatGPT conversation.');
    client = readClient();
  }
  if (!client || (client.activeRequest?.requestId && client.activeRequest.requestId !== requestId)) {
    return blocked('The original ChatGPT tab is busy with another request.');
  }
  let observation = currentObservation(client, sessionId);
  if (turn && observation?.generation?.state === 'active') {
    return exactGeneration(client, observation, requestId, userId) ? { state: 'waiting' }
      : blocked('ChatGPT is responding to a different or unverified message.');
  }
  if (client.releasePending || client.activeRequest?.requestId === requestId) return { state: 'settling' };

  const history = await bridge.readConversationHistory(sessionId, { sourceClientId, signal, background: true, requireCurrentSession: true });
  signal.throwIfAborted();
  client = readClient();
  if (!client || client.session?.id !== sessionId || client.quarantined) {
    return blocked('The original ChatGPT tab changed while checking this turn.');
  }
  observation = currentObservation(client, sessionId);
  const canonical = history.status === 'available' && history.source === 'conversation-record' && history.conversationId === sessionId;
  const position = !turn && canonical ? rebuiltLoopPosition(loop, history) : null;
  if (position?.user) userId = position.user.id;
  if (history.sourceGenerating || observation?.generation?.state === 'active') {
    return exactGeneration(client, observation, requestId, userId) ? { state: 'waiting' }
      : blocked('ChatGPT is responding to a different or unverified message.');
  }
  if (!idle(client) || history.sourceRequestActive) return blocked('The original ChatGPT tab is busy. Check again when it is idle.');
  if (history.rateLimit) return blocked('ChatGPT is temporarily limiting history reads. Check again after the pause.');
  if (!canonical) return blocked('Could not read the verified conversation history.');
  if (history.partial) return { state: 'settling' };
  const { messages, completedAssistantIds: completed = [] } = history;
  const previous = lastCompletedLoopStep(loop);
  const canSkip = previous && (!loop.maxIterations || loop.iteration < loop.maxIterations);
  const noAnswer = fromIteration => ({ state: 'blocked', sourceClientId, fromIteration, message: 'No completed answer was found for this turn.' });
  if (unsent) {
    if (previous && !await matchesPreviousTurn(turnManager, previous, messages, completed)) {
      return blocked('The original ChatGPT branch no longer ends at the last confirmed Loop turn.');
    }
    return { state: 'retry', sourceClientId };
  }
  if (!turn && !userId) {
    return canSkip && position?.confirmedPrefix ? noAnswer(previous.iteration)
      : blocked('Could not verify which message belongs to the interrupted turn in the rebuilt history.');
  }
  const userIndex = messages.findLastIndex(message => message.role === 'user');
  if (messages[userIndex]?.id !== userId || (observation?.turn?.userKey && messageId(observation.turn.userKey) !== userId)) {
    return blocked('The interrupted message is no longer the latest request on this ChatGPT branch.');
  }
  const assistant = messages.at(-1);
  if (assistant?.role === 'assistant' && completed.includes(assistant.id)) {
    const restored = turn ? null : restoredTurn(loop, userId, sourceClientId, sessionId);
    const response = await readRecoveredAnswer(bridge, { sessionId, sourceClientId, turn: turn || restored, userId, assistant, observation, signal });
    const current = readClient();
    const latestObservation = current && currentObservation(current, sessionId);
    if (current?.session?.id !== sessionId || !idle(current)
      || (latestObservation?.turn?.userKey && messageId(latestObservation.turn.userKey) !== userId)
      || (latestObservation?.turn?.messageId && latestObservation.turn.messageId !== assistant.id)) {
      return blocked('ChatGPT changed the conversation while recovering the answer.');
    }
    return { state: 'ready', response, restoredTurn: restored };
  }

  if (loop.recovery.following && (!loop.recovery.settleUntil || Date.now() < loop.recovery.settleUntil)) return { state: 'settling' };
  // Offer a deliberate skip only if the failed request is on the current branch immediately after the last confirmed step.
  if (canSkip && (position?.confirmedPrefix || await matchesPreviousTurn(turnManager, previous, messages.slice(0, userIndex), completed))) {
    return noAnswer(previous.iteration);
  }
  return blocked('No completed answer was found for this turn.');
}
