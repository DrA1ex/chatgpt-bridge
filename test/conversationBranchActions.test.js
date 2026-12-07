import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createAssistantFixtureParser, parseCapturedHtml } from './helpers/offlineChatDom.js';

const html = await readFile(new URL('./fixtures/chat-dom/response-regenerate-menu.html', import.meta.url), 'utf8');
const script = new vm.Script(await readFile(new URL('../tools/chrome-bridge-extension/content/conversationBranchActions.js', import.meta.url), 'utf8'));
const turnDom = new vm.Script(await readFile(new URL('../tools/chrome-bridge-extension/content/turnDom.js', import.meta.url), 'utf8'));
const request = { commandId: 'regenerate', sessionId: 'test-chat', userMessageId: 'test-user', assistantMessageId: 'original-answer' };

function harness(onRetry) {
  const root = parseCapturedHtml(html);
  const turns = root.querySelectorAll('[data-message-author-role]');
  const [user, answer] = turns;
  const opener = root.querySelector('.turn-action-controls button');
  const messages = [];
  const controller = new AbortController();
  const clicks = { opener: 0, retry: 0, unrelated: 0 };
  opener.scrollIntoView = () => {};
  opener.click = () => {
    clicks.opener++;
    opener.setAttribute('aria-expanded', 'true');
  };
  root.querySelector('#answer-actions [role="menuitem"]').click = () => {
    clicks.retry++;
    onRetry(answer, controller);
  };
  root.querySelector('#other-actions [role="menuitem"]').click = () => clicks.unrelated++;
  const context = vm.createContext({
    document: { getElementById: id => root.querySelector(`#${id}`) },
    ChatGptDomUtilities: { isPrimaryChatSurfaceElement: () => true },
  });
  turnDom.runInContext(context);
  script.runInContext(context);
  const { handleResponseRegenerate } = context.ChatGptConversationBranchActions.createConversationBranchActions({
    getCurrentSession: () => ({ id: 'test-chat' }), getTurnNodes: () => turns,
    getFinalAssistantNode: turn => turn, turnKey: turn => turn.getAttribute('data-message-id'),
    turnRole: turn => turn.getAttribute('data-message-author-role'),
    isGenerating: () => false, getActiveRequest: () => null, isUsableButton: () => true,
    isVisible: () => true, schedulePageStatus: () => {}, send: message => messages.push({ ...message }),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
  });
  return { clicks, messages, user, answer, run: overrides => handleResponseRegenerate({ ...request, signal: controller.signal, ...overrides }) };
}

test('regeneration activates the associated menu item once and confirms even an identical replacement', async () => {
  const h = harness(answer => answer.setAttribute('data-message-id', 'replacement-answer'));
  await h.run();
  assert.deepEqual(h.clicks, { opener: 1, retry: 1, unrelated: 0 });
  assert.match(h.answer.textContent, /Wobble Puff/);
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0].type, 'response.regenerated');
  assert.equal(h.messages[0].replacementMessageId, 'replacement-answer');
});

test('regeneration refuses a stale answer before opening the action menu', async () => {
  const h = harness(() => assert.fail('Unexpected retry'));
  h.answer.setAttribute('data-message-id', 'another-answer');
  await h.run();
  assert.deepEqual(h.clicks, { opener: 0, retry: 0, unrelated: 0 });
  assert.equal(h.messages[0].code, 'CHATGPT_REGENERATE_UNAVAILABLE');
});

test('regeneration reports uncertainty after an unconfirmed click without repeating the action', async () => {
  const h = harness((_answer, controller) => controller.abort());
  await h.run();
  assert.deepEqual(h.clicks, { opener: 1, retry: 1, unrelated: 0 });
  assert.equal(h.messages[0].code, 'CHATGPT_REGENERATE_UNCERTAIN');
  assert.equal(h.messages[0].uncertain, true);
});

