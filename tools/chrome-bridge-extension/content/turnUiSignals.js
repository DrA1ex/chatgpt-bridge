// Turn-scoped action, confirmation, and generic error signals.
// Loaded before turnSnapshots.js.
(() => {
  'use strict';

  const CONVERSATION_LIMIT_MESSAGES = [
    /^вы достигли максимальной длины этого обсуждения(?=[,.\s]|$)/iu,
    /^you(?:['’]ve| have) reached the maximum length (?:for|of) this conversation\b/i,
  ];
  const NEW_CHAT_ACTION = /^(?:начать новый чат|start a new chat)$/iu;
  const DANGER_ALERT = 'aside[role="alert"][class~="text-danger"][class~="border-text-danger/20"]';
  const DANGER_SURFACE = '[aria-hidden="true"][class~="bg-background-danger-surface/20"]';
  const MESSAGE_CONTENT = '[data-message-author-role], [data-response-body], [data-markdown-text-style], .markdown, [class*="MarkdownRoot"], [data-user-message-bubble], .bg-user-message, .user-message-bubble-color';

  function createTurnUiSignals(deps = {}) {
    const { buttonSignalText, findChatMain, isVisible, visibleText } = deps;

    const turnDom = globalThis.ChatGptTurnDom.createTurnDom();

    function ownsSignal(turn, element) {
      if (turnDom.excluded(element)) return false;
      const owner = turnDom.owner(element);
      return !owner || owner === (turnDom.owner(turn) || turn);
    }

    function responseActionBarVisible(turn) {
      if (!turn?.querySelectorAll) return false;
      const container = turnDom.currentTurnContainer(turn);
      if (container) {
        const answer = turnDom.getFinalAssistantNode(turn);
        if (!answer || turnDom.role(turn) !== 'assistant') return false;
        // The shared footer may sit outside the assistant branch. Accept
        // only a rendered action after the answer, never the user footer
        // or a copy button belonging to a code block inside the answer.
        return Array.from(container.querySelectorAll('[data-testid="copy-turn-action-button"], .turn-action-controls button'))
          .some(button => isVisible(button) && turnDom.isResponseFooterAction(answer, button));
      }
      const copy = Array.from(turn.querySelectorAll('[data-testid="copy-turn-action-button"]')).find(isVisible);
      if (copy) return true;
      return Array.from(turn.querySelectorAll('[role="group"][aria-label], [data-testid*="turn-action" i], [data-testid*="message-action" i]'))
        .some((group) => isVisible(group) && /action|response|message|действ|ответ/i.test(`${group.getAttribute('aria-label') || ''} ${group.getAttribute('data-testid') || ''}`));
    }

    function readConfirmationState(turn) {
      const root = turn?.closest?.('main') || turn?.closest?.('[role="main"]') || turn || findChatMain();
      if (!root?.querySelectorAll) return false;
      return Array.from(root.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-testid*="confirm" i], [data-testid*="approval" i]'))
        .some((element) => {
          if (!isVisible(element) || !ownsSignal(turn, element)) return false;
          const buttons = Array.from(element.querySelectorAll('button, [role="button"]')).filter(isVisible);
          const text = `${visibleText(element)} ${buttons.map(buttonSignalText).join(' ')}`;
          return buttons.length > 0 && /confirm|allow|approve|continue|разреш|подтверд|одобр/i.test(text);
        });
    }

    function readErrorState(turn) {
      const root = turn?.closest?.('main') || turn?.closest?.('[role="main"]') || findChatMain() || turn;
      if (!root?.querySelectorAll) return { hasError: false, text: '' };
      const candidate = Array.from(root.querySelectorAll('[role="alert"], [data-testid*="error" i], [data-testid*="rate-limit" i]'))
        .find((element) => {
          if (!isVisible(element) || !ownsSignal(turn, element)) return false;
          const text = visibleText(element);
          return /error|failed|something went wrong|rate limit|try again|ошиб|не удалось|лимит/i.test(text);
        });
      return { hasError: Boolean(candidate), text: candidate ? visibleText(candidate) : '' };
    }

    function readConversationLimitError(submittedUserTurn) {
      const root = submittedUserTurn?.closest?.('main, [role="main"]') || findChatMain();
      if (!submittedUserTurn || !root?.contains?.(submittedUserTurn)) return null;
      for (const alert of root.querySelectorAll('aside[role="alert"]')) {
        // The product banner is an aside in the transcript. Validate its
        // parent surface so the ordinary exclusion for side panels still applies.
        if (!isVisible(alert) || turnDom.excluded(alert.parentElement)
          || alert.closest('[data-message-author-role], [data-markdown-text-style], [data-user-message-bubble]')
          || !(submittedUserTurn.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        const text = visibleText(alert);
        if (!CONVERSATION_LIMIT_MESSAGES.some(pattern => pattern.test(text))) continue;
        const action = Array.from(alert.querySelectorAll('button')).find(button => isVisible(button) && NEW_CHAT_ACTION.test(visibleText(button)));
        if (!action) continue;
        const label = visibleText(action);
        return {
          hasError: true,
          text: text.endsWith(label) ? text.slice(0, -label.length).trim() : text,
          code: 'CHATGPT_CONVERSATION_LIMIT',
          kind: 'conversation_limit',
          retryable: false,
        };
      }
      return null;
    }

    function readTranscriptError(submittedUserTurn, assistantTurn) {
      const userTurnKey = turnDom.key(submittedUserTurn);
      const root = submittedUserTurn?.closest?.('[data-rail-chat-transcript], main, [role="main"]') || findChatMain();
      if (!userTurnKey || !root?.contains?.(submittedUserTurn)) return null;
      for (const alert of root.querySelectorAll(DANGER_ALERT)) {
        const parent = alert.parentElement;
        if (!isVisible(alert) || turnDom.excluded(parent) || alert.closest(`${MESSAGE_CONTENT}, dialog, [role="dialog"], [role="alertdialog"]`)
          || !Array.from(alert.children).some(child => child.matches(DANGER_SURFACE))
          || alert.querySelector('button, [role="button"], a[href]')) continue;
        const owner = turnDom.owner(parent);
        if (owner && owner !== submittedUserTurn && owner !== assistantTurn) continue;
        if (!owner) {
          const anchor = assistantTurn && turnDom.getFinalAssistantNode(assistantTurn) ? assistantTurn : submittedUserTurn;
          if (!(anchor.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        }
        const text = visibleText(alert);
        if (text) return { hasError: true, text, code: 'CHATGPT_TRANSCRIPT_ERROR', kind: 'transcript_error', retryable: false, userTurnKey };
      }
      return null;
    }

    return Object.freeze({ readConfirmationState, readErrorState, readConversationLimitError, readTranscriptError, responseActionBarVisible });
  }

  globalThis.ChatGptTurnUiSignals = Object.freeze({ createTurnUiSignals });
})();
