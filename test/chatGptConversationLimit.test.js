import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';
import { tabObservationToCanonicalEvent } from '../src/bridge/adapters/tabObservationAdapter.js';
import { RequestEffectType, RequestEventType, RequestTerminalCode, SubmissionState, createRequestEvent } from '../src/bridge/state/requestEvents.js';
import { reduceRequestState } from '../src/bridge/state/requestMachine.js';

const fixture = new URL('./fixtures/chat-dom/captured/conversation-length-limit/01-russian-alert.html', import.meta.url);
const errorCode = 'CHATGPT_CONVERSATION_LIMIT';
const userKey = 'fixture-user-1';

test('a live conversation-length alert belongs to the newest submitted user turn', async () => {
  const html = await readFile(fixture, 'utf8');
  const parser = await createAssistantFixtureParser();
  const snapshot = parser.parseRequestWithoutAssistant(html, { submittedUserTurnKey: userKey });
  assert.equal(snapshot.errorCode, errorCode);
  assert.equal(snapshot.errorRetryable, false);
  assert.equal(snapshot.errorUserTurnKey, userKey);
  assert.match(snapshot.errorText, /^Вы достигли максимальной длины этого обсуждения,/);
  assert.doesNotMatch(snapshot.errorText, /Начать новый чат/);
  assert.equal(snapshot.answer, '');

  const laterUserTurn = `<div data-message-author-role="user" data-message-id="later-user"><div class="bg-user-message">Later request</div></div>`;
  const oldAlert = html.replace('</main>', `${laterUserTurn}</main>`);
  assert.notEqual(parser.parseRequestWithoutAssistant(oldAlert, { submittedUserTurnKey: userKey }).errorCode, errorCode);
  assert.notEqual(parser.parseRequestWithoutAssistant(oldAlert, { submittedUserTurnKey: 'later-user' }).errorCode, errorCode);
  assert.notEqual(parser.parseRequestWithoutAssistant(html.replace('Начать новый чат', 'Повторить'), { submittedUserTurnKey: userKey }).errorCode, errorCode);

  const english = html.replace(/Вы достигли[^<]+/, "You've reached the maximum length for this conversation, but you can keep talking by starting a new chat.")
    .replace('Начать новый чат', 'Start a new chat');
  assert.equal(parser.parseRequestWithoutAssistant(english, { submittedUserTurnKey: userKey }).errorCode, errorCode);
});

test('Bridge forwards the exact submitted turn limit as a typed terminal error without a response retry', () => {
  const requestId = 'limit-turn';
  const event = (type, data, at) => createRequestEvent(type, requestId, data, { occurredAt: at, receivedAt: at });
  const created = reduceRequestState(null, event(RequestEventType.CREATED, {}, 1)).state;
  const bound = reduceRequestState(created, event(RequestEventType.SOURCE_BOUND, { clientId: 'limit-tab', sessionId: 'limit-chat' }, 2)).state;
  const submitted = reduceRequestState(bound, event(RequestEventType.PROMPT_SUBMITTED, { clientId: 'limit-tab', userTurnKey: userKey }, 3)).state;
  assert.equal(submitted.submission, SubmissionState.SUBMITTED);

  function observe(state, failureKey) {
    return reduceRequestState(state, tabObservationToCanonicalEvent(requestId, 'limit-tab', { observation: {
      conversationId: 'limit-chat', observerId: 'observer-1', revision: 1,
      activeRequest: { requestId, submittedUserTurnKey: userKey },
      generation: { state: 'idle' }, output: { state: 'none' }, blocker: { state: 'explicit_error' },
      error: { explicit: true, code: errorCode, kind: 'conversation_limit', message: 'Conversation limit reached', userTurnKey: failureKey },
    } }, state, 4));
  }

  assert.equal(observe(bound, userKey).state.terminal, null);
  assert.equal(observe(submitted, 'old-turn').state.terminal, null);
  const outcome = observe(submitted, userKey);
  assert.equal(outcome.state.terminal.code, RequestTerminalCode.CHATGPT_CONVERSATION_LIMIT);
  assert.equal(outcome.state.terminal.evidence.code, errorCode);
  assert.deepEqual(outcome.effects.map(effect => effect.type), [RequestEffectType.REQUEST_RELEASE]);
});
