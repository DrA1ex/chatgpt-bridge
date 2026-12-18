import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await fs.readFile(new URL('../tools/chrome-bridge-extension/content/tabActivity.js', import.meta.url), 'utf8');

class FixtureElement extends globalThis.EventTarget {
  constructor(tagName) {
    super();
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.className = '';
    this.style = {};
    this.classList = {
      toggle: (name, enabled) => {
        const names = new Set(this.className.split(/\s+/).filter(Boolean));
        if (enabled) names.add(name);
        else names.delete(name);
        this.className = [...names].join(' ');
      },
    };
  }

  append(...nodes) {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }

  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((node) => node !== this);
    this.parentElement = null;
  }

  setAttribute(name, value) { this.attributes.set(name, value); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  attachShadow() { return this.fixtureShadow = new FixtureElement('shadow'); }
  focus() { this.focused = true; }
  getBoundingClientRect() { return { left: 200, width: 146, right: 346 }; }
}

function harness(t, deps = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const document = Object.assign(new globalThis.EventTarget(), {
    title: 'Planning chat',
    documentElement: new FixtureElement('html'),
    createElement: (tag) => new FixtureElement(tag),
    querySelectorAll: () => [],
    querySelector: () => null,
  });
  const browser = new globalThis.EventTarget();
  const reads = [];
  const sandbox = vm.createContext({
    document, AbortController, setTimeout, clearTimeout, innerHeight: 640,
    getComputedStyle: node => node.style,
    requestAnimationFrame: fn => setTimeout(fn, 16), cancelAnimationFrame: clearTimeout,
    addEventListener: browser.addEventListener.bind(browser),
  });
  vm.runInContext(source, sandbox);
  const activity = sandbox.ChatGptTabActivity.createTabActivity({
    ...deps,
    readActivity() {
      const read = deferredPromise();
      reads.push(read);
      return read.promise;
    },
  });
  const shield = () => document.documentElement.children.find((node) => node.className !== 'notice');
  const card = (host = shield()) => host?.fixtureShadow.children.at(-1);
  function input(type, values) {
    const event = Object.assign(new globalThis.Event(type, { cancelable: true }), { composedPath: () => [], ...values });
    Object.defineProperty(event, 'isTrusted', { value: values.trusted });
    return browser.dispatchEvent(event);
  }
  return { activity, reads, shield, card, input, notices: () => document.documentElement.children.filter((node) => node.className === 'notice') };
}

const running = { key: 'lease:one', phase: 'executing' };
const flushRead = () => new Promise((resolve) => setImmediate(resolve));

test('tab shield blocks trusted page input and can be unlocked and relocked for the same operation', (t) => {
  const { activity, reads, shield, card, input } = harness(t);
  activity.observe(running);
  assert.equal(shield(), undefined, 'the tab is disconnected');
  activity.setConnected(true);
  assert.equal(reads.length, 1);
  activity.observe(running);

  const activeShield = shield();
  const [details, spinner, lock] = card().children;
  const [, detail, allow] = details.children;
  assert.equal(detail.textContent, 'Running the request · Planning chat');
  assert.equal(lock.hidden, true);
  assert.equal(spinner.tagName, 'SPAN');
  assert.equal(spinner.getAttribute('role'), null);
  spinner.dispatchEvent(new globalThis.Event('click'));
  assert.equal(allow.focused, undefined);
  assert.equal(input('click', { trusted: true }), false);
  assert.equal(input('click', { trusted: true, composedPath: () => [activeShield] }), false);
  const controlPath = () => [allow, details, card(), activeShield];
  assert.equal(input('click', { trusted: true, composedPath: controlPath }), true);
  assert.equal(input('click', { trusted: false }), true);
  assert.equal(input('keydown', { trusted: true, key: 'Tab' }), false);
  assert.equal(allow.focused, true);
  assert.equal(input('keydown', { trusted: true, key: 'Escape', composedPath: controlPath }), false);

  allow.dispatchEvent(new globalThis.Event('click'));
  assert.equal(shield(), activeShield);
  assert.equal(lock.getAttribute('aria-label'), 'Lock tab again');
  assert.equal(lock.hidden, false);
  assert.equal(lock.focused, true);
  assert.equal(input('click', { trusted: true }), true);
  assert.equal(input('keydown', { trusted: true, key: 'Tab' }), true);
  activity.observe({ ...running, phase: 'releasing' });
  assert.equal(lock.getAttribute('aria-label'), 'Lock tab again');
  assert.equal(input('click', { trusted: true }), true);

  lock.dispatchEvent(new globalThis.Event('click'));
  assert.equal(lock.hidden, true);
  assert.equal(input('click', { trusted: true }), false);

  allow.dispatchEvent(new globalThis.Event('click'));
  activity.observe({ key: 'lease:two', phase: 'claimed' });
  assert.equal(lock.hidden, true);
  assert.equal(input('click', { trusted: true }), false);
  allow.dispatchEvent(new globalThis.Event('click'));
  activity.observe(null);
  assert.equal(shield(), undefined);
});

