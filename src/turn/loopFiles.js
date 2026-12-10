import { createHash } from 'node:crypto';
import { isConcreteChatSessionId } from '../browserLaunch.js';
import { clientMatchesSession, sessionIdFromClient } from '../bridge/clientSelection.js';
import { CHATGPT_LIBRARY_REFERENCE, createLibraryFileReference, readLibraryFilePageLink, readLibraryFileReference } from '../bridge/attachmentTransport.js';
import { AsyncMutex } from '../mutex.js';
import { libraryUploadItems } from './existingChatConnector.js';

const MAX_FILES = 32;
const localReference = ({ id, name, size, mime, sha256, source }) => ({ id, name, size, mime, sha256,
  ...(source?.type === CHATGPT_LIBRARY_REFERENCE ? { libraryReference: true } : {}) });

function selectionIdentity(file, threadId, cwd) {
  return createHash('sha256').update(JSON.stringify([threadId || '', cwd || '', file])).digest('hex');
}

function accountLibraryEntry(file, sourceClientId) {
  const { libraryId: id, name } = file;
  const { href } = createLibraryFileReference(id, file);
  return { id, name, href, sourceClientId: sourceClientId || '' };
}

function cachedHistoryOwner(record) {
  if (record.source?.type === 'history_attachment') return record.source;
  const owner = record.metadata?.historySource;
  if (record.kind === 'artifact' && record.metadata.id === record.id && isConcreteChatSessionId(owner?.sessionId)
    && owner.messageId && Number.isInteger(owner.attachmentIndex) && owner.attachmentIndex >= 0
    && /^[a-f0-9]{64}$/.test(owner.uploadIdentity || '')) return { artifactId: record.id, ...owner };
  return null;
}

export class LoopFiles {
  #referenceWrites = new AsyncMutex();

  constructor({ fileStore, metadataStore, turnManager, bridge, projectService, existingChats }) {
    Object.assign(this, { fileStore, metadataStore, turnManager, bridge, projectService, existingChats });
  }

  async addLibraryReference({ name, href, sourceClientId }) {
    const pageLink = readLibraryFilePageLink(href);
    let title = typeof name === 'string' ? name.trim() : '';
    let reference;
    if (pageLink) {
      if (!this.bridge?.resolveLibraryFile) throw new Error('Connect a ChatGPT tab to resolve Library links');
      const { libraryId, accountId } = pageLink;
      const resolved = await this.bridge.resolveLibraryFile(libraryId, { accountId, sourceClientId });
      reference = createLibraryFileReference(libraryId, resolved);
      title = resolved.name.trim().slice(0, 180);
    } else {
      reference = readLibraryFileReference(href);
    }
    return await this.#storeLibraryReference(reference, title);
  }

