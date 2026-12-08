# Browser operation budgets

Bridge admits browser operations against separate rolling one-second and one-minute budgets for reads and writes. The counts apply to all connected tabs served by one Bridge process. They count admitted browser dispatch attempts. A single browser command can make more than one upstream HTTP request, and the reported counts represent Bridge traffic.

Extension 2.9.14 separately admits up to five conversation-record GETs per rolling second across its ChatGPT tabs, including authenticated retries. The request keeps its existing deadline and observes ChatGPT's retry time while waiting. After a successful authenticated history read, that content runtime starts later reads of the same conversation with authentication. It obtains a fresh session token for each read and keeps only the authentication preference in memory.

| Server environment variable | Default | Range |
| --- | ---: | ---: |
| `BROWSER_READ_PER_SECOND` | 8 | 1–100 |
| `BROWSER_READ_PER_MINUTE` | 120 | 1–6,000 |
| `BROWSER_WRITE_PER_SECOND` | 2 | 1–100 |
| `BROWSER_WRITE_PER_MINUTE` | 30 | 1–6,000 |
| `BROWSER_RATE_LIMIT_MAX_WAIT_MS` | 4,000 | 0–10,000 |

Set these variables in the Bridge server environment or its `.env` file and restart the Bridge during an available maintenance window. The wait setting bounds the dispatch queue separately from the browser's command response timeout. A zero wait reports a full local budget immediately. Each category admits up to 64 waiters, and cancelling an operation removes its queued dispatch. Queued work rechecks the exact browser source or active request lease before dispatch.

Read operations include conversation and session reads, model and effort queries, direct image reads and historical file reads. Prompt readiness is a read. Prompt submission, steering, session and model preparation, attachment uploads, ordinary tab operations and downloads that can activate browser controls are writes. A write-capable preparation step counts even when the browser confirms it can leave the page unchanged. Passive observation, command cancellation, prompt cancellation, lease release, request resume and reconciliation, the `browser.tab.close-owned` recovery command, and request-scoped recovery reloads pass through their normal control paths without consuming budget. Ordinary tab closure and conversation deletion consume write budget. An opt-in operating-system launch can bootstrap the extension when there is no connected browser command target.

Bridge reports local pressure as `BRIDGE_BROWSER_RATE_LIMIT` and ChatGPT throttling as `CHATGPT_RATE_LIMIT`. The extension supplies retry hints for conversation-record reads and for verified ChatGPT file lookups and transfers. Bridge keeps the retry time for the affected operation across connected tabs. A visible history result can still report an upstream throttle when its network lookup was limited. Conversation saturation has its own `CHATGPT_CONVERSATION_LIMIT` outcome.

`browser.rate_limit` feedback includes operation, category, approximate observed counts, window limits, retry time and configuration guidance. `GET /health` includes `browserRateLimits` with aggregate counters, queued operations and active upstream delays. Codex clients can query `browser/rateLimits` and receive `browser.rate_limit` notifications. HTTP 429 responses from the browser limiter include `rateLimit` and a `Retry-After` header. When a local window is consistently full, space out browser operations or review the corresponding local settings. When ChatGPT reports throttling, wait for the retry time and consider lowering the affected request budget if it recurs. Bridge leaves all configured limits at their operator-selected values.
