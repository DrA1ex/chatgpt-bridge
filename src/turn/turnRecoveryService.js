import { VisibleProgressTracker } from '../visibleProgressTracker.js';
import { submittedUserTurn } from './conversationHistoryView.js';
import { loopCompletesTask } from './promptLoopRules.js';
import {
  clean,
  compactId,
  createAgentMessageWriter,
  nowIso,
  publicTurn,
  TurnItemWrites,
} from './turnManagerSupport.js';

export async function saveRecoveredLoopResponse(runtime, turnId, response, signal, restoredTurn) {
  if (!runtime.claimTurn(turnId, response.sourceClientId)) throw new Error('Wait for the current browser turn to finish, then check again.');
  try {
    signal.throwIfAborted();
    const stored = await runtime.metadataStore.getTurn(turnId);
    const turn = stored || restoredTurn;
    const thread = turn && await runtime.metadataStore.getThread(turn.threadId);
    if (!turn?.input?.metadata?.promptLoopId || thread?.archived || thread?.sessionId !== response.session.id) {
      throw new Error('The interrupted Loop is no longer bound to this ChatGPT conversation');
    }
    if (['completed', 'completed_without_artifact'].includes(turn.status)) return publicTurn(turn);
    if (turn.status !== 'failed') throw new Error('The interrupted turn is no longer available for recovery');

    const restoredUserMessageId = turn.input.metadata.restoredUserMessageId;
    if (restoredUserMessageId && restoredUserMessageId !== response.userTurnKey) {
      throw new Error('ChatGPT no longer shows the rebuilt Loop message');
    }
    if (!stored) {
      const [latest] = await runtime.metadataStore.listTurns({ threadId: turn.threadId, limit: 1 });
      signal.throwIfAborted();
      if (latest) throw new Error('A newer turn exists in this chat. Review its history before continuing.');
      await runtime.metadataStore.createTurn(turn);
    }
    const record = (type, data) => runtime.record(turnId, type, data);
    const { promptLoopMarker, promptLoopSignals } = turn.input.metadata;
    const output = loopCompletesTask(response.answer, promptLoopMarker, promptLoopSignals) ? turn.input.output || {} : {};
    const result = await runtime.resolveExpectedOutput(turnId, output, response, { recovered: true });
    signal.throwIfAborted();
    if (result.type === 'zip') result.sessionId = response.session.id;

    const items = await runtime.metadataStore.listItems({ turnId });
    if (restoredUserMessageId && !items.some(item => item.type === 'user_message')) {
      await runtime.metadataStore.createItem({ id: compactId('item'), threadId: turn.threadId, turnId,
        type: 'user_message', content: { text: turn.input.message, sourceMessageId: restoredUserMessageId, recovered: true } });
    }
    const writer = createAgentMessageWriter({ metadataStore: runtime.metadataStore, threadId: turn.threadId, turnId, record,
      existingItemId: items.findLast(item => item.type === 'agent_message')?.id });
    const itemId = await writer.finish(response);
    if (itemId && response.sources?.length) {
      const item = await runtime.metadataStore.getItem(itemId);
      await runtime.metadataStore.updateItem(itemId, { content: { ...item.content, sources: response.sources } });
    }
    for (const artifact of response.artifacts) {
      if (!artifact.id) continue;
      const existing = items.find(item => item.artifactId === artifact.id);
      const status = artifact.phase === 'FAILED' ? 'failed' : 'completed';
      const content = { artifact, recovered: true };
      const item = existing ? await runtime.metadataStore.updateItem(existing.id, { status, content })
        : await runtime.metadataStore.createItem({ id: compactId('item'), threadId: turn.threadId, turnId,
          type: 'artifact', artifactId: artifact.id, status, content });
      await record('item/artifact/recovered', { item, artifact });
    }
    for (const item of items) {
      if (['reasoning', 'progress'].includes(item.type) && item.status === 'in_progress') {
        await runtime.metadataStore.updateItem(item.id, {
          status: 'completed', content: { ...item.content, active: false, state: 'completed' },
        });
      }
    }
    signal.throwIfAborted();
    const status = runtime.completionStatusForResult(result);
    const updated = await runtime.metadataStore.updateTurn(turnId, { status, completedAt: nowIso(), output: result, error: null });
    await record('turn/recovered', { turn: updated, output: result, source: response.source });
    await record(`turn/${status}`, { turn: updated, output: result, recovered: true });
    return publicTurn(updated);
  } finally { runtime.releaseTurn(turnId); }
}

