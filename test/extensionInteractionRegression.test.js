import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { bootstrapExtensionContentRuntime } from './helpers/extensionContentRuntime.js';

function composerDependencies(overrides = {}) {
  return {
    CONFIG: {},
    DOM_PARSER: {
      userTurnMatchesExpectedText(actual, expected) {
        const a = String(actual || '').trim();
        const e = String(expected || '').trim();
        return !e || a === e || a.endsWith(`\n${e}`) || a.startsWith(`${e}\n`);
      },
    },
    conversationIdFromUrl() { return 'session'; },
    async delay() {},
    diagnostic() {},
    emitChatEvent() {},
    emitRequestProgress() {},
    getActiveRequest() { return null; },
    getTurnNodes() { return []; },
    isGenerating() { return false; },
    isPrimaryChatSurfaceElement() { return true; },
    isVisible() { return true; },
    normalizeComparable(value) { return String(value || '').trim(); },
    setRequestPhase() {},
    turnKey(_turn, index) { return `turn-${index}`; },
    turnRole() { return ''; },
    visibleText(node) { return String(node?.textContent || ''); },
    async waitForChatPageReady() {},
    ...overrides,
  };
}

test('ordinary send becomes ready on a DOM mutation while hidden-tab timers are stalled', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  let observeMutation;
  let sendVisible = false;
  let textMatches = false;
  sandbox.MutationObserver = class {
    constructor(callback) { observeMutation = callback; }
    observe() {}
    disconnect() {}
  };
  sandbox.setTimeout = () => 1;
  sandbox.clearTimeout = () => {};
  const send = { isConnected: true, getAttribute: () => null };
  const form = {
    nodeType: 1, tagName: 'FORM', isConnected: true,
    matches: () => false, closest: () => null,
    querySelectorAll: selector => sendVisible && selector === '[data-testid="send-button"]' ? [send] : [],
  };
  const editor = {
    nodeType: 1, tagName: 'DIV', isConnected: true, parentElement: form,
    getAttribute: name => name === 'contenteditable' ? 'plaintext-only' : null,
    closest: selector => selector === 'form' ? form : null,
  };
  sandbox.document.querySelectorAll = selector => selector.includes('#prompt-textarea[contenteditable]') ? [editor] : [];
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    delay: () => assert.fail('Ordinary Send should use the current DOM and its mutations'),
  }));
  const result = commands.waitForPromptSendButton({ requestId: 'message' }, 1000, () => textMatches);
  assert.equal(typeof observeMutation, 'function');
  sendVisible = true;
  observeMutation();
  textMatches = true;
  observeMutation();
  assert.equal(await result, send);
});

const libraryComposer = JSON.parse(await fs.readFile(new URL('./fixtures/chat-dom/library-composer-readiness.json', import.meta.url), 'utf8'));

