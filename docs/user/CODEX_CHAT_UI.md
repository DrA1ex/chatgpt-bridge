# Codex WebUI

Codex WebUI is the bundled browser interface for ChatGPT Bridge. Use it to send messages through a signed-in ChatGPT tab, watch the answer and visible progress as they arrive, attach local files, and preview or download generated artifacts.

![Development preview of Codex WebUI with a Markdown table, CSV download, and a Loop waiting to continue](../assets/codex-webui.png)

The composer uses an English **Attach** button and displays the selected filenames before sending.

## Start the WebUI

Complete [local setup](GETTING_STARTED.md) first. Leave the Bridge server running and start the WebUI in a separate terminal:

```bash
npm start          # terminal 1
npm run ui:codex   # terminal 2
```

The launcher opens [127.0.0.1:8090](http://127.0.0.1:8090/). Use `--no-open` to open it yourself or `--port` and `--bridge-port` to choose ports:

```bash
npm run ui:codex -- --no-open --port 8091 --bridge-port 8080
```

The launcher reads `API_TOKEN` from `~/.bridge-data/.env` by default. Export `API_TOKEN` or pass `--env-file PATH` for a different configuration. The launcher keeps the token server-side and binds to loopback.

## Send a message

1. In the header, select the ChatGPT tab to control. Use **Auto** when one compatible tab is connected.
2. To start fresh, choose **New chat** in the sidebar. Use **+ Tab** to open and connect a dedicated ChatGPT tab. If no tab is connected, Bridge opens one when you send the first message.
3. Use the model and reasoning effort selectors next to the composer to change the settings in the selected tab. WebUI also reflects changes made in ChatGPT.
4. Click **Attach** to add local files. Type your message and press **Enter** or click **Send**. Use **Shift+Enter** to add a line break.
5. Follow the status above the composer, ChatGPT's visible Thinking and tool updates, and the streamed response in the conversation. Replies can include Markdown formatting, tables, code, links, equations, read-only task lists, and ChatGPT summary cards, including in history. For answers with web citations, verified links appear under **Sources** when available. Imported messages show those links inline. Generated files and images appear as artifact cards. Keep the source tab available until Bridge captures those artifacts.

Use **Preview** on a CSV or text artifact to inspect its contents in WebUI. **Download** prepares the complete file, then starts the browser download. WebUI reports an error if Bridge cannot retrieve the file from the source tab. Links to files in ChatGPT Library or Space open the original preview in your signed-in browser.

A tab opened by Bridge uses your browser's signed-in ChatGPT session and needs the configured extension. See [browser setup](BROWSER_EXTENSION.md#connect).

If the last ChatGPT tab disconnects while the chat is idle, sending a message can open a tab again automatically. For a chat already connected to a conversation, Bridge opens that conversation.

## Steer a running answer

While a local turn is running, enter a text correction and click **Steer**. ChatGPT must expose a steering send control during that response. If the steering window closes, WebUI keeps your draft so you can send it as a follow-up. Use **Stop** to interrupt the response or to end an active Loop.

## Connect an existing ChatGPT chat

1. Choose the ChatGPT tab in the header.
2. Click **Connect chat**, search the list of conversations visible in the selected tab's ChatGPT sidebar, and select the chat.
3. Confirm with **Connect**. Bridge shows the available text history and uses that ChatGPT conversation for follow-up messages. Connecting it again reopens the existing local thread.

Bridge can usually read the current branch while ChatGPT is generating. If it has to fall back to the rendered page, an idle tab may navigate to the selected chat. Bridge leaves a generating tab in place. History imported from the rendered page can be incomplete because ChatGPT loads older messages on demand.

Use **Refresh history** to update the imported conversation. The selected connected chat refreshes periodically while WebUI is open and there is no local turn running. Imported history restores generated file cards and available uploads. Each accessible attachment can be downloaded from its message. WebUI also previews text, CSV, and supported images. The first preview or download of an imported file uses a connected ChatGPT tab signed in to an account with access to the conversation. The tab can stay on its current chat. Bridge retains its saved reasoning and artifacts and can recover missing generated images from the matching tab.

If ChatGPT limits history requests from that tab, WebUI shows when refresh can resume. You can still read saved messages while Bridge waits.

If a local prompt is outlined in red, see [Recover a message](#recover-a-message).

With the same conversation open in the connected Chrome tab, use **Regenerate** below the latest completed reply to ask ChatGPT for another answer to the same message. The reply updates in WebUI as ChatGPT generates it.

Use **Edit message** below a sent message to revise its text. Chrome opens the native editor for that message, and WebUI displays the reply in the new branch. To edit an older message whose button is unavailable in Chrome, scroll to that message in the connected tab first.

Use **View versions** below the original prompt to compare earlier edits or regenerated replies. **Previous** and **Next** move through the versions ChatGPT exposes for that message. The preview leaves the active conversation on its current version.

## Continue a task with Loop

1. Open a chat in Codex WebUI or use **Connect chat** to continue an existing ChatGPT conversation.
2. Enable **Loop** next to the composer. Set **Max turns** to a value from 1 to 500. The default is 50 and includes the initial turn.
3. Send a task with a clear finish condition. For example, “Write a three-section getting-started guide for a fictional weather app. Draft one section per turn. Finish after all three sections have examples.”

Bridge sends the original task on the first turn and automatically sends a continuation prompt after each successful turn. Each continuation uses the same ChatGPT conversation and can build on its prior answers. Bridge uploads local files and packages project context on the first turn.

Bridge adds a unique completion marker to the instructions. The loop ends successfully when ChatGPT puts that exact marker on the final standalone line of its answer, outside a fenced code block. This records ChatGPT's report of completion. Review the answer or files to verify the result.

The loop also stops at the turn limit, when a turn fails or is interrupted, when Bridge cannot verify the conversation for the next turn, or when you click **Stop**. **Stop** cancels the active turn or prevents the next continuation if the loop is between turns. Closing or reloading the WebUI leaves the loop running on the Bridge server. Restarting Bridge ends it, and it does not resume automatically.

### Recover a message

For an unsuccessful local prompt outlined in red, **Retry** sends the original request in the same conversation with its saved model, effort, and attachments. If delivery was uncertain, verify the conversation before confirming the retry. Retrying a failed Loop iteration runs that iteration once. **Remove** hides the unsuccessful attempt from the local transcript. Messages confirmed in ChatGPT remain in the conversation.

See [troubleshooting](TROUBLESHOOTING.md) for connection and artifact problems, or the [JSON-RPC reference](../developer/APP_SERVER.md) if you are integrating a client.
