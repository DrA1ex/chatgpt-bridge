import { clientMatchesSession } from '../bridge/clientSelection.js';

const MAX_FILES = 32;
const localReference = ({ id, name, size, mime, sha256 }) => ({ id, name, size, mime, sha256 });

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

  async library(threadId) {
    const files = new Map();
    if (threadId) {
      const { thread, items } = await this.threadHistory(threadId);
      for (const ref of await this.projectService?.listSnapshotFiles(thread.cwd) || []) {
        const record = await this.fileStore.get(ref.id);
        if (record?.kind === 'upload' && record.sha256 === ref.sha256) files.set(ref.id, { ...localReference(record), source: 'project' });
      }
      for (const item of items) {
        if (item.type !== 'user_message' || item.status !== 'completed') continue;
        for (const id of item.content?.attachments || []) {
          if (files.has(id)) continue;
          const record = await this.fileStore.get(id);
          if (record?.kind === 'upload') files.set(id, { ...localReference(record), source: 'bridge' });
        }
        if (item.content?.sourceMessageId && (item.content.imported || item.content.historyCanonical)) {
          for (const file of item.content?.historyAttachments || []) {
            if (file.artifactId && Number.isInteger(file.attachmentIndex) && !files.has(file.artifactId)) {
              files.set(file.artifactId, { id: file.artifactId, name: file.name, size: file.size, source: 'history',
                owner: { sessionId: thread.sessionId, messageId: item.content.sourceMessageId, attachmentIndex: file.attachmentIndex } });
            }
          }
        }
      }
    }
    for (const file of (await this.fileStore.listFiles()).reverse()) {
      if (!files.has(file.id) && (file.source === 'api' || file.source === 'webui-library')) {
        files.set(file.id, { ...localReference(file), source: 'bridge' });
      }
    }
    return [...files.values()].slice(0, 250);
  }

  async list(threadId) {
    const files = (await this.library(threadId)).map(({ owner, ...file }) => file);
    return { files, remoteAvailable: false };
  }

  async select({ threadId, id, sourceClientId }) {
    const files = await this.library(threadId);
    const selected = files.find(file => file.id === id);
    if (!selected) throw new Error('Choose a file available in this Library view');
    if (selected.source !== 'history') return this.#verifyRecord(selected);
    const source = this.bridge.health().clients?.find(client => client.id === sourceClientId && client.ready
      && client.compatible !== false && !client.quarantined && clientMatchesSession(client, selected.owner.sessionId));
    if (!source) throw new Error('Connect this chat in the selected tab to reuse the historical attachment');
    const file = await this.bridge.fetchArtifact(id, { historySourceClientId: source.id,
      expectedArtifact: { historySource: selected.owner, name: selected.name } });
    return localReference(await this.fileStore.retainVerifiedFile(file.id, { expected: { ...selected, name: file.name, sha256: file.sha256 },
      source: { type: 'history_attachment', artifactId: id, ...selected.owner } }));
  }
}
