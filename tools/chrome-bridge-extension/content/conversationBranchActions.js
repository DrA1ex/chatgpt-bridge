(() => {
  'use strict';

  function createConversationBranchActions({ getCurrentSession, getTurnNodes, getFinalAssistantNode, turnKey, turnRole,
    isGenerating, getActiveRequest, isUsableButton, isVisible, readUserTurnPromptText, extractFinalAnswer, schedulePageStatus, send, delay }) {
    const turnDom = globalThis.ChatGptTurnDom.createTurnDom();
    const moreLabel = /^(?:more actions|ещ[её] действия)$/i;
    const retryLabel = /^(?:retry|try again|regenerate|повторить)$/i;
    const editLabel = /^(?:edit message|редактировать сообщение)$/i;
    const versionsLabel = /^(?:view versions|просмотреть версии)$/i;
    const cancelLabel = /^(?:cancel|отменить)$/i;
    const comparablePrompt = value => String(value || '').replace(/\s+/g, ' ').trim();
    const draftText = value => String(value || '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();

    function readDraft(editor) {
      const paragraphs = [...editor.children];
      if (!editor.matches('.ProseMirror') || !paragraphs.length || !paragraphs.every(node => node.matches('p'))
        || [...editor.childNodes].some(node => node.nodeType === 3 && node.textContent.trim())) return draftText(editor.innerText);
      // innerText joins rendered paragraphs differently from the editor's
      // plain-text serialization. A trailing cursor break has no text value.
      const read = node => {
        if (node.nodeType === 3) return node.textContent;
        if (node.tagName === 'BR') return node.matches('.ProseMirror-trailingBreak') ? '' : '\n';
        return [...node.childNodes].map(read).join('');
      };
      return draftText(paragraphs.map(read).join('\n'));
    }

    async function waitForChange(check, signal, timeoutMs) {
      const deadline = Date.now() + timeoutMs;
      while (!signal?.aborted) {
        const value = check();
        if (value) return value;
        if (Date.now() >= deadline) break;
        await delay(80);
      }
      return null;
    }

    function userActionAvailable(button, scope) {
      if (button.disabled || button.getAttribute('aria-disabled') === 'true'
        || button.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      if (isUsableButton(button)) return true;
      // The hover bar keeps its controls in layout and accepts focus.
      const bar = button.closest('.turn-action-controls');
      return bar && scope.contains(bar) && button.getClientRects().length > 0
        && getComputedStyle(bar).getPropertyValue('--actions-opacity').trim() === '0';
    }

    function versionDialog() {
      const dialogs = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter(dialog =>
        isVisible(dialog) && [...dialog.querySelectorAll('h2, [role="heading"]')].some(heading =>
          /^(?:versions|версии)$/i.test(heading.textContent.trim())));
      return dialogs.length === 1 ? dialogs[0] : null;
    }

    function versionControls(dialog) {
      const buttons = [...dialog.querySelectorAll('button[aria-label]')].filter(isVisible);
      const previous = buttons.filter(button => /^(?:previous version|предыдущая версия)$/i.test(button.getAttribute('aria-label')));
      const next = buttons.filter(button => /^(?:next version|следующая версия)$/i.test(button.getAttribute('aria-label')));
      if (previous.length !== 1 || next.length !== 1 || previous[0].parentElement !== next[0].parentElement) return null;
      const label = previous[0].parentElement.textContent.trim();
      const current = /^(?:current version|текущая версия)$/i.test(label);
      const numbered = /^(?:version|версия)\s+(\d+)$/i.exec(label);
      if (!current && !numbered) return null;
      return { previous: previous[0], next: next[0], current, number: numbered && Number(numbered[1]) };
    }

    function versionMessages(dialog) {
      const selector = '[data-markdown-text-style="assistant-message"], .bg-user-message .whitespace-pre-wrap';
      return [...dialog.querySelectorAll(selector)].filter(node => isVisible(node) && !node.parentElement.closest(selector))
        .flatMap(node => {
          const role = node.matches('[data-markdown-text-style="assistant-message"]') ? 'assistant' : 'user';
          const text = extractFinalAnswer(node).answer;
          return text.trim() ? [{ role, text }] : [];
        });
    }

    async function handleConversationVersion({ commandId, sessionId, userMessageId, index, signal }) {
      const idle = () => getCurrentSession().id === sessionId && !getActiveRequest() && !isGenerating();
      let dialog;
      let result;
      let failure;
      try {
        const users = getTurnNodes().filter(turn => turnRole(turn) === 'user');
        const anchors = users.filter(turn => turnKey(turn) === userMessageId);
        if (signal?.aborted || !idle() || anchors.length !== 1) throw new Error('Open the matching message in the connected ChatGPT tab');
        if (versionDialog()) throw new Error('Close the open ChatGPT versions dialog before viewing versions from Codex UI');
        const [user] = anchors;
        const scope = turnDom.currentTurnContainer(user) || user.closest('[data-turn="user"]') || user;
        if (users.some(turn => turn !== user && scope.contains(turn))) throw new Error('Unable to isolate the requested message');
        const openers = [...scope.querySelectorAll('button[aria-label]')].filter(button =>
          versionsLabel.test(button.getAttribute('aria-label').trim()) && userActionAvailable(button, scope));
        if (openers.length === 0) {
          result = { version: null };
        } else {
          if (openers.length !== 1) throw new Error('Unable to isolate the ChatGPT versions action');
          openers[0].scrollIntoView({ block: 'nearest' });
          openers[0].focus({ preventScroll: true });
          openers[0].click();
          dialog = await waitForChange(() => idle() && versionDialog(), signal, 2200);
          if (!dialog) throw new Error('ChatGPT has not opened the versions dialog');
          const read = () => idle() && versionDialog() === dialog && versionControls(dialog);
          let controls = await waitForChange(() => {
            const state = read();
            return state?.number === 1 && !isUsableButton(state.previous) ? state : null;
          }, signal, 2200);
          for (let position = 1; position < index && controls; position += 1) {
            if (signal?.aborted || !isUsableButton(controls.next) || read()?.next !== controls.next) {
              controls = null;
              break;
            }
            controls.next.click();
            controls = await waitForChange(() => {
              const state = read();
              return state?.number === position + 1 || (state?.current && !isUsableButton(state.next)) ? state : null;
            }, signal, 2200);
          }
          if (!controls || signal?.aborted) throw new Error('The requested version is unavailable');
          const messages = versionMessages(dialog);
          if (!messages.length || JSON.stringify(messages).length > 500_000) throw new Error('This ChatGPT version could not be read');
          result = { version: { index, current: controls.current, hasNext: isUsableButton(controls.next), messages } };
        }
      } catch (error) {
        failure = error;
      } finally {
        if (dialog && getCurrentSession().id === sessionId && versionDialog() === dialog) {
          const buttons = [...dialog.querySelectorAll('button')].filter(button => isUsableButton(button)
            && /^(?:close dialog|закрыть диалог)$/i.test((button.getAttribute('aria-label') || button.textContent).trim()));
          if (buttons.length === 1) buttons[0].click();
          const closed = buttons.length === 1 && await waitForChange(() => versionDialog() !== dialog, undefined, 800);
          if (!closed) failure = new Error('Close the ChatGPT versions dialog in the connected tab');
        }
      }
      if (failure) send({ type: 'command.error', commandId, code: 'CHATGPT_VERSION_UNAVAILABLE', message: failure.message });
      else send({ type: 'command.result', commandId, resultType: 'conversation.version', sessionId, userMessageId, ...result });
    }

    function latestBoundary() {
      const turns = getTurnNodes();
      const userIndex = turns.findLastIndex(turn => turnRole(turn) === 'user');
      if (userIndex < 0) return null;
      const user = turns[userIndex];
      const answer = turns.slice(userIndex + 1).findLast(turn => turnRole(turn) === 'assistant');
      const node = answer && getFinalAssistantNode(answer);
      return { answer, node, userId: turnKey(user), messageId: turnDom.assistantMessageId(node) };
    }

    async function handleResponseRegenerate({ commandId, sessionId, userMessageId, assistantMessageId, signal }) {
      const current = () => getCurrentSession().id === sessionId && !getActiveRequest();
      const exact = boundary => current() && !isGenerating() && boundary?.userId === userMessageId
          && boundary.messageId === assistantMessageId;
      let activated = false;
      let opener;
      try {
        const boundary = current() && await waitForChange(() => {
          const visible = latestBoundary();
          return visible?.messageId ? visible : null;
        }, signal, 2200);
        if (!exact(boundary)) throw new Error('The requested answer is no longer the latest answer in this ChatGPT tab');
        const container = turnDom.currentTurnContainer(boundary.answer);
        const scope = container || boundary.answer;
        const openers = [...scope.querySelectorAll('button[aria-haspopup="menu"][aria-label]')]
          .filter(button => isUsableButton(button) && moreLabel.test(button.getAttribute('aria-label').trim())
            && (!container || turnDom.isResponseFooterAction(boundary.node, button)));
        if (openers.length !== 1) throw new Error('The answer actions menu is unavailable');
        [opener] = openers;
        if (signal?.aborted) throw new Error('Regeneration was cancelled');
        if (opener.getAttribute('aria-expanded') !== 'true') {
          opener.scrollIntoView({ block: 'nearest' });
          opener.click();
          const opened = await waitForChange(() => opener.getAttribute('aria-expanded') === 'true', signal, 220);
          if (!opened && !signal?.aborted && exact(latestBoundary()) && opener.getAttribute('aria-expanded') !== 'true') {
            opener.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType: 'mouse', button: 0, buttons: 1 }));
          }
        }
        const menuItem = () => {
          if (!exact(latestBoundary()) || opener.getAttribute('aria-expanded') !== 'true') return null;
          const menu = document.getElementById(opener.getAttribute('aria-controls'));
          if (!menu?.matches('[role="menu"]') || !isVisible(menu)) return null;
          const matches = [...menu.querySelectorAll('[role="menuitem"]')].filter(item => isVisible(item)
            && item.getAttribute('aria-disabled') !== 'true'
            && retryLabel.test((item.getAttribute('aria-label') || item.textContent).trim()));
          return matches.length === 1 ? matches[0] : null;
        };
        const retry = await waitForChange(menuItem, signal, 2200);
        if (signal?.aborted || !retry || menuItem() !== retry) throw new Error('The Retry action is unavailable for this answer');
        activated = true;
        retry.click();
        const started = await waitForChange(() => {
          if (!current()) return { changed: true };
          const latest = latestBoundary();
          if (latest?.userId !== userMessageId || latest.messageId === assistantMessageId) return null;
          return isGenerating() || latest.messageId ? { messageId: latest.messageId } : null;
        }, signal, 10_000);
        if (!started || started.changed) throw new Error('ChatGPT has not confirmed the retry. Refresh history before trying again.');
        schedulePageStatus();
        send({ type: 'response.regenerated', commandId, sessionId, userMessageId, assistantMessageId,
          replacementMessageId: started.messageId,
        });
      } catch (error) {
        if (!activated && opener?.getAttribute('aria-expanded') === 'true') {
          const menu = document.getElementById(opener.getAttribute('aria-controls'));
          menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        }
        send({ type: 'command.error', commandId, message: error.message,
          code: activated ? 'CHATGPT_REGENERATE_UNCERTAIN' : 'CHATGPT_REGENERATE_UNAVAILABLE', uncertain: activated,
        });
      }
    }

    async function handleUserMessageEdit({ commandId, sessionId, userMessageId, message, signal }) {
      const current = () => getCurrentSession().id === sessionId && !getActiveRequest();
      let submitted = false;
      let openedEditor;
      let ownedDraft = '';
      try {
        const users = getTurnNodes().filter(turn => turnRole(turn) === 'user');
        const anchors = users.filter(turn => turnKey(turn) === userMessageId);
        if (signal?.aborted || !current() || isGenerating() || anchors.length !== 1) {
          throw new Error('The requested message is no longer available for editing in this ChatGPT tab');
        }
        const previousIds = new Set(users.map(turnKey));
        const [user] = anchors;
        const scope = turnDom.currentTurnContainer(user) || user.closest('[data-turn="user"]') || user;
        if (users.some(turn => turn !== user && scope.contains(turn))) throw new Error('Unable to isolate the requested message');
        const editableForm = () => {
          if (!current() || !scope.isConnected || isGenerating()) return null;
          const matches = [...scope.querySelectorAll('form [contenteditable="true"][role="textbox"]')].filter(isVisible);
          return matches.length === 1 ? matches[0] : null;
        };
        if (editableForm()) throw new Error('Close the open ChatGPT message editor before editing from Codex UI');
        const openers = [...scope.querySelectorAll('button[aria-label]')].filter(button =>
          editLabel.test(button.getAttribute('aria-label').trim()) && userActionAvailable(button, scope));
        if (openers.length !== 1) throw new Error('The Edit message action is unavailable for this message');
        openers[0].scrollIntoView({ block: 'nearest' });
        openers[0].focus({ preventScroll: true });
        openers[0].click();
        const editor = await waitForChange(editableForm, signal, 2200);
        if (signal?.aborted || !editor) throw new Error('Unable to open the ChatGPT message editor');
        openedEditor = editor;
        ownedDraft = readDraft(editor);
        if (ownedDraft === draftText(message)) throw new Error('Change the message before submitting the edit');

        editor.focus();
        const selection = document.getSelection();
        const range = document.createRange();
        if (!selection || !range) throw new Error('Unable to select the original text');
        range.selectNodeContents(editor);
        selection.removeAllRanges();
        selection.addRange(range);
        document.execCommand('insertText', false, message);
        const submitControl = () => {
          if (editableForm() !== editor || readDraft(editor) !== draftText(message)) return null;
          const matches = [...editor.closest('form').querySelectorAll('button[type="submit"]')].filter(isUsableButton);
          return matches.length === 1 ? matches[0] : null;
        };
        const submit = await waitForChange(submitControl, signal, 2200);
        ownedDraft = draftText(message);
        if (signal?.aborted || !submit || submitControl() !== submit) throw new Error('ChatGPT has not accepted the edited draft');

        submitted = true;
        submit.click();
        const replacementUserMessageId = await waitForChange(() => {
          if (!current()) return null;
          const latestUser = getTurnNodes().findLast(turn => turnRole(turn) === 'user');
          const id = latestUser && turnKey(latestUser);
          return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id || '') && !previousIds.has(id)
            && comparablePrompt(readUserTurnPromptText(latestUser)) === comparablePrompt(message) && id;
        }, signal, 10_000);
        if (!replacementUserMessageId) throw new Error('ChatGPT has not confirmed the edit. Refresh history before trying again.');
        schedulePageStatus();
        send({ type: 'user_message.edited', commandId, sessionId, userMessageId, replacementUserMessageId });
      } catch (error) {
        if (!submitted && openedEditor?.isConnected && current() && readDraft(openedEditor) === ownedDraft) {
          const cancel = [...(openedEditor.closest('form')?.querySelectorAll('button[type="button"]') || [])]
            .filter(button => isUsableButton(button) && cancelLabel.test((button.getAttribute('aria-label') || button.textContent).trim()));
          if (cancel.length === 1) cancel[0].click();
        }
        send({ type: 'command.error', commandId, message: error.message,
          code: submitted ? 'CHATGPT_EDIT_UNCERTAIN' : 'CHATGPT_EDIT_UNAVAILABLE', uncertain: submitted,
        });
      }
    }

    return Object.freeze({ handleResponseRegenerate, handleUserMessageEdit, handleConversationVersion });
  }

  globalThis.ChatGptConversationBranchActions = Object.freeze({ createConversationBranchActions });
})();
