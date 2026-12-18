// Focused request-command family. Loaded before requestCommands.js.
(() => {
  'use strict';

  function createRequestEffectReconciliation(deps = {}) {
    const {
      DOM_PARSER,
      REQUEST_STATE,
      applyModelOptions,
      applySessionOptions,
      attachFiles,
      baselinePassiveTurns,
      clickStopButton,
      collectAndEmit,
      conversationIdFromUrl,
      delay,
      diagnostic,
      emitChatEvent,
      enterPrompt,
      findStopButton,
      findComposer,
      findComposerRootStrict,
      getActiveRequest,
      getAssistantNodes,
      getConnectedServerInstanceId,
      getCurrentSession,
      getTurnNodes,
      isGenerating,
      markRequestProgress,
      normalizeText,
      readAttachmentUploadState,
      refreshRequestTurnAnchors,
      registerPassivePromptBoundary,
      releaseRequest,
      settleEffectReconciliation,
      settleReleaseCleanup,
      runObservedRequestEffect,
      settleUnexecutableEffect,
      schedulePageStatus,
      schedulePassiveTurnScan,
      scheduleTabObservation,
      send,
      setActiveRequest,
      setRequestPhase,
      simpleHash,
      startDomMonitor,
      turnKey,
      waitForChatPageReady,
      waitForDocumentReady,
      waitForNewSession,
      waitForSubmittedUserTurnAnchor,
      pagePresence,
      lockedInstantState,
      readIntelligenceState,
      resumeBoundaryTimeoutMs = 2_500,
    } = deps;
    function composerText() {
      const composer = findComposer?.();
      if (!composer) return '';
      return String('value' in composer ? composer.value : composer.innerText || composer.textContent || '').trim();
    }

    function composerAttachmentCount() {
      const root = findComposerRootStrict?.() || findComposer?.()?.closest?.('form') || null;
      if (!root) return 0;
      const selectors = [
        '[data-testid*="attachment" i]', '[data-testid*="file" i]',
        '[aria-label*="remove file" i]', '[aria-label*="remove attachment" i]',
      ];
      const found = new Set();
      for (const selector of selectors) {
        for (const node of root.querySelectorAll?.(selector) || []) found.add(node.closest?.('[data-testid*="attachment" i], [data-testid*="file" i]') || node);
      }
      return found.size;
    }

    function phaseRank(value) {
      let phase = '';
      try { phase = String(value ?? '').toLowerCase(); } catch { return 0; }
      const exactRanks = Object.freeze({
        created: 0,
        prompt_accepted_by_content_script: 1,
        page_ready: 2,
        session_applied: 3,
        model_applied: 4,
        attachments_uploading: 5,
        prompt_submitted: 6,
        waiting_for_user_turn: 6,
        waiting_for_response: 6,
        generating: 6,
        finalizing: 6,
      });
      if (Object.prototype.hasOwnProperty.call(exactRanks, phase)) return exactRanks[phase];
      if (phase.includes('session')) return 3;
      if (phase.includes('model') || phase.includes('intelligence')) return 4;
      if (phase.includes('attachment')) return 5;
      if (phase.includes('prompt_submitted') || phase.includes('steer_submitted')
        || phase.includes('waiting') || phase.includes('generat') || phase.includes('final')) return 6;
      return 0;
    }

    async function handleEffectReconcile(input) {
      const payload = input && typeof input === 'object' ? input : {};
      const commandId = String(payload.commandId || '');
      const requestId = String(payload.requestId || '');
      const effectId = String(payload.effectId || '');
      const effectType = String(payload.effectType || '');
      const preconditions = payload.preconditions && typeof payload.preconditions === 'object' ? payload.preconditions : {};
      const expected = payload.evidence && typeof payload.evidence === 'object' ? payload.evidence : {};
      const request = getActiveRequest();
      const effect = payload.backgroundEvidence?.effect;
      const exactEffect = effect?.effectId === effectId && effect.requestId === requestId && effect.kind === effectType
        && Boolean(payload.preconditionsHash) && effect.preconditionsHash === payload.preconditionsHash;
      const undispatched = exactEffect && effect.status === 'planned' && !effect.dispatchedAt;
      let outcome = 'uncertain';
      let reason = 'effect_specific_evidence_missing';
      const evidence = {
        effectType,
        provenNotExecuted: undispatched,
        activeRequestId: String(request?.requestId || ''),
        phase: String(request?.phase || ''),
        sessionId: String(getCurrentSession()?.id || ''),
        sentAt: Number(request?.sentAt) || 0,
        submittedUserTurnKey: String(request?.submittedUserTurnKey || ''),
        responseEpoch: Number(request?.responseEpoch) || 0,
      };

      if (!request || (requestId && request.requestId !== requestId)) {
        reason = 'request_projection_missing_or_mismatched';
      } else if (effectType.startsWith('page.ready')) {
        const presence = pagePresence?.() || {};
        Object.assign(evidence, { pageReady: Boolean(presence.pageReady), composerReady: Boolean(presence.composerReady), chatMainReady: Boolean(presence.chatMainReady) });
        if (presence.pageReady || (presence.chatMainReady && presence.composerReady)) {
          outcome = 'succeeded'; reason = 'page_readiness_observed';
        }
      } else if (effectType === 'session.apply') {
        const desired = String(expected.desiredSessionId || expected.sessionId || preconditions.desiredSessionId || preconditions.sessionId || request.options?.sessionId || '');
        const newSession = Boolean(expected.newSession || preconditions.newSession || request.options?.newSession);
        const previousSessionId = String(expected.previousSessionId || '');
        Object.assign(evidence, { expectedSessionId: desired, newSession, previousSessionId });
        if (!desired && !newSession) {
          outcome = 'succeeded'; reason = 'no_session_change_requested';
        } else if (newSession || desired === 'new') {
          if (evidence.sessionId === 'new' && await waitForNewSession() && getActiveRequest() === request && getCurrentSession()?.id === 'new') {
            outcome = 'succeeded'; reason = 'new_session_identity_observed';
          } else if (undispatched && evidence.sessionId === previousSessionId) {
            outcome = 'not_started'; reason = 'session_stage_not_reached';
          } else reason = 'session_identity_does_not_prove_effect';
        } else if (desired && evidence.sessionId === desired) {
          outcome = 'succeeded'; reason = 'expected_session_observed';
        } else if (undispatched && evidence.sessionId === previousSessionId) {
          outcome = 'not_started'; reason = 'session_stage_not_reached';
        } else reason = 'session_identity_does_not_prove_effect';
      } else if (effectType === 'model.apply') {
        const desiredModel = String(expected.model || preconditions.model || request.options?.model || '');
        const desiredEffort = String(expected.effort || preconditions.effort || request.options?.effort || '');
        Object.assign(evidence, { desiredModel, desiredEffort });
        if (!desiredModel && !desiredEffort) {
          if (lockedInstantState?.()) {
            outcome = undispatched ? 'not_started' : 'uncertain';
            reason = 'locked_instant_requires_explicit_effort';
          } else {
            outcome = 'succeeded'; reason = 'no_intelligence_change_requested';
          }
        } else {
          try {
            const intelligence = await readIntelligenceState?.({ includeModels: Boolean(desiredModel) });
            const modelMatches = !desiredModel || DOM_PARSER.intelligenceOptionMatches(intelligence?.selectedModel || {}, desiredModel);
            const effortMatches = !desiredEffort || DOM_PARSER.intelligenceOptionMatches(intelligence?.selectedEffort || {}, desiredEffort);
            Object.assign(evidence, {
              selectedModel: intelligence?.selectedModel || null,
              selectedEffort: intelligence?.selectedEffort || null,
              modelMatches,
              effortMatches,
            });
            if (modelMatches && effortMatches) {
              outcome = 'succeeded'; reason = 'selected_intelligence_matches_expected';
            } else if (undispatched) {
              outcome = 'not_started'; reason = 'model_stage_not_reached';
            } else reason = 'selected_intelligence_does_not_match_expected';
          } catch (error) {
            evidence.intelligenceReadError = String(error?.message || error || 'unknown');
            if (undispatched) {
              outcome = 'not_started'; reason = 'model_stage_not_reached';
            } else reason = 'intelligence_state_unavailable';
          }
        }
      } else if (effectType === 'attachments.upload') {
        const plannedAttachments = Array.isArray(preconditions.attachments) ? preconditions.attachments : null;
        const expectedAttachments = plannedAttachments || (Array.isArray(expected.attachments) ? expected.attachments : []);
        const expectedNames = expectedAttachments.map((item) => String(item?.name || '')).filter(Boolean);
        const expectedCount = plannedAttachments?.length
          ?? Math.max(expectedNames.length, Number(expected.attachmentCount || preconditions.attachmentCount) || 0);
        const upload = readAttachmentUploadState(expectedNames, request);
        const visibleCount = composerAttachmentCount();
        const uploadVerified = upload.confirmedFromUploadBaseline
          || (exactEffect && effect.status === 'succeeded' && upload.ready && upload.fileCardLabels?.length);
        Object.assign(evidence, { expectedAttachmentCount: expectedCount, expectedNames, visibleAttachmentCount: visibleCount,
          visibleNames: upload.visibleNames, uploadBusy: upload.busy, uploadError: upload.error });
        if (plannedAttachments?.length === 0 && preconditions.uploadWaitMs === 0) {
          outcome = 'succeeded'; reason = 'no_file_uploads_planned';
        } else if (expectedCount > 0 && uploadVerified && expectedNames.length === expectedCount) {
          outcome = 'succeeded'; reason = 'expected_attachments_ready_in_composer';
        } else if (expectedCount > 0 && undispatched && upload.known && !upload.busy && !upload.error
          && visibleCount === 0 && !upload.fileCardLabels?.length && !upload.visibleNames?.length) {
          outcome = 'not_started'; reason = 'attachment_upload_not_dispatched';
        } else reason = 'attachment_identity_does_not_prove_effect';
      } else if (effectType === 'prompt.submit' || effectType === 'prompt.steer') {
        const expectedText = String(expected.message || preconditions.message || request.pendingSubmittedTurnExpectedText || '');
        const currentComposerText = composerText();
        const targetResponseEpoch = Math.max(0, Number(preconditions.targetResponseEpoch || expected.targetResponseEpoch) || 0);
        const pendingBaseline = request.pendingSubmittedTurnBaseline instanceof Set
          ? request.pendingSubmittedTurnBaseline
          : new Set(request.pendingSubmittedTurnBaseline || []);
        const submittedTurnIsNew = Boolean(request.submittedUserTurnKey && !pendingBaseline.has(request.submittedUserTurnKey));
        Object.assign(evidence, {
          expectedTextLength: expectedText.length,
          composerTextLength: currentComposerText.length,
          targetResponseEpoch,
          pendingBaselineCount: pendingBaseline.size,
          submittedTurnIsNew,
        });
        if (effectType === 'prompt.steer') {
          if (targetResponseEpoch > 0 && Number(request.responseEpoch || 0) >= targetResponseEpoch) {
            outcome = 'succeeded'; reason = 'steer_response_epoch_committed';
          } else if (pendingBaseline.size && submittedTurnIsNew) {
            outcome = 'succeeded'; reason = 'new_steer_user_turn_observed';
          } else if (undispatched && expectedText && currentComposerText === expectedText) {
            outcome = 'not_started'; reason = 'expected_steer_still_in_composer';
          } else reason = 'steer_submission_not_provable';
        } else if (request.submittedUserTurnKey) {
          outcome = 'succeeded'; reason = 'submitted_user_turn_observed';
        } else if (undispatched) {
          outcome = 'not_started'; reason = 'prompt_submission_not_dispatched';
        } else reason = 'prompt_submission_not_provable';
      } else if (effectType === 'prompt.cancel') {
        const stillGenerating = Boolean(findStopButton?.() || isGenerating?.());
        evidence.stillGenerating = stillGenerating;
        if (!stillGenerating) {
          outcome = 'succeeded'; reason = 'generation_is_quiescent';
        } else reason = 'generation_still_active';
      } else if (/artifact|download/.test(effectType)) {
        const backgroundEvidence = payload.backgroundEvidence && typeof payload.backgroundEvidence === 'object'
          ? payload.backgroundEvidence
          : {};
        const persistedEffect = backgroundEvidence.effect || null;
        const captures = Array.isArray(backgroundEvidence.downloads) ? backgroundEvidence.downloads : [];
        const completedCapture = captures.find((capture) => capture.status === 'completed');
        const failedCapture = captures.find((capture) => capture.status === 'failed');
        Object.assign(evidence, { backgroundEffect: persistedEffect, downloadCaptures: captures });
        if (persistedEffect?.status === 'succeeded' || completedCapture) {
          outcome = 'succeeded'; reason = completedCapture ? 'download_capture_completed' : 'background_effect_succeeded';
        } else if (persistedEffect?.status === 'planned' && !captures.length) {
          outcome = 'not_started'; reason = 'background_effect_not_dispatched';
        } else if (persistedEffect?.status === 'failed' || failedCapture) {
          outcome = 'failed'; reason = failedCapture ? 'download_capture_failed' : 'background_effect_failed';
        } else reason = 'background_capture_state_does_not_prove_effect';
      } else if (payload.effectRetryPolicy === 'always' && phaseRank(request.phase) > 0) {
        outcome = 'succeeded'; reason = 'read_only_stage_has_active_projection';
      }

      await settleEffectReconciliation({
        commandId, requestId, effectId, effectType,
        idempotencyKey: String(payload.idempotencyKey || ''),
        preconditionsHash: String(payload.preconditionsHash || ''),
        reconciliationOutcome: outcome, reconciliationReason: reason, evidence,
      });
      diagnostic('browser.effect.reconciled', { requestId, effectId, effectType, outcome, reason, evidence });
    }


    return Object.freeze({
      handleEffectReconcile
    });
  }

  globalThis.ChatGptRequestEffectReconciliation = Object.freeze({ createRequestEffectReconciliation });
})();
