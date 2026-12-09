# Usage and run modes

Once the [browser extension is connected](GETTING_STARTED.md), use the bundled browser interface, terminal UI, or an API client.

## Codex WebUI

With `npm start` running, launch the browser interface from another terminal:

```bash
npm run ui:codex
```

Select a signed-in ChatGPT tab, open a local thread or connect an existing ChatGPT conversation, and send a message. Use **Loop** to continue a task across several turns in the same conversation. See [Codex WebUI](CODEX_CHAT_UI.md) for setup, history, file attachments, and Loop.

## Interactive CLI

Run:

```bash
bridge
# or
npm run interact
```

This starts the Terlio terminal UI and the local Bridge server in the same process.

Type a message and press Enter to send it to ChatGPT. Use Shift+Enter for a new line. Type `/` to see commands or use `/help` for the full list.

- `/tab list` shows connected browser tabs. Use `/tab <id|index>` to select one.
- `/session list` lists visible chats. Use `/session <id|index>` to switch chats or `/session new` to open a fresh chat.
- `/model list` and `/effort list` show the options on the connected tab.
- `/file add <path>` queues a local file for the next prompt. Use `/artifact list` and `/artifact download <id|index> [path]` for files from answers.
- `/stop` interrupts the current console request. Use `/resume` to follow an active browser request or `/recover [list|n]` to read a recent answer.
- `/quit` closes the terminal UI and its local Bridge server.

## Server mode

Run:

```bash
bridge --server
# or
npm start
```

This starts only the local HTTP/WebSocket server.

Use server mode with Codex WebUI, an IDE, or a custom API client.

The default address is `http://127.0.0.1:8080`.

## HTTP and OpenAI-compatible clients

The simplest Bridge endpoint is:

```text
POST /chat
```

An OpenAI-compatible chat-completions surface is also available at:

```text
POST /v1/chat/completions
```

Both require `Authorization: Bearer <API_TOKEN>` when `API_TOKEN` is configured.

See [HTTP API](API.md) for examples, streaming, sessions, files, and artifacts.

## Codex-like JSON-RPC clients

Server mode also exposes a Codex-like JSON-RPC WebSocket:

```text
ws://127.0.0.1:8080/codex/ws?token=$API_TOKEN
```

It models work as:

```text
thread -> long-lived work session
turn   -> one request/execution
item   -> message, reasoning/progress, artifact, and similar turn output
```

For clients that expect a subprocess-style app server, use stdio mode:

```bash
npm run interact -- --codex-stdio
```

This still starts the local HTTP/WebSocket server for the browser extension, while JSON-RPC requests and responses use stdin/stdout.

See [Codex-like app-server protocol](../developer/APP_SERVER.md) for supported methods and capabilities.

## Running as a service

A systemd unit is included under `systemd/`.

Typical installation:

```bash
sudo cp systemd/chatgpt-bridge-node.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now chatgpt-bridge-node
journalctl -u chatgpt-bridge-node -f
```

After the service starts, open `/setup` and connect the browser extension as usual.

## Security defaults

Keep the default bind address unless you explicitly need remote access:

```env
HOST=127.0.0.1
```

If you bind to `0.0.0.0`, use a strong `API_TOKEN` and firewall the port. The browser extension uses the separate `BRIDGE_TOKEN` and does not need the HTTP API token.