  async #storeLibraryReference(reference, title) {
    if (!title || title.length > 180 || /[\r\n]/.test(title)) throw new Error('Enter the name of the ChatGPT Library file');
    return this.#referenceWrites.runExclusive(async () => {
      const files = await this.fileStore.listFiles();
      const existing = files.find(file => file.source?.type === CHATGPT_LIBRARY_REFERENCE && file.source.href === reference.href);
      if (existing) return this.#verifyRecord(existing);
      return localReference(await this.fileStore.putUpload({ name: title, mime: reference.mimeType, content: reference.href,
        source: { type: CHATGPT_LIBRARY_REFERENCE, href: reference.href } }));
    });
  }

  async capture(input = [], { retain = true, workflow = false, signal } = {}) {
    if (!Array.isArray(input) || input.length > MAX_FILES) throw new Error(`Choose up to ${MAX_FILES} Loop attachments`);
    const files = [];
    for (const attachment of input) {
      signal?.throwIfAborted();
      const id = typeof attachment === 'string' ? attachment : attachment?.id || attachment?.fileId;
      if (typeof id !== 'string' || !id || id.length > 255) throw new Error('Invalid attachment selection');
      const record = await this.fileStore?.get(id);
      if (!record) throw new Error(`The selected attachment is unavailable: ${id}`);
      const needsCopy = workflow ? !['workflow_attachment', CHATGPT_LIBRARY_REFERENCE].includes(record.source?.type) : record.kind !== 'upload';
      if (retain && needsCopy) {
        files.push(localReference(await this.fileStore.retainVerifiedFile(id, {
          expected: record, source: workflow ? { type: 'workflow_attachment', fileId: id } : { type: 'loop_attachment', artifactId: id }, signal,
        })));
      } else {
        files.push(await this.#verifyRecord(record));
      }
    }
    return [...new Map(files.map(file => [file.id, file])).values()];
  }

  async verify(ids = [], ...groups) {
    const refs = groups.flat();
    for (const id of ids) {
      const expected = refs.find(ref => ref.id === id);
      if (!expected?.sha256) throw new Error('Loop attachment is missing its verified identity');
      await this.#verifyRecord(expected);
    }
  }

  async #verifyRecord(expected) {
    const opened = await this.fileStore.openVerifiedReadable(expected.id, expected).catch(error => {
      if (error.code === 'FILE_NOT_FOUND' || error.code === 'ENOENT') return null;
      throw error;
    });
    if (!opened) throw new Error(`The selected attachment is no longer available: ${expected.name}`);
    try {
      if (opened.name !== expected.name || (expected.mime && opened.mime !== expected.mime)) {
        throw new Error(`Attachment identity changed: ${expected.name}`);
      }
      return localReference(opened);
    } finally { await opened.close(); }
  }

  async threadHistory(threadId) {
    const thread = await this.metadataStore?.getThread(threadId);
    if (!thread || thread.archived) throw new Error('Choose an active Bridge chat');
    const turns = await this.turnManager.listTurns({ threadId, limit: 1000 });
    const items = await this.turnManager.getItems({ threadId, limit: 5000 });
    const view = await this.existingChats.historyView(thread, items, turns, { includeAttachmentIndex: true });
    return { thread, turns, items: view.items };
  }

  #connectedClient(sourceClientId) {
    return sourceClientId && this.bridge?.health().clients?.find(client => client.id === sourceClientId && client.ready
      && client.compatible !== false && client.compatibility?.compatible !== false && !client.quarantined);
  }

  async #browserUploads(thread, sourceClientId) {
    if (thread && !isConcreteChatSessionId(thread.sessionId)) return [];
    const client = this.#connectedClient(sourceClientId);
    if (!client || client.activeRequest?.requestId || client.releasePending || !this.bridge.readConversationHistory) return [];
    const sessionId = sessionIdFromClient(client);
    if (!isConcreteChatSessionId(sessionId) || (isConcreteChatSessionId(thread?.sessionId) && sessionId !== thread.sessionId)) return [];
    try {
      const history = await this.bridge.readConversationHistory(sessionId, { sourceClientId, background: true });
      const latest = this.#connectedClient(sourceClientId);
      if (history.status === 'available' && latest && clientMatchesSession(latest, sessionId)) {
        return libraryUploadItems(sessionId, history.messages, this.bridge).map(item => ({ ...item, sessionId }));
      }
    } catch {
      // Local and saved history files remain selectable when ChatGPT history is temporarily unavailable.
    }
    return [];
  }

  async library(threadId, cwd, sourceClientId) {
    const files = new Map();
    const { thread, items } = threadId ? await this.threadHistory(threadId) : { thread: null, items: [] };
    const browserUploads = await this.#browserUploads(thread, sourceClientId);
    for (const ref of await this.projectService?.listSnapshotFiles(cwd || thread?.cwd) || []) {
      const record = await this.fileStore.get(ref.id);
      if (record?.kind === 'upload' && record.sha256 === ref.sha256) files.set(ref.id, { ...localReference(record), source: 'project' });
    }
    const historical = new Map();
    const ambiguous = new Set();
    for (const item of [...items, ...browserUploads]) {
      if (item.type !== 'user_message' || item.status !== 'completed') continue;
      for (const id of item.content?.attachments || []) {
        if (files.has(id)) continue;
        const record = await this.fileStore.get(id);
        if (record?.kind === 'upload') files.set(id, { ...localReference(record), source: 'bridge' });
      }
      const sessionId = item.sessionId || thread?.sessionId;
      if (!isConcreteChatSessionId(sessionId) || !item.content?.sourceMessageId
        || (!item.content.imported && !item.content.historyCanonical)) continue;
      for (const file of item.content?.historyAttachments || []) {
        if (!file.artifactId || !/^[a-f0-9]{64}$/.test(file.uploadIdentity || '')
          || !Number.isInteger(file.attachmentIndex) || file.attachmentIndex < 0 || ambiguous.has(file.artifactId)) continue;
        const entry = { id: file.artifactId, name: file.name, size: file.size, source: 'history',
          owner: { sessionId, messageId: item.content.sourceMessageId, attachmentIndex: file.attachmentIndex,
            uploadIdentity: file.uploadIdentity } };
        const previous = historical.get(entry.id);
        if (previous && (previous.owner.messageId !== entry.owner.messageId
          || previous.owner.attachmentIndex !== entry.owner.attachmentIndex
          || previous.owner.uploadIdentity !== entry.owner.uploadIdentity || previous.name !== entry.name || previous.size !== entry.size)) {
          historical.delete(entry.id);
          ambiguous.add(entry.id);
        } else {
          historical.set(entry.id, entry);
        }
      }
    }
    for (const [id, file] of historical) if (!files.has(id)) files.set(id, file);
    for (const file of (await this.fileStore.listFiles()).reverse()) {
      if (!files.has(file.id) && (file.source === 'api' || file.source === 'webui-library')) {
        files.set(file.id, { ...localReference(file), source: 'bridge' });
      }
    }
    return [...files.values()];
  }

  async #findCachedHistory(selected) {
    const owner = selected?.owner;
    if (!owner) return null;
    const records = await this.fileStore.listFiles();
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index];
      const src = record?.source;
      if (!src || typeof src !== 'object' || src.type !== 'history_attachment') continue;
      if (src.artifactId !== selected.id || src.sessionId !== owner.sessionId || src.messageId !== owner.messageId
        || src.attachmentIndex !== owner.attachmentIndex || src.uploadIdentity !== owner.uploadIdentity) continue;
      if (record.name !== selected.name) continue;
      if (Number.isSafeInteger(selected.size) && record.size !== selected.size) continue;
      try { return await this.#verifyRecord(record); } catch {}
    }
    return null;
  }

  async #cachedEntries(cwd, threadId, selectedId) {
    const thread = threadId && await this.metadataStore?.getThread(threadId);
    if (threadId && (!thread || thread.archived)) throw new Error('Choose an active Bridge chat');
    const [records, artifacts, snapshots, knownChats] = await Promise.all([
      this.fileStore.listFiles(), this.fileStore.listArtifacts(), this.projectService?.listSnapshotFiles(cwd || thread?.cwd) || [],
      !selectedId && this.metadataStore?.listThreads?.({ limit: 250, includeArchived: true }) || [],
    ]);
    const projectIds = new Map(snapshots.map(ref => [ref.id, ref.sha256]));
    const titles = new Map(knownChats.filter(chat => chat.sessionId).map(chat => [chat.sessionId, chat.title]));
    const cached = new Map();
    for (const record of [...records.reverse(), ...artifacts.reverse()]) {
      const owner = cachedHistoryOwner(record);
      const project = projectIds.has(record.id) && projectIds.get(record.id) === record.sha256;
      const workflow = record.source?.type === 'workflow_attachment';
      const reference = record.source?.type === CHATGPT_LIBRARY_REFERENCE;
      if (!owner && (record.kind !== 'upload' || (!project && !workflow && !reference && !['api', 'webui-library'].includes(record.source)))) continue;
      const key = owner?.artifactId || (reference && record.source.href) || (workflow && record.source.fileId) || record.id;
      const entry = { ...localReference(record), source: project ? 'project' : owner ? 'cached_chat' : workflow ? 'workflow' : reference ? 'reference' : 'bridge' };
      if (!cached.has(key) || record.id === selectedId) cached.set(key, { entry, owner, chatTitle: owner && titles.get(owner.sessionId) });
    }
    return [...cached.values()];
  }

  async list(threadId, cwd, sourceClientId, { view, query, cursor } = {}) {
    if (view === 'account') {
      if (!this.bridge?.listLibraryFiles) throw new Error('Connect a ChatGPT tab to browse its Library');
      const page = await this.bridge.listLibraryFiles({ sourceClientId, query: String(query || '').trim().slice(0, 256),
        cursor: typeof cursor === 'string' ? cursor : '' });
      const files = page.items.map(file => {
        const entry = accountLibraryEntry(file, sourceClientId);
        return { id: entry.id, name: entry.name, source: 'reference', libraryReference: true,
          selectionIdentity: selectionIdentity(entry, threadId, cwd) };
      });
      return { files, cursor: page.cursor || '' };
    }
    if (view === 'cached') {
      const search = String(query || '').trim().toLowerCase().slice(0, 256);
      const entries = await this.#cachedEntries(cwd, threadId);
      const matches = entries.filter(({ entry, chatTitle }) => `${entry.name} ${chatTitle || ''}`.toLowerCase().includes(search));
      return { files: matches.slice(0, 250).map(({ entry, chatTitle }) => ({ ...entry, ...(chatTitle ? { chatTitle } : {}),
        cached: true, selectionIdentity: selectionIdentity(entry, threadId, cwd) })), total: matches.length };
    }
    const raw = await this.library(threadId, cwd, sourceClientId);
    const cachedRecords = await this.fileStore.listFiles();
    const cachedKeys = new Set();
    for (const record of cachedRecords) {
      const src = record?.source;
      if (src?.type === 'history_attachment') {
        cachedKeys.add(`${src.artifactId}|${src.sessionId}|${src.messageId}|${src.attachmentIndex}|${src.uploadIdentity}`);
      }
    }
    const files = (view === 'chat' ? raw.filter(file => file.source === 'history') : raw).slice(0, 250).map(entry => {
      const { owner, ...file } = entry;
      const cached = owner ? cachedKeys.has(`${entry.id}|${owner.sessionId}|${owner.messageId}|${owner.attachmentIndex}|${owner.uploadIdentity}`) : true;
      return { ...file, cached, selectionIdentity: selectionIdentity(entry, threadId, cwd) };
    });
    return { files, remoteAvailable: false };
  }

  async select({ threadId, cwd, id, sourceClientId, view, selectionIdentity: identity }) {
    if (view === 'account') {
      if (!this.bridge?.resolveLibraryFile || !/^libfile[_-][a-z0-9_-]{8,128}$/i.test(id)) throw new Error('Choose a file from the connected ChatGPT Library');
      const resolved = await this.bridge.resolveLibraryFile(id, { sourceClientId });
      const entry = accountLibraryEntry(resolved, sourceClientId);
      if (identity !== selectionIdentity(entry, threadId, cwd)) throw new Error('The Library file changed. Choose it again');
      return await this.#storeLibraryReference(readLibraryFileReference(entry.href), entry.name.trim().slice(0, 180));
    }
    if (view === 'cached') {
      const selected = (await this.#cachedEntries(cwd, threadId, id)).find(({ entry }) => entry.id === id);
      if (!selected) throw new Error('Choose a file available in the cache');
      const { entry: file, owner } = selected;
      if (identity !== selectionIdentity(file, threadId, cwd)) throw new Error('The cached file changed. Choose it again');
      if (owner?.artifactId === file.id) {
        return localReference(await this.fileStore.retainVerifiedFile(file.id, { expected: file,
          source: { type: 'history_attachment', ...owner } }));
      }
      return this.#verifyRecord(file);
    }
    const files = await this.library(threadId, cwd);
    const selected = files.find(file => file.id === id)
      || (sourceClientId && (await this.library(threadId, cwd, sourceClientId)).find(file => file.id === id));
    if (!selected) throw new Error('Choose a file available in this Library view');
    if (identity !== selectionIdentity(selected, threadId, cwd)) throw new Error('The Library selection changed. Reopen the Library and choose the file again');
    if (selected.source !== 'history') return this.#verifyRecord(selected);
    const cached = await this.#findCachedHistory(selected);
    if (cached) return cached;
    const validateDispatch = clientId => {
      const source = clientId === sourceClientId && this.#connectedClient(clientId);
      if (!source || !clientMatchesSession(source, selected.owner.sessionId)) throw Object.assign(new Error('Connect this chat in the selected tab to reuse the historical attachment'),
        { code: 'LIBRARY_SOURCE_CHANGED' });
    };
    validateDispatch(sourceClientId);
    const expectedArtifact = { historySource: selected.owner, name: selected.name };
    if (Number.isSafeInteger(selected.size)) expectedArtifact.size = selected.size;
    const file = await this.bridge.fetchArtifact(id, { historySourceClientId: sourceClientId, expectedArtifact, validateDispatch });
    return localReference(await this.fileStore.retainVerifiedFile(file.id, { expected: { ...selected, name: file.name, sha256: file.sha256 },
      source: { type: 'history_attachment', artifactId: id, ...selected.owner } }));
  }
}