export async function recoverUntrackedTextTurns(runtime, thread, history, sourceClientId, releasedTurnId = '') {
  if (history.source !== 'conversation-record' || history.partial || history.sourceGenerating || history.sourceRequestActive
    || !Array.isArray(history.completedAssistantIds) || !history.completedAssistantIds.length) return 0;

  if (releasedTurnId) {
    const [turn] = await runtime.metadataStore.listTurns({ threadId: thread.id, limit: 1 });
    if (turn?.id !== releasedTurnId || turn.status !== 'running' || runtime.isTurnActive(turn.id)) return 0;
    // A restart can precede the first concrete URL of a new conversation.
    // The reconciler has verified the submitted user ID against this record.
    const bound = await runtime.metadataStore.bindUnboundThreadSession(thread.id, history.conversationId);
    const current = await runtime.metadataStore.getThread(thread.id);
    if (!current || current.archived || current.sessionId !== history.conversationId) return 0;
    if (bound) runtime.notifyThread(current);
    return await recoverUntrackedTextTurn(runtime, turn, current, history, sourceClientId) ? 1 : 0;
  }
  if (history.conversationId !== thread.sessionId) return 0;
  const turns = await runtime.metadataStore.listTurns({ threadId: thread.id, status: 'running', limit: 1000 });
  let recovered = 0;
  for (const turn of turns) {
    if (await recoverUntrackedTextTurn(runtime, turn, thread, history, sourceClientId)) recovered++;
  }
  return recovered;
}

async function recoverUntrackedTextTurn(runtime, turn, thread, history, sourceClientId) {
  const expected = turn?.input?.output;
  const format = expected?.expected || expected?.format;
  if (runtime.isTurnActive(turn.id) || (format && format !== 'text') || expected?.required
    || (turn.input?.sessionId && turn.input.sessionId !== 'new' && turn.input.sessionId !== thread.sessionId)) return null;

  const events = await runtime.metadataStore.listTurnEvents(turn.id, { limit: 1000 });
  const { key } = submittedUserTurn(events);
  const userIndex = history.messages.findIndex(message => message.role === 'user' && message.id === key);
  if (userIndex < 0) return null;
  const nextUser = history.messages.findIndex((message, index) => index > userIndex && message.role === 'user');
  const answer = history.messages.slice(userIndex + 1, nextUser < 0 ? undefined : nextUser)
    .findLast(message => message.role === 'assistant');
  if (!answer?.text.trim() || !history.completedAssistantIds.includes(answer.id)) return null;

  const items = await runtime.metadataStore.listItems({ turnId: turn.id });
  const latest = await runtime.metadataStore.getTurn(turn.id);
  if (latest?.status !== 'running' || runtime.isTurnActive(turn.id) || !runtime.claimTurn(turn.id, sourceClientId)) return null;
  try {
    return await saveHistoryReply(runtime, turn, thread, items, sourceClientId, key, answer);
  } finally { runtime.releaseTurn(turn.id); }
}

async function saveHistoryReply(runtime, turn, thread, items, sourceClientId, key, answer) {
  const response = {
    requestId: turn.id, answer: answer.text, format: 'markdown', recovered: true,
    userTurnKey: key, messageId: answer.id, sourceClientId, source: 'conversation-record',
    session: { id: thread.sessionId },
    artifacts: items.filter(item => item.type === 'artifact' && item.content?.artifact).map(item => item.content.artifact),
  };
  const writer = createAgentMessageWriter({
    metadataStore: runtime.metadataStore, threadId: thread.id, turnId: turn.id,
    existingItemId: items.findLast(item => item.type === 'agent_message')?.id,
    record: (type, data) => runtime.record(turn.id, type, data),
  });
  await writer.finish(response);
  for (const item of items) {
    if (!['reasoning', 'progress'].includes(item.type) || item.status !== 'in_progress') continue;
    await runtime.metadataStore.updateItem(item.id, {
      status: 'completed', content: { ...item.content, active: false, state: 'completed' },
    });
  }
  const output = await runtime.resolveExpectedOutput(turn.id, turn.input?.output, response, { recovered: true });
  const updated = await runtime.metadataStore.updateTurn(turn.id, { status: 'completed', completedAt: nowIso(), output, error: null });
  await runtime.record(turn.id, 'turn/completed', { turn: updated, output, recovered: true, source: response.source });
  return publicTurn(updated);
}