for (const outcome of ['populated draft', 'late Send', 'modal dismissed', 'attachment reappears', 'new user turn',
  'disabled Send', 'wrong file ID', 'changed text', 'ended request']) {
  test(`Library submission handles ${outcome}`, async () => {
    const { sandbox } = await bootstrapExtensionContentRuntime();
    const library = sandbox.ChatGptLibraryFileMentions;
    const references = libraryComposer.references.map(library.parse);
    const submittedText = [libraryComposer.message, ...references.map(file => file.name)].join('\n');
    let time = 0;
    let activeDialog = outcome === 'modal dismissed' || outcome === 'new user turn';
    let uploadsReady = outcome !== 'attachment reappears';
    let turns = [];
    const observers = new Set();
    const timers = new Map();
    sandbox.Date = { now: () => time };
    sandbox.setTimeout = (run, timeout) => {
      const id = Symbol();
      timers.set(id, { run, at: time + timeout });
      return id;
    };
    sandbox.clearTimeout = id => timers.delete(id);
    sandbox.MutationObserver = class {
      constructor(notify) { this.notify = notify; }
      observe(target, options) { this.target = target; this.attributes = options.attributeFilter; observers.add(this); }
      disconnect() { observers.delete(this); }
    };
    sandbox.DataTransfer = class extends Map {
      setData(type, data) { this.set(type, data); }
    };
    sandbox.ClipboardEvent = class { constructor(type, data) { Object.assign(this, { type }, data); } };
    sandbox.InputEvent = class { constructor(type) { this.type = type; } };
    let selectedEditor = null;
    sandbox.window.getSelection = () => ({
      removeAllRanges() { selectedEditor = null; },
      addRange(range) { selectedEditor = range.element; },
    });
    sandbox.document.createRange = () => ({ selectNodeContents(element) { this.element = element; } });
    const advance = (to) => {
      time = to;
      for (const [id, timer] of timers) {
        if (timer.at > to) continue;
        timers.delete(id);
        timer.run();
      }
    };

    let clicks = 0;
    let pastes = 0;
    const hasDraft = outcome === 'populated draft';
    let draftText = hasDraft ? submittedText : '';
    let liveMentions = hasDraft ? libraryComposer.mentions : [];
    let sendEnabled = activeDialog || !uploadsReady || outcome === 'wrong file ID' || outcome === 'changed text';
    const send = {
      isConnected: true,
      getAttribute(name) {
        return name === 'aria-disabled' ? String(!sendEnabled) : libraryComposer.sendButton[name] ?? null;
      },
      click() {
        assert.equal(editor.innerText, submittedText);
        assert.equal(liveMentions.length, references.length);
        clicks++;
        editor.innerText = editor.textContent = '';
        liveMentions = [];
      },
    };
    const form = {
      tagName: 'FORM', matches: () => false,
      querySelectorAll: selector => selector === 'button[type="submit"]' ? [send] : [],
      requestSubmit() { assert.fail('Library submission needs a verified Send button'); },
    };
    const main = { isConnected: true, contains: node => node === editor, querySelectorAll: () => [] };
    const editor = {
      tagName: 'DIV', isContentEditable: true, innerText: draftText, textContent: draftText,
      getAttribute: name => name === 'contenteditable' ? 'true' : null,
      closest: selector => selector === 'form' ? form : main,
      focus() {},
      querySelectorAll: () => liveMentions.map((attributes, index) => ({
        getAttribute: name => outcome === 'wrong file ID' && index === 1 && name === 'chatgpt-library-file-mention-file-id'
          ? 'file_000000000003' : attributes[name] ?? null,
      })),
      dispatchEvent(event) {
        if (event.type !== 'paste') return;
        assert.equal(selectedEditor, this);
        pastes++;
        const text = event.clipboardData.get('text/plain');
        // The live editor pastes into its current document when its model still contains the draft.
        draftText = [draftText, text].filter(Boolean).join('\n');
        liveMentions = [...liveMentions, ...libraryComposer.mentions];
        this.innerText = this.textContent = outcome === 'changed text' ? `${draftText}\nExtra text` : draftText;
      },
    };
    sandbox.document.execCommand = command => {
      assert.equal(command, 'delete');
      assert.equal(selectedEditor, editor);
      editor.innerText = editor.textContent = '';
      queueMicrotask(() => { draftText = ''; liveMentions = []; });
      return true;
    };
    sandbox.document.querySelectorAll = selector => {
      if (selector.includes('#prompt-textarea[contenteditable]')) return [editor];
      if (activeDialog && selector.includes(`[role="${libraryComposer.blockingDialog.role}"][aria-modal="${libraryComposer.blockingDialog['aria-modal']}"]`)) return [{}];
      return [];
    };
    const request = { requestId: 'library-submit', options: {} };
    let activeRequest = request;
    const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
      CONFIG: { promptSubmitAckTimeoutMs: 1_000 },
      getActiveRequest: () => activeRequest,
      DOM_PARSER: sandbox.ChatGptDomParserCore,
      getTurnNodes: () => turns,
      turnRole: turn => turn.role,
    }));
    let checkedBoundary = 0;
    const pending = commands.enterPrompt(libraryComposer.message, request, {
      libraryReferences: references, submittedText,
      attachmentsReady: () => uploadsReady,
      onSubmissionBoundary: () => { assert.equal(uploadsReady, true); checkedBoundary++; },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(pastes, 1);
    assert.equal(clicks, 0);
    if (hasDraft) assert.deepEqual(liveMentions, libraryComposer.mentions);

    const notifyBody = () => {
      for (const observer of observers) {
        if (observer.target === sandbox.document.body && observer.attributes.includes('aria-disabled')) observer.notify();
      }
    };
    if (outcome === 'modal dismissed' || outcome === 'attachment reappears' || outcome === 'new user turn') {
      advance(10_000);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(clicks, 0);
      activeDialog = false;
      uploadsReady = true;
      if (outcome === 'new user turn') turns = [{ role: 'user', textContent: submittedText }];
      const rejected = outcome === 'new user turn' && assert.rejects(pending, { code: 'PROMPT_SUBMIT_UNCERTAIN' });
      notifyBody();
      if (rejected) {
        await rejected;
        assert.equal(clicks, 0);
        assert.equal(checkedBoundary, 0);
      } else {
        assert.equal((await pending).confirmed, true);
        assert.equal(clicks, 1);
        assert.equal(checkedBoundary, 1);
      }
    } else if (hasDraft || outcome === 'late Send' || outcome === 'ended request') {
      advance(1_600);
      if (outcome === 'ended request') activeRequest = null;
      sendEnabled = true;
      notifyBody();
      if (activeRequest) {
        assert.equal((await pending).confirmed, true);
        assert.equal(checkedBoundary, 1);
        assert.equal(clicks, 1);
      } else {
        const rejected = assert.rejects(pending, { code: 'PROMPT_SUBMIT_NOT_READY', provenNotExecuted: true });
        advance(10_000);
        await rejected;
        assert.equal(checkedBoundary, 0);
        assert.equal(clicks, 0);
      }
    } else {
      const codes = { 'disabled Send': 'PROMPT_SUBMIT_NOT_READY', 'wrong file ID': 'ATTACHMENTS_MISSING_BEFORE_SUBMIT',
        'changed text': 'COMPOSER_TEXT_CHANGED' };
      const rejected = assert.rejects(pending, { code: codes[outcome], provenNotExecuted: true });
      advance(10_000);
      await new Promise(resolve => setImmediate(resolve));
      advance(15_000);
      await rejected;
      assert.equal(checkedBoundary, 0);
      assert.equal(clicks, 0);
    }
    assert.equal(pastes, 1);
  });
}

