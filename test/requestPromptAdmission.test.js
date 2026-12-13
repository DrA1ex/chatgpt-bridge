import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createPromptExecutionPlan, resumePromptExecutionPlan } from '../src/bridge/requestExecutionPlan.js';

const COMMAND_FILES = [
  'tools/chrome-bridge-extension/content/attachmentCommands.js',
  'tools/chrome-bridge-extension/content/requestCommandSupport.js',
  'tools/chrome-bridge-extension/content/requestResumeCommands.js',
  'tools/chrome-bridge-extension/content/requestResponseRetry.js',
  'tools/chrome-bridge-extension/content/requestReleaseCommand.js',
  'tools/chrome-bridge-extension/content/requestPromptAdmission.js',
  'tools/chrome-bridge-extension/content/requestPromptCommands.js',
];
const sources = await Promise.all(COMMAND_FILES.map((file) => fs.readFile(path.resolve(file), 'utf8')));
const { renamedFile } = JSON.parse(await fs.readFile(new URL('./fixtures/chat-dom/attachment-upload-observations.json', import.meta.url), 'utf8'));

function makeHarness({ anchor = null, lateAnchor = false, requestKeyAfterAnchor = '', initialRequestKey = '', loopTarget, sessionAfterComposer, upload } = {}) {
  const context = {
    console, URL, File, Event: globalThis.Event, setTimeout, clearTimeout, document: { body: {} },
    MutationObserver: class { observe() {} disconnect() {} },
    DataTransfer: class {
      constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; }
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  for (const source of sources) vm.runInContext(source, context);

  const request = {
    requestId: 'request-admission',
    leaseId: 'lease-admission',
    ownerServerInstanceId: 'server-admission',
    responseEpoch: 0,
    phase: 'model_applied',
    options: {},
    sentAt: 0,
    submittedUserTurnKey: initialRequestKey,
    update(_type, data = {}) { Object.assign(this, data); },
  };
  let activeRequest = request;
  const errors = [];
  const effectResults = [];
  const turns = [{ key: 'user-existing' }];
  const options = { sessionId: 'session-admission', ...(loopTarget ? { loopTarget } : {}) };
  let session = ['empty', 'new'].includes(loopTarget) ? { id: 'new', url: 'https://chatgpt.com/' } : { id: options.sessionId };
  let sent = 0;
  const anchorWaits = [];
  let boundary;
  const attachments = (upload?.names || []).map(name => ({ name, content: 'fixture' }));
  let fileCardNames = upload?.previousCards || [];
  let uploadBusy = false;
  const input = {
    multiple: true,
    getAttribute: () => null,
    hasAttribute: () => false,
    dispatchEvent(event) {
      if (event.type === 'change') fileCardNames = upload.uploadedCards;
    },
  };
  const composerRoot = {
    getAttribute: name => name === 'aria-busy' && uploadBusy ? 'true' : null,
    querySelectorAll(selector) {
      if (selector === 'input[type="file"]') return [input];
      if (selector === '[data-composer-attachments] button[aria-label][aria-keyshortcuts="Alt+Enter"]') {
        return fileCardNames.map(name => ({
          getAttribute: key => ({ ...renamedFile.previewButton, 'aria-label': name })[key] ?? null,
        }));
      }
      return [];
    },
  };
  const { attachFiles, readAttachmentUploadState } = context.ChatGptAttachmentCommands.createAttachmentCommands({
    findComposerRoot: () => composerRoot, diagnostic: () => {}, emitChatEvent: () => {},
    isVisible: () => true, visibleText: () => [...fileCardNames, upload?.otherText].filter(Boolean).join('\n'),
  });
  const commands = context.ChatGptRequestPromptCommands.createRequestPromptCommands({
    REQUEST_STATE: { createRequestState() { throw new Error('prompt continuation must retain its request state'); } },
    applyModelOptions: async () => {},
    applySessionOptions: async () => {},
    attachFiles,
    baselinePassiveTurns: () => {},
    clickStopButton: () => false,
    collectAndEmit: () => {},
    diagnostic: () => {},
    emitChatEvent: () => {},
    enterPrompt: async (message, value, submitOptions) => {
      assert.ok(!value.turnCaptureArmed, 'history must not anchor to the draft before Send');
      if (sessionAfterComposer) session = sessionAfterComposer;
      if (upload) {
        fileCardNames = upload.cardsAtSend;
        uploadBusy = Boolean(upload.busyAtSend);
      }
      submitOptions.onSubmissionBoundary();
      boundary = { armed: value.turnCaptureArmed, baseline: [...value.pendingSubmittedTurnBaseline],
        matchesMessage: value.pendingSubmittedTurnExpectedText === message };
      sent++;
    },
    findStopButton: () => null,
    getActiveRequest: () => activeRequest,
    getAssistantNodes: () => [],
    getConnectedServerInstanceId: () => 'server-admission',
    getCurrentSession: () => session,
    getTurnNodes: () => turns,
    isGenerating: () => false,
    markRequestProgress: () => {},
    readAttachmentUploadState,
    refreshRequestTurnAnchors: () => {},
    registerPassivePromptBoundary: () => {},
    releaseRequest: () => true,
    settleReleaseCleanup: async () => {},
    runObservedRequestEffect: async (_request, _kind, execute, options = {}) => {
      const result = await execute();
      effectResults.push(options.result ? options.result(result) : result);
    },
    schedulePageStatus: () => {},
    schedulePassiveTurnScan: () => {},
    scheduleTabObservation: () => {},
    send: () => {},
    setActiveRequest: (value) => { activeRequest = value; },
    setRequestPhase: (value, phase) => { value.phase = phase; },
    simpleHash: (value) => `hash:${value}`,
    startDomMonitor: () => {},
    turnKey: (turn) => turn.key,
    waitForChatPageReady: async () => {},
    waitForDocumentReady: async () => {},
    waitForSubmittedUserTurnAnchor: async (value, _baseline, { timeoutMs }) => {
      anchorWaits.push(timeoutMs);
      if (lateAnchor && anchorWaits.length === 1) return null;
      if (requestKeyAfterAnchor) value.submittedUserTurnKey = requestKeyAfterAnchor;
      return anchor;
    },
    readSubmittedUserTurnError: () => ({ hasError: false }),
    requestCommandSupport: {
      settleEffectCommandWithoutExecution: async (...args) => { errors.push(args[3]); },
    },
  });

  const initialPlan = createPromptExecutionPlan({
    request: {
      requestId: request.requestId,
      leaseId: request.leaseId,
      ownerServerInstanceId: request.ownerServerInstanceId,
      responseEpoch: request.responseEpoch,
    },
    message: 'admission check prompt',
    options,
    attachments,
  });
  async function continueAfter(effectType) {
    const previousEffectId = initialPlan.steps.find((step) => step.kind === effectType).effectId;
    const executionPlan = resumePromptExecutionPlan(initialPlan, { effectType, mode: 'continue_after' });
    await commands.handlePromptSend({
      type: 'prompt.send',
      commandId: 'prompt-admission-command',
      requestId: request.requestId,
      leaseId: request.leaseId,
      ownerServerInstanceId: request.ownerServerInstanceId,
      responseEpoch: request.responseEpoch,
      message: 'admission check prompt',
      options,
      attachments,
      executionPlan,
      executionStepOnly: true,
      continuationOfEffectId: previousEffectId,
    });
  }

  return {
    request,
    errors,
    effectResults,
    anchorWaits,
    sent: () => sent,
    boundary: () => boundary,
    async submit() {
      await continueAfter('model.apply');
      if (upload && !errors.length) await continueAfter('attachments.upload');
    },
  };
}

test('prompt submission fails closed when ChatGPT does not expose a new matching user turn', async () => {
  for (const scenario of [
    { name: 'missing anchor', anchor: null, requestKeyAfterAnchor: '' },
    { name: 'old anchor', anchor: { key: 'user-existing' }, requestKeyAfterAnchor: 'user-existing' },
    { name: 'mismatched request anchor', anchor: { key: 'user-new' }, requestKeyAfterAnchor: 'user-other' },
  ]) {
    const harness = makeHarness(scenario);
    await harness.submit();

    assert.equal(harness.errors.length, 1, scenario.name);
    assert.equal(harness.errors[0]?.code, 'PROMPT_USER_TURN_ADMISSION_UNCONFIRMED', scenario.name);
    assert.equal(harness.request.phase, 'waiting_for_user_turn', scenario.name);
    assert.equal(harness.effectResults.length, 0, scenario.name);
    assert.equal(harness.sent(), 1, scenario.name);
  }
});

test('a late exact user turn confirms the original Send without another click', async () => {
  const harness = makeHarness({ anchor: { key: 'user-late' }, lateAnchor: true, requestKeyAfterAnchor: 'user-late' });
  await harness.submit();
  assert.deepEqual(harness.anchorWaits, [5_000, 2_000]);
  assert.equal(harness.sent(), 1);
  assert.equal(harness.effectResults[0]?.submittedUserTurnKey, 'user-late');
});

test('prompt submission admits the exact new user-turn key returned by ChatGPT', async () => {
  const harness = makeHarness({
    anchor: { key: 'user-new' },
    requestKeyAfterAnchor: 'user-new',
  });
  await harness.submit();

  assert.equal(harness.errors.length, 0);
  assert.deepEqual(harness.boundary(), { armed: true, baseline: ['user-existing'], matchesMessage: true });
  assert.equal(harness.effectResults.length, 1);
  assert.equal(harness.effectResults[0]?.submittedUserTurnKey, 'user-new');
});

test('a Loop validates the live conversation again immediately before the composer sends', async () => {
  const anchor = { key: 'user-new' };
  for (const loopTarget of ['existing', 'empty', 'new']) {
    const switched = makeHarness({ loopTarget, anchor, requestKeyAfterAnchor: anchor.key,
      sessionAfterComposer: { id: 'different-conversation', url: 'https://chatgpt.com/c/different-conversation' } });
    await switched.submit();
    assert.equal(switched.errors[0]?.code, 'LOOP_SOURCE_CHANGED');
    assert.equal(switched.sent(), 0);
    assert.equal(switched.effectResults.length, 0);
    const expected = makeHarness({ loopTarget, anchor, requestKeyAfterAnchor: anchor.key });
    await expected.submit();
    assert.equal(expected.errors.length, 0);
    assert.equal(expected.sent(), 1);
  }
});

test('a Loop accepts a freshly uploaded file when ChatGPT adds a duplicate number before Send', async () => {
  const { originalName, olderName, previewButton } = renamedFile;
  const alias = previewButton['aria-label'];
  for (const uploadedName of [originalName, alias]) {
    const harness = makeHarness({
      loopTarget: 'new', anchor: { key: 'user-new' }, requestKeyAfterAnchor: 'user-new',
      upload: {
        names: [originalName], previousCards: [olderName],
        uploadedCards: [olderName, uploadedName], cardsAtSend: [olderName, alias],
      },
    });
    await harness.submit();
    assert.equal(harness.errors.length, 0);
    assert.equal(harness.sent(), 1);
  }
});

test('a Loop still blocks Send if the current file cards no longer prove all uploads are ready', async () => {
  const { originalName, olderName, previewButton } = renamedFile;
  const alias = previewButton['aria-label'];
  for (const scenario of [
    { cardsAtSend: [olderName] },
    { cardsAtSend: [], otherText: originalName },
    { cardsAtSend: [olderName, alias, 'archive(4).zip'] },
    { cardsAtSend: [olderName, alias], busyAtSend: true },
    { names: [originalName, alias], uploadedCards: [olderName, originalName, alias], cardsAtSend: [olderName, alias] },
  ]) {
    const harness = makeHarness({
      loopTarget: 'new',
      upload: { names: [originalName], previousCards: [olderName], uploadedCards: [olderName, originalName], ...scenario },
    });
    await harness.submit();
    assert.equal(harness.errors[0]?.code, 'ATTACHMENTS_MISSING_BEFORE_SUBMIT');
    assert.equal(harness.sent(), 0);
  }
});