export async function recoverTurnFromLatestResponse(runtime, id = '', options = {}) {
  await runtime.ready;
  let turn = id ? await runtime.metadataStore.getTurn(id) : null;
  if (!turn) {
    const listFilter = options.threadId ? { threadId: clean(options.threadId), limit: 20 } : { limit: 20 };
    const candidates = await runtime.metadataStore.listTurns(listFilter);
    turn = candidates.find((item) => ['running', 'failed', 'interrupted', 'cancelled'].includes(item.status)) || candidates[0] || null;
  }
  if (!turn && options.allowAdoptedTurn) turn = await runtime.createAdoptedRecoveryTurn(options);
  if (!turn) throw new Error('No turn is available for recovery');

  const source = turn.input?.metadata?.adoptedRecovery ? 'visible-assistant-response' : 'assistant-turn';
  await runtime.record(turn.id, 'turn/recovery.started', { turnId: turn.id, status: turn.status, source, index: options.index || 1 });
  const recoveryRequest = {
    requestId: turn.id,
    sourceClientId: clean(options.sourceClientId),
    timeoutMs: options.timeoutMs || 30_000,
  };
  const turnKey = clean(options.turnKey);
  const response = turnKey && typeof runtime.bridge.recoverResponseByTurnKey === 'function'
    ? await runtime.bridge.recoverResponseByTurnKey({ ...recoveryRequest, turnKey })
    : await runtime.bridge.recoverLatestResponse({ ...recoveryRequest, index: options.index || 1 });

  const recoveredReasoning = new VisibleProgressTracker({
    metadataStore: runtime.metadataStore,
    threadId: turn.threadId,
    turnId: turn.id,
    createId: () => compactId('item'),
    record: (type, data) => runtime.record(turn.id, type, data),
    recovered: true,
  });
  await recoveredReasoning.finalize(response);
  if (response.answer) {
    const item = await runtime.metadataStore.createItem({
      id: compactId('item'), threadId: turn.threadId, turnId: turn.id, type: 'agent_message', status: 'completed',
      content: {
        text: response.answer, blocks: response.responseBlocks || [], codeBlocks: response.codeBlocks || [],
        codeBlockDiagnostics: response.codeBlockDiagnostics || [], parserAudit: response.parserAudit || null,
        format: response.format || '', recovered: true,
      },
    });
    await runtime.record(turn.id, 'item/agentMessage/recovered', { itemId: item.id, chars: response.answer.length });
  }
  for (const artifact of response.artifacts || []) {
    if (!artifact?.id) continue;
    const item = await runtime.metadataStore.createItem({
      id: compactId('item'), threadId: turn.threadId, turnId: turn.id, type: 'artifact', status: 'completed',
      artifactId: artifact.id, content: { artifact, recovered: true },
    });
    await runtime.record(turn.id, 'item/artifact/recovered', { itemId: item.id, artifact });
  }
  if (response.session?.id) await runtime.metadataStore.updateThread(turn.threadId, { sessionId: response.session.id });

  const output = turn.input?.output || {};
  await runtime.record(turn.id, 'recovery.pipeline.started', {
    requestId: response.requestId || response.id || turn.id,
    expected: output.expected || output.format || '',
    required: Boolean(output.required),
    artifactCount: Array.isArray(response.artifacts) ? response.artifacts.length : 0,
    sourceClientId: response.sourceClientId || '',
  });
  let result;
  try {
    result = await runtime.resolveExpectedOutput(turn.id, { ...output, forceArtifactDownload: Boolean(options.force) }, response, { recovered: true });
  } catch (error) {
    await runtime.record(turn.id, 'recovery.pipeline.failed', { message: error.message || String(error), code: error.code || '', recoverable: true });
    throw error;
  }

  const completionStatus = runtime.completionStatusForResult(result);
  const updated = await runtime.metadataStore.updateTurn(turn.id, { status: completionStatus, completedAt: nowIso(), output: result, error: null });
  await runtime.record(turn.id, 'turn/recovered', { turn: updated, output: result, source: response.source || 'latest-assistant-turn' });
  await runtime.record(turn.id, completionStatus === 'completed_without_artifact' ? 'turn/completed_without_artifact' : 'turn/completed', { turn: updated, output: result, recovered: true });
  return publicTurn(updated);
}

