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
