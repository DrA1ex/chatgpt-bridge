import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';
import { tabObservationToCanonicalEvent } from '../src/bridge/adapters/tabObservationAdapter.js';
import { RequestEffectType, RequestEventType, RequestTerminalCode, createRequestEvent } from '../src/bridge/state/requestEvents.js';
import { reduceRequestState } from '../src/bridge/state/requestMachine.js';

const fixture = await fs.readFile(new URL('./fixtures/chat-dom/captured/message-stream-error/01-alert.html', import.meta.url), 'utf8');
const alert = fixture.match(/<aside[\s\S]+?<\/aside>/)[0];
const message = 'Ошибка в потоке сообщений';
const request = { submittedUserTurnKey: 'fixture-user' };
const code = 'CHATGPT_TRANSCRIPT_ERROR';
const assistant = (content = '') => `<section data-turn="assistant" data-turn-id="fixture-assistant">
  <div data-message-author-role="assistant" data-message-id="fixture-assistant"><div class="markdown">Partial answer</div></div>${content}</section>`;

test('a transcript alert binds to the submitted turn without inspecting its language', async () => {
  const parser = await createAssistantFixtureParser();
  for (const text of [message, 'Error in message stream', 'メッセージのストリームが中断されました']) {
    const snapshot = parser.parseRequestWithoutAssistant(fixture.replace(message, text), request);
    assert.equal(snapshot.hasError, true);
    assert.equal(snapshot.errorCode, code);
    assert.equal(snapshot.errorText, text);
    assert.equal(snapshot.errorUserTurnKey, request.submittedUserTurnKey);
    assert.equal(snapshot.errorRetryable, false);
    assert.equal(snapshot.answer, '');
    assert.equal(snapshot.turnKey || '', '');
  }
});

test('the same alert terminates a partial response and does not become answer text', async () => {
  const parser = await createAssistantFixtureParser();
  for (const html of [fixture.replace(alert, assistant() + alert), fixture.replace(alert, assistant(alert))]) {
    const active = parser.parseRequestWithoutAssistant(html, request);
    const passive = parser.snapshots.readLatestAssistantSnapshot();
    for (const snapshot of [active, passive]) {
      assert.equal(snapshot.answer, 'Partial answer');
      assert.equal(snapshot.errorCode, code);
      assert.equal(snapshot.errorText, message);
      assert.equal(snapshot.errorUserTurnKey, request.submittedUserTurnKey);
    }
  }
});

test('looks outside answer content and ignores stale, hidden and non-transcript alerts', async () => {
  const parser = await createAssistantFixtureParser();
  const variants = [
    fixture.replace(alert, '').replace('<section', `${alert}<section`),
    fixture.replace(alert, '').replace('</main>', `${alert}</main>`),
    fixture.replace(alert, `<form>${alert}</form>`),
    fixture.replace(alert, `<div role="dialog">${alert}</div>`),
    fixture.replace(alert, `<div hidden>${alert}</div>`),
    fixture.replace(alert, alert.replace('border-text-danger/20 text-danger', 'border-text-info/20 text-info')),
    fixture.replace(alert, alert.replace('bg-background-danger-surface/20', 'bg-surface')),
    fixture.replace(alert, alert.replace('</aside>', '<button type="button">Another action</button></aside>')),
    fixture.replace(alert, assistant().replace('Partial answer', alert)),
    fixture.replace(alert, `${assistant()}<section data-turn="user" data-turn-id="later-user"></section>${alert}`),
  ];
  for (const variant of variants) assert.notEqual(parser.parseRequestWithoutAssistant(variant, request).errorCode, code);
  assert.notEqual(parser.parseRequestWithoutAssistant(fixture, { submittedUserTurnKey: 'different-turn' }).errorCode, code);
});

test('only the exact submitted alert becomes a typed failure and releases the lease', async () => {
  const parser = await createAssistantFixtureParser();
  const snapshot = parser.parseRequestWithoutAssistant(fixture, request);
  const coreSource = await fs.readFile(new URL('../tools/chrome-bridge-extension/observation/tabObservationCore.js', import.meta.url), 'utf8');
  const context = vm.createContext();
  vm.runInContext(coreSource, context);
  const requestId = 'interrupted-request';
  const userTurnKey = request.submittedUserTurnKey;
  const observation = context.ChatGptTabObservationCore.normalizeTabObservation({
    session: { id: 'test-chat' }, snapshot, activeRequest: { requestId, submittedUserTurnKey: userTurnKey },
    turnContext: { userTurnKey }, presence: { documentReadyState: 'complete', chatMainReady: true, composerReady: true },
  });
  const event = (type, data, at) => createRequestEvent(type, requestId, data, { occurredAt: at, receivedAt: at });
  const created = reduceRequestState(null, event(RequestEventType.CREATED, {}, 1)).state;
  const bound = reduceRequestState(created, event(RequestEventType.SOURCE_BOUND, { clientId: 'test-tab', sessionId: 'test-chat' }, 2)).state;
  const submitted = reduceRequestState(bound, event(RequestEventType.PROMPT_SUBMITTED, { clientId: 'test-tab', userTurnKey }, 3)).state;
  const observe = (state, input) => reduceRequestState(state, tabObservationToCanonicalEvent(requestId, 'test-tab', { observation: input }, state, 4));

  assert.equal(observe(bound, observation).state.terminal, null);
  assert.equal(observe(submitted, { ...observation, error: { ...observation.error, userTurnKey: 'older-turn' } }).state.terminal, null);
  const result = observe(submitted, observation);
  assert.equal(result.state.terminal.code, RequestTerminalCode.EXPLICIT_UI_ERROR);
  assert.equal(result.state.terminal.evidence.code, code);
  assert.equal(result.state.terminal.message, message);
  assert.deepEqual(result.effects.map(effect => effect.type), [RequestEffectType.REQUEST_RELEASE]);
  assert.deepEqual(result.deadlines, []);
});
