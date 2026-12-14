import { clientMatchesSession } from '../bridge/clientSelection.js';
import { isConcreteChatSessionId } from '../browserLaunch.js';
import { checkpointNamingRule } from './checkpointNames.js';

const resumableStatuses = new Set(['failed', 'interrupted', 'stopped']);

export function missingRolloverFile(loop) {
  const last = loop?.history?.at(-1);
  const checkpoint = loop?.checkpointStatus;
  const missing = checkpoint?.code === 'HISTORY_FILE_NOT_FOUND' || checkpoint?.code === 'CHECKPOINT_HISTORY_UNAVAILABLE'
    || (checkpoint?.state === 'none' && loop.policy?.rollover?.checkpoint === 'required');
  return loop?.status === 'blocked' && loop.phase === 'verifying_checkpoint'
    && missing && !loop.pendingRollover && !loop.pendingTurnId
    && loop.decision?.action === 'rollover' && last?.action === 'rollover' && last.turnStatus === 'completed'
    && last.turnId === loop.turnId && last.iteration === loop.iteration
    && last.threadId === loop.currentThreadId && last.sessionId === loop.sessionId;
}

function suspendedAt(loop) {
  return loop.phase === 'paused' && loop.pausedAt > 0 && loop.pausedAt <= loop.finishedAt
    ? loop.pausedAt : loop.finishedAt;
}

export function savedContinuation(loop) {
  if ((!resumableStatuses.has(loop?.status) && !missingRolloverFile(loop))
    || !loop.policy || !loop.params?.message || !loop.finishedAt) return null;
  const completed = loop.history?.findLast(step => step.turnStatus === 'completed');
  const iteration = Math.max(1, loop.iteration, (completed?.iteration || 0) + 1);
  if ((loop.maxIterations > 0 && iteration > loop.maxIterations)
    || (loop.deadlineAt && loop.deadlineAt <= suspendedAt(loop))) return null;
  return { completed, iteration };
}

export function requireSavedContinuation(loop, finishedAt) {
  const plan = savedContinuation(loop);
  if (!plan || loop.finishedAt !== finishedAt) throw new Error('This saved Loop changed. Reopen Loop and select it again.');
  return plan;
}

export function sameChatContinuation(loop) {
  if (loop.status === 'stopped' || loop.pendingTurnId
    || !isConcreteChatSessionId(loop.sessionId) || !loop.turnId) return null;
  const completed = savedContinuation(loop)?.completed;
  if (completed?.turnId !== loop.turnId) return null;
  if (missingRolloverFile(loop)) return { canContinueHere: true };
  const pending = loop.pendingRollover;
  if (pending) {
    if (pending.target || pending.fromThreadId !== loop.currentThreadId || pending.fromSessionId !== loop.sessionId) return null;
    return { canContinueHere: true };
  }
  // A previous decision alone does not establish that the current turn ended.
  if (loop.status !== 'interrupted' || completed !== loop.history.at(-1) || completed.iteration !== loop.iteration
    || completed.threadId !== loop.currentThreadId || completed.sessionId !== loop.sessionId) return null;
  if (loop.phase === 'recovered' && completed.recovered
    && ['continue', 'checkpoint', 'rollover'].includes(completed.action)) return { canContinueHere: true };
  if (!['paused', 'waiting'].includes(loop.phase) || !['continue', 'checkpoint'].includes(completed.action)) return null;
  return { canContinueHere: true, reason: 'Bridge restarted between turns. The last response was saved.' };
}

export function turnsSinceChatLimitReset(loop) {
  const chat = loop.chats.at(-1);
  return chat.completedTurns - (chat.turnsAtReset || 0);
}