test('a regenerating search unit exposes the Markdown reply and its native ID before the final body mounts', async () => {
  const html = await readFile(new URL('./fixtures/chat-dom/response-regenerate-stream.html', import.meta.url), 'utf8');
  const parser = await createAssistantFixtureParser();
  parser.mount(html);
  const reply = parser.snapshots.readVisibleHistory().find(message => message.role === 'assistant');
  assert.equal(reply.id, 'assistant:new-reply');
  assert.match(reply.text, /# Silver Dunes Field Guide/);
  assert.match(reply.text, /These are the first words of the guide/);
  assert.doesNotMatch(reply.text, /Preparing the guide/);
  const observation = parser.snapshots.readLatestAssistantSnapshot();
  assert.equal(observation.messageId, 'new-reply');
  assert.equal(observation.streamingVisible, true);

  parser.mount(html.replaceAll('new-reply', 'fallback-turn-0'));
  assert.equal(parser.snapshots.readVisibleHistory().some(message => message.role === 'assistant'), false);
});

const editHtml = await readFile(new URL('./fixtures/chat-dom/user-message-edit.html', import.meta.url), 'utf8');

function editHarness({ confirm = true, enableSubmit = true, paragraphs = false } = {}) {
  const root = parseCapturedHtml(editHtml);
  const [first, second] = root.querySelectorAll('[data-message-author-role="user"]');
  const [open, other] = root.querySelectorAll('.turn-action-controls button');
  const form = root.querySelector('[data-turn-key="first-turn"] form');
  const editor = form.querySelector('[contenteditable]');
  const submit = form.querySelector('[type="submit"]');
  const cancel = form.querySelector('[type="button"]');
  const mainSubmit = root.querySelector('main > form [type="submit"]');
  const controller = new AbortController();
  const messages = [];
  const clicks = { open: 0, submit: 0, cancel: 0 };
  let visibleEditor = false;
  let userTurns = [first, second];
  let rangeTarget;
  const replacementUserMessageId = 'c783d6d4-0930-424c-8dd1-1b174327d71e';
  const isVisible = node => Boolean(node) && (node === editor ? visibleEditor : node !== open);
  open.focus = editor.focus = open.scrollIntoView = () => {};
  open.getClientRects = () => [{}];
  open.click = () => { clicks.open++; visibleEditor = true; };
  cancel.click = () => { clicks.cancel++; visibleEditor = false; };
  other.click = mainSubmit.click = () => assert.fail('Unexpected click outside the message');
  submit.click = () => {
    clicks.submit++;
    visibleEditor = false;
    if (!confirm) return controller.abort();
    first.setAttribute('data-message-id', replacementUserMessageId);
    userTurns = [first];
  };
  const document = {
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    createRange: () => ({ selectNodeContents: node => { rangeTarget = node; } }),
    execCommand(name, _showUI, value) {
      assert.equal(name, 'insertText');
      assert.equal(rangeTarget, editor);
      editor.textContent = paragraphs ? '' : value;
      if (paragraphs) {
        for (const line of value.split('\n')) {
          const row = parseCapturedHtml('<div><p><br class="ProseMirror-trailingBreak"></p></div>').querySelector('p');
          if (line) row.textContent = line;
          editor.append(row);
        }
      }
      if (!enableSubmit) controller.abort();
    },
  };
  const context = vm.createContext({ document, getComputedStyle: () => ({ getPropertyValue: () => '0' }) });
  turnDom.runInContext(context);
  script.runInContext(context);
  const { handleUserMessageEdit } = context.ChatGptConversationBranchActions.createConversationBranchActions({
    getCurrentSession: () => ({ id: 'test-chat' }), getTurnNodes: () => userTurns,
    turnRole: () => 'user', turnKey: turn => turn.getAttribute('data-message-id'),
    isGenerating: () => false, getActiveRequest: () => null, isVisible,
    isUsableButton: button => isVisible(button) && (button !== submit || enableSubmit),
    readUserTurnPromptText: () => paragraphs ? editor.children.map(node => node.textContent).join('\n') : editor.innerText,
    schedulePageStatus: () => {}, send: result => messages.push({ ...result }),
  });
  return { clicks, editor, messages, replacementUserMessageId, run: overrides => handleUserMessageEdit({
    commandId: 'message-edit', sessionId: 'test-chat', userMessageId: 'first-user', message: 'A new line\n  with indentation.',
    signal: controller.signal, ...overrides,
  }) };
}

test('editing an earlier message uses its native hover control and confirms a different user identity', async () => {
  const h = editHarness();
  await h.run();
  assert.deepEqual(h.clicks, { open: 1, submit: 1, cancel: 0 });
  assert.deepEqual(h.messages, [{ type: 'user_message.edited', commandId: 'message-edit', sessionId: 'test-chat',
    userMessageId: 'first-user', replacementUserMessageId: h.replacementUserMessageId }]);
  assert.equal(h.editor.innerText, 'A new line\n  with indentation.');
});

test('a stale or unchanged edit never submits a native message', async () => {
  const stale = editHarness();
  await stale.run({ sessionId: 'different-chat' });
  assert.deepEqual(stale.clicks, { open: 0, submit: 0, cancel: 0 });
  assert.equal(stale.messages[0].code, 'CHATGPT_EDIT_UNAVAILABLE');

  const unchanged = editHarness();
  await unchanged.run({ message: 'Reply AMBER.' });
  assert.deepEqual(unchanged.clicks, { open: 1, submit: 0, cancel: 1 });
  assert.equal(unchanged.messages[0].code, 'CHATGPT_EDIT_UNAVAILABLE');
});

test('the native editor preserves a blank paragraph and verifies the draft before sending it', async () => {
  const h = editHarness({ paragraphs: true });
  await h.run({ message: 'First paragraph.\n\nSecond paragraph.' });
  assert.equal(h.clicks.submit, 1, h.messages[0]?.message);
  assert.equal(h.messages[0].replacementUserMessageId, h.replacementUserMessageId);
});

test('an edit with no accepted draft is cancelled, while an unconfirmed submit is never repeated', async () => {
  const draft = editHarness({ enableSubmit: false });
  await draft.run();
  assert.deepEqual(draft.clicks, { open: 1, submit: 0, cancel: 1 });
  assert.equal(draft.messages[0].uncertain, false);

  const submit = editHarness({ confirm: false });
  await submit.run();
  assert.deepEqual(submit.clicks, { open: 1, submit: 1, cancel: 0 });
  assert.equal(submit.messages[0].code, 'CHATGPT_EDIT_UNCERTAIN');
  assert.equal(submit.messages[0].uncertain, true);
});

const versionsHtml = await readFile(new URL('./fixtures/chat-dom/conversation-versions.html', import.meta.url), 'utf8');

function versionsHarness({ alreadyOpen = false } = {}) {
  const root = parseCapturedHtml(versionsHtml);
  const currentDialog = root.querySelector('#versions');
  const [opener, other] = root.querySelectorAll('main button');
  const previous = currentDialog.querySelector('[aria-label="Предыдущая версия"]');
  const next = currentDialog.querySelector('[aria-label="Следующая версия"]');
  const original = currentDialog.querySelector('.overflow-y-auto');
  const closes = currentDialog.querySelector('button > .sr-only').parentElement;
  const pager = next.parentElement;
  const messages = [];
  const clicks = { open: 0, next: 0, close: 0 };
  let visible = alreadyOpen;
  opener.scrollIntoView = opener.focus = () => {};
  opener.click = () => { clicks.open++; visible = true; };
  other.click = () => assert.fail('Opened versions for another message');
  next.click = () => {
    clicks.next++;
    previous.removeAttribute('disabled');
    next.setAttribute('disabled', '');
    pager.childNodes.find(node => node.nodeType === 3 && node.textContent.includes('Версия 1')).textContent = 'Текущая версия';
    original.querySelector('.whitespace-pre-wrap').textContent = 'New question';
    original.querySelector('[data-markdown-text-style]').textContent = 'New answer';
  };
  closes.click = () => { clicks.close++; visible = false; };
  for (const button of currentDialog.querySelectorAll('form button:not([aria-label])')) {
    button.click = () => assert.fail('Preview triggered a branch action');
  }
  const context = vm.createContext({ document: root });
  turnDom.runInContext(context);
  script.runInContext(context);
  const { handleConversationVersion } = context.ChatGptConversationBranchActions.createConversationBranchActions({
    getCurrentSession: () => ({ id: 'preview-chat' }),
    getTurnNodes: () => root.querySelectorAll('[data-message-id]'),
    turnRole: () => 'user', turnKey: turn => turn.getAttribute('data-message-id'),
    isGenerating: () => false, getActiveRequest: () => null,
    isVisible: node => node === currentDialog ? visible : true,
    isUsableButton: button => !button.hasAttribute('disabled'),
    extractFinalAnswer: node => ({ answer: node.textContent }),
    send: result => messages.push(JSON.parse(JSON.stringify(result))),
    delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
  });
  return { clicks, messages, visible: () => visible, run: overrides => handleConversationVersion({
    commandId: 'versions', sessionId: 'preview-chat', userMessageId: 'current-user', index: 1, ...overrides,
  }) };
}

test('native version preview retains the old prompt, answer and subsequent turns', async () => {
  const h = versionsHarness();
  await h.run();
  assert.deepEqual(h.clicks, { open: 1, next: 0, close: 1 });
  assert.equal(h.messages[0].resultType, 'conversation.version');
  assert.deepEqual(h.messages[0].version, { index: 1, current: false, hasNext: true, messages: [
    { role: 'user', text: 'Old question' }, { role: 'assistant', text: 'Old answer' },
    { role: 'user', text: 'Follow-up question' }, { role: 'assistant', text: 'Follow-up answer' },
  ] });
});

test('native version preview advances once, dismisses its dialog, and leaves other dialogs alone', async () => {
  const h = versionsHarness();
  await h.run({ index: 2 });
  assert.deepEqual(h.clicks, { open: 1, next: 1, close: 1 });
  assert.equal(h.messages[0].version.current, true);
  assert.equal(h.messages[0].version.hasNext, false);
  assert.equal(h.messages[0].version.messages[1].text, 'New answer');
  assert.equal(h.visible(), false);

  const manual = versionsHarness({ alreadyOpen: true });
  await manual.run();
  assert.deepEqual(manual.clicks, { open: 0, next: 0, close: 0 });
  assert.equal(manual.messages[0].code, 'CHATGPT_VERSION_UNAVAILABLE');
  assert.equal(manual.visible(), true);
});
