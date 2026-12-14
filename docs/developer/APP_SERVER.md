# Codex-like app-server protocol

Bridge exposes a Codex-inspired automation surface so IDEs and CLI clients can use the same browser-backed execution core through familiar thread/turn/item concepts.

This is an API-shape compatibility layer, not a complete Codex app-server implementation.

The repository includes a loopback-only browser client and Node.js proxy for manual integration testing. See [Codex chat test UI](../user/CODEX_CHAT_UI.md).

## Object model

```text
thread = long-lived work session / conversation
turn   = one user request and one ChatGPT execution
item   = user message, reasoning/progress, assistant message, artifact, etc.
```

The same canonical Bridge request lifecycle backs REST, WebSocket JSON-RPC, stdio JSON-RPC, and browser execution.

## REST

Core endpoints:

```text
GET  /threads
POST /threads
GET  /threads/:id

GET  /turns
POST /turns
GET  /turns/:id
GET  /turns/:id/items
GET  /turns/:id/events
GET  /turns/:id/events?stream=1
GET  /turns/:id/events?stream=1&recent=0&wait=1
POST /turns/:id/interrupt
```

Typical turn events include:

```text
turn/queued
turn/started
item/started
item/reasoning/delta
item/agentMessage/delta
item/artifact/created
item/reasoning/completed
item/agentMessage/completed
turn/completed
turn/failed
turn/interrupted
```

For a live consumer, opening `GET /turns/:id/events?stream=1&recent=0&wait=1` before creating the turn allows the stream to publish readiness first and then committed lifecycle events in order.

## JSON-RPC over WebSocket

Endpoint:

```text
ws://127.0.0.1:8080/codex/ws?token=$API_TOKEN
```

Supported MVP methods:

```text
initialize
thread/list
thread/create
thread/get
thread/reconcile
thread/rename
thread/archive
thread/delete
turn/start
turn/get
turn/list
turn/interrupt
turn/steer
browser/tabs/open
models/list
efforts/list
file/upload
artifact/download
project/open
project/scan
project/pack
```

- `thread/rename` takes `{ threadId, title }`, updates the Bridge-local title, and returns `{ thread }`. The name must fit on one line and contain at most 160 characters after trimming.
- With `thread/list({ includeActivity: true })`, a thread can include `activity` with `running`, `paused`, `failed`, `blocked`, `limit`, or `interrupted`.
- `turn/start` accepts `newSession: true` to submit to a new ChatGPT chat. Set `autoOpenTab: true` to let the server open the target ChatGPT tab if no eligible tab is connected.
- `browser/tabs/open` opens ChatGPT and waits for that exact tab to connect. An optional `sourceClientId` selects which connected extension client opens the tab. When there is no connected client, Bridge uses the system browser. The result contains `sourceClientId` for the newly connected tab and its `browserTabId`.
- `turn/steer` takes `{ turnId, message }` for a running local turn. It uses that request's existing browser lease and adds a `steering_message` item after ChatGPT confirms the correction. The turn ID remains the same.
- `models/list` and `efforts/list` accept an optional `sourceClientId` to read the selected ChatGPT tab.
- With `initialize({ view: 'chat' })`, `item/agentMessage/delta` carries a full current text snapshot for its `itemId`. Replace the previous text for that item. Use `turn/get` or `thread/get` to reconcile after reconnecting.

Example:

```json
{"id":1,"method":"initialize","params":{}}
{"id":2,"method":"thread/create","params":{"title":"my-app","cwd":"/Users/me/code/my-app"}}
{"id":3,"method":"turn/start","params":{"threadId":"thread_...","input":"Fix the login bug","output":{"expected":"zip","required":true}}}
```

Notifications are sent on the same socket:

```json
{"method":"turn/started","params":{"turnId":"turn_..."}}
{"method":"item/agentMessage/delta","params":{"turnId":"turn_...","itemId":"item_...","text":"..."}}
{"method":"item/artifact/created","params":{"turnId":"turn_...","artifact":{"id":"artifact_..."}}}
{"method":"turn/completed","params":{"turnId":"turn_..."}}
```

