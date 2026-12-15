# Codex WebUI

Codex WebUI is the bundled browser interface for ChatGPT Bridge. Use it to send messages through a signed-in ChatGPT tab, watch the answer and visible progress as they arrive, attach local files, and preview or download generated artifacts.

![Codex WebUI showing an attached file, a table, a downloadable CSV, and a running Loop](../assets/codex-webui.png)

The composer displays the selected filenames before sending.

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
2. To start fresh, choose **New chat** in the sidebar. Use **+ Tab** to connect a dedicated ChatGPT tab. When the destination is ambiguous, WebUI opens a chooser where you can select a tab or open one. WebUI remembers the chosen tab for each chat while the page is open.
3. Use the model and reasoning effort selectors next to the composer to change the settings in the selected tab. WebUI reads both settings from one opening of the ChatGPT menu. It reuses that result when you switch back to the same tab and conversation and reflects changes made in ChatGPT. Automatic menu reads wait until WebUI has focus.
4. Drop local files onto the composer or click **Attach**. WebUI uploads files of up to 512 MiB each to Bridge over HTTP. Type your message and press **Enter** or click **Send**. Use **Shift+Enter** to add a line break.
5. Follow the status above the composer, ChatGPT's visible Thinking and tool updates, and the streamed response in the conversation. Replies can include Markdown formatting, tables, code, links, equations, read-only task lists, and ChatGPT summary cards, including in history. For answers with web citations, verified links appear under **Sources** when available. Imported messages show those links inline. Generated files and images appear as artifact cards. Keep the source tab available until Bridge captures those artifacts.

Use **Preview** on a CSV or text artifact to inspect its contents in WebUI. **Download** prepares the complete file, then starts the browser download. WebUI reports an error if Bridge cannot retrieve the file from the source tab. Links to files in ChatGPT Library or Space open the original preview in your signed-in browser.

A tab opened by Bridge uses your browser's signed-in ChatGPT session and needs the configured extension. See [browser setup](BROWSER_EXTENSION.md#connect).

If the last ChatGPT tab disconnects, Bridge can open a tab again when you send a new message. For an existing chat, the chooser can open its ChatGPT conversation directly.

Hover over a chat or tab to open its **⋯** menu. **Rename** updates the WebUI title, **Copy ChatGPT link** copies the linked conversation URL, and **Delete chat** archives the local chat and removes it from the sidebar. You can still open a linked conversation in ChatGPT.

A ring beside a chat means a Loop or turn is active there. Pause bars identify a paused Loop. An exclamation mark identifies a failed or interrupted run, a blocker, or a turn limit.

![Chat sidebar with the Rename, Copy ChatGPT link, and Delete chat actions open](../assets/codex-webui-chat-actions.png)

## Steer a running answer

While a local turn is running, enter a text correction and click **Steer**. ChatGPT must expose a steering send control during that response. If the steering window closes, WebUI keeps your draft so you can send it as a follow-up. Use **Stop** to interrupt the response or to end an active Loop.

## Connect an existing ChatGPT chat

1. Choose the ChatGPT tab in the header.
2. Click **Connect chat**, search the list of conversations visible in the selected tab's ChatGPT sidebar, and select the chat.
3. Confirm with **Connect**. Bridge shows the available text history and uses that ChatGPT conversation for follow-up messages. Connecting it again reopens the existing local thread.

Bridge can usually read the current branch while ChatGPT is generating. If it has to fall back to the rendered page, an idle tab may navigate to the selected chat. Bridge leaves a generating tab in place. History imported from the rendered page can be incomplete because ChatGPT loads older messages on demand.

**Refresh history** also works for chats started in Bridge once ChatGPT assigns a conversation ID. The first refresh requires a complete record for that conversation. It keeps local turns, reasoning and files, and links future messages in this sidebar chat to the same conversation.

If the local transcript needs to be rebuilt, open the linked chat's **⋯** menu and choose **Rebuild from ChatGPT**. Bridge replaces the local transcript with the current ChatGPT branch, so local-only entries can disappear. Stop an active Loop in that chat before rebuilding.

