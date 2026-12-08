# Deterministic Local ChatGPT E2E Runtime

## Purpose

The local E2E runtime executes the same registered E2E scenarios and the same Bridge HTTP, request, workflow, artifact, release, quarantine, and Protocol 5 paths as the authenticated browser runner, but replaces the external ChatGPT product and Chrome extension runtime with a deterministic local participant.

It is not a second request lifecycle. The server still owns canonical request meaning, the mock extension publishes immutable `TabObservation` records, effect-backed commands settle through BrowserEffect envelopes, and release still settles through `lease.released`.

## Components

- `scripts/e2e/mock-chatgpt/state-machine.js` owns deterministic conversations, turns, reasoning checkpoints, steering, artifacts, model/effort state, and session navigation.
- `scripts/e2e/mock-chatgpt/render.js` renders a ChatGPT-shaped page with the composer, attachment chips and file input, assistant/user turns, CodeMirror-shaped code blocks, reasoning containers, artifact cards and preview dialogs, intelligence menus, sidebar session menus, and delete confirmation dialog.
- `scripts/e2e/mock-chatgpt/extension-client.js` is a Protocol 5 extension participant. It consumes the shared command manifest and publishes the same typed command/effect/lease/observation envelopes as the real extension.
- `scripts/e2e/mock-chatgpt/server.js` serves the layout, artifact bytes, state snapshots, and deterministic UI actions.
- `scripts/e2e/mock-chatgpt/contract.js` is the executable parity boundary. Tests fail when a shared command is added without local E2E support.

The local coverage is intentionally split into two layers instead of running a second hidden browser lifecycle:

1. the mock Protocol 5 participant drives the real Bridge request, reducer, workflow, transport, artifact, release, and quarantine paths;
2. the rendered HTML is replayed through the production offline DOM parser and selector contracts.

This keeps canonical lifecycle ownership in Bridge while still detecting malformed ChatGPT-shaped markup. Platform behavior that cannot be represented faithfully without Chrome remains in the live-only boundary below.

## Commands

Run the complete registered E2E matrix locally after installing dependencies:

```bash
npm ci
npm run test:e2e -- --mock-chatgpt --no-reload-extension
```

The auto-started mock Bridge uses 30 reads and 12 writes per second, with 600 per minute for each category. The matrix runs several browser-heavy cases against a synthetic runtime in quick succession. Explicit browser budget environment variables override each mock default, including for limiter-specific tests. Live and externally managed runs use the configured server budgets.

Run the sandbox-safe contract matrix when package installation or native builds are unavailable:

```bash
node scripts/sandbox-e2e.js
```

This command needs only Node.js and the checked-out sources. It runs source architecture checks, parser fixtures, mock state-machine contracts, Protocol 5 and reducer fault matrices, extension VM tests, and E2E scenario wiring. When `express` and `ws` are already installed it automatically continues into the complete Bridge/WebSocket local E2E matrix. To require that transport-level phase instead of allowing a dependency-free pass, use:

```bash
node scripts/sandbox-e2e.js --require-full
```

Run only the Protocol 5 scenario matrix, without the fixture preflight:

```bash
npm run test:e2e -- --mock-chatgpt --no-reload-extension
```

The real Chromium CodeMirror fixture is capability-gated. It loads the complete production parser stack in dependency order, uses an isolated temporary browser profile, and kills the entire Chromium process group on timeout. Environments that cannot launch headless Chromium report one explicit skipped capability test; the dependency-free fixture contract still verifies script order and explicit error publication, so a missing parser dependency cannot become a silent timeout again.

Run focused groups:

```bash
npm run test:e2e -- --mock-chatgpt --no-reload-extension --scenario conversation,response-markdown,reasoning-lifecycle,model-effort,reasoning-steer,reload-mid-request,quarantine-isolation,multiple-files,zip-artifact,project-context,project-no-context
npm run test:e2e -- --mock-chatgpt --no-reload-extension --scenario workflows
npm run test:e2e -- --mock-chatgpt --no-reload-extension --scenario loop-rollover
npm test
```

Run one scenario through the normal runner:

```bash
node scripts/e2e-real.js --mock-chatgpt --scenario reload-mid-request
node scripts/e2e-real.js --mock-chatgpt --scenario workflow-remediation
```

Run the Loop rollover case and a bounded two-read budget check on an isolated local Bridge:

```bash
BROWSER_READ_PER_SECOND=1 BROWSER_WRITE_PER_MINUTE=180 \
  node scripts/e2e-real.js --mock-chatgpt --no-reload-extension --scenario loop-rollover
```

The test uses the one-read window to queue the second model-list operation and checks that the write count stays unchanged. The mock invocation uses a higher minute budget for setup and cleanup across its three cases. A live `loop-rollover` run can exercise the same two-read check by setting `BROWSER_READ_PER_SECOND=1` on its isolated Bridge.

