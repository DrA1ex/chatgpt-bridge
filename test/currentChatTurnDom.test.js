import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import { tabObservationToCanonicalEvent } from '../src/bridge/adapters/tabObservationAdapter.js';
import { createRequestEvent, RequestEffectType, RequestEventType, RequestTerminalCode } from '../src/bridge/state/requestEvents.js';
import { reduceRequestState } from '../src/bridge/state/requestMachine.js';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';

test('keyed ChatGPT turns correlate the exact user prompt and assistant branch', async () => {
  const parser = await createAssistantFixtureParser();
  const result = parser.parseRequestWithoutAssistant(`
    <main>
      <div data-turn-key="turn-current">
        <div class="user-branch">
          <div class="group/user-message" data-chatgpt-search-unit-key="user-unit" data-chatgpt-search-message-ids="user-message-id">
            <div data-content-search-unit-key="user-unit"><p>A real submitted prompt</p></div>
          </div>
        </div>
        <div class="assistant-branch">
          <span hidden data-chatgpt-agent-turn-start></span>
          <div data-content-search-unit-key="assistant-unit" data-chatgpt-search-unit-key="assistant-unit" data-chatgpt-search-message-ids="assistant-search-record">
            <div class="MarkdownRoot-test"><p>Correct current answer</p></div>
          </div>
        </div>
      </div>
    </main>
  `, { submittedUserTurnKey: 'user-message-id' });

  assert.equal(result.userTurnKey, 'user-message-id');
  assert.equal(result.turnKey, 'turn-current::assistant');
  assert.equal(result.answer, 'Correct current answer');
  assert.deepEqual(
    Array.from(parser.snapshots.getTurnNodes(), parser.snapshots.turnRole),
    ['user', 'assistant'],
  );
});

test('legacy assistant role nodes inside a keyed turn do not duplicate its assistant branch', async () => {
  const parser = await createAssistantFixtureParser();
  parser.mount(`
    <main>
      <div data-turn-key="turn-mixed">
        <div class="user-branch">
          <div class="group/user-message" data-chatgpt-search-unit-key="user-unit" data-chatgpt-search-message-ids="user-message-id">
            <p>Prompt</p>
          </div>
        </div>
        <div class="assistant-branch">
          <span hidden data-chatgpt-agent-turn-start></span>
          <div data-message-author-role="assistant" data-message-id="assistant-message-id">
            <div class="MarkdownRoot-test"><p>One answer</p></div>
          </div>
        </div>
      </div>
    </main>
  `);

  const assistants = parser.snapshots.getTurnNodes().filter((turn) => parser.snapshots.turnRole(turn) === 'assistant');
  assert.equal(assistants.length, 1);
  assert.equal(parser.snapshots.readLatestAssistantSnapshot().answer, 'One answer');
});

test('keyed assistant boundary cannot select an answer from a later turn', async () => {
  const parser = await createAssistantFixtureParser();
  const result = parser.parseRequestWithoutAssistant(`
    <main>
      <div data-turn-key="first">
        <div class="group/user-message" data-chatgpt-search-unit-key="a:user" data-chatgpt-search-message-ids="user-a">Repeat</div>
      </div>
      <div data-turn-key="second">
        <div class="group/user-message" data-chatgpt-search-unit-key="b:user" data-chatgpt-search-message-ids="user-b">Repeat</div>
        <div><span hidden data-chatgpt-agent-turn-start></span><div class="MarkdownRoot-test">Wrong answer</div></div>
      </div>
    </main>
  `, { submittedUserTurnKey: 'user-a' });
  assert.equal(result.answer, '');
});


