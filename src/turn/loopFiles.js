import { createHash } from 'node:crypto';
import { isConcreteChatSessionId } from '../browserLaunch.js';
import { clientMatchesSession } from '../bridge/clientSelection.js';

const MAX_FILES = 32;
const localReference = ({ id, name, size, mime, sha256 }) => ({ id, name, size, mime, sha256 });

function selectionIdentity(file, threadId, cwd) {
  return createHash('sha256').update(JSON.stringify([threadId || '', cwd || '', file])).digest('hex');
}

export class LoopFiles {
  constructor({ fileStore, metadataStore, turnManager, bridge, projectService, existingChats }) {
    Object.assign(this, { fileStore, metadataStore, turnManager, bridge, projectService, existingChats });
  }

  async capture(input = [], { retain = true, signal } = {}) {
    if (!Array.isArray(input) || input.length > MAX_FILES) throw new Error(`Choose up to ${MAX_FILES} Loop attachments`);
    const files = [];
    for (const attachment of input) {
      signal?.throwIfAborted();
      const id = typeof attachment === 'string' ? attachment : attachment?.id || attachment?.fileId;
      if (typeof id !== 'string' || !id || id.length > 255) throw new Error('Invalid attachment selection');
      const record = await this.fileStore?.get(id);
      if (!record) throw new Error(`The selected attachment is unavailable: ${id}`);
      if (record.kind !== 'upload' && retain) {
        files.push(localReference(await this.fileStore.retainVerifiedFile(id, {
          expected: record, source: { type: 'loop_attachment', artifactId: id }, signal,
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
    const opened = await this.fileStore.openVerifiedReadable(expected.id, expected);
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

  async library(threadId, cwd) {
    const files = new Map();
    const { thread, items } = threadId ? await this.threadHistory(threadId) : { thread: null, items: [] };
    for (const ref of await this.projectService?.listSnapshotFiles(cwd || thread?.cwd) || []) {
      const record = await this.fileStore.get(ref.id);
      if (record?.kind === 'upload' && record.sha256 === ref.sha256) files.set(ref.id, { ...localReference(record), source: 'project' });
    }
    const historical = new Map();
    const ambiguous = new Set();
    for (const item of items) {
      if (item.type !== 'user_message' || item.status !== 'completed') continue;
      for (const id of item.content?.attachments || []) {
        if (files.has(id)) continue;
        const record = await this.fileStore.get(id);
        if (record?.kind === 'upload') files.set(id, { ...localReference(record), source: 'bridge' });
      }
      if (!isConcreteChatSessionId(thread?.sessionId) || !item.content?.sourceMessageId
        || (!item.content.imported && !item.content.historyCanonical)) continue;
      for (const file of item.content?.historyAttachments || []) {
        if (!file.artifactId || !/^[a-f0-9]{64}$/.test(file.uploadIdentity || '')
          || !Number.isInteger(file.attachmentIndex) || file.attachmentIndex < 0 || ambiguous.has(file.artifactId)) continue;
        const entry = { id: file.artifactId, name: file.name, size: file.size, source: 'history',
          owner: { sessionId: thread.sessionId, messageId: item.content.sourceMessageId, attachmentIndex: file.attachmentIndex,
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
    return [...files.values()].slice(0, 250);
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

  async list(threadId, cwd) {
    const raw = await this.library(threadId, cwd);
    const cachedRecords = await this.fileStore.listFiles();
    const cachedKeys = new Set();
    for (const record of cachedRecords) {
      const src = record?.source;
      if (src?.type === 'history_attachment') {
        cachedKeys.add(`${src.artifactId}|${src.sessionId}|${src.messageId}|${src.attachmentIndex}|${src.uploadIdentity}`);
      }
    }
    const files = raw.map(entry => {
      const { owner, ...file } = entry;
      const cached = owner ? cachedKeys.has(`${entry.id}|${owner.sessionId}|${owner.messageId}|${owner.attachmentIndex}|${owner.uploadIdentity}`) : true;
      return { ...file, cached, selectionIdentity: selectionIdentity(entry, threadId, cwd) };
    });
    return { files, remoteAvailable: false };
  }

  async select({ threadId, cwd, id, sourceClientId, selectionIdentity: identity }) {
    const files = await this.library(threadId, cwd);
    const selected = files.find(file => file.id === id);
    if (!selected) throw new Error('Choose a file available in this Library view');
    if (identity !== selectionIdentity(selected, threadId, cwd)) throw new Error('The Library selection changed. Reopen the Library and choose the file again');
    if (selected.source !== 'history') return this.#verifyRecord(selected);
    const cached = await this.#findCachedHistory(selected);
    if (cached) return cached;
    const validateDispatch = clientId => {
      const source = clientId && clientId === sourceClientId && this.bridge.health().clients?.find(client => client.id === clientId && client.ready
        && client.compatible !== false && client.compatibility?.compatible !== false && !client.quarantined
        && clientMatchesSession(client, selected.owner.sessionId));
      if (!source) throw Object.assign(new Error('Connect this chat in the selected tab to reuse the historical attachment'),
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
