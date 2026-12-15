import { createHash, randomBytes } from 'node:crypto';
import { AsyncMutex } from '../mutex.js';
import { log } from '../logger.js';
import { checkpointInstruction, CONVERSATION_LIMIT, editLoopSettings, evaluateLoopAdmission, evaluateLoopTurn, loopDeadline, makeLoopSignals, normalizeLoopRules, renderRolloverOpener } from './promptLoopRules.js';
import { isConcreteChatSessionId } from '../browserLaunch.js';
import { createLoopTabActivity } from './loopTabActivity.js';
import { PromptLoopStore } from './promptLoopStore.js';
import { planLoopRollover, prepareLoopRollover } from './loopRollover.js';
import { publicLoop, runRecord } from './promptLoopStatus.js';
import { reconcileInterruptedStep, inspectLoopRecovery, isLoopConversationFailure, lastCompletedLoopStep, loopAttemptMessage, restoreRunningLoop } from './promptLoopRecovery.js';
import {
  continuationClient, continuationDestination, continuationDraft,
  listSavedContinuations, requireSavedContinuation, resumeSavedLoop, turnsSinceChatLimitReset,
} from './loopContinuation.js';

export { hasCompletionMarker, loopPrompt } from './promptLoopRules.js';

const TERMINAL = new Set(['completed', 'completed_without_artifact', 'failed', 'cancelled', 'interrupted']);
const TERMINAL_EVENTS = new Set([...TERMINAL].map(status => 'turn/' + status));
const continuation = 'Continue the original task using the plan and results already recorded in this conversation.';

function turnOptions(params, message, keepAttachmentIds) {
  const { cwd, model, effort, reasoning_effort, autoOpenTab, project, output, outputFormat, metadata } = params;
  return { message, cwd, model, effort, reasoning_effort, autoOpenTab, project, output, outputFormat, metadata,
    ...(keepAttachmentIds ? { attachments: params.attachments || params.fileIds } : {}) };
}

export class PromptLoopController {
  #loops = new Map();
  #admission = new AsyncMutex();

  constructor({ turnManager, bridge, store = new PromptLoopStore(), files, checkpoints, rollover, notify = () => {}, checkIntervalMs = 5_000, continuationDelayMs = 3_000 }) {
    this.turnManager = turnManager;
    this.bridge = bridge;
    this.store = store;
    this.files = files;
    this.checkpoints = checkpoints;
    this.rollover = rollover;
    this.notify = notify;
    this.publishTabActivity = createLoopTabActivity(bridge, turnManager, this.#loops);
    this.checkIntervalMs = checkIntervalMs;
    this.continuationDelayMs = continuationDelayMs;
    this.ready = this.#restore();
    this.ready.catch(error => log('Could not load Loop history', { message: error.message }));
    turnManager?.on?.('notification', ({ method, params }) => {
      if (!TERMINAL_EVENTS.has(method)) return;
      const loop = [...this.#loops.values()].find(value => value.status === 'running' && value.turnId === params.turnId);
      if (loop) void this.#check(loop);
      else if (method === 'turn/completed') {
        void this.ready.then(() => this.#admission.runExclusive(async () => {
          const saved = [...this.#loops.values()].find(run => run.status === 'interrupted' && run.turnId === params.turnId);
          if (!saved) return;
          const updated = await reconcileInterruptedStep(this.turnManager, saved);
          if (!updated) return;
          await this.store.saveRun(runRecord(updated));
          this.#loops.set(updated.id, updated);
          this.#notify(updated);
        })).catch(error => log('Could not reconcile interrupted Loop', { message: error.message }));
      }
    });
  }

  async #restore() {
    for (const loop of await this.store.loadRuns()) {
      const hadTransportFields = loop.params && ['token', 'apiToken', 'api_token'].some(key => Object.hasOwn(loop.params, key));
      if (hadTransportFields) loop.params = turnOptions(loop.params, loop.params.message, !this.files);
      const running = loop.status === 'running';
      if (running) restoreRunningLoop(loop);
      const updated = await reconcileInterruptedStep(this.turnManager, loop).catch(error => {
        log('Could not verify interrupted Loop reply', { loopId: loop.id, message: error.message });
        return null;
      });
      if (updated || (running && loop.status === 'interrupted') || hadTransportFields) await this.store.saveRun(runRecord(updated || loop));
      this.#loops.set(loop.id, updated || loop);
    }
  }

