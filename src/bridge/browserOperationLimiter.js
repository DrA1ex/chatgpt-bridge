import { performance } from 'node:perf_hooks';
import '../../tools/chrome-bridge-extension/shared/commandManifest.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const MAX_PENDING_PER_CATEGORY = 64;
const RECOVERY_COMMANDS = new Set([
  'prompt.cancel', 'request.resume', 'request.effect.reconcile', 'response.snapshot.request', 'browser.tab.close-owned',
]);
export const LOCAL_BROWSER_RATE_LIMIT = 'BRIDGE_BROWSER_RATE_LIMIT';
export const CHATGPT_RATE_LIMIT = 'CHATGPT_RATE_LIMIT';

function boundedRateInt(value, fallback, min, max, label) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

export function normalizeBrowserRateLimits(input = {}, fallback = {}) {
  const read = input?.read && typeof input.read === 'object' ? input.read : {};
  const write = input?.write && typeof input.write === 'object' ? input.write : {};
  return {
    read: {
      perSecond: boundedRateInt(read.perSecond, fallback.read?.perSecond ?? 8, 1, 100, 'Read per second'),
      perMinute: boundedRateInt(read.perMinute, fallback.read?.perMinute ?? 120, 1, 6_000, 'Read per minute'),
    },
    write: {
      perSecond: boundedRateInt(write.perSecond, fallback.write?.perSecond ?? 2, 1, 100, 'Write per second'),
      perMinute: boundedRateInt(write.perMinute, fallback.write?.perMinute ?? 30, 1, 6_000, 'Write per minute'),
    },
    maxWaitMs: boundedRateInt(input?.maxWaitMs, fallback.maxWaitMs ?? 4_000, 0, 10_000, 'Max queue wait (ms)'),
  };
}

export function browserOperation(type, payload = {}, request = null) {
  if (RECOVERY_COMMANDS.has(type) || (type === 'browser.tab.reload' && request)) return null;
  if (type === 'prompt.send') {
    const plan = payload.executionPlan;
    const step = plan?.steps?.find(item => item.stepId === plan.startAtStepId);
    if (!step || typeof step.write !== 'boolean') throw new Error('Prompt dispatch requires an active execution step');
    return { name: step.kind, category: step.write ? 'write' : 'read' };
  }
  const category = globalThis.ChatGptBridgeCommandManifest.commandDefinition(type)?.operation;
  if (category !== 'read' && category !== 'write') return null;
  const name = type === 'response.recover.list' && payload.historySessionId ? 'conversation.history.read' : type;
  return { name, category };
}

function queueAbort(signal) {
  return Object.assign(new Error(String(signal.reason || 'Browser operation cancelled')), { name: 'AbortError' });
}

function rateLimitError(info) {
  const { source, operation, category, second, minute, retryAt } = info;
  const clock = new Date(retryAt).toISOString();
  const message = source === 'chatgpt'
    ? `ChatGPT paused ${operation} (${category}). Retry after ${clock}.`
    : `Bridge ${category} budget delayed ${operation} (${second.count}/${second.limit} in 1s, ${minute.count}/${minute.limit} in 60s). Try again after ${clock}.`;
  const rateLimit = { ...info, retryAt, message };
  return Object.assign(new Error(message), {
    code: source === 'chatgpt' ? CHATGPT_RATE_LIMIT : LOCAL_BROWSER_RATE_LIMIT,
    statusCode: 429,
    extra: { rateLimit },
    evidence: { rateLimit },
  });
}

export class BrowserOperationLimiter {
  #closed = false;
  #lanes;
  #cooldowns = new Map();
  #now;
  #wallNow;
  #maxWaitMs;
  #notify;