With WebUI visible and no local turn running, Bridge checks the selected ChatGPT tab for changes once per minute. It skips reading ChatGPT history when the visible final message matches the saved complete history. Imported history restores generated file cards and available uploads. Each accessible attachment can be downloaded from its message. WebUI also previews text, CSV, and supported images. The first preview or download of an imported file uses a connected ChatGPT tab signed in to an account with access to the conversation. The tab can stay on its current chat. Bridge retains its saved reasoning and artifacts and can recover missing generated images from the matching tab.

If ChatGPT limits history requests from that tab, WebUI shows when refresh can resume. You can still read saved messages while Bridge waits.

If a local prompt is outlined in red, see [Recover a message](#recover-a-message).

With the same conversation open in the connected Chrome tab, use **Regenerate** below the latest completed reply to ask ChatGPT for another answer to the same message. The reply updates in WebUI as ChatGPT generates it.

Use **Edit message** below a sent message to revise its text. Chrome opens the native editor for that message, and WebUI displays the reply in the new branch. To edit an older message whose button is unavailable in Chrome, scroll to that message in the connected tab first.

Use **View versions** below the original prompt to compare earlier edits or regenerated replies. **Previous** and **Next** move through the versions ChatGPT exposes for that message. The preview leaves the active conversation on its current version.

## Continue a task with Loop

1. Open a chat in Codex WebUI or use **Connect chat** to continue an existing ChatGPT conversation.
2. Open **Loop** next to the composer. Add reusable attachments under **Workflow files**, then use **Save workflow** to keep them with the rules and optional prompt template.
3. Choose **Use Loop** and enter a task with a clear finish condition. Add any run-specific files through **Attach** or **Library** in the composer. The **Loop ready** banner appears above the composer. Choose **Start Loop** to run it or **Turn off Loop** to return to regular sending.

Workflow files and composer files are both sent on the first turn and carried across rollover chats in the same run. Composer files clear after the run starts and are never saved with the workflow.

The ChatGPT tab shows the Loop step and stays locked between turns. Pause the Loop in WebUI to release the tab after the current turn. Hover over the corner indicator or press **Tab** to reach its controls.

- Scroll up to read earlier messages while input stays locked. Choose **Follow latest** to return to the newest message and resume automatic scrolling.
- Choose **Manual input** to use the page directly. The Loop keeps running. Use the open lock in the corner to restore protection.

When you save a workflow, Bridge keeps a verified local copy of each uploaded file selected under **Workflow files**, and keeps ChatGPT Library references by ID. Reopening the workflow restores those selections. Turn on **Verify files before starting** for a separate local preflight check. It is off by default. Bridge still stops if a required cached file cannot be read or if ChatGPT does not show all requested attachments and Library mentions before sending.

The 50-turn default includes the first turn. New configurations allow one consecutive error, five completed turns without verified progress, and 60 minutes. The turn ceiling can be set from 1 to 500. Set either progress or time to zero to disable that limit. A continuation uses the same verified conversation until a configured rollover.

Bridge appends an exact completion marker and optional custom markers to the model instructions. The built-in marker must appear as the final standalone line in a completed answer. Custom markers must appear on standalone unformatted lines outside fenced code. When multiple custom rules match, the first configured rule wins. Actions can continue, mark the task complete, report a blocker, save a checkpoint, or request a fresh chat. Bridge records the decision and the affected chat in **History**.

Configure a checkpoint to measure progress through a deliverable. A verified file with a previously unseen fingerprint resets the no-progress counter. ZIP fingerprints ignore packaging changes such as timestamps, entry order and compression. With no checkpoint selected, an enabled counter counts completed turns without measurable evidence. ChatGPT's completion marker reports the model's assessment of the task.

### Rollover and checkpoints

At the top of **Rollover**, set **Maximum new chats** to **Off**, **Limit**, or **Unlimited**. This setting applies to every rollover trigger, including custom signals. Below it, choose **Continue automatically in a new chat** to recover from ChatGPT's conversation length limit, or set **Completed turns per chat** to open a fresh chat after that many completed Loop turns while work remains. The banner shows completed turns in this chat separately from the Loop turn number, which counts across chats. **Unlimited** under **Completed turns per chat** leaves rollover to the other triggers.

![Loop rollover settings showing 20 completed turns per chat and unlimited total turns and rollovers](../assets/codex-webui-rollover.png)

Bridge makes the replacement tab active in its Chrome window. Choose the initiating prompt or provide an opener template. Templates can insert `{{originalPrompt}}`, `{{previousSessionId}}` and `{{checkpointName}}`. Preview the opener and files before the run. Bridge retains the original attachment identities and can add a verified checkpoint. The old conversation remains available for separate messages. Choose **Open continuation** there to reach the current chat, where you can pause, edit or stop the Loop.

Choose a literal filename, a glob using `*` and `?`, or the sole eligible file in the newest completed turn with a match. Under **Checkpoint in the new chat**, select **Attach latest checkpoint (stop if missing)** to require the matching file as an attachment in the new chat. Rollover stops before opening the chat if Bridge cannot verify that file. **Attach latest checkpoint (continue if missing)** allows rollover when there is no match. Ambiguous or invalid matches stop rollover in either mode.

**Preview rollover** shows the opener, expected files, and whether the current selection would stop rollover. **Test file matching** checks the selected chat's history without downloading files. A checkpoint can be saved on a signal, every N completed turns, or during rollover. Checkpoint history shows the saved name, byte count and digest.

With checkpoints enabled, each prompt includes your filename rule. Bridge asks for a fresh download when a snapshot is due and before a planned change of chat that requires a checkpoint. If a checked file has the wrong name, the banner shows the expected rule and the names Bridge found. The next scheduled prompt asks ChatGPT to correct the mismatch. This uses a normal Loop turn.

For progress checks and scheduled snapshots, Bridge checks the completed reply in chat history if the page did not expose a matching download. If ChatGPT returns 404 for the download link or file bytes of a verified generated file, Bridge retries the same message and file three times, waiting 2, 5 and 10 seconds. If the file is still unavailable, Bridge checks earlier completed replies on the same branch for the exact same file path, newest first. It stops at a different matching file, an ambiguous selection or another download error. The saved checkpoint identifies the reply that supplied the bytes.

If rollover stops after a completed reply because the required file is missing, **Continue in this chat** prepares a draft asking for a fresh file under the same rule. **Continue in new chat…** checks the source again. If no filename matches and the last Loop reply is still the latest reply with exactly one eligible file, you can confirm that file for this transfer only. Bridge checks its identity and verifies its bytes before opening the draft. Saved rules stay unchanged. A 404 on a matching file allows another download attempt and never selects a different archive.

Bridge reads the file and checks ZIP metadata when it tracks progress or saves a checkpoint. Turn on **Enforce ZIP limits for checkpoints** to apply the server's `ZIP_MAX_ENTRIES` and `ZIP_MAX_UNCOMPRESSED_SIZE` settings, which default to 5,000 entries and 500 MiB. This option is off by default. Checkpoints have a separate 100 MiB limit on the file as stored. Workflows that extract or apply ZIPs use their own validation limits.

If a checkpoint shares a starting file’s name, Bridge uses the starting file once when the verified bytes match. Different bytes stop rollover before tab creation. A template that renders an empty opener also stops rollover.

To verify a file from imported history, keep the selected chat open in a connected Chrome tab. If several connected tabs show that chat, select the intended tab in WebUI before verifying.

The attachment picker opens on **Cached files**. Search by file or chat name to reuse Bridge uploads, packages for the current project, and attachments Bridge already saved from other conversations. Selecting a cached file does not require the original chat to be open.

While ChatGPT uploads files, the composer shows how many are ready. Large uploads get a longer confirmation window. If ChatGPT does not confirm the upload, Bridge stops before sending and shows the upload error.

Select **Current chat** for eligible earlier uploads in the connected ChatGPT tab. A fresh composer can list these uploads without importing the conversation. Keep the source conversation open while selecting an uncached file so Bridge can verify and save it.

Open **ChatGPT Library** to search the connected account's files. Select the files and choose **Attach references** to reuse them without another upload. Under **Paste a link or import a copy**, you can paste a file link from Library or Space, a ChatGPT `@` file mention, or a `chatgpt-library-file://` link and file name, then choose **Use reference**. To keep a local copy, download the file and choose **Import downloaded files**. References and imported copies are both selectable later under **Cached files**.

Open **Details**, then choose **Edit run** in the **Run history** header to change the total turn limit, completed turns per chat, or maximum new chats for a running Loop. You can add an instruction for the next new turn or all remaining turns, including a rollover opener. Each saved edit records the earliest turn it can affect. Bridge applies the new limits before another turn, keeps the accumulated counts, and resends an identical message when a technical retry is required. The current turn can still finish the task.

Choose **Pause Loop** to let the current turn finish and hold the next step, including a retry or rollover. Choose **Keep Loop running** to withdraw the request while the current turn is active, or **Resume Loop** once it has paused. The Loop time budget is suspended while fully paused. **Details → Stop Loop** ends the run and interrupts its active turn.

Reloading the page or restarting the WebUI launcher leaves the run on Bridge. The page reconnects and restores the selected chat on reload. Restarting Bridge keeps a fully paused Loop on pause. Choose **Resume Loop** in the current chat to run its saved next step. A pause requested while a turn is still running takes effect only once that turn settles.

If the browser also restarted, reopen the original ChatGPT conversation in a connected tab. WebUI checks its history for the interrupted turn, even if the tab ID changed. You can also choose **Refresh history**. Bridge matches the submitted message to its verified final reply and counts it once. It applies the Loop’s completion rules and limits before offering to continue.

After a verified reply or a restart between turns, **Continue in this chat** prepares a draft for the next turn of the same run. Review the draft and press **Continue Loop** to send. If a browser action may still be pending, check the conversation and **Details** before sending another prompt.

The Loop banner shows the primary action by name when it fits. The arrow beside it and **More** on narrow panels both open the full list of actions. When both destinations are available, **Continue in this chat** appears before **Continue in new chat…**.

### Recover a message

For an unsuccessful local prompt outlined in red, **Retry** sends the original request in the same conversation with its saved model, effort, and attachments. If delivery of an ordinary prompt was uncertain, verify the conversation before confirming the retry. If a Loop stopped because it needed a tab, **Continue Loop** lets you choose one and starts a fresh Loop in the same sidebar chat with the saved prompt, rules, and attachments. This action is available when Bridge has proof the prompt never reached ChatGPT. **Remove** hides the unsuccessful attempt from the local transcript. Messages confirmed in ChatGPT remain in the conversation.

If a Loop completed a turn and stopped while opening its next tab, WebUI checks the original conversation for updated files when the matching tab is available. **Continue in this chat** prepares a draft for the next turn of the saved Loop. Review the draft and choose **Continue Loop** to send it. If the chat has reached its turn limit, this choice starts a fresh interval in the same chat. For example, with a limit of 20, the next automatic switch based on that limit happens after 20 more completed turns. The overall Loop count, other limits and explicit rollover signals still apply. Bridge does not repeat an unconfirmed tab launch.

**Resume in new chat** creates a titled continuation and prepares the prompt and any retained files for review before you start the Loop.

![ChatGPT tab chooser with a selected tab and options to continue or open a new tab](../assets/codex-webui-tab-picker.png)

See [troubleshooting](TROUBLESHOOTING.md) for connection and artifact problems, or the [JSON-RPC reference](../developer/APP_SERVER.md) if you are integrating a client.