  #forThread(threadId) {
    if (!threadId) return [];
    return [...this.#loops.values()].filter(loop => loop.threadId === threadId || loop.currentThreadId === threadId
      || loop.chats.some(chat => chat.threadId === threadId)).reverse();
  }

  #runningIn(threadId) {
    return [...this.#loops.values()].find(loop => loop.currentThreadId === threadId && loop.status === 'running');
  }

  isRunningIn(threadId) { return Boolean(this.#runningIn(threadId)); }

  get(threadId) {
    return publicLoop(this.#runningIn(threadId) || this.#forThread(threadId)[0]);
  }

  list(threadId) { return this.#forThread(threadId).slice(0, 30).map(publicLoop); }

  rebuildTurnIds(threadId) {
    const [loop] = this.#forThread(threadId);
    if (loop?.currentThreadId !== threadId || !['failed', 'interrupted'].includes(loop.status)
      || !isLoopConversationFailure(loop.decision)) return [];
    return [loop.turnId, lastCompletedLoopStep(loop)?.turnId].filter(Boolean);
  }

  activity() {
    const activity = new Map();
    for (const loop of [...this.#loops.values()].reverse()) {
      if (!activity.has(loop.currentThreadId)) {
        const status = loop.status === 'running' && loop.phase === 'paused' ? 'paused' : loop.status;
        activity.set(loop.currentThreadId, { turnId: loop.turnId, status, at: loop.finishedAt ?? loop.startedAt });
      }
    }
    return activity;
  }

  async update({ threadId, loopId, expectedRevision, limits, instruction }) {
    await this.ready;
    const loop = this.#runningIn(threadId);
    if (!loop || loop.id !== loopId) throw new Error('This Loop is no longer running in this chat');
    return loop.transitions.runExclusive(async () => {
      if (this.#runningIn(threadId) !== loop) throw new Error('This Loop is no longer running in this chat');
      if (expectedRevision !== loop.settingsRevision) throw new Error('Loop settings changed. Reopen Edit run to load the latest settings.');
      const { policy, changes, instruction: nextInstruction } = editLoopSettings(loop.policy, limits, instruction);
      if (nextInstruction?.text !== loop.instruction?.text || nextInstruction?.scope !== loop.instruction?.scope) {
        if (nextInstruction !== undefined) changes.instruction = nextInstruction?.scope ?? 'cleared';
      }
      const effectiveFrom = loop.iteration + 1;
      if (!Object.keys(changes).length) return { loop: publicLoop(loop), effectiveFrom, changed: false };
      const revision = loop.settingsRevision + 1;
      const edit = { at: Date.now(), effectiveFrom, changes, revision };
      const updated = {
        policy, maxIterations: policy.maxIterations, settingsRevision: revision,
        instruction: nextInstruction === undefined ? loop.instruction : nextInstruction,
        settingsHistory: [...loop.settingsHistory, edit],
      };
      await this.store.saveRun(runRecord({ ...loop, ...updated }));
      if (loop.status !== 'running') throw new Error('This Loop is no longer running');
      Object.assign(loop, updated);
      this.#notify(loop);
      return { loop: publicLoop(loop), effectiveFrom, changed: true };
    });
  }

  async setPaused({ threadId, loopId }, pauseRequested) {
    await this.ready;
    const loop = this.#runningIn(threadId);
    if (!loop || loop.id !== loopId) throw new Error('This Loop is no longer running in this chat');
    return loop.transitions.runExclusive(async () => {
      if (this.#runningIn(threadId) !== loop) throw new Error('This Loop is no longer running in this chat');
      if (loop.pauseRequested !== pauseRequested) {
        const patch = { pauseRequested };
        if (pauseRequested && loop.nextIterationAt) {
          Object.assign(patch, { phase: 'paused', pausedAt: Date.now() });
        } else if (loop.phase === 'paused') {
          const pausedFor = Date.now() - loop.pausedAt;
          Object.assign(patch, { phase: 'waiting', pausedAt: 0,
            deadlineAt: loop.deadlineAt ? loop.deadlineAt + pausedFor : 0 });
        }
        await this.store.saveRun(runRecord({ ...loop, ...patch }));
        if (loop.status !== 'running') throw new Error('This Loop is no longer running');
        Object.assign(loop, patch);
        if (patch.phase === 'paused') this.#clearLoopTimers(loop);
        if (patch.phase === 'waiting') {
          this.#scheduleDeadline(loop);
          this.#scheduleCheck(loop);
        }
        this.#notify(loop);
      }
      return { loop: publicLoop(loop) };
    });
  }

  async recover({ threadId, loopId, turnId, fromIteration }) {
    await this.ready;
    return this.#admission.runExclusive(async () => {
      const loop = this.#forThread(threadId)[0];
      if (!this.bridge || loop?.id !== loopId || loop.currentThreadId !== threadId || loop.turnId !== turnId
        || !isLoopConversationFailure(loop.decision)) throw new Error('This Loop attempt is no longer available for recovery');
      if (loop.status === 'running' && loop.phase === 'recovering') return { loop: publicLoop(loop) };
      if (!['failed', 'interrupted'].includes(loop.status)) throw new Error('This Loop attempt is no longer interrupted');
      if (fromIteration != null && fromIteration !== loop.recovery?.fromIteration) {
        throw new Error('Check the original chat again before continuing from an earlier turn');
      }
      const thread = await this.turnManager.getThread(threadId);
      const sessionId = loop.sessionId || thread?.sessionId;
      if (!thread || thread.archived || thread.sessionId !== sessionId || !isConcreteChatSessionId(sessionId)) {
        throw new Error('Could not verify the original ChatGPT conversation for this Loop');
      }
      if ([...this.#loops.values()].some(other => other !== loop && other.status === 'running'
        && (other.currentThreadId === threadId || other.sessionId === sessionId))) {
        throw new Error('Another Loop is running in this ChatGPT conversation');
      }
      const [latest] = await this.turnManager.listTurns({ threadId, limit: 1 });
      if (latest && latest.id !== turnId) throw new Error('A newer turn exists in this chat. Review its history before continuing.');
      if (!latest && !thread.metadata?.importedChat) throw new Error('The saved Loop turn is unavailable in this chat.');

      const deadlineAt = loop.deadlineAt ? loop.deadlineAt + (Date.now() - loop.finishedAt) : 0;
      const patch = { status: 'running', phase: 'recovering', finishedAt: 0, deadlineAt, nextIterationAt: 0,
        recovery: { requestedIteration: fromIteration, waiting: false }, abort: new AbortController(), transitions: new AsyncMutex() };
      await this.store.saveRun(runRecord({ ...loop, ...patch }));
      Object.assign(loop, patch);
      this.#notify(loop);
      this.#scheduleDeadline(loop);
      void this.#check(loop);
      return { loop: publicLoop(loop) };
    });
  }

  async listContinuations({ threadId }) {
    await this.ready;
    const destination = await continuationDestination(this.turnManager, threadId);
    return { loops: await listSavedContinuations(this.turnManager, this.#loops.values(), destination) };
  }

  async previewContinuation({ threadId, loopId, finishedAt }) {
    await this.ready;
    const thread = await continuationDestination(this.turnManager, threadId);
    const loop = this.#loops.get(loopId);
    const plan = requireSavedContinuation(loop, finishedAt);
    const message = await continuationDraft(this.turnManager, loop, plan.completed, thread.sessionId);
    return { message, sessionId: thread.sessionId };
  }

  async continueSaved({ threadId, sessionId, sourceClientId, loopId, finishedAt, message, attachments = [], idempotencyKey }) {
    await this.ready;
    return this.#admission.runExclusive(async () => {
      const loop = this.#loops.get(loopId);
      const task = typeof message === 'string' ? message.trim() : '';
      if (!task || !idempotencyKey || !Array.isArray(attachments)) throw new Error('Provide a continuation message and submission ID.');
      const fingerprint = createHash('sha256').update(JSON.stringify([threadId, sessionId, task, attachments])).digest('hex');
      if (loop?.continueRequest?.key === idempotencyKey) {
        if (loop.continueRequest.fingerprint !== fingerprint) throw new Error('This submission ID belongs to another continuation.');
        const turnId = loop.pendingTurnId || loop.turnId;
        return { loop: publicLoop(loop), turn: turnId ? await this.turnManager.getTurn(turnId) : null };
      }
      const plan = requireSavedContinuation(loop, finishedAt);
      if (!sessionId) throw new Error('The destination ChatGPT conversation must be selected.');
      const thread = await continuationDestination(this.turnManager, threadId, sessionId);
      if ([...this.#loops.values()].some(other => other.status === 'running'
        && (other.currentThreadId === threadId || other.sessionId === sessionId))) throw new Error('A Loop is already running in this chat.');
      const turns = await this.turnManager.listTurns({ threadId, limit: 1000 });
      if (turns.some(turn => !TERMINAL.has(turn.status))
        || [loop.turnId, loop.pendingTurnId].some(id => id && this.turnManager.isTurnActive?.(id))) {
        throw new Error('Wait for the current turn to finish before continuing the Loop.');
      }
      const clientId = continuationClient(this.bridge, sessionId, sourceClientId);
      const extraFiles = this.files ? await this.files.capture(attachments) : [];
      const resumed = resumeSavedLoop(loop, thread, clientId, { key: idempotencyKey, fingerprint });
      resumed.abort = new AbortController();
      resumed.transitions = new AsyncMutex();
      return this.#begin(resumed, { task, attachments: this.files ? extraFiles.map(file => file.id) : attachments, extraFiles, project: null },
        { iteration: plan.iteration, attemptKey: idempotencyKey });
    });
  }

  async #scenario(params) {
    if (!params.scenarioId) return null;
    const scenario = (await this.store.scenarios()).find(item => item.id === params.scenarioId);
    if (!scenario) throw new Error('Loop scenario not found');
    return scenario;
  }

  async #attachments(params, scenario, options) {
    if (!this.files) return { workflow: [], initial: [], all: [] };
    const saved = scenario?.attachments || [];
    const plannedIds = params.workflowAttachments;
    const pinned = plannedIds === undefined ? saved : saved.filter(file => Array.isArray(plannedIds) && plannedIds.includes(file.id));
    await this.files.verify(pinned.map(file => file.id), pinned);
    const workflow = params.workflowAttachments === undefined
      ? saved : await this.files.capture(params.workflowAttachments, options);
    const initial = await this.files.capture(params.attachments || params.fileIds, options);
    const all = [...new Map([...workflow, ...initial].map(file => [file.id, file])).values()];
    if (all.length > 32) throw new Error('Choose up to 32 attachments including workflow files');
    return { workflow, initial, all };
  }

  async preflightFiles(params) {
    const scenario = await this.#scenario(params);
    const { all } = await this.#attachments(params, scenario, { retain: false });
    return { verified: all.length };
  }

  async preview(params) {
    const scenario = await this.#scenario(params);
    const policy = normalizeLoopRules(params.rules ?? scenario?.rules, params.maxIterations);
    const { workflow, all: attachments } = await this.#attachments(params, scenario, { retain: false });
    const thread = params.threadId ? await this.turnManager.getThread(params.threadId) : null;
    const checkpoint = this.checkpoints && thread && policy.rollover.checkpoint !== 'none'
      ? await this.checkpoints.select(thread.id, policy.checkpoint, {
        preview: true, requireFresh: true, sourceClientId: params.sourceClientId || thread.metadata?.sourceClientId || '',
      }) : null;
    const plan = planLoopRollover(policy, { attachments, workflowAttachments: workflow,
      prompt: String(params.message || '').trim(), sessionId: thread?.sessionId || '', checkpoint });
    return { attachments, workflowAttachments: workflow, checkpoint, ...plan };
  }

  async prepareRollover(request) {
    await this.ready;
    const { threadId, loopId, finishedAt } = request;
    const loop = this.#loops.get(loopId);
    if (!this.#forThread(threadId).includes(loop) || loop.status === 'running' || loop.finishedAt !== finishedAt) {
      throw new Error('This saved Loop changed. Reopen Loop and select it again.');
    }
    const draft = await prepareLoopRollover(loop, request, this);
    if (this.#loops.get(loopId) !== loop || loop.status === 'running' || loop.finishedAt !== finishedAt) {
      throw new Error('This saved Loop changed. Reopen Loop and select it again.');
    }
    return draft;
  }

  async #publish(loop) {
    await this.store.saveRun(runRecord(loop));
    this.#notify(loop);
  }

  #notify(loop) {
    try { this.publishTabActivity(loop); this.notify(publicLoop(loop)); }
    catch (error) { log('Loop status notification failed', { loopId: loop.id, message: error.message }); }
  }

  // Notifications only accelerate the persisted turn check. A per-run claim
  // makes repeated terminal notifications and timer ticks harmless.
  #scheduleCheck(loop) {
    if (loop.status !== 'running' || loop.phase === 'paused' || loop.timer || loop.checking) return;
    loop.timer = setTimeout(() => {
      loop.timer = null;
      void this.#check(loop);
    }, loop.nextIterationAt ? Math.max(0, loop.nextIterationAt - Date.now()) : this.checkIntervalMs);
    loop.timer.unref?.();
  }

  async #check(loop) {
    if (loop.checking || loop.status !== 'running' || loop.phase === 'paused') return;
    loop.checking = true;
    try { await loop.transitions.runExclusive(() => loop.status === 'running' && loop.phase !== 'paused' && this.#advance(loop)); }
    catch (error) {
      if (loop.status === 'running') {
        const failed = loop.phase === 'recovering' ? this.#failRecovery(loop, error.message || String(error))
          : this.#finish(loop, 'failed', error.message || String(error));
        await failed.catch(saveError => {
          log('Could not persist Loop failure', { loopId: loop.id, message: saveError.message });
        });
      }
    } finally {
      loop.checking = false;
      this.#scheduleCheck(loop);
    }
  }

  #clearLoopTimers(loop) {
    clearTimeout(loop.timer);
    clearTimeout(loop.deadlineTimer);
    loop.timer = null;
    loop.deadlineTimer = null;
  }

  #scheduleDeadline(loop) {
    if (!loop.deadlineAt) return;
    loop.deadlineTimer = setTimeout(() => {
      loop.decision = { rule: 'Run time limit', action: 'blocked', reason: 'Run time limit reached' };
      void this.#finish(loop, 'blocked', loop.decision.reason, { cancel: true }).catch(error => log('Loop deadline failed', { message: error.message }));
    }, Math.max(0, loop.deadlineAt - Date.now()));
    loop.deadlineTimer.unref?.();
  }

  async #finish(loop, status, reason = '', { cancel = false } = {}) {
    if (loop.status !== 'running') return;
    const turnId = cancel && !loop.nextIterationAt ? loop.pendingTurnId || loop.turnId : '';
    this.#clearLoopTimers(loop);
    loop.pauseRequested = false;
    loop.nextIterationAt = 0;
    loop.status = status;
    loop.reason = reason;
    loop.finishedAt = Date.now();
    loop.abort.abort(reason);
    log('Prompt loop stopped', { loopId: loop.id, turnId: loop.turnId, iteration: loop.iteration, status, reason });
    try { await this.#publish(loop); }
    finally { if (turnId) await this.turnManager.cancelTurn(turnId, `Loop cancelled: ${reason}`); }
  }

  async #failRecovery(loop, message, fromIteration) {
    loop.recovery = { message, ...(fromIteration ? { fromIteration } : {}) };
    loop.phase = 'turn';
    await this.#finish(loop, 'failed', loop.reason);
  }

  async start(params = {}) {
    if (!this.turnManager?.startTurn || !this.turnManager?.on) throw new Error('Prompt loops are unavailable in this server instance');
    await this.ready;
    return this.#admission.runExclusive(async () => {
      const startKey = String(params.idempotencyKey || '');
      if (startKey) {
        const existing = [...this.#loops.values()].find(loop => loop.startKey === startKey);
        if (existing) {
          const threadId = params.threadId || params.thread_id;
          if ((threadId && threadId !== existing.threadId)
            || (typeof params.message === 'string' && params.message.trim() !== existing.params?.message)) {
            throw new Error('Loop idempotency key already belongs to a different start');
          }
          const turnId = existing.pendingTurnId || existing.turnId;
          return { loop: publicLoop(existing), turn: turnId ? await this.turnManager.getTurn(turnId) : null };
        }
      }
      const prompt = String(params.message || '').trim();
      if (!prompt) throw new Error('Loop prompt is empty');
      const scenario = await this.#scenario(params);
      const policy = normalizeLoopRules(params.rules ?? scenario?.rules, params.maxIterations);
      renderRolloverOpener(policy, { prompt, sessionId: '' });

      const requestedThread = params.threadId || params.thread_id;
      const thread = requestedThread
        ? await this.turnManager.getThread(requestedThread)
        : await this.turnManager.createThread({ title: params.title, cwd: params.cwd });
      if (!thread || thread.archived) throw new Error('Choose an active thread before starting a loop');
      const sessionId = isConcreteChatSessionId(thread.sessionId) ? thread.sessionId : '';
      if ((sessionId && params.newSession) || (params.sessionPolicy && params.sessionPolicy !== 'reuse')
        || (params.sessionId && params.sessionId !== sessionId)) throw new Error('Loop must reuse the selected conversation');
      if ([...this.#loops.values()].some(loop => loop.status === 'running'
        && (loop.currentThreadId === thread.id || (sessionId && loop.sessionId === sessionId)))) {
        throw new Error('A loop is already running in this ChatGPT conversation');
      }
      const turns = await this.turnManager.listTurns({ threadId: thread.id, limit: 1000 });
      if (turns.some(turn => !TERMINAL.has(turn.status))) throw new Error('Wait for the current turn to finish before starting a loop');
      const sourceClientId = params.sourceClientId || params.clientId || thread.metadata?.sourceClientId || '';
      const { workflow: workflowAttachments, all: attachments } = await this.#attachments(params, scenario);
      const startedAt = Date.now();
      const loop = {
        id: randomBytes(16).toString('hex'), threadId: thread.id, currentThreadId: thread.id,
        sessionId, sourceClientId, status: 'running', phase: 'preparing', startedAt,
        iteration: 0, maxIterations: policy.maxIterations, turnId: '', nextIterationAt: 0,
        startKey, scenario: scenario?.name || '', policy, signals: makeLoopSignals(policy),
        settingsRevision: 0, settingsHistory: [], transitions: new AsyncMutex(), pauseRequested: false,
        errors: 0, noProgress: 0, rollovers: 0, completedTurns: 0, history: [],
        checkpoints: [], checkpointDigests: [], checkpointFailures: [], chats: [{ threadId: thread.id, sessionId, completedTurns: 0 }],
        attachments, workflowAttachments, abort: new AbortController(),
        params: structuredClone(turnOptions(params, prompt, !this.files)),
      };
      loop.deadlineAt = loopDeadline(policy, startedAt);
      const attachmentIds = this.files ? attachments.map(file => file.id) : loop.params.attachments;
      return this.#begin(loop, { task: prompt, attachments: attachmentIds, project: loop.params.project });
    });
  }

  async #begin(loop, attempt, options) {
    await this.store.saveRun(runRecord(loop));
    if (loop.continuedAt) this.#loops.delete(loop.id);
    this.#loops.set(loop.id, loop);
    this.#notify(loop);
    this.#scheduleDeadline(loop);
    try {
      const turn = await loop.transitions.runExclusive(() => this.#submit(loop, attempt, options));
      return { loop: publicLoop(loop), turn };
    } catch (error) {
      await this.#finish(loop, 'failed', error.message || String(error));
      throw error;
    } finally { this.#scheduleCheck(loop); }
  }

  async #submit(loop, attempt = { task: continuation, attachments: [], project: null },
    { retry = false, replacesTurn = '', iteration = replacesTurn ? loop.iteration : loop.iteration + 1, attemptKey = replacesTurn } = {}) {
    const { signal } = loop.abort;
    signal.throwIfAborted();
    const thread = await this.turnManager.getThread(loop.currentThreadId);
    signal.throwIfAborted();
    if (!thread || thread.archived || (isConcreteChatSessionId(thread.sessionId) ? thread.sessionId : '') !== loop.sessionId) {
      throw new Error('Loop conversation changed or was archived');
    }
    const extraFiles = attempt.extraFiles || [];
    if (this.files) await this.files.verify(attempt.attachments, loop.attachments, loop.checkpoints, extraFiles);
    signal.throwIfAborted();
    const instruction = !retry && iteration > 1 ? loop.instruction : null;
    if (instruction) attempt = { ...attempt, task: `${attempt.task}\n\n${instruction.text}` };
    if (!retry) attempt.checkpointInstruction = checkpointInstruction(loop, turnsSinceChatLimitReset(loop), iteration);
    const effective = attempt.effective;
    const message = loopAttemptMessage(loop, attempt);
    loop.phase = 'submitting';
    loop.nextIterationAt = 0;
    loop.attempt = attempt;
    const suffix = attemptKey ? `_retry_${createHash('sha256').update(attemptKey).digest('hex').slice(0, 16)}` : '';
    const plannedTurnId = `turn_loop_${loop.id}_${iteration}${suffix}`;
    loop.pendingTurnId = plannedTurnId;
    await this.#publish(loop);
    signal.throwIfAborted();
    const binding = loop.sourceClientId ? {
      sourceClientId: loop.sourceClientId, sessionId: loop.sessionId,
      ...(attempt.rollover ? { launchToken: loop.pendingRollover.launchToken, browserTabId: loop.pendingRollover.target.browserTabId,
        previousSessionIds: loop.chats.slice(0, -1).map(chat => chat.sessionId) } : {}),
    } : undefined;
    const { turn } = await this.turnManager.startTurn({
      ...loop.params, threadId: loop.currentThreadId, sessionId: loop.sessionId, sourceClientId: loop.sourceClientId,
      newSession: !loop.sessionId, sessionPolicy: loop.sessionId ? 'reuse' : 'new_per_turn',
      message, input: message, id: plannedTurnId,
      ...(attempt.rollover ? { autoOpenTab: false } : {}),
      attachments: effective?.attachments || attempt.attachments, fileIds: [], project: effective ? null : attempt.project,
      metadata: { ...loop.params.metadata, promptLoopId: loop.id, promptLoopIteration: iteration,
        promptLoopMarker: loop.signals.completion, promptLoopTask: attempt.task,
        promptLoopSignals: loop.signals.custom.map(({ marker, action }) => ({ marker, action })) },
    }, { idempotencyKey: `loop:${loop.id}:${iteration}${suffix}`, signal, loopBinding: binding,
      ...(this.files ? { beforeBrowserDispatch: async ({ message: effectiveMessage, attachments = [], projectFileId }) => {
        signal.throwIfAborted();
        await this.files.verify(attachments.filter(id => id !== projectFileId), loop.attachments, loop.checkpoints, extraFiles);
        signal.throwIfAborted();
        if (iteration === 1 && projectFileId) {
          const [projectFile] = await this.files.capture([projectFileId], { signal });
          signal.throwIfAborted();
          if (!loop.attachments.some(file => file.id === projectFile.id)) loop.attachments.push(projectFile);
        }
        attempt.effective = { message: effectiveMessage, attachments };
        await this.#publish(loop);
      } } : {}),
    });
    loop.iteration = iteration;
    if (instruction?.scope === 'next') loop.instruction = null;
    loop.turnId = turn.id;
    loop.pendingTurnId = '';
    if (loop.status !== 'running') {
      await this.turnManager.cancelTurn(turn.id, 'Loop cancelled during turn admission');
    } else {
      loop.phase = 'turn';
    }
    await this.#publish(loop);
    return turn;
  }

  async #advance(loop) {
    if (!loop.turnId) return;
    if (loop.phase === 'recovering' && !await this.#advanceRecovery(loop)) return;
    if (loop.nextIterationAt) {
      if (Date.now() < loop.nextIterationAt) return;
      const previous = loop.decision;
      const last = loop.history.at(-1);
      const decision = evaluateLoopAdmission({
        ...loop, completedTurnsInChat: turnsSinceChatLimitReset(loop), turnStatus: last.turnStatus, errorCode: last.errorCode,
      }, Object.hasOwn(previous, 'beforeChatLimit') ? previous.beforeChatLimit : previous);
      if (decision.action !== previous.action || decision.reason !== previous.reason) {
        loop.decision = decision;
        loop.history.push({ ...last, at: Date.now(), ...decision });
      }
      if (decision.action === 'rollover') {
        loop.nextIterationAt = 0;
        return this.#rollover(loop);
      }
      if (decision.action === 'blocked' || decision.action === 'limit') return this.#finish(loop, decision.action, decision.reason);
      const retry = decision.action === 'retry';
      await this.#submit(loop, retry ? loop.attempt : undefined, { retry });
      return;
    }
    const turn = await this.turnManager.getTurn(loop.turnId);
    if (!turn) return this.#finish(loop, 'failed', 'Current loop turn was not found');
    if (!TERMINAL.has(turn.status) || loop.status !== 'running') return;
    let answer = '';
    if (turn.status === 'completed') {
      const items = await this.turnManager.getItems({ turnId: turn.id });
      const answers = items.filter(item => item.type === 'agent_message' && item.status === 'completed');
      answer = String(turn.output?.answer ?? turn.output?.response?.answer ?? turn.output?.text ?? answers.at(-1)?.content?.text ?? '');
      if (!answer.trim() && !items.some(item => item.type === 'artifact' && item.status === 'completed')
        && !turn.output?.artifacts?.length) {
        return this.#finish(loop, 'failed', 'Turn completed without a saved response; inspect history before retrying');
      }
      loop.errors = 0;
      loop.completedTurns++;
      loop.chats.at(-1).completedTurns++;
      loop.noProgress++;
      const interval = loop.policy.checkpoint.every;
      const save = interval > 0 && loop.completedTurns % interval === 0;
      if (loop.policy.checkpoint.enabled && this.checkpoints && (loop.policy.maxNoProgress || save)) {
        await this.#checkProgress(loop, turn, save);
      }
    } else if (turn.status === 'failed') {
      loop.errors++;
    }
    if (loop.status !== 'running') return;
    let decision = evaluateLoopTurn({ ...loop, turn, answer, completedTurnsInChat: turnsSinceChatLimitReset(loop) });
    const limit = turn.status === 'failed' && turn.error?.code === CONVERSATION_LIMIT;
    const hasCompletedBinding = turn.status === 'completed' && (loop.attempt.rollover || !loop.sessionId
      || (turn.output?.response?.session?.id || turn.output?.sessionId));
    const bound = (limit || hasCompletedBinding) && await this.#bindConversation(loop, turn, decision, { limit });
    if (bound) {
      if (loop.attempt.rollover) {
        loop.pendingRollover = null;
        loop.attempt.rollover = false;
      }
    } else if (limit && decision.action === 'rollover') {
      decision = { ...decision, action: 'blocked', reason: 'Could not verify the conversation named by the ChatGPT length alert' };
    }
    if (loop.status !== 'running') return;
    loop.decision = decision;
    loop.history.push({ at: Date.now(), iteration: loop.iteration, turnId: turn.id,
      threadId: loop.currentThreadId, sessionId: loop.sessionId, turnStatus: turn.status, ...decision });
    if (decision.action === 'complete') return this.#finish(loop, 'completed', decision.reason);
    if (['blocked', 'failed', 'stopped', 'limit'].includes(decision.action)) return this.#finish(loop, decision.action, decision.reason);
    if (!bound) await this.#bindConversation(loop, turn, decision);
    if (decision.action === 'checkpoint' || decision.saveCheckpoint) await this.#snapshot(loop, 'Signal');
    if (loop.status !== 'running') return;
    loop.nextIterationAt = Math.max(Date.now() + (decision.action === 'rollover' ? 0 : this.continuationDelayMs),
      decision.action === 'retry' ? (turn.error?.extra?.rateLimit?.retryAt || 0) : 0);
    if (loop.pauseRequested) {
      loop.phase = 'paused';
      loop.pausedAt = Date.now();
      this.#clearLoopTimers(loop);
    } else {
      loop.phase = 'waiting';
      clearTimeout(loop.timer);
      loop.timer = null;
    }
    await this.#publish(loop);
  }

  async #advanceRecovery(loop) {
    const { signal } = loop.abort;
    const turn = await this.turnManager.getTurn(loop.turnId);
    const thread = await this.turnManager.getThread(loop.currentThreadId);
    const sessionId = loop.sessionId || thread?.sessionId;
    if ((!turn && !thread?.metadata?.importedChat) || thread?.archived || thread?.sessionId !== sessionId || !isConcreteChatSessionId(sessionId)) {
      await this.#failRecovery(loop, 'Could not verify the original Loop turn and conversation.');
      return false;
    }
    if (['completed', 'completed_without_artifact'].includes(turn?.status)) {
      loop.recovery = null;
      loop.reason = '';
      loop.phase = 'turn';
      return true;
    }

    const evidence = await inspectLoopRecovery({ bridge: this.bridge, turnManager: this.turnManager, loop, turn, sessionId, signal });
    signal.throwIfAborted();
    if (evidence.state === 'waiting' || evidence.state === 'settling') {
      const settling = evidence.state === 'settling';
      const settleUntil = settling ? loop.recovery.settleUntil || Date.now() + 20_000 : 0;
      const following = !settling || Boolean(loop.recovery.following);
      if (settling && Date.now() >= settleUntil) {
        await this.#failRecovery(loop, 'ChatGPT has not provided a verifiable final answer. Check again in the original chat.');
      } else if (loop.recovery.settleUntil !== settleUntil || !loop.recovery.waiting) {
        Object.assign(loop.recovery, { waiting: true, following, settleUntil });
        await this.#publish(loop);
      }
      return false;
    }
    if (evidence.state === 'ready') {
      await this.turnManager.saveRecoveredLoopResponse(loop.turnId, evidence.response, signal, evidence.restoredTurn);
      signal.throwIfAborted();
      loop.recovery = null;
      loop.reason = '';
      loop.phase = 'turn';
      return true;
    }

    const retry = evidence.state === 'retry';
    const skip = evidence.fromIteration && evidence.fromIteration === loop.recovery.requestedIteration;
    if (!(retry || skip) || (retry && !loop.attempt)) {
      await this.#failRecovery(loop, evidence.message || 'The original prompt is unavailable for retry.', evidence.fromIteration);
      return false;
    }
    const [latest] = await this.turnManager.listTurns({ threadId: loop.currentThreadId, limit: 1 });
    signal.throwIfAborted();
    if (latest?.id !== turn?.id || loop.attempt?.rollover) {
      await this.#failRecovery(loop, 'Could not verify the Loop position for another message in this chat.');
      return false;
    }
    loop.sessionId = sessionId;
    loop.sourceClientId = evidence.sourceClientId;
    loop.chats.at(-1).sessionId = sessionId;
    loop.recovery = null;
    loop.reason = '';
    await this.#submit(loop, retry ? loop.attempt : undefined, { retry, replacesTurn: retry ? turn.id : '' });
    return false;
  }

  async #bindConversation(loop, turn, decision, { limit = false } = {}) {
    const thread = await this.turnManager.getThread(loop.currentThreadId);
    loop.abort.signal.throwIfAborted();
    const failureSource = turn.error?.extra?.conversationLimit;
    const observed = limit ? failureSource?.sessionId : turn.output?.response?.session?.id || turn.output?.sessionId;
    const source = limit ? failureSource?.sourceClientId : turn.output?.response?.sourceClientId || turn.output?.sourceClientId || loop.sourceClientId;
    const sessionId = loop.sessionId || observed || thread?.sessionId;
    if (limit && (!failureSource?.sessionId || !failureSource?.sourceClientId)) return false;
    if (decision.action === 'retry' && !loop.sessionId && !sessionId) return;
    if (!isConcreteChatSessionId(sessionId) || thread?.archived || thread?.sessionId !== sessionId || (observed && observed !== sessionId)
      || (loop.sourceClientId && source !== loop.sourceClientId)) {
      if (limit) return false;
      throw new Error('Could not verify the ChatGPT conversation for the next iteration');
    }
    if (loop.attempt.rollover && (!observed || !source || loop.chats.slice(0, -1).some(chat => chat.sessionId === observed))) {
      if (limit) return false;
      throw new Error('Could not verify delivery into the new ChatGPT conversation');
    }
    loop.sessionId = sessionId;
    loop.sourceClientId = source;
    loop.chats.at(-1).sessionId = sessionId;
    return true;
  }

  async #checkProgress(loop, turn, save) {
    const sourceClientId = loop.sourceClientId || turn.output?.response?.sourceClientId || turn.output?.sourceClientId;
    const selected = await this.#selectCheckpoint(loop, { turnId: turn.id, retain: save, sourceClientId });
    if (selected.state !== 'matched') return;
    if (!loop.checkpointDigests.includes(selected.progressDigest)) {
      loop.checkpointDigests.push(selected.progressDigest);
      loop.noProgress = 0;
    }
    if (save) this.#recordCheckpoint(loop, selected.file, 'Interval');
  }

  async #snapshot(loop, reason) {
    if (!this.checkpoints) throw new Error('Checkpoint storage is unavailable');
    const selected = await this.#selectCheckpoint(loop, { retain: true, requireFresh: reason === 'Rollover' });
    if (selected.state === 'matched') this.#recordCheckpoint(loop, selected.file, reason);
    return selected;
  }

  async #selectCheckpoint(loop, options) {
    const { signal } = loop.abort;
    signal.throwIfAborted();
    loop.phase = 'verifying_checkpoint';
    await this.#publish(loop);
    signal.throwIfAborted();
    // Share an exhausted read between an interval and rollover, but let a later turn check availability again.
    const previousFailures = loop.checkpointFailures.filter(failure =>
      failure.code !== 'HISTORY_FILE_NOT_FOUND' || failure.iteration === loop.iteration);
    const { missingReferences = [], ...selected } = await this.checkpoints.select(loop.currentThreadId, loop.policy.checkpoint, {
      sourceClientId: loop.sourceClientId, signal, previousFailures, ...options,
    });
    signal.throwIfAborted();
    loop.checkpointStatus = { ...selected, checkedIteration: loop.iteration };
    for (const failure of [...missingReferences, selected]) {
      if (failure.state !== 'invalid' || !failure.file) continue;
      if (previousFailures.some(({ file }) => file.artifactId === failure.file.artifactId
        && file.turnId === failure.file.turnId)) continue;
      loop.checkpointFailures.push({ ...failure, iteration: loop.iteration });
    }
    return selected;
  }

  #recordCheckpoint(loop, file, reason) {
    loop.checkpoints.push({ ...file, at: Date.now(), iteration: loop.iteration, reason });
  }

  async #rollover(loop) {
    const { signal } = loop.abort;
    signal.throwIfAborted();
    if (!this.rollover || !loop.sourceClientId) throw new Error('Rollover requires the exact source tab');
    const mode = loop.policy.rollover.checkpoint;
    const selected = mode === 'none' ? null : await this.#snapshot(loop, 'Rollover');
    const { opener: task, effectiveAttachments, blockedReason } = planLoopRollover(loop.policy, {
      ...loop, prompt: loop.params.message, checkpoint: selected,
    });
    if (blockedReason) return this.#finish(loop, 'blocked', blockedReason);
    const attachments = [...new Set(effectiveAttachments.map(file => file.id))];
    if (this.files) await this.files.verify(attachments, loop.attachments, loop.checkpoints);
    signal.throwIfAborted();
    loop.rollovers++;
    const launchToken = `bridge-loop-${loop.id}-${loop.rollovers}`;
    loop.phase = 'opening_tab';
    loop.pendingRollover = { launchToken, fromThreadId: loop.currentThreadId, fromSessionId: loop.sessionId,
      fromSourceClientId: loop.sourceClientId, attachments, task };
    await this.#publish(loop);
    signal.throwIfAborted();
    let target;
    try {
      target = await this.rollover.open({ launchToken, sourceClientId: loop.sourceClientId, sessionId: loop.sessionId, signal,
        onTabCreated: async browserTabId => {
          loop.pendingRollover.createdBrowserTabId = browserTabId;
          await this.#publish(loop);
        },
      });
    } catch (error) {
      loop.pendingRollover.openError = String(error?.message || error).slice(0, 500);
      if (error?.delivery === 'proved_not_started') loop.pendingRollover.openDelivery = error.delivery;
      if (error?.extra?.rateLimit) loop.pendingRollover.rateLimit = error.extra.rateLimit;
      if (signal.aborted) await this.#publish(loop);
      else if (loop.pendingRollover.openDelivery) {
        const { openError: reason, rateLimit } = loop.pendingRollover;
        const rule = { bridge: 'Bridge browser rate limit', chatgpt: 'ChatGPT rate limit' }[rateLimit?.source] || 'Replacement tab admission';
        loop.decision = { rule, action: 'blocked', reason, errorCode: error.code || '' };
        return this.#finish(loop, 'blocked', reason);
      }
      throw error;
    }
    loop.pendingRollover.target = target;
    await this.#publish(loop);
    signal.throwIfAborted();
    const previous = await this.turnManager.getThread(loop.currentThreadId);
    signal.throwIfAborted();
    const previousTitle = previous?.title || 'Loop';
    const thread = await this.turnManager.createThread({ id: `thread_loop_${loop.id}_${loop.rollovers}`,
      title: /(?: \(continued\)| · Continued)$/i.test(previousTitle) ? previousTitle : `${previousTitle} (continued)`, cwd: previous?.cwd,
      metadata: { sourceClientId: target.sourceClientId, promptLoopId: loop.id, previousThreadId: loop.currentThreadId } });
    signal.throwIfAborted();
    loop.currentThreadId = thread.id;
    loop.sourceClientId = target.sourceClientId;
    loop.sessionId = '';
    loop.chats.push({ threadId: thread.id, sessionId: '', browserTabId: target.browserTabId, completedTurns: 0 });
    await this.#submit(loop, { task, attachments, project: null, rollover: true });
  }

  async stop(threadId) {
    await this.ready;
    const loop = this.#runningIn(threadId);
    if (loop) await this.#finish(loop, 'stopped', 'Stopped by user', { cancel: true });
    return { loop: publicLoop(loop) };
  }
}
