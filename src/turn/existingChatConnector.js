import { createHash } from 'node:crypto';
import { safeChatGptUrl } from '../browserLaunch.js';
import { AsyncMutex } from '../mutex.js';
import { publicThread } from './turnManagerSupport.js';
import { annotateLocalDelivery, mergeConversationItems } from './conversationHistoryView.js';

const concreteSession = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && id !== 'new';
const nativeId = value => {
  const id = String(value || '').replace(/^(user|assistant):/, '');
  return /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? id : '';
};
const normalizePrompt = value => String(value || '').replace(/\s+/g, ' ').trim();
const rateLimitError = (limit, sourceClientId) => Object.assign(new Error('ChatGPT is temporarily limiting history requests. Try again after the pause.'), {
  code: 'CHATGPT_RATE_LIMIT', extra: { rateLimit: { ...limit, sourceClientId } },
});

function observedSavedHistory(thread, observation) {
  const { importedHistory, importedMessages } = thread.metadata;
  const last = importedMessages?.at(-1);
  const messageId = nativeId(observation?.turn?.messageId);
  return importedHistory?.source === 'conversation-record' && !importedHistory.partial
    && observation?.conversationId === thread.sessionId && observation.document?.state === 'ready'
    && observation.generation?.state === 'stopped' && observation.output?.state === 'final'
    && observation.blocker?.state === 'none' && observation.turn.index >= 0
    && observation.turn.index === observation.turn.count - 1
    && last?.role === 'assistant' && messageId !== '' && messageId === last.id;
}

export function importedHistoryItems(thread) {
  if (!thread?.metadata?.importedChat || !Array.isArray(thread.metadata.importedMessages)) return [];
  // Imported messages have no local execution time. Preserve source order
  // and do not manufacture completed local turns.
  return thread.metadata.importedMessages.map((message) => ({
    id: `${thread.id}:import:${message.id}`,
    threadId: thread.id,
    turnId: `${thread.id}:import:${message.id}`,
    type: message.role === 'user' ? 'user_message' : 'agent_message',
    status: message.status === 'in_progress' ? 'in_progress' : 'completed',
    content: { text: message.text, imported: true, sourceMessageId: message.id,
      ...(message.sources?.length ? { sources: message.sources } : {}),
      ...(message.historyFiles?.length ? { historyFiles: message.historyFiles } : {}),
      ...(message.historyAttachments?.length ? { historyAttachments: message.historyAttachments } : {}),
    },
  }));
}

function addHistoryFiles(thread, items, bridge, includeAttachmentIndex) {
  if (!concreteSession(thread?.sessionId)
    || !items.some(item => item.content?.historyFiles?.length || item.content?.historyAttachments?.length)) return items;
  const artifactsByTurn = new Map();
  for (const item of items) {
    if (item.type !== 'artifact' || !item.content?.artifact?.name) continue;
    if (!artifactsByTurn.has(item.turnId)) artifactsByTurn.set(item.turnId, []);
    artifactsByTurn.get(item.turnId).push(item.content.artifact);
  }
  const registered = [];
  const links = new Map();
  const result = items.flatMap(item => {
    const messageId = nativeId(item.content?.sourceMessageId) || item.content?.sourceMessageId;
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(messageId || '')) return [item];
    const uploads = item.content?.historyAttachments;
    if (item.type === 'user_message' && Array.isArray(uploads)) {
      const historyAttachments = uploads.map(file => {
        const { attachmentIndex, uploadIdentity, ...attachment } = file;
        if (!Number.isInteger(attachmentIndex) || attachmentIndex < 0 || attachmentIndex >= 100
          || typeof file.name !== 'string' || !file.name || file.name.length > 255) return attachment;
        const provedUpload = typeof uploadIdentity === 'string' && /^[a-f0-9]{64}$/.test(uploadIdentity) ? { uploadIdentity } : {};
        const locator = [thread.sessionId, messageId, attachmentIndex, file.name, file.size];
        if (provedUpload.uploadIdentity) locator.push(uploadIdentity);
        const hash = createHash('sha256').update(JSON.stringify(locator)).digest('hex');
        const artifactId = `history_upload_${hash}`;
        registered.push({ id: artifactId, kind: 'file', name: file.name, size: file.size,
          fromHistory: true, historySource: { sessionId: thread.sessionId, messageId, attachmentIndex, ...provedUpload },
        });
        return { ...attachment, ...(includeAttachmentIndex ? { attachmentIndex, ...provedUpload } : {}), artifactId };
      });
      return [{ ...item, content: { ...item.content, historyAttachments } }];
    }
    const files = item.content?.historyFiles;
    if (item.type !== 'agent_message' || !Array.isArray(files)) return [item];
    const seen = new Set();
    const related = artifactsByTurn.get(item.turnId) || [];
    const cards = [];
    for (const file of files) {
      if (typeof file?.name !== 'string' || typeof file.url !== 'string' || !file.url.startsWith('sandbox:/mnt/data/')
        || !file.name || file.name.length > 255 || seen.has(file.url)) continue;
      seen.add(file.url);
      const managed = related.filter(artifact => artifact.name === file.name);
      if (files.filter(candidate => candidate.name === file.name).length === 1
        && managed.length === 1 && managed[0].phase === 'READY' && managed[0].downloadable !== false) {
        links.set(managed[0], { url: file.url, messageId });
        continue;
      }
      const artifact = historyFileArtifact(thread.sessionId, messageId, file);
      registered.push({ ...artifact, historySource: { sessionId: thread.sessionId, messageId } });
      cards.push({ id: `${thread.id}:${artifact.id}`, threadId: thread.id, turnId: item.turnId,
        type: 'artifact', status: 'completed', artifactId: artifact.id,
        content: { artifact, sourceMessageId: messageId, imported: true },
      });
    }
    return [item, ...cards];
  });
  if (registered.length) bridge.registerObservedArtifacts(registered, { sessionId: thread.sessionId });
  return result.map((item, historyOrder) => {
    const artifact = item.content?.artifact;
    const link = links.get(artifact);
    return link
      ? { ...item, historyOrder, content: { ...item.content, sourceMessageId: link.messageId,
        artifact: { ...artifact, historyUrl: link.url },
      } }
      : { ...item, historyOrder };
  });
}

