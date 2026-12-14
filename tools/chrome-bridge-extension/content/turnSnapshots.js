// Assistant/user turn anchoring, reasoning reconciliation, and terminal snapshots.
// Loaded as a classic MV3 content script before content.js.
(() => {
  'use strict';

  function createTurnSnapshots(deps = {}) {
    const {
      DOM_PARSER,
      buttonSignalText,
      collectArtifactsForAssistantNode,
      codeUiActionText,
      conversationIdFromUrl,
      createResponseParserPass,
      delay,
      diagnostic,
      domPathForNode,
      emitChatEvent,
      extractResponseBlocks,
      finalizationControlRoots,
      findChatMain,
      findContinueButton,
      findSendButton,
      findStopButton,
      getActiveRequest,
      isVisible,
      mergeParserAudits,
      nextThinkingNodeToken,
      normalizeMarkdown,
      normalizeText,
      parserAuditForRoot,
      safeOuterHtml,
      setRequestPhase,
      simpleHash,
      thinkingNodeTokens,
      thinkingStateByTurn,
      visibleText,
    } = deps;

    for (const [name, value] of Object.entries({
      collectArtifactsForAssistantNode,
      setRequestPhase,
    })) {
      if (typeof value !== 'function') throw new TypeError(`ChatGPT turn snapshots requires dependency ${name}`);
    }
const TURN_DOM_FACTORY = globalThis.ChatGptTurnDom;
if (!TURN_DOM_FACTORY) throw new Error('ChatGPT turn DOM was not loaded before turnSnapshots.js');
const turnDom = TURN_DOM_FACTORY.createTurnDom();
const { getTurnNodes, getFinalAssistantNode, key: turnKey, role: turnRole } = turnDom;
const ANSWER_RENDERER = '[class*="DilResponseRoot-"]';
function getAssistantNodes(turns = getTurnNodes()) {
  return turns.filter(turn => turnRole(turn) === 'assistant');
}
function getAssistantNodeFromTurn(turn) {
  if (!turn) return null;
  if (turnRole(turn) === 'assistant') return turn;
  return getFinalAssistantNode(turn);
}
const USER_TURN_STATE_FACTORY = globalThis.ChatGptUserTurnState;
if (!USER_TURN_STATE_FACTORY) throw new Error('ChatGPT user-turn state module was not loaded before turnSnapshots.js');
const { classifyUserTurnError, readSubmittedUserTurnError, readUserTurnPromptText } = USER_TURN_STATE_FACTORY.createUserTurnState({
  getTurnNodes, isVisible, normalizeText, turnKey, turnRole, visibleText,
});
function requestTurnRecords({ includeText = false } = {}) {
  return getTurnNodes().map((turn, index) => ({
    turn,
    index,
    key: turnKey(turn, index),
    role: turnRole(turn),
    text: includeText ? (turnRole(turn) === 'user' ? readUserTurnPromptText(turn) : visibleText(turn)) : '',
  }));
}
function resetAssistantAnchorAfterSteer(request, candidate) {
  const previousAssistantTurnKey = request.assistantTurnKey || '';
  request.update('request.anchor_updated', {
    assistantTurnKey: '',
    assistantTurnIndex: -1,
  });
  request.update('request.diagnostic_updated', {
    assistantTurnLogged: false,
    assistantTurnMissingLogged: false,
  });
  request.update('request.executor_updated', {
    steerWaitStartedAt: 0,
    steerWaitExpiredAt: 0,
  });
  diagnostic('steer.turn.reanchored', {
    requestId: request.requestId,
    submittedUserTurnKey: candidate.key,
    submittedUserTurnIndex: candidate.index,
    previousAssistantTurnKey,
  });
  emitChatEvent(request, 'steer.turn.reanchored', {
    submittedUserTurnKey: candidate.key,
    submittedUserTurnIndex: candidate.index,
    previousAssistantTurnKey,
  });
}
function adoptSubmittedUserTurn(request, baselineTurnKeys, { kind = 'prompt', replace = false } = {}) {
  if (!request || (!replace && request.submittedUserTurnKey)) return null;
  const records = requestTurnRecords({ includeText: true });
  const baseline = baselineTurnKeys instanceof Set ? baselineTurnKeys : new Set(baselineTurnKeys || []);
  const expectedText = String(request.pendingSubmittedTurnExpectedText || '');
  const candidate = DOM_PARSER.selectLatestMatchingNewTurnRecord(records, baseline, 'user', expectedText);
  if (!candidate) {
    const unmatched = DOM_PARSER.turnsAfterBaseline(records, baseline, 'user') ?? [];
    if (unmatched.length && expectedText) {
      const mismatchSignature = unmatched.map((record) => `${record.key}:${simpleHash(record.text || '')}`).join('|');
      if (mismatchSignature !== request.lastUserTurnMismatchSignature) {
        request.update('request.diagnostic_updated', { lastUserTurnMismatchSignature: mismatchSignature });
        diagnostic(`${kind}.user_turn_text_mismatch`, {
          requestId: request.requestId,
          expectedTextHash: simpleHash(expectedText),
          candidates: unmatched.map((record) => ({ key: record.key, index: record.index, textHash: simpleHash(record.text || ''), textLength: String(record.text || '').length })),
        });
      }
    }
    return null;
  }
  const previousSubmittedUserTurnKey = request.submittedUserTurnKey || '';
  const changed = candidate.key !== previousSubmittedUserTurnKey;
  request.update('request.anchor_updated', {
    submittedUserTurnKey: candidate.key,
    submittedUserTurnIndex: candidate.index,
    pendingSubmittedTurnBaseline: null,
    pendingSubmittedTurnKind: '',
    pendingSubmittedTurnExpectedText: '',
  });
  request.update('request.diagnostic_updated', { lastUserTurnMismatchSignature: '' });

  if (kind === 'steer' && changed) resetAssistantAnchorAfterSteer(request, candidate);

  const eventName = kind === 'steer' ? 'steer_user_turn.captured' : 'submitted_user_turn.captured';
  diagnostic(eventName, {
    requestId: request.requestId,
    turnKey: candidate.key,
    turnIndex: candidate.index,
    textLength: candidate.text.length,
    textHash: simpleHash(candidate.text),
    promptHash: request.promptHash || '',
    previousSubmittedUserTurnKey,
  });
  emitChatEvent(request, kind === 'steer' ? 'steer_user_turn.captured' : 'user_turn.captured', {
    turnKey: candidate.key,
    turnIndex: candidate.index,
    textLength: candidate.text.length,
    textHash: simpleHash(candidate.text),
    promptHash: request.promptHash || '',
    previousSubmittedUserTurnKey,
  });
  setRequestPhase(request, 'waiting_for_assistant_turn', {
    submittedUserTurnKey: candidate.key,
    submittedUserTurnIndex: candidate.index,
    reanchoredAfterSteer: kind === 'steer',
  });
  return candidate;
}
async function waitForSubmittedUserTurnAnchor(request, baselineTurnKeys, { kind = 'prompt', replace = false, timeoutMs = 5_000 } = {}) {
  const baseline = baselineTurnKeys instanceof Set ? baselineTurnKeys : new Set(baselineTurnKeys || []);
  const alreadyCaptured = () => {
    const key = String(request?.submittedUserTurnKey || '');
    if (!key || baseline.has(key)) return null;
    return { key, index: request.submittedUserTurnIndex, reason: 'already_captured_by_dom_monitor' };
  };
  const started = Date.now();
  diagnostic(`${kind}.user_turn_anchor_wait.started`, {
    requestId: request?.requestId || '',
    timeoutMs,
    baselineCount: baseline.size,
    expectedTextHash: simpleHash(String(request?.pendingSubmittedTurnExpectedText || '')),
  });
  while (Date.now() - started < timeoutMs) {
    const existing = alreadyCaptured();
    if (existing) return existing;
    const candidate = adoptSubmittedUserTurn(request, baseline, { kind, replace });
    if (candidate) return candidate;
    await delay(100);
  }
  diagnostic(`${kind}.user_turn_anchor_pending`, {
    requestId: request?.requestId || '',
    timeoutMs,
    turnCount: getTurnNodes().length,
  });
  return null;
}
function refreshRequestTurnAnchors(request) {
  if (!request || !request.turnCaptureArmed) return;
  if (request.pendingSubmittedTurnBaseline) {
    adoptSubmittedUserTurn(request, request.pendingSubmittedTurnBaseline, {
      kind: request.pendingSubmittedTurnKind || 'steer',
      replace: true,
    });
    return;
  }
  if (request.submittedUserTurnKey) return;
  const baseline = request.baselineTurnKeys instanceof Set ? request.baselineTurnKeys : new Set();
  adoptSubmittedUserTurn(request, baseline, { kind: 'prompt', replace: false });
}

function findAssistantTurnAfterSubmittedUser(request) {
  const records = requestTurnRecords();
  if (!records.length) return { node: null, turns: [], reason: 'no_turns' };
  if (!request?.submittedUserTurnKey) return { node: null, turns: records.map((record) => record.turn), reason: 'no_submitted_user_turn' };

  let selectedRecord = turnDom.selectAssistantForSubmittedUser(
    records,
    request.submittedUserTurnKey,
    (items, key) => DOM_PARSER.selectLatestTurnAfterRecord(items, key, 'assistant'),
  );
  const turns = records.map((record) => record.turn);
  const submittedVisible = records.some(record => record.role === 'user' && record.key === request.submittedUserTurnKey);
  let recoveredAnchor = false;
  if (!selectedRecord && !submittedVisible && request.assistantTurnKey) {
    // The assistant key was bound while the submitted user was visible.
    // Virtualization may now remove the user but keep the exact response.
    const matches = records.filter(record => record.role === 'assistant' && record.key === request.assistantTurnKey);
    if (matches.length === 1) {
      selectedRecord = matches[0];
      recoveredAnchor = true;
    }
  }
  if (!selectedRecord) {
    const startIndex = records.findIndex((record) => record.key === request.submittedUserTurnKey);
    return {
      node: null,
      turns,
      reason: startIndex < 0 ? 'submitted_user_turn_not_found' : 'no_assistant_turn_after_submitted_user',
      startIndex,
    };
  }
  const node = getAssistantNodeFromTurn(selectedRecord.turn);
  if (!node) return { node: null, turns, reason: 'assistant_turn_has_no_node', startIndex: selectedRecord.index };
  return {
    node,
    turn: selectedRecord.turn,
    turns,
    index: selectedRecord.index,
    key: selectedRecord.key,
    reason: recoveredAnchor ? 'anchored_assistant_after_virtualization' : 'selected_after_submitted_user',
    userTurnKey: recoveredAnchor ? request.submittedUserTurnKey : precedingUserKey(turns, selectedRecord.index),
  };
}

function findAssistantTurns(limit = 5) {
  const turns = getTurnNodes();
  const assistantNodes = getAssistantNodes(turns);
  const all = [];
  const seenNodes = new Set();
  const seenKeys = new Set();
  const scanLimit = Math.max(Number(limit) || 5, 40);
  const pushCandidate = (candidate) => {
    if (!candidate?.node || seenNodes.has(candidate.node)) return;
    const key = candidate.key || turnKey(candidate.turn, candidate.index) || candidate.node.getAttribute('data-message-id') || '';
    if (key && seenKeys.has(key)) return;
    seenNodes.add(candidate.node);
    if (key) seenKeys.add(key);
    all.push({ ...candidate, key });
  };

  for (let index = assistantNodes.length - 1; index >= 0 && all.length < scanLimit; index -= 1) {
    const turn = assistantNodes[index];
    const turnIndex = turns.indexOf(turn);
    const node = getAssistantNodeFromTurn(turn);
    pushCandidate({ node, turn, turns, index: turnIndex, key: turnKey(turn, turnIndex), reason: 'assistant_turn' });
  }

  return all;
}

function isMeaningfulRecoverySnapshot(snapshot) {
  if (!snapshot) return false;
  if (Array.isArray(snapshot.artifacts) && snapshot.artifacts.length) return true;
  // Recovery candidates must be actual assistant output. A transient
  // reasoning/tool snapshot is useful diagnostics, but it is not a response
  // that can safely replace the normal result pipeline.
  const answer = normalizeText(snapshot.answer || '');
  if (!answer) return false;
  if (/^(thinking|think|thinking stopped|thinking остановлено|остановлено|мысли остановлены)$/i.test(answer)) return false;
  return true;
}

function precedingUserKey(turns, index) {
  for (let i = index - 1; i >= 0; i -= 1) {
    if (turnRole(turns[i]) === 'user') return turnKey(turns[i]);
  }
  return '';
}

function readSnapshotForCandidate(selected, candidateIndex = 1) {
  const assistantCount = getAssistantNodes(selected?.turns || []).length;
  if (!selected?.node) return { answer: '', thinking: '', progress: '', progressItems: [], raw: '', count: assistantCount, turnCount: selected?.turns?.length || 0, format: 'none', artifacts: [], reason: selected?.reason || 'no_assistant_node', candidateIndex };
  const snapshot = readAssistantNodeSnapshot(selected.node, { count: assistantCount, turnCount: selected.turns.length, turns: selected.turns, turnNode: turnDom.currentTurnContainer(selected.turn), reason: selected.reason, turnKey: selected.key || '', turnIndex: selected.index ?? -1, userTurnKey: precedingUserKey(selected.turns, selected.index), candidateIndex });
  return { ...snapshot, turnKey: selected.key || '', turnIndex: selected.index ?? -1, userTurnKey: precedingUserKey(selected.turns, selected.index), candidateIndex };
}

function readRecoverySnapshots(limit = 5) {
  const displayLimit = Math.max(1, Math.min(20, Number(limit) || 5));
  const selected = [];
  const seen = new Set();
  const snapshots = findAssistantTurns(Math.max(displayLimit, 40))
    .map((candidate, index) => readSnapshotForCandidate(candidate, index + 1))
    .filter(isMeaningfulRecoverySnapshot);

  const add = (snapshot) => {
    // The two passes reuse these exact snapshot objects. Equal text from
    // distinct anonymous turns is not evidence of duplicate messages.
    if (seen.has(snapshot)) return;
    seen.add(snapshot);
    selected.push({ ...snapshot, candidateIndex: selected.length + 1 });
  };

  // Keep recent useful assistant messages first.
  for (const snapshot of snapshots) {
    if (selected.length >= displayLimit) break;
    add(snapshot);
  }

  // Always include visible artifact-bearing messages if they were not among
  // the first displayLimit responses. This is the important recovery path for
  // inline buttons like “скачать обновлённый ZIP”.
  for (const snapshot of snapshots) {
    if (!Array.isArray(snapshot.artifacts) || !snapshot.artifacts.length) continue;
    add(snapshot);
    if (selected.length >= Math.max(displayLimit, 12)) break;
  }

  return selected;
}

function findLatestAssistantTurn(index = 1) {
  const candidateIndex = Math.max(1, Number(index) || 1);
  const turns = getTurnNodes();
  let seenAssistants = 0;
  for (let turnIndex = turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const turn = turns[turnIndex];
    if (turnRole(turn) !== 'assistant') continue;
    const node = getAssistantNodeFromTurn(turn);
    if (!node) continue;
    seenAssistants += 1;
    if (seenAssistants !== candidateIndex) continue;
    const userTurnKey = precedingUserKey(turns, turnIndex);
    const latestUser = candidateIndex === 1 ? turns.findLast(item => turnRole(item) === 'user') : null;
    const transcriptError = latestUser && userTurnKey === turnKey(latestUser) ? readTranscriptError(latestUser, turn) : null;
    return readAssistantNodeSnapshot(node, {
      count: seenAssistants, turnCount: turns.length, turns, turnNode: turnDom.currentTurnContainer(turn), reason: 'latest_assistant_turn',
      turnKey: turnKey(turn, turnIndex), turnIndex, userTurnKey, candidateIndex, transcriptError,
    });
  }

  return { answer: '', thinking: '', progress: '', progressItems: [], raw: '', count: seenAssistants, turnCount: turns.length, format: 'none', artifacts: [], reason: 'no_assistant_node', turnKey: '', turnIndex: -1, candidateIndex };
}

function readLatestAssistantSnapshot(index = 1) {
  return findLatestAssistantTurn(index);
}

function readAssistantSnapshotByTurnKey(key = '') {
  const expectedKey = String(key || '');
  if (!expectedKey) return null;
  const turns = getTurnNodes();
  for (let index = 0; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turnKey(turn, index) !== expectedKey) continue;
    const node = turnRole(turn) === 'assistant' ? getAssistantNodeFromTurn(turn) : null;
    if (!node) return null;
    return readAssistantNodeSnapshot(node, { count: getAssistantNodes(turns).length, turnCount: turns.length, turns, turnNode: turnDom.currentTurnContainer(turn), reason: 'turn_key_recovery', turnKey: expectedKey, turnIndex: index, userTurnKey: precedingUserKey(turns, index) });
  }
  return null;
}

// A read-only presentation snapshot. Do not update active-request anchors,
 // reconcile reasoning state, collect artifacts, or scroll a generating tab.
function readVisibleHistory() {
  const messages = [];
  for (const [index, turn] of getTurnNodes().entries()) {
    const role = turnRole(turn);
    if (role !== 'user' && role !== 'assistant') continue;
    const finalNode = role === 'assistant' ? getFinalAssistantNode(turn) : null;
    const text = role === 'user' ? readUserTurnPromptText(turn)
      : extractFinalAnswer(finalNode, collectExplicitThinkingCandidates(turn, finalNode)
        .map((candidate) => candidate._exclusionRoot || candidate._element)).answer;
    if (!text?.trim()) continue;
    // Anonymous presentation nodes can be shown in this one snapshot but
    // are not request anchors and are never used to reconcile live turns.
    const key = turnDom.assistantMessageId(finalNode) || turnKey(turn);
    messages.push({ id: key ? `${role}:${key}` : `visible:${index}`, role, text });
  }
  return messages;
}

// Expand overlapping virtualized windows only during an idle history import.
async function readOlderVisibleHistory(canScroll) {
  let messages = readVisibleHistory();
  const host = document.querySelector('[data-app-action-timeline-scroll], .thread-scroll-container');
  if (!host || !canScroll() || !messages.length || messages.some(message => message.id.startsWith('visible:'))) return messages;
  const initialTop = host.scrollTop;
  const initialHeight = host.scrollHeight;
  const wasAtBottom = initialHeight - initialTop - host.clientHeight < 10;
  try {
    const deadline = Date.now() + 16_000;
    let unchanged = 0;
    for (let step = 0; step < 45 && canScroll() && Date.now() < deadline; step++) {
      const before = host.scrollTop;
      const height = host.scrollHeight;
      host.scrollTop = Math.max(0, before - Math.max(100, host.clientHeight * 0.5));
      await delay(250);
      if (!canScroll() || !host.isConnected) break;
      const window = readVisibleHistory();
      if (window.some(message => message.id.startsWith('visible:'))) break;
      const firstKnown = window.findIndex(message => message.id === messages[0].id);
      if (firstKnown > 0) {
        const known = new Set(messages.map(message => message.id));
        const prefix = window.slice(0, firstKnown).filter(message => !known.has(message.id));
        if (JSON.stringify([...prefix, ...messages]).length > 500_000) break;
        messages = [...prefix, ...messages];
        unchanged = 0;
      } else if (host.scrollHeight !== height || host.scrollTop !== before) {
        unchanged = 0;
      } else if (host.querySelector('[data-rail-chat-transcript] > div [data-loading-indicator]')) {
        // Earlier pages are asynchronous. A stationary scroll position
        // while the transcript loader is visible is not the start of history.
        unchanged = 0;
      } else if (++unchanged >= 6) break;
    }
  } finally {
    if (canScroll() && host.isConnected) {
      host.scrollTop = wasAtBottom ? host.scrollHeight : initialTop + host.scrollHeight - initialHeight;
    }
  }
  return messages;
}

function readRecentAssistantSnapshots(limit = 5) {
  return readRecoverySnapshots(limit);
}

function readAssistantSnapshot(requestOrBaseline) {
  if (requestOrBaseline && typeof requestOrBaseline === 'object') {
    const request = requestOrBaseline;
    const selected = findAssistantTurnAfterSubmittedUser(request);
    const latestUserIndex = selected.turns.findLastIndex(turn => turnRole(turn) === 'user');
    const latestUserTurn = selected.turns[latestUserIndex];
    const ownsLatestUser = request.submittedUserTurnKey && latestUserTurn && turnKey(latestUserTurn, latestUserIndex) === request.submittedUserTurnKey;
    const limitError = ownsLatestUser ? readConversationLimitError(latestUserTurn) : null;
    const transcriptError = ownsLatestUser && !limitError ? readTranscriptError(latestUserTurn, selected.turn) : null;
    if (!limitError && selected.node) return readAssistantNodeSnapshot(selected.node, {
      count: getAssistantNodes(selected.turns).length, turnCount: selected.turns.length, turns: selected.turns,
      turnNode: turnDom.currentTurnContainer(selected.turn), reason: selected.reason, turnKey: selected.key || '',
      turnIndex: selected.index ?? -1, userTurnKey: selected.userTurnKey || precedingUserKey(selected.turns, selected.index),
      captureSourceHtml: Boolean(request.options?.captureDomTimeline), request, transcriptError,
    });

    // A failed ChatGPT submission is rendered on the submitted user turn and
    // may never create an assistant node. Preserve that exact boundary instead
    // of falling back to an older response or waiting for liveness expiry.
    const scopedError = limitError || transcriptError;
    const userTurnError = scopedError ? { ...scopedError, userTurnKey: request.submittedUserTurnKey } : readSubmittedUserTurnError(request);
    const nodes = getAssistantNodes();
    return {
      answer: '', thinking: '', progress: '', progressItems: [], raw: '', count: nodes.length,
      format: 'none', artifacts: [], reason: scopedError?.kind || (userTurnError.hasError ? 'submitted_user_turn_error' : selected.reason),
      turnCount: selected.turns.length, phase: userTurnError.hasError ? DOM_PARSER.PHASE.ERROR : DOM_PARSER.PHASE.ASSISTANT_PLACEHOLDER,
      userTurnKey: scopedError ? userTurnError.userTurnKey : '',
      hasError: userTurnError.hasError, errorText: userTurnError.text, errorCode: userTurnError.code,
      errorKind: userTurnError.kind, errorRetryable: userTurnError.retryable,
      errorUserTurnKey: userTurnError.userTurnKey,
    };
  }

  const nodes = getAssistantNodes();
  if (!nodes.length) return { answer: '', thinking: '', progress: '', progressItems: [], raw: '', count: 0, format: 'none', artifacts: [], reason: 'no_nodes' };
  const safeBaselineCount = Math.max(0, Number(requestOrBaseline) || 0);
  if (nodes.length <= safeBaselineCount) return { answer: '', thinking: '', progress: '', progressItems: [], raw: '', count: nodes.length, format: 'none', artifacts: [], reason: 'baseline_not_exceeded' };
  const candidateNodes = nodes.slice(safeBaselineCount);
  const node = candidateNodes[candidateNodes.length - 1];
  if (!node) return { answer: '', thinking: '', progress: '', progressItems: [], raw: '', count: nodes.length, format: 'none', artifacts: [], reason: 'no_candidate' };
  return readAssistantNodeSnapshot(node, { count: nodes.length, reason: 'baseline_candidate' });
}

function directChildContaining(parent, descendant) {
  if (!parent || !descendant) return null;
  return Array.from(parent.children || []).find((child) => child === descendant || child.contains?.(descendant)) || null;
}

function isMeaningfulVisibleElement(element) {
  if (!element || !isVisible(element)) return false;
  if (element.matches?.('script, style, noscript, .sr-only, [aria-hidden="true"]')) return false;
  if (element.matches?.('[data-testid="copy-turn-action-button"]')) return false;
  if (element.matches?.('[data-testid*="turn-action" i], [data-testid*="message-action" i]')) return false;
  if (element.matches?.('[role="group"][aria-label]')) {
    const label = `${element.getAttribute('aria-label') || ''} ${element.getAttribute('data-testid') || ''}`;
    if (/action|response|message|действ|ответ/i.test(label)) return false;
  }
  if (!element.querySelector?.('[data-message-author-role="assistant"]')
    && element.querySelector?.('[data-testid="copy-turn-action-button"]')) return false;
  const text = visibleText(element);
  if (DOM_PARSER.isAssistantAuthorLabel(text)) return false;
  return Boolean(text || element.querySelector?.('pre, code, img, a[href], button, [role="status"], [aria-live], [data-testid^="cot-v5-"]'));
}

function findMessageStack(turn, finalNode) {
  if (!turn || !finalNode) return { stack: turn || finalNode, finalBranch: finalNode };
  let branch = finalNode;
  let parent = finalNode.parentElement;
  while (parent && (parent === turn || turn.contains?.(parent))) {
    const finalBranch = directChildContaining(parent, finalNode) || branch;
    const children = Array.from(parent.children || []).filter(isMeaningfulVisibleElement);
    const finalIndex = children.indexOf(finalBranch);
    if (finalIndex > 0) return { stack: parent, finalBranch };
    if (parent === turn) break;
    branch = parent;
    parent = parent.parentElement;
  }
  return { stack: finalNode.parentElement || turn, finalBranch: finalNode };
}

function findTemporaryMessageStack(turn) {
  if (!turn) return null;
  let current = turn;
  for (let depth = 0; depth < 8; depth += 1) {
    const children = Array.from(current.children || []).filter(isMeaningfulVisibleElement);
    if (children.length !== 1) break;
    const child = children[0];
    if (child.matches?.('[data-testid^="cot-v5-"], [role="status"], [aria-live], [aria-busy="true"], pre, code')) break;
    current = child;
  }
  return current;
}

function blockTestIds(element) {
  if (!element) return [];
  const ids = [];
  const own = element.getAttribute?.('data-testid');
  if (own) ids.push(own);
  for (const child of Array.from(element.querySelectorAll?.('[data-testid]') || [])) {
    const value = child.getAttribute('data-testid');
    if (value) ids.push(value);
  }
  return Array.from(new Set(ids)).slice(0, 40);
}

function blockIsActive(element) {
  if (!element) return false;
  const activeSelector = [
    '[aria-busy="true"]',
    '[data-state="loading"]',
    '[data-state="running"]',
    '[data-state="pending"]',
    '[data-state="streaming"]',
    '[data-status="running"]',
    '[data-status="pending"]',
  ].join(',');
  if (element.matches?.(activeSelector) || element.querySelector?.(activeSelector)) return true;
  if (element.matches?.('[role="progressbar"]') || element.querySelector?.('[role="progressbar"]')) return true;
  const testIdSignal = blockTestIds(element).join(' ');
  if (/spinner|loading|running|pending|streaming|progress/i.test(testIdSignal)) return true;

  // Text is only a fallback for compact status labels. Tool source/output can
  // legitimately contain words such as "running" and must not keep a
  // completed turn permanently active.
  const hasCode = Boolean(element.matches?.('pre, code') || element.querySelector?.('pre, code'));
  const text = normalizeText(visibleText(element));
  const signal = `${element.getAttribute?.('aria-label') || ''} ${element.getAttribute?.('data-state') || ''} ${text}`;
  return !hasCode
    && text.length <= 180
    && /^(?:running|working|processing|loading|in progress|выполняется|обрабатывается|загрузка)(?:\b|\s|[.…])/i.test(normalizeText(signal));
}

function thinkingNodeToken(element) {
  if (!element) return '';
  let token = thinkingNodeTokens.get(element);
  if (!token) {
    token = nextThinkingNodeToken();
    thinkingNodeTokens.set(element, token);
  }
  return token;
}

function hasClassToken(element, token) {
  return Boolean(element?.classList?.contains?.(token));
}

function isThinkingUiExcluded(element) {
  if (!element) return true;
  if (element.closest?.('form, [data-testid*="composer" i], pre, code, [data-testid="webpage-citation-pill"]')) return true;
  if (element.closest?.('[data-testid="copy-turn-action-button"], [data-testid*="turn-action" i], [data-testid*="message-action" i], [role="group"][aria-label*="action" i]')) return true;
  if (element.closest?.('[data-testid*="artifact" i], [data-testid*="file" i]')) return true;
  const interactive = element.closest?.('button, [role="button"], a[href]');
  if (interactive && !interactive.querySelector?.('[data-testid^="cot-v5-"]')) {
    const signal = buttonSignalText(interactive);
    if (/copy|download|save|open file|regenerate|retry|share|edit|копир|скач|сохран|открыть файл|повтор|поделиться|редакт/i.test(signal)) return true;
  }
  return false;
}

function nearestThinkingScope(element, turn) {
  let current = element;
  while (current && current !== turn) {
    if (current.hasAttribute?.('data-start') && current.hasAttribute?.('data-end')) return current;
    if (current.hasAttribute?.('data-item-anchor') || current.hasAttribute?.('data-transition-position')) return current;
    const testId = current.getAttribute?.('data-testid') || '';
    if (testId && !/^cot-v5-(?:tool-icon-pile|native-tool-icon)$/i.test(testId)) return current;
    current = current.parentElement;
  }
  return element;
}

function thinkingStructuralHint(element, turn, ordinal = 0) {
  const scope = nearestThinkingScope(element, turn);
  const attributes = [
    scope?.getAttribute?.('data-testid') || '',
    scope?.getAttribute?.('data-start') || '',
    scope?.getAttribute?.('data-end') || '',
    scope?.getAttribute?.('data-item-anchor') || '',
    scope?.getAttribute?.('data-transition-position') || '',
    scope?.getAttribute?.('role') || '',
    scope?.tagName?.toLowerCase?.() || '',
  ].filter(Boolean).join('|');
  return `${attributes || 'thinking-slot'}:${ordinal}`;
}

function thinkingLabelText(element) {
  if (!element) return '';
  const clone = element.cloneNode?.(true);
  if (!clone) return visibleText(element);
  for (const excluded of Array.from(clone.querySelectorAll?.('[data-testid^="cot-v5-"], svg, [aria-hidden="true"], [hidden], [inert], .sr-only') || [])) excluded.remove();
  return normalizeText(clone.innerText || clone.textContent || '');
}

function stripNestedThinkingLabels(value, labels = []) {
  let output = normalizeText(value);
  for (const label of [...new Set(labels.map(normalizeText).filter(Boolean))].sort((a, b) => b.length - a.length)) {
    const pattern = label.split(/\s+/)
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+');
    output = normalizeText(output.replace(new RegExp(`(^|\\s+)${pattern}(?=\\s+|$)`, 'giu'), '$1'));
  }
  return output.replace(/\n{2,}/g, '\n');
}

function isReasoningTransitionContext(element, turn, finalNode) {
  if (!element || !turn?.contains?.(element)) return false;
  if (hasClassToken(element, 'loading-shimmer-tertiary')) return true;
  if (element.querySelector?.('[data-testid^="cot-v5-"]') || element.closest?.('[data-testid^="cot-v5-"]')) return true;
  const transition = element.closest?.('[data-item-anchor], [data-transition-position]');
  if (!transition || !turn.contains(transition)) return false;
  if (!hasClassToken(element, 'text-token-text-tertiary') && !element.querySelector?.('.text-token-text-tertiary')) return false;
  if (finalNode && !finalNode.contains(element)) {
    const { stack, finalBranch } = findMessageStack(turn, finalNode);
    const children = Array.from(stack?.children || []);
    const elementBranch = directChildContaining(stack, element);
    return elementBranch && finalBranch && children.indexOf(elementBranch) < children.indexOf(finalBranch);
  }
  return true;
}

function collectExplicitThinkingCandidates(turn, finalNode) {
  if (!turn?.querySelectorAll) return [];
  const roots = [];
  const add = (element) => {
    if (!element || !isVisible(element) || isThinkingUiExcluded(element)) return;
    if (!turn.contains(element)) return;
    // A tertiary history wrapper may contain the live shimmer; keep the narrowest node.
    if (roots.includes(element) || roots.some((root) => element.contains?.(root))) return;
    for (let index = roots.length - 1; index >= 0; index -= 1) if (roots[index].contains?.(element)) roots.splice(index, 1);
    roots.push(element);
  };

  for (const element of Array.from(turn.querySelectorAll('.loading-shimmer-tertiary'))) add(element);
  for (const marker of Array.from(turn.querySelectorAll('[data-testid^="cot-v5-"]'))) {
    add(marker.closest?.('button, [role="button"]') || marker.parentElement);
  }
  for (const element of Array.from(turn.querySelectorAll('.text-token-text-tertiary'))) {
    if (!isReasoningTransitionContext(element, turn, finalNode)) continue;
    add(element.closest?.('button, [role="button"]') || element);
  }

  return roots.map((element, index) => {
    const text = thinkingLabelText(element);
    const testIds = blockTestIds(element);
    const shimmer = hasClassToken(element, 'loading-shimmer-tertiary') || Boolean(element.querySelector?.('.loading-shimmer-tertiary'));
    const cot = testIds.some((value) => /^cot-v5-/i.test(value));
    const active = shimmer || blockIsActive(element);
    return {
      _element: element,
      _exclusionRoot: nearestThinkingScope(element, turn) || element,
      index,
      text,
      kind: element.querySelector?.('pre, code') ? 'tool_status' : 'thinking',
      active,
      state: active ? 'active' : 'completed',
      nodeToken: thinkingNodeToken(element),
      structuralHint: thinkingStructuralHint(element, turn, index),
      source: cot ? 'cot-v5' : shimmer ? 'loading-shimmer-tertiary' : 'tertiary-transition',
      testIds,
    };
  }).filter((candidate) => candidate.text);
}

function thinkingRegistryForTurn(turnId = '') {
  const key = String(turnId || 'unknown-turn');
  if (!thinkingStateByTurn.has(key)) thinkingStateByTurn.set(key, { turnId: key, scan: 0, nextSequence: 1, records: [] });
  while (thinkingStateByTurn.size > 24) thinkingStateByTurn.delete(thinkingStateByTurn.keys().next().value);
  return thinkingStateByTurn.get(key);
}

function reconcileThinkingCandidates(turnId, candidates, options = {}) {
  const reconciled = DOM_PARSER.reconcileThinkingBlocks(turnId ? thinkingRegistryForTurn(turnId) : {}, candidates, {
    turnId,
    now: Date.now(),
    finalSeen: Boolean(options.finalSeen),
  });
  if (turnId) thinkingStateByTurn.set(String(turnId), reconciled.state);
  return reconciled;
}

function readVisibleBlock(element, index, finalNode = null) {
  const final = Boolean(finalNode && (element === finalNode || element.contains?.(finalNode)));
  const textRoot = final ? finalNode : element;
  const text = visibleText(textRoot);
  const testIds = blockTestIds(element);
  const block = {
    index,
    final,
    text,
    testIds,
    role: element.getAttribute?.('role') || '',
    state: element.getAttribute?.('data-state') || null,
    ariaBusy: element.getAttribute?.('aria-busy') || null,
    expanded: element.hasAttribute?.('aria-expanded') ? element.getAttribute('aria-expanded') === 'true' : null,
    hasCode: Boolean(element.matches?.('pre, code') || element.querySelector?.('pre')),
    active: !final && blockIsActive(element),
    key: `${testIds[0] || element.tagName || 'block'}:${simpleHash(`${testIds.join('|')}|${text}`)}`,
    nodeToken: thinkingNodeToken(element),
    structuralHint: thinkingStructuralHint(element, element.closest?.('[data-turn]') || null, index),
    _element: element,
  };
  return { ...block, kind: DOM_PARSER.classifyVisibleBlock(block) };
}

function readGroupedActivityHeaders(turn, active, finalNode) {
  const blocks = [];
  // The current activity header's disclosure button targets a sibling label.
  // The enclosing row also contains the tool body and animated copies.
  for (const header of turn.querySelectorAll('[class~="group/activity-header"]')) {
    if (!isVisible(header) || header.closest('[inert], [data-response-body]') || finalNode?.contains(header)) continue;
    const children = Array.from(header.children);
    const control = children.find(child => child.matches('button[aria-expanded][aria-labelledby]'));
    const labelId = control?.getAttribute('aria-labelledby');
    if (!labelId) continue;
    const label = children.find(child => child.getAttribute('id') === labelId);
    if (!isVisible(label)) continue;
    const text = thinkingLabelText(label);
    if (!text || DOM_PARSER.isAssistantAuthorLabel(text)) continue;
    const reasoning = label.matches('[role="status"]') || Boolean(label.querySelector('[role="status"]'));
    const block = readVisibleBlock(label, blocks.length);
    const identity = simpleHash(text);
    blocks.push({
      ...block,
      text,
      active,
      kind: reasoning ? 'reasoning-summary' : 'status',
      source: 'grouped-activity-header',
      nodeToken: `${block.nodeToken}:${identity}`,
      structuralHint: `${block.structuralHint}:${identity}`,
    });
  }
  return blocks;
}

function readGroupedCommentary(turn, finalNode) {
  const commentary = new Map();
  const recordSelector = '[data-chatgpt-search-message-ids]';
  const finalUnitSelector = '[data-chatgpt-search-unit-key]';
  for (const unit of turn.querySelectorAll(recordSelector)) {
    if (!isVisible(unit) || unit.closest(`${finalUnitSelector}, [inert]`) || finalNode?.contains(unit)) continue;
    if (!Array.from(unit.children).some(child => child.matches('h4[data-conversation-role="assistant"]'))) continue;
    const ids = String(unit.getAttribute('data-chatgpt-search-message-ids') || '').trim().split(/\s+/);
    const owns = body => body.closest(recordSelector) === unit && isVisible(body) && !body.closest('[inert]');
    const committed = Array.from(unit.querySelectorAll('[data-response-body]'))
      .filter(body => owns(body) && ids.includes(body.getAttribute('data-response-body')));
    // The stream renders public commentary before mounting its response body.
    // Its assistant record has no search-unit key, unlike the final answer.
    const bodies = committed.length ? committed : Array.from(unit.querySelectorAll('[data-markdown-text-style="assistant-message"]')).filter(owns);
    for (const [index, body] of bodies.entries()) {
      if (body === finalNode || body.contains(finalNode)) continue;
      commentary.set(body, `grouped-commentary:${ids[0]}:${index}`);
    }
  }
  return commentary;
}

function readAssistantVisibleBlocks(turn, finalNode, rows) {
  if (!turn) return [];
  const groupedState = turnDom.groupedTurnState(turn);
  if (groupedState) {
    // TALVT puts commentary and compact tool summaries in the activity
    // stack, outside the final search unit. Read each owned row, not
    // its wrapper containing accessibility labels and collapsed content.
    const stacks = rows.flatMap(row => Array.from(row.querySelectorAll('[data-spacing="activity"]')))
      .filter(stack => !stack.querySelector('[data-user-message-bubble]'));
    const active = groupedState === 'in_progress' && !finalNode;
    const blocks = rows.flatMap(row => readGroupedActivityHeaders(row, active, finalNode));
    const commentary = new Map();
    for (const row of rows) {
      for (const [body, identity] of readGroupedCommentary(row, finalNode)) commentary.set(body, identity);
      // Individually mounted activity rows can have plain assistant Markdown
      // with no message record. Keep it out of the final-answer channel.
      if (!active) continue;
      for (const body of row.querySelectorAll('[data-markdown-text-style="assistant-message"]')) {
        if (!isVisible(body) || turnDom.excluded(body)
          || body.closest('[data-chatgpt-search-message-ids], [data-response-body], pre, code, button, [role="button"]')
          || blocks.some(block => block._element.contains(body))) continue;
        const header = body.closest('[class~="group/activity-header"]');
        if (header) blocks.push({ ...readVisibleBlock(body, blocks.length), kind: 'status' });
        else commentary.set(body, '');
      }
    }
    if (stacks.length || blocks.length || commentary.size || !finalNode) {
      for (const stack of stacks) {
        for (const row of Array.from(stack.children || [])) {
          if (!isVisible(row)) continue;
          const bodies = Array.from(row.querySelectorAll?.('[data-response-body]') || [])
            .filter(body => isVisible(body) && body !== finalNode);
          if (bodies.length) {
            for (const body of bodies) if (!commentary.has(body)) commentary.set(body, '');
          } else {
            const summary = row.querySelector?.('[data-markdown-text-tone="tertiary"]');
            if (summary && isVisible(summary) && !blocks.some(block => block._element.contains?.(summary))) {
              blocks.push({ ...readVisibleBlock(summary, blocks.length), kind: 'status' });
            }
          }
        }
      }
      for (const [body, identity] of commentary) {
        const block = readVisibleBlock(body, blocks.length);
        // Inline code or the word "thinking" does not make public commentary
        // a tool result or a reasoning summary.
        blocks.push({ ...block, kind: 'unknown', active: false, source: 'grouped-commentary',
          nodeToken: identity || block.nodeToken, structuralHint: identity || block.structuralHint });
      }
      if (finalNode) blocks.push(readVisibleBlock(finalNode, blocks.length, finalNode));
      blocks.sort((left, right) => {
        const order = left._element.compareDocumentPosition(right._element);
        if (order & Node.DOCUMENT_POSITION_PRECEDING) return 1;
        return order & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 0;
      });
      return blocks.filter(block => block.final || block.text).map((block, index) => ({ ...block, index }));
    }
  }
  const { stack, finalBranch } = finalNode
    ? findMessageStack(turn, finalNode)
    : { stack: findTemporaryMessageStack(turn), finalBranch: null };
  const roots = Array.from(stack?.children || []).filter(isMeaningfulVisibleElement);
  const source = roots.length ? roots : [stack || turn].filter(Boolean);
  const blocks = source
    .filter(element => !element.closest?.(ANSWER_RENDERER) || finalNode?.contains?.(element))
    .map((element, index) => readVisibleBlock(element, index, finalNode));

  // Some transient reasoning summaries are nested and later replaced wholesale.
  // Capture top-most cot/status nodes even when the temporary stack has only one wrapper.
  if (!finalNode) {
    const markers = Array.from(turn.querySelectorAll?.('[data-testid^="cot-v5-"], [role="status"], [aria-live], [aria-busy="true"]') || [])
      .filter((element) => isMeaningfulVisibleElement(element))
      .filter((element, index, all) => !all.some((other, otherIndex) => otherIndex !== index && other.contains?.(element)));
    for (const marker of markers) {
      if (blocks.some((block) => block.text === visibleText(marker))) continue;
      blocks.push(readVisibleBlock(marker, blocks.length, null));
    }
  }

  const grouped = DOM_PARSER.groupVisibleBlocks(blocks);
  return grouped.filter((block) => block.final || block.text);
}

const TURN_UI_SIGNALS_FACTORY = globalThis.ChatGptTurnUiSignals;
if (!TURN_UI_SIGNALS_FACTORY) throw new Error('ChatGPT turn UI signals were not loaded before turnSnapshots.js');
const { readConfirmationState, readErrorState, readConversationLimitError, readTranscriptError,
  responseActionBarVisible } = TURN_UI_SIGNALS_FACTORY.createTurnUiSignals({
  buttonSignalText, findChatMain, isVisible, visibleText,
});

function unknownTurnTestIds(turn) {
  if (!turn?.querySelectorAll) return [];
  const known = /^(?:conversation-turn-|cot-v5-|copy-turn-action-button$|webpage-citation-pill$|send-button$|stop-button$|composer-|turn-|message-|artifact|file|download)/i;
  return Array.from(new Set(Array.from(turn.querySelectorAll('[data-testid]'))
    .map((element) => element.getAttribute('data-testid') || '')
    .filter((value) => value && !known.test(value))))
    .slice(0, 40);
}

function isCodeBlockChromeElement(element, responseRoot) {
  if (!element || element === responseRoot || element.closest?.('pre') || element.querySelector?.('pre')) return false;
  const tag = element.tagName?.toLowerCase?.() || '';
  if (/^(?:p|h[1-6]|li|blockquote|table|thead|tbody|tr|td|th)$/.test(tag)
    || element.closest?.('p, h1, h2, h3, h4, h5, h6, li, blockquote, table')) return false;
  let wrapper = element.parentElement;
  let targetPre = null;
  // A code block in the adjacent tool output does not own any final-answer chrome.
  for (let depth = 0; wrapper && wrapper !== responseRoot && depth < 8; depth += 1, wrapper = wrapper.parentElement) {
    const blocks = Array.from(wrapper.querySelectorAll?.('pre') || []);
    if (blocks.length === 1) { targetPre = blocks[0]; break; }
    if (blocks.length > 1 || wrapper.matches?.('.markdown, [class*="MarkdownRoot"]')) break;
  }
  if (!targetPre) return false;
  const relation = element.compareDocumentPosition?.(targetPre) || 0;
  const beforePre = Boolean(relation & Node.DOCUMENT_POSITION_FOLLOWING);
  const afterPre = Boolean(relation & Node.DOCUMENT_POSITION_PRECEDING);
  if (!beforePre && !afterPre) return false;
  const text = visibleText(element);
  const signal = `${element.getAttribute?.('class') || ''} ${element.getAttribute?.('data-testid') || ''} ${element.getAttribute?.('role') || ''} ${element.getAttribute?.('aria-label') || ''}`;
  const structural = /header|toolbar|code|language|syntax/i.test(signal);
  const action = codeUiActionText(`${text} ${element.getAttribute?.('aria-label') || ''} ${element.getAttribute?.('title') || ''}`)
    || Boolean(element.querySelector?.('button, [role="button"]'));
  const languages = DOM_PARSER.codeLanguageLabelsFromText(text);
  return structural || action || (languages.length > 0 && text.length <= 100);
}

function extractFinalAnswer(finalNode, excludedRoots = []) {
  if (!finalNode) return { answer: '', format: 'none', responseBlocks: [], codeBlocks: [], codeBlockDiagnostics: [], parserAudit: null };
  const exclusions = (Array.isArray(excludedRoots) ? excludedRoots : []).filter(Boolean);
  const interfaceSelector = 'button, [role="button"], [data-testid*="turn-action" i], [role="group"][aria-label*="action" i]';
  const isExcluded = (element) => Boolean(
    exclusions.some((root) => root === element || root.contains?.(element))
    || finalNode.contains?.(element?.closest?.(interfaceSelector) || null)
    || isCodeBlockChromeElement(element, finalNode)
  );
  const hasMarkdown = Boolean(finalNode.matches?.('.markdown, [class*="MarkdownRoot"]')
    || finalNode.querySelector?.('.markdown, [class*="MarkdownRoot"]'));
  // The message is the ownership boundary. Markdown wrappers are presentation
  // details: code, tables and trailing text can be siblings of those wrappers.
  // One pass over the complete message also audits content outside .markdown.
  const roots = [finalNode];
  const parserPasses = new Map(roots.map((root) => [root, createResponseParserPass(root)]));
  const extractedBlocks = roots.flatMap((element) => extractResponseBlocks(element, isExcluded, parserPasses.get(element)))
    .map((block, index) => ({ ...block, index }));
  const codeBlockDiagnostics = extractedBlocks
    .filter((block) => block.type === 'code_block')
    .map((block, codeIndex) => ({ index: block.index, codeIndex, ...(block._languageDiagnostic || {}) }));
  const rootAudits = roots.map((root) => parserAuditForRoot(
    root,
    extractedBlocks.filter((block) => root.contains?.(block._element) || root === block._element),
    isExcluded,
    parserPasses.get(root),
  ));
  const parserAudit = mergeParserAudits(rootAudits);
  if (parserAudit && Array.from(finalNode.querySelectorAll(
    '[data-testid="webpage-citation-pill"], span[role="button"][aria-haspopup="dialog"][aria-expanded][data-state]',
  )).some(element => isVisible(element) && (
    element.matches('[data-testid="webpage-citation-pill"]') || element.querySelector('[role="presentation"] img')
  ))) parserAudit.hasCitationControls = true;
  if (parserAudit && Array.from(finalNode.querySelectorAll(
    '[data-dil-response] [data-d-component="pressable"][role="link"][aria-label]',
  )).some(element => isVisible(element) && !isExcluded(element)
    && /^(?:open|открыть)\s+(?:download|скачать)(?:\s|$)/iu.test(element.getAttribute('aria-label').trim()))) {
    parserAudit.hasLayoutDownloadControls = true;
  }
  const passMetrics = roots
    .map((root) => globalThis.ChatGptResponseParserCore?.parserPassMetrics?.(parserPasses.get(root)))
    .filter(Boolean);
  if (parserAudit && passMetrics.length) {
    parserAudit.performance = {
      roots: passMetrics.length,
      durationMs: Number(passMetrics.reduce((sum, item) => sum + Number(item.durationMs || 0), 0).toFixed(3)),
      maxRootDurationMs: Number(Math.max(...passMetrics.map((item) => Number(item.durationMs || 0))).toFixed(3)),
      computedStyleReads: passMetrics.reduce((sum, item) => sum + Number(item.computedStyleReads || 0), 0),
      visibilityChecks: passMetrics.reduce((sum, item) => sum + Number(item.visibilityChecks || 0), 0),
      visibilityCacheHits: passMetrics.reduce((sum, item) => sum + Number(item.visibilityCacheHits || 0), 0),
      leafWalks: passMetrics.reduce((sum, item) => sum + Number(item.leafWalks || 0), 0),
      ownerCandidateChecks: passMetrics.reduce((sum, item) => sum + Number(item.ownerCandidateChecks || 0), 0),
      ownerCandidatesEnumerated: passMetrics.reduce((sum, item) => sum + Number(item.ownerCandidatesEnumerated || 0), 0),
    };
  }
  const responseBlocks = extractedBlocks.map(({ _languageDiagnostic, _codeInspection, _blockDiagnostic, _element, _ownedLeaves, ...block }) => ({
    ...block,
    ...(block.type === 'code_block' ? { diagnostic: _languageDiagnostic || null } : _blockDiagnostic ? { diagnostic: _blockDiagnostic } : {}),
  }));
  const codeBlocks = responseBlocks.filter((block) => block.type === 'code_block').map((block) => ({
    index: block.index,
    language: block.language || '',
    code: block.code || '',
    markdown: block.markdown || '',
  }));
  const answer = normalizeMarkdown(responseBlocks.map((block) => block.markdown || block.text || '').filter(Boolean).join('\n\n'));
  return {
    answer,
    format: answer ? (hasMarkdown ? 'markdown' : 'structured') : 'none',
    responseBlocks,
    codeBlocks,
    codeBlockDiagnostics,
    parserAudit,
  };
}

function readAssistantNodeSnapshot(node, meta = {}) {
  if (!node) return { answer: '', thinking: '', progress: '', progressItems: [], visibleBlocks: [], raw: '', count: meta.count || 0, turnCount: meta.turnCount || 0, format: 'none', artifacts: [], reason: meta.reason || 'no_node', turnKey: meta.turnKey || '', turnIndex: meta.turnIndex ?? -1, candidateIndex: meta.candidateIndex ?? 0, phase: DOM_PARSER.PHASE.ASSISTANT_PLACEHOLDER, signature: '' };

  const turn = turnDom.owner(node);
  const parseRoot = turn || node;
  const finalNode = getFinalAssistantNode(parseRoot);
  const rows = turnDom.activityRows(parseRoot);
  const visibleBlocks = readAssistantVisibleBlocks(parseRoot, finalNode, rows);
  const explicitThinking = rows.flatMap(row => collectExplicitThinkingCandidates(row, finalNode));
  const broadCandidates = visibleBlocks.filter((block) => block.kind !== 'final').map((block, index) => {
    const element = block._element;
    const overlaps = element ? explicitThinking.filter((candidate) => {
      const root = candidate._element;
      return Boolean(root && (root === element || root.contains?.(element) || element.contains?.(root)));
    }) : [];
    const exactDuplicate = explicitThinking.some((candidate) => normalizeText(candidate.text) === normalizeText(block.text));
    const ownedByExplicitRoot = overlaps.some((candidate) => candidate._element === element || candidate._element?.contains?.(element));
    if (exactDuplicate || ownedByExplicitRoot) return null;

    const nested = overlaps.filter((candidate) => element?.contains?.(candidate._element));
    // Animated transition branches can have opacity zero while their text still
    // appears in an ancestor's innerText. Remove every nested reasoning label,
    // including those which did not pass isVisible(), from the broad wrapper.
    const nestedLabels = [
      ...nested.map((candidate) => candidate.text),
      ...Array.from(element?.querySelectorAll?.('.loading-shimmer-tertiary') || [])
        .map((child) => normalizeText(child.textContent || '')),
    ];
    const candidateText = nestedLabels.length
      ? stripNestedThinkingLabels(block.text, nestedLabels)
      : block.text;
    const active = Boolean(block.active || nested.some((candidate) => candidate.active));
    return {
      _element: block._element,
      index: explicitThinking.length + index,
      text: candidateText,
      kind: block.kind === 'reasoning-summary' ? 'thinking' : block.kind === 'tool' ? 'tool_status' : block.kind === 'status' ? 'progress' : 'action_status',
      active,
      state: active ? 'active' : 'completed',
      nodeToken: block.nodeToken || thinkingNodeToken(block._element),
      structuralHint: block.structuralHint || thinkingStructuralHint(block._element, parseRoot, explicitThinking.length + index),
      source: block.source || block.testIds?.join(' ') || block.kind,
      testIds: block.testIds || [],
    };
  }).filter((candidate) => candidate?.text && !DOM_PARSER.isAssistantAuthorLabel(candidate.text));
  const logicalTurnKey = meta.turnKey || turnKey(turn) || finalNode?.getAttribute?.('data-message-id') || '';
  const reconciledThinking = reconcileThinkingCandidates(logicalTurnKey, [...explicitThinking, ...broadCandidates], { finalSeen: Boolean(finalNode) });
  const progressItems = reconciledThinking.items;
  const activeProgressItems = progressItems.filter((item) => item.active && item.visible);
  const thinking = activeProgressItems.filter((item) => item.kind === 'thinking').map((item) => item.text).join('\n');
  const progress = activeProgressItems.filter((item) => item.kind !== 'thinking').map((item) => item.text).join('\n');
  const reasoningHistory = progressItems.filter((item) => item.state === 'completed' && item.kind === 'thinking');
  const artifacts = collectArtifactsForAssistantNode(parseRoot, { ...meta, finalNode });
  const { answer, format, responseBlocks, codeBlocks, codeBlockDiagnostics, parserAudit } = extractFinalAnswer(finalNode, explicitThinking.map((candidate) => candidate._exclusionRoot || candidate._element));
  const diagnosticParserAudit = parserAudit || (meta.captureSourceHtml ? { version: 1 } : null);
  const raw = visibleText(parseRoot);
  const controlRoots = finalizationControlRoots(getActiveRequest(), {
    turnKey: meta.turnKey || turnKey(turn, meta.turnIndex ?? -1),
    turnNode: meta.turnNode || turnDom.currentTurnContainer(node) || turn,
  });
  const stopVisible = Boolean(findStopButton(controlRoots));
  const groupedState = turnDom.groupedTurnState(parseRoot);
  const streamingVisible = groupedState === 'in_progress' || Boolean(
    (parseRoot?.matches?.('.streaming-animation') && isVisible(parseRoot))
    || Array.from(parseRoot?.querySelectorAll?.('.streaming-animation') || []).some(isVisible));
  const sendVisible = Boolean(findSendButton(controlRoots));
  const actionBarVisible = responseActionBarVisible(parseRoot);
  const hasActiveTool = groupedState !== 'complete'
    && progressItems.some((item) => item.kind === 'tool_status' && item.active && item.visible);
  const needsContinue = Boolean(findContinueButton(controlRoots));
  const needsConfirmation = readConfirmationState(parseRoot);
  const assistantErrorState = readErrorState(parseRoot);
  const submittedUserError = readSubmittedUserTurnError(meta.request || getActiveRequest());
  const errorState = meta.transcriptError || (submittedUserError.hasError ? submittedUserError : assistantErrorState);
  const failedArtifacts = artifacts.filter((artifact) => String(artifact.phase || '').toUpperCase() === 'FAILED');
  const artifactErrorText = failedArtifacts.map((artifact) => artifact.errorText || artifact.name || artifact.id).filter(Boolean).join('; ');
  const testIds = blockTestIds(parseRoot);
  const hasReasoningMarker = testIds.some((value) => /^cot-v5-/i.test(value)) || progressItems.some((item) => item.kind === 'thinking');
  const role = turnRole(parseRoot) || 'assistant';
  const hasReadyGeneratedImage = artifacts.some((artifact) => artifact.kind === 'image' && artifact.generatedImage && String(artifact.phase || 'READY').toUpperCase() === 'READY');
  const phase = DOM_PARSER.classifyTurnPhase({
    role,
    hasFinalNode: Boolean(finalNode) || hasReadyGeneratedImage,
    stopVisible,
    streamingVisible,
    actionBarVisible,
    hasPriorVisibleBlocks: progressItems.length > 0,
    hasReasoningMarker,
    hasVisibleStatusText: activeProgressItems.some((block) => block.text),
    hasActiveTool,
    needsConfirmation,
    needsContinue,
    hasError: errorState.hasError || failedArtifacts.length > 0,
  });
  if (diagnosticParserAudit?.coverage) diagnosticParserAudit.coverage.reasoningLeaves = progressItems.filter((item) => item.kind === 'thinking' && item.text).length;
  if (diagnosticParserAudit) {
    // Source HTML is a diagnostic fixture, not part of the normal observation
    // projection. Cloning and sanitizing the final answer on every poll or
    // composer mutation caused long main-thread stalls on large responses.
    if (meta.captureSourceHtml) diagnosticParserAudit.sourceHtml = safeOuterHtml(parseRoot, 250_000, { captureFixture: true });
    if (finalNode) diagnosticParserAudit.sourceDomPath = domPathForNode(finalNode, parseRoot);
  }
  const snapshot = {
    answer,
    thinking,
    progress,
    progressItems,
    reasoningHistory,
    visibleBlocks: visibleBlocks.map(({ _element, nodeToken, structuralHint, ...block }) => block),
    raw,
    count: meta.count || getAssistantNodes().length,
    turnCount: meta.turnCount || getTurnNodes().length,
    format,
    responseBlocks,
    codeBlocks,
    codeBlockDiagnostics,
    parserAudit: diagnosticParserAudit,
    artifacts,
    reason: meta.reason || (finalNode ? 'final_author_node' : hasReadyGeneratedImage ? 'generated_image_artifact' : 'assistant_turn_without_final'),
    turnKey: meta.turnKey || turnKey(turn, meta.turnIndex ?? -1) || finalNode?.getAttribute?.('data-message-id') || '',
    turnIndex: meta.turnIndex ?? -1,
    userTurnKey: meta.userTurnKey || '',
    candidateIndex: meta.candidateIndex ?? 0,
    messageId: turnDom.assistantMessageId(finalNode),
    modelSlug: finalNode?.getAttribute?.('data-message-model-slug') || '',
    phase,
    stopVisible,
    streamingVisible,
    sendVisible,
    actionBarVisible,
    hasFinalMessage: Boolean(finalNode) || hasReadyGeneratedImage,
    hasActiveTool,
    needsConfirmation,
    needsContinue,
    hasError: errorState.hasError || failedArtifacts.length > 0,
    errorText: errorState.text || artifactErrorText,
    errorCode: errorState.code || (failedArtifacts.length ? 'ARTIFACT_FAILED' : ''),
    errorKind: errorState.kind || (failedArtifacts.length ? 'artifact_failed' : ''),
    errorRetryable: Boolean(errorState.retryable),
    errorUserTurnKey: String(errorState.userTurnKey || ''),
    conversationId: conversationIdFromUrl(location.href) || '',
    unknownTestIds: unknownTurnTestIds(parseRoot),
  };
  snapshot.signature = DOM_PARSER.buildSnapshotSignature(snapshot);
  return snapshot;
}


    return Object.freeze({
      getTurnNodes,
      getFinalAssistantNode,
      turnKey,
      turnRole,
      getAssistantNodes,
      getAssistantNodeFromTurn,
      readUserTurnPromptText,
      classifyUserTurnError,
      readSubmittedUserTurnError,
      waitForSubmittedUserTurnAnchor,
      refreshRequestTurnAnchors,
      readLatestAssistantSnapshot,
      readAssistantSnapshotByTurnKey,
      readRecentAssistantSnapshots,
      readVisibleHistory,
      readOlderVisibleHistory,
      extractFinalAnswer,
      readAssistantSnapshot,
      responseActionBarVisible,
      readAssistantNodeSnapshot,
    });
  }

  globalThis.ChatGptTurnSnapshots = Object.freeze({ createTurnSnapshots });
})();