test('reuses verified readiness only for the same request and mounted chat surface', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  let elapsed = 1_000;
  let waits = 0;
  let switches = 0;
  let composer = { isConnected: true };
  const main = { isConnected: true };
  sandbox.Date = { now: () => elapsed };
  sandbox.document.readyState = 'complete';
  const preparation = sandbox.ChatGptRequestPreparation.createRequestPreparation({
    CONFIG: { pageReadySettleMs: 200, pageReadyTimeoutMs: 5000 },
    delay: async () => { elapsed += 200; waits += 1; },
    findChatMain: () => main, findComposer: () => composer, isVisible: () => true,
    getCurrentSession: () => ({ id: 'existing' }), selectSessionById: () => { switches += 1; },
    emitChatEvent() {}, diagnostic() {}, schedulePageStatus() {},
  });
  const request = { requestId: 'request' };
  await preparation.waitForChatPageReady(request);
  await preparation.applySessionOptions({ sessionId: 'existing' }, request);
  await preparation.waitForChatPageReady(request, { stage: 'session' });
  assert.equal(switches, 0);
  assert.equal(waits, 1);
  composer = { isConnected: true };
  await preparation.waitForChatPageReady(request, { stage: 'prompt.submit' });
  assert.equal(waits, 2);
});

test('composer steering refuses to synthesize Enter while ChatGPT exposes only the stop control', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  let submitCount = 0;
  const events = [];
  const form = {
    tagName: 'FORM',
    matches() { return false; },
    querySelectorAll() { return []; },
    closest() { return null; },
    requestSubmit() { submitCount += 1; },
  };
  const composer = {
    tagName: 'DIV',
    disabled: false,
    readOnly: false,
    parentElement: form,
    getAttribute() { return null; },
    closest(selector) { return selector === 'form' ? form : null; },
    querySelectorAll() { return []; },
    dispatchEvent(event) { events.push(event); return true; },
  };
  sandbox.document.querySelectorAll = (selector) => selector.includes('#prompt-textarea[contenteditable]') ? [composer] : [];

  const diagnostics = [];
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    diagnostic(name, data) { diagnostics.push({ name, data }); },
  }));

  assert.throws(() => commands.submitComposer(composer, { requestId: 'steer-request' }, { kind: 'steer', attempt: 2 }), (error) => {
    assert.equal(error.code, 'STEER_SUBMIT_NOT_READY');
    assert.equal(error.provenNotExecuted, true);
    return true;
  });
  assert.equal(submitCount, 0);
  assert.equal(events.length, 0);
  assert.deepEqual(diagnostics.map((entry) => entry.name), ['send_button.not_found_steer_blocked']);
  assert.equal(diagnostics[0].data.kind, 'steer');
  assert.equal(diagnostics[0].data.attempt, 2);
});


test('composer steering observes the real send control without relying on hidden-tab timer polling', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  let mutationCallback = null;
  let sendReady = false;
  let clickCount = 0;
  sandbox.MutationObserver = class {
    constructor(callback) { mutationCallback = callback; }
    observe() {}
    disconnect() {}
  };
  sandbox.setTimeout = setTimeout;
  sandbox.clearTimeout = clearTimeout;
  const sendButton = {
    disabled: false,
    isConnected: true,
    getAttribute(name) { return name === 'data-testid' ? 'send-button' : null; },
    click() { clickCount += 1; },
  };
  const stopButton = {
    disabled: false,
    isConnected: true,
    getAttribute(name) {
      if (name === 'data-testid') return 'stop-button';
      if (name === 'aria-label') return 'Stop generating';
      return null;
    },
  };
  const form = {
    nodeType: 1,
    tagName: 'FORM',
    isConnected: true,
    matches() { return false; },
    closest() { return null; },
    querySelectorAll(selector) {
      if (selector.includes('send') || selector.includes('Send')) return sendReady ? [sendButton] : [];
      if (selector.includes('stop') || selector.includes('Stop')) return sendReady ? [] : [stopButton];
      if (selector === 'button, [role="button"]') return sendReady ? [sendButton] : [stopButton];
      return [];
    },
    contains(node) { return node === composer || node === sendButton || node === stopButton; },
  };
  const composer = {
    nodeType: 1,
    tagName: 'DIV', isConnected: true, isContentEditable: true, disabled: false, readOnly: false,
    parentElement: form,
    getAttribute(name) { if (name === 'contenteditable') return 'plaintext-only'; if (name === 'id') return 'prompt-textarea'; return null; },
    closest(selector) { return selector === 'form' ? form : null; },
    querySelectorAll() { return []; },
  };
  sandbox.document.querySelectorAll = (selector) => selector.includes('#prompt-textarea[contenteditable]') ? [composer] : [];
  const diagnostics = [];
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    CONFIG: { steerSubmitReadyTimeoutMs: 5_000 },
    diagnostic(name, data) { diagnostics.push({ name, data }); },
  }));

  const pending = commands.waitForSteerSubmitButton({ requestId: 'steer-wait', options: {} });
  await Promise.resolve();
  assert.equal(typeof mutationCallback, 'function');
  sendReady = true;
  mutationCallback([{ type: 'childList' }]);
  const ready = await pending;
  assert.equal(ready.button, sendButton);
  const method = commands.submitComposer(composer, { requestId: 'steer-wait' }, { kind: 'steer', button: ready.button });
  assert.equal(method, 'button');
  assert.equal(clickCount, 1);
  assert.equal(diagnostics.some((entry) => entry.name === 'steer.submit.waiting'), true);
  assert.equal(diagnostics.some((entry) => entry.name === 'steer.submit.ready'), true);
});



