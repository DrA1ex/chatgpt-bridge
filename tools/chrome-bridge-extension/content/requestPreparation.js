// Chat page readiness and session/model request preparation.
// Loaded as a classic MV3 content script before content.js.
(() => {
  'use strict';

  function createRequestPreparation(deps = {}) {
    const {
      CONFIG,
      DOM_PARSER,
      INTELLIGENCE_UI_TIMING,
      delay,
      diagnostic,
      emitChatEvent,
      findChatMain,
      findComposer,
      getCurrentSession,
      isVisible,
      openNewSession,
      readIntelligenceState,
      schedulePageStatus,
      selectSessionById,
      send,
      trySelectIntelligenceOption,
    } = deps;
    let stablePage = null;

    function waitForDocumentReady(timeoutMs = 0) {
      if (document.readyState !== 'loading') return Promise.resolve();
      const budget = Math.max(0, Number(timeoutMs) || 0);
      return new Promise((resolve, reject) => {
        let timer = null;
        const done = (error = null) => {
          if (timer) clearTimeout(timer);
          if (error) reject(error); else resolve();
        };
        document.addEventListener('DOMContentLoaded', () => done(), { once: true });
        if (budget) timer = setTimeout(() => done(new Error(`CHAT_DOCUMENT_NOT_READY: ChatGPT document did not become ready after ${budget}ms`)), budget);
      });
    }
  
    function chatPageReadiness() {
      const chatMain = findChatMain();
      const composer = findComposer();
      const composerReady = Boolean(composer && composer.isConnected && isVisible(composer) && !composer.disabled && !composer.readOnly);
      const chatMainReady = Boolean(chatMain && chatMain.isConnected && isVisible(chatMain));
      return {
        ready: document.readyState !== 'loading' && chatMainReady && composerReady,
        chatMain,
        chatMainReady,
        composerReady,
        composer,
        url: location.href,
      };
    }
  
    async function waitForChatPageReady(request, options = {}) {
      const timeoutMs = Math.max(5_000, Number(options.timeoutMs || request?.options?.pageReadyTimeoutMs || CONFIG.pageReadyTimeoutMs) || CONFIG.pageReadyTimeoutMs);
      const settleMs = Math.max(150, Number(options.settleMs ?? request?.options?.pageReadySettleMs ?? CONFIG.pageReadySettleMs) || CONFIG.pageReadySettleMs);
      const stage = String(options.stage || 'prompt');
      const started = Date.now();
      const requestId = request?.requestId || '';
      let candidate = null;
      let lastState = '';
      const sameSurface = (previous, current) => previous?.url === current.url
        && previous.composer === current.composer && previous.chatMain === current.chatMain;
  
      emitChatEvent(request, 'page.ready.wait', { stage, timeoutMs, settleMs });
      for (;;) {
        const state = chatPageReadiness();
        const signature = JSON.stringify([document.readyState, state.chatMainReady, state.composerReady, state.url]);
        if (signature !== lastState) {
          lastState = signature;
          diagnostic('page.ready.state', {
            requestId: request?.requestId,
            stage,
            documentReadyState: document.readyState,
            chatMainReady: state.chatMainReady,
            composerReady: state.composerReady,
            url: state.url,
          });
        }
        if (state.ready) {
          if (!sameSurface(candidate, state)) candidate = { ...state, since: Date.now() };
          if ((requestId && stablePage?.requestId === requestId && sameSurface(stablePage, state))
            || Date.now() - candidate.since >= settleMs) {
            stablePage = { ...state, requestId };
            diagnostic('page.ready', { requestId: request?.requestId, stage, waitedMs: Date.now() - started, settleMs, url: state.url });
            emitChatEvent(request, 'page.ready', { stage, waitedMs: Date.now() - started, settleMs, url: state.url });
            schedulePageStatus('page.changed', 0);
            return state;
          }
        } else {
          candidate = null;
          stablePage = null;
        }
        const remaining = timeoutMs - (Date.now() - started);
        if (remaining <= 0) break;
        await delay(Math.min(200, remaining));
      }
  
      const state = chatPageReadiness();
      diagnostic('page.ready.timeout', {
        requestId: request?.requestId,
        stage,
        timeoutMs,
        documentReadyState: document.readyState,
        chatMainReady: state.chatMainReady,
        composerReady: state.composerReady,
        url: state.url,
      });
      throw new Error(`CHAT_PAGE_NOT_READY: ChatGPT composer did not become stable during ${stage} after ${timeoutMs}ms`);
    }
  
    function matchingLoopDraft({ message = '', attachments = [] }) {
      const library = globalThis.ChatGptLibraryFileMentions;
      const references = attachments.filter(item => item.libraryReference).map(library.parse);
      const expected = [message, ...references.map(file => file.name)].join('\n');
      // A new run generates a fresh completion marker. Only ignore that
      // token in the protocol, never in the task or the attachment names.
      function comparable(text, legacy = false) {
        const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const protocol = lines.lastIndexOf('[Completion protocol]');
        if (protocol < 0 || !/\bBRIDGEDONE-[a-f0-9]{48}$/.test(lines[protocol + 1])) return '';
        lines[protocol + 1] = lines[protocol + 1].replace(/BRIDGEDONE-[a-f0-9]{48}$/, 'BRIDGEDONE');
        // Derive the pre-checkpoint opener from the outgoing prompt only.
        // Never strip a differing instruction from the restored draft.
        if (legacy && lines[protocol + 2] === 'If any work remains, omit the marker.'
          && lines[protocol + 3] === '[Loop checkpoint]') lines.splice(protocol + 3, 2);
        return lines.join('\n');
      }
      const targets = new Set([comparable(expected), comparable(expected, true)].filter(Boolean));
      return composer => targets.has(comparable(composer.innerText || '')) && library.matches(composer, references);
    }

    async function applySessionOptions(options, request, prompt = {}) {
      if (options.newSession) {
        stablePage = null;
        emitChatEvent(request, 'session.new.started');
        const session = await openNewSession({
          reuseHome: true,
          acceptDraft: options.loopTarget === 'new' ? matchingLoopDraft(prompt) : null,
        });
        emitChatEvent(request, 'session.new.done', { session });
        return;
      }
  
      if (options.sessionId) {
        if (getCurrentSession?.()?.id === options.sessionId && chatPageReadiness().ready) return;
        stablePage = null;
        emitChatEvent(request, 'session.select.started', { sessionId: options.sessionId });
        const session = await selectSessionById(options.sessionId);
        emitChatEvent(request, 'session.select.done', { session });
      }
    }
  
    async function applyModelOptions(options, request, { emitEvents = true } = {}) {
      const model = String(options.model || '').trim();
      const effort = String(options.effort || '').trim();
      const lockedTrigger = findComposer()?.closest?.('[data-composer-body]')?.querySelector?.(
        '[data-composer-model-picker] [data-composer-navigation-target="reasoning"]');
      const locked = lockedTrigger && Array.from(lockedTrigger.querySelectorAll('use')).some(use =>
        /#codex-icon-model-lock(?:-|$)/.test(use.getAttribute('href') || ''))
        && DOM_PARSER.canonicalEffortId?.(lockedTrigger.innerText?.trim() || lockedTrigger.textContent?.trim()) === 'instant';
      if (locked && (effort.toLowerCase() !== 'instant' || model)) {
        throw Object.assign(new Error('INSTANT_ONLY: explicitly select Instant effort and leave model selection unset.'), {
          code: 'INSTANT_ONLY', provenNotExecuted: true,
          cancellationEvidence: { source: 'composer', reason: 'effort_locked' },
        });
      }
      if (!model && !effort) return;
      stablePage = null;
  
      if (emitEvents) emitChatEvent(request, 'model.apply.started', { model, effort });
      diagnostic('model.apply.started', { requestId: request.requestId, model, effort });
  
      const result = { model, effort, modelApplied: false, effortApplied: false, warnings: [] };
      let modelSelection = null;
      let effortSelection = null;
  
      if (model) {
        modelSelection = await trySelectIntelligenceOption(model, 'model', request);
        if (!modelSelection.matched) result.warnings.push(`Could not find model option: ${model}`);
        if (effort) await delay(INTELLIGENCE_UI_TIMING.betweenSelectionsMs);
      }
  
      if (effort) {
        const effortLabel = effortLabelFromValue(effort);
        effortSelection = await trySelectIntelligenceOption(effortLabel, 'effort', request);
        if (!effortSelection.matched) result.warnings.push(`Could not find effort option: ${effort}`);
      }
  
      const verifySelections = (state) => {
        result.modelApplied = modelSelection?.option?.id
          ? state.selectedModel?.id === modelSelection.option.id
          : Boolean(model && DOM_PARSER.intelligenceOptionMatches(state.selectedModel || {}, model));
        result.effortApplied = Boolean(effort && DOM_PARSER.intelligenceOptionMatches(state.selectedEffort || {}, effortLabelFromValue(effort)));
        return (!model || result.modelApplied) && (!effort || result.effortApplied);
      };
      let state = effortSelection?.intelligence || modelSelection?.intelligence || null;
      const verifiedInPicker = state && verifySelections(state);
      let verificationError = null;
      for (let attempt = 1; !verifiedInPicker && attempt <= 2; attempt += 1) {
        diagnostic('model.apply.verification.started', { requestId: request.requestId, model, effort, attempt });
        try {
          state = await readIntelligenceState({ includeModels: Boolean(model) });
          if (verifySelections(state)) break;
          verificationError = new Error(`Picker state mismatch: model=${state.selectedModel?.label || ''} effort=${state.selectedEffort?.id || state.selectedEffort?.label || ''}`);
        } catch (err) {
          verificationError = err;
        }
        if (attempt < 2) {
          diagnostic('model.apply.verification.retry', { requestId: request.requestId, model, effort, attempt, message: verificationError?.message || 'state mismatch' });
          await delay(INTELLIGENCE_UI_TIMING.verificationRetryMs);
        }
      }
  
      if (model && !result.modelApplied) result.warnings.push(`Could not confirm model selection: ${model}`);
      if (effort && !result.effortApplied) result.warnings.push(`Could not confirm effort selection: ${effort}`);
      if (verificationError && result.warnings.length) result.warnings.push(`Verification detail: ${verificationError.message}`);
  
      const verifiedIntelligence = state ? {
        models: Array.isArray(state.models) ? state.models : [],
        efforts: Array.isArray(state.efforts) ? state.efforts : [],
        selectedModel: state.selectedModel || null,
        selectedEffort: state.selectedEffort || null,
        capturedAt: state.capturedAt || Date.now(),
      } : null;
      const completedResult = { ...result, intelligence: verifiedIntelligence };
      diagnostic('model.apply.done', {
        requestId: request.requestId,
        ...completedResult,
        modelSelection: modelSelection ? { matched: modelSelection.matched, clicked: modelSelection.clicked, alreadySelected: modelSelection.alreadySelected } : null,
        effortSelection: effortSelection ? { matched: effortSelection.matched, clicked: effortSelection.clicked, alreadySelected: effortSelection.alreadySelected } : null,
        selectedModel: state?.selectedModel?.label || '',
        selectedEffort: state?.selectedEffort?.id || state?.selectedEffort?.label || '',
      });
      return completedResult;
    }
  
    function effortLabelFromValue(value) {
      const normalized = String(value || '').toLowerCase();
      const map = {
        low: 'low',
        medium: 'medium',
        med: 'medium',
        high: 'high',
        xhigh: 'xhigh',
        'x-high': 'xhigh',
        auto: 'auto',
        instant: 'instant',
        thinking: 'thinking',
      };
      return map[normalized] || value;
    }
  
  
    return Object.freeze({
      applyModelOptions,
      applySessionOptions,
      chatPageReadiness,
      waitForChatPageReady,
      waitForDocumentReady,
    });
  }

  globalThis.ChatGptRequestPreparation = Object.freeze({ createRequestPreparation });
})();
