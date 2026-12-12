# ChatGPT Files, Artifacts, and Code DOM Specification

Status: implementation-oriented companion to `CHATGPT_DOM_PARSER.md`.

## 1. Scope

This document covers:

- opening the attachment menu;
- uploading one or multiple input files;
- pre-submit upload readiness;
- binding attachments to the new user turn;
- generated files and archives;
- preview dialogs and download controls;
- browser-download capture and safe cleanup;
- code blocks that coexist with artifacts;
- delayed artifact completion after answer text has finished.

## 2. General safety rules

1. File identity must be scoped to one request and one assistant turn.
2. A filename mentioned in prose or source code is not an artifact.
3. A generic button state such as `open` or `closed` is not an artifact lifecycle.
4. Multiple ambiguous artifact actions fail closed.
5. Browser download cleanup may remove only the exact file registered by the current capture.
6. ZIP identity is ultimately validated from bytes, not only from a label or MIME hint.

## 3. Input attachment discovery

Use the general-purpose file input inside the active composer. Other mounted forms and the active composer's camera and media inputs may appear earlier in document order. The extension sets the files on the composer input and dispatches the input and change events that start ChatGPT's upload flow.

Attachment readiness requires evidence that each requested file has mounted in the composer and no longer has an active upload or error state. The extension observes the composer and gives a stalled upload one final two-second observation window. Send may become enabled only after prompt text is entered. The server budgets upload confirmation by the total bytes in the upload stage, excluding native Library mentions. If the final check cannot verify upload completion, the request stops before submission. After interruption, ready file cards can confirm an upload against its before-upload observation or its persisted success receipt. A missing card permits one retry only when the exact background effect record proves the upload was never dispatched and the composer is idle and empty. Do not infer the number of files from the number of visible remove buttons because grouped attachments and previews can add unrelated controls.

ChatGPT can show a filename before mounting the upload progress indicator. The observer requires 1.5 seconds of readiness for this initial state. Once it has seen progress, it confirms that all requested files stay ready for 400 ms. A returning indicator or a missing filename resets this check within the original upload. When only plain text is available, each full filename line can account for one file.

ChatGPT can add a duplicate number to an uploaded filename, such as changing `archive.zip` to `archive(3).zip`. The upload observer and pre-send check match visible file-card preview labels against the snapshot taken before the current upload. Exact names take priority, and each card counts toward one requested file. Numbered names require a snapshot from the same execution so they do not prove an upload across a page reload.

For Library mentions, the extension waits for the composer text, exact Library and file IDs, and an enabled Send control. A modal prevents the click. Ordinary and passive prompts get one extra five-second check of the same request, conversation, draft, attachments and control. The extension verifies them again at the click boundary. After Send, one additional read of an exact new user turn can confirm a late acknowledgement. A remaining draft alone provides no proof that an unacknowledged Send did not execute.

A pre-submit attachment record should include:

- expected filename;
- visible filename;
- size text when available;
- MIME/extension hint;
- upload state;
- stable structural fingerprint;
- insertion order.

## 4. Binding attachments to a user turn

Record attachment state before Send. After submission, bind only attachments shown in the newly anchored user turn. Existing attachment cards elsewhere in the conversation are not part of the current request.

The request must not continue if an expected attachment disappears before the user turn is created or if an error state appears.

## 5. Generated artifact discovery

A generated artifact may appear as:

- a direct anchor;
- a button that initiates a browser download;
- a button that opens a preview;
- a file card with a later download action;
- an extensionless action label for a complete project/archive;
- a lifecycle card that changes from generating to ready or failed.

Artifact records include:

- scoped artifact ID;
- display name and inferred filename;
- URL or preview identity when available;
- lifecycle phase;
- materialization method;
- MIME/format hints;
- exact assistant-turn key;
- evidence used for identity.

## 6. Avoiding false artifacts

Do not create an artifact from:

- a filename in a paragraph;
- a filename inside inline or fenced code;
- a reasoning/progress control whose surrounding `cot-v5` text mentions a filename or archive;
- a code-block Run/Copy control;
- a navigation link, including ChatGPT Library and Space file preview pages;
- a button whose only signal is `data-state="closed"`;
- a generic action when several generic actions are present;
- a preview whose title does not match the expected artifact identity.

Artifact and ZIP identity must come from the action itself, stable file/artifact
metadata, a materializable URL, or a verified preview. Ambient block text is
diagnostic context only and must never make an unrelated control ZIP-like.

A defensive artifact record with no lifecycle evidence and no materializable URL/action must not block response completion.

## 7. Required ZIP resolution

A required ZIP may be accepted from:

1. explicit `.zip` filename or ZIP MIME metadata;
2. an artifact action whose own title clearly identifies an archive;
3. one extensionless ready action scoped to the completed assistant turn, followed by byte-level ZIP validation.

The third case supports interfaces that label the action semantically rather than exposing a filename. A clearly named non-ZIP action and multiple generic actions remain insufficient.

Ambient prose mentioning another file does not disqualify an otherwise unique project-download action because artifact identity is taken from the action itself, not the surrounding answer text.

## 8. Preview handling

A preview shell may become visible before its content or download control is ready. Re-read the same identity-bound preview until:

- the title/filename is available;
- loaders are gone;
- a usable download control is enabled;
- text viewers have mounted their content node when required.

For table/CSV viewers, a proven preview identity and usable toolbar download action are sufficient. For CodeMirror-style text viewers, wait for the actual code/content node.