async function exerciseSteerControl({ finishAt = '', earlyTimer = false, replaceButton = false } = {}) {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  let mutationCallback = null;
  let stopVisible = true;
  let responseFinished = false;
  let submissions = 0;
  let ready = false;
  let now = 1_000;
  let nextTimerId = 1;
  const timers = new Map();

  sandbox.Date = { now: () => now };
  sandbox.MutationObserver = class {
    constructor(callback) { mutationCallback = callback; }
    observe() {}
    disconnect() {}
  };
  sandbox.setTimeout = (callback, delayMs) => {
    const id = nextTimerId++;
    timers.set(id, { callback, delayMs, active: true });
    return id;
  };
  sandbox.clearTimeout = (id) => {
    const timer = timers.get(id);
    if (timer) timer.active = false;
  };

  let sendButton = {
    disabled: false,
    isConnected: true,
    getAttribute(name) {
      if (name === 'data-testid') return 'send-button';
      if (name === 'aria-label') return 'Send prompt';
      return null;
    },
    click() { submissions += 1; },
  };
  const stopButton = {
    disabled: false,
    isConnected: true,
    getAttribute(name) {
      if (name === 'data-testid') return 'stop-button';
      if (name === 'aria-label') return 'Stop generating';
      return null;
    },
  };
  const form = {
    nodeType: 1,
    tagName: 'FORM',
    isConnected: true,
    matches() { return false; },
    closest() { return null; },
    querySelectorAll(selector) {
      if (selector.includes('send') || selector.includes('Send')) return [sendButton];
      if (selector.includes('stop') || selector.includes('Stop')) return stopVisible ? [stopButton] : [];
      if (selector === 'button, [role="button"]') return stopVisible ? [stopButton, sendButton] : [sendButton];
      return [];
    },
    contains(node) { return node === composer || node === sendButton || node === stopButton; },
  };
  const composer = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    isContentEditable: true,
    disabled: false,
    readOnly: false,
    parentElement: form,
    getAttribute(name) {
      if (name === 'contenteditable') return 'plaintext-only';
      if (name === 'id') return 'prompt-textarea';
      return null;
    },
    closest(selector) { return selector === 'form' ? form : null; },
    querySelectorAll() { return []; },
  };
  sandbox.document.querySelectorAll = (selector) => selector.includes('#prompt-textarea[contenteditable]') ? [composer] : [];

  const earlierAssistant = { key: 'finished-earlier', querySelectorAll: () => [] };
  const currentAssistant = { key: 'current-assistant', querySelectorAll: () => [] };
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    CONFIG: { steerSubmitReadyTimeoutMs: 5_000 },
    getTurnNodes: () => [earlierAssistant, currentAssistant],
    turnKey: (turn) => turn.key,
    responseActionBarVisible: (turn) => turn === earlierAssistant || (turn === currentAssistant && responseFinished),
  }));
  const request = { requestId: 'steer-transition', assistantTurnKey: currentAssistant.key, options: {} };
  const pending = commands.waitForSteerSubmitButton(request);
  pending.then(() => { ready = true; }, () => {});
  await Promise.resolve();

  mutationCallback([{ type: 'attributes' }]);
  await Promise.resolve();
  assert.equal(ready, false);

  stopVisible = false;
  mutationCallback([{ type: 'childList' }]);

  const settleTimer = Array.from(timers.values()).find((timer) => timer.active && timer.delayMs === 350);
  assert.ok(settleTimer, 'expected the 350ms steering stability timer');
  if (finishAt === 'settle') responseFinished = true;
  now += earlyTimer ? 349 : 350;
  settleTimer.callback();
  if (earlyTimer) {
    const lastMillisecond = Array.from(timers.values()).find(timer => timer.active && timer.delayMs === 1);
    assert.ok(lastMillisecond);
    now++;
    lastMillisecond.callback();
  }

  function isClosed(error) {
    return error.code === 'STEER_WINDOW_CLOSED' && error.provenNotExecuted === true;
  }
  if (finishAt === 'settle') {
    await assert.rejects(pending, isClosed);
    assert.equal(submissions, 0);
    return;
  }

  const control = await pending;
  assert.equal(control.button, sendButton);
  if (replaceButton) {
    sendButton = { ...sendButton };
    control.button.isConnected = false;
    control.button.click = () => assert.fail('stale Send button');
  }
  const submit = () => commands.submitComposer(composer, request, { kind: 'steer', button: control.button });
  if (finishAt === 'submit') {
    responseFinished = true;
    assert.throws(submit, isClosed);
    assert.equal(submissions, 0);
    return;
  }
  assert.equal(submit(), 'button');
  assert.equal(submissions, 1);
}

