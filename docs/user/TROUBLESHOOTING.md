# Troubleshooting

## No browser client is connected

Check these in order:

1. Bridge is running.
2. The unpacked extension is enabled in `chrome://extensions`.
3. Chrome is using the stable extension directory:
   `~/.local/share/chatgpt-bridge/extension`.
4. You are logged in at `https://chatgpt.com/`.
5. The extension Bridge panel uses the `BRIDGE_TOKEN` shown by `/setup`.
6. Reload the ChatGPT tab.

Useful pages:

```text
http://127.0.0.1:8080/setup
http://127.0.0.1:8080/diagnostics
```

## Codex WebUI is disconnected

Start Bridge with `npm start`, then run `npm run ui:codex` in a separate terminal and open [127.0.0.1:8090](http://127.0.0.1:8090/). The launcher connects to port 8080 by default. If Bridge uses a different port, pass `--bridge-port` to the launcher. If the WebUI says **Connected** but there is no ChatGPT tab to select, check the extension connection on the setup page. See [Start the WebUI](CODEX_CHAT_UI.md#start-the-webui).

## Extension update required

Bridge and the extension exchange explicit protocol/version metadata. An outdated extension can remain visible in diagnostics while being excluded from normal prompt routing.

If WebUI offers **Update extension…**, let active replies and Loops finish, then choose **Update & reload**. Bridge installs the bundled extension and reloads open ChatGPT tabs.

To update manually, run:

```bash
npm run extension:install
```

Click **Reload** for ChatGPT Browser Bridge in `chrome://extensions`, then reload the ChatGPT tab. If Chrome still points at an old checkout path, use **Load unpacked** once with:

```text
~/.local/share/chatgpt-bridge/extension
```

## Prompt insertion fails

Check that:

- the ChatGPT composer is visible;
- no modal, CAPTCHA, or interstitial blocks the page;
- the target tab is on a normal ChatGPT chat route;
- the tab is not busy with another Bridge request.

Use `/diagnostics` or `/debug` to inspect typed browser errors rather than guessing from the page.

## Streaming output looks incomplete

For `/chat?stream=1`, intermediate deltas are observational. The authoritative final response arrives in `request.result`.

For `/v1/chat/completions`, the stream is append-only by design. Bridge does not send replacement chunks if ChatGPT rewrites already-rendered DOM text.

## An answer finished after the CLI disconnected

If ChatGPT is still actively generating and you reconnect to the same browser tab, use:

```text
/resume
```

If ChatGPT already finished while Bridge/CLI was disconnected, use:

```text
/recover list
/recover 1
```

`/recover list` shows recent recoverable answers in the selected tab. Use the number shown in that list to recover the answer and its available artifacts.

## Artifact download fails

Artifact downloads are tied to the original assistant turn and browser tab. Keep the source tab available until the artifact has been captured.

Check `/artifacts`, the diagnostics page, and recent debug events. Avoid manually switching the source tab while Bridge is resolving a generated file.

## A Loop stopped before the task was complete

Read the status under the WebUI composer. **Iteration limit reached** means every allowed turn was used. Reopen the same conversation and start a new Loop to continue the remaining work. If a turn failed, inspect the conversation before retrying an unconfirmed prompt. Closing the WebUI leaves the Loop running. After a Bridge restart, reopen the original ChatGPT conversation and choose **Refresh history**. Once Bridge verifies the last reply, use **Continue in this chat** if the task still has work and the limits allow it. See [Loop stop conditions](CODEX_CHAT_UI.md#continue-a-task-with-loop).

## Multiple tabs behave unexpectedly

Leave `ACTIVE_CLIENT_ID` unset unless you need a fixed browser client. Bridge normally routes by requested ChatGPT session and prefers an idle tab already on that session.

Busy tabs are never silently reused for another request.