## JSON-RPC over stdio

Run:

```bash
npm run interact -- --codex-stdio
```

The process still starts the normal local HTTP/WebSocket Bridge used by the browser extension. JSON-RPC input is read from stdin and protocol output is written to stdout; normal logs are kept off stdout so they cannot corrupt the protocol stream.

## Capability boundary

`initialize` reports supported and unsupported capabilities explicitly. The current compatibility layer includes threads, turns, items, streaming items, artifacts, and project packaging.

File edits are represented as ZIP artifacts. Direct shell commands, approval workflows, worktrees, and a Codex sandbox are not claimed by this layer.

That distinction is deliberate: a client should be able to detect missing capabilities instead of assuming behavior that Bridge does not implement.

## Project packaging

The JSON-RPC surface uses the same project implementation as the interactive client:

```text
project/open
project/scan
project/pack
turn/start
```

Project packaging produces the same Bridge project snapshot and follows the same ignore/safety rules.

## Implementation rules

The app-server layer should remain a projection of canonical Bridge state.

Do not create transport-specific turn completion logic, retry rules, or artifact ownership. Those belong to the canonical request/browser-effect lifecycle documented in [ARCHITECTURE.md](../../ARCHITECTURE.md).

## Existing ChatGPT conversations

`models/list` includes the model and reasoning-effort options from the same
picker snapshot. Pass `allowPartial: true` to keep the effort options when the
model submenu is unavailable. `intelligence/apply` takes
`{ sourceClientId, model?, effort? }` and returns the verified settings for
the selected idle tab.

- `thread/existing/list`: takes an optional `sourceClientId` (required if more than one compatible tab is available); returns `{ sourceClientId, chats: [{ id, title }] }` from the tab's visible sidebar.
- `thread/attach`: takes `{ sourceClientId, sessionId }`; reads the current branch's user-facing text without navigation, with a guarded idle-tab / visible-DOM fallback, and returns `{ thread, reused }`. An existing active local thread with the same session ID is reused. Optional `refreshHistory: true` refreshes an imported snapshot before local turns exist; afterward it can only prepend uniquely aligned older messages. `thread.metadata.importedHistory` reports the source and whether the snapshot may be incomplete.
- `thread/get` with `includeItems: true` includes the initial imported text snapshot before locally executed turns. Historical messages are not synthetic executed turns. No live synchronization of later external edits or historical attachment import is implied.

### Prompt loops