test('steering waits while Stop coexists with Send and clicks Send once after Stop goes away', async () => {
  await exerciseSteerControl();
});

test('steering handles a slightly early stability timer and a replaced Send button', async () => {
  await exerciseSteerControl({ earlyTimer: true, replaceButton: true });
});

test('steering refuses a visible Send if the anchored response finishes during control settling', async () => {
  await exerciseSteerControl({ finishAt: 'settle' });
});

test('steering checks the anchored response again just before the click', async () => {
  await exerciseSteerControl({ finishAt: 'submit' });
});

test('modern plaintext-only composer and visible chat surface satisfy initial page readiness', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const hiddenMain = {
    nodeType: 1,
    tagName: 'MAIN',
    isConnected: true,
    hiddenForTest: true,
    contains() { return false; },
    querySelectorAll() { return []; },
    closest() { return null; },
    getAttribute() { return null; },
  };
  const visibleMain = {
    nodeType: 1,
    tagName: 'MAIN',
    isConnected: true,
    contains(node) { return node === composer; },
    querySelectorAll() { return []; },
    closest() { return null; },
    getAttribute() { return null; },
  };
  const composer = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    isContentEditable: true,
    disabled: false,
    readOnly: false,
    parentElement: visibleMain,
    getAttribute(name) {
      if (name === 'contenteditable') return 'plaintext-only';
      if (name === 'role') return 'textbox';
      if (name === 'id') return 'prompt-textarea';
      return null;
    },
    closest(selector) { return selector.includes('main') ? visibleMain : null; },
    querySelectorAll() { return []; },
  };
  sandbox.document.querySelectorAll = (selector) => {
    if (selector.includes('#prompt-textarea[contenteditable]')) return [composer];
    if (selector === 'main, [role="main"]') return [hiddenMain, visibleMain];
    return [];
  };

  const isVisible = (element) => element !== hiddenMain;
  const diagnostics = [];
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    diagnostic(name, data) { diagnostics.push({ name, data }); },
    isVisible,
  }));
  assert.equal(commands.findComposer(), composer);
  assert.equal(commands.findChatMain(), visibleMain);

  const preparation = sandbox.ChatGptRequestPreparation.createRequestPreparation({
    CONFIG: { pageReadyTimeoutMs: 5_000, pageReadySettleMs: 150 },
    DOM_PARSER: {},
    INTELLIGENCE_UI_TIMING: {},
    async delay() {},
    diagnostic() {},
    emitChatEvent() {},
    findChatMain: commands.findChatMain,
    findComposer: commands.findComposer,
    isVisible,
    async openNewSession() {},
    async readIntelligenceState() { return null; },
    schedulePageStatus() {},
    async selectSessionById() {},
    send() {},
    async trySelectIntelligenceOption() { return null; },
  });
  const readiness = preparation.chatPageReadiness();
  assert.equal(readiness.ready, true);
  assert.equal(readiness.chatMainReady, true);
  assert.equal(readiness.composerReady, true);
  assert.equal(readiness.composer, composer);
  assert.equal(readiness.url, 'https://chatgpt.com/');
  assert.equal(diagnostics.some((entry) => entry.name === 'dom_schema.composer_ambiguous'), false);
});

test('turn lookup honors the recorded index and otherwise chooses the newest duplicate React key', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const turns = [
    { id: 'old', key: 'duplicate-key' },
    { id: 'middle', key: 'other-key' },
    { id: 'new', key: 'duplicate-key' },
  ];
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    getTurnNodes() { return turns; },
    turnKey(turn) { return turn.key; },
  }));

  assert.equal(commands.findTurnByKey('duplicate-key', 0), turns[0]);
  assert.equal(commands.findTurnByKey('duplicate-key', 99), turns[2]);
  assert.equal(commands.findTurnByKey('duplicate-key'), turns[2]);
});

test('artifact source lookup forwards both the stored turn key and turn index', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const calls = [];
  const expected = { id: 'source-turn' };
  const transfer = sandbox.ChatGptArtifactTransfer.createArtifactTransfer({
    isBrowserOnlyArtifactUrl() { return false; },
    isCurrentPageNavigationUrl() { return false; },
    findTurnByKey(key, index) { calls.push({ key, index }); return expected; },
  });

  const root = transfer.artifactSourceRoot({ sourceTurnKey: 'duplicate-key', sourceTurnIndex: 17 });
  assert.equal(root, expected);
  assert.deepEqual(calls, [{ key: 'duplicate-key', index: 17 }]);
});


const loopWindow = JSON.parse(await fs.readFile(new URL('./fixtures/chat-dom/loop-history-window.json', import.meta.url), 'utf8'));

