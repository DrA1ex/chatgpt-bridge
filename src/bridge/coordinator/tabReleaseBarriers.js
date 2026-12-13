import { log } from '../../logger.js';
import { abortError } from '../requestState.js';

// A release owns its tab's gate until the matching command settles. Cancelling
// one waiter must leave the cleanup and the remaining waiters alone.
export class TabReleaseBarriers {
  #pending = new Map();

  constructor(eventBus) {
    this.eventBus = eventBus;
  }

  has(clientId) {
    return this.#pending.has(clientId);
  }

  begin(clientId, commandId) {
    if (this.has(clientId)) {
      throw Object.assign(new Error('Browser release already pending'), { code: 'BROWSER_RELEASE_PENDING' });
    }
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    this.#pending.set(clientId, { commandId, promise, resolve });
  }

  async wait(clientId, timeoutMs, signal) {
    const barrier = this.#pending.get(clientId);
    if (!barrier) return;
    const limit = Math.max(1, Math.min(Number(timeoutMs) || 30_000, 10_500));
    let timer;
    let onAbort;
    try {
      const failure = await Promise.race([
        barrier.promise,
        new Promise((_, reject) => {
          onAbort = () => reject(abortError(signal.reason || 'Command cancelled'));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => reject(new Error(`Timed out waiting for browser release on ${clientId} after ${limit}ms`)), limit);
          timer.unref?.();
        }),
      ]);
      if (failure) throw failure;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  settle(command, error) {
    const id = command.sourceClientId;
    const barrier = this.#pending.get(id);
    if (barrier?.commandId !== command.commandId) return;
    this.#pending.delete(id);
    const failure = error === null ? null : error || new Error('Browser release was not confirmed');
    barrier.resolve(failure);
    const details = { sourceClientId: id, requestId: command.request?.requestId || '', code: failure?.code || '', message: failure?.message || '', evidence: failure?.evidence || null };
    this.eventBus?.emitDebug({ type: failure ? 'client.release.failed' : 'client.release.confirmed', requestId: details.requestId, data: details });
    log(failure ? 'Browser request release failed' : 'Browser request release confirmed', JSON.stringify(details));
  }
}
