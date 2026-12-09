const sources = { bridge: 'Bridge upload', project: 'Project', history: 'Earlier message', cached_chat: 'Cached chat attachment', workflow: 'Workflow file', reference: 'ChatGPT reference' };
const descriptions = {
  cached: 'Files stored in Bridge, including attachments from previously used chats.',
  chat: 'Earlier uploads from the selected ChatGPT conversation.',
  account: '',
};

export function setupAttachmentLibrary({ $, rpc, getContext, addAttachment, uploadAttachment, onAttachmentsChanged, formatBytes }) {
  const dialog = $('libraryDialog');
  const list = $('libraryList');
  const search = $('librarySearch');
  const navigation = [...dialog.querySelectorAll('[data-library-view]')];
  let request = null;
  let searchTimer;

  function setStatus(text = '', error = false) {
    $('libraryStatus').textContent = text;
    $('libraryStatus').classList.toggle('error', error);
  }

  function setLoader(text = '') {
    $('libraryLoader').hidden = !text;
    $('libraryLoaderText').textContent = text;
  }

  function isCurrent(current) {
    if (request !== current || !dialog.open) return false;
    const { threadId, sourceClientId, cwd } = getContext();
    const { context } = current;
    if (context.threadId === threadId && context.sourceClientId === sourceClientId && context.cwd === cwd) return true;
    setLoader();
    setStatus('The selected chat, tab or project changed. Reopen the Library for the current composer.', true);
    $('libraryAttach').disabled = true;
    return false;
  }

  function updateSelection(current) {
    const count = current.selected.size;
    const rows = [...list.children];
    $('librarySelectionCount').textContent = `${count} selected`;
    $('libraryToolbar').hidden = current.view === 'account' || (!count && !rows.length);
    $('libraryAttach').hidden = current.view === 'account';
    $('libraryAttach').textContent = count > 1 ? `Attach selected (${count})` : count === 1 ? 'Attach 1 file' : 'Attach selected';
    $('libraryAttach').disabled = current.busy || !count;
    $('libraryClearAll').disabled = current.busy || !count;
    $('librarySelectAll').disabled = current.busy || !rows.some(row => !row.querySelector('input').checked);
  }

  function markRow(row, box, checked) {
    box.checked = checked;
    row.classList.toggle('selected', checked);
  }

  function setChecked(current, row, box, checked) {
    const key = row.dataset.key;
    if (checked) current.selected.set(key, current.results.get(key));
    else current.selected.delete(key);
    markRow(row, box, checked);
  }

  function renderFile(current, key, file) {
    const row = list.ownerDocument.createElement('label');
    row.className = 'library-item';
    row.dataset.fileId = file.id;
    row.dataset.key = key;
    const box = list.ownerDocument.createElement('input');
    box.type = 'checkbox';
    markRow(row, box, current.selected.has(key));
    box.addEventListener('change', () => {
      setChecked(current, row, box, box.checked);
      updateSelection(current);
    });
    const info = list.ownerDocument.createElement('div');
    info.className = 'library-item-info';
    const name = list.ownerDocument.createElement('div');
    name.className = 'library-item-name';
    name.textContent = file.name;
    name.title = file.name;
    const meta = list.ownerDocument.createElement('div');
    meta.className = 'library-item-meta';
    for (const [text, className] of [
      [file.chatTitle || sources[file.source] || 'Library', 'loop-pill'],
      [file.size != null && !file.libraryReference ? formatBytes(file.size) : '', ''],
      [file.cached && file.view !== 'cached' ? 'Cached' : '', 'loop-pill good'],
      [file.attached ? 'Attached' : '', 'loop-pill active'],
    ]) {
      if (!text) continue;
      const label = list.ownerDocument.createElement('span');
      label.className = className;
      label.textContent = text;
      meta.append(label);
    }
    info.append(name, meta);
    row.append(box, info);
    return row;
  }

  async function load(current) {
    if (!isCurrent(current) || current.busy) return;
    const { view, context } = current;
    const query = search.value.trim();
    const loadId = ++current.loadId;
    const stillLoading = () => isCurrent(current) && current.loadId === loadId;
    setStatus();
    setLoader();
    current.results.clear();
    list.replaceChildren();
    $('libraryEmpty').hidden = true;
    $('libraryScope').textContent = descriptions[view];
    $('libraryImport').hidden = view !== 'account';
    search.hidden = view !== 'cached';
    for (const button of navigation) button.setAttribute('aria-pressed', String(button.dataset.libraryView === view));
    updateSelection(current);
    if (view === 'account') return;
    setLoader(view === 'cached' ? 'Loading cached files…' : 'Reading files from the current chat…');
    try {
      const result = await rpc('file/library/list', { ...context, view, query });
      if (!stillLoading()) return;
      const attached = new Set(current.getFiles().map(file => file.id));
      for (const file of result.files || []) {
        if (!file?.id || !file.name || !file.selectionIdentity) continue;
        const key = `${view}:${file.id}`;
        const entry = { ...file, view };
        current.results.set(key, entry);
        if (current.selected.has(key)) current.selected.set(key, entry);
        list.append(renderFile(current, key, { ...entry, attached: attached.has(file.id) }));
      }
      const empty = $('libraryEmpty');
      empty.hidden = current.results.size > 0;
      empty.textContent = view === 'chat' ? 'No earlier uploads are available from the current chat.'
        : query ? 'No cached files match your search.' : 'No cached files yet.';
      if (result.total > current.results.size) setStatus(`Showing ${current.results.size} of ${result.total}. Search to narrow the list.`);
      updateSelection(current);
    } catch (error) {
      if (stillLoading()) setStatus(error.message, true);
    } finally {
      if (stillLoading()) setLoader();
    }
  }

  function setBusy(current, busy) {
    current.busy = busy;
    dialog.setAttribute('closedby', busy ? 'none' : 'closerequest');
    for (const input of dialog.querySelectorAll('button, input')) {
      if (input.id !== 'libraryAttach' && input.id !== 'librarySelectAll' && input.id !== 'libraryClearAll') input.disabled = busy;
    }
    updateSelection(current);
  }

  async function attach(current, entries, loadFile) {
    if (!current || !isCurrent(current) || current.busy || !entries.length) return;
    ++current.loadId;
    setBusy(current, true);
    setStatus();
    const errors = [];
    let attached = 0;
    try {
      for (const [index, [key, entry]] of entries.entries()) {
        if (!isCurrent(current)) return;
        setLoader(`Attaching ${index + 1} of ${entries.length}${entry.cached ? ' (cached)' : ''}: ${entry.name}…`);
        try {
          const file = await loadFile(entry);
          if (!isCurrent(current)) return;
          if (!file?.id || !file.name) throw new Error('Bridge did not return a verified attachment');
          current.addFile(file);
          attached++;
          current.selected.delete(key);
          const row = [...list.children].find(node => node.dataset.key === key);
          if (row) markRow(row, row.querySelector('input'), false);
        } catch (error) {
          errors.push(`${entry.name}: ${error.message}`);
        }
      }
      if (!isCurrent(current)) return;
      if (!errors.length) dialog.close();
      else setStatus(`${attached ? `Attached ${attached} of ${entries.length}. ` : ''}${errors.join(' · ')}`, true);
    } finally {
      if (attached) onAttachmentsChanged();
      if (request === current) {
        setLoader();
        setBusy(current, false);
      }
    }
  }

  function open({ title = 'Choose attachments', addFile = addAttachment, getFiles = () => getContext().uploaded || [] } = {}) {
    if (dialog.open) return;
    const { threadId, cwd, sourceClientId } = getContext();
    request = { context: { threadId, cwd, sourceClientId }, addFile, getFiles, view: 'cached', busy: false,
      results: new Map(), selected: new Map(), loadId: 0 };
    $('libraryTitle').textContent = title;
    search.value = '';
    $('libraryReference').value = '';
    $('libraryReferenceName').value = '';
    dialog.showModal();
    void load(request);
    search.focus();
  }

  for (const button of navigation) button.addEventListener('click', () => {
    if (!request || request.busy || request.view === button.dataset.libraryView) return;
    clearTimeout(searchTimer);
    request.view = button.dataset.libraryView;
    void load(request);
  });
  search.addEventListener('input', () => {
    const current = request;
    if (!current) return;
    ++current.loadId;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void load(current), 120);
  });
  $('librarySelectAll').addEventListener('click', () => {
    for (const row of list.children) setChecked(request, row, row.querySelector('input'), true);
    updateSelection(request);
  });
  $('libraryClearAll').addEventListener('click', () => {
    request.selected.clear();
    for (const row of list.children) markRow(row, row.querySelector('input'), false);
    updateSelection(request);
  });
  $('libraryAttach').addEventListener('click', () => {
    const current = request;
    if (!current) return;
    void attach(current, [...current.selected], async entry => {
      const { id, view, selectionIdentity } = entry;
      const { file } = await rpc('file/library/select', { ...current.context, id, view, selectionIdentity });
      return file;
    });
  });
  const input = $('libraryImportInput');
  const referenceInput = $('libraryReference');
  const referenceName = $('libraryReferenceName');
  referenceInput.addEventListener('paste', event => {
    const html = event.clipboardData?.getData('text/html');
    if (!html) return;
    const template = referenceInput.ownerDocument.createElement('template');
    template.innerHTML = html;
    const file = template.content.querySelector('[data-prompt-link-href^="chatgpt-library-file://"], a[href^="chatgpt-library-file://"]');
    if (!file) return;
    event.preventDefault();
    referenceInput.value = file.getAttribute('data-prompt-link-href') || file.getAttribute('href');
    referenceName.value = file.getAttribute('data-prompt-link-label') || file.textContent.trim();
  });
  $('libraryReferenceButton').addEventListener('click', () => {
    const name = referenceName.value.trim();
    const href = referenceInput.value.trim();
    if (!name || !href) { setStatus('Enter the ChatGPT Library file reference and name.', true); return; }
    void attach(request, [['reference', { name }]], async () => (await rpc('file/library/reference', { href, name })).file);
  });
  $('libraryImportButton').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const entries = [...input.files].map((file, index) => [index, file]);
    input.value = '';
    void attach(request, entries, uploadAttachment);
  });
  dialog.addEventListener('cancel', event => { if (request?.busy) event.preventDefault(); });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    clearTimeout(searchTimer);
    request = null;
    setLoader();
  });
  return open;
}