async function exercisePlainPrompt(timing) {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  sandbox.HTMLTextAreaElement = class {};
  let mutationCallback = null;
  let observerArmed = false;
  let turns = [];
  sandbox.MutationObserver = class {
    constructor(callback) { mutationCallback = callback; }
    observe() { observerArmed = true; }
    disconnect() {}
  };
  let deadline;
  sandbox.setTimeout = callback => { deadline = callback; return 1; };
  sandbox.clearTimeout = () => {};
  sandbox.DataTransfer = class {
    constructor() { this.value = ''; }
    setData(_type, value) { this.value = String(value); }
  };
  sandbox.ClipboardEvent = class {
    constructor(type, options = {}) { this.type = type; this.clipboardData = options.clipboardData; }
  };
  sandbox.InputEvent = class { constructor(type) { this.type = type; } };

  const historyCase = historyTimings.includes(timing);
  if (historyCase) turns = loopWindow.initial;
  const prompt = historyCase ? loopWindow.prompt : 'hidden tab prompt';
  let changes = 0;
  let clicks = 0;
  let fallbackSubmits = 0;
  const userTurn = { textContent: prompt };
  const sendButton = {
    disabled: timing === 'late control',
    isConnected: true,
    getAttribute(name) { return name === 'data-testid' ? 'send-button' : null; },
    click() {
      clicks++;
      assert.equal(composer.value, prompt);
      assert.equal(observerArmed, true, 'submission observer must be armed before the physical click');
      if (timing === 'missed mutation') return;
      turns = historyCase ? [...turns, loopWindow.sent] : [userTurn];
      mutationCallback([{ type: 'childList' }]);
    },
  };
  const form = {
    requestSubmit() { fallbackSubmits++; },
    nodeType: 1,
    tagName: 'FORM',
    isConnected: true,
    matches() { return false; },
    closest() { return null; },
    querySelectorAll(selector) {
      if (selector.includes('send') || selector.includes('Send') || selector === 'button, [role="button"]') return [sendButton];
      return [];
    },
    contains(node) { return node === composer || node === sendButton; },
    getAttribute() { return null; },
  };
  const composer = {
    nodeType: 1,
    tagName: 'TEXTAREA',
    value: '',
    disabled: false,
    readOnly: false,
    isConnected: true,
    parentElement: form,
    focus() {},
    getAttribute(name) { return name === 'id' ? 'prompt-textarea' : null; },
    closest(selector) { return selector === 'form' ? form : selector.includes('main') ? main : null; },
    querySelectorAll() { return []; },
    dispatchEvent(event) {
      if (event.type === 'input') changes++;
      if (event?.type === 'paste') this.value = String(event.clipboardData?.value || '');
      return true;
    },
  };
  const main = {
    nodeType: 1,
    tagName: 'MAIN',
    isConnected: true,
    contains(node) { return node === composer || node === form || node === sendButton || node === userTurn; },
    querySelectorAll() { return []; },
    closest() { return null; },
    getAttribute() { return null; },
  };
  sandbox.document.querySelectorAll = (selector) => {
    if (selector.includes('textarea#prompt-textarea')) return [composer];
    if (selector === 'main, [role="main"]') return [main];
    return [];
  };

  const request = { requestId: 'hidden-request', options: {} };
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    CONFIG: { promptSubmitAckTimeoutMs: 4_000 },
    getActiveRequest: () => request,
    diagnostic(name) {
      if (name === 'prompt.submit.ready' && timing === 'vanished control') sendButton.disabled = true;
      if (name !== 'composer.filled') return;
      if (timing === 'older prompt') turns = [...loopWindow.history, ...turns];
      if (timing === 'new prompt') turns = [...turns, loopWindow.sent];
      if (timing === 'disjoint window' || timing === 'remounted history') turns = loopWindow.history;
    },
    DOM_PARSER: sandbox.ChatGptDomParserCore,
    getTurnNodes() { return turns; },
    isGenerating: () => timing === 'active generation' && changes > 0,
    turnKey(node) { return node.key || 'user-hidden'; },
    turnRole(node) { return node.role || 'user'; },
    visibleText(node) { return node.text ?? node.textContent; },
  }));
  const pending = commands.enterPrompt(prompt, request, { kind: 'prompt' });
  if (timing === 'disjoint window' || timing === 'remounted history') {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(clicks, 0);
    if (timing === 'disjoint window') deadline();
    else {
      turns = [...loopWindow.history, ...loopWindow.initial.slice(-2)];
      mutationCallback();
    }
  }
  if (['new prompt', 'disjoint window', 'active generation'].includes(timing)) {
    await assert.rejects(pending, { code: 'PROMPT_SUBMIT_UNCERTAIN' });
    assert.equal(clicks, 0);
    return;
  }
  if (timing === 'vanished control') {
    await assert.rejects(pending, { code: 'PROMPT_SUBMIT_NOT_READY', provenNotExecuted: true });
    assert.equal(clicks, 0);
    assert.equal(fallbackSubmits, 0);
    return;
  }
  await new Promise(resolve => setImmediate(resolve));
  if (timing === 'late control') {
    assert.equal(clicks, 0);
    sendButton.disabled = false;
    mutationCallback();
  }
  if (timing === 'missed mutation') {
    turns = [userTurn];
    deadline();
  }
  const evidence = await pending;
  assert.equal(changes, 1);
  assert.equal(clicks, 1);
  assert.equal(evidence.confirmed, true);
  assert.equal(evidence.reason, 'new_user_turn');
  assert.equal(evidence.turnKey, historyCase ? loopWindow.sent.key : 'user-hidden');
  composer.value = `${prompt}\n${prompt}`;
  let dispatched = false;
  assert.throws(() => commands.submitComposer(composer, { requestId: 'hidden-request' }, {
    expectedText: prompt,
    onSubmissionBoundary: () => { dispatched = true; },
  }), error => error.code === 'COMPOSER_TEXT_CHANGED' && error.provenNotExecuted === true);
  assert.equal(dispatched, false);
}

