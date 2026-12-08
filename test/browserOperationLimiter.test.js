import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { BrowserBridge } from '../src/browserBridge.js';
import { BrowserOperationLimiter, browserOperation } from '../src/bridge/browserOperationLimiter.js';
import { BridgeCommandRegistry } from '../src/bridge/coordinator/bridgeCommandRegistry.js';
import { BrowserTabCoordinator } from '../src/bridge/coordinator/browserTabCoordinator.js';
import { EventBus } from '../src/eventBus.js';
import { commandResult } from './support/bridgeObservation.js';

const limits = {
  read: { perSecond: 1, perMinute: 2 },
  write: { perSecond: 1, perMinute: 3 },
  maxWaitMs: 1_800,
};
const read = browserOperation('response.recover.list', { historySessionId: 'session' });
const write = browserOperation('sessions.new');
const tick = () => new Promise(resolve => setImmediate(resolve));

function timedLimiter(t, notify = () => {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_700_000_000_000 });
  const limiter = new BrowserOperationLimiter({ limits, now: Date.now, notify });
  t.after(() => limiter.close());
  return limiter;
}

test('read and write dispatches have independent rolling second and minute budgets', async (t) => {
  const feedback = [];
  const limiter = timedLimiter(t, info => feedback.push(info));
  const dispatch = [];
  await limiter.schedule(read, {}, () => dispatch.push('read one'));
  const next = limiter.schedule(read, {}, () => dispatch.push('read two'));
  await limiter.schedule(write, {}, () => dispatch.push('write one'));
  assert.deepEqual(dispatch, ['read one', 'write one']);
  assert.equal(limiter.status().read.queued, 1);
  assert.equal(feedback[0].outcome, 'queued');
  assert.deepEqual(feedback[0].second, { count: 1, limit: 1, windowMs: 1_000 });
  t.mock.timers.tick(999);
  assert.equal(dispatch.length, 2);
  t.mock.timers.tick(1);
  await next;
  assert.deepEqual(dispatch, ['read one', 'write one', 'read two']);
  await assert.rejects(limiter.schedule(read, {}, () => assert.fail('minute limit leaked a read')), error => {
    assert.equal(error.code, 'BRIDGE_BROWSER_RATE_LIMIT');
    assert.equal(error.extra.rateLimit.source, 'bridge');
    assert.equal(error.extra.rateLimit.operation, 'conversation.history.read');
    assert.deepEqual(error.extra.rateLimit.minute, { count: 2, limit: 2, windowMs: 60_000 });
    assert.equal(error.extra.rateLimit.retryAt, Date.now() + 59_000);
    return true;
  });
  t.mock.timers.tick(59_000);
  await limiter.schedule(read, {}, () => dispatch.push('read three'));
  assert.equal(limiter.status().read.minute.count, 2);
});

test('queued operations can be aborted, revalidate before dispatch, and yield to release controls', async (t) => {
  const limiter = timedLimiter(t);
  const order = [];
  await limiter.schedule(write, {}, () => order.push('first write'));
  const abort = new AbortController();
  const cancelled = limiter.schedule(write, { signal: abort.signal }, () => assert.fail('cancelled write dispatched'));
  const obsolete = limiter.schedule(write, { validate: () => { throw new Error('source changed'); } }, () => assert.fail('obsolete write dispatched'));
  const next = limiter.schedule(write, {}, () => order.push('next write'));
  await limiter.schedule(browserOperation('request.release'), {}, () => order.push('release'));
  await limiter.schedule(browserOperation('prompt.cancel'), {}, () => order.push('cancel'));
  await limiter.schedule(browserOperation('request.resume'), {}, () => order.push('recover'));
  assert.deepEqual(order, ['first write', 'release', 'cancel', 'recover']);
  const cancelledError = assert.rejects(cancelled, { name: 'AbortError' });
  abort.abort('cancel queued write');
  await cancelledError;
  const obsoleteError = assert.rejects(obsolete, /source changed/);
  t.mock.timers.tick(1_000);
  await Promise.all([obsoleteError, next]);
  assert.equal(limiter.status().write.minute.count, 2);
  assert.equal(order.at(-1), 'next write');
  const closing = assert.rejects(limiter.schedule(write, {}, () => assert.fail('write dispatched after shutdown')), /shutting down/);
  limiter.close();
  await closing;
});

