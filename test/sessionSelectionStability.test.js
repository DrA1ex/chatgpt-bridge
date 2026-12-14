import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { loopPrompt } from '../src/turn/promptLoopRules.js';
import { bootstrapExtensionContentRuntime } from './helpers/extensionContentRuntime.js';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';

const SESSION_COMMANDS = await fs.readFile(
  path.resolve('tools/chrome-bridge-extension/content/sessionCommands.js'),
  'utf8',
);

function sessionHarness({
  redirectAfterMs = 0,
  readinessDelayMs = 0,
  startOnTarget = false,
  selectionTimeoutMs = 2_000,
} = {}) {
  const targetId = 'target-session-fixture';
  const targetUrl = `https://chatgpt.com/c/${targetId}`;
  const location = new URL(startOnTarget ? targetUrl : 'https://chatgpt.com/');
  const events = [];
  const startedAt = Date.now();
  let readyAt = startOnTarget ? startedAt + readinessDelayMs : Number.POSITIVE_INFINITY;
  const link = {
    href: targetUrl,
    textContent: 'planner fixture',
    getAttribute(name) { return name === 'href' ? targetUrl : null; },
    click() {
      setTimeout(() => {
        location.href = targetUrl;
        readyAt = Date.now() + readinessDelayMs;
        if (redirectAfterMs) {
          setTimeout(() => { location.href = 'https://chatgpt.com/'; }, redirectAfterMs);
        }
      }, 50);
    },
  };
  const document = {
    readyState: 'complete',
    title: 'ChatGPT',
    querySelectorAll(selector) { return selector.includes('a[href*="/c/"]') ? [link] : []; },
  };
  const context = {
    URL,
    document,
    location,
    setTimeout,
    clearTimeout,
    globalThis: null,
  };
  context.globalThis = context;
  vm.runInNewContext(SESSION_COMMANDS, context, { filename: 'sessionCommands.js' });
  const api = context.ChatGptSessionCommands.createSessionCommands({
    CONFIG: { pageReadySettleMs: 1_000, sessionSelectTimeoutMs: selectionTimeoutMs },
    chatPageReadiness() {
      return { ready: location.href === targetUrl && Date.now() >= readyAt, url: location.href };
    },
    delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); },
    send(event) { events.push(event); },
    visibleText(element) { return element.textContent || ''; },
  });
  return { api, events, location, targetId, targetUrl, startedAt };
}

test('session selection rejects a transient exact route that later returns to root', async () => {
  const harness = sessionHarness({ redirectAfterMs: 900, selectionTimeoutMs: 1_500 });

  const selection = harness.api.handleSessionsSelect({ commandId: 'fixture-select', sessionId: harness.targetId });
  await Promise.all([selection, new Promise((resolve) => setTimeout(resolve, 1_100))]);

  assert.equal(harness.location.pathname, '/');
  assert.equal(harness.events.some((event) => event.type === 'session.selected'), false);
  assert.equal(harness.events.at(-1)?.type, 'command.error');
  assert.equal(harness.events.at(-1)?.message.includes(harness.targetId), false);
});

test('session selection succeeds only after exact route and page readiness stay stable', async () => {
  const harness = sessionHarness({ readinessDelayMs: 200 });

  await harness.api.handleSessionsSelect({ commandId: 'fixture-select', sessionId: harness.targetId });

  assert.equal(harness.location.href, harness.targetUrl);
  assert.equal(harness.events.at(-1)?.type, 'session.selected');
  assert.equal(harness.events.at(-1)?.session?.id, harness.targetId);
});

test('an already selected session still waits for page readiness and route stability', async () => {
  const harness = sessionHarness({ startOnTarget: true, readinessDelayMs: 150 });
  const started = Date.now();

  const session = await harness.api.selectSessionById(harness.targetId);

  assert.equal(session.id, harness.targetId);
  assert.ok(Date.now() - started >= 1_100);
});