For authenticated Loop verification, use a disposable profile created from Chrome's profile menu or an explicitly authorized regular Chrome profile. Use the packaged extension and connect a blank ChatGPT tab to a Bridge with a separate loopback port and data directory. In a regular profile, put the blank tab in a dedicated window and confirm its Chrome tab ID from the Bridge status before the run. Supply the Bridge URL and a fresh report directory:

```bash
node scripts/e2e-real.js --base-url "$isolated_bridge_url" --no-start-server \
  --no-open-browser --no-reload-extension --scenario loop-rollover \
  --evidence-only --report-dir "$fresh_report_dir"
```

The runner checks public setup status before opening a tab. Loop verification requires an epic Bridge and an idle source with extension `2.9.7` and content `4.9.7` or newer. Use the current packaged extension `2.9.11` with content `4.9.11` for earlier uploads, typed file throttling and both live named artifact link forms. On regular Chrome, pass `--opener-tab-id "$confirmed_chrome_tab_id"` so the extension opens the test tab in the source window. A missing, busy or ambiguous explicit opener blocks the test. Without the option, preflight requires exactly one eligible client. The test opens a background tab with an exact one-time launch receipt by default. In a dedicated Chrome window, add `--foreground-test-tab` with the pinned opener to activate the new owned source tab. Replacement tabs still use normal Loop routing. The first Loop turn creates and verifies the source conversation on that tab. The runner leaves extension reload and global tab selection disabled. For an externally managed server, failure or interruption does not stop work across the service. Cleanup requires the exact idle owned tab and conversation.

`--evidence-only` writes a single `loop-evidence.json` with preflight status, separate source-tab admission and composer readiness outcomes, scenario results and counts. If the marker or ZIP assertions fail, the report preserves the confirmed terminal marker run state using fixed statuses, phases, known error codes and counts. This mode skips browser diagnostic archives, transcript and DOM capture, conversation URLs, and attachment identities. The runner retains the exact source-tab receipt before waiting for composer readiness. If interrupted during tab creation, it waits for the bounded open call to return so it can clean up a confirmed empty tab. Cleanup checks the close receipt and observes the tab disconnect. An unconfirmed open is left for inspection.

Start only the visual fixture/state-machine server:

```bash
node scripts/mock-chatgpt.js
```

The command prints a local URL. The composer, attachment chips, session list, model/effort controls, stop button, artifact preview/download controls, and delete confirmation are interactive. State is also available through `GET /api/tabs/1`; deterministic actions use `POST /api/tabs/1`. The POST surface accepts prompt/steer/cancel, session, intelligence, and attachment-state actions so a regression fixture can move the page to a precise UI state without a ChatGPT account.

## Covered contracts

The local matrix covers:

- owned-conversation bootstrap and exact-answer continuity;
- Markdown, inline-code, fenced-code, CodeMirror-shaped markup, and parser ownership audit;
- reasoning revisions and ordered 0–100% public progress;
- model and effort selection;
- steering and response-epoch transition;
- tab/content reload during an active request;
- quarantine isolation across two owned tabs;
- composer attachment preparation/removal, separate downloadable files, artifact preview DOM, and deterministic ZIP materialization;
- passive workflow ingestion, approval, rollback/remediation, and apply;
- primary/worker observed-turn transport;
- project context, multi-turn project updates, and no-context fallback;
- session create/select/delete, layout capture, and release cleanup;
- Loop ZIP rollover through Codex RPC, including the exact marker trigger and the mock conversation-limit observation, one owned replacement tab, and exact original and checkpoint attachment IDs. The live scenario uses the marker path so it can run on a small disposable chat.

## Live-only boundary

Authenticated E2E remains required for platform/product compatibility rather than canonical lifecycle coverage:

- Chrome extension installation, permissions, service-worker suspension, and unpacked-extension reload behavior;
- current authenticated ChatGPT DOM/selector drift and product dialogs;
- native Chrome download-manager correlation and download shelf behavior;
- real model latency, account limits, and server-side generation behavior.

A live failure caused by a new DOM variant should be captured as a sanitized fixture or represented in the deterministic state machine before the production adapter fix is accepted.

## Adding a command or scenario

When adding a command:

1. add it to the shared command manifest;
2. add its deterministic implementation to the mock extension participant;
3. add it to `LOCAL_E2E_COMMAND_TYPES`;
4. add a scenario or fault-boundary assertion proving its result and recovery behavior.

When adding a scenario, register it once in `scripts/e2e-scenarios.js`. The default local and live runners both select the same complete registry. Do not create a local-only simplified scenario with weaker assertions.
