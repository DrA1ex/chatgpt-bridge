import { browserRateNoticeText } from './ui-core.js';
import { LOOP_PRESETS, isRolloverActive, detectLoopPreset, describeLoopPolicy, validateLoopDependencies,
  continuationChatTitle, describeLoopEdit, loopPauseAction, setupLoopRunEdit } from './loop-policy.js';

const outcomes = {
  running: 'Running', completed: 'Task completed', blocked: 'Unable to continue', limit: 'Turn limit reached',
  stopped: 'Stopped', failed: 'Failed', interrupted: 'Interrupted',
};
const outcomeTones = {
  running: 'warn', completed: 'good', blocked: 'bad', failed: 'bad', interrupted: 'bad', limit: '', stopped: '',
};
const phases = {
  preparing: 'Preparing', submitting: 'Submitting', turn: 'Waiting for the turn', waiting: 'Waiting to continue',
  verifying_checkpoint: 'Verifying checkpoint', opening_tab: 'Opening a new ChatGPT tab', paused: 'Paused',
};
const actions = {
  continue: 'Continue', complete: 'Complete task', blocked: 'Stop as blocked',
  checkpoint: 'Save checkpoint and continue', rollover: 'Open a new chat', retry: 'Retry verified unsent turn',
};
const sources = { bridge: 'Bridge upload', project: 'Project', history: 'Earlier message' };

const SIGNAL_TEMPLATES = {
  no_progress: { name: 'No progress', action: 'blocked', instruction: 'Emit this marker if you have not made meaningful progress toward the goal after 3 consecutive turns.' },
  blocked: { name: 'Blocked', action: 'blocked', instruction: 'Emit this marker if required information, access, or files are missing and you cannot proceed.' },
  checkpoint: { name: 'Save checkpoint', action: 'checkpoint', instruction: 'Emit this marker after producing an updated deliverable file that should be saved as a checkpoint.' },
  rollover: { name: 'Continue in new chat', action: 'rollover', instruction: 'Emit this marker when the conversation is getting long and should continue in a fresh chat.' },
};

export function planResumeFiles(loop) {
  const base = (loop?.attachments || []).filter(file => file?.id);
  const files = [...new Map(base.map(file => [file.id, file])).values()];
  const latest = loop?.checkpoints?.at(-1);
  if (!latest?.id) return { files, skippedCheckpoint: false };
  if (files.some(file => file.id === latest.id)) return { files, skippedCheckpoint: false };
  const sameName = files.filter(file => file.name && file.name === latest.name);
  if (sameName.some(file => (latest.sha256 && file.sha256 && latest.sha256 !== file.sha256)
    || (Number.isSafeInteger(latest.size) && Number.isSafeInteger(file.size) && latest.size !== file.size))) {
    return { files, skippedCheckpoint: true };
  }
  if (!sameName.length) files.push(latest);
  return { files, skippedCheckpoint: false };
}

export function buildResumeOpener(loop, checkpoint = loop?.checkpoints?.at(-1)) {
  const originalPrompt = String(loop?.prompt || '').trim();
  const policy = loop?.policy;
  if (policy?.rollover?.openerMode === 'template' && policy.rollover.template) {
    const values = {
      originalPrompt,
      previousSessionId: loop?.sessionId || loop?.chats?.at(-1)?.sessionId || '',
      checkpointName: checkpoint?.name || '',
    };
    const rendered = policy.rollover.template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, key) => (
      Object.hasOwn(values, key) ? values[key] : match
    )).trim();
    if (rendered) return rendered;
  }
  if (originalPrompt) return originalPrompt;
  return 'Continue the original task using the attached starting files and latest checkpoint.';
}

export function loopOwnsThread(loop, threadId) {
  return Boolean(threadId && loop && (loop.threadId === threadId || loop.currentThreadId === threadId
    || loop.chats?.some(chat => chat.threadId === threadId)));
}

export function loopSummary(loop) {
  const state = outcomes[loop.status] || loop.status;
  const detail = loop.status === 'running' ? (loop.pauseRequested && loop.phase !== 'paused'
    ? 'Pausing after this turn' : phases[loop.phase] || state) : state;
  const pending = loop.status !== 'running' && loop.pendingRollover;
  let rollover = '';
  if (pending?.openDelivery === 'proved_not_started') rollover = 'Replacement tab open ended before dispatch';
  else if (pending?.target) rollover = 'Replacement tab admitted, delivery unconfirmed';
  else if (Number.isInteger(pending?.createdBrowserTabId)) rollover = 'Replacement tab created, connection unconfirmed';
  else if (pending) rollover = 'Replacement tab creation unconfirmed';
  const turnText = loop.maxIterations > 0 ? `Turn ${loop.iteration} of ${loop.maxIterations}` : `Turn ${loop.iteration} (unlimited)`;
  const needsTab = loop.decision?.errorCode === 'CLIENT_SELECTION_REQUIRED';
  return [detail, turnText, needsTab ? '' : loop.decision?.rule,
    needsTab ? 'Choose a ChatGPT tab to continue this Loop.' : loop.reason, rollover, pending?.openError]
    .filter((entry, index, entries) => entry && entries.indexOf(entry) === index).join(' · ');
}

export function checkpointSummary(result) {
  if (!result) return '';
  const state = { none: 'No match', ambiguous: 'Ambiguous', matched: 'Matched', invalid: 'Verification failed' }[result.state] || result.state;
  const names = result.file ? [fileDescription(result.file)] : (result.candidates || []).map(candidate => candidate.name);
  const message = result.rateLimit ? browserRateNoticeText(result.rateLimit) : result.message;
  return [`${state}${names.length ? ` · ${names.join(', ')}` : ''}`, message, checkpointRecoveryHint(result)].filter(Boolean).join('\n');
}

export function checkpointRecoveryHint(result) {
  if (!result) return '';
  if (/ZIP_VALIDATION_FAILED: invalid entry count \d+/i.test(result.message || '')) {
    return 'An earlier Bridge version rejected this ZIP by entry count. Try again on the current version with “Enforce ZIP limits for checkpoints” off.';
  }
  if (['ZIP_ENTRY_LIMIT_EXCEEDED', 'ZIP_UNCOMPRESSED_LIMIT_EXCEEDED'].includes(result.code)) {
    return 'For a handoff, you can turn off “Enforce ZIP limits for checkpoints” or supply a smaller archive.';
  }
  if (result.code === 'ZIP_VALIDATION_FAILED') return 'Supply a valid ZIP checkpoint to continue.';
  return '';
}

function formatBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileDescription(file) {
  return [file.name, file.size == null ? '' : `${file.size.toLocaleString()} bytes`, file.sha256 ? `SHA-256 ${file.sha256}` : '']
    .filter(Boolean).join(' · ');
}