  constructor({ limits, notify = () => {}, now = () => performance.now(), wallNow = Date.now }) {
    this.#lanes = Object.fromEntries(['read', 'write'].map(category => [category, {
      ...limits[category], sent: [], queue: [], timer: null,
    }]));
    this.#maxWaitMs = limits.maxWaitMs;
    this.#now = now;
    this.#wallNow = wallNow;
    this.#notify = notify;
  }

  schedule(operation, context, dispatch) {
    if (this.#closed) return Promise.reject(new Error('Bridge shutting down'));
    const { signal, timeoutMs } = context;
    if (signal?.aborted) return Promise.reject(queueAbort(signal));
    if (!operation) return Promise.resolve().then(() => {
      if (this.#closed) throw new Error('Bridge shutting down');
      if (signal?.aborted) throw queueAbort(signal);
      return dispatch();
    });
    const lane = this.#lanes[operation.category];
    const now = this.#now();
    const wall = this.#wallNow();
    const status = this.#status(lane, now);
    const wait = Math.min(this.#maxWaitMs, Number(timeoutMs) > 0 ? Number(timeoutMs) : Infinity);
    const cooldown = this.#activeCooldown(operation.name, wall);
    if (cooldown) return Promise.reject(this.#limited(operation, context, status, 'chatgpt', cooldown, 'rejected'));
    if (!lane.queue.length && !status.delay) {
      return new Promise((resolve, reject) => this.#send(lane, { context, dispatch, resolve, reject }, now));
    }
    if (lane.queue.length >= MAX_PENDING_PER_CATEGORY || status.delay > wait) {
      return Promise.reject(this.#limited(operation, context, status, 'bridge', wall + Math.max(1, status.delay), 'rejected'));
    }
    return new Promise((resolve, reject) => {
      const entry = { operation, context, dispatch, resolve, reject, deadline: now + wait, abort: null };
      if (signal) {
        entry.abort = () => {
          const index = lane.queue.indexOf(entry);
          if (index < 0) return;
          lane.queue.splice(index, 1);
          this.#settle(entry, queueAbort(signal));
          this.#pump(lane);
        };
        signal.addEventListener('abort', entry.abort, { once: true });
      }
      lane.queue.push(entry);
      this.#pump(lane);
      if (lane.queue.includes(entry)) this.#limited(operation, context, status, 'bridge', wall + Math.max(1, status.delay), 'queued');
    });
  }

  recordUpstream(operation, { retryAt, ...context }) {
    const wall = this.#wallNow();
    if (!operation || !Number.isSafeInteger(retryAt) || retryAt <= wall || retryAt > 8.64e15) return;
    const lane = this.#lanes[operation.category];
    const previous = this.#activeCooldown(operation.name, wall);
    const status = this.#status(lane, this.#now());
    if (retryAt > previous) {
      this.#cooldowns.set(operation.name, retryAt);
      const error = this.#limited(operation, context, status, 'chatgpt', retryAt, 'upstream');
      this.#pump(lane);
      return error.extra.rateLimit;
    }
    return this.#feedback(operation, context, status, 'chatgpt', previous, 'upstream').extra.rateLimit;
  }

  status() {
    const wall = this.#wallNow();
    const now = this.#now();
    const budget = (lane) => {
      const { second, minute, delay } = this.#status(lane, now);
      return { second, minute, queued: lane.queue.length, retryAt: delay ? wall + delay : null };
    };
    const upstream = [];
    for (const [operation] of this.#cooldowns) {
      const retryAt = this.#activeCooldown(operation, wall);
      if (retryAt) upstream.push({ operation, retryAt, source: 'chatgpt' });
    }
    return { read: budget(this.#lanes.read), write: budget(this.#lanes.write), maxWaitMs: this.#maxWaitMs, upstream };
  }

  updateLimits(next = {}) {
    const normalized = normalizeBrowserRateLimits(next, {
      read: { perSecond: this.#lanes.read.perSecond, perMinute: this.#lanes.read.perMinute },
      write: { perSecond: this.#lanes.write.perSecond, perMinute: this.#lanes.write.perMinute },
      maxWaitMs: this.#maxWaitMs,
    });
    this.#lanes.read.perSecond = normalized.read.perSecond;
    this.#lanes.read.perMinute = normalized.read.perMinute;
    this.#lanes.write.perSecond = normalized.write.perSecond;
    this.#lanes.write.perMinute = normalized.write.perMinute;
    this.#maxWaitMs = normalized.maxWaitMs;
    this.#pump(this.#lanes.read);
    this.#pump(this.#lanes.write);
    return this.status();
  }

  close() {
    this.#closed = true;
    for (const lane of Object.values(this.#lanes)) {
      clearTimeout(lane.timer);
      for (const entry of lane.queue.splice(0)) this.#settle(entry, new Error('Bridge shutting down'));
    }
  }

  #activeCooldown(operation, now) {
    const retryAt = this.#cooldowns.get(operation);
    if (retryAt > now) return retryAt;
    this.#cooldowns.delete(operation);
    return 0;
  }

  #status(lane, now) {
    const expired = lane.sent.findIndex(at => at > now - MINUTE);
    if (expired !== 0) lane.sent.splice(0, expired === -1 ? lane.sent.length : expired);
    const currentSecond = lane.sent.findIndex(at => at > now - SECOND);
    const secondCount = currentSecond === -1 ? 0 : lane.sent.length - currentSecond;
    const secondDelay = secondCount >= lane.perSecond ? lane.sent[lane.sent.length - lane.perSecond] + SECOND - now : 0;
    const minuteDelay = lane.sent.length >= lane.perMinute ? lane.sent[lane.sent.length - lane.perMinute] + MINUTE - now : 0;
    return {
      second: { count: secondCount, limit: lane.perSecond, windowMs: SECOND },
      minute: { count: lane.sent.length, limit: lane.perMinute, windowMs: MINUTE },
      delay: Math.max(0, Math.ceil(secondDelay), Math.ceil(minuteDelay)),
    };
  }

  #feedback(operation, context, status, source, retryAt, outcome) {
    const { name, category } = operation;
    const { second, minute } = status;
    const setting = `BROWSER_${category.toUpperCase()}_PER_SECOND / BROWSER_${category.toUpperCase()}_PER_MINUTE`;
    const recommendation = source === 'chatgpt'
      ? `If this recurs during frequent browser ${category}s, space out those operations or consider lowering ${setting}.`
      : `Stagger these operations or review ${setting}.`;
    return rateLimitError({ source, category, operation: name, second, minute, retryAt: Math.ceil(retryAt),
      outcome, recommendation, sourceClientId: context.sourceClientId || '', requestId: context.requestId || '' });
  }

  #limited(operation, context, status, source, retryAt, outcome) {
    const error = this.#feedback(operation, context, status, source, retryAt, outcome);
    try { this.#notify(error.extra.rateLimit); } catch { /* Status feedback does not own dispatch. */ }
    return error;
  }

  #settle(entry, error) {
    if (entry.abort) entry.context.signal.removeEventListener('abort', entry.abort);
    if (error) entry.reject(error);
    else {
      try { entry.resolve(entry.dispatch()); }
      catch (cause) { entry.reject(cause); }
    }
  }

  #send(lane, entry, now) {
    try { entry.context.validate?.(); }
    catch (error) { return this.#settle(entry, error); }
    lane.sent.push(now);
    this.#settle(entry);
  }

  #pump(lane) {
    clearTimeout(lane.timer);
    lane.timer = null;
    if (this.#closed) return;
    let nextWake = Infinity;
    for (const entry of [...lane.queue]) {
      const index = lane.queue.indexOf(entry);
      if (index < 0) continue;
      const now = this.#now();
      const wall = this.#wallNow();
      const { operation, context } = entry;
      const status = this.#status(lane, now);
      const cooldown = this.#activeCooldown(operation.name, wall);
      if (context.signal?.aborted || cooldown || now + status.delay > entry.deadline) {
        lane.queue.splice(index, 1);
        const reason = context.signal?.aborted ? queueAbort(context.signal)
          : this.#limited(operation, context, status, cooldown ? 'chatgpt' : 'bridge', cooldown || wall + status.delay, 'rejected');
        this.#settle(entry, reason);
      } else if (status.delay) {
        nextWake = Math.min(nextWake, status.delay);
      } else {
        lane.queue.splice(index, 1);
        this.#send(lane, entry, now);
      }
    }
    if (Number.isFinite(nextWake) && lane.queue.length) lane.timer = setTimeout(() => this.#pump(lane), nextWake);
  }
}
