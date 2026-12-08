import { browserRateNoticeText } from './ui-core.js';

const outcomes = {
  running: 'Running', completed: 'Task completed', blocked: 'Unable to continue', limit: 'Turn limit reached',
  stopped: 'Stopped', failed: 'Failed', interrupted: 'Interrupted',
};
const phases = {
  preparing: 'Preparing', submitting: 'Submitting', turn: 'Waiting for the turn', waiting: 'Waiting to continue',
  verifying_checkpoint: 'Verifying checkpoint', opening_tab: 'Opening a new ChatGPT tab',
};
const actions = {
  continue: 'Continue', complete: 'Complete task', blocked: 'Stop as blocked',
  checkpoint: 'Save checkpoint and continue', rollover: 'Open a new chat', retry: 'Retry verified unsent turn',
};
const sources = { bridge: 'Bridge upload', project: 'Project', history: 'Earlier message' };

export function loopOwnsThread(loop, threadId) {
  return Boolean(threadId && loop && (loop.threadId === threadId || loop.currentThreadId === threadId
    || loop.chats?.some(chat => chat.threadId === threadId)));
}

export function loopSummary(loop) {
  const state = outcomes[loop.status] || loop.status;
  const detail = loop.status === 'running' ? phases[loop.phase] || state : state;
  const pending = loop.status !== 'running' && loop.pendingRollover;
  let rollover = '';
  if (pending?.openDelivery === 'proved_not_started') rollover = 'Replacement tab open ended before dispatch';
  else if (pending?.target) rollover = 'Replacement tab admitted, delivery unconfirmed';
  else if (Number.isInteger(pending?.createdBrowserTabId)) rollover = 'Replacement tab created, connection unconfirmed';
  else if (pending) rollover = 'Replacement tab creation unconfirmed';
  return [detail, `Turn ${loop.iteration} of ${loop.maxIterations}`, loop.decision?.rule, loop.reason, rollover, pending?.openError]
    .filter((entry, index, entries) => entry && entries.indexOf(entry) === index).join(' · ');
}

export function checkpointSummary(result) {
  if (!result) return '';
  const state = { none: 'No match', ambiguous: 'Ambiguous', matched: 'Matched', invalid: 'Verification failed' }[result.state] || result.state;
  const names = result.file ? [fileDescription(result.file)] : (result.candidates || []).map(candidate => candidate.name);
  const message = result.rateLimit ? browserRateNoticeText(result.rateLimit) : result.message;
  return [`${state}${names.length ? ` · ${names.join(', ')}` : ''}`, message].filter(Boolean).join('\n');
}

function fileDescription(file) {
  return [file.name, file.size == null ? '' : `${file.size.toLocaleString()} bytes`, file.sha256 ? `SHA-256 ${file.sha256}` : '']
    .filter(Boolean).join(' · ');
}