function element(tag, text = '', className = '') {
  const node = globalThis.document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function option(text, value) { const node = element('option', text); node.value = value; return node; }
function button(text, onClick) { const node = element('button', text, 'ghost'); node.type = 'button'; node.addEventListener('click', onClick); return node; }
function listFiles(host, files, noFilesText) {
  host.replaceChildren(...(files.length ? files.map(file => element('li', fileDescription(file))) : [element('li', noFilesText, 'loop-file-empty')]));
}

export function setupLoopUi({ rpc, getContext, setPrompt, addAttachment, replaceAttachments, uploadAttachments, onArmedChange, navigate, createNewChat, retryLoop, notify, stop, togglePause }) {
  const $ = id => globalThis.document.getElementById(id);
  const dialog = $('loopDialog');
  const form = $('loopForm');
  const library = $('libraryDialog');
  const signals = $('loopSignals');
  const scenarioSelect = $('loopScenario');
  const stepTabs = Array.from(dialog.querySelectorAll('[data-loop-tab]'));
  const stepPanels = Array.from(dialog.querySelectorAll('[data-loop-panel]'));
  const presetCards = Array.from(dialog.querySelectorAll('[data-loop-preset]'));
  const runEditor = setupLoopRunEdit({ $, rpc, getContext, selectStepTab });

  let scenarios = [];
  let detectedChatFiles = [];
  const armedByThread = new Map();
  let current = null;
  let activeView = 'config';
  let activeTab = 'basics';
  let scope = 0;
  let busy = false;
  let libraryRequest = null;
  let tipTimer = 0;

  function setMessage(id, text, error = false) {
    const node = $(id);
    node.textContent = text;
    node.classList.toggle('error', error);
  }

  function hideTooltip() { clearTimeout(tipTimer); tipTimer = 0; $('loopTooltip').hidden = true; }
  function placeTooltip(x, y) {
    const tip = $('loopTooltip');
    if (tip.hidden) return;
    const rect = tip.getBoundingClientRect();
    const maxX = Math.max(8, globalThis.window.innerWidth - rect.width - 12);
    const maxY = Math.max(8, globalThis.window.innerHeight - rect.height - 12);
    tip.style.left = `${Math.min(Math.max(8, x + 12), maxX)}px`;
    tip.style.top = `${Math.min(Math.max(8, y + 14), maxY)}px`;
  }
  function scheduleTooltip(text, x, y) {
    hideTooltip();
    tipTimer = setTimeout(() => {
      const tip = $('loopTooltip');
      tip.textContent = text;
      tip.hidden = false;
      placeTooltip(x, y);
    }, 100);
  }

  function selectStepTab(name) {
    activeTab = name;
    for (const tab of stepTabs) tab.setAttribute('aria-selected', String(tab.dataset.loopTab === name));
    for (const panel of stepPanels) panel.hidden = panel.dataset.loopPanel !== name;
  }

  function invalidatePreview() {
    $('loopPreview').hidden = true;
    $('loopCheckpointResult').textContent = '';
  }

  function activeArmed() {
    return armedByThread.get(getContext().threadId) || null;
  }

  function arm(selection) {
    if (selection) armedByThread.set(selection.threadId, selection);
    else armedByThread.delete(getContext().threadId);
    onArmedChange();
  }

  function readSignalsDraft() {
    return Array.from(signals.children, row => ({
      name: row.querySelector('[data-name]').value,
      instruction: row.querySelector('[data-instruction]').value,
      action: row.querySelector('[data-action]').value,
    }));
  }

  function readCheckpoint() {
    if (!$('loopCheckpointEnabled').checked) return { enabled: false, selector: 'sole', filename: '', every: 0, checkArchiveLimits: false };
    return {
      enabled: true,
      selector: $('loopCheckpointSelector').value,
      filename: $('loopCheckpointFilename').value,
      every: $('loopCheckpointEveryOff').checked ? 0 : $('loopCheckpointEvery').valueAsNumber,
      checkArchiveLimits: $('loopCheckpointArchiveLimits').checked,
    };
  }

  function findModelNoProgressRow() {
    return Array.from(signals.children).find(row => (
      row.querySelector('[data-action]').value === 'blocked'
      && row.querySelector('[data-name]').value.trim().toLowerCase() === 'no progress'
    )) || null;
  }

  function readDraftPolicy() {
    const signalList = readSignalsDraft();
    const contextLimitAction = $('loopContextLimit').value;
    const maxTurnsPerChat = $('loopMaxTurnsPerChat').valueAsNumber;
    const rolloverOn = activeView === 'edit' || isRolloverActive({ contextLimitAction, signals: signalList, rollover: { maxTurnsPerChat } });
    const openerMode = $('loopOpenerMode').value;
    const turnsUnlimited = $('loopMaxTurnsUnlimited').checked;
    const rolloverMax = Number.isFinite($('loopRolloverMax').valueAsNumber) ? $('loopRolloverMax').valueAsNumber : 1;
    return {
      maxIterations: turnsUnlimited ? 0 : $('loopMaxTurns').valueAsNumber,
      maxErrors: $('loopMaxErrors').valueAsNumber,
      maxNoProgress: $('loopNoProgressOff').checked ? 0 : $('loopNoProgress').valueAsNumber,
      maxMinutes: $('loopMaxMinutesUnlimited').checked ? 0 : $('loopMaxMinutes').valueAsNumber,
      contextLimitAction,
      rollover: rolloverOn
        ? { maxTurnsPerChat, max: rolloverMax, unlimited: $('loopRolloverUnlimited').checked, openerMode, template: openerMode === 'template' ? $('loopOpenerTemplate').value : '', checkpoint: $('loopRolloverCheckpoint').value }
        : { maxTurnsPerChat, max: rolloverMax, unlimited: false, openerMode: 'original', template: '', checkpoint: 'none' },
      checkpoint: readCheckpoint(),
      signals: signalList,
    };
  }

  function readPolicy() {
    const invalid = form.querySelector(':invalid');
    if (invalid) {
      const panel = invalid.closest('[data-loop-panel]');
      if (panel?.dataset.loopPanel) selectStepTab(panel.dataset.loopPanel);
      invalid.reportValidity();
      invalid.focus();
      return null;
    }
    return readDraftPolicy();
  }

  function updatePill(id, text, tone = '') {
    const node = $(id);
    if (!node) return;
    node.textContent = text;
    node.className = `loop-pill${tone ? ` ${tone}` : ''}`;
  }

  function syncNumMode({ inputId, wrapId, badgeId, onBtnId, offBtnId, quickId, off, parentDisabled = false }) {
    const input = $(inputId);
    input.disabled = parentDisabled || off;
    input.required = !parentDisabled && !off;
    $(wrapId).hidden = off;
    $(badgeId).hidden = !off;
    $(onBtnId).setAttribute('aria-pressed', String(!off));
    $(offBtnId).setAttribute('aria-pressed', String(off));
    if (quickId) $(quickId).classList.toggle('is-inert', off);
  }

  function updateFields() {
    const cpEnabled = $('loopCheckpointEnabled').checked;
    const signalRows = Array.from(signals.children);
    const draft = readDraftPolicy();
    const rolloverOn = activeView === 'edit' || isRolloverActive(draft);
    const turnsUnlimited = $('loopMaxTurnsUnlimited').checked;
    const minutesUnlimited = $('loopMaxMinutesUnlimited').checked;
    const noProgressOff = $('loopNoProgressOff').checked;
    const cpEveryOff = $('loopCheckpointEveryOff').checked;
    const rolloverUnlimited = $('loopRolloverUnlimited').checked;

    syncNumMode({ inputId: 'loopMaxTurns', wrapId: 'loopMaxTurnsWrap', badgeId: 'loopMaxTurnsUnlimitedBadge', onBtnId: 'loopMaxTurnsBoundedBtn', offBtnId: 'loopMaxTurnsUnlimitedBtn', quickId: 'loopMaxTurnsQuick', off: turnsUnlimited });
    syncNumMode({ inputId: 'loopMaxMinutes', wrapId: 'loopMaxMinutesWrap', badgeId: 'loopMaxMinutesUnlimitedBadge', onBtnId: 'loopMaxMinutesBoundedBtn', offBtnId: 'loopMaxMinutesUnlimitedBtn', quickId: 'loopMaxMinutesQuick', off: minutesUnlimited });
    syncNumMode({ inputId: 'loopNoProgress', wrapId: 'loopNoProgressWrap', badgeId: 'loopNoProgressOffBadge', onBtnId: 'loopNoProgressLimitBtn', offBtnId: 'loopNoProgressOffBtn', off: noProgressOff });
    syncNumMode({ inputId: 'loopCheckpointEvery', wrapId: 'loopCheckpointEveryWrap', badgeId: 'loopCheckpointEveryOffBadge', onBtnId: 'loopCheckpointEveryLimitBtn', offBtnId: 'loopCheckpointEveryOffBtn', off: cpEveryOff, parentDisabled: !cpEnabled });
    syncNumMode({ inputId: 'loopRolloverMax', wrapId: 'loopRolloverMaxWrap', badgeId: 'loopRolloverUnlimitedBadge', onBtnId: 'loopRolloverBoundedBtn', offBtnId: 'loopRolloverUnlimitedBtn', off: rolloverUnlimited, parentDisabled: !rolloverOn });

    // Checkpoints panel visibility
    $('loopCheckpointOffNote').hidden = cpEnabled;
    $('loopCheckpointOptions').hidden = !cpEnabled;
    $('loopCheckpointFilenameField').hidden = !cpEnabled || $('loopCheckpointSelector').value === 'sole';
    $('loopCheckpointFilename').required = !$('loopCheckpointFilenameField').hidden;
    $('loopCheckpointFilename').disabled = $('loopCheckpointFilenameField').hidden;

    // Rollover panel visibility
    $('loopRolloverOffNote').hidden = rolloverOn;
    $('loopRolloverOptions').hidden = !rolloverOn;
    $('loopRolloverMaxHelp').textContent = rolloverUnlimited
      ? 'Unlimited new chats; Bridge rate budgets still apply.' : 'Upper limit on rollover tabs for this run (0–5).';
    const templateVisible = rolloverOn && $('loopOpenerMode').value === 'template';
    $('loopOpenerTemplateField').hidden = !templateVisible;
    $('loopOpenerTemplate').required = templateVisible;
    $('loopOpenerTemplate').disabled = !templateVisible;
    $('loopRolloverCheckpointWarn').hidden = !(rolloverOn && $('loopRolloverCheckpoint').value !== 'none' && !cpEnabled);
    $('loopSeedOpenerFromChat').hidden = !getContext().firstUserMessage;

    // Model-judged "No progress" sync (Gap D)
    const modelNoProgressRow = findModelNoProgressRow();
    const hasModelNoProgress = Boolean(modelNoProgressRow);
    $('loopModelNoProgressEnabled').checked = hasModelNoProgress;
    $('loopModelNoProgressField').hidden = !hasModelNoProgress;
    $('loopModelStallBox').classList.toggle('active', hasModelNoProgress);
    const modelTextInput = $('loopModelNoProgressText');
    if (hasModelNoProgress && globalThis.document.activeElement !== modelTextInput) {
      modelTextInput.value = modelNoProgressRow.querySelector('[data-instruction]').value;
    }

    // No-progress footgun warning on Basics
    const noProgress = noProgressOff ? 0 : $('loopNoProgress').valueAsNumber;
    const showNoProgressWarn = !cpEnabled && Number.isFinite(noProgress) && noProgress > 0;
    $('loopNoProgressWarn').hidden = !showNoProgressWarn;
    if (showNoProgressWarn) {
      $('loopNoProgressWarnText').textContent = `Checkpoints are off, so every unfinished turn counts as no progress and will stop this Loop after ${noProgress} ${noProgress === 1 ? 'turn' : 'turns'}.`;
    }

    // Signals panel rows & numbering
    $('loopSignalsEmpty').hidden = signalRows.length > 0;
    $('loopAddSignal').disabled = signalRows.length >= 12;
    for (const [index, row] of signalRows.entries()) {
      row.querySelector('[data-order]').textContent = `Rule #${index + 1}`;
      row.querySelector('[data-up]').disabled = index === 0;
      row.querySelector('[data-down]').disabled = index === signalRows.length - 1;
      const needsCp = row.querySelector('[data-action]').value === 'checkpoint' && !cpEnabled;
      row.querySelector('[data-cp-warn]').hidden = !needsCp;
    }

    // Scenario & disarm controls
    const selectedScenario = scenarios.find(scenario => scenario.id === scenarioSelect.value);
    const metaBadge = $('loopScenarioMeta');
    if (selectedScenario) {
      const savedCount = selectedScenario.attachments?.length || 0;
      const tags = ['Saved'];
      if (selectedScenario.promptTemplate) tags.push('prompt');
      if (savedCount) tags.push(`${savedCount} ${savedCount === 1 ? 'file' : 'files'}`);
      metaBadge.textContent = tags.length > 1 ? tags.join(' · ') : 'Saved workflow';
      metaBadge.className = 'loop-pill active';
      metaBadge.hidden = false;
    } else {
      metaBadge.hidden = true;
    }
    $('loopScenarioPromptBar').hidden = !selectedScenario?.promptTemplate;
    $('loopDeleteScenario').disabled = !scenarioSelect.value;
    $('loopDisarm').hidden = !activeArmed();

    // Tab badges
    updatePill('loopBadgeCheckpoints', cpEnabled ? 'On' : 'Off', cpEnabled ? 'active' : '');
    const maxRollovers = $('loopRolloverMax').valueAsNumber;
    if (!rolloverOn) updatePill('loopBadgeRollover', 'Off');
    else if (rolloverUnlimited) updatePill('loopBadgeRollover', '∞', 'active');
    else if (Number.isFinite(maxRollovers) && maxRollovers > 0) updatePill('loopBadgeRollover', `≤${maxRollovers}`, 'active');
    else updatePill('loopBadgeRollover', '0 max', 'warn');
    updatePill('loopBadgeSignals', String(signalRows.length), signalRows.length ? 'active' : '');

    // Preset highlight & live summary
    const matchedPreset = detectLoopPreset(draft);
    for (const card of presetCards) {
      card.setAttribute('aria-pressed', String(card.dataset.loopPreset === matchedPreset));
    }
    const summaryHost = $('loopLiveSummary');
    summaryHost.replaceChildren(
      element('strong', 'Summary:'),
      element('span', describeLoopPolicy(draft) || 'Configure limits above'),
    );

    // Visual execution flow preview
    const flowSteps = [
      { label: 'Turn 1', tone: 'active' },
      { label: turnsUnlimited ? '∞ Turns' : `≤${draft.maxIterations || 0} turns`, tone: turnsUnlimited ? 'warn' : 'active' },
      cpEnabled ? { label: `Track ${draft.checkpoint.selector === 'sole' ? 'sole file' : (draft.checkpoint.filename?.trim() || draft.checkpoint.selector)}`, tone: 'active' } : null,
      rolloverOn ? { label: rolloverUnlimited ? 'Rollover ∞' : `Rollover ≤${draft.rollover.max}`, tone: rolloverUnlimited ? 'warn' : 'active' } : { label: 'Single chat', tone: '' },
      hasModelNoProgress ? { label: 'Model stall stop', tone: 'active' } : null,
      { label: 'Done marker', tone: 'active' },
    ].filter(Boolean);
    const flowNodes = [];
    for (const [idx, step] of flowSteps.entries()) {
      if (idx > 0) flowNodes.push(element('span', '→', 'loop-flow-arrow'));
      flowNodes.push(element('span', step.label, `loop-flow-step${step.tone ? ` ${step.tone}` : ''}`));
    }
    $('loopFlowPreview').replaceChildren(...flowNodes);
  }

  function addSignal(signal = {}) {
    const row = $('loopSignalTemplate').content.firstElementChild.cloneNode(true);
    row.querySelector('[data-name]').value = signal.name || '';
    row.querySelector('[data-instruction]').value = signal.instruction || '';
    row.querySelector('[data-action]').value = signal.action || 'blocked';
    row.querySelector('[data-up]').addEventListener('click', () => { row.previousElementSibling?.before(row); updateFields(); invalidatePreview(); });
    row.querySelector('[data-down]').addEventListener('click', () => { row.nextElementSibling?.after(row); updateFields(); invalidatePreview(); });
    row.querySelector('[data-remove]').addEventListener('click', () => { row.remove(); updateFields(); invalidatePreview(); });
    row.querySelector('[data-enable-cp]').addEventListener('click', () => { $('loopCheckpointEnabled').checked = true; updateFields(); invalidatePreview(); });
    signals.append(row);
    updateFields();
    return row;
  }

  function fillPolicy(policy = LOOP_PRESETS.simple) {
    const source = policy || LOOP_PRESETS.simple;
    const turnsUnlimited = source.maxIterations === 0;
    $('loopMaxTurnsUnlimited').checked = turnsUnlimited;
    $('loopMaxTurns').value = turnsUnlimited ? 50 : (source.maxIterations ?? LOOP_PRESETS.simple.maxIterations);
    const minutesUnlimited = source.maxMinutes === 0;
    $('loopMaxMinutesUnlimited').checked = minutesUnlimited;
    $('loopMaxMinutes').value = minutesUnlimited ? 60 : (source.maxMinutes ?? 60);
    $('loopMaxErrors').value = source.maxErrors ?? 1;
    const noProgressOff = !source.maxNoProgress;
    $('loopNoProgressOff').checked = noProgressOff;
    $('loopNoProgress').value = noProgressOff ? 5 : source.maxNoProgress;
    $('loopContextLimit').value = source.contextLimitAction ?? 'stop';
    $('loopMaxTurnsPerChat').value = source.rollover?.maxTurnsPerChat ?? 0;
    $('loopRolloverUnlimited').checked = source.rollover?.unlimited === true;
    $('loopRolloverMax').value = source.rollover?.max ?? 1;
    $('loopOpenerMode').value = source.rollover?.openerMode ?? 'original';
    $('loopOpenerTemplate').value = source.rollover?.template ?? '';
    $('loopRolloverCheckpoint').value = source.rollover?.checkpoint ?? 'none';
    $('loopCheckpointEnabled').checked = source.checkpoint?.enabled ?? false;
    $('loopCheckpointArchiveLimits').checked = source.checkpoint?.checkArchiveLimits === true;
    $('loopCheckpointSelector').value = source.checkpoint?.selector ?? 'sole';
    $('loopCheckpointFilename').value = source.checkpoint?.filename ?? '';
    const cpEveryOff = !source.checkpoint?.every;
    $('loopCheckpointEveryOff').checked = cpEveryOff;
    $('loopCheckpointEvery').value = cpEveryOff ? 5 : source.checkpoint.every;
    signals.replaceChildren();
    for (const signal of source.signals || []) addSignal(signal);
    updateFields();
    invalidatePreview();
  }

  function renderAttachments() {
    if (!dialog.open) return;
    const saved = scenarios.find(scenario => scenario.id === scenarioSelect.value)?.attachments || [];
    const { uploaded, pending, project } = getContext();
    const files = [...new Map([...saved, ...uploaded].map(file => [file.id, file])).values(), ...pending];
    listFiles($('loopAttachmentList'), files, 'No starting files selected');
    $('loopProjectAttachment').hidden = !project;
    const attachedIds = new Set(files.map(file => file.id).filter(Boolean));
    const unattached = detectedChatFiles.filter(file => !attachedIds.has(file.id));
    $('loopDetectedFilesBar').hidden = unattached.length === 0;
    if (unattached.length > 0) {
      $('loopDetectedFilesText').textContent = `Detected ${unattached.length} reusable ${unattached.length === 1 ? 'file' : 'files'} from this chat/project that can be attached for rollover.`;
    }
    invalidatePreview();
  }

  function applyScenarioSelection(id) {
    scenarioSelect.value = scenarios.some(scenario => scenario.id === id) ? id : '';
    const selected = scenarios.find(scenario => scenario.id === scenarioSelect.value);
    $('loopScenarioName').value = selected?.name || '';
    $('loopScenarioPrompt').value = selected?.promptTemplate || '';
    $('loopSaveFiles').checked = false;
    fillPolicy(selected?.rules || LOOP_PRESETS.simple);
    renderAttachments();
    if (selected?.promptTemplate && !getContext().message.trim() && setPrompt) {
      setPrompt(selected.promptTemplate);
      setMessage('loopConfigStatus', `Loaded prompt template from "${selected.name}" into the composer.`);
    }
    renderScenarioList();
  }

  function renderScenarioList() {
    const host = $('loopScenarioList');
    if (!scenarios.length) { host.replaceChildren(element('div', 'No saved workflows yet. Save your current setup above to reuse it later.', 'loop-empty')); return; }
    const rows = scenarios.map(scenario => {
      const item = element('div', '', `loop-scenario-item${scenario.id === scenarioSelect.value ? ' active' : ''}`);
      const info = element('div', '', 'loop-scenario-item-info');
      info.append(element('div', scenario.name, 'loop-scenario-item-name'), element('div', describeLoopPolicy(scenario.rules) || 'Saved workflow', 'loop-scenario-item-sub'));
      const actionsBox = element('div', '', 'loop-scenario-item-actions');
      actionsBox.append(
        button('Load', () => { applyScenarioSelection(scenario.id); renderView('config'); }),
        button('Delete', () => deleteScenarioById(scenario.id)),
      );
      item.append(info, actionsBox);
      return item;
    });
    host.replaceChildren(...rows);
  }

  function loadScenarioOptions(id = '') {
    scenarioSelect.replaceChildren(option('Quick setup', ''), ...scenarios.map(scenario => option(scenario.name, scenario.id)));
    scenarioSelect.value = scenarios.some(scenario => scenario.id === id) ? id : '';
    const selected = scenarios.find(scenario => scenario.id === scenarioSelect.value);
    $('loopScenarioName').value = selected?.name || '';
    $('loopScenarioPrompt').value = selected?.promptTemplate || '';
    $('loopSaveFiles').checked = false;
    updateFields();
    renderScenarioList();
  }

  async function perform(task) {
    if (busy) return;
    const opened = scope;
    busy = true;
    setMessage('loopConfigStatus', '');
    setMessage('loopManageStatus', '');
    try {
      const completion = task(() => scope === opened && dialog.open);
      $('loopEditor').inert = true;
      $('loopManagePane').inert = true;
      await completion;
    } catch (error) {
      if (scope === opened && dialog.open) setMessage(activeView === 'manage' ? 'loopManageStatus' : 'loopConfigStatus', error.message, true);
    } finally {
      busy = false;
      $('loopEditor').inert = false;
      $('loopManagePane').inert = false;
    }
  }

  async function open(loop, initialView) {
    if (dialog.open) return;
    current = loop;
    history = [];
    detectedChatFiles = [];
    const opened = ++scope;
    const { threadId, cwd } = getContext();
    const selected = activeArmed();
    selectStepTab('basics');
    renderView(loop?.status === 'running' ? 'history' : (initialView || 'config'));
    dialog.showModal();
    setMessage('loopHistoryStatus', '');
    setMessage('loopManageStatus', '');
    loadScenarioOptions(selected?.scenarioId);
    updateRun(loop);
    $('loopScenario').disabled = true;
    setMessage('loopConfigStatus', '');
    fillPolicy(selected?.rules || LOOP_PRESETS.simple);
    renderAttachments();
    await Promise.all([
      rpc('loop/scenarios/list', {}).then(result => {
        if (opened !== scope) return;
        scenarios = result.scenarios || [];
        loadScenarioOptions(selected?.scenarioId);
        renderAttachments();
      }).catch(error => { if (opened === scope) setMessage('loopConfigStatus', error.message, true); })
        .finally(() => { if (opened === scope) $('loopScenario').disabled = false; }),
      threadId ? loadHistory(threadId, opened) : Promise.resolve(),
      loadCheckpointThreads(threadId, opened),
      threadId ? rpc('file/library/list', { threadId, cwd }).then(result => {
        if (opened !== scope) return;
        detectedChatFiles = (result.files || []).filter(file => file.source === 'history' || file.source === 'project');
        renderAttachments();
      }).catch(() => {}) : Promise.resolve(),
    ]);
  }

  async function loadCheckpointThreads(threadId, opened) {
    const field = $('loopCheckpointThread');
    field.replaceChildren(option('Select a chat', ''));
    try {
      const { threads } = await rpc('thread/list', {});
      if (scope !== opened) return;
      for (const thread of threads || []) {
        if (!thread.archived && thread.sessionId) field.append(option(thread.title || 'Untitled chat', thread.id));
      }
      if (Array.from(field.options).some(opt => opt.value === threadId)) field.value = threadId;
    } catch (error) {
      if (scope === opened) setMessage('loopCheckpointResult', error.message, true);
    }
  }

  let history = [];
  async function loadHistory(threadId, opened) {
    try {
      const result = await rpc('loop/history', { threadId });
      if (scope !== opened) return;
      history = result.loops || [];
      updateRun(current);
    } catch (error) {
      if (scope === opened) setMessage('loopHistoryStatus', error.message, true);
    }
  }

  function renderView(view) {
    activeView = view;
    hideTooltip();
    const isConfig = view === 'config', isRunning = current?.status === 'running';
    const editing = view === 'edit';
    runEditor.setMode(editing);
    $('loopConfigPane').hidden = !isConfig && !editing;
    $('loopManagePane').hidden = view !== 'manage';
    $('loopHistoryPane').hidden = view !== 'history';
    $('loopHeaderWorkflow').hidden = !isConfig;
    $('loopHeaderModeLabel').hidden = isConfig;
    $('loopHeaderModeLabel').textContent = editing ? 'Edit run' : view === 'manage' ? 'Manage workflows' : 'Run history';
    $('loopToggleSaveDrawer').hidden = !isConfig;
    $('loopHistoryTab').hidden = !isConfig;
    $('loopConfigTab').hidden = isConfig || isRunning;
    $('loopEditRun').hidden = view !== 'history' || !isRunning || !Number.isInteger(current.settingsRevision);
    $('loopToggleSaveDrawer').setAttribute('aria-pressed', String(view === 'manage'));
    $('loopConfigTab').setAttribute('aria-pressed', String(isConfig));
    $('loopHistoryTab').setAttribute('aria-pressed', String(view === 'history'));
  }

  async function resumeInNewChat(loop) {
    if (!loop?.policy || !createNewChat) return;
    try {
      if (dialog.open) dialog.close();
      if (!(await createNewChat({ title: continuationChatTitle(getContext().title, loop.prompt) }))) return;
      const { files, skippedCheckpoint } = planResumeFiles(loop);
      if (replaceAttachments) replaceAttachments(files);
      else for (const file of files) addAttachment?.(file);
      setPrompt?.(buildResumeOpener(loop));
      arm({ threadId: getContext().threadId, scenarioId: '', rules: loop.policy });
      const latest = loop.checkpoints?.at(-1);
      notify?.(skippedCheckpoint
        ? 'The checkpoint shares a name with a different starting file. Review the attachments before starting the Loop.'
        : latest?.id ? 'Checkpoint attached. Review the prompt and press Start Loop.'
          : 'Review the prompt, add any checkpoint you want to carry over, and press Start Loop.');
    } catch (error) {
      notify?.(error.message, true);
    }
  }

  function renderHistory(loops) {
    const badge = $('loopHistoryBadge');
    const running = loops.some(loop => loop.status === 'running');
    badge.hidden = loops.length === 0;
    badge.textContent = running ? 'Live' : String(loops.length);
    badge.className = running ? 'loop-pill warn' : 'loop-pill';

    const statTile = (val, label, cls = '') => { const n = element('span', '', `loop-stat${cls ? ` ${cls}` : ''}`); n.append(element('strong', String(val)), ` ${label}`); return n; };
    const runSection = (title, content) => { const b = element('div', '', 'loop-run-section'); b.append(element('h4', title), content); return b; };
    const runLog = (title, rows) => {
      const list = element('ul', '', 'loop-run-list');
      for (const [turn, text, cls] of rows) { const li = element('li', '', 'loop-run-log-item'); li.append(element('span', `Turn ${turn}`, `loop-pill${cls ? ` ${cls}` : ''}`), element('span', text)); list.append(li); }
      return runSection(title, list);
    };
    const runFileRow = (file, turn) => {
      const row = element('li', '', 'loop-run-row'), main = element('div', '', 'loop-run-row-main'), meta = element('div', '', 'loop-run-row-meta');
      if (turn != null) main.append(element('span', `Turn ${turn}`, 'loop-pill'));
      const title = Object.assign(element('span', file.name || 'Unnamed file', 'loop-run-row-title'), { title: file.name || '' });
      main.append(title);
      if (file.size != null) meta.append(element('span', formatBytes(file.size)));
      if (file.sha256) meta.append(Object.assign(element('span', `sha256:${file.sha256.slice(0, 8)}…`, 'loop-run-hash'), { title: `SHA-256: ${file.sha256}` }));
      if (turn != null && file.id) meta.append(Object.assign(element('a', 'Download', 'loop-run-link'), { href: `/attachment/${encodeURIComponent(file.id)}`, download: file.name }));
      row.append(main, meta);
      return row;
    };

    const host = $('loopRunList');
    const openRuns = new Set(Array.from(host.querySelectorAll('details[open]'), node => node.dataset.runId));
    const records = loops.map((loop, index) => {
      const card = element('details');
      card.dataset.runId = loop.id;
      card.dataset.running = String(loop.status === 'running');
      card.open = openRuns.has(loop.id) || index === 0;

      const summary = element('summary');
      const tone = outcomeTones[loop.status] || '';
      const paused = loop.status === 'running' && loop.phase === 'paused';
      summary.append(element('span', paused ? 'Paused' : outcomes[loop.status] || loop.status,
        `loop-pill${tone ? ` ${tone}` : ''}${loop.status === 'running' && !paused ? ' running-dot' : ''}`));
      if (loop.scenario) summary.append(element('span', loop.scenario, 'loop-run-title'));
      summary.append(element('span', loopSummary(loop), 'loop-run-sub'));
      card.append(summary);

      const body = element('div', '', 'loop-run-body');
      const topbar = element('div', '', 'loop-run-topbar');
      if (loop.startedAt) topbar.append(element('span', `Started ${new Date(loop.startedAt).toLocaleString()}`, 'loop-run-time'));
      const actionsRow = element('div', '', 'loop-row-actions');
      if (loop.status === 'running') {
        if (typeof loop.pauseRequested === 'boolean') actionsRow.append(button(loopPauseAction(loop), togglePause));
        const stopBtn = button('Stop Loop', stop);
        stopBtn.title = 'End the Loop and interrupt its active turn';
        stopBtn.classList.add('loop-btn-danger');
        actionsRow.append(stopBtn);
      } else if (loop.policy && current?.status !== 'running') {
        const lastChat = loop.chats?.at(-1);
        if (loop.status === 'failed' && loop.decision?.errorCode === 'CLIENT_SELECTION_REQUIRED' && retryLoop) {
          actionsRow.append(button('Continue Loop', () => { dialog.close(); void retryLoop(loop); }));
        } else if (lastChat && navigate) {
          const btn = button('Resume in last chat', async () => {
            try {
              dialog.close();
              await navigate(lastChat);
              arm({ threadId: getContext().threadId, scenarioId: '', rules: loop.policy });
              setPrompt?.('Continue the original task using the plan and results already recorded in this conversation.');
              notify?.('Ready to resume in the last chat — review the prompt and press Send.');
            } catch (error) { notify?.(error.message, true); }
          });
          btn.classList.add('loop-btn-accent');
          actionsRow.append(btn);
        }
        if (createNewChat) {
          const btn = button('Resume in new chat', () => resumeInNewChat(loop));
          btn.classList.add('loop-btn-accent');
          actionsRow.append(btn);
        }
        actionsRow.append(button('Reuse settings', () => {
          scenarioSelect.value = ''; $('loopScenarioName').value = ''; $('loopScenarioPrompt').value = '';
          fillPolicy(loop.policy); renderAttachments(); selectStepTab('basics'); renderView('config');
          setMessage('loopConfigStatus', 'Loaded settings from previous run. Adjust if needed and click "Use for next message" to resume.');
        }));
      }
      if (actionsRow.children.length) topbar.append(actionsRow);
      if (topbar.children.length) body.append(topbar);

      const metrics = element('div', '', 'loop-run-metrics');
      metrics.append(statTile(loop.errors || 0, 'errors'), statTile(loop.noProgress || 0, 'no-progress'), statTile(loop.rollovers || 0, 'rollovers'));
      if (loop.deadlineAt && loop.status === 'running' && !paused) metrics.append(statTile(new Date(loop.deadlineAt).toLocaleTimeString(), 'deadline', 'warn'));
      body.append(metrics);
      if (loop.decision) body.append(element('p', decisionDescription(loop.decision)));
      if (loop.pendingRollover?.rateLimit?.recommendation) body.append(element('p', loop.pendingRollover.rateLimit.recommendation));

      const chats = loop.chats || [];
      if (chats.length) {
        const list = element('ul', '', 'loop-run-list');
        for (const [chatIndex, chat] of chats.entries()) {
          const item = element('li', '', 'loop-run-row');
          const main = element('div', '', 'loop-run-row-main');
          main.append(element('span', chatIndex === 0 ? 'Original chat' : `Continued chat ${chatIndex}`, 'loop-run-row-title'));
          if (chat.threadId === loop.currentThreadId) main.append(element('span', 'Current', 'loop-pill active'));
          const meta = element('div', '', 'loop-run-row-meta');
          const openBtn = element('button', 'Open chat', 'loop-run-link');
          openBtn.type = 'button';
          openBtn.addEventListener('click', () => { dialog.close(); navigate(chat); });
          meta.append(openBtn);
          if (/^[A-Za-z0-9_-]{1,128}$/.test(chat.sessionId || '')) {
            meta.append(Object.assign(element('a', 'ChatGPT ↗', 'loop-run-link'), { href: `https://chatgpt.com/c/${encodeURIComponent(chat.sessionId)}`, target: '_blank', rel: 'noopener noreferrer' }));
          }
          item.append(main, meta);
          list.append(item);
        }
        body.append(runSection('Chats', list));
      }
      if (loop.attachments?.length) {
        const list = element('ul', '', 'loop-run-list');
        for (const file of loop.attachments) list.append(runFileRow(file));
        body.append(runSection('Starting attachments', list));
      }
      if (loop.checkpointStatus && (loop.checkpointStatus.state !== 'invalid' || !loop.checkpointFailures?.length)) body.append(element('p', checkpointSummary(loop.checkpointStatus)));
      if (loop.checkpointFailures?.length) body.append(runLog('Checkpoint failures', loop.checkpointFailures.map(r => [r.iteration, checkpointSummary(r), 'warn'])));
      if (loop.checkpoints?.length) {
        const list = element('ul', '', 'loop-run-list');
        for (const file of loop.checkpoints) list.append(runFileRow(file, file.iteration));
        body.append(runSection('Saved checkpoints', list));
      }
      if (loop.signals?.completion) {
        const marks = element('details', '', 'loop-run-markers');
        const allMarks = [['Completion', loop.signals.completion], ...(loop.signals.custom || []).map(s => [s.name, s.marker])];
        const mSum = element('summary'), mBody = element('div', '', 'loop-run-markers-body');
        mSum.append('Run markers', element('span', String(allMarks.length), 'loop-pill'));
        for (const [label, marker] of allMarks) { const r = element('div', '', 'loop-marker-row'); r.append(element('span', label), element('code', marker)); mBody.append(r); }
        marks.append(mSum, mBody);
        body.append(marks);
      }
      if (loop.settingsHistory?.length) body.append(runLog('Run edits', [...loop.settingsHistory].reverse().map(edit => [edit.effectiveFrom, describeLoopEdit(edit), ''])));
      if (loop.history?.length) body.append(runLog('Turn decisions', [...loop.history].reverse().map(e => [e.iteration, decisionDescription(e), ''])));
      card.append(body);
      return card;
    });
    host.replaceChildren(...(records.length ? records : [element('div', 'No Loop runs in this chat yet.', 'loop-empty')]));
  }

  function decisionDescription(entry) {
    if (entry.errorCode === 'CLIENT_SELECTION_REQUIRED') return 'Browser tab required · Choose a ChatGPT tab to continue this Loop.';
    return [entry.rule, actions[entry.action] || entry.action, entry.reason, entry.errorCode].filter(Boolean).join(' · ');
  }

  function updateRun(loop) {
    current = loop;
    if (!dialog.open) return;
    const isRunning = loop?.status === 'running';
    $('loopConfigTab').disabled = isRunning;
    $('loopConfigTab').hidden = activeView === 'config' || isRunning;
    if (activeView === 'edit' && !isRunning) {
      renderView('history');
      setMessage('loopHistoryStatus', 'This Loop has ended.');
    } else if (activeView !== 'edit' && (isRunning || activeView === 'history')) renderView('history');
    renderHistory(loop ? [loop, ...history.filter(record => record.id !== loop.id)] : history);
  }

  function setLibraryLoader(text = '') { $('libraryLoader').hidden = !text; $('libraryLoaderText').textContent = text; }

  function setLibraryDisabled(disabled) {
    for (const row of $('libraryList').children) {
      row.classList.toggle('is-disabled', disabled);
      const box = row.querySelector('input[type="checkbox"]');
      if (box) box.disabled = disabled;
    }
    $('librarySelectAll').disabled = disabled;
    $('libraryClearAll').disabled = disabled;
  }

  function updateLibrarySelection() {
    const req = libraryRequest;
    const count = req ? req.selected.size : 0;
    const total = req ? req.files.size : 0;
    $('librarySelectionCount').textContent = `${count} of ${total} selected`;
    $('libraryAttach').textContent = count > 1 ? `Attach selected (${count})` : (count === 1 ? 'Attach 1 file' : 'Attach selected');
    $('libraryAttach').disabled = !req || req.selecting || count === 0;
    $('libraryClearAll').disabled = !req || req.selecting || count === 0;
    $('librarySelectAll').disabled = !req || req.selecting || total === 0 || count === total;
  }

  function libraryIsCurrent(request) {
    if (request !== libraryRequest || !library.open) return false;
    const ctx = getContext();
    if (request.threadId === ctx.threadId && request.sourceClientId === ctx.sourceClientId && request.cwd === ctx.cwd) return true;
    setLibraryLoader('');
    setMessage('libraryStatus', 'The selected chat, tab or project changed. Reopen the Library for the current composer.', true);
    setLibraryDisabled(true);
    $('libraryAttach').disabled = true;
    return false;
  }

  async function openLibrary() {
    if (library.open) return;
    const { threadId, sourceClientId, cwd, uploaded } = getContext();
    const attachedIds = new Set((uploaded || []).map(file => file.id).filter(Boolean));
    const request = { threadId, sourceClientId, cwd, files: new Map(), selected: new Set(), selecting: false };
    libraryRequest = request;
    $('libraryList').replaceChildren();
    $('libraryToolbar').hidden = true;
    $('libraryEmpty').hidden = true;
    $('libraryAttach').disabled = true;
    $('libraryAttach').textContent = 'Attach selected';
    $('libraryScope').textContent = '';
    setMessage('libraryStatus', '');
    setLibraryLoader('Loading available files…');
    library.showModal();
    try {
      const result = await rpc('file/library/list', { threadId, cwd });
      if (!libraryIsCurrent(request)) return;
      setLibraryLoader('');
      $('libraryScope').textContent = result.remoteAvailable
        ? 'Select one or more files to attach to this composer.'
        : 'Bridge uploads, project files, and attachments from this chat.';
      for (const file of result.files || []) {
        if (!file?.id || !file.name || !file.selectionIdentity) continue;
        request.files.set(file.id, file);
        const row = element('label', '', 'library-item');
        row.dataset.fileId = file.id;
        const box = element('input');
        box.type = 'checkbox';
        box.addEventListener('change', () => {
          if (box.checked) request.selected.add(file.id);
          else request.selected.delete(file.id);
          row.classList.toggle('selected', box.checked);
          updateLibrarySelection();
        });
        const info = element('div', '', 'library-item-info');
        const name = element('div', file.name, 'library-item-name');
        name.title = file.name;
        const meta = element('div', '', 'library-item-meta');
        meta.append(element('span', sources[file.source] || 'Library', 'loop-pill'));
        if (file.size != null) meta.append(element('span', formatBytes(file.size)));
        if (file.cached) meta.append(element('span', 'Cached', 'loop-pill good'));
        if (attachedIds.has(file.id)) meta.append(element('span', 'Attached', 'loop-pill active'));
        info.append(name, meta);
        row.append(box, info);
        $('libraryList').append(row);
      }
      $('libraryToolbar').hidden = request.files.size === 0;
      $('libraryEmpty').hidden = request.files.size > 0;
      updateLibrarySelection();
    } catch (error) {
      if (libraryIsCurrent(request)) { setLibraryLoader(''); setMessage('libraryStatus', error.message, true); }
    }
  }

  async function selectLibraryFiles() {
    const request = libraryRequest;
    const ids = request ? [...request.selected].filter(id => request.files.has(id)) : [];
    if (!request || !libraryIsCurrent(request) || !ids.length || request.selecting) return;
    request.selecting = true;
    $('libraryAttach').disabled = true;
    setLibraryDisabled(true);
    setMessage('libraryStatus', '');
    const errors = [];
    let attachedCount = 0;
    try {
      for (const [index, id] of ids.entries()) {
        if (!libraryIsCurrent(request)) return;
        const entry = request.files.get(id);
        setLibraryLoader(`Attaching ${index + 1} of ${ids.length}${entry.cached ? ' (cached)' : ''}: ${entry.name}…`);
        try {
          const { file } = await rpc('file/library/select', {
            threadId: request.threadId, sourceClientId: request.sourceClientId, cwd: request.cwd, id,
            selectionIdentity: entry.selectionIdentity,
          });
          if (!libraryIsCurrent(request)) return;
          if (!file?.id || !file.name) throw new Error('Bridge did not return a verified attachment');
          addAttachment(file);
          attachedCount++;
          request.selected.delete(id);
          const row = Array.from($('libraryList').children).find(node => node.dataset.fileId === id);
          if (row) { row.querySelector('input').checked = false; row.classList.remove('selected'); }
        } catch (error) {
          errors.push(`${entry.name}: ${error.message}`);
        }
      }
      if (!libraryIsCurrent(request)) return;
      renderAttachments();
      if (!errors.length) library.close();
      else setMessage('libraryStatus', `${attachedCount ? `Attached ${attachedCount} of ${ids.length}. ` : ''}${errors.join(' · ')}`, true);
    } finally {
      request.selecting = false;
      setLibraryLoader('');
      if (libraryIsCurrent(request)) { setLibraryDisabled(false); updateLibrarySelection(); }
    }
  }

  // Tab switching + arrow-key navigation
  for (const tab of stepTabs) {
    tab.addEventListener('click', () => selectStepTab(tab.dataset.loopTab));
    tab.addEventListener('keydown', event => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const visible = stepTabs.filter(item => item.getClientRects().length);
      const next = visible[(visible.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + visible.length) % visible.length];
      selectStepTab(next.dataset.loopTab);
      next.focus();
    });
  }

  // Quick-start preset cards & cursor-following tooltips
  for (const card of presetCards) {
    card.addEventListener('click', () => {
      hideTooltip();
      const preset = LOOP_PRESETS[card.dataset.loopPreset];
      if (!preset) return;
      scenarioSelect.value = '';
      $('loopScenarioName').value = '';
      $('loopScenarioPrompt').value = '';
      fillPolicy(preset);
      renderAttachments();
      renderScenarioList();
      setMessage('loopConfigStatus', '');
    });
  }
  for (const node of dialog.querySelectorAll('[data-tip]')) {
    node.addEventListener('mouseenter', e => scheduleTooltip(node.dataset.tip, e.clientX, e.clientY));
    node.addEventListener('mousemove', e => placeTooltip(e.clientX, e.clientY));
    node.addEventListener('mouseleave', hideTooltip);
    node.addEventListener('focus', () => { const r = node.getBoundingClientRect(); scheduleTooltip(node.dataset.tip, r.left + 8, r.bottom - 4); });
    node.addEventListener('blur', hideTooltip);
  }
  $('loopToggleSaveDrawer').addEventListener('click', () => { renderView('manage'); renderScenarioList(); $('loopScenarioName').focus(); });

  // Contextual 1-click fixes & Gap A/B/D/E controls
  function ensureModelNoProgressSignal() {
    let row = findModelNoProgressRow();
    if (!row && signals.children.length < 12) row = addSignal(SIGNAL_TEMPLATES.no_progress);
    updateFields();
    invalidatePreview();
    return row;
  }

  $('loopFixNoProgressZero').addEventListener('click', () => { $('loopNoProgressOff').checked = true; updateFields(); invalidatePreview(); });
  $('loopFixNoProgressSignal').addEventListener('click', () => { $('loopNoProgressOff').checked = true; ensureModelNoProgressSignal(); $('loopModelNoProgressText').focus(); });
  $('loopFixNoProgressEnableCp').addEventListener('click', () => { $('loopCheckpointEnabled').checked = true; updateFields(); invalidatePreview(); selectStepTab('checkpoints'); });
  function setToggleMode(checkboxId, off, focusInputId) {
    $(checkboxId).checked = off; updateFields(); invalidatePreview();
    if (!off && focusInputId) $(focusInputId).focus();
  }
  for (const [onId, offId, boxId, inputId] of [
    ['loopMaxTurnsBoundedBtn', 'loopMaxTurnsUnlimitedBtn', 'loopMaxTurnsUnlimited', 'loopMaxTurns'],
    ['loopMaxMinutesBoundedBtn', 'loopMaxMinutesUnlimitedBtn', 'loopMaxMinutesUnlimited', 'loopMaxMinutes'],
    ['loopNoProgressLimitBtn', 'loopNoProgressOffBtn', 'loopNoProgressOff', 'loopNoProgress'],
    ['loopCheckpointEveryLimitBtn', 'loopCheckpointEveryOffBtn', 'loopCheckpointEveryOff', 'loopCheckpointEvery'],
    ['loopRolloverBoundedBtn', 'loopRolloverUnlimitedBtn', 'loopRolloverUnlimited', 'loopRolloverMax'],
  ]) {
    $(onId).addEventListener('click', () => setToggleMode(boxId, false, inputId));
    $(offId).addEventListener('click', () => setToggleMode(boxId, true));
  }
  for (const btn of dialog.querySelectorAll('[data-set-input]')) {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.setInput);
      if (!target) return;
      if (btn.dataset.setInput === 'loopMaxTurns') $('loopMaxTurnsUnlimited').checked = false;
      if (btn.dataset.setInput === 'loopMaxMinutes') $('loopMaxMinutesUnlimited').checked = false;
      target.value = btn.dataset.setVal; updateFields(); invalidatePreview();
    });
  }
  for (const btn of dialog.querySelectorAll('[data-step-input]')) {
    btn.addEventListener('click', () => {
      const target = $(btn.dataset.stepInput);
      if (!target || target.disabled) return;
      const min = target.min === '' ? -Infinity : Number(target.min);
      const max = target.max === '' ? Infinity : Number(target.max);
      const base = Number.isFinite(target.valueAsNumber) ? target.valueAsNumber : (Number.isFinite(min) ? min : 0);
      target.value = String(Math.min(max, Math.max(min, base + (Number(btn.dataset.step) || 0))));
      updateFields(); invalidatePreview();
    });
  }
  $('loopModelNoProgressEnabled').addEventListener('change', () => {
    if ($('loopModelNoProgressEnabled').checked) { ensureModelNoProgressSignal(); $('loopModelNoProgressText').focus(); }
    else { findModelNoProgressRow()?.remove(); updateFields(); invalidatePreview(); }
  });
  $('loopModelNoProgressText').addEventListener('input', () => {
    const row = findModelNoProgressRow();
    if (row) row.querySelector('[data-instruction]').value = $('loopModelNoProgressText').value;
    invalidatePreview();
  });
  $('loopEnableCpForRollover').addEventListener('click', () => { $('loopCheckpointEnabled').checked = true; updateFields(); invalidatePreview(); });
  $('loopApplyScenarioPrompt').addEventListener('click', () => {
    const selected = scenarios.find(scenario => scenario.id === scenarioSelect.value);
    if (!selected?.promptTemplate) return;
    setPrompt?.(selected.promptTemplate);
    setMessage('loopConfigStatus', `Loaded prompt template from "${selected.name}" into the composer.`);
  });
  $('loopCopyPromptToScenario').addEventListener('click', () => {
    const message = getContext().message.trim();
    if (!message) { setMessage('loopManageStatus', 'Composer prompt is empty.', true); return; }
    $('loopScenarioPrompt').value = message;
    $('loopScenarioPrompt').focus();
    setMessage('loopManageStatus', 'Copied composer prompt into the workflow template. Click "Save workflow" to persist.');
  });
  $('loopOpenDetectedLibrary').addEventListener('click', openLibrary);
  $('loopSeedOpenerFromChat').addEventListener('click', () => {
    const first = getContext().firstUserMessage;
    if (!first) return;
    $('loopOpenerTemplate').value = `Continue this task in a fresh chat using the attached starting files and latest checkpoint ({{checkpointName}}).\n\nOriginal task:\n${first}`;
    $('loopOpenerTemplate').focus(); updateFields(); invalidatePreview();
  });
  for (const chip of dialog.querySelectorAll('[data-insert-var]')) {
    chip.addEventListener('click', () => {
      const ta = $('loopOpenerTemplate'), token = chip.dataset.insertVar || '';
      const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? ta.value.length;
      ta.value = ta.value.slice(0, start) + token + ta.value.slice(end);
      ta.focus(); ta.setSelectionRange(start + token.length, start + token.length);
      updateFields(); invalidatePreview();
    });
  }
  for (const chip of dialog.querySelectorAll('[data-signal-template]')) {
    chip.addEventListener('click', () => {
      const template = SIGNAL_TEMPLATES[chip.dataset.signalTemplate];
      if (!template || signals.children.length >= 12) return;
      if (template.action === 'checkpoint' && !$('loopCheckpointEnabled').checked) $('loopCheckpointEnabled').checked = true;
      const row = addSignal(template); invalidatePreview(); row.querySelector('[data-name]').focus();
    });
  }

  form.addEventListener('input', event => { if (event.target !== $('loopModelNoProgressEnabled')) { updateFields(); invalidatePreview(); } });
  form.addEventListener('change', event => { if (event.target !== $('loopModelNoProgressEnabled')) { updateFields(); invalidatePreview(); } });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy) return;
    if (activeView === 'edit') {
      void perform(async stillOpen => {
        const result = await runEditor.save();
        if (!result || !stillOpen()) return;
        if (activeView === 'edit') renderView('history');
        setMessage('loopHistoryStatus', result.changed ? `Changes saved for turn ${result.effectiveFrom} onward.` : 'Settings are already up to date.');
        $('loopEditRun').focus();
      });
      return;
    }
    const rules = readPolicy();
    if (!rules) return;
    const dependencyError = validateLoopDependencies(rules);
    if (dependencyError) {
      selectStepTab(dependencyError.tab);
      setMessage('loopConfigStatus', dependencyError.message, true);
      return;
    }
    arm({ threadId: getContext().threadId, scenarioId: scenarioSelect.value, rules });
    dialog.close();
  });
  dialog.addEventListener('close', () => { scope++; hideTooltip(); });
  $('loopConfigTab').addEventListener('click', () => renderView('config'));
  $('loopHistoryTab').addEventListener('click', () => renderView('history'));
  $('loopManageBack').addEventListener('click', () => renderView('config'));
  $('loopEditRun').addEventListener('click', () => {
    if (current?.status !== 'running') return;
    runEditor.load(current);
    renderView('edit');
    selectStepTab('basics');
    fillPolicy(current.policy);
    setMessage('loopConfigStatus', '');
    $('loopTabBasics').focus();
  });
  $('loopClose').addEventListener('click', () => {
    if (activeView === 'edit') {
      renderView('history');
      $('loopEditRun').focus();
    } else dialog.close();
  });
  $('loopManageClose').addEventListener('click', () => dialog.close());
  $('loopHistoryClose').addEventListener('click', () => dialog.close());
  $('loopAddSignal').addEventListener('click', () => addSignal().querySelector('[data-name]').focus());
  $('loopDisarm').addEventListener('click', () => { arm(null); dialog.close(); });
  $('loopLibrary').addEventListener('click', openLibrary);
  scenarioSelect.addEventListener('change', () => applyScenarioSelection(scenarioSelect.value));
  function deleteScenarioById(id) {
    if (!id) return;
    perform(async stillOpen => {
      await rpc('loop/scenarios/delete', { id });
      if (!stillOpen()) return;
      scenarios = scenarios.filter(scenario => scenario.id !== id);
      if (activeArmed()?.scenarioId === id) arm(null);
      const wasSelected = scenarioSelect.value === id;
      loadScenarioOptions(wasSelected ? '' : scenarioSelect.value);
      if (wasSelected) fillPolicy(LOOP_PRESETS.simple);
      renderAttachments();
      setMessage('loopManageStatus', 'Workflow deleted.');
    });
  }
  $('loopSaveScenario').addEventListener('click', () => perform(async stillOpen => {
    const rules = readPolicy();
    if (!rules) { renderView('config'); return; }
    const dependencyError = validateLoopDependencies(rules);
    if (dependencyError) { renderView('config'); selectStepTab(dependencyError.tab); throw new Error(dependencyError.message); }
    const name = $('loopScenarioName').value.trim();
    if (!name) { $('loopScenarioName').focus(); throw new Error('Enter a workflow name.'); }
    const selected = scenarios.find(scenario => scenario.id === scenarioSelect.value);
    const params = { name, rules, promptTemplate: $('loopScenarioPrompt').value, ...(selected?.name === name ? { id: selected.id } : {}) };
    if ($('loopSaveFiles').checked) {
      await uploadAttachments();
      if (!stillOpen()) return;
      params.attachments = [...new Set(getContext().uploaded.map(file => file.id))];
    }
    const { scenario } = await rpc('loop/scenarios/save', params);
    if (!stillOpen()) return;
    scenarios = [...scenarios.filter(item => item.id !== scenario.id), scenario];
    loadScenarioOptions(scenario.id);
    renderAttachments();
    setMessage('loopManageStatus', `Saved workflow "${scenario.name}".`);
    setMessage('loopConfigStatus', `Saved workflow "${scenario.name}".`);
  }));
  $('loopDeleteScenario').addEventListener('click', () => deleteScenarioById(scenarioSelect.value));
  $('loopPreviewButton').addEventListener('click', () => perform(async stillOpen => {
    const rules = readPolicy();
    if (!rules) return;
    const dependencyError = validateLoopDependencies(rules);
    if (dependencyError) {
      selectStepTab(dependencyError.tab);
      throw new Error(dependencyError.message);
    }
    const { threadId, message, uploaded, pending, project } = getContext();
    const { opener, attachments, effectiveAttachments, checkpoint, blockedReason, attachmentNotice } = await rpc('loop/preview', {
      threadId, message, rules, scenarioId: scenarioSelect.value, attachments: uploaded.map(file => file.id),
    });
    if (!stillOpen()) return;
    $('loopPreviewOpener').textContent = opener || 'Enter the initiating prompt in the composer.';
    const files = [...(effectiveAttachments ?? attachments), ...pending];
    if (!effectiveAttachments && checkpoint?.state === 'matched') files.push(checkpoint.file);
    if (project) files.push({ name: 'Project package (resolved on the first turn)' });
    listFiles($('loopEffectiveAttachments'), files, 'No attachments');
    const status = [blockedReason && blockedReason !== checkpoint?.message ? blockedReason : '',
      attachmentNotice, checkpointSummary(checkpoint)].filter(Boolean).join('\n');
    setMessage('loopPreviewCheckpoint', status, Boolean(blockedReason));
    $('loopPreview').hidden = false;
  }));
  $('loopTestCheckpoint').addEventListener('click', () => perform(async stillOpen => {
    const threadId = $('loopCheckpointThread').value;
    if (!threadId) throw new Error('Select an existing chat.');
    const { checkpoint } = await rpc('loop/checkpoint/preview', { threadId, checkpoint: readCheckpoint() });
    if (stillOpen()) setMessage('loopCheckpointResult', checkpointSummary(checkpoint));
  }));
  function setAllLibrarySelected(checked) {
    const request = libraryRequest;
    if (!request || request.selecting) return;
    request.selected.clear();
    for (const row of $('libraryList').children) {
      const box = row.querySelector('input[type="checkbox"]');
      if (box) box.checked = checked;
      row.classList.toggle('selected', checked);
      if (checked && row.dataset.fileId) request.selected.add(row.dataset.fileId);
    }
    updateLibrarySelection();
  }
  $('librarySelectAll').addEventListener('click', () => setAllLibrarySelected(true));
  $('libraryClearAll').addEventListener('click', () => setAllLibrarySelected(false));
  $('libraryAttach').addEventListener('click', selectLibraryFiles);
  library.addEventListener('close', () => { libraryRequest = null; setLibraryLoader(''); });

  return { open, openLibrary, activeArmed, disarm: () => arm(null), updateRun, renderAttachments, resumeInNewChat };
}