test('grouped completion controls belong to the answer, not the user or embedded code', async () => {
  const parser = await createAssistantFixtureParser();
  const mount = (footer = '') => parser.mount(`
    <main>
      <div data-turn-key="shared-footer">
        <div class="group/user-message" data-chatgpt-search-unit-key="a:user" data-chatgpt-search-message-ids="user-a">
          <div data-user-message-bubble>Prompt</div>
          <div class="turn-action-controls"><button data-testid="copy-turn-action-button">User copy</button></div>
        </div>
        <div class="assistant-branch">
          <span hidden data-chatgpt-agent-turn-start></span>
          <div data-response-body="answer-a">
            <div class="MarkdownRoot-test"><p>Answer</p><pre><code>x</code><button data-testid="copy-turn-action-button">Code copy</button></pre></div>
          </div>
        </div>
        ${footer}
      </div>
    </main>`);
  const signal = () => {
    const turn = parser.snapshots.getTurnNodes().find(node => parser.snapshots.turnRole(node) === 'assistant');
    assert.ok(turn);
    return parser.snapshots.responseActionBarVisible(turn);
  };
  mount();
  assert.equal(signal(), false);
  mount('<div class="turn-action-controls" hidden><button>Hidden footer</button></div>');
  assert.equal(signal(), false);
  mount('<div class="turn-action-controls"><button>Assistant copy</button></div>');
  assert.equal(signal(), true);
});

test('grouped progress Markdown is not a final answer before the first status', async () => {
  const parser = await createAssistantFixtureParser();
  const mount = (answer = '') => parser.mount(`
    <main>
      <div data-turn-key="shared-progress">
        <div class="group/user-message" data-chatgpt-search-unit-key="a:user" data-chatgpt-search-message-ids="user-a">Prompt</div>
        <div class="assistant-branch">
          <span hidden data-chatgpt-agent-turn-start></span>
          <div class="MarkdownRoot-test"><p>I will investigate</p></div>
          <div data-streaming-response-status><div class="MarkdownRoot-test"><p>Working on it</p></div></div>
          ${answer}
        </div>
      </div>
    </main>`);
  mount();
  assert.equal(parser.snapshots.readLatestAssistantSnapshot().hasFinalMessage, false);
  assert.equal(parser.snapshots.readLatestAssistantSnapshot().answer, '');
  mount('<div data-markdown-text-style="assistant-message"><p>Actual answer</p></div><div data-streaming-response-status>More work</div>');
  const response = parser.snapshots.readLatestAssistantSnapshot();
  assert.equal(response.hasFinalMessage, true);
  assert.equal(response.answer, 'Actual answer');
});


test('grouped role headings and user bubbles work without search unit ids', async () => {
  const parser = await createAssistantFixtureParser();
  const result = parser.parseRequestWithoutAssistant(`
    <main>
      <div data-turn-key="bubble-only">
        <div class="user-branch"><div data-user-message-bubble>Prompt text</div></div>
        <div class="assistant-branch">
          <h4 class="sr-only" data-conversation-role="assistant">ChatGPT said</h4>
          <div data-markdown-text-style="assistant-message"><p>Correct answer</p></div>
        </div>
      </div>
    </main>`, { submittedUserTurnKey: 'bubble-only::user' });
  assert.equal(result.userTurnKey, 'bubble-only::user');
  assert.equal(result.turnKey, 'bubble-only::assistant');
  assert.equal(result.answer, 'Correct answer');
  const user = parser.snapshots.getTurnNodes().find(node => parser.snapshots.turnRole(node) === 'user');
  assert.equal(parser.snapshots.readUserTurnPromptText(user), 'Prompt text');
});

test('rich user bubbles preserve code fences for submission boundary matching', async () => {
  const parser = await createAssistantFixtureParser();
  const result = parser.parseUserTurn(`
    <main>
      <div data-turn-key="rich">
        <div data-user-message-bubble>
          <div data-markdown-text-tone="user-message" class="rich-text-user-turn">
            <p>Run this:</p>
            <pre data-markdown-copy="code-block"><code data-markdown-copy-content="true" data-language="js">const x = 1;</code></pre>
            <p>Then continue.</p>
          </div>
        </div>
      </div>
    </main>`);
  assert.equal(result.prompt, 'Run this:\n```js\nconst x = 1;\n```\nThen continue.');
});