export function historyFileArtifact(sessionId, messageId, file) {
  const hash = createHash('sha256').update(JSON.stringify([sessionId, messageId, file.url])).digest('hex');
  return { id: `history_${hash}`, kind: 'file', name: file.name, url: file.url,
    phase: 'READY', downloadable: true, fromHistory: true };
}

export function registerHistoryFiles(bridge, sessionId, message, { requestId, sourceClientId, turnKey }) {
  const files = historyFileReferences(message.historyFiles || []);
  return bridge.registerObservedArtifacts(files.map(file => ({
    ...historyFileArtifact(sessionId, message.id, file), requestId, sourceClientId, sourceTurnKey: turnKey,
    historySource: { sessionId, messageId: message.id },
  })), { sessionId });
}

function historyFileReferences(files) {
  return [...new Map(files.filter(file => typeof file?.name === 'string' && file.name.length > 0
    && file.name.length <= 255 && typeof file.url === 'string' && file.url.startsWith('sandbox:/mnt/data/'))
    .map(({ name, url }) => [url, { name, url }])).values()];
}

export function libraryUploadItems(sessionId, messages, bridge) {
  const thread = { id: sessionId, sessionId, metadata: { importedChat: true, importedMessages: messages } };
  const uploads = importedHistoryItems(thread).filter(item => item.type === 'user_message' && item.content.historyAttachments?.length);
  return addHistoryFiles(thread, uploads, bridge, true);
}

// After local turns exist, prepend only history proven to precede the
// original prefix. Never reimport locally executed responses.
export function extendImportedPrefix(previous, next) {
  if (!previous.length) return previous;
  const normalize = text => String(text).replace(/\s+/g, ' ').trim();
  const equal = (a, b) => {
    if (a.role !== b.role) return false;
    const left = nativeId(a.id);
    const right = nativeId(b.id);
    return left && right ? left === right : normalize(a.text) === normalize(b.text);
  };
  const matches = [];
  for (let index = 0; index < next.length; index++) {
    const count = Math.min(previous.length, next.length - index);
    if (!previous.slice(0, count).every((message, offset) => equal(message, next[index + offset]))) continue;
    // A partial window is sufficient only if it includes a native identity
    // or an adjacent user/assistant pair. Never align a repeated prompt alone.
    const strong = previous.slice(0, count).some((message, offset) =>
      nativeId(message.id) && nativeId(message.id) === nativeId(next[index + offset].id));
    if (count < previous.length && !strong && !(count >= 2 && previous.slice(0, count).some(message => message.role === 'assistant'))) continue;
    matches.push(index);
  }
  if (matches.length !== 1) return null;
  const ids = new Set(previous.map(message => nativeId(message.id) || message.id));
  const prefix = next.slice(0, matches[0]);
  if (prefix.some(message => ids.has(nativeId(message.id) || message.id))) return null;
  return [...prefix, ...previous];
}

export class ExistingChatConnector {
  #mutex = new AsyncMutex();
  #live = new Map();
  #branchChanges = new Map();

  constructor({ bridge, turnManager, metadataStore }) {
    this.bridge = bridge;
    this.turnManager = turnManager;
    this.metadataStore = metadataStore;
  }