test('tab shield expires on a failed check and ignores snapshots made obsolete by release or disconnect', async (t) => {
  const { activity, reads, shield, notices, input } = harness(t);
  activity.setConnected(true);
  reads[0].resolve({ activity: running });
  await flushRead();
  assert.ok(shield());

  t.mock.timers.tick(4_000);
  reads[1].reject(new Error('background timed out'));
  await flushRead();
  assert.equal(shield(), undefined);
  assert.equal(input('click', { trusted: true }), true);
  assert.equal(notices().length, 1);

  t.mock.timers.tick(4_000);
  activity.observe(null);
  reads[2].resolve({ activity: running });
  await flushRead();
  assert.equal(shield(), undefined, 'an older status response cannot restore released protection');

  activity.observe(running);
  t.mock.timers.tick(4_000);
  activity.setConnected(false);
  assert.equal(shield(), undefined);
  activity.setConnected(true);
  assert.equal(reads.length, 5, 'reconnect starts a fresh read even with an older one in flight');
  reads[4].resolve({ activity: running });
  reads[3].resolve({ activity: null });
  await flushRead();
  assert.ok(shield());
  activity.observe({ phase: 'quarantined' });
  assert.equal(shield(), undefined);
  assert.equal(notices().length, 1);
});

test('Loop keeps a stable preview and follows only the transcript until the user scrolls up or unlocks', t => {
  const page = Object.assign(new FixtureElement('body'), { clientHeight: 640, scrollHeight: 1600, scrollTop: 0 });
  const chat = Object.assign(new FixtureElement('main'), { clientHeight: 320, scrollHeight: 800, scrollTop: 0 });
  page.style.overflowY = chat.style.overflowY = 'auto';
  const turn = new FixtureElement('article');
  page.append(chat);
  chat.append(turn);
  let onMessage;
  const { activity, shield, card, input } = harness(t, {
    subscribeTabObservation(fn) { onMessage = fn; return () => { onMessage = null; }; },
    findComposerRoot: () => ({ getBoundingClientRect: () => ({ right: 330, top: 530, bottom: 610 }) }),
    getLastTurn: () => turn,
  });
  const step = { key: 'loop:one', phase: 'executing', loop: { iteration: 2, maxIterations: 10, phase: 'turn' } };
  activity.setConnected(true);
  activity.observe(step);
  const host = shield();
  const [details, , lock, preview] = card().children;
  const [, , manual, follow] = details.children;
  assert.equal(preview.children[0].textContent, 'Loop 2 / 10');
  t.mock.timers.tick(16);
  assert.equal(card().style.bottom, '118px');
  assert.equal(chat.scrollTop, 480);
  assert.equal(page.scrollTop, 0);
  chat.scrollHeight = 900;
  onMessage();
  t.mock.timers.tick(16);
  assert.equal(chat.scrollTop, 580);

  assert.equal(input('wheel', { trusted: true, deltaY: -120 }), false);
  assert.equal(chat.scrollTop, 460);
  activity.observe({ ...step, phase: 'loop', loop: { ...step.loop, phase: 'waiting' } });
  assert.equal(shield(), host);
  assert.equal(input('click', { trusted: true }), false);
  assert.equal(preview.children[1].textContent, 'Scroll paused');
  chat.scrollHeight = 1000;
  onMessage();
  t.mock.timers.tick(16);
  assert.equal(chat.scrollTop, 460);
  input('keydown', { trusted: true, key: 'Tab', composedPath: () => [manual, details, card()] });
  assert.equal(follow.focused, true);
  follow.dispatchEvent(new globalThis.Event('click'));
  t.mock.timers.tick(16);
  assert.equal(chat.scrollTop, 680);
  assert.equal(preview.children[1].textContent, 'Between steps');
  manual.dispatchEvent(new globalThis.Event('click'));
  activity.observe({ ...step, loop: { ...step.loop, iteration: 3 } });
  chat.scrollHeight = 1100;
  onMessage();
  t.mock.timers.tick(16);
  assert.equal(chat.scrollTop, 680);
  assert.equal(input('click', { trusted: true }), true);
  lock.dispatchEvent(new globalThis.Event('click'));
  t.mock.timers.tick(16);
  assert.equal(chat.scrollTop, 780);
  chat.scrollHeight = 1200;
  onMessage();
  activity.observe(null);
  t.mock.timers.tick(16);
  assert.equal(chat.scrollTop, 780);
  assert.equal(onMessage, null);
  assert.equal(shield(), undefined);
});

function deferredPromise() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
