# ChatGPT Browser Bridge

ChatGPT Bridge lets you use your signed-in ChatGPT tab from a local browser UI, terminal, or API client. A Chrome or Chromium extension sends prompts and attachments through the ChatGPT web interface and relays the visible reply, progress, and generated files back to your client.

## Get started

You need Node.js 22.9 or newer (or Node.js 20.17+ on the 20.x line), npm, and Chrome or Chromium signed in to [ChatGPT](https://chatgpt.com/). From a checkout of this repository, run:

```bash
npm ci
npm run extension:install
npm start
```

1. In `chrome://extensions`, enable **Developer mode**, choose **Load unpacked**, and select `~/.local/share/chatgpt-bridge/extension`.
2. Open [Bridge setup](http://127.0.0.1:8080/setup). Copy the Bridge token, open or reload your ChatGPT tab, and paste it into the extension's Bridge panel. Choose **Save & connect**.
3. In a separate terminal, launch the bundled browser UI with `npm run ui:codex`. It opens at [127.0.0.1:8090](http://127.0.0.1:8090/). Select your ChatGPT tab and send a message.

See the [installation guide](docs/user/GETTING_STARTED.md) for all steps and [troubleshooting](docs/user/TROUBLESHOOTING.md) if the tab does not connect.

![Development preview of Codex WebUI showing a table, a downloadable CSV, and Loop status](docs/assets/codex-webui.png)

## Choose how to use Bridge

| Tool | Start or connect | Use it to |
| --- | --- | --- |
| [Codex WebUI](docs/user/CODEX_CHAT_UI.md) | `npm run ui:codex` with Bridge running | Open or connect chats, watch answers stream, choose model and effort, attach files, and download generated artifacts. |
| [Interactive terminal](docs/user/USAGE.md#interactive-cli) | `npm run interact` | Chat from a terminal, switch ChatGPT tabs, recover turns, or attach a local project. The terminal starts its own Bridge server. |
| [HTTP and SSE](docs/user/API.md) | `npm start` | Send a message through `POST /chat`, stream events, fetch files and artifacts, or use `POST /v1/chat/completions` with an OpenAI-compatible client. |
| [Codex-like JSON-RPC](docs/developer/APP_SERVER.md) | `/codex/ws` or `npm run interact -- --codex-stdio` | Build a local client around threads, turns, streamed items, and artifacts. |
| [Project workflows](docs/WORKFLOWS.md) | `npm run interact -- --project /path/to/project`, then `/workflow` | Package local project context, recover generated changes, and review or apply them through the local Zipflow service. |

See [Usage and run modes](docs/user/USAGE.md) for examples and the optional [Full-Power adapter](docs/user/FULL_POWER.md) for owner-approved local execution.

## Continue a task with Loop

In Codex WebUI, open or connect the chat you want to use, enable **Loop**, set **Max turns**, and send your task. Bridge sends your task once and then asks ChatGPT to continue in that same conversation after each successful turn. The loop ends when ChatGPT signals completion, the turn limit is reached, a turn fails, or you click **Stop**. It keeps running while the WebUI is closed as long as the Bridge server is up. See the [Loop guide](docs/user/CODEX_CHAT_UI.md#continue-a-task-with-loop) for an example and stop conditions.

## More documentation

- [Browser extension and multiple tabs](docs/user/BROWSER_EXTENSION.md)
- [Troubleshooting](docs/user/TROUBLESHOOTING.md)
- [Documentation index](docs/README.md)
- [Developer guide and test commands](docs/developer/README.md)

Bridge and the WebUI use loopback by default. Keep the extension's `BRIDGE_TOKEN` and the client's `API_TOKEN` private. See [local setup and tokens](docs/user/GETTING_STARTED.md#4-connect-chatgpt).

Bridge is available under the [MIT License](LICENSE).
