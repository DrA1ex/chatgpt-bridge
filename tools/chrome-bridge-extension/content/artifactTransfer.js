// Generated artifact interaction module extracted from the extension content runtime.
// Loaded as a classic MV3 content script before content.js.
(() => {
  'use strict';

  function createArtifactTransfer(deps = {}) {
    const {
      CONFIG,
      DOM_PARSER,
      EXTENSION_API,
      armPageArtifactCapture,
      artifactActionSelector = 'button, [role="button"], a[href]',
      artifactFileName,
      artifactLocatorMeta,
      closeArtifactPreview,
      closeVisibleArtifactPreviewsBeforeAction,
      collectArtifactsFromNode,
      delay,
      diagnostic,
      enqueueArtifactAction,
      extensionRequest,
      findTurnByKey,
      getFinalAssistantNode,
      getActiveRequest,
      getExtensionPort,
      guessMime,
      guessNameFromUrl,
      isBrowserOnlyArtifactUrl,
      isCurrentPageNavigationUrl,
      isExcludedArtifactAction,
      isUsableButton,
      isVisible,
      materializeArtifactPreview,
      normalizeComparable,
      queryAllWithSelf,
      resourceRowDownloadName,
      runObservedRequestEffect,
      send,
      sendArtifactProgress = send,
      visibleArtifactPreviewContainers,
      waitForLateArtifactPreview,
    } = deps;

    if (typeof isBrowserOnlyArtifactUrl !== 'function') {
      throw new TypeError('ChatGptArtifactTransfer requires isBrowserOnlyArtifactUrl(deps)');
    }
    if (typeof isCurrentPageNavigationUrl !== 'function') {
      throw new TypeError('ChatGptArtifactTransfer requires isCurrentPageNavigationUrl(deps)');
    }

    function checkFileRateLimit(rateLimit) {
      if (!rateLimit) return;
      throw Object.assign(new Error(`ChatGPT paused file downloads. Retry after ${new Date(rateLimit.retryAt).toISOString()}.`), {
        code: 'CHATGPT_RATE_LIMIT', evidence: { rateLimit },
      });
    }

    function missingHistoryFile() {
      return Object.assign(new Error('ChatGPT has no download for this file in the selected message.'), {
        code: 'HISTORY_FILE_NOT_FOUND',
      });
    }

    async function handleArtifactFetch(payload) {
      const artifact = { ...(payload.artifact || {}) };
      if (globalThis.ChatGptArtifactImage.isImageArtifact(artifact)) artifact.kind = 'image';
      const commandId = payload.commandId;
      const signal = payload.signal || null;
      try {
        if (payload.type === 'artifact.history.read') {
          checkArtifactSize(artifact.size);
          const { sessionId, messageId, attachmentIndex, uploadIdentity } = artifact.historySource || {};
          const uploaded = Number.isInteger(attachmentIndex);
          const reconciliation = globalThis.ChatGptConversationReconciliation;
          const resolved = uploaded
            ? await reconciliation.readUploadedFile({ conversationId: sessionId, userMessageId: messageId,
              fileName: artifact.name, fileSize: artifact.size, attachmentIndex, uploadIdentity,
            }, { signal })
            : await reconciliation.readGeneratedFile(messageId, artifact.name, {
              history: { conversationId: sessionId, reference: artifact.url }, signal,
            });
          checkFileRateLimit(resolved.rateLimit);
          if (resolved.reason === 'upload_identity_changed') {
            throw Object.assign(new Error('The historical attachment changed. Refresh the chat and choose the file again.'), {
              code: 'UPLOAD_IDENTITY_CHANGED',
            });
          }
          if (!uploaded && resolved.fileReferenced === true && resolved.reason === 'http_404') {
            throw missingHistoryFile();
          }
          if (resolved.status !== 'available') {
            throw new Error(`ChatGPT could not provide this file (${resolved.reason || resolved.status})`);
          }
          const data = await fetchArtifactData(resolved.url, artifact, signal, {
            sameOrigin: true, uploaded, requireResponseName: resolved.requireResponseName,
          });
          if (data.name !== artifact.name) throw new Error('ChatGPT returned a different file name');
          await streamArtifactPayload(commandId, artifact, { ...data,
            captureSource: uploaded ? 'chatgpt-user-upload' : 'chatgpt-interpreter-file',
          }, signal);
          return;
        }
        const initialUrl = artifact.downloadUrl || artifact.url || artifact.src || '';
        if (artifact.kind === 'image') {
          diagnostic('image.artifact.materialization.started', {
            artifactId: artifact.id || '',
            name: artifact.name || '',
            mime: artifact.mime || '',
            sourceTurnKey: artifact.sourceTurnKey || '',
          });
        }
        const needsAction = ['action', 'canvas'].includes(artifact.kind)
          || (!initialUrl && artifact.kind === 'file')
          || isBrowserOnlyArtifactUrl(initialUrl)
          || isCurrentPageNavigationUrl(initialUrl);
        if (payload.type === 'artifact.image.read'
          && (artifact.kind !== 'image' || needsAction || !/^(?:https?:\/\/|blob:|data:image\/)/i.test(initialUrl))) {
          throw Object.assign(new Error('Image read requires a direct source without UI actions'), { code: 'ARTIFACT_IMAGE_SOURCE_INVALID' });
        }
        if (needsAction) {
          const request = getActiveRequest?.();
          const execute = (effect = {}) => enqueueArtifactAction(() => materializeArtifactAction(artifact, { ...effect, commandId }, signal));
          const materialized = request && typeof runObservedRequestEffect === 'function'
            ? await runObservedRequestEffect(request, 'artifact.materialize', execute, {
                write: true,
                retryPolicy: 'never',
                preconditions: {
                  conversationId: String(request.options?.sessionId || ''),
                  leaseId: String(request.leaseId || ''),
                  artifactCandidateId: String(artifact.id || ''),
                  sourceTurnKey: String(artifact.sourceTurnKey || ''),
                },
                result: (value) => ({
                  artifactCandidateId: String(artifact.id || ''),
                  captureSource: String(value?.captureSource || ''),
                  downloadId: value?.downloadId ?? null,
                }),
              })
            : await execute();
          await streamArtifactPayload(commandId, artifact, materialized, signal);
          if (artifact.kind === 'image') {
            diagnostic('image.artifact.materialized', {
              artifactId: artifact.id || '',
              name: materialized?.name || artifact.name || '',
              mime: materialized?.mime || artifact.mime || '',
              size: materialized?.size || 0,
              sourceTurnKey: artifact.sourceTurnKey || '',
              captureSource: materialized?.captureSource || '',
            });
          }
          return;
        }
        if (!initialUrl) throw new Error('Artifact has no downloadable URL or scoped download action');
        const materialized = await streamArtifactData(commandId, artifact, initialUrl, signal);
        if (artifact.kind === 'image') {
          diagnostic('image.artifact.materialized', {
            artifactId: artifact.id || '',
            name: materialized.name || '',
            mime: materialized.mime || '',
            size: materialized.size || 0,
            sourceTurnKey: artifact.sourceTurnKey || '',
            captureSource: materialized.captureSource || 'direct-fetch',
          });
        }
      } catch (err) {
        if (artifact.kind === 'image' && err.code !== 'CHATGPT_RATE_LIMIT') {
          err = Object.assign(new Error('Generated image materialization failed'), { code: err.code || 'ARTIFACT_MATERIALIZATION_FAILED' });
        }
        diagnostic('artifact.fetch.failed', { artifactId: artifact.id || '', name: artifact.name || '', message: err.message || String(err) });
        send({ type: 'command.error', commandId, code: err.code || 'ARTIFACT_MATERIALIZATION_FAILED', message: err.message || String(err),
          ...(err.evidence?.rateLimit ? { evidence: { rateLimit: err.evidence.rateLimit } } : {}) });
      }
    }
  
    async function cancelBackgroundDownloadCapture(captureId, reason = 'another capture path completed') {
      if (!captureId || !getExtensionPort()) return { captureId, cancelled: false, missing: true };
      return await extensionRequest('bridge.download.capture.cancel', { captureId, reason }, 5_000).catch(() => null);
    }
  
    async function releaseBackgroundDownloadCapture(captureId, reason = 'another capture path completed', graceMs = 1_800) {
      if (!captureId || !getExtensionPort()) return { captureId, cancelled: false, missing: true };
      return await extensionRequest('bridge.download.capture.release', { captureId, reason, graceMs }, Math.max(5_000, graceMs + 2_000)).catch(() => null);
    }
  
    function materializedBrowserDownload(download = {}, artifact = {}) {
      return {
        filePath: download.filename,
        filename: download.filename,
        name: download.name || artifact.name,
        mime: download.mime || artifact.mime,
        size: download.fileSize || download.bytesReceived || 0,
        downloadId: download.id,
        downloadUrl: download.url || download.finalUrl || '',
        browserDownloadStartTime: download.startTime || '',
        browserDownloadEndTime: download.endTime || '',
        browserCaptureStartedAt: download.captureStartedAt || 0,
        browserCapturedAt: download.capturedAt || 0,
        browserExpectedNames: Array.isArray(download.expectedNames) ? download.expectedNames : [],
        captureSource: 'chrome-downloads',
      };
    }
  
    async function materializePageArtifactCandidate(candidate, artifact) {
      if (candidate?.blob instanceof Blob) {
        const buffer = await candidate.blob.arrayBuffer();
        return {
          name: candidate.downloadName || artifact.name || 'artifact',
          mime: candidate.mime || candidate.blob.type || artifact.mime || 'application/octet-stream',
          size: candidate.blob.size || buffer.byteLength,
          bytes: validateArtifactBytes(new Uint8Array(buffer), {
            ...artifact,
            name: candidate.downloadName || artifact.name,
            mime: candidate.mime || candidate.blob.type || artifact.mime,
          }, candidate.url || ''),
          captureSource: 'page-blob',
          downloadUrl: candidate.url || '',
        };
      }
      const url = String(candidate?.url || '');
      if (!url) throw new Error('Page artifact capture did not expose Blob data or URL');
      const data = await fetchArtifactData(url, {
        ...artifact,
        name: candidate.downloadName || artifact.name,
        mime: candidate.mime || artifact.mime,
      });
      return { ...data, captureSource: 'page-url', downloadUrl: url };
    }
  
    async function materializeArtifactAction(artifact, effect = {}, signal = null) {
      const initialSourceRoot = artifactSourceRoot(artifact) || document.body;
      const before = new Map(collectArtifactsFromNode(initialSourceRoot, { turnKey: artifact.sourceTurnKey || '' })
        .map((item) => [item.id, item.downloadUrl || item.url || item.src || '']));
      const timeoutMs = Math.min(60_000, Math.max(15_000, Number(CONFIG.artifactDownloadTimeoutMs) || 45_000));
      const startedAt = Date.now();
  
      // Finish any already-visible preview before resolving the next artifact.
      // This is a state wait, not a blind retry of the file action.
      await closeVisibleArtifactPreviewsBeforeAction(artifact);
      const containersBeforeAction = new Set(visibleArtifactPreviewContainers());
      const previewState = { preview: null };
  
      let pageCapture = null;
      let browserCapture = null;
      let browserDownloadPromise = null;
      let browserCaptureReleased = false;
  
      let rejectFatal = null;
      const materializationControl = {
        cancelled: false,
        fatal: new Promise((_, reject) => { rejectFatal = reject; }),
        async addExpectedNames(expectedNames = []) {
          const names = Array.from(expectedNames || []).filter(Boolean);
          if (!names.length) return;
          pageCapture?.addExpectedNames?.(names);
          if (browserCapture?.captureId && getExtensionPort()) {
            await extensionRequest('bridge.download.capture.add_expected_names', {
              captureId: browserCapture.captureId,
              expectedNames: names,
            }, 5_000).catch((err) => {
              diagnostic('artifact.download_capture.alias_update_failed', {
                artifactId: artifact.id || '',
                captureId: browserCapture.captureId,
                message: err.message || String(err),
              });
            });
          }
        },
      };
      const onAbort = () => {
        materializationControl.cancelled = true;
        const error = new Error(String(signal?.reason || 'Artifact command cancelled'));
        error.name = 'AbortError';
        rejectFatal?.(error);
        pageCapture?.cancel?.('artifact command cancelled');
        void cancelBackgroundDownloadCapture(browserCapture?.captureId, 'artifact command cancelled');
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener?.('abort', onAbort, { once: true });
  
      const addAttempt = (attempts, source, promise) => {
        attempts.push(Promise.resolve(promise).catch((err) => {
          diagnostic('artifact.materialization_path.failed', {
            artifactId: artifact.id || '',
            name: artifact.name || artifact.fileName || '',
            source,
            elapsedMs: Date.now() - startedAt,
            fatal: Boolean(err?.artifactFatal),
            message: err?.message || String(err),
          });
          if (err?.artifactFatal) rejectFatal?.(err);
          throw err;
        }));
      };
  
      try {
        const actionWaitMs = Math.min(20_000, Math.max(8_000, Math.floor(timeoutMs * 0.45)));
        const actionStartedAt = Date.now();
        diagnostic('artifact.action.wait.started', {
          artifactId: artifact.id || '',
          expectedName: artifact.name || artifact.fileName || '',
          expectedActionLabel: artifact.actionLabel || artifact.text || '',
          sourceTurnKey: artifact.sourceTurnKey || '',
          timeoutMs: actionWaitMs,
        });
        let backoffMs = 100;
        let lastError = null;
        let resolvedAction = null;
  
        while (Date.now() - actionStartedAt < actionWaitMs) {
          if (materializationControl.cancelled) throw new Error('Artifact action wait cancelled');
          try {
            resolvedAction = findArtifactActionButton(artifact, { withResolution: true });
            if (resolvedAction && isUsableButton(resolvedAction.element)) break;
            lastError = new Error(resolvedAction?.reason || 'exact artifact action is not currently usable');
          } catch (err) {
            lastError = err;
          }
          await delay(backoffMs);
          backoffMs = Math.min(1_000, Math.ceil(backoffMs * 1.7));
        }
  
        if (!resolvedAction || !isUsableButton(resolvedAction.element)) {
          const error = new Error(`Exact artifact action did not become ready within ${actionWaitMs}ms for ${artifact.name || artifact.id || 'artifact'}${lastError ? `: ${lastError.message || lastError}` : ''}`);
          error.code = 'ARTIFACT_ACTION_NOT_READY';
          throw error;
        }
  
        diagnostic('artifact.action.resolved', {
          artifactId: artifact.id || '',
          expectedName: artifact.name || artifact.fileName || '',
          candidateName: resolvedAction.descriptor?.name || '',
          exactName: Boolean(resolvedAction.selection?.exactName),
          exactActionLabel: Boolean(resolvedAction.selection?.exactActionLabel),
          locatorIdentity: Boolean(resolvedAction.selection?.locatorIdentity),
          score: resolvedAction.selection?.score || 0,
          selectorHintMatched: Boolean(resolvedAction.descriptor?.selectorMatched),
          waitedMs: Date.now() - actionStartedAt,
        });

        diagnostic('artifact.action.ready', {
          artifactId: artifact.id || '',
          expectedName: artifact.name || artifact.fileName || '',
          candidateName: resolvedAction.descriptor?.name || '',
          candidateActionLabel: resolvedAction.descriptor?.actionLabel || '',
          waitedMs: Date.now() - actionStartedAt,
        });

        const action = resolvedAction.element;
        const fileName = artifact.name || artifact.fileName;
        const ariaLabel = action.getAttribute?.('aria-label')?.trim();
        const namedDownload = action.matches?.('button, [role="link"]')
          && (ariaLabel === `Download ${fileName}` || ariaLabel === `Скачать ${fileName}`);
        const openName = action.matches?.('[role="link"]') && DOM_PARSER.namedGeneratedFileOpen?.(ariaLabel);
        const readOnlyOpen = artifact.generatedFileOpen === true || Boolean(openName);
        const legacyDownload = action.matches?.('button:not([aria-label])')
          && /^(?:Download|Скачать)$/i.test(resolvedAction.descriptor?.actionLabel?.trim());
        const layoutDownload = action.matches?.('[data-d-component="card"] > button[data-d-component="button"]')
          && /^(?:download|скачать)(?:\s|$)/iu.test(resolvedAction.descriptor?.actionLabel);
        if (fileName && resolvedAction.selection?.exactName && !artifact.nativeResourceRow
          && (namedDownload || legacyDownload || layoutDownload || openName === fileName)) {
          const currentRoot = artifactSourceRoot(artifact);
          const message = currentRoot ? getFinalAssistantNode?.(currentRoot) : null;
          const messageId = message?.contains?.(action)
            && (message.getAttribute('data-message-id') || message.getAttribute('data-response-body'));
          const generated = messageId && await globalThis.ChatGptConversationReconciliation?.readGeneratedFile(
            messageId, fileName, { signal },
          );
          checkFileRateLimit(generated?.rateLimit);
          if (generated) diagnostic('artifact.interpreter_file.lookup', { artifactId: artifact.id, status: generated.status, reason: generated.reason });
          if (generated?.fileReferenced) {
            if (generated.status !== 'available') throw new Error(`ChatGPT could not provide this generated file (${generated.reason})`);
            const data = await fetchArtifactData(generated.url, { ...artifact, name: fileName }, signal, {
              sameOrigin: true, requireResponseName: generated.requireResponseName,
            });
            return { ...data, captureSource: 'chatgpt-interpreter-file' };
          }
          if (materializationControl.cancelled) throw new Error('Artifact command cancelled');
        }

        if (readOnlyOpen) {
          throw Object.assign(new Error('The assistant message did not verify this generated file'), {
            code: 'ARTIFACT_GENERATED_REFERENCE_UNVERIFIED',
          });
        }

        // Resolve the exact action first. Capture channels are armed only after
        // the button is proven ready, immediately before the click/navigation,
        // so readiness and download timeouts cannot be confused.
        try {
          pageCapture = await armPageArtifactCapture(artifact, timeoutMs);
          diagnostic('artifact.page_capture.armed', { artifactId: artifact.id, captureId: pageCapture.captureId, timeoutMs });
        } catch (err) {
          diagnostic('artifact.page_capture.unavailable', { artifactId: artifact.id, message: err.message || String(err) });
        }

        if (getExtensionPort()) {
          try {
            browserCapture = await extensionRequest('bridge.download.capture.begin', {
              timeoutMs,
              expectedName: artifact.name || artifact.fileName || '',
              effectId: String(effect.effectId || ''),
              commandId: String(effect.commandId || ''),
              artifactCandidateId: String(artifact.id || ''),
              artifactRequirementId: String(artifact.requirementId || ''),
              artifact: {
                id: artifact.id,
                name: artifact.name,
                kind: artifact.kind,
                text: artifact.text,
                actionLabel: artifact.actionLabel,
                sourceTurnKey: artifact.sourceTurnKey || '',
              },
            }, 5_000);
            diagnostic('artifact.download_capture.armed', { artifactId: artifact.id, captureId: browserCapture.captureId, timeoutMs });
          } catch (err) {
            diagnostic('artifact.download_capture.unavailable', { artifactId: artifact.id, message: err.message || String(err) });
          }
        }

        const refreshedAction = findArtifactActionButton(artifact, { withResolution: true });
        if (!refreshedAction || !isUsableButton(refreshedAction.element)) {
          const error = new Error(`Exact artifact action became unavailable before download start for ${artifact.name || artifact.id || 'artifact'}`);
          error.code = 'ARTIFACT_ACTION_NOT_READY';
          throw error;
        }
        resolvedAction = refreshedAction;

        const attempts = [];
        if (browserCapture?.captureId) {
          browserDownloadPromise = extensionRequest(
            'bridge.download.capture.wait',
            { captureId: browserCapture.captureId, timeoutMs },
            timeoutMs + 2_000,
          ).then((download) => materializedBrowserDownload(download, artifact));
          addAttempt(attempts, 'chrome-downloads', browserDownloadPromise);
        }

        const actionAnchor = resolvedAction.element.matches?.('a[href]')
          ? resolvedAction.element
          : resolvedAction.element.closest?.('a[href]');
        const rawActionUrl = actionAnchor?.href || actionAnchor?.getAttribute?.('href') || '';
        let actionUrl = '';
        try { actionUrl = rawActionUrl ? new URL(rawActionUrl, location.href).href : ''; } catch {}
        if (browserCapture?.captureId && getExtensionPort()) {
          try {
            await extensionRequest('bridge.download.capture.activate', { captureId: browserCapture.captureId }, 5_000);
            diagnostic('artifact.download_capture.action_activated', {
              artifactId: artifact.id || '',
              captureId: browserCapture.captureId,
              sourceTurnKey: artifact.sourceTurnKey || '',
            });
          } catch (err) {
            diagnostic('artifact.download_capture.activation_failed', {
              artifactId: artifact.id || '',
              captureId: browserCapture.captureId,
              message: err.message || String(err),
            });
            await cancelBackgroundDownloadCapture(browserCapture.captureId, 'action activation failed');
            browserCapture = null;
            browserDownloadPromise = null;
          }
        }
        const startWithoutNavigation = Boolean(
          browserCapture?.captureId
          && /^https:\/\//i.test(actionUrl)
          && !isCurrentPageNavigationUrl(actionUrl),
        );
        if (startWithoutNavigation) {
          await extensionRequest('bridge.download.capture.start', {
            captureId: browserCapture.captureId,
            url: actionUrl,
          }, 5_000);
          diagnostic('artifact.action.background_download_started', {
            artifactId: artifact.id || '',
            expectedName: artifact.name || artifact.fileName || '',
            candidateName: resolvedAction.descriptor?.name || '',
            actionUrl,
            sourceTurnKey: artifact.sourceTurnKey || '',
            waitedMs: Date.now() - actionStartedAt,
          });
          diagnostic('artifact.download.started', {
            artifactId: artifact.id || '',
            expectedName: artifact.name || artifact.fileName || '',
            source: 'background-url',
            timeoutMs,
          });
        } else {
          resolvedAction.element.click();
          diagnostic('artifact.action.clicked', {
            artifactId: artifact.id || '',
            expectedName: artifact.name || artifact.fileName || '',
            candidateName: resolvedAction.descriptor?.name || '',
            sourceTurnKey: artifact.sourceTurnKey || '',
            waitedMs: Date.now() - actionStartedAt,
          });
          diagnostic('artifact.download.started', {
            artifactId: artifact.id || '',
            expectedName: artifact.name || artifact.fileName || '',
            source: 'action-click',
            timeoutMs,
          });
        }

        addAttempt(attempts, 'preview', materializeArtifactPreview(
          artifact,
          containersBeforeAction,
          materializationControl,
          previewState,
        ));
        if (pageCapture) {
          addAttempt(attempts, 'page-capture', pageCapture.wait.then((candidate) => materializePageArtifactCandidate(candidate, artifact)));
        }
        addAttempt(attempts, 'dom-url', waitForMaterializedArtifactData(
          artifact,
          before,
          initialSourceRoot,
          Math.min(15_000, timeoutMs),
          materializationControl,
        ));
  
        let result = await Promise.race([
          Promise.any(attempts),
          materializationControl.fatal,
        ]);
  
        // A direct page/preview path can expose bytes before Chrome reports the
        // download started by the same click. Stop all remaining click paths,
        // then give the already-armed browser capture a short atomic grace
        // window. If a download has received a chrome.downloads id, it becomes
        // authoritative: only that path carries enough identity to import and
        // remove the exact source file from Downloads safely.
        if (result.captureSource !== 'chrome-downloads' && browserCapture?.captureId && browserDownloadPromise) {
          materializationControl.cancelled = true;
          const release = await releaseBackgroundDownloadCapture(
            browserCapture.captureId,
            `${result.captureSource || 'direct'} materialization completed`,
            1_800,
          );
          if (release?.bound) {
            diagnostic('artifact.download_capture.adopted', {
              artifactId: artifact.id || '',
              captureId: browserCapture.captureId,
              downloadId: release.item?.id ?? release.result?.id ?? null,
              directSource: result.captureSource || 'direct',
            });
            result = await browserDownloadPromise;
            browserCaptureReleased = true;
          } else {
            browserCaptureReleased = Boolean(release?.cancelled || release?.missing);
            diagnostic('artifact.download_capture.released_unbound', {
              artifactId: artifact.id || '',
              captureId: browserCapture.captureId,
              directSource: result.captureSource || 'direct',
              cancelled: Boolean(release?.cancelled),
            });
          }
        } else if (result.captureSource === 'chrome-downloads') {
          browserCaptureReleased = true;
        }
        diagnostic('artifact.materialized', {
          artifactId: artifact.id,
          expectedName: artifact.name || artifact.fileName || '',
          name: result.name || artifact.name || '',
          source: result.captureSource || 'dom',
          size: result.size || 0,
          elapsedMs: Date.now() - startedAt,
          hasFilePath: Boolean(result.filePath || result.filename),
          hasContent: Boolean(result.bytes?.length || result.contentBase64),
        });
  
        // A page URL capture can finish slightly before a text preview mounts.
        // Observe that narrow condition briefly, then move on; the next artifact
        // also closes any pre-existing preview before its own exact action click.
        const needsLatePreviewCleanup = DOM_PARSER.shouldWaitForLateArtifactPreview({
          artifact,
          result,
          previewObserved: Boolean(previewState.preview),
        });
        if (needsLatePreviewCleanup) {
          materializationControl.cancelled = true;
          pageCapture?.cancel?.('direct text artifact capture completed');
          const latePreview = await waitForLateArtifactPreview(artifact, containersBeforeAction, 5_000);
          if (latePreview) {
            previewState.preview = latePreview;
            await closeArtifactPreview(latePreview);
            previewState.preview = null;
          }
        }
        return result;
      } catch (err) {
        // A preview/DOM path may fail after the click even though Chrome has
        // already accepted the exact same download. Recover through the bound
        // chrome.downloads capture so the bridge can import and safely remove
        // the physical source instead of leaving an unowned file behind.
        if (!browserCaptureReleased && browserCapture?.captureId && browserDownloadPromise) {
          materializationControl.cancelled = true;
          const release = await releaseBackgroundDownloadCapture(
            browserCapture.captureId,
            'recovering bound download after materialization error',
            1_800,
          );
          if (release?.bound) {
            diagnostic('artifact.download_capture.recovered_after_error', {
              artifactId: artifact.id || '',
              captureId: browserCapture.captureId,
              downloadId: release.item?.id ?? release.result?.id ?? null,
              materializationError: err?.message || String(err),
            });
            browserCaptureReleased = true;
            return await browserDownloadPromise;
          }
          browserCaptureReleased = Boolean(release?.cancelled || release?.missing);
        }
        if (['ARTIFACT_GENERATED_REFERENCE_UNVERIFIED', 'CHATGPT_RATE_LIMIT'].includes(err?.code)) throw err;
        const messages = Array.isArray(err?.errors)
          ? err.errors.map((item) => item?.message || String(item))
          : [err?.message || String(err)];
        throw new Error(`Artifact materialization failed after ${Date.now() - startedAt}ms: ${messages.join('; ')}`);
      } finally {
        signal?.removeEventListener?.('abort', onAbort);
        materializationControl.cancelled = true;
        pageCapture?.cancel?.('materialization finished');
        if (!browserCaptureReleased) {
          const release = await releaseBackgroundDownloadCapture(browserCapture?.captureId, 'materialization finished', 1_000);
          if (release?.bound) {
            diagnostic('artifact.download_capture.bound_after_materialization', {
              artifactId: artifact.id || '',
              captureId: browserCapture?.captureId || '',
              downloadId: release.item?.id ?? release.result?.id ?? null,
            });
          }
        }
        await closeArtifactPreview(previewState.preview);
      }
    }
  
    function artifactSourceRoot(artifact) {
      if (!artifact?.sourceTurnKey) return null;
      return findTurnByKey(artifact.sourceTurnKey, artifact.sourceTurnIndex) || null;
    }
  
    async function waitForMaterializedArtifactData(artifact, before, root, timeoutMs = 20_000, control = null) {
      const started = Date.now();
      const desiredName = normalizeComparable(artifact.name || artifact.fileName || '');
      while (Date.now() - started < timeoutMs) {
        if (control?.cancelled) throw new Error('Artifact DOM materialization cancelled');
        await delay(250);
        if (control?.cancelled) throw new Error('Artifact DOM materialization cancelled');
        const currentRoot = artifactSourceRoot(artifact) || root;
        const candidates = collectArtifactsFromNode(currentRoot, { turnKey: artifact.sourceTurnKey || '' })
          .filter((item) => item.phase === 'READY' && (item.downloadUrl || item.url || item.src));
        const ranked = candidates
          .map((item) => {
            const url = item.downloadUrl || item.url || item.src || '';
            const oldUrl = before.get(item.id) || '';
            let score = url && url !== oldUrl ? 20 : 0;
            const candidateName = normalizeComparable(item.name || '');
            if (item.id === artifact.id) score += 100;
            if (desiredName && candidateName === desiredName) score += 80;
            else if (desiredName && (candidateName.includes(desiredName) || desiredName.includes(candidateName))) score += 30;
            return { item, score };
          })
          .filter((entry) => entry.score > 0)
          .sort((left, right) => right.score - left.score);
        if (!ranked.length) continue;
        const matched = ranked[0].item;
        const url = matched.downloadUrl || matched.url || matched.src || '';
        const data = await fetchArtifactData(url, { ...artifact, name: matched.name || artifact.name, mime: matched.mime || artifact.mime });
        return { ...data, captureSource: 'dom-url', downloadUrl: url };
      }
      throw new Error('Artifact action did not expose a readable URL in its assistant turn');
    }
  
    function artifactActionCandidateDescriptor(element, artifact, root, selectorMatched = false) {
      const locator = artifactLocatorMeta(element, root);
      const href = element?.href || element?.getAttribute?.('href') || '';
      const fileName = artifactFileName(element, root, href);
      const actionLabel = String(
        element?.getAttribute?.('aria-label')
        || element?.getAttribute?.('title')
        || element?.innerText
        || element?.textContent
        || '',
      ).trim();
      return {
        name: fileName,
        fileName,
        actionLabel,
        blockStart: locator.blockStart,
        blockEnd: locator.blockEnd,
        blockTestId: locator.blockTestId,
        actionOrdinal: locator.actionOrdinal,
        actionTag: locator.actionTag,
        actionRole: locator.actionRole,
        actionTestId: locator.actionTestId,
        actionAriaLabel: locator.actionAriaLabel,
        selectorMatched,
      };
    }
  
    function artifactActionCandidateScore(element, artifact, root, selectorMatched = false) {
      if (!element || !isVisible(element) || isExcludedArtifactAction(element)) return -Infinity;
      return DOM_PARSER.scoreArtifactActionCandidate(
        artifact,
        artifactActionCandidateDescriptor(element, artifact, root, selectorMatched),
      ).score;
    }
  
    function findArtifactResourceRowDownload(artifact, candidates, preview = null) {
      const name = String(artifact.name || artifact.fileName || '').trim();
      if (!artifact.sourceTurnKey || !name || (preview && !preview.matches?.('button[aria-label]'))) return null;
      const downloads = candidates.filter(({ element, scope }) => resourceRowDownloadName(element, scope, preview) === name);
      if (downloads.length > 1) throw new Error(`Multiple download buttons match ${name} in the original assistant turn`);
      const [download] = downloads;
      if (!download) return null;

      const { element, scope } = download;
      // ChatGPT reveals the file action on row hover or keyboard focus.
      if (!isVisible(element)) element.focus({ preventScroll: true });
      if (!isUsableButton(element)) return null;
      return {
        element,
        descriptor: artifactActionCandidateDescriptor(element, artifact, scope),
        selection: { exactName: true },
      };
    }

    function findArtifactActionButton(artifact, options = {}) {
      const root = artifactSourceRoot(artifact) || document.body;
      if (artifact.sourceTurnKey && root === document.body) {
        return options.withResolution ? { reason: 'the original assistant turn is unavailable' } : null;
      }

      const finalNode = root === document.body ? null : getFinalAssistantNode?.(root);
      const scopes = finalNode && !root.contains?.(finalNode) ? [root, finalNode] : [root];
  
      const hinted = new Set();
      if (artifact.selectorHint) {
        try {
          for (const scope of scopes) {
            for (const element of queryAllWithSelf(scope, artifact.selectorHint)) hinted.add(element);
          }
        } catch {
          // Dynamic selector hints can become invalid after React replacement.
        }
      }
  
      const candidates = scopes.flatMap((scope) => queryAllWithSelf(scope, artifactActionSelector)
        .filter((element) => !isExcludedArtifactAction(element))
        .map((element) => ({ element, scope })));
      if (artifact.actionRole === 'link') {
        const download = findArtifactResourceRowDownload(artifact, candidates);
        if (download) return options.withResolution ? download : download.element;
      }

      const entries = candidates
        .filter(({ element }) => isVisible(element))
        .filter(({ element }) => artifact.actionRole !== 'link'
          || element.getAttribute?.('role') === 'link' || element.matches?.('a[href]'))
        .map(({ element, scope }) => ({
          element,
          descriptor: artifactActionCandidateDescriptor(element, artifact, scope, hinted.has(element)),
        }));
      const selection = DOM_PARSER.selectArtifactActionCandidate(artifact, entries.map((entry) => entry.descriptor));
      if (!selection.ok) {
        if (selection.reason === 'artifact_action_identity_ambiguous') {
          throw new Error(`Artifact action is ambiguous for ${artifact.name || artifact.id || 'artifact'} (${selection.score} points)`);
        }
        return options.withResolution ? { reason: 'the original assistant turn has no matching visible download control' } : null;
      }
      const selected = entries[selection.index];
      if (!selected?.element) return null;
      const download = findArtifactResourceRowDownload(artifact, candidates, selected.element);
      if (download) return options.withResolution ? download : download.element;
      return options.withResolution
        ? { element: selected.element, descriptor: selected.descriptor, selection }
        : selected.element;
    }
  
    async function streamArtifactData(commandId, artifact, url, signal = null) {
      const data = await fetchArtifactData(url, artifact, signal);
      return await streamArtifactPayload(commandId, artifact, data, signal);
    }
  
    async function streamArtifactPayload(commandId, artifact, data = {}, signal = null) {
      if (data.filePath || data.filename) {
        await streamArtifactDownloadedFile(commandId, artifact, data);
        return;
      }
      const bytes = data.bytes || base64ToBytes(String(data.contentBase64 || ''));
      const uploaded = Number.isInteger(artifact.historySource?.attachmentIndex);
      if (!uploaded) data = { ...data, ...globalThis.ChatGptArtifactImage.normalizeImageArtifact(bytes, {
        ...artifact, ...data, kind: artifact.kind,
        mime: globalThis.ChatGptArtifactImage.isImageArtifact(artifact) ? artifact.mime : data.mime,
      }), size: bytes.length };
      if (!bytes.length && !(uploaded && artifact.size === 0)) throw new Error(`Artifact materialization returned no bytes: ${artifact.name || artifact.id || 'artifact'}`);
      const chunkSize = Math.max(48 * 1024, Math.min(1024 * 1024, Math.floor(Number(artifact.chunkSize || CONFIG.artifactChunkSize) || 256 * 1024)));
      // Three raw bytes encode to four base64 characters. Aligned chunks only pad the final block.
      const rawChunkSize = Math.floor(chunkSize / 4) * 3;
      const totalChunks = Math.max(1, Math.ceil(bytes.length / rawChunkSize));
      const integrity = await globalThis.ChatGptTransferIntegrity.describe(bytes, Math.ceil(bytes.length / 3) * 4, totalChunks);
      signal?.throwIfAborted();
      await sendArtifactProgress({ type: 'artifact.data.started', commandId, artifactId: artifact.id, name: data.name || artifact.name, mime: data.mime || artifact.mime, ...integrity, captureSource: data.captureSource || '' });
      let offset = 0;
      for (let index = 0; index < totalChunks; index += 1) {
        signal?.throwIfAborted();
        const start = index * rawChunkSize;
        const contentBase64 = arrayBufferToBase64(bytes.subarray(start, start + rawChunkSize));
        await sendArtifactProgress({ type: 'artifact.data.chunk', commandId, artifactId: artifact.id, ...integrity, index, offset, contentBase64 });
        offset += contentBase64.length;
      }
      signal?.throwIfAborted();
      send({ type: 'artifact.data.done', commandId, artifactId: artifact.id, name: data.name || artifact.name, mime: data.mime || artifact.mime, ...integrity, captureSource: data.captureSource || '' });
      return data;
    }
  
    async function streamArtifactDownloadedFile(commandId, artifact, download) {
      const filePath = download.filePath || download.filename || '';
      if (!filePath) throw new Error('Captured browser download has no local filename');
      const name = download.name || filePath.split(/[\/]/).pop() || artifact.name || 'artifact';
      const mime = download.mime || artifact.mime || guessMime(name, download.downloadUrl || download.url || '');
      const browserDownloadIdentity = {
        downloadId: download.downloadId ?? null,
        browserDownloadStartTime: download.browserDownloadStartTime || '',
        browserDownloadEndTime: download.browserDownloadEndTime || '',
        browserCaptureStartedAt: download.browserCaptureStartedAt || 0,
        browserCapturedAt: download.browserCapturedAt || 0,
        browserExpectedNames: Array.isArray(download.browserExpectedNames) ? download.browserExpectedNames : [],
      };
      send({ type: 'artifact.data.started', commandId, artifactId: artifact.id, name, mime, filePath, size: download.size || 0, totalChunks: 0, encodedSize: 0, captureSource: download.captureSource || 'chrome-downloads', ...browserDownloadIdentity });
      send({ type: 'artifact.data.done', commandId, artifactId: artifact.id, name, mime, filePath, size: download.size || 0, totalChunks: 0, encodedSize: 0, captureSource: download.captureSource || 'chrome-downloads', ...browserDownloadIdentity });
    }
  
    async function fetchArtifactData(url, artifact, signal = null, { sameOrigin = false, uploaded = false, requireResponseName = false } = {}) {
      if (url.startsWith('data:')) {
        const match = url.match(/^data:([^;,]+)?;base64,(.+)$/);
        if (!match) throw new Error('Unsupported data URL artifact');
        validateArtifactBase64(match[2], { ...artifact, name: artifact.name || 'artifact', mime: match[1] || artifact.mime }, url);
        return { name: artifact.name || 'artifact', mime: match[1] || artifact.mime || 'application/octet-stream', contentBase64: match[2] };
      }
  
      try {
        diagnostic?.('artifact.retrieval.started', { artifactId: artifact.id, context: 'content', credentials: 'include' });
        const options = { credentials: 'include', signal,
          ...(sameOrigin ? { mode: 'same-origin', redirect: 'error' } : {}),
        };
        const chatGptUrl = sameOrigin || /^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//i.test(url);
        const response = chatGptUrl
          ? await globalThis.ChatGptConversationReconciliation.fetchChatGpt(url, options)
          : await fetch(url, options);
        diagnostic?.('artifact.retrieval.response', { artifactId: artifact.id, context: 'content', status: response.status });
        if (sameOrigin && !uploaded && artifact.historySource && response.status === 404) throw missingHistoryFile();
        if (!response.ok || (uploaded && response.status !== 200)) throw new Error(`HTTP ${response.status}`);
        const responseName = filenameFromContentDisposition(response.headers.get('content-disposition') || '');
        if (requireResponseName && responseName !== artifact.name) {
          await response.body?.cancel().catch(() => {});
          throw new Error('ChatGPT did not confirm the requested file name');
        }
        const bytes = sameOrigin
          ? await readBoundedArtifactBytes(response, uploaded ? artifact.size : undefined)
          : new Uint8Array(await response.arrayBuffer());
        const mime = response.headers.get('content-type') || artifact.mime || 'application/octet-stream';
        if (uploaded) {
          const image = globalThis.ChatGptArtifactImage.detectImageMime(bytes);
          // Keep the original file name. Only verified raster bytes are served as images.
          const safeMime = image || (mime.startsWith('image/') ? 'application/octet-stream' : mime);
          return { name: artifact.name, mime: safeMime, bytes };
        }
        const name = responseName || artifact.name || guessNameFromUrl(url) || 'artifact';
        return { name, mime, bytes: validateArtifactBytes(bytes, { ...artifact, name, mime }, url) };
      } catch (fetchErr) {
        if (fetchErr.code === 'ARTIFACT_IMAGE_INVALID' || fetchErr.code === 'CHATGPT_RATE_LIMIT'
          || fetchErr.code === 'ARTIFACT_TOO_LARGE' || fetchErr.code === 'HISTORY_FILE_NOT_FOUND') throw fetchErr;
        if (sameOrigin || typeof EXTENSION_API.httpRequest !== 'function') throw new Error(`Could not fetch artifact: ${fetchErr.message || fetchErr}`);
        return await gmFetchArtifact(url, artifact, fetchErr);
      }
    }

    function checkArtifactSize(size) {
      if (size > globalThis.ChatGptTransferIntegrity.MAX_RAW_SIZE) {
        const limit = globalThis.ChatGptTransferIntegrity.MAX_RAW_SIZE / (1024 * 1024);
        throw Object.assign(new Error(`The file exceeds the Bridge transfer limit of ${limit} MiB`), { code: 'ARTIFACT_TOO_LARGE' });
      }
    }

    async function readBoundedArtifactBytes(response, expectedSize) {
      const contentLength = response.headers.get('content-length');
      const contentEncoding = response.headers.get('content-encoding');
      const declaredSize = (!contentEncoding || contentEncoding === 'identity') && /^\d+$/.test(contentLength || '')
        ? Number(contentLength) : undefined;
      const size = expectedSize ?? declaredSize;
      const reader = response.body?.getReader();
      let offset = 0;
      try {
        checkArtifactSize(declaredSize);
        const bytes = Number.isSafeInteger(size) ? new Uint8Array(size) : null;
        const chunks = [];
        if (reader) {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const end = offset + value.length;
            checkArtifactSize(end);
            if (bytes && end > bytes.length) throw new Error('ChatGPT returned a different file size');
            if (bytes) bytes.set(value, offset);
            else chunks.push(value);
            offset = end;
          }
        }
        if (bytes) {
          if (offset !== bytes.length) throw new Error('ChatGPT returned a different file size');
          return bytes;
        }
        const combined = new Uint8Array(offset);
        offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.length;
        }
        return combined;
      } catch (error) {
        await reader?.cancel().catch(() => {});
        throw error;
      } finally {
        reader?.releaseLock();
      }
    }
  
    function gmFetchArtifact(url, artifact, originalError) {
      diagnostic?.('artifact.retrieval.started', { artifactId: artifact.id, context: 'background', credentials: 'include' });
      return new Promise((resolve, reject) => {
        EXTENSION_API.httpRequest({
          method: 'GET',
          url,
          responseType: 'arraybuffer',
          anonymous: false,
          onload(response) {
            diagnostic?.('artifact.retrieval.response', { artifactId: artifact.id, context: 'background', status: response.status });
            if (response.status < 200 || response.status >= 300) {
              reject(new Error(`Could not fetch artifact through extension HTTP transport: HTTP ${response.status}; page fetch failed: ${originalError?.message || originalError}`));
              return;
            }
            const headers = parseHeaders(response.responseHeaders || '');
            const mime = headers['content-type'] || artifact.mime || 'application/octet-stream';
            const name = filenameFromContentDisposition(headers['content-disposition'] || '') || artifact.name || guessNameFromUrl(url) || 'artifact';
            try {
              const bytes = validateArtifactBytes(new Uint8Array(response.response), { ...artifact, name, mime }, url);
              resolve({ name, mime, captureSource: 'extension-background-fetch', bytes });
            } catch (validationError) {
              reject(validationError);
            }
          },
          onerror() { reject(new Error(`Could not fetch artifact through extension HTTP transport; page fetch failed: ${originalError?.message || originalError}`)); },
          ontimeout() { reject(new Error('Timed out fetching artifact through extension HTTP transport')); },
        });
      });
    }
  
    function expectedArtifactType(artifact = {}, url = '') {
      if (globalThis.ChatGptArtifactImage.isImageArtifact(artifact)) return 'image';
      const name = String(artifact.name || artifact.fileName || guessNameFromUrl(url) || '').toLowerCase();
      const mime = String(artifact.mime || '').toLowerCase();
      const identity = [
        name,
        artifact.text,
        artifact.actionLabel,
        artifact.title,
        artifact.extension,
      ].filter(Boolean).join(' ').toLowerCase();
      if (name.endsWith('.zip') || mime.includes('zip') || /(?:\bzip\b|zip archive|архив zip)/i.test(identity)) return 'zip';
      if (name.endsWith('.pdf') || mime.includes('pdf')) return 'pdf';
      if (name.endsWith('.png') || mime.includes('png')) return 'png';
      if (name.endsWith('.jpg') || name.endsWith('.jpeg') || mime.includes('jpeg')) return 'jpeg';
      return '';
    }

    function bytesStartWith(bytes, expected) {
      if (bytes.length < expected.length) return false;
      return expected.every((value, index) => bytes[index] === value);
    }

    function looksLikeTextError(bytes = new Uint8Array()) {
      const prefix = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 512))).trimStart().toLowerCase();
      return prefix.startsWith('<!doctype html')
        || prefix.startsWith('<html')
        || prefix.startsWith('{')
        || prefix.startsWith('[')
        || prefix.includes('<title>chatgpt');
    }

    function validateArtifactBytes(bytes, artifact = {}, url = '') {
      const expected = expectedArtifactType(artifact, url);
      let valid = true;
      if (expected === 'image') {
        globalThis.ChatGptArtifactImage.normalizeImageArtifact(bytes, artifact);
        diagnostic?.('artifact.retrieval.validated', { artifactId: artifact.id, mime: globalThis.ChatGptArtifactImage.detectImageMime(bytes), size: bytes.length });
      } else if (expected === 'zip') {
        valid = bytesStartWith(bytes, [0x50, 0x4b, 0x03, 0x04])
          || bytesStartWith(bytes, [0x50, 0x4b, 0x05, 0x06])
          || bytesStartWith(bytes, [0x50, 0x4b, 0x07, 0x08]);
      } else if (expected === 'pdf') valid = bytesStartWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]);
      else if (expected === 'png') valid = bytesStartWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      else if (expected === 'jpeg') valid = bytesStartWith(bytes, [0xff, 0xd8, 0xff]);
      else if (looksLikeTextError(bytes) && !String(artifact.mime || '').toLowerCase().startsWith('text/')) {
        throw new Error(`Artifact source returned HTML/JSON instead of binary content for ${artifact.name || artifact.id || 'artifact'}`);
      }
      if (!valid) {
        throw new Error(`Artifact source returned invalid ${expected.toUpperCase()} bytes for ${artifact.name || artifact.id || 'artifact'}`);
      }
      return bytes;
    }

    function base64ToBytes(contentBase64) {
      const binary = atob(String(contentBase64 || ''));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
      return bytes;
    }

    function validateArtifactBase64(contentBase64, artifact = {}, url = '') {
      validateArtifactBytes(base64ToBytes(contentBase64), artifact, url);
      return contentBase64;
    }

    function parseHeaders(raw) {
      const result = {};
      for (const line of String(raw || '').split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        result[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
      return result;
    }
  
    function filenameFromContentDisposition(value) {
      const match = String(value || '').match(/filename\*?=(?:UTF-8''|\")?([^";]+)/i);
      if (!match) return '';
      try { return decodeURIComponent(match[1].replace(/"/g, '').trim()); } catch { return match[1].replace(/"/g, '').trim(); }
    }
  
    function arrayBufferToBase64(buffer) {
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
      const parts = [];
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
      }
      return btoa(parts.join(''));
    }
  
  
    return Object.freeze({
      arrayBufferToBase64,
      artifactSourceRoot,
      handleArtifactFetch,
      validateArtifactBase64,
      validateArtifactBytes,
    });
  }

  globalThis.ChatGptArtifactTransfer = Object.freeze({ createArtifactTransfer });
})();
