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
}

function harness(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const document = Object.assign(new globalThis.EventTarget(), {
    title: 'Planning chat',
    documentElement: new FixtureElement('html'),
    createElement: (tag) => new FixtureElement(tag),
    querySelectorAll: () => [],
  });
  const browser = new globalThis.EventTarget();
  const reads = [];
  const sandbox = vm.createContext({
    document, AbortController, setTimeout, clearTimeout,
    addEventListener: browser.addEventListener.bind(browser),
  });
  vm.runInContext(source, sandbox);
  const activity = sandbox.ChatGptTabActivity.createTabActivity({
    readActivity() {
      const read = Promise.withResolvers();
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
