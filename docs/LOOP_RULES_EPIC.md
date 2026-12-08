# Configurable prompt loops and safe conversation rollover

A Loop should carry an objective across several ChatGPT turns and, when explicitly configured, across conversation boundaries. The operator should be able to see why it continued, whether the task reported success or became blocked, which exact files will travel with it, and which chats it used.

## Run policy and scenarios

- Replace the composer checkbox with a configuration dialog. Keep a default scenario, allow multiple named saved scenarios, and take an immutable configuration snapshot at start. Keep ordinary sends and the existing completion contract compatible.
- The initial turn counts toward the 1–500 total iteration ceiling. A run has bounded duration, consecutive failures and completed turns without evidence of progress. Start with one error, five no-progress turns, and a configurable time limit for new UI configurations. Existing RPC callers keep their behavior when they omit rules.
- Generate unique per-run signal markers. Read only exact standalone lines in a terminal assistant answer, outside fenced code, quotes and lists. Preserve the existing completion marker's final-line contract. Give user-defined signals short model instructions and selectable actions. Record matched rules, selected action and resulting state in run history.
- Cancellation and hard deadlines take precedence. Canonical failure and delivery certainty govern error actions. On completed turns, ordered signal rules resolve first, then continuation budgets. An iteration or rollover ceiling vetoes effects requiring another turn. Completion and inability to complete have separate statuses. Uncertain delivery never permits another automatic write.
- Count objective progress using a configured, verifiable deliverable. A new, successfully materialized checkpoint whose bytes have a new digest is evidence of a changed deliverable, not proof of quality or task completion. Without a configured objective checkpoint, the server has no objective signal, so an enabled no-progress bound counts completed turns without evidence. Text churn, stream activity, and repeated artifact bytes never reset that count.

## Rollover and attachments

- Use the typed canonical conversation-limit outcome. Integrate the explicitly provided prerequisite commits `0115588`, `cd3c9d5` and `20eb2c8` in order after this document, followed by compatibility coverage from `5498cdb`. The sibling checkout supplies the captured Russian alert, reconnect handling and stale-lease recovery. Do not write to the source reproduction chat.
- Capture the initiating prompt and authorized attachments during admission, after validation and before scheduling browser work. Use immutable content identities for snapshots. Support replay of the original prompt or explicit opener text with a small documented template vocabulary and preview. Preserve exact file identities and display the effective attachment list.
- Inspect FileStore, thread/project metadata, tenant integration and browser attachment lookup. An ordinary compose and Loop authoring picker should use authorized Library capabilities where available. Prior-message reuse needs exact chat, message and attachment identity. Local stored files and selected historical files remain usable where supported. Document any missing remote listing or selection operation and fail closed instead of guessing upload IDs or scanning account history.
- Persist each rollover phase and its intended target before side effects. Materialize attachments before opening a single tab using the existing one-time launch admission. Bind the opener to the exact admitted source and a fresh thread. Publish the new session only after confirmed delivery/binding. Retain the old thread and session in history. If open or send is ambiguous, record the diagnostic and stop without replay or tab replacement. Cancellation blocks subsequent effects. A restart can expose interrupted state without repeating pending browser writes.

## Checkpoints

- Select files from exact completed turns in an explicit chat using a literal filename, glob or sole-file selector. Pick by newest qualifying turn order. Report none or ambiguity explicitly, including ties on the newest eligible turn. Reuse the same selector for preview and execution.
- Materialize through the canonical verified artifact path and store bytes under bridge-owned identities. Show filename, byte count and digest. Validate ZIP structure without unpacking or executing it. Save snapshots every configured number of completed turns or at rollover. At rollover, use the latest eligible checkpoint when requested. Required missing/ambiguous/invalid files stop before opening a tab. An optional missing checkpoint can proceed without a file, with the reason recorded. Snapshot failures must remain visible.

## Browser operation budgets

- Configure separate server-wide rolling second and minute budgets for browser reads and writes. Initial defaults are 8 reads/second and 120/minute, and 2 writes/second and 30/minute. Charge at the protected browser dispatch boundary. Passive observations and cancellation, release, reconciliation and recovery controls bypass the queue.
- Respect typed upstream throttling and `Retry-After` where available. Bound local waits, cancel queued work on abort, and revalidate ownership at dispatch. Publish category, observed window counts and retry time. Keep local limiting, ChatGPT throttling and conversation saturation distinct. Configuration suggestions require an explicit operator change.

## Implementation and verification stages

| Stage | Acceptance evidence | State |
| --- | --- | --- |
| Prerequisites | Three approved commits integrated in order, typed error reaches public turn, sibling checkout left alone | Integrated as `dc72b1b`, `45af928`, `5137c11`, `655f52a`; typed-error tests pass |
| Policy and UI | Focused tests for exact signals, precedence, success versus blocked, limits, saved scenario lifecycle and cancellation. Dialog and history verified through WebUI | Rule and persistence tests pass; UI in progress |
| Reuse and checkpoints | Verify snapshot immutability, scoped picker, exact historical reuse, deterministic selector results, verified artifact bytes and failure behavior | Focused attachment, ZIP integrity, ambiguous selection and source ownership tests pass |
| Rollover | Verify single admitted tab/opening prompt, exact binding, retained links, ambiguous effects, restart and cancellation in deterministic harness | Controller and admission tests pass; Protocol 5 scenario in progress |
| Operation budgets | Verify independent windows, queued cancellation, bounded wait, control bypass and typed upstream hints | Planned |
| Release evidence | `npm ci`, `npm run check`, `npm run check:quality`, focused tests and full `npm test`. Exercise documented preview and harness, then use new disposable Chrome tabs for harmless marker, artifact/ZIP and rate cases. Use captured typed saturation when live reproduction is out of scope. Record sanitized evidence and distinguish real and deterministic cases | Planned |

Work is committed incrementally on `codex/loop-rules`. The user owns the merge. Live checks must preserve existing tabs, active requests and the shared service, and send only into exact disposable Bridge-owned sources. Record the running service and installed extension capabilities before attempting browser checks.

## Library access boundary

The Bridge API token authenticates a local operator. The file picker can list explicitly uploaded Bridge files, recorded project packages for the selected thread’s project, and file references in that thread’s saved messages. Selecting a historical upload checks its conversation, native message, attachment index, name and available size through the signed-in extension, then retains verified bytes under a local immutable file ID. Scenario saves and run admission preserve the digest. The Protocol 5 manifest exposes `artifact.history.read` for exact sources and there is no installed connector tool or supported Bridge operation that enumerates personal ChatGPT Library or remote Project Files. The picker exposes this distinction.