  #source(sourceClientId, sessionId = '', { currentSessionOnly = false } = {}) {
    const clients = (this.bridge.health()?.clients || []).filter((client) =>
      client.compatible !== false && client.compatibility?.compatible !== false
      && !client.quarantined && (!currentSessionOnly || (client.ready !== false && client.session?.id === sessionId)));
    const matching = clients.filter(client => client.session?.id === sessionId);
    const client = sourceClientId ? clients.find((candidate) => candidate.id === sourceClientId)
      : matching.length === 1 ? matching[0] : clients.length === 1 ? clients[0] : null;
    if (!client && !currentSessionOnly) throw new Error('Choose a compatible ChatGPT browser tab first');
    return client;
  }

  async list({ sourceClientId } = {}) {
    const client = this.#source(sourceClientId);
    const sessions = await this.bridge.listSessions({ sourceClientId: client.id });
    const chats = [...new Map(sessions.filter((session) => concreteSession(session.id))
      .map((session) => [session.id, { id: session.id, title: String(session.title || session.id) }])).values()];
    return { sourceClientId: client.id, chats };
  }

  async refresh({ threadId, sourceClientId, background = false, checkFiles = false } = {}) {
    const thread = await this.metadataStore.getThread(threadId);
    if (!concreteSession(thread?.sessionId) || thread.archived) throw new Error('Choose a chat linked to ChatGPT');
    const previousLive = this.#live.get(threadId);
    const wasChanging = this.#branchChanges.has(threadId);
    const pending = this.isBranchChanging(threadId) ? this.#branchChanges.get(threadId) : null;
    // The existing tab observer supplies the streaming reply. Read the
    // conversation record only after ChatGPT has stopped generating.
    const observed = pending && this.#branchObservation(pending);
    const manualEditCheck = pending?.kind === 'edit' && !pending.replacementUserMessageId && !background;
    if (pending && !manualEditCheck && (!observed || observed.generation?.state === 'active'
      || !observed.turn?.messageId || observed.turn.messageId === pending.assistantMessageId)) {
      return { thread: publicThread(thread), reused: true, refreshed: false, liveChanged: true };
    }
    const source = pending?.sourceClientId || sourceClientId;
    const result = await this.attach({ sourceClientId: source, sessionId: thread.sessionId, refreshHistory: true, threadId, background, checkFiles });
    if (wasChanging || previousLive !== this.#live.get(threadId)) return { ...result, liveChanged: true };
    return result;
  }

  isBranchChanging(threadId) {
    const pending = this.#branchChanges.get(threadId);
    if (!pending) return false;
    const observed = this.#branchObservation(pending);
    if (observed?.generation?.state === 'active') {
      pending.lastObservedAt = Math.max(pending.lastObservedAt, observed.observedAt);
    }
    // Keep the branch eligible across the UI's one-minute history refresh interval.
    if (Date.now() - pending.lastObservedAt <= 120_000) return true;
    this.#branchChanges.delete(threadId);
    return false;
  }

  #branchObservation(pending) {
    const source = this.bridge.health()?.clients?.find(client => client.id === pending.sourceClientId);
    const observed = source?.tabObservation;
    const expectedUser = pending.kind === 'edit' ? pending.replacementUserMessageId : pending.userMessageId;
    return expectedUser && source?.session?.id === pending.sessionId && observed?.conversationId === pending.sessionId
      && observed.turn?.userKey === expectedUser && observed.observedAt >= pending.startedAt ? observed : null;
  }

  async #idleBranchSource(threadId, sourceClientId) {
    const thread = await this.metadataStore.getThread(threadId);
    if (!thread || thread.archived || !concreteSession(thread.sessionId)) throw new Error('Choose a connected ChatGPT conversation');
    if (this.isBranchChanging(threadId)) throw new Error('Wait for ChatGPT to finish changing the conversation');
    const [latest] = await this.metadataStore.listTurns({ threadId, limit: 1 });
    if (['queued', 'running'].includes(latest?.status) && this.turnManager?.isTurnActive?.(latest.id) !== false) {
      throw new Error('Wait for the current turn to finish');
    }
    const client = this.#source(sourceClientId, thread.sessionId);
    if (client.session?.id !== thread.sessionId) throw new Error('Open this conversation in the selected ChatGPT tab');
    if (client.activeRequest?.requestId || client.releasePending) throw new Error('Wait for the selected tab to finish');
    return { thread, client };
  }

  async #branchTarget(threadId, sourceClientId) {
    const { thread, client } = await this.#idleBranchSource(threadId, sourceClientId);
    const history = await this.bridge.readConversationHistory(thread.sessionId, { sourceClientId: client.id, background: true });
    if (history.status !== 'available' && history.rateLimit) throw rateLimitError(history.rateLimit, client.id);
    return { thread, client, history };
  }

  async readVersion({ threadId, sourceClientId, userMessageId, index = 1 }) {
    if (!nativeId(userMessageId) || !Number.isSafeInteger(index) || index < 1) throw new Error('Choose a message and a valid version');
    return await this.#mutex.runExclusive(async () => {
      const { thread, client } = await this.#idleBranchSource(threadId, sourceClientId);
      return await this.bridge.readConversationVersion({ sessionId: thread.sessionId, userMessageId, index }, { sourceClientId: client.id });
    });
  }

  async #stageBranchChange(thread, client, history, target) {
    const metadata = { ...thread.metadata, importedChat: true, importedMessages: history.messages,
      importedHistory: { source: history.source, partial: Boolean(history.partial), reason: history.reason || '',
        ...(history.branchPrefixVerified ? { branchPrefixVerified: true } : {}),
      },
    };
    const updated = await this.metadataStore.updateThread(thread.id, { metadata });
    const startedAt = Date.now();
    const pending = { ...target, sessionId: thread.sessionId, sourceClientId: client.id, startedAt, lastObservedAt: startedAt };
    this.#branchChanges.set(thread.id, pending);
    this.#live.delete(thread.id);
    return { updated, pending };
  }

  async regenerate({ threadId, sourceClientId, assistantMessageId }) {
    return await this.#mutex.runExclusive(async () => {
      const { thread, client, history } = await this.#branchTarget(threadId, sourceClientId);
      const messages = history.messages || [];
      const answer = messages.at(-1);
      const user = messages.findLast(message => message.role === 'user');
      if (history.source !== 'conversation-record' || history.status !== 'available' || history.partial || history.sourceGenerating || !user
        || answer?.role !== 'assistant' || answer.id !== assistantMessageId || !history.completedAssistantIds?.includes(answer.id)) {
        if (history.rateLimit) throw rateLimitError(history.rateLimit, client.id);
        throw new Error('Refresh history and choose the latest completed ChatGPT answer');
      }

      const { updated } = await this.#stageBranchChange(thread, client, history, {
        kind: 'regenerate', userMessageId: user.id, assistantMessageId,
      });
      try {
        await this.bridge.regenerateResponse({ sessionId: thread.sessionId, userMessageId: user.id, assistantMessageId }, { sourceClientId: client.id });
      } catch (error) {
        if (error.code === 'CHATGPT_REGENERATE_UNAVAILABLE') this.#branchChanges.delete(threadId);
        throw error;
      }
      return { thread: publicThread(updated) };
    });
  }

  async editUserMessage({ threadId, sourceClientId, userMessageId, message }) {
    if (!nativeId(userMessageId) || typeof message !== 'string' || !message.trim()) throw new Error('Choose a sent ChatGPT message and enter the edited text');
    return await this.#mutex.runExclusive(async () => {
      const { thread, client, history: read } = await this.#branchTarget(threadId, sourceClientId);
      let history = read;
      if (read.source === 'visible-dom' && read.status === 'available') {
        // The native editor still requires the exact visible user identity.
        // Preserve any earlier canonical prefix that shares the observed IDs.
        const visible = read.messages.flatMap((item, index) => {
          const id = nativeId(item.id);
          const next = read.messages[index + 1];
          if (!id && next && nativeId(next.id) && next.role === item.role && next.text === item.text) return [];
          return [{ ...item, id }];
        });
        const saved = thread.metadata?.importedMessages || [];
        const start = saved.findIndex(item => item.id === visible[0]?.id);
        const overlap = start < 0 ? [] : saved.slice(start, start + visible.length);
        const aligned = overlap.length && overlap.every((item, index) => item.id === visible[index].id);
        if (visible.every(item => item.id) && new Set(visible.map(item => item.id)).size === visible.length
          && (!saved.length || aligned)) {
          const messages = aligned ? [...saved.slice(0, start), ...overlap,
            ...visible.slice(overlap.length), ...saved.slice(start + visible.length),
          ] : visible;
          history = { ...read, messages, branchPrefixVerified: true };
        }
      }
      const messages = history.messages || [];
      const userIndex = messages.findIndex(item => item.role === 'user' && item.id === userMessageId);
      const verified = history.source === 'conversation-record' && !history.partial || history.branchPrefixVerified;
      if (!verified || history.status !== 'available' || history.sourceGenerating || history.sourceRequestActive || userIndex < 0) {
        if (history.rateLimit) throw rateLimitError(history.rateLimit, client.id);
        throw new Error('Refresh ChatGPT history and choose a message on the current branch');
      }
      if (messages[userIndex].text.trim() === message.trim()) throw new Error('Change the message before submitting the edit');
      const { updated, pending } = await this.#stageBranchChange(thread, client, history, {
        kind: 'edit', userMessageId, message, userIndex, assistantMessageId: messages.findLast(item => item.role === 'assistant')?.id,
      });
      try {
        const receipt = await this.bridge.editUserMessage({ sessionId: thread.sessionId, userMessageId, message }, { sourceClientId: client.id });
        pending.replacementUserMessageId = receipt.replacementUserMessageId;
      } catch (error) {
        if (error.code === 'CHATGPT_EDIT_UNAVAILABLE') this.#branchChanges.delete(threadId);
        throw error;
      }
      return { thread: publicThread(updated) };
    });
  }

  async historyView(thread, localItems, turns = [], { includeAttachmentIndex = false } = {}) {
    localItems = await annotateLocalDelivery(localItems, turns,
      turnId => this.metadataStore.listTurnEvents(turnId, { limit: 1000 }));
    if (!thread?.metadata?.importedChat) return {
      items: addHistoryFiles(thread, mergeConversationItems([], localItems, [], false), this.bridge, includeAttachmentIndex),
    };
    const pending = this.isBranchChanging(thread.id) ? this.#branchChanges.get(thread.id) : null;
    const regenerating = pending?.kind === 'regenerate' ? pending : null;
    const editing = pending?.kind === 'edit' ? pending : null;
    const observed = pending && this.#branchObservation(pending);
    let live = this.#live.get(thread.id) || null;
    const replacementId = observed?.turn?.messageId;
    if (regenerating && observed?.generation?.state === 'active' && concreteSession(replacementId)
      && replacementId !== regenerating.assistantMessageId && observed.output?.state === 'streaming' && observed.output.answer?.trim()) {
      const user = thread.metadata.importedMessages?.findLast(message => message.role === 'user' && message.id === regenerating.userMessageId);
      if (user) live = { generating: true, observedAt: observed.observedAt, messages: [user,
        { id: replacementId, role: 'assistant', text: observed.output.answer },
      ] };
    }
    const canonical = thread.metadata.importedHistory?.source === 'conversation-record' || thread.metadata.importedHistory?.branchPrefixVerified;
    const superseded = new Set(thread.metadata.supersededMessageIds);
    let imported = importedHistoryItems(thread);
    if (editing?.replacementUserMessageId) {
      for (const item of imported.slice(editing.userIndex)) superseded.add(nativeId(item.content.sourceMessageId));
      superseded.delete('');
      const messages = [...thread.metadata.importedMessages.slice(0, editing.userIndex),
        { id: editing.replacementUserMessageId, role: 'user', text: editing.message },
      ];
      if (nativeId(replacementId) && !superseded.has(replacementId) && observed.output?.answer?.trim()) {
        messages.push({ id: replacementId, role: 'assistant', text: observed.output.answer,
          status: observed.output.state === 'final' ? 'completed' : 'in_progress' });
      }
      imported = importedHistoryItems({ ...thread, metadata: { ...thread.metadata, importedMessages: messages } });
    }
    return {
      items: addHistoryFiles(thread, mergeConversationItems(imported, localItems, live?.messages || [], canonical, regenerating, superseded),
        this.bridge, includeAttachmentIndex),
      historyLive: live || pending ? { generating: Boolean(live?.generating || pending),
        ...(regenerating ? { regenerating: true } : {}), ...(editing ? { editing: true } : {}), observedAt: live?.observedAt || observed?.observedAt || pending?.lastObservedAt,
      } : null,
    };
  }

  async recoverHistoryFileCandidates(thread, sourceClientId) {
    const localItems = await this.turnManager.getItems({ threadId: thread.id, limit: 5000 });
    const answers = localItems.filter(item => item.type === 'agent_message' && item.status === 'completed'
      && nativeId(item.content?.sourceMessageId) && !item.content.historyFiles?.length);
    if (!answers.length) return [];
    const history = await this.bridge.readConversationHistory(thread.sessionId, {
      sourceClientId, filesOnly: true, background: true, requireCurrentSession: true,
    });
    if (history.status !== 'available' || history.source !== 'conversation-record' || history.conversationId !== thread.sessionId) return [];
    if ((await this.metadataStore.getThread(thread.id))?.sessionId !== thread.sessionId) return [];
    const filesByMessage = new Map(history.messages.filter(message => message.role === 'assistant' && Array.isArray(message.historyFiles))
      .map(message => [message.id, message.historyFiles]));
    const readyByTurn = new Map();
    for (const item of localItems) {
      const artifact = item.type === 'artifact' && item.content?.artifact;
      if (artifact?.phase !== 'READY' || artifact.downloadable === false) continue;
      if (!readyByTurn.has(item.turnId)) readyByTurn.set(item.turnId, new Set());
      readyByTurn.get(item.turnId).add(artifact.name);
    }
    const candidates = [];
    for (const item of answers) {
      const messageId = nativeId(item.content.sourceMessageId);
      const files = historyFileReferences(filesByMessage.get(messageId) || []);
      if (!files.length) continue;
      const updated = await this.metadataStore.updateItem(item.id, current => current.threadId === thread.id
        && current.status === 'completed' && nativeId(current.content?.sourceMessageId) === messageId
        && !current.content.historyFiles?.length && { content: { ...current.content, historyFiles: files } });
      if (!updated) continue;
      const names = readyByTurn.get(item.turnId);
      const artifacts = registerHistoryFiles(this.bridge, thread.sessionId, {
        id: messageId, historyFiles: files.filter(file => !names?.has(file.name)),
      }, { turnKey: messageId });
      if (artifacts.length) candidates.push({ turnId: item.turnId, messageId, artifacts });
    }
    return candidates.reverse();
  }

  #completedEditHistory(thread, history, pending) {
    const prefix = thread.metadata.importedMessages.slice(0, pending.userIndex);
    const messages = history.messages || [];
    if (history.source === 'conversation-record' && history.status === 'available' && !history.partial) {
      const index = pending.replacementUserMessageId
        ? messages.findIndex(item => item.id === pending.replacementUserMessageId) : pending.userIndex;
      const user = messages[index];
      const answer = messages.at(-1);
      const replaced = nativeId(user?.id) && user.id !== pending.userMessageId
        && (!pending.replacementUserMessageId || user.id === pending.replacementUserMessageId);
      const unchanged = index >= prefix.length && prefix.every((item, offset) => messages[index - prefix.length + offset]?.id === item.id)
        && !messages.some(item => item.id === pending.userMessageId);
      if (unchanged && replaced && user.role === 'user' && normalizePrompt(user.text) === normalizePrompt(pending.message)
        && messages.findLast(item => item.role === 'user') === user && answer?.role === 'assistant'
        && history.completedAssistantIds?.includes(answer.id)) return history;
      return null;
    }
    const observed = this.#branchObservation(pending);
    const replyId = nativeId(observed?.turn?.messageId);
    if (!replyId || history.sourceGenerating || observed.generation?.state === 'active' || observed.output?.state !== 'final'
      || !observed.output.answer?.trim() || thread.metadata.importedMessages.some(item => item.id === replyId)) return null;
    // The submit receipt and a final snapshot from the same source prove the
    // replacement even while the conversation record is temporarily unavailable.
    return { status: 'available', source: 'visible-dom', partial: true, reason: history.reason, branchPrefixVerified: true,
      messages: [...prefix, { id: pending.replacementUserMessageId, role: 'user', text: pending.message },
        { id: replyId, role: 'assistant', text: observed.output.answer },
      ],
    };
  }

  #rememberLive(threadId, history) {
    const regenerating = this.#branchChanges.get(threadId);
    if (regenerating?.kind === 'regenerate' && history.source === 'conversation-record') {
      const latest = history.messages?.at(-1);
      const sourceUser = history.messages?.findLast(message => message.role === 'user');
      if (!history.partial && sourceUser?.id === regenerating.userMessageId
        && latest?.role === 'assistant' && latest.id !== regenerating.assistantMessageId
        && history.completedAssistantIds?.includes(latest.id)) this.#branchChanges.delete(threadId);
      else if (history.sourceGenerating) regenerating.lastObservedAt = Date.now();
    }
    if (history.live?.generating) {
      const messages = history.live.messages || [];
      const previous = this.#live.get(threadId);
      if (previous && JSON.stringify(previous.messages) === JSON.stringify(messages)) return;
      this.#live.set(threadId, {
        generating: true, messages, observedAt: Date.now(),
      });
      while (this.#live.size > 64) this.#live.delete(this.#live.keys().next().value);
    } else {
      this.#live.delete(threadId);
    }
  }

  async attach({ sourceClientId, sessionId, conversationUrl, refreshHistory = false, threadId = '', background = false, checkFiles = false } = {}) {
    if (!concreteSession(sessionId)) throw new Error('A concrete ChatGPT sessionId is required');
    let exactUrl = '';
    if (conversationUrl) {
      const url = new URL(safeChatGptUrl(conversationUrl));
      const id = url.pathname.match(/^\/(?:g\/[^/]+\/)?c\/([a-zA-Z0-9_-]+)\/?$/)?.[1];
      if (id !== sessionId) throw new Error('ChatGPT link does not match the selected conversation');
      exactUrl = url.origin + url.pathname;
    }
    return await this.#mutex.runExclusive(async () => {
      const existing = threadId ? await this.metadataStore.getThread(threadId)
        : (await this.metadataStore.listThreads({ sessionId, limit: 1 }))[0];
      if (threadId && (!existing || existing.sessionId !== sessionId || existing.archived)) {
        throw new Error('Attached conversation changed');
      }
      const [latest] = existing && refreshHistory ? await this.metadataStore.listTurns({ threadId: existing.id, limit: 1 }) : [];
      const unfinished = ['queued', 'running'].includes(latest?.status);
      if (unfinished && this.turnManager?.isTurnActive?.(latest.id) !== false) {
        return { thread: publicThread(existing), reused: true, refreshed: false };
      }
      const client = this.#source(sourceClientId, sessionId, { currentSessionOnly: background });
      const canRefresh = Boolean(existing && refreshHistory && (threadId || existing.metadata?.importedChat));
      const firstRefresh = canRefresh && !existing.metadata?.importedChat;
      if (background && (!canRefresh || existing.archived || !client
        || client.activeRequest?.requestId || client.releasePending)) {
        return { thread: existing && publicThread(existing), reused: Boolean(existing), refreshed: false };
      }
      // Files can become available after the final message ID has already been saved.
      if (background && !checkFiles && !firstRefresh && !unfinished && !this.#live.has(existing.id) && !this.#branchChanges.has(existing.id)
        && observedSavedHistory(existing, client.tabObservation)) {
        return { thread: publicThread(existing), reused: true, refreshed: false };
      }
      const clientId = client.id;
      const chat = existing && refreshHistory ? { title: existing.title } : exactUrl ? null
        : (await this.list({ sourceClientId: clientId })).chats.find(candidate => candidate.id === sessionId);
      if (!chat && !exactUrl) throw new Error('Chat is not available in the selected browser tab');
      if (existing && !canRefresh) {
        return { thread: publicThread(existing), reused: true };
      }

      // Prefer a same-origin record read: no navigation, including during
      // generation or a Bridge-owned lease. Only fall back to an idle tab.
      let history = await this.bridge.readConversationHistory(sessionId, {
        sourceClientId: clientId, background, observeGeneration: background, requireCurrentSession: background,
        allowUnlisted: !background && Boolean(exactUrl || canRefresh),
      });
      if (history.status !== 'available' && !firstRefresh && !background && !history.rateLimit) {
        const client = this.#source(clientId);
        if (client.session?.id !== sessionId && !history.sourceGenerating && !history.sourceRequestActive
          && !client.activeRequest?.requestId && !client.releasePending) {
          await this.bridge.selectSession(exactUrl || sessionId, { sourceClientId: clientId, onlyIfIdle: true });
          history = await this.bridge.readConversationHistory(sessionId, { sourceClientId: clientId, requireCurrentSession: true });
        }
      }
      const limited = history.rateLimit ? { rateLimit: { ...history.rateLimit, sourceClientId: clientId } } : {};
      const unchanged = { thread: existing && publicThread(existing), reused: true, refreshed: false, ...limited };
      // Only a complete record for this exact session can establish a local chat's first history snapshot.
      if (firstRefresh && (history.status !== 'available' || history.source !== 'conversation-record' || history.conversationId !== sessionId
        || history.partial || history.rateLimit || !history.messages?.length)) {
        if (background || history.rateLimit) return unchanged;
        throw new Error('Could not verify the full ChatGPT history. Local messages were preserved.');
      }
      const pending = existing && this.#branchChanges.get(existing.id);
      const completingEdit = pending?.kind === 'edit';
      if (completingEdit) {
        const completed = this.#completedEditHistory(existing, history, pending);
        if (!completed) return unchanged;
        history = completed;
      }
      if (history.status !== 'available') {
        if (existing) this.#rememberLive(existing.id, history);
        if (existing && (background || history.rateLimit)) return unchanged;
        if (history.rateLimit) throw rateLimitError(history.rateLimit, clientId);
        throw new Error(`ChatGPT history unavailable: ${history.reason || 'unknown'}.`
          + ' Open this conversation in a separate ChatGPT tab and try again.');
      }
      if (existing?.metadata?.importedMessages?.length && limited.rateLimit && !completingEdit) {
        this.#rememberLive(existing.id, history);
        return unchanged;
      }
      const ids = new Set();
      for (const message of history.messages) {
        if (typeof message?.id !== 'string' || !message.id || ids.has(message.id)
          || !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string') {
          throw new Error('Invalid imported conversation history');
        }
        ids.add(message.id);
      }
      const metadata = {
        ...(existing?.metadata || {}),
        importedChat: true,
        importedMessages: history.messages,
        importedHistory: { source: history.source, partial: Boolean(history.partial), reason: history.reason || '',
          ...(history.branchPrefixVerified ? { branchPrefixVerified: true } : {}),
        },
      };
      if (existing) {
        if (completingEdit || (history.source === 'conversation-record' && !history.partial)) {
          const currentIds = new Set(history.messages.map(message => nativeId(message.id)));
          const superseded = new Set(existing.metadata.supersededMessageIds);
          for (const message of existing.metadata.importedMessages || []) {
            const id = nativeId(message.id);
            if (id && !currentIds.has(id)) superseded.add(id);
          }
          for (const id of currentIds) superseded.delete(id);
          if (superseded.size || existing.metadata.supersededMessageIds) metadata.supersededMessageIds = [...superseded];
        }
        this.#rememberLive(existing.id, history);
        if (history.partial && !completingEdit && this.isBranchChanging(existing.id)) {
          return unchanged;
        }
        // A validated complete branch replaces the provisional import.
        if (history.source !== 'conversation-record' && !completingEdit && (existing.metadata.importedHistory?.source === 'conversation-record'
          || existing.metadata.importedHistory?.branchPrefixVerified)) {
          return unchanged;
        }
        if (history.source !== 'conversation-record' && !completingEdit && (await this.metadataStore.listTurns({ threadId: existing.id, limit: 1 })).length) {
          const prefix = extendImportedPrefix(existing.metadata.importedMessages || [], history.messages);
          if (!prefix) {
            if (background || history.rateLimit) return unchanged;
            const previousCount = existing.metadata.importedMessages?.length || 0;
            throw new Error(`Cannot safely align older history with the imported prefix (${previousCount} saved, ${history.messages.length} fetched, source: ${history.source}). Existing history was preserved. Scroll to the older messages in ChatGPT and refresh again.`);
          }
          metadata.importedMessages = prefix;
          metadata.importedHistory.partial = Boolean(history.partial || existing.metadata.importedHistory?.partial);
        }
        if (JSON.stringify(metadata) === JSON.stringify(existing.metadata)) {
          const recovered = await this.turnManager?.recoverUntrackedTextTurns?.(existing, history, clientId);
          return { ...unchanged, refreshed: Boolean(recovered) };
        }
        const updated = await this.metadataStore.updateThread(existing.id, { metadata }, {
          when: current => !current.archived && current.sessionId === sessionId,
        });
        if (!updated || updated.archived || updated.sessionId !== sessionId) throw new Error('Attached conversation changed');
        if (completingEdit) this.#branchChanges.delete(existing.id);
        await this.turnManager?.recoverUntrackedTextTurns?.(updated, history, clientId);
        return { thread: publicThread(updated), reused: true, refreshed: true, ...limited };
      }
      const thread = await this.turnManager.createThread({ title: history.title || chat?.title || sessionId, sessionId, metadata });
      this.#rememberLive(thread.id, history);
      return { thread, reused: false, ...limited };
    });
  }

  async rebuild({ threadId = '', sourceClientId = '', keepTurnIds = [] } = {}) {
    const id = String(threadId || '').trim();
    if (!id) throw new Error('No threadId provided');
    const initial = await this.metadataStore.getThread(id);
    if (!initial) throw new Error(`Thread not found: ${id}`);
    const sessionId = String(initial.sessionId || '').trim();
    if (!concreteSession(sessionId)) {
      throw new Error('This chat is not linked to a ChatGPT session yet');
    }

    return this.#mutex.runExclusive(async () => {
      const existing = await this.metadataStore.getThread(id);
      if (!existing) throw new Error(`Thread not found: ${id}`);
      if (!concreteSession(existing.sessionId)) {
        throw new Error('This chat is not linked to a ChatGPT session yet');
      }

      const client = this.#source(sourceClientId, existing.sessionId);
      const clientId = client.id;
      let history = await this.bridge.readConversationHistory(existing.sessionId, {
        sourceClientId: clientId,
        background: false,
      });
      if (history.status !== 'available' && !history.rateLimit) {
        const latestClient = this.#source(clientId);
        if (latestClient.session?.id !== existing.sessionId && !history.sourceGenerating && !history.sourceRequestActive
          && !latestClient.activeRequest?.requestId && !latestClient.releasePending) {
          await this.bridge.selectSession(existing.sessionId, { sourceClientId: clientId, onlyIfIdle: true });
          history = await this.bridge.readConversationHistory(existing.sessionId, { sourceClientId: clientId });
        }
      }
      if (history.status !== 'available') {
        if (history.rateLimit) throw rateLimitError(history.rateLimit, clientId);
        throw new Error(`ChatGPT session is unavailable (${history.reason || 'not found'}). Open this conversation in a ChatGPT tab and try again.`);
      }
      if (!Array.isArray(history.messages)) {
        throw new Error('Invalid conversation history returned from ChatGPT');
      }
      const ids = new Set();
      for (const message of history.messages) {
        if (typeof message?.id !== 'string' || !message.id || ids.has(message.id)
          || !['user', 'assistant'].includes(message.role) || typeof message.text !== 'string') {
          throw new Error('Invalid conversation history returned from ChatGPT');
        }
        ids.add(message.id);
      }

      const existingTurns = await this.metadataStore.listTurns({ threadId: existing.id, limit: 1000 });
      for (const turn of existingTurns) {
        if (!['queued', 'running'].includes(turn.status) && !this.turnManager?.isTurnTracked?.(turn.id)) continue;
        await this.turnManager?.cancelTurn?.(turn.id, 'Thread rebuilt from ChatGPT').catch(() => {});
        this.turnManager?.controllers?.delete?.(turn.id);
      }
      const cleared = await this.metadataStore.clearThreadHistory(existing.id, keepTurnIds);
      this.#branchChanges.delete(existing.id);
      this.#live.delete(existing.id);

      const { supersededMessageIds, dismissedUnsent, ...preservedMeta } = existing.metadata || {};
      const metadata = {
        ...preservedMeta,
        importedChat: true,
        importedMessages: history.messages,
        importedHistory: {
          source: history.source || 'live',
          partial: Boolean(history.partial),
          reason: history.reason || '',
          rebuiltAt: new Date().toISOString(),
          ...(history.branchPrefixVerified ? { branchPrefixVerified: true } : {}),
        },
      };
      const updated = await this.metadataStore.updateThread(existing.id, { metadata, status: 'active' });
      this.#rememberLive(updated.id, history);
      return {
        thread: publicThread(updated),
        rebuilt: true,
        messageCount: history.messages.length,
        turnsRemoved: cleared?.turnsRemoved || 0,
        itemsRemoved: cleared?.itemsRemoved || 0,
        source: history.source || 'live',
      };
    });
  }
}