for (const timing of ['immediate', 'late control', 'missed mutation', 'vanished control']) {
  test(`plain prompt checks a single draft and live Send with ${timing}`, () => exercisePlainPrompt(timing));
}

const historyTimings = ['older prompt', 'new prompt', 'disjoint window', 'remounted history', 'active generation'];
for (const timing of historyTimings) {
  test(`Loop checks the transcript before Send with ${timing}`, () => exercisePlainPrompt(timing));
}

test('submission and anchoring agree across virtualized windows of repeated prompts', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const core = sandbox.ChatGptDomParserCore;
  const { history, initial, sent, prompt } = loopWindow;
  const baseline = new Set(initial.map(record => record.key));
  let sample;
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    DOM_PARSER: core, getTurnNodes: () => sample, turnKey: node => node.key,
    turnRole: node => node.role, visibleText: node => node.text,
  }));
  function check(records, expected) {
    sample = records;
    const evidence = commands.promptSubmissionEvidence({}, baseline, prompt, null, { requireUserTurn: true });
    const anchor = core.selectLatestMatchingNewTurnRecord(sample, baseline, 'user', prompt);
    assert.equal(evidence.turnKey ?? null, expected);
    assert.equal(anchor?.key ?? null, expected);
  }

  // Even a matching user key outside the original viewport could be old.
  check(history, null);
  check([sent], null);
  for (let start = 0; start < initial.length; start++) {
    for (let end = start + 1; end <= initial.length; end++) {
      const window = initial.slice(start, end);
      check([...history, ...window], null);
      check([...history, ...window, sent], sent.key);
    }
  }
  check([...initial.slice(-1), sent], sent.key);
});

test('composer submission accepts rendered padding before a Markdown URL with matching DOM text', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const url = 'https://chatgpt.com/space/file/libfile_fixture';
  const prompt = `Open [this file](${url}).`;
  const composer = {
    nodeType: 1,
    tagName: 'DIV',
    isContentEditable: true,
    isConnected: true,
    innerText: `Open [this file]( ${url}).`,
    textContent: prompt,
    getAttribute(name) { return name === 'contenteditable' ? 'true' : null; },
    closest() { return null; },
  };
  sandbox.document.querySelectorAll = (selector) => selector.includes('#prompt-textarea[contenteditable]') ? [composer] : [];
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies());
  let submitted = 0;
  const options = { expectedText: prompt, button: { getAttribute: () => 'Send', click() { submitted += 1; } } };
  const request = { requestId: 'url-padding' };

  assert.equal(commands.submitComposer(composer, request, options), 'button');
  composer.textContent = prompt.replace('libfile_fixture', 'libfile_different');
  assert.throws(() => commands.submitComposer(composer, request, options), { code: 'COMPOSER_TEXT_CHANGED' });
  composer.textContent = prompt;
  composer.innerText = composer.innerText.replace('libfile_fixture', 'libfile_different');
  assert.throws(() => commands.submitComposer(composer, request, options), { code: 'COMPOSER_TEXT_CHANGED' });
  assert.equal(submitted, 1);
});

test('steer acknowledgement uses a longer bounded proof window than an ordinary prompt', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    CONFIG: { promptSubmitAckTimeoutMs: 4_000, steerSubmitAckTimeoutMs: 30_000, steerSubmitReadyTimeoutMs: 90_000 },
  }));
  assert.equal(commands.resolveSubmissionAckTimeoutMs({ options: {} }, 'prompt'), 4_000);
  assert.equal(commands.resolveSubmissionAckTimeoutMs({ options: {} }, 'steer'), 30_000);
  assert.equal(commands.resolveSubmissionAckTimeoutMs({ options: { promptSubmitAckTimeoutMs: 12_000 } }, 'steer'), 30_000);
  assert.equal(commands.resolveSubmissionAckTimeoutMs({ options: { steerSubmitAckTimeoutMs: 8_000 } }, 'steer'), 8_000);
});