export async function resumeActiveTurn(runtime, id = '', options = {}) {
  await runtime.ready;
  const target = typeof runtime.bridge.findActiveRequest === 'function'
    ? runtime.bridge.findActiveRequest({ preferredRequestId: id })
    : null;
  const activeRequest = target?.activeRequest || runtime.bridge.health().activeClient?.activeRequest || null;
  if (!activeRequest?.requestId) throw new Error('No active ChatGPT prompt is running in any connected tab.');

  let turn = id ? await runtime.metadataStore.getTurn(id) : null;
  if (!turn || turn.id !== activeRequest.requestId) turn = await runtime.metadataStore.getTurn(activeRequest.requestId) || turn;
  if (!turn || turn.id !== activeRequest.requestId) {
    const error = new Error(`Active prompt ${activeRequest.requestId} is not a known local project turn.`);
    error.code = 'NO_MATCHING_TURN';
    error.activeRequest = activeRequest;
    throw error;
  }
  if (['completed', 'completed_without_artifact', 'failed', 'interrupted', 'cancelled'].includes(turn.status)) {
    const error = new Error(`Turn ${turn.id} is already ${turn.status}. Use /recover if the browser has newer visible output.`);
    error.code = 'TURN_NOT_RUNNING';
    throw error;
  }
  if (runtime.controllers.has(turn.id)) throw new Error(`Turn ${turn.id} is already tracked locally.`);
  const sourceClientId = target?.clientId || options.sourceClientId || turn.input?.sourceClientId || '';
  const queueClaimed = typeof runtime.claimTurn === 'function';
  if (queueClaimed && !runtime.claimTurn(turn.id, sourceClientId)) {
    throw new Error(`Another turn is already running for browser client ${sourceClientId || '(unbound)'}.`);
  }
  const previousRunning = queueClaimed ? null : runtime.getRunning?.() || null;
  if (!queueClaimed && previousRunning && previousRunning !== turn.id) {
    throw new Error(`Another turn is already running locally: ${previousRunning}`);
  }

  const controller = new AbortController();
  runtime.controllers.set(turn.id, controller);
  if (!queueClaimed) runtime.setRunning(turn.id);
  try {
    turn = await runtime.metadataStore.updateTurn(turn.id, { status: 'running', startedAt: turn.startedAt || nowIso() });
    await runtime.record(turn.id, 'turn/resumed', { turnId: turn.id, activeRequest });
  } catch (error) {
    runtime.controllers.delete(turn.id);
    if (queueClaimed) runtime.releaseTurn(turn.id);
    else runtime.setRunning(previousRunning);
    throw error;
  }

  const artifactItemIds = new Map();
  let artifactUpdateTail = Promise.resolve();
  const writes = new TurnItemWrites();
  let normalDoneReceived = false;
  let normalPipelineStarted = false;
  const answerWriter = createAgentMessageWriter({
    metadataStore: runtime.metadataStore,
    threadId: turn.threadId,
    turnId: turn.id,
    record: (type, data) => runtime.record(turn.id, type, data),
    resumed: true,
  });
  const reasoningTracker = new VisibleProgressTracker({
    metadataStore: runtime.metadataStore,
    threadId: turn.threadId,
    turnId: turn.id,
    createId: () => compactId('item'),
    record: (type, data) => runtime.record(turn.id, type, data),
    resumed: true,
  });

  try {
    const resumeOptions = {
      fullResponse: true,
      expectedRequestId: turn.id,
      sourceClientId,
      timeoutMs: options.timeoutMs || 10_000,
    };
    if (!controller.signal.aborted) resumeOptions.signal = controller.signal;
    const responsePromise = runtime.bridge.resumeActiveRequest({
      onEvent: (event) => runtime.record(turn.id, event.type || 'chat/event', event),
      onThinkingUpdate: (text, payload) => writes.track(reasoningTracker.updateThinking(text, payload)),
      onProgressUpdate: (_text, payload) => writes.track(reasoningTracker.updateItems(payload?.items || payload?.progressItems || [], payload)),
      onAnswerUpdate: (text) => writes.track(answerWriter.update(text)),
      onArtifactUpdate: (artifacts) => {
        const task = artifactUpdateTail.then(async () => {
          for (const artifact of artifacts || []) {
            if (!artifact?.id) continue;
            const status = artifact.phase === 'MATERIALIZING' ? 'in_progress' : artifact.phase === 'FAILED' ? 'failed' : 'completed';
            const existing = artifactItemIds.get(artifact.id);
            const item = existing
              ? await runtime.metadataStore.updateItem(existing, { status, content: { artifact, resumed: true } })
              : await runtime.metadataStore.createItem({
                id: compactId('item'), threadId: turn.threadId, turnId: turn.id, type: 'artifact', status,
                artifactId: artifact.id, content: { artifact, resumed: true },
              });
            artifactItemIds.set(artifact.id, item.id);
            await runtime.record(turn.id, existing ? 'item/artifact/updated' : 'item/artifact/created', { item, artifact, resumed: true });
          }
        });
        artifactUpdateTail = task.catch(() => {});
        return writes.track(task);
      },
    }, resumeOptions);
    responsePromise.catch(() => {});
    if (controller.signal.aborted) {
      runtime.bridge.cancelRequest?.(turn.id, String(controller.signal.reason || 'Cancelled by client'));
    }
    const response = await responsePromise;

    await writes.drain();
    await runtime.record(turn.id, 'normal.done.received', {
      requestId: response.requestId || response.id || turn.id,
      answerLength: String(response.answer || '').length,
      thinkingLength: String(response.thinking || '').length,
      artifactCount: Array.isArray(response.artifacts) ? response.artifacts.length : 0,
      sourceClientId: response.sourceClientId || '',
      turnKey: response.turnKey || '',
    });
    normalDoneReceived = true;
    await reasoningTracker.finalize(response);
    await answerWriter.finish(response);
    if (response.session?.id) await runtime.metadataStore.updateThread(turn.threadId, { sessionId: response.session.id });

    const output = turn.input?.output || {};
    await runtime.record(turn.id, 'normal.pipeline.started', {
      requestId: response.requestId || response.id || turn.id,
      expected: output.expected || output.format || '',
      required: Boolean(output.required),
      artifactCount: Array.isArray(response.artifacts) ? response.artifacts.length : 0,
      sourceClientId: response.sourceClientId || '',
      resumed: true,
    });
    normalPipelineStarted = true;
    const result = await runtime.resolveExpectedOutput(turn.id, output, response, { resumed: true });
    const completionStatus = runtime.completionStatusForResult(result);
    const updated = await runtime.metadataStore.updateTurn(turn.id, { status: completionStatus, completedAt: nowIso(), output: result, error: null });
    await runtime.record(turn.id, completionStatus === 'completed_without_artifact' ? 'turn/completed_without_artifact' : 'turn/completed', { turn: updated, output: result, resumed: true });
    return publicTurn(updated);
  } catch (error) {
    if (normalDoneReceived && !normalPipelineStarted) {
      await runtime.record(turn.id, 'normal.pipeline.missing_after_done', { message: error.message || String(error), resumed: true, recoverable: true });
    } else if (normalPipelineStarted) {
      await runtime.record(turn.id, 'normal.pipeline.failed', { message: error.message || String(error), code: error.code || '', resumed: true, recoverable: true });
    }
    const latest = await runtime.metadataStore.getTurn(turn.id);
    if (['completed', 'completed_without_artifact', 'failed', 'interrupted', 'cancelled'].includes(latest?.status)) throw error;
    const abortReason = String(controller.signal.reason || error.message || '');
    const cancelled = error.name === 'AbortError' && abortReason.toLowerCase().includes('cancel');
    const code = error.name === 'AbortError' ? cancelled ? 'TURN_CANCELLED' : 'TURN_INTERRUPTED' : error.code || 'TURN_FAILED';
    const status = code === 'TURN_CANCELLED' ? 'cancelled' : code === 'TURN_INTERRUPTED' ? 'interrupted' : 'failed';
    const storedError = { code, message: abortReason || error.message || String(error), recoverable: status === 'failed', ...(error.extra ? { extra: error.extra } : {}) };
    const updated = await runtime.metadataStore.updateTurn(turn.id, { status, completedAt: nowIso(), error: storedError });
    await runtime.record(turn.id, status === 'cancelled' ? 'turn/cancelled' : status === 'interrupted' ? 'turn/interrupted' : 'turn/failed', { turn: updated, error: storedError, resumed: true });
    throw error;
  } finally {
    runtime.controllers.delete(turn.id);
    if (queueClaimed) runtime.releaseTurn(turn.id);
    else runtime.setRunning(previousRunning);
    runtime.pump();
  }
}