test('registry honors correlated ChatGPT Retry-After hints without charging unrelated operations', async (t) => {
  const limiter = timedLimiter(t);
  const sent = [];
  const hub = {
    activeClient: { id: 'tab-a' },
    sendToClientWithDelivery(clientId, payload) {
      sent.push({ clientId, payload });
      return { client: { id: clientId }, delivered: Promise.resolve() };
    },
  };
  const registry = new BridgeCommandRegistry({ hub, limiter });
  t.after(() => registry.close());
  const getHistory = sourceClientId => registry.send('response.recover.list', { historySessionId: 'target' }, { sourceClientId });
  const initial = getHistory('tab-a');
  await tick();
  const retryAt = Date.now() + 30_000;
  const response = commandResult(sent[0].payload.commandId, 'response.recovered.list', {
    history: { conversationId: 'target', status: 'available', source: 'visible-dom', partial: true, messages: [],
      reason: 'http_429', rateLimit: { source: 'chatgpt', retryAt } },
  });
  assert.equal(registry.handleResponse('other-tab', response), false);
  assert.deepEqual(limiter.status().upstream, []);
  assert.equal(registry.handleResponse('tab-a', response), true);
  const result = await initial;
  assert.deepEqual(result.history.rateLimit.second, { count: 1, limit: 1, windowMs: 1_000 });
  await assert.rejects(getHistory('tab-b'), error => {
    assert.equal(error.code, 'CHATGPT_RATE_LIMIT');
    assert.equal(error.extra.rateLimit.retryAt, retryAt);
    assert.match(error.extra.rateLimit.recommendation, /lowering BROWSER_READ/);
    return true;
  });
  assert.equal(sent.length, 1);
  const independent = registry.send('sessions.new', {}, { sourceClientId: 'tab-b' });
  await tick();
  assert.equal(sent[1].clientId, 'tab-b');
  registry.handleResponse('tab-b', commandResult(sent[1].payload.commandId, 'session.created'));
  await independent;
  t.mock.timers.tick(30_000);
  assert.deepEqual(limiter.status().upstream, []);
  const recovered = getHistory('tab-b');
  await tick();
  const finalHistory = { conversationId: 'target', status: 'available', messages: [] };
  registry.handleResponse('tab-b', commandResult(sent[2].payload.commandId, 'response.recovered.list', { history: finalHistory }));
  assert.deepEqual((await recovered).history, finalHistory);
});

class FakeHub extends EventEmitter {
  clients = [{ id: 'source', ready: true, url: 'https://chatgpt.com/' }];
  sent = [];

  get activeClient() { return this.clients[0]; }

  sendToClientWithDelivery(clientId, payload) {
    this.sent.push(payload);
    if (payload.type !== 'prompt.send') {
      let response = commandResult(payload.commandId, 'sessions.listed', { sessions: [] });
      if (payload.type === 'request.release') response = { type: 'lease.released', commandId: payload.commandId, released: true };
      if (payload.type === 'prompt.cancel') response = { type: 'request.effect.succeeded', commandId: payload.commandId,
        effectType: 'prompt.cancel', effectId: payload.effect.effectId, requestId: payload.requestId };
      setImmediate(() => this.emit('client.message', { clientId, payload: response }));
    }
    return { client: this.clients.find(client => client.id === clientId), delivered: Promise.resolve() };
  }
}