- `loop/start` accepts the ordinary turn parameters plus optional `scenarioId`, `rules` and `idempotencyKey`. It returns `{ loop, turn }`. An existing `threadId` keeps the selected conversation. The legacy `maxIterations` argument defaults to 50. For calls without rules or a scenario, Bridge retains the final-line completion marker, one-error stop, and disabled no-progress and run-time bounds.
- `loop/get`, `loop/stop` and `loop/history` take `{ threadId }`. Get and stop return `{ loop }`. History returns `{ loops }` newest first. Earlier threads retain read access to a linked run. Only its `currentThreadId` owns the running Loop, blocks ordinary submissions and accepts pause, resume, update or stop. Stop returns a null Loop when the thread has no active run. `loop/updated` contains the same run status, current and previous thread/session links, recent decisions, counters and checkpoint state. A pending rollover exposes `createdBrowserTabId` once Bridge records the Chrome receipt. The `target` appears once the content runtime is admitted.
- `loop/update` takes `{ threadId, loopId, expectedRevision, limits?, instruction? }` for an active Loop. Use the run's current `settingsRevision`. The optional limits are `maxIterations`, `maxTurnsPerChat`, `maxRollovers`, and `unlimitedRollovers`. Set `instruction` to `{ text, scope }` with scope `next` or `remaining`, to `null` to clear it, or omit it to retain the current instruction. The response is `{ loop, effectiveFrom, changed }`. Edits apply before the next unplanned turn and preserve the original message for delivery retries.
- `loop/pause` and `loop/resume` take `{ threadId, loopId }` and return `{ loop }`. Pause lets the active turn finish, then sets `phase` to `paused` with `status: "running"`. The Loop deadline budget is suspended in that phase. Resume withdraws a pending pause or releases the next step of a paused run.
- `loop/scenarios/list`, `loop/scenarios/save` and `loop/scenarios/delete` manage Bridge-local scenario records. Save accepts `{ id?, name, rules, attachments? }` and returns `{ scenario }`. Explicit `attachments: []` clears saved attachments. Omission retains a scenario's prior attachment selection. A run uses a snapshot of its scenario so edits affect later runs.
- `loop/preview` takes `{ threadId?, scenarioId?, rules?, message, attachments? }` and returns `{ opener, attachments, effectiveAttachments, checkpoint, blockedReason, attachmentNotice }`. The effective list includes the current checkpoint candidate when it adds an attachment. A nonempty `blockedReason` explains why rollover would stop. `attachmentNotice` describes any same-name candidate whose bytes still need verification. `loop/checkpoint/preview` takes `{ threadId, checkpoint }` and returns `{ checkpoint }` with candidate information and a `none`, `ambiguous`, or `matched` state. It uses stored history metadata and can run without a connected browser tab.
- `loop/rollover/prepare` takes `{ threadId, loopId, finishedAt, sourceClientId? }` and prepares `{ opener, attachments, checkpoint }` without opening a tab or sending a prompt. For a required checkpoint blocked by a filename mismatch, `offerAlternative: true` can return `{ alternative, message }` without downloading the alternative. Ask the user before repeating the request with `confirmedAlternative: { artifactId, turnId, name }`. Only a single eligible file on the same final Loop reply in fresh, complete history qualifies. Confirmation rechecks all three fields before verifying and retaining the bytes. This choice applies only to the draft.
- `file/library/list` takes `{ threadId?, cwd? }` and returns `{ files, remoteAvailable }`. The working directory selects recorded project packages and defaults to the thread's directory. Each row includes a `selectionIdentity`. Pass it and the same scope to `file/library/select` with `{ threadId?, cwd?, id, selectionIdentity, sourceClientId? }` to receive `{ file }` for use as an attachment. Bridge rejects changed or ambiguous selections. Historical selections require an exact source tab and a fingerprint of the original upload. Content runtime `4.9.9` or newer verifies the fingerprint through `artifact.history.read` before requesting file bytes. The picker returns `remoteAvailable: false` because this Bridge has no remote Library enumeration operation.

The rules accept `maxIterations` (1–500), `maxErrors` (1–10), `maxNoProgress` (0–500), `maxMinutes` (0–1440) and `contextLimitAction` (`stop` or `rollover`). `signals` is an ordered array of up to 12 entries with `{ name, instruction, action }`. Actions are `continue`, `complete`, `blocked`, `checkpoint`, and `rollover`. The `checkpoint` object accepts `{ enabled, selector, filename, every, checkArchiveLimits }`, with `selector` of `exact`, `glob` or `sole`. `checkArchiveLimits` defaults to `false` and enables the server's ZIP entry-count and unpacked-size limits for checkpoint validation when set to `true`. The `rollover` object accepts `{ max, checkpoint, openerMode, template }`, with up to five rollovers, checkpoint policy `none`, `optional` or `required`, and opener mode `original` or `template`.

A successful terminal answer can complete the Loop by an exact marker. The generic retry budget requires canonical proof that the original prompt did not start. The `CHATGPT_CONVERSATION_LIMIT` outcome uses its own rule and rollover budget. Browser request lifecycle remains in the canonical reducer. Bridge journals the intended rollover, its tab receipt, pending turn and confirmed session. A restart restores a committed pause as `running` with phase `paused` and no timers. Only `loop/resume` releases the saved step. Other active runs become interrupted and no pending write is replayed.

`browser/rateLimits` returns the configured browser read and write windows, recent counts, the queue wait limit and active upstream retry times. `browser.rate_limit` notifications identify affected operations and include suggested operator actions. See [browser operation budgets](../LOOP_BROWSER_RATE_LIMITS.md).

