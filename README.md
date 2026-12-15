# ChatGPT Browser Bridge

ChatGPT Bridge lets you use your signed-in ChatGPT tab from a local browser UI, terminal, or API client. A Chrome or Chromium extension sends prompts and attachments through the ChatGPT web interface and relays the visible reply, progress, and generated files back to your client.

## Ways to use Bridge

- [Codex WebUI guide](docs/user/CODEX_CHAT_UI.md). Run `npm run ui:codex` with Bridge running. Use the browser interface to connect chats, watch answers stream, attach files, and download generated artifacts.
- [Interactive terminal guide](docs/user/USAGE.md#interactive-cli). Run `npm run interact` to start Bridge and chat from your terminal. Use slash commands to switch tabs or sessions and manage attachments.
- [HTTP API and streaming guide](docs/user/API.md). Run `npm start` to connect a script or app. Call `/chat` for JSON or streaming events, or use `/v1/chat/completions` with an OpenAI-compatible client.
- [Codex-like JSON-RPC guide](docs/developer/APP_SERVER.md). With `npm start` running, connect to `/codex/ws`, or run `npm run interact -- --codex-stdio` for a subprocess transport. Use this interface to work with threads, turns, and streamed items.
- [Loop guide](docs/user/CODEX_CHAT_UI.md#continue-a-task-with-loop). Enable **Loop** in Codex WebUI to have Bridge continue a multi-turn task in one ChatGPT conversation.

## Get started

You need Node.js 22.9 or newer (or Node.js 20.17+ on the 20.x line), npm, and Chrome or Chromium signed in to [ChatGPT](https://chatgpt.com/). From a checkout of this repository, install the dependencies and copy the extension to its local install directory:

```bash
npm ci
npm run extension:install
```

1. In `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select `~/.local/share/chatgpt-bridge/extension`.
2. Run `npm start` and leave it running. Open [Bridge setup](http://127.0.0.1:8080/setup) and copy the Bridge token.
3. Open or reload your signed-in ChatGPT tab. Paste the token into the extension's Bridge panel and choose **Save & connect**. Return to the setup page to verify the connection.

See the [installation guide](docs/user/GETTING_STARTED.md) for the full setup and token details.

## Use Codex WebUI

With Bridge running, start the WebUI in a separate terminal:

```bash
npm run ui:codex
```

Open [127.0.0.1:8090](http://127.0.0.1:8090/) and select your ChatGPT tab in the header. If you have only one connected tab, **Auto** can use it.

- To resume a chat you started in ChatGPT, choose **Connect chat**, pick a conversation, and confirm. Use **Refresh history** to update the imported transcript.
- To start a fresh conversation, choose **New chat** and target a blank ChatGPT tab. Use **+ Tab** to open a dedicated tab.
- To choose a model or reasoning effort, use the selectors next to the composer.
- To send local files, drop them onto the composer or use **Attach**. Use **Library** to reuse cached files or attach references from ChatGPT Library. Use **Shift+Enter** for a line break. The answer streams into the transcript, and generated files appear as download cards.

See [Connect an existing ChatGPT chat](docs/user/CODEX_CHAT_UI.md#connect-an-existing-chatgpt-chat) for details on imported history.

![Codex WebUI showing an attached file, a table, a downloadable CSV, and a running Loop](docs/assets/codex-webui.png)

### Continue a task with Loop

Open or connect a chat, check **Loop**, and set **Max turns**. The default is 50, and the limit includes the first turn. Give ChatGPT a clear finish condition, such as “Draft a three-section guide for a fictional weather app. Write one section per turn and finish after the third section has an example.”

Bridge sends your original task once. After each successful turn it asks ChatGPT to continue in the same conversation. It uploads any attachments on the first turn. Loop stops when ChatGPT returns the completion marker, the turn limit is reached, a turn fails, or you click **Stop**. Check the final answer or files to verify the result.

Closing or reloading WebUI leaves Loop running on the Bridge server. A fully paused Loop stays paused after a Bridge restart. For an interrupted Loop, reopen the original ChatGPT conversation in a connected tab. Once Bridge verifies the latest Loop reply, **Continue in this chat** can prepare the next turn for review. See the [Loop guide](docs/user/CODEX_CHAT_UI.md#continue-a-task-with-loop) for recovery steps.

## Chat from a terminal

Run the interactive client in place of `npm start` on the default port. It starts the local server and uses the same extension connection.

```bash
npm run interact
```

Type a prompt to send it, or use these slash commands inside the terminal UI:

- `/tab list` shows connected browser tabs, and `/session list` shows ChatGPT sessions.
- `/model list` and `/effort list` show the choices available in ChatGPT.
- `/file add /path/to/file.txt` attaches a local file to the next prompt.
- `/artifact list` lists downloads from recent replies.
- `/help` lists all commands.

## Use the local API

With Bridge running, set `API_TOKEN` in your shell to the value from `~/.bridge-data/.env`. Send a streaming prompt in a fresh ChatGPT conversation:

```bash
curl -N 'http://127.0.0.1:8080/chat?stream=1' \
  -H "Authorization: Bearer $API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"message":"Explain how a rainbow forms in two sentences.","newSession":true}'
```

Omit `?stream=1` for a single JSON response. If multiple tabs are connected, use `GET /browser/clients` and pass the chosen client's ID as `sourceClientId`. The [HTTP guide](docs/user/API.md) covers the OpenAI-compatible `/v1/chat/completions` endpoint, file uploads, and artifact downloads.

For clients that use threads, turns, and streamed items, connect to the Codex-like JSON-RPC endpoint at `ws://127.0.0.1:8080/codex/ws` or use `npm run interact -- --codex-stdio`. See the [JSON-RPC reference](docs/developer/APP_SERVER.md) for supported methods and authentication.

## Troubleshooting

- **The WebUI has no ChatGPT tabs.** Check [Bridge setup](http://127.0.0.1:8080/setup), then verify the extension is enabled and reload your signed-in ChatGPT tab.
- **The extension needs an update.** Use **Update extension…** in WebUI, or follow the [manual update steps](docs/user/TROUBLESHOOTING.md#extension-update-required).
- **The WebUI cannot reach Bridge.** Make sure the server is running first. If Bridge uses a different port, run `npm run ui:codex -- --bridge-port 8081`, replacing `8081` with the server port.

Bridge and the WebUI bind to loopback by default. Keep the extension's `BRIDGE_TOKEN` and the API client's `API_TOKEN` private.

## More documentation

- [Usage and run modes](docs/user/USAGE.md)
- [Browser extension and multiple tabs](docs/user/BROWSER_EXTENSION.md)
- [Troubleshooting guide](docs/user/TROUBLESHOOTING.md)
- [Documentation index](docs/README.md)
- [Developer guide and test commands](docs/developer/README.md)

## License

This version of ChatGPT Bridge is licensed under the [GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`). If you distribute a covered build, you must give recipients access to its corresponding source under the license. If you modify Bridge and allow users to interact with it remotely, section 13 requires you to offer those users the corresponding source of the running version.