If a preview opens for a different file, close it and return an identity mismatch immediately. Do not perform a second blind click.

## 9. Materialization race

A resource row can pair a named preview with a download button revealed by keyboard focus. The exact filename in the row's title and preview control identifies the download button within the originating assistant turn. This also covers files represented by the preview card alone. Activate the direct download only once the button is usable.

Some generated file cards display a plain **Download** button whose source names an interpreter file under `/mnt/data`. Resolve that file through the same conversation and final assistant message as the button. Use the same-origin interpreter download request and verify the returned file name before reading the bytes. A proven card reference takes this path without activating the button. Other download controls use the existing browser capture paths.

The Estuary download URL may provide the exact filename in `fn` or identify the file with a signed opaque ID. For an opaque ID, require the exact filename in the byte response's `Content-Disposition` header before streaming the file.

Imported artifact cards use `artifact.history.read` with the exact conversation, assistant message and sandbox reference. The connected tab reads that conversation through its signed-in session and stays on its current page. The command can run during an active request and returns only the verified file bytes through the artifact transfer protocol.

Imported user attachments use the same command with the original user message, attachment position, name and available size. The extension resolves the upload ID from that exact message, requests a download scoped to the conversation and verifies the returned same-origin content URL identifies that upload. The upload ID and signed URL remain in the browser.

Page URL/blob extraction and `chrome.downloads` capture may race. An exact HTTPS download anchor must be started by the background service worker through `chrome.downloads.download` and bound to the existing capture ID; clicking that anchor in the content page is forbidden because it can navigate the ChatGPT tab to a signed attachment URL and destroy the command lifecycle. Button-only and preview actions remain scoped DOM clicks.

- If no Chrome download has bound to the capture, a successful page result may finish materialization.
- Once Chrome has assigned a concrete download ID, that download becomes authoritative.
- A bound Chrome download must be allowed to finish, imported, and safely removed even if a page URL/blob path completed first.
- If the page path fails after the Chrome download has started, use the Chrome download as the recovery path.
- After the content document has reloaded, a terminal Chrome capture settles the pending artifact command even if the answer DOM does not change again.

Unused unbound captures are cancelled. Bound captures are never abandoned merely because another source returned bytes first.

## 10. Safe browser-download cleanup

Deletion is allowed only for a file proven to belong to the current capture. Verify:

- capture ID;
- Chrome download ID;
- absolute path inside the configured download directory;
- expected effective filename, including a browser-added collision suffix;
- start and completion timestamps;
- creation time, with a conservative fallback only when necessary;
- size;
- inode and device;
- absence of a symbolic link;
- unchanged metadata between import and deletion.

After deletion, perform `lstat` on the exact path. At the end of the E2E run, verify every removed source path again. Never search broadly by wildcard and never delete old files from a previous run.

If any safety check is ambiguous, leave the file untouched, record `source_cleanup_skipped`, and fail the scenario explicitly.

## 11. Artifact timing and completion

Final answer text may stabilize before a generated file is ready. Text completion and artifact completion use separate budgets.

The response remains active while a genuine artifact lifecycle is generating. Ready and failed artifacts are terminal. A candidate with no lifecycle evidence and no materialization path cannot keep the turn alive indefinitely.

Artifact action discovery uses bounded backoff and a hard post-generation limit. Materialization uses its own bounded timeout. The general turn watcher remains progress-based and does not impose a short fixed total duration on legitimate long-running ChatGPT work.

## 12. Code blocks near artifacts

Inline code is a `<code>` element outside `<pre>`. A fenced block is normally `<pre><code>` or an equivalent code viewer. Tool output and file-preview code are separate categories and must not be merged into the final Markdown answer.

Code-block controls may resemble artifact actions. Their structural scope, neighbouring `<pre>`, and known code-toolbar semantics must exclude them from artifact discovery.

Language detection and Markdown reconstruction are specified in `CHATGPT_DOM_PARSER.md`.

## 13. Multiple artifacts

When several artifacts are present:

- preserve their assistant-turn order;
- assign independent identities;
- materialize each one separately;
- do not replace separate downloadable files with one synthetic combined file;
- do not use one preview title as an alias for another artifact;
- record one cleanup audit per browser download.

An archive plus its source files are distinct artifacts unless the prompt explicitly requests only the archive.

## 14. Recovery

Recovery scans recent assistant turns and artifact-bearing final-message nodes. It may recover direct links, preview actions, and browser-download buttons, but it must retain the same identity and cleanup guarantees as live materialization.

A recovered artifact is associated with its original turn and imported into the bridge artifact store before project apply or user download.

## 15. Diagnostics

For artifact scenarios, retain:

- normalized artifact snapshots;
- lifecycle transitions;
- action candidate scores;
- preview identity/readiness observations;
- materialization source and timing;
- browser download ID/path metadata;
- cleanup audit and final absence verification;
- byte-level ZIP validation errors.

Diagnostics must not contain unrestricted scans of the user's Downloads directory.

## 16. E2E coverage

Independent real-browser scenarios cover:

- multiple generated files;
- one ZIP artifact;
- grouped artifact aliases;
- project package creation and second-turn modification;
- extensionless archive actions;
- preview materialization;
- browser-download cleanup;
- project context reuse;
- project flow without optional context files.

The artifact scenarios are the authoritative test for Downloads cleanup. Text-only parser and model-picker scenarios do not create download cleanup audits.