test('virtualized submitted user does not hide a previously anchored assistant answer', async () => {
  const parser = await createAssistantFixtureParser();
  const html = `<main>
    <div data-turn="assistant" data-turn-id="other-answer"><div data-message-author-role="assistant" data-message-id="other"><p>Old answer</p></div></div>
    <div data-turn="assistant" data-turn-id="current-answer"><div data-message-author-role="assistant" data-message-id="current"><p>Final answer</p></div></div>
  </main>`;
  const result = parser.parseRequestWithoutAssistant(html, { submittedUserTurnKey: 'submitted-user', assistantTurnKey: 'current-answer' });
  assert.equal(result.answer, 'Final answer');
  assert.equal(result.userTurnKey, 'submitted-user');
  assert.equal(result.reason, 'anchored_assistant_after_virtualization');
  assert.equal(parser.parseRequestWithoutAssistant(html, { submittedUserTurnKey: 'submitted-user', assistantTurnKey: 'absent' }).answer, '');
});


test('grouped TALVT turns keep a stable identity and only expose the actual answer unit', async () => {
  const parser = await createAssistantFixtureParser();
  const render = (state, finalUnit, hidden = '') => `<main>
    <div data-turn-key="submitted-user" data-virtualized-turn>
      <div data-chatgpt-search-unit-key="pair:0:user" data-chatgpt-search-message-ids="submitted-user">
        <div data-user-message-bubble>Continue</div>
      </div>
      <div data-talvt-turn-state="${state}">
        <div data-spacing="activity">
          <div ${hidden}><div data-chatgpt-search-message-ids="commentary-1 commentary-1">
            <div data-response-body="commentary-1"><div class="MarkdownRoot-test"><p>Investigating</p></div></div>
          </div></div>
          <div ${hidden}><div data-chatgpt-search-message-ids="commentary-2 commentary-2">
            <div data-response-body="commentary-2"><div class="MarkdownRoot-test"><p>More progress</p></div></div>
          </div></div>
          <div><span hidden data-chatgpt-agent-turn-start></span><div>
            ${finalUnit}
          </div></div>
        </div>
      </div>
    </div>
  </main>`;
  const request = { submittedUserTurnKey: 'submitted-user' };
  const working = parser.parseRequestWithoutAssistant(render('in_progress',
    '<div data-chatgpt-search-unit-key="pair:2:assistant" data-chatgpt-search-message-ids="fallback-turn-0">Working</div>'), request);
  assert.equal(working.turnKey, 'submitted-user::assistant');
  assert.equal(working.answer, '');
  assert.equal(working.hasFinalMessage, false);
  assert.equal(working.streamingVisible, true);
  const finalUnit = '<div data-chatgpt-search-unit-key="pair:2:assistant" data-chatgpt-search-message-ids="final-id final-id"><div data-response-body="final-id"><div class="MarkdownRoot-test"><p>Final response</p></div></div></div>';
  const streaming = parser.parseRequestWithoutAssistant(render('in_progress', finalUnit, 'hidden'), request);
  assert.equal(streaming.turnKey, working.turnKey);
  assert.equal(streaming.answer, 'Final response');
  assert.equal(streaming.streamingVisible, true);
  const complete = parser.parseRequestWithoutAssistant(render('complete', finalUnit, 'hidden'), request);
  assert.equal(complete.turnKey, working.turnKey);
  assert.equal(complete.messageId, 'final-id');
  assert.equal(complete.answer, 'Final response');
  assert.equal(complete.streamingVisible, false);
  assert.equal(complete.hasFinalMessage, true);
});


