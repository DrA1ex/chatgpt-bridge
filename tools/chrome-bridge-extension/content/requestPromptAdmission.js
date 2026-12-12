// Prompt-send admission check, loaded before requestPromptCommands.js.
(() => {
  'use strict';

  async function confirmSubmittedUserTurn({ request, baseline, getActiveRequest, waitForSubmittedUserTurnAnchor,
    refreshRequestTurnAnchors, setRequestPhase, diagnostic }) {
    const wait = timeoutMs => waitForSubmittedUserTurnAnchor(request, baseline, { kind: 'prompt', replace: false, timeoutMs });
    let anchor = await wait(5_000);
    if (!anchor && getActiveRequest() === request) {
      diagnostic('prompt.user_turn_anchor_wait.rechecking', { requestId: request.requestId, timeoutMs: 2_000 });
      anchor = await wait(2_000);
    }
    refreshRequestTurnAnchors(request);
    const key = String(anchor?.key || '');
    if (!key || baseline.has(key) || String(request.submittedUserTurnKey || '') !== key) {
      setRequestPhase(request, 'waiting_for_user_turn', { meaningful: false });
      const error = new Error('PROMPT_USER_TURN_ADMISSION_UNCONFIRMED: ChatGPT did not expose a new matching user turn for this prompt submission');
      error.code = 'PROMPT_USER_TURN_ADMISSION_UNCONFIRMED';
      throw error;
    }
    return key;
  }

  function requireReadyUploads(upload, { requestId, diagnostic }) {
    if (!upload || upload.ready) return;
    diagnostic('prompt.attachments_unconfirmed', { requestId, ...upload });
    const reason = upload.busy && !upload.error
      ? 'ChatGPT still shows an attachment upload in progress.'
      : 'ChatGPT no longer confirms all requested attachments.';
    throw Object.assign(new Error(`${reason} The prompt was not sent.`), {
      code: 'ATTACHMENTS_MISSING_BEFORE_SUBMIT', provenNotExecuted: true,
      cancellationEvidence: { source: 'composer', reason: 'attachments_missing_before_submit' },
    });
  }

  function requireLoopTarget(options, session) {
    if (!options.loopTarget) return;
    if (options.loopTarget === 'existing' && options.sessionId && session?.id === options.sessionId) return;
    if (['empty', 'new'].includes(options.loopTarget) && session?.id === 'new') {
      try {
        const url = new URL(session.url);
        if (url.pathname === '/' && ['https://chatgpt.com', 'https://chat.openai.com'].includes(url.origin)) return;
      } catch {}
    }
    const error = new Error('The ChatGPT tab changed conversations before the Loop could send');
    error.code = 'LOOP_SOURCE_CHANGED';
    error.provenNotExecuted = true;
    error.cancellationEvidence = { source: 'loop_target', reason: 'conversation_not_matched' };
    throw error;
  }

  globalThis.ChatGptRequestPromptAdmission = Object.freeze({ confirmSubmittedUserTurn, requireReadyUploads, requireLoopTarget });
})();