Checkpoint status includes the iteration that was checked. A filename mismatch
reports `state: "none"` and `CHECKPOINT_NAME_MISMATCH`. When fresh history is
required and Bridge cannot verify the latest checkpoint, it reports
`CHECKPOINT_HISTORY_UNAVAILABLE`. A missing download for an identified history
file reports `HISTORY_FILE_NOT_FOUND`.

Bridge can report `canContinueHere` after a failed tab launch, a rollover blocked
by a missing checkpoint or unavailable history, or a restart. Between turns, the saved paused
or waiting phase must match the latest completed turn in the same conversation
with no pending submission. If Bridge stopped during a turn, it checks for a
completed reply recovered from the conversation record at startup and on
`turn/completed`. The saved submission, turn, Loop iteration, marker, tab and
conversation must agree, with no pending submission or rollover. Bridge records
that step once, applies completion rules and limits, and marks the phase
`recovered`. An unfinished run stays interrupted until the user continues it.
A previous turn's decision alone cannot establish that the current turn ended.

When a saved Loop reports `canContinueHere`, use
`loop/continuation/preview` with its `currentThreadId` as `threadId`, `loopId`
and `finishedAt`. Verify the returned session before submitting a reviewed
draft through `loop/continue`. Preview does not create a tab or send a prompt.
If the chosen chat has reached its per-chat limit, explicit continuation
starts another interval for that limit. The chat's `completedTurns` and the
Loop's global iteration remain cumulative. Pause and resume preserve the interval.

`thread/history/refresh` takes `{ threadId, sourceClientId?, background?, checkFiles?, includeItems? }`.
It refreshes an attached conversation without changing local execution records.
For a Bridge-created chat with a concrete session ID, the first refresh attaches
only a complete conversation record for that session. Set `checkFiles` for a
background read when file references may have changed on the same final message.
Background reads never navigate or scroll. `thread/get` includes the current
canonical presentation and optional `historyLive` external-generation state.
When the selected ChatGPT tab receives HTTP 429 on a history read, Bridge
preserves saved messages and returns `rateLimit: { source: "chatgpt", retryAt,
sourceClientId }`. The timestamp is in Unix milliseconds. The extension
honors `Retry-After` or waits 30 seconds if the header is missing or invalid.
A first attach with no readable history returns `CHATGPT_RATE_LIMIT` and the
same fields in `error.data.rateLimit`.

`thread/history/dismiss` and `thread/history/retry` accept `{ threadId, turnId }`
for an unresolved terminal local prompt. Retry additionally accepts
`confirmUncertain: true` for ordinary turns and an optional `sourceClientId`. An uncertain Loop send requires typed non-delivery proof to be retried. These actions preserve the
remote conversation and local execution records. Retry creates one new turn
with an idempotency key and dismisses the old attempt from the history view.

`thread/history/regenerate` takes `{ threadId, assistantMessageId, sourceClientId? }`
and returns `{ thread }`. It asks ChatGPT to regenerate the latest completed
reply in the same conversation. The selected tab must show that conversation.
Poll `thread/history/refresh` and `thread/get` while `historyLive.regenerating`
is set. If ChatGPT does not confirm the action, refresh history to check the
current answer before requesting another regeneration.

`thread/history/edit` takes `{ threadId, userMessageId, message, sourceClientId? }`
and returns `{ thread }`. It edits the identified user message in the connected
conversation. Read `thread/get` while `historyLive.editing` is active for the
replacement prompt and reply, and call `thread/history/refresh` to settle the
branch. Stored local runs remain available through `turn/get`.

`thread/history/version` takes `{ threadId, userMessageId, sourceClientId?, index? }`
and returns `{ version: { index, current, hasNext, messages } | null }`. The index
starts at 1. Each message contains `{ role, text }` with the preview's Markdown
text. Bridge reads the native versions dialog for the identified user message
in the idle source tab. It keeps the active branch and stored execution intact.