test('TALVT sibling activity and hidden final placeholder represent one assistant with separate public progress', async () => {
  const parser = await createAssistantFixtureParser();
  const render = (complete = false) => `<main>
    <div data-turn-key="submitted-user"><div data-talvt-turn-state="${complete ? 'complete' : 'in_progress'}">
      <div data-spacing="activity">
        <div><h4 class="sr-only" data-conversation-role="user">Вы сказали:</h4>
          <div data-chatgpt-search-unit-key="pair:0:user" data-chatgpt-search-message-ids="submitted-user"><div data-user-message-bubble>Continue</div></div></div>
        <div><span hidden data-chatgpt-agent-turn-start></span>
          <div><div><div class="group/activity-header">Думаю</div>
            <div ${complete ? 'hidden' : ''}><div data-spacing="activity">
              <div><div class="group/activity-header"><div data-markdown-text-tone="tertiary">Checked files</div></div></div>
              <div><div data-chatgpt-search-message-ids="commentary-1 commentary-1">
                <h4 class="sr-only" data-conversation-role="assistant"><span>ChatGPT сказал:</span><span aria-hidden="true">ChatGPT</span></h4>
                <div data-response-body="commentary-1"><div class="MarkdownRoot-test"><p>Inspecting <code>foo</code></p></div></div>
              </div></div>
              <div><div data-chatgpt-search-message-ids="commentary-2 commentary-2">
                <h4 class="sr-only" data-conversation-role="assistant">ChatGPT said:</h4>
                <div data-response-body="commentary-2"><div class="MarkdownRoot-test"><p>Found a regression</p></div></div>
              </div></div>
            </div></div>
          </div></div>
        </div>
        <div><div ${complete ? '' : 'hidden inert'} data-chatgpt-search-unit-key="pair:2:assistant" data-chatgpt-search-message-ids="${complete ? 'final-id final-id' : 'fallback-turn-0'}">
          <h4 class="sr-only" data-conversation-role="assistant"><span>ChatGPT сказал:</span><span aria-hidden="true">ChatGPT</span></h4>
          ${complete ? '<div data-response-body="final-id"><div class="MarkdownRoot-test"><p>Final answer</p></div></div>' : ''}
        </div></div>
      </div>
    </div></div>
  </main>`;
  const request = { submittedUserTurnKey: 'submitted-user' };
  const working = parser.parseRequestWithoutAssistant(render(), request);
  assert.deepEqual(Array.from(parser.snapshots.getTurnNodes(), parser.snapshots.turnRole), ['user', 'assistant']);
  assert.equal(working.turnKey, 'submitted-user::assistant');
  assert.equal(working.answer, '');
  assert.equal(working.streamingVisible, true);
  assert.deepEqual(Array.from(working.progressItems, item => item.text), ['Checked files', 'Inspecting foo', 'Found a regression']);
  assert.equal(working.progressItems[1].kind, 'action_status');
  assert.equal(working.progressItems[2].kind, 'action_status');
  const complete = parser.parseRequestWithoutAssistant(render(true), request);
  assert.equal(complete.turnKey, working.turnKey);
  assert.equal(complete.answer, 'Final answer');
  assert.equal(complete.messageId, 'final-id');
  assert.ok(complete.progressItems.some(item => item.text === 'Found a regression'));
  assert.ok(!complete.progressItems.some(item => /ChatGPT сказал|ChatGPT said/.test(item.text)));
});

test('live grouped disclosure labels reach the request before the final answer and remain in its progress history', async () => {
  const parser = await createAssistantFixtureParser();
  const live = await readFile(new URL('./fixtures/chat-dom/grouped-live-thinking.html', import.meta.url), 'utf8');
  const request = { submittedUserTurnKey: 'fixture-prompt' };
  const working = parser.parseRequestWithoutAssistant(live, request);
  assert.equal(working.turnKey, 'activity-test::assistant');
  assert.equal(working.userTurnKey, 'fixture-prompt');
  assert.equal(working.answer, '');
  assert.equal(working.thinking, 'Вычисление числа допустимых последовательностей');
  assert.equal(working.progress, 'Выполняется анализ');
  assert.deepEqual(Array.from(working.progressItems, ({ text, kind }) => [text, kind]), [
    ['Вычисление числа допустимых последовательностей', 'thinking'],
    ['Выполняется анализ', 'progress'],
  ]);

  const next = parser.parseRequestWithoutAssistant(live.replaceAll('Вычисление числа допустимых последовательностей', 'Сверка результата'), request);
  assert.equal(next.thinking, 'Сверка результата');
  assert.equal(next.progressItems[0].visible, false);

  const done = parser.parseRequestWithoutAssistant(`<main><div data-turn-key="activity-test"><div data-talvt-turn-state="complete">
    <div data-chatgpt-search-unit-key="fixture:0:user" data-chatgpt-search-message-ids="fixture-prompt"><div data-user-message-bubble>Cross-check the count.</div></div>
    <div><span hidden data-chatgpt-agent-turn-start></span>
      <div data-chatgpt-search-unit-key="fixture:1:assistant" data-chatgpt-search-message-ids="fixture-answer">
        <h4 class="sr-only" data-conversation-role="assistant">ChatGPT сказал:</h4>
        <div data-response-body="fixture-answer"><div class="MarkdownRoot-test"><p>The count is 153.</p></div></div>
      </div>
    </div>
  </div></div></main>`, request);
  assert.equal(done.answer, 'The count is 153.');
  assert.deepEqual(Array.from(done.reasoningHistory, ({ text, active }) => [text, active]), [
    ['Вычисление числа допустимых последовательностей', false],
    ['Сверка результата', false],
  ]);
  assert.equal(done.progressItems.find(item => item.kind === 'progress')?.state, 'completed');
});