for (const outcome of ['late route', 'unchanged route', 'stale transcript', 'existing draft']) {
  test(`new chat verifies the route and empty composer after one click with ${outcome}`, async () => {
    const location = new URL('https://chatgpt.com/c/previous');
    let now = 0;
    let clicks = 0;
    const button = {
      getAttribute: name => name === 'aria-label' ? 'New chat' : null,
      click() { clicks++; },
    };
    const document = { readyState: 'complete', querySelectorAll: () => [button] };
    const context = { location, document, URL, Date: { now: () => now } };
    vm.runInNewContext(SESSION_COMMANDS, context);
    const api = context.ChatGptSessionCommands.createSessionCommands({
      CONFIG: { pageReadySettleMs: 200, sessionSelectTimeoutMs: 2_000 },
      delay: async ms => {
        now += ms;
        if (now >= 1_000 && outcome !== 'unchanged route') location.pathname = '/';
      },
      isVisible: () => true, visibleText: () => '',
      getTurnNodes: () => now < 1_400 || outcome === 'stale transcript' ? [{}] : [],
      chatPageReadiness: () => ({ ready: true, url: location.href,
        composer: { value: outcome === 'existing draft' ? 'Draft' : '' } }),
    });
    if (outcome === 'late route') {
      assert.equal((await api.openNewSession()).id, 'new');
      assert.ok(now >= 1_600);
    } else await assert.rejects(api.openNewSession(), outcome === 'existing draft' ? /already has a draft/ : /empty new ChatGPT conversation/);
    assert.equal(clicks, 1);
  });
}

test('new Loop can prepare a tar.xz beside its restored Library draft but preserves unrelated drafts', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const parser = await createAssistantFixtureParser();
  const fixture = await fs.readFile(new URL('./fixtures/chat-dom/new-chat-restored-loop.html', import.meta.url), 'utf8');
  const { message, references } = JSON.parse(await fs.readFile(new URL('./fixtures/chat-dom/library-composer-readiness.json', import.meta.url)));
  const prompt = { message: loopPrompt(message, 'BRIDGEDONE-' + 'b'.repeat(48), 1, [], 'Save checkpoint.zip.'),
    attachments: [...references, { name: 'archive.tar.xz', size: 45_525_464 }] };
  let now = 0;
  let clicks = 0;
  sandbox.Date = { now: () => now };
  const button = {
    getAttribute: name => name === 'aria-label' ? 'New chat' : null,
    click() { clicks++; sandbox.location.pathname = '/'; },
  };
  sandbox.document.querySelectorAll = () => [button];
  const config = { pageReadySettleMs: 200, sessionSelectTimeoutMs: 600 };
  let composer;
  const sessions = sandbox.ChatGptSessionCommands.createSessionCommands({
    CONFIG: config, isVisible: () => true, visibleText: () => '', delay: async ms => { now += ms; },
    getTurnNodes: parser.snapshots.getTurnNodes,
    chatPageReadiness: () => ({ ready: true, url: sandbox.location.href, composer }),
  });
  const preparation = sandbox.ChatGptRequestPreparation.createRequestPreparation({
    CONFIG: config, emitChatEvent() {}, openNewSession: sessions.openNewSession,
  });
  const prepare = () => preparation.applySessionOptions({ newSession: true, loopTarget: 'new' }, {}, prompt);
  const draft = checkpoint => [loopPrompt(message, 'BRIDGEDONE-' + 'a'.repeat(48), 1, [], checkpoint),
    ...references.map(item => item.name)].join('\n\n');
  const restored = draft('Save checkpoint.zip.');
  for (const scenario of ['matching', 'matching legacy', 'different checkpoint', 'different text', 'different library', 'different file', 'old upload', 'matching on home']) {
    sandbox.location.pathname = scenario.endsWith('on home') ? '/' : '/c/previous';
    let html = fixture;
    if (scenario === 'different library') html = html.replace('libfile_000000000002', 'libfile_000000000099');
    if (scenario === 'different file') html = html.replace('"file_000000000002"', '"file_000000000099"');
    if (scenario === 'old upload') html = html.replace('data-composer-attachments>', 'data-composer-attachments><button>other.zip</button>');
    const root = parser.mount(html);
    composer = root.querySelector('[role="main"] .ProseMirror');
    const text = scenario === 'matching legacy' ? draft('')
      : scenario === 'different checkpoint' ? draft('Save another.zip.')
      : scenario === 'different text' ? 'My own draft' : restored;
    Object.defineProperty(composer, 'innerText', { value: text });
    const before = clicks;
    if (scenario.startsWith('matching')) await prepare();
    else await assert.rejects(prepare(), /already has a draft or attachments/);
    assert.equal(composer.innerText, text);
    assert.equal(clicks - before, scenario.endsWith('on home') ? 0 : 1);
  }
});