export function resumeSavedLoop(loop, thread, sourceClientId, continueRequest) {
  const { id: threadId, sessionId } = thread;
  const chats = [...loop.chats];
  const last = chats.at(-1);
  const limit = loop.policy.rollover.maxTurnsPerChat;
  if (last?.threadId !== threadId || last.sessionId !== sessionId) {
    chats.push({ threadId, sessionId, completedTurns: 0 });
  } else if (limit && turnsSinceChatLimitReset(loop) >= limit) {
    // An explicit choice to stay grants another interval. Recovery still needs the full chat count.
    chats[chats.length - 1] = { ...last, turnsAtReset: last.completedTurns };
  }
  const continuedAt = Date.now();
  return { ...loop, currentThreadId: threadId, sessionId, sourceClientId, chats, continuedAt, continueRequest,
    params: { ...loop.params, autoOpenTab: false }, status: 'running', phase: 'preparing', finishedAt: 0,
    deadlineAt: loop.deadlineAt ? loop.deadlineAt + (continuedAt - suspendedAt(loop)) : 0,
    reason: '', decision: null, recovery: null, pendingRollover: null, turnId: '', pendingTurnId: '', nextIterationAt: 0, attempt: null,
    pauseRequested: false, pausedAt: 0, checking: false,
  };
}

export async function continuationDestination(turnManager, threadId, sessionId) {
  const thread = threadId && await turnManager?.getThread(threadId);
  if (!thread || thread.archived || !isConcreteChatSessionId(thread.sessionId) || (sessionId && sessionId !== thread.sessionId)) {
    throw new Error('Choose a connected ChatGPT conversation to continue a saved Loop.');
  }
  return thread;
}

export async function listSavedContinuations(turnManager, runs, destination) {
  const inDestination = loop => loop.currentThreadId === destination.id || loop.sessionId === destination.sessionId;
  const candidates = [...runs].filter(savedContinuation)
    .sort((a, b) => Number(inDestination(b)) - Number(inDestination(a)) || b.finishedAt - a.finishedAt);
  return Promise.all(candidates.map(async loop => {
    const source = await turnManager.getThread(loop.currentThreadId);
    return { id: loop.id, title: source?.title || loop.scenario || loop.params.message.split('\n')[0].slice(0, 100),
      status: loop.status, finishedAt: loop.finishedAt, inDestination: inDestination(loop) };
  }));
}

export function continuationClient(bridge, sessionId, sourceClientId) {
  const clients = bridge?.health().clients || [];
  const client = clients.find(candidate => candidate.id === sourceClientId && candidate.ready
    && candidate.compatible !== false && !candidate.quarantined && clientMatchesSession(candidate, sessionId));
  if (!client) throw new Error('Open the destination conversation in a connected ChatGPT tab to continue.');
  if (client.activeRequest?.requestId || client.releasePending || client.tabObservation?.generation?.state === 'active') {
    throw new Error('Wait for ChatGPT to finish in the destination tab before continuing.');
  }
  return client.id;
}

export async function continuationDraft(turnManager, loop, completed, sessionId) {
  const goal = loop.params.message;
  const parts = ['Continue the original task from the remaining work. Use the context already available in this chat.',
    `Original task:\n${goal}`];
  if (missingRolloverFile(loop) && loop.sessionId === sessionId && loop.policy.checkpoint?.enabled) {
    parts.push(`Please create a fresh checkpoint of the current work and include its download link in this reply. ${checkpointNamingRule(loop.policy.checkpoint)}`);
  }
  if (completed?.turnId && loop.sessionId !== sessionId) {
    const turn = await turnManager.getTurn(completed.turnId);
    const output = turn?.output;
    let answer = output?.answer || output?.response?.answer || output?.text;
    if (!answer) {
      const items = await turnManager.getItems({ turnId: completed.turnId });
      answer = items.findLast(item => item.type === 'agent_message' && item.status === 'completed')?.content?.text;
    }
    if (typeof answer === 'string' && answer.trim()) parts.push(`Last saved response (excerpt):\n${answer.trim().slice(-6000)}`);
  }
  return parts.join('\n\n');
}