test('grouped public commentary streams before its response body and retains its identity when committed', async () => {
  const parser = await createAssistantFixtureParser();
  const html = await readFile(new URL('./fixtures/chat-dom/grouped-streaming-commentary.html', import.meta.url), 'utf8');
  const request = { submittedUserTurnKey: 'commentary-prompt' };
  const partial = 'I’ll count valid strings using a memoized prefix recurrence, then independently';
  const full = `${partial} verify the count by enumeration.`;
  const streamed = parser.parseRequestWithoutAssistant(html, request);
  assert.equal(streamed.turnKey, 'commentary-turn::assistant');
  assert.equal(streamed.answer, '');
  assert.deepEqual(Array.from(streamed.progressItems, ({ text, kind }) => [text, kind]), [[partial, 'action_status']]);

  const committed = parser.parseRequestWithoutAssistant(html
    .replace('class="group flex min-w-0 flex-col"', 'class="group flex min-w-0 flex-col" data-response-body="commentary-id"')
    .replace(partial, full), request);
  assert.equal(committed.answer, '');
  assert.equal(committed.progressItems.length, 1);
  assert.equal(committed.progressItems[0].id, streamed.progressItems[0].id);
  assert.equal(committed.progressItems[0].text, full);
  assert.ok(committed.progressItems[0].revision > streamed.progressItems[0].revision);
});

test('collapsed agent-start row leaves its sibling final answer available to live and recovery reads', async () => {
  const parser = await createAssistantFixtureParser();
  const html = await readFile(new URL('./fixtures/chat-dom/grouped-sibling-rows.html', import.meta.url), 'utf8');
  const request = { submittedUserTurnKey: 'fixture-user', assistantTurnKey: 'fixture-user::assistant' };
  const done = parser.parseRequestWithoutAssistant(html, request);
  assert.deepEqual(Array.from(parser.snapshots.getTurnNodes(), parser.snapshots.turnRole), ['user', 'assistant']);
  for (const snapshot of [done, parser.snapshots.readLatestAssistantSnapshot(), parser.snapshots.readAssistantSnapshotByTurnKey(request.assistantTurnKey)]) {
    assert.equal(snapshot.userTurnKey, request.submittedUserTurnKey);
    assert.equal(snapshot.turnKey, request.assistantTurnKey);
    assert.equal(snapshot.messageId, 'final-id');
    assert.equal(snapshot.answer, 'The sums match.');
    assert.equal(snapshot.hasFinalMessage, true);
    assert.equal(snapshot.streamingVisible, false);
    assert.equal(snapshot.progressItems.length, 0);
  }
  const hidden = html.replace('data-chatgpt-search-unit-key="pair:1:assistant"', 'hidden data-chatgpt-search-unit-key="pair:1:assistant"');
  const activityOnly = hidden.replaceAll(' aria-hidden="true"', '');
  assert.equal(parser.parseRequestWithoutAssistant(activityOnly, request).answer, '');
  const unmounted = activityOnly.replace(/<!-- final row -->.*?<!-- end final row -->/s, '');
  assert.equal(parser.parseRequestWithoutAssistant(unmounted, request).answer, '');
});