test('a queued rollover tab open rechecks the exact session and can be cancelled before dispatch', async t => {
  for (const boundary of ['cancel', 'session changed']) {
    await t.test(boundary, async t => {
      const limiter = timedLimiter(t);
      const hub = new FakeHub();
      const source = hub.clients[0];
      Object.assign(source, { capabilities: { browserTabs: true }, browserTabId: 7,
        url: 'https://chatgpt.com/c/expected', session: { id: 'expected' } });
      const registry = new BridgeCommandRegistry({ hub, limiter });
      t.after(() => registry.close());
      const tabs = new BrowserTabCoordinator({ hub, runtimeOptions: { publicBaseUrl: 'http://127.0.0.1:8080' },
        sendCommand: (...args) => registry.send(...args) });
      await limiter.schedule(write, {}, () => {});
      const abort = new AbortController();
      const pending = tabs.openBrowserTab({ sourceClientId: 'source', expectedSourceSessionId: 'expected',
        launchToken: 'bridge-rollover-test', requireExactAdmission: true, signal: abort.signal });
      const rejected = assert.rejects(pending, error => {
        assert.equal(error.delivery, 'proved_not_started');
        if (boundary === 'cancel') assert.equal(error.name, 'AbortError');
        else assert.equal(error.code, 'LOOP_SOURCE_CHANGED');
        return true;
      });
      await tick();
      assert.equal(limiter.status().write.queued, 1);
      assert.deepEqual(hub.sent, []);
      if (boundary === 'cancel') abort.abort('Loop stopped');
      else source.session = { id: 'unrelated' };
      t.mock.timers.tick(1_000);
      await rejected;
      assert.deepEqual(hub.sent, []);
      assert.equal(limiter.status().write.minute.count, 1);
    });
  }
});

test('a rejection after the rollover open dispatch has no proof of non-delivery', async t => {
  const hub = new FakeHub();
  const source = hub.clients[0];
  Object.assign(source, { capabilities: { browserTabs: true }, session: { id: 'expected' } });
  const registry = new BridgeCommandRegistry({ hub });
  t.after(() => registry.close());
  const tabs = new BrowserTabCoordinator({ hub, runtimeOptions: { publicBaseUrl: 'http://127.0.0.1:8080' },
    sendCommand: (...args) => registry.send(...args) });
  const pending = tabs.openBrowserTab({ sourceClientId: 'source', expectedSourceSessionId: 'expected' });
  const rejected = assert.rejects(pending, error => {
    assert.equal(error.delivery, undefined);
    assert.equal(error.code, 'BROWSER_TAB_OPEN_UNCONFIRMED');
    return true;
  });
  await tick();
  assert.equal(hub.sent[0].type, 'browser.tab.open');
  registry.handleResponse('source', { commandId: hub.sent[0].commandId, type: 'command.rejected',
    code: 'BROWSER_TAB_OPEN_UNCONFIRMED', message: 'Test tab receipt lost' });
  await rejected;
});

test('a queued standalone write cannot run after its browser source navigates', async (t) => {
  const limiter = timedLimiter(t);
  const hub = new FakeHub();
  const registry = new BridgeCommandRegistry({ hub, limiter });
  t.after(() => registry.close());
  await limiter.schedule(write, {}, () => {});
  const pending = registry.send('sessions.new', {}, { sourceClientId: 'source' });
  const rejected = assert.rejects(pending, { code: 'BROWSER_WRITE_SOURCE_CHANGED' });
  await tick();
  assert.equal(limiter.status().write.queued, 1);
  hub.clients[0].url = 'https://chatgpt.com/c/another-chat';
  t.mock.timers.tick(1_000);
  await rejected;
  assert.deepEqual(hub.sent, []);
  assert.equal(limiter.status().write.minute.count, 1);
});

test('active prompt preparation and writes use the same budgets as standalone browser commands', async (t) => {
  const hub = new FakeHub();
  const eventBus = new EventBus();
  const bridge = new BrowserBridge(hub, null, eventBus, { browserRateLimits: { ...limits, maxWaitMs: 0 } });
  t.after(() => bridge.close());
  await bridge.listSessions({ sourceClientId: 'source' });
  const first = bridge.sendRequest({ message: 'A harmless sample' }, {}, { sourceClientId: 'source' });
  await assert.rejects(first, error => {
    assert.equal(error.code, 'BRIDGE_BROWSER_RATE_LIMIT');
    assert.equal(error.extra.rateLimit.operation, 'page.ready.initial');
    assert.equal(error.delivery, 'proved_not_started');
    return true;
  });
  assert.equal(hub.sent.some(command => command.type === 'prompt.send'), false);
  assert.equal(bridge.browserRateLimits().write.minute.count, 0);
  assert.equal(eventBus.recentEvents().find(event => event.type === 'browser.rate_limit').data.category, 'read');
});

