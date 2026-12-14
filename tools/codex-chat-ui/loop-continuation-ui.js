export function setupLoopContinuation({ $, rpc, getContext, arm, activeArmed, setPrompt }) {
  const start = $('loopStartFromBeginning');
  const saved = $('loopSavedRun');
  const status = $('loopContinuationStatus');
  const submit = $('loopSaveRun');
  let config = false;
  let request = 0;
  let candidates = [];

  function render(isConfig = config) {
    config = isConfig;
    const continuing = config && !start.checked;
    $('loopStartChoice').hidden = !config;
    $('loopContinuationPane').hidden = !continuing;
    $('loopEditor').toggleAttribute('data-continue', continuing);
    if (config) submit.textContent = continuing ? 'Use Saved Loop' : 'Use Loop';
    submit.disabled = continuing && !saved.value;
  }

  function reset() {
    request++;
    start.checked = true;
    candidates = [];
    saved.replaceChildren();
    status.textContent = '';
    render();
  }

  start.addEventListener('change', async () => {
    const id = ++request;
    saved.replaceChildren();
    candidates = [];
    status.textContent = '';
    render();
    if (start.checked) return;
    const { threadId } = getContext();
    saved.disabled = true;
    status.textContent = 'Loading saved Loops…';
    try {
      const { loops } = await rpc('loop/continuations', { threadId });
      if (id !== request) return;
      candidates = loops;
      const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      saved.replaceChildren(new globalThis.Option('Select a saved Loop', ''), ...loops.map(loop =>
        new globalThis.Option(`${loop.title} · ${date.format(loop.finishedAt)}`, loop.id)));
      saved.value = loops.find(loop => loop.inDestination)?.id || '';
      status.textContent = loops.length ? '' : 'No saved Loops are available to continue.';
    } catch (error) {
      if (id === request) status.textContent = error.message;
    } finally {
      if (id === request) {
        saved.disabled = !candidates.length;
        render();
      }
    }
  });

  saved.addEventListener('change', () => render());

  async function prepare(stillCurrent, loop = candidates.find(item => item.id === saved.value)) {
    if (!loop) throw new Error('Select a saved Loop to continue.');
    const { threadId } = getContext();
    const { id: loopId, finishedAt } = loop;
    const { message, sessionId } = await rpc('loop/continuation/preview', { threadId, loopId, finishedAt });
    if (loop.canContinueHere && (threadId !== loop.currentThreadId || sessionId !== loop.sessionId)) {
      throw new Error('The original conversation changed. Reopen the Loop to check its history.');
    }
    if (!stillCurrent() || getContext().threadId !== threadId) return;
    const existing = activeArmed()?.continuation;
    const draft = getContext().message.trim();
    arm({ threadId, continuation: { loopId, finishedAt, sessionId } });
    if (existing?.loopId === loopId && draft) return;
    setPrompt?.(draft && !existing ? `${message}\n\nAdditional instructions:\n${draft}` : message);
  }

  return { render, reset, prepare, isSelected: () => !start.checked };
}

// Measure the actual labels, including the turn counters and dismiss button.
// The available width changes with the sidebar as well as the viewport.
export function setupLoopBannerActions(notice, showMenu) {
  const doc = notice.ownerDocument;
  function fit() {
    const split = notice.querySelector('.loop-status-split');
    if (!split || !notice.clientWidth) return;
    const focused = split.firstElementChild === doc.activeElement;
    // Keep the label if it fits beside the existing lines of text.
    split.setAttribute('data-compact', '');
    const height = notice.offsetHeight;
    split.removeAttribute('data-compact');
    const compact = notice.offsetHeight > height || notice.scrollWidth > notice.clientWidth;
    split.toggleAttribute('data-compact', compact);
    if (focused) (compact ? split.lastElementChild : split.firstElementChild).focus({ preventScroll: true });
  }
  let width = 0;
  new doc.defaultView.ResizeObserver(([entry]) => {
    if (width === entry.contentRect.width) return;
    width = entry.contentRect.width;
    fit();
  }).observe(notice);

  return (actions, entries) => {
    const [label, run] = entries[0];
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'ghost';
    button.textContent = label;
    button.addEventListener('click', () => void run());
    if (entries.length === 1) {
      actions.prepend(button);
      return;
    }
    const split = doc.createElement('div');
    split.className = 'loop-status-split';
    button.classList.add('loop-btn-accent');
    const more = doc.createElement('button');
    more.type = 'button';
    more.className = 'ghost loop-status-menu-toggle loop-btn-accent';
    more.setAttribute('aria-label', 'More Loop actions');
    more.setAttribute('aria-expanded', 'false');
    more.setAttribute('aria-controls', 'loopStatusActions');
    const text = doc.createElement('span');
    text.textContent = 'More';
    more.append(text);
    more.addEventListener('click', () => showMenu(more, split.hasAttribute('data-compact') ? entries : entries.slice(1)));
    split.append(button, more);
    actions.prepend(split);
    fit();
  };
}