function element(tag, text = '') {
  const node = globalThis.document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function option(text, value) {
  const node = element('option', text);
  node.value = value;
  return node;
}

function button(text, onClick) {
  const node = element('button', text);
  node.type = 'button';
  node.className = 'ghost';
  node.addEventListener('click', onClick);
  return node;
}

function listFiles(host, files, noFilesText) {
  host.replaceChildren(...(files.length ? files.map(file => element('li', fileDescription(file))) : [element('li', noFilesText)]));
}

export function setupLoopUi({ rpc, getContext, addAttachment, uploadAttachments, onArmedChange, navigate, stop }) {
  const $ = id => globalThis.document.getElementById(id);
  const dialog = $('loopDialog');
  const form = $('loopForm');
  const library = $('libraryDialog');
  const signals = $('loopSignals');
  const scenarioSelect = $('loopScenario');
  let scenarios = [];
  let armed = null;
  let current = null;
  let scope = 0;
  let busy = false;
  let libraryRequest = null;

  function setMessage(id, text, error = false) {
    const node = $(id);
    node.textContent = text;
    node.classList.toggle('error', error);
  }

  function invalidatePreview() {
    $('loopPreview').hidden = true;
    $('loopCheckpointResult').textContent = '';
  }

  function activeArmed() {
    return armed?.threadId === getContext().threadId ? armed : null;
  }

  function arm(selection) {
    armed = selection;
    onArmedChange();
  }

  function readCheckpoint() {
    if (!$('loopCheckpointEnabled').checked) return { enabled: false, selector: 'sole', every: 0 };
    return {
      enabled: true,
      selector: $('loopCheckpointSelector').value,
      filename: $('loopCheckpointFilename').value,
      every: $('loopCheckpointEvery').valueAsNumber,
    };
  }

  function readPolicy() {
    if (!form.reportValidity()) return null;
    return {
      maxIterations: $('loopMaxTurns').valueAsNumber,
      maxErrors: $('loopMaxErrors').valueAsNumber,
      maxNoProgress: $('loopNoProgress').valueAsNumber,
      maxMinutes: $('loopMaxMinutes').valueAsNumber,
      contextLimitAction: $('loopContextLimit').value,
      rollover: {
        max: $('loopRolloverMax').valueAsNumber,
        openerMode: $('loopOpenerMode').value,
        template: $('loopOpenerTemplate').value,
        checkpoint: $('loopRolloverCheckpoint').value,
      },
      checkpoint: readCheckpoint(),
      signals: Array.from(signals.children, row => ({
        name: row.querySelector('[data-name]').value,
        instruction: row.querySelector('[data-instruction]').value,
        action: row.querySelector('[data-action]').value,
      })),
    };
  }

  function updateFields() {
    const enabled = $('loopCheckpointEnabled').checked;
    $('loopCheckpointOptions').hidden = !enabled;
    $('loopCheckpointFilenameField').hidden = !enabled || $('loopCheckpointSelector').value === 'sole';
    $('loopCheckpointFilename').required = !$('loopCheckpointFilenameField').hidden;
    $('loopCheckpointFilename').disabled = $('loopCheckpointFilenameField').hidden;
    $('loopCheckpointEvery').disabled = !enabled;
    $('loopOpenerTemplateField').hidden = $('loopOpenerMode').value !== 'template';
    $('loopOpenerTemplate').required = !$('loopOpenerTemplateField').hidden;
    $('loopOpenerTemplate').disabled = $('loopOpenerTemplateField').hidden;
    $('loopAddSignal').disabled = signals.children.length >= 12;
    $('loopDeleteScenario').disabled = !scenarioSelect.value;
    $('loopDisarm').hidden = !activeArmed();
  }

  function addSignal(signal = {}) {
    const row = $('loopSignalTemplate').content.firstElementChild.cloneNode(true);
    row.querySelector('[data-name]').value = signal.name || '';
    row.querySelector('[data-instruction]').value = signal.instruction || '';
    row.querySelector('[data-action]').value = signal.action || 'blocked';
    row.querySelector('[data-up]').addEventListener('click', () => {
      row.previousElementSibling?.before(row);
      invalidatePreview();
    });
    row.querySelector('[data-down]').addEventListener('click', () => {
      row.nextElementSibling?.after(row);
      invalidatePreview();
    });
    row.querySelector('[data-remove]').addEventListener('click', () => { row.remove(); updateFields(); invalidatePreview(); });
    signals.append(row);
    updateFields();
    return row;
  }

  function fillPolicy(policy = {}) {
    $('loopMaxTurns').value = policy.maxIterations ?? 50;
    $('loopMaxErrors').value = policy.maxErrors ?? 1;
    $('loopNoProgress').value = policy.maxNoProgress ?? 5;
    $('loopMaxMinutes').value = policy.maxMinutes ?? 60;
    $('loopContextLimit').value = policy.contextLimitAction ?? 'stop';
    $('loopRolloverMax').value = policy.rollover?.max ?? 1;
    $('loopOpenerMode').value = policy.rollover?.openerMode ?? 'original';
    $('loopOpenerTemplate').value = policy.rollover?.template ?? '';
    $('loopRolloverCheckpoint').value = policy.rollover?.checkpoint ?? 'none';
    $('loopCheckpointEnabled').checked = policy.checkpoint?.enabled ?? false;
    $('loopCheckpointSelector').value = policy.checkpoint?.selector ?? 'sole';
    $('loopCheckpointFilename').value = policy.checkpoint?.filename ?? '';
    $('loopCheckpointEvery').value = policy.checkpoint?.every ?? 0;
    signals.replaceChildren();
    for (const signal of policy.signals || []) addSignal(signal);
    updateFields();
    invalidatePreview();
  }

  function renderAttachments() {
    if (!dialog.open) return;
    const saved = scenarios.find(scenario => scenario.id === scenarioSelect.value)?.attachments || [];
    const { uploaded, pending, project } = getContext();
    const files = [...new Map([...saved, ...uploaded].map(file => [file.id, file])).values(), ...pending];
    listFiles($('loopAttachmentList'), files, 'No files selected');
    $('loopProjectAttachment').hidden = !project;
    invalidatePreview();
  }

  function loadScenarioOptions(id = '') {
    scenarioSelect.replaceChildren(option('Quick setup', ''), ...scenarios.map(scenario => option(scenario.name, scenario.id)));
    scenarioSelect.value = scenarios.some(scenario => scenario.id === id) ? id : '';
    $('loopScenarioName').value = scenarios.find(scenario => scenario.id === scenarioSelect.value)?.name || '';
    $('loopSaveFiles').checked = false;
    updateFields();
  }

  async function perform(task) {
    if (busy) return;
    const opened = scope;
    busy = true;
    setMessage('loopConfigStatus', '');
    try {
      const completion = task(() => scope === opened && dialog.open);
      $('loopEditor').inert = true;
      await completion;
    }
    catch (error) {
      if (scope === opened && dialog.open) setMessage('loopConfigStatus', error.message, true);
    } finally {
      busy = false;
      $('loopEditor').inert = false;
    }
  }

  async function open(loop) {
    if (dialog.open) return;
    current = loop;
    history = [];
    const opened = ++scope;
    const threadId = getContext().threadId;
    const selected = activeArmed();
    renderView(loop?.status === 'running' ? 'history' : 'config');
    dialog.showModal();
    setMessage('loopHistoryStatus', '');
    loadScenarioOptions(selected?.scenarioId);
    updateRun(loop);
    $('loopScenario').disabled = true;
    setMessage('loopConfigStatus', '');
    fillPolicy(selected?.rules);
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
      if (Array.from(field.options).some(option => option.value === threadId)) field.value = threadId;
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
    $('loopConfigPane').hidden = view !== 'config';
    $('loopHistoryPane').hidden = view !== 'history';
    $('loopConfigTab').setAttribute('aria-pressed', String(view === 'config'));
    $('loopHistoryTab').setAttribute('aria-pressed', String(view === 'history'));
  }

  function renderHistory(loops) {
    const host = $('loopRunList');
    const openRuns = new Set(Array.from(host.querySelectorAll('details[open]'), node => node.dataset.runId));
    const records = loops.map((loop, index) => {
      const card = element('details');
      card.dataset.runId = loop.id;
      card.open = openRuns.has(loop.id) || index === 0;
      card.append(element('summary', [loop.scenario, loopSummary(loop)].filter(Boolean).join(' · ')));
      if (loop.startedAt) card.append(element('p', new Date(loop.startedAt).toLocaleString()));
      if (loop.status === 'running') card.append(button('Stop Loop', stop));
      if (loop.decision) {
        const detail = decisionDescription(loop.decision);
        card.append(element('p', detail));
      }
      if (loop.pendingRollover?.rateLimit?.recommendation) {
        card.append(element('p', loop.pendingRollover.rateLimit.recommendation));
      }
      const counters = [`${loop.errors || 0} consecutive errors`, `${loop.noProgress || 0} completed turns without progress`, `${loop.rollovers || 0} rollovers`];
      if (loop.deadlineAt && loop.status === 'running') counters.push(`deadline ${new Date(loop.deadlineAt).toLocaleTimeString()}`);
      card.append(element('p', counters.join(' · ')));
      const chats = loop.chats || [];
      if (chats.length) {
        const list = element('ul');
        for (const [chatIndex, chat] of chats.entries()) {
          const item = element('li');
          const label = chatIndex === 0 ? 'Original chat' : `Continued chat ${chatIndex}`;
          item.append(button(`${label}${chat.threadId === loop.currentThreadId ? ' · Current' : ''}`, () => {
            dialog.close();
            navigate(chat);
          }));
          if (/^[A-Za-z0-9_-]{1,128}$/.test(chat.sessionId || '')) {
            const link = element('a', 'View in ChatGPT');
            link.href = `https://chatgpt.com/c/${encodeURIComponent(chat.sessionId)}`;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            item.append(' ', link);
          }
          list.append(item);
        }
        card.append(list);
      }
      if (loop.attachments?.length) {
        card.append(element('h4', 'Starting attachments'));
        const list = element('ul');
        listFiles(list, loop.attachments, '');
        card.append(list);
      }
      if (loop.checkpointStatus && (loop.checkpointStatus.state !== 'invalid' || !loop.checkpointFailures?.length)) {
        card.append(element('p', checkpointSummary(loop.checkpointStatus)));
      }
      if (loop.checkpointFailures?.length) {
        card.append(element('h4', 'Checkpoint failures'));
        const list = element('ul');
        for (const result of loop.checkpointFailures) {
          list.append(element('li', `Turn ${result.iteration} · ${checkpointSummary(result)}`));
        }
        card.append(list);
      }
      if (loop.checkpoints?.length) {
        card.append(element('h4', 'Saved checkpoints'));
        const list = element('ul');
        for (const file of loop.checkpoints) {
          const item = element('li', `Turn ${file.iteration} · ${fileDescription(file)}`);
          if (file.id) {
            const link = element('a', 'Download');
            link.href = `/attachment/${encodeURIComponent(file.id)}`;
            link.download = file.name;
            item.append(' ', link);
          }
          list.append(item);
        }
        card.append(list);
      }
      if (loop.signals?.completion) {
        const marks = element('details');
        marks.append(element('summary', 'Run markers'), element('p', `Completion · ${loop.signals.completion}`));
        for (const signal of loop.signals.custom || []) marks.append(element('p', `${signal.name} · ${signal.marker}`));
        card.append(marks);
      }
      if (loop.history?.length) {
        card.append(element('h4', 'Turn decisions'));
        const decisions = element('ul');
        for (const entry of [...loop.history].reverse()) decisions.append(element('li', `Turn ${entry.iteration} · ${decisionDescription(entry)}`));
        card.append(decisions);
      }
      return card;
    });
    host.replaceChildren(...(records.length ? records : [element('p', 'No Loop runs in this chat.')]));
  }

  function decisionDescription(entry) {
    return [entry.rule, actions[entry.action] || entry.action, entry.reason, entry.errorCode]
      .filter(Boolean).join(' · ');
  }

  function updateRun(loop) {
    current = loop;
    if (!dialog.open) return;
    $('loopConfigTab').disabled = loop?.status === 'running';
    if ($('loopConfigTab').disabled) renderView('history');
    renderHistory(loop ? [loop, ...history.filter(record => record.id !== loop.id)] : history);
  }

  function libraryIsCurrent(request) {
    if (request !== libraryRequest || !library.open) return false;
    const context = getContext();
    if (request.threadId === context.threadId && request.sourceClientId === context.sourceClientId && request.cwd === context.cwd) return true;
    setMessage('libraryStatus', 'The selected chat, tab or project changed. Reopen the Library for the current composer.', true);
    $('libraryFiles').disabled = true;
    $('libraryAttach').disabled = true;
    return false;
  }

  async function openLibrary() {
    if (library.open) return;
    const { threadId, sourceClientId, cwd } = getContext();
    const request = { threadId, sourceClientId, cwd, files: new Map() };
    libraryRequest = request;
    $('libraryFiles').replaceChildren();
    $('libraryAttach').disabled = true;
    $('libraryScope').textContent = '';
    setMessage('libraryStatus', 'Looking up files…');
    library.showModal();
    try {
      const result = await rpc('file/library/list', { threadId, cwd });
      if (!libraryIsCurrent(request)) return;
      $('libraryScope').textContent = result.remoteAvailable
        ? 'Files available to this composer.' : 'Bridge uploads, project files and attachments from this chat. Remote ChatGPT Library browsing is unavailable.';
      for (const file of result.files || []) {
        if (!file?.id || !file.name || !file.selectionIdentity) continue;
        request.files.set(file.id, file);
        const size = file.size == null ? '' : ` · ${file.size.toLocaleString()} bytes`;
        $('libraryFiles').append(option(`${file.name} · ${sources[file.source] || 'Library'}${size}`, file.id));
      }
      $('libraryFiles').selectedIndex = -1;
      setMessage('libraryStatus', request.files.size ? '' : 'No reusable files are available for this composer.');
    } catch (error) {
      if (libraryIsCurrent(request)) setMessage('libraryStatus', error.message, true);
    }
  }

  async function selectLibraryFile() {
    const request = libraryRequest;
    const id = $('libraryFiles').value;
    if (!request || !libraryIsCurrent(request) || !request.files.has(id) || request.selecting) return;
    request.selecting = true;
    $('libraryAttach').disabled = true;
    $('libraryFiles').disabled = true;
    setMessage('libraryStatus', 'Verifying selected file…');
    try {
      const { file } = await rpc('file/library/select', {
        threadId: request.threadId, sourceClientId: request.sourceClientId, cwd: request.cwd, id,
        selectionIdentity: request.files.get(id).selectionIdentity,
      });
      if (!libraryIsCurrent(request)) return;
      if (!file?.id || !file.name) throw new Error('Bridge did not return a verified attachment');
      addAttachment(file);
      library.close();
      renderAttachments();
    } catch (error) {
      if (libraryIsCurrent(request)) setMessage('libraryStatus', error.message, true);
    } finally {
      request.selecting = false;
      if (libraryIsCurrent(request)) {
        $('libraryFiles').disabled = false;
        $('libraryAttach').disabled = !$('libraryFiles').value;
      }
    }
  }

  form.addEventListener('input', () => { updateFields(); invalidatePreview(); });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (busy) return;
    const rules = readPolicy();
    if (!rules) return;
    if (rules.rollover.checkpoint !== 'none' || rules.signals.some(signal => signal.action === 'checkpoint')) {
      if (!rules.checkpoint.enabled) {
        setMessage('loopConfigStatus', 'Enable checkpoint selection for this rule.', true);
        return;
      }
    }
    arm({ threadId: getContext().threadId, scenarioId: scenarioSelect.value, rules });
    dialog.close();
  });
  dialog.addEventListener('close', () => { scope++; });
  $('loopConfigTab').addEventListener('click', () => renderView('config'));
  $('loopHistoryTab').addEventListener('click', () => renderView('history'));
  $('loopClose').addEventListener('click', () => dialog.close());
  $('loopAddSignal').addEventListener('click', () => addSignal().querySelector('[data-name]').focus());
  $('loopDisarm').addEventListener('click', () => { arm(null); dialog.close(); });
  $('loopLibrary').addEventListener('click', openLibrary);
  scenarioSelect.addEventListener('change', () => {
    const selected = scenarios.find(scenario => scenario.id === scenarioSelect.value);
    $('loopScenarioName').value = selected?.name || '';
    $('loopSaveFiles').checked = false;
    fillPolicy(selected?.rules);
    renderAttachments();
  });
  $('loopSaveScenario').addEventListener('click', () => perform(async stillOpen => {
    const rules = readPolicy();
    if (!rules) return;
    const name = $('loopScenarioName').value.trim();
    if (!name) throw new Error('Enter a scenario name.');
    const selected = scenarios.find(scenario => scenario.id === scenarioSelect.value);
    const params = { name, rules, ...(selected?.name === name ? { id: selected.id } : {}) };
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
    setMessage('loopConfigStatus', `Saved ${scenario.name}.`);
  }));
  $('loopDeleteScenario').addEventListener('click', () => perform(async stillOpen => {
    const id = scenarioSelect.value;
    if (!id) return;
    await rpc('loop/scenarios/delete', { id });
    if (!stillOpen()) return;
    scenarios = scenarios.filter(scenario => scenario.id !== id);
    if (activeArmed()?.scenarioId === id) arm(null);
    loadScenarioOptions();
    fillPolicy();
    renderAttachments();
    setMessage('loopConfigStatus', 'Scenario deleted.');
  }));
  $('loopPreviewButton').addEventListener('click', () => perform(async stillOpen => {
    const rules = readPolicy();
    if (!rules) return;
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
    const { checkpoint } = await rpc('loop/checkpoint/preview', {
      threadId, checkpoint: readCheckpoint(), sourceClientId: getContext().sourceClientId, verify: true,
    });
    if (stillOpen()) setMessage('loopCheckpointResult', checkpointSummary(checkpoint), checkpoint?.state === 'invalid');
  }));
  $('libraryFiles').addEventListener('change', () => { $('libraryAttach').disabled = !libraryRequest?.files.has($('libraryFiles').value); });
  $('libraryAttach').addEventListener('click', selectLibraryFile);
  $('libraryFiles').addEventListener('dblclick', selectLibraryFile);
  library.addEventListener('close', () => { libraryRequest = null; $('libraryFiles').disabled = false; });

  return { open, openLibrary, activeArmed, disarm: () => arm(null), updateRun, renderAttachments };
}