test('prompt write preparation refuses exhausted write budget and still releases the exact lease', async (t) => {
  const hub = new FakeHub();
  const bridge = new BrowserBridge(hub, null, null, { browserRateLimits: { ...limits, maxWaitMs: 0 } });
  t.after(() => bridge.close());
  await bridge.newSession({ sourceClientId: 'source' });
  const pending = bridge.sendRequest({ message: 'A harmless sample' }, {}, { sourceClientId: 'source' });
  const failure = assert.rejects(pending, error => {
    assert.equal(error.code, 'BRIDGE_BROWSER_RATE_LIMIT');
    assert.equal(error.extra.rateLimit.operation, 'session.apply');
    assert.equal(error.extra.rateLimit.category, 'write');
    assert.equal(error.delivery, 'proved_not_started');
    return true;
  });
  await tick();
  const initial = hub.sent.find(command => command.type === 'prompt.send');
  assert.ok(initial, 'read budget permits initial page readiness');
  const { requestId } = initial;
  const { effectId, kind: effectType } = initial.executionPlan.steps[0];
  for (const [type, result] of [['request.effect.started', undefined], ['request.effect.succeeded', { ready: true }]]) {
    hub.emit('client.message', { clientId: 'source', payload: { type, requestId, effectId, effectType, result } });
  }
  await failure;
  await tick();
  assert.equal(hub.sent.filter(command => command.type === 'prompt.send').length, 1);
  assert.equal(hub.sent.find(command => command.type === 'request.release').requestId, requestId);
  assert.equal(bridge.browserRateLimits().write.minute.count, 1);
});

test('cancelling an active lease removes its queued prompt step before any write dispatch', { timeout: 5_000 }, async (t) => {
  const hub = new FakeHub();
  const bridge = new BrowserBridge(hub, null, null, { browserRateLimits: limits });
  t.after(() => bridge.close());
  await bridge.newSession({ sourceClientId: 'source' });
  const pending = bridge.sendRequest({ message: 'A harmless sample' }, {}, { sourceClientId: 'source' });
  const stopped = assert.rejects(pending, { name: 'AbortError' });
  await tick();
  const initial = hub.sent.find(command => command.type === 'prompt.send');
  const { requestId } = initial;
  const { effectId, kind: effectType } = initial.executionPlan.steps[0];
  hub.emit('client.message', { clientId: 'source', payload: { type: 'request.effect.succeeded', requestId, effectId, effectType } });
  await tick();
  assert.equal(bridge.browserRateLimits().write.queued, 1);
  bridge.cancelRequest(requestId, 'Cancel the queued prompt step');
  assert.equal(bridge.browserRateLimits().write.queued, 0);
  await stopped;
  await tick();
  assert.equal(hub.sent.filter(command => command.type === 'prompt.send').length, 1);
  assert.equal(hub.sent.find(command => command.type === 'prompt.cancel').requestId, requestId);
});

test('browser rate limits can be updated, validated, and reset live', (t) => {
  const hub = new FakeHub();
  const bridge = new BrowserBridge(hub, null, null, { browserRateLimits: limits });
  t.after(() => bridge.close());
  const updated = bridge.updateBrowserRateLimits({
    read: { perSecond: 4, perMinute: 60 },
    write: { perSecond: 1, perMinute: 15 },
    maxWaitMs: 2_500,
  });
  assert.equal(updated.read.second.limit, 4);
  assert.equal(updated.read.minute.limit, 60);
  assert.equal(updated.write.second.limit, 1);
  assert.equal(updated.write.minute.limit, 15);
  assert.equal(updated.maxWaitMs, 2_500);
  assert.throws(() => bridge.updateBrowserRateLimits({ read: { perSecond: 0 } }), /between 1 and 100/);
  const reset = bridge.updateBrowserRateLimits({ reset: true });
  assert.equal(reset.read.second.limit, limits.read.perSecond);
  assert.equal(reset.write.minute.limit, limits.write.perMinute);
  assert.equal(reset.maxWaitMs, limits.maxWaitMs);
});