test('prompt submission evidence rejects an unrelated new user turn even when the composer cleared', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const unrelatedTurn = { textContent: 'stale passive workflow prompt' };
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    DOM_PARSER: sandbox.ChatGptDomParserCore,
    getTurnNodes() { return [unrelatedTurn]; },
    turnKey() { return 'user-stale'; },
    turnRole() { return 'user'; },
    visibleText(node) { return node.textContent; },
  }));
  const evidence = commands.promptSubmissionEvidence(
    { requestId: 'project-request' },
    new Set(),
    'current project-context prompt',
    { textContent: 'current project-context prompt' },
  );
  assert.equal(evidence.confirmed, false);
  assert.equal(evidence.reason, 'new_user_turn_text_mismatch');
  assert.equal(evidence.turnKey, 'user-stale');
});

test('prompt submission evidence accepts an attachment-prefixed turn only when its prompt text matches', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  const matchingTurn = { textContent: 'project.zip\nZIP-архив\n\ncurrent project-context prompt' };
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    DOM_PARSER: sandbox.ChatGptDomParserCore,
    getTurnNodes() { return [matchingTurn]; },
    turnKey() { return 'user-project'; },
    turnRole() { return 'user'; },
    visibleText(node) { return node.textContent; },
  }));
  const evidence = commands.promptSubmissionEvidence(
    { requestId: 'project-request' },
    new Set(),
    'current project-context prompt',
    { textContent: 'current project-context prompt' },
  );
  assert.equal(evidence.confirmed, true);
  assert.equal(evidence.reason, 'new_user_turn');
  assert.equal(evidence.turnKey, 'user-project');
});

test('a proven unsubmitted passive prompt is rolled back instead of poisoning the next request', async () => {
  const { sandbox } = await bootstrapExtensionContentRuntime();
  sandbox.HTMLTextAreaElement = class {};
  sandbox.DataTransfer = class {
    constructor() { this.value = ''; }
    setData(_type, value) { this.value = String(value); }
  };
  sandbox.ClipboardEvent = class {
    constructor(type, options = {}) { this.type = type; this.clipboardData = options.clipboardData; }
  };
  sandbox.InputEvent = class { constructor(type) { this.type = type; } };

  const sendButton = {
    disabled: false,
    isConnected: true,
    getAttribute(name) { return name === 'data-testid' ? 'send-button' : null; },
    click() {},
  };
  const form = {
    nodeType: 1,
    tagName: 'FORM',
    isConnected: true,
    matches() { return false; },
    closest() { return null; },
    querySelectorAll(selector) {
      if (selector.includes('send') || selector.includes('Send') || selector === 'button, [role="button"]') return [sendButton];
      return [];
    },
    contains(node) { return node === composer || node === sendButton; },
    getAttribute() { return null; },
  };
  const composer = {
    nodeType: 1,
    tagName: 'TEXTAREA',
    value: '',
    disabled: false,
    readOnly: false,
    isConnected: true,
    parentElement: form,
    focus() {},
    getAttribute(name) { return name === 'id' ? 'prompt-textarea' : null; },
    closest(selector) { return selector === 'form' ? form : selector.includes('main') ? main : null; },
    querySelectorAll() { return []; },
    dispatchEvent(event) {
      if (event?.type === 'paste') this.value = String(event.clipboardData?.value || '');
      return true;
    },
  };
  const main = {
    nodeType: 1,
    tagName: 'MAIN',
    isConnected: true,
    contains(node) { return node === composer || node === form || node === sendButton; },
    querySelectorAll() { return []; },
    closest() { return null; },
    getAttribute() { return null; },
  };
  sandbox.document.querySelectorAll = (selector) => {
    if (selector.includes('textarea#prompt-textarea')) return [composer];
    if (selector === 'main, [role="main"]') return [main];
    return [];
  };

  sandbox.setTimeout = globalThis.setTimeout;
  sandbox.clearTimeout = globalThis.clearTimeout;
  const diagnostics = [];
  const loopRequest = { requestId: 'loop-stale', options: {} };
  let current = { requestId: 'passive-stale', options: {} };
  const commands = sandbox.ChatGptComposerCommands.createComposerCommands(composerDependencies({
    CONFIG: { promptSubmitAckTimeoutMs: 1_000 },
    DOM_PARSER: sandbox.ChatGptDomParserCore,
    getActiveRequest: () => current,
    diagnostic(name, data) { diagnostics.push({ name, data }); },
    async delay() {},
  }));

  await assert.rejects(
    commands.enterPrompt('stale passive workflow prompt', current, { kind: 'passive' }),
    (error) => {
      assert.equal(error.code, 'PROMPT_SUBMIT_NOT_EXECUTED');
      assert.equal(error.provenNotExecuted, true);
      return true;
    },
  );
  assert.equal(composer.value, '');
  assert.equal(diagnostics.some((entry) => entry.name === 'prompt.submit.rolled_back'), true);

  let atBoundary = false;
  current = loopRequest;
  await assert.rejects(commands.enterPrompt('guarded Loop prompt', loopRequest, {
    kind: 'prompt', onSubmissionBoundary: () => { atBoundary = true; },
  }), error => {
    assert.equal(error.code, 'PROMPT_SUBMIT_UNCERTAIN');
    assert.notEqual(error.provenNotExecuted, true);
    return true;
  });
  assert.equal(atBoundary, true);
});