test('sibling rows publish visible progress across agent-start collapse and keep the same response identity', async () => {
  const parser = await createAssistantFixtureParser();
  const html = await readFile(new URL('./fixtures/chat-dom/grouped-sibling-rows.html', import.meta.url), 'utf8');
  const request = { submittedUserTurnKey: 'fixture-user' };
  const streaming = html.replace('state="complete"', 'state="in_progress"')
    .replace('data-chatgpt-search-unit-key="pair:1:assistant"', 'hidden inert data-chatgpt-search-unit-key="pair:1:assistant"');
  const first = parser.parseRequestWithoutAssistant(streaming.replaceAll(' aria-hidden="true"', ''), request);
  assert.equal(first.answer, '');
  assert.equal(first.streamingVisible, true);
  assert.deepEqual(Array.from(first.progressItems, item => item.text), ['Checking inputs', 'Read the files', 'Checking sums']);
  const collapsed = streaming.replaceAll(' aria-hidden="true"', (attr, offset) =>
    offset < streaming.indexOf('data-chatgpt-agent-turn-start') ? attr : '');
  const next = parser.parseRequestWithoutAssistant(collapsed.replace('Checking sums', 'Comparing totals'), request);
  assert.equal(next.turnKey, first.turnKey);
  assert.equal(next.answer, '');
  assert.ok(next.progressItems.some(item => item.visible && item.text === 'Comparing totals'));
  assert.ok(!next.progressItems.some(item => item.visible && item.text === 'Checking inputs'));
  const done = parser.parseRequestWithoutAssistant(html, request);
  assert.equal(done.turnKey, first.turnKey);
  assert.equal(done.answer, 'The sums match.');
  assert.ok(done.progressItems.some(item => !item.visible && item.text === 'Comparing totals'));
});

test('stable sibling answer completes the submitted request and requests lease release', async () => {
  const parser = await createAssistantFixtureParser();
  const html = await readFile(new URL('./fixtures/chat-dom/grouped-sibling-rows.html', import.meta.url), 'utf8');
  const context = vm.createContext({ history: {} });
  for (const file of ['content/pageRuntimeObservers.js', 'observation/tabObservationCore.js']) {
    vm.runInContext(await readFile(new URL(`../tools/chrome-bridge-extension/${file}`, import.meta.url), 'utf8'), context);
  }
  const requestId = 'test-request';
  const userTurnKey = 'fixture-user';
  const activeRequest = { requestId, submittedUserTurnKey: userTurnKey, assistantTurnKey: 'fixture-user::assistant' };
  const observers = context.ChatGptPageRuntimeObservers.createPageRuntimeObservers({
    ...parser.snapshots, getActiveRequest: () => activeRequest,
  });
  const event = (type, data, at) => createRequestEvent(type, requestId, data, { occurredAt: at, receivedAt: at });
  const created = reduceRequestState(null, event(RequestEventType.CREATED, {}, 1)).state;
  const bound = reduceRequestState(created, event(RequestEventType.SOURCE_BOUND, { clientId: 'tab', sessionId: 'chat' }, 2)).state;
  const submitted = reduceRequestState(bound, event(RequestEventType.PROMPT_SUBMITTED, { clientId: 'tab', userTurnKey }, 3)).state;
  function observe(state, markup, stableForMs, revision) {
    const snapshot = parser.parseRequestWithoutAssistant(markup, activeRequest);
    const observation = context.ChatGptTabObservationCore.normalizeTabObservation({
      session: { id: 'chat' }, snapshot, activeRequest, turnContext: observers.readObservedTurnContext(snapshot),
      presence: { documentReadyState: 'complete', chatMainReady: true, composerReady: true },
    });
    assert.equal(observation.turn.userKey, userTurnKey);
    const input = { ...observation, stableForMs, revision, observerId: 'fixture' };
    return reduceRequestState(state, tabObservationToCanonicalEvent(requestId, 'tab', { observation: input }, state, revision * 2000));
  }
  const generating = observe(submitted, html.replace('state="complete"', 'state="in_progress"'), 2000, 1);
  assert.equal(generating.state.terminal, null);
  const settling = observe(generating.state, html, 0, 2);
  assert.equal(settling.state.terminal, null);
  const done = observe(settling.state, html, 2000, 3);
  assert.equal(done.state.terminal?.code, RequestTerminalCode.COMPLETED);
  assert.deepEqual(done.effects.map(effect => effect.type), [RequestEffectType.REQUEST_RELEASE]);
});
