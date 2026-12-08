# Browser operation budgets

Bridge admits browser operations against separate rolling one-second and one-minute budgets for reads and writes. The counts apply to all connected tabs served by one Bridge process. They count admitted browser dispatch attempts. A single browser command can make more than one upstream HTTP request, and the reported counts represent Bridge traffic.

| Server environment variable | Default | Range |
| --- | ---: | ---: |
| `BROWSER_READ_PER_SECOND` | 8 | 1–100 |
| `BROWSER_READ_PER_MINUTE` | 120 | 1–6,000 |
| `BROWSER_WRITE_PER_SECOND` | 2 | 1–100 |
| `BROWSER_WRITE_PER_MINUTE` | 30 | 1–6,000 |
| `BROWSER_RATE_LIMIT_MAX_WAIT_MS` | 4,000 | 0–10,000 |

Set these variables in the Bridge server environment or its `.env` file and restart the Bridge during an available maintenance window. The wait setting bounds the dispatch queue separately from the browser's command response timeout. A zero wait reports a full local budget immediately. Each category admits up to 64 waiters, and cancelling an operation removes its queued dispatch. Queued work rechecks the exact browser source or active request lease before dispatch.

Read operations include conversation and session reads, model and effort queries, direct image reads and historical file reads. Prompt readiness is a read. Prompt submission, steering, session and model preparation, attachment uploads, tab operations and downloads that can activate browser controls are writes. A write-capable preparation step counts even when the browser confirms it can leave the page unchanged. Passive observation, command cancellation, prompt cancellation, lease release, request resume and reconciliation, exact owned-tab cleanup, and request-scoped recovery reloads pass through their normal control paths without consuming budget. An opt-in operating-system launch can bootstrap the extension when there is no connected browser command target.

Bridge reports local pressure as `BRIDGE_BROWSER_RATE_LIMIT` and ChatGPT throttling as `CHATGPT_RATE_LIMIT`. When the extension returns a typed ChatGPT history throttle, Bridge keeps the reported retry time across its connected tabs and suppresses further history dispatches until then. A useful visible history result can still report an upstream throttle when its network lookup was limited. The current extension's typed hint comes from conversation record reads. Artifact downloads and prompt UI actions can surface other upstream errors through their existing paths. Conversation saturation remains the separate `CHATGPT_CONVERSATION_LIMIT` outcome.

`browser.rate_limit` feedback includes operation, category, approximate observed counts, window limits, retry time and configuration guidance. `GET /health` includes `browserRateLimits` with aggregate counters, queued operations and active upstream delays. Codex clients can query `browser/rateLimits` and receive `browser.rate_limit` notifications. HTTP 429 responses from the browser limiter include `rateLimit` and a `Retry-After` header. When a local window is consistently full, space out browser operations or review the corresponding local settings. When ChatGPT reports throttling, wait for the retry time and consider lowering the affected request budget if it recurs. Bridge leaves all configured limits at their operator-selected values.
