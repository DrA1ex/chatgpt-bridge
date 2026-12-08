import { config } from '../config.js';
import { clientMatchesSession } from '../bridge/clientSelection.js';
import { validateZipFile } from '../zipUtils.js';

const safeName = name => typeof name === 'string' && name.trim() === name && name.length > 0 && name.length <= 180
  && name !== '.' && name !== '..' && !/[\\/:\x00-\x1f\x7f]/.test(name);
const MAX_BYTES = 100 * 1024 * 1024;
const globPattern = /^[^/\\:\x00-\x1f\x7f]+$/u;

function matchesName(policy) {
  if (policy.selector === 'sole') return () => true;
  if (policy.selector === 'exact') {
    if (!safeName(policy.filename)) throw new Error('Choose a single safe checkpoint filename');
    return name => name === policy.filename;
  }
  if (policy.selector !== 'glob' || typeof policy.filename !== 'string'
    || !globPattern.test(policy.filename) || policy.filename.length > 180) throw new Error('Invalid checkpoint filename glob');
  // Match a basename using only * and ?. Keep regex metacharacters literal.
  const pattern = policy.filename.replace(/\*+/g, '*');
  const tokens = [...pattern];
  return name => {
    const chars = [...name];
    let reachable = Array(chars.length + 1).fill(false);
    reachable[0] = true;
    for (const token of tokens) {
      const next = Array(chars.length + 1).fill(false);
      if (token === '*') {
        next[0] = reachable[0];
        for (let i = 1; i <= chars.length; i++) next[i] = reachable[i] || next[i - 1];
      } else {
        for (let i = 1; i <= chars.length; i++) next[i] = reachable[i - 1] && (token === '?' || token === chars[i - 1]);
      }
      reachable = next;
    }
    return reachable[chars.length];
  };
}

function eligible(artifact) {
  return artifact?.id && ['file', 'archive'].includes(artifact.kind) && artifact.phase === 'READY'
    && artifact.downloadable !== false && safeName(artifact.name);
}

function localCandidates(thread, turn) {
  if (!thread || thread.archived || !turn || turn.threadId !== thread.id || turn.status !== 'completed') return [];
  const response = turn.output?.response || turn.output;
  const sessionId = response?.session?.id || response?.sessionId || turn.input?.sessionId;
  const sourceClientId = response?.sourceClientId;
  const sourceTurnKey = response?.turnKey || response?.sourceTurnKey;
  if (!sessionId || sessionId !== thread.sessionId || !sourceClientId || !sourceTurnKey) return [];
  return (turn.output.artifacts || []).filter(artifact => eligible(artifact) && artifact.requestId === turn.id
    && artifact.sourceClientId === sourceClientId && artifact.sourceTurnKey === sourceTurnKey
    && (!artifact.sessionId || artifact.sessionId === sessionId)).map(artifact => ({ artifact,
    owner: { name: artifact.name, requestId: turn.id, sourceClientId, sourceTurnKey }, turnId: turn.id }));
}

function descriptor(candidate) {
  const { artifact, turnId } = candidate;
  return { artifactId: artifact.id, turnId, name: artifact.name,
    ...(Number.isSafeInteger(artifact.size) ? { size: artifact.size } : {}), mime: artifact.mime || '' };
}

export class LoopCheckpoints {
  constructor({ files, fileStore, metadataStore, turnManager, bridge }) {
    Object.assign(this, { files, fileStore, metadataStore, turnManager, bridge });
  }

  async select(threadId, policy, { turnId, sourceClientId = '', signal, preview = false, retain = false } = {}) {
    const match = matchesName(policy);
    const candidateGroups = turnId
      ? [localCandidates(await this.metadataStore.getThread(threadId), await this.turnManager.getTurn(turnId))]
      : await this.#chatCandidates(threadId);
    let group;
    for (const candidates of candidateGroups) {
      const matches = candidates.filter(candidate => match(candidate.artifact.name));
      if (matches.length) { group = matches; break; }
    }
    if (!group) return { state: 'none', message: 'No eligible checkpoint matched in a completed turn' };
    const candidates = [...new Map(group.map(candidate => [candidate.artifact.id, candidate])).values()];
    if (candidates.length > 1) return { state: 'ambiguous', message: 'Several files matched in the newest eligible turn', candidates: candidates.map(descriptor) };
    const target = candidates[0];
    const selected = descriptor(target);
    if (preview) return { state: 'matched', message: 'Matched a completed-turn file. Bytes are verified before it is saved or attached.', file: selected };
    try {
      signal?.throwIfAborted();
      const historySource = target.owner.historySource;
      if (historySource) {
        const tab = this.bridge.health().clients?.find(client => client.id === sourceClientId && client.ready
          && client.compatible !== false && !client.quarantined && clientMatchesSession(client, historySource.sessionId));
        if (!tab) throw new Error('The exact checkpoint conversation tab is unavailable');
      }
      const stored = await this.bridge.fetchArtifact(selected.artifactId, {
        expectedArtifact: target.owner, historySourceClientId: sourceClientId, signal,
      });
      signal?.throwIfAborted();
      const opened = await this.fileStore.openVerifiedReadable(stored.id, { size: selected.size, sha256: stored.sha256 });
      if (!opened) throw new Error('Checkpoint was not materialized in Bridge storage');
      try {
        if (opened.size <= 0 || opened.size > MAX_BYTES) throw new Error('Checkpoint must contain 1 byte to 100 MiB');
        let progressDigest = `file:${opened.sha256}`;
        if (/\.zip$/i.test(selected.name) || opened.mime === 'application/zip' || target.artifact.kind === 'archive') {
          const zip = await validateZipFile(opened.absolutePath, { maxEntries: config.zipMaxEntries,
            maxUncompressedSize: config.zipMaxUncompressedSize, fingerprintContents: true });
          if (zip.sha256 !== opened.sha256) throw new Error('ZIP bytes changed during validation');
          progressDigest = `zip:${zip.declaredContentsSha256}`;
        }
        const identity = { size: opened.size, sha256: opened.sha256, mime: opened.mime, name: opened.name };
        if (!retain) return { state: 'matched', message: 'Checkpoint verified', progressDigest, file: { ...selected, ...identity, name: selected.name } };
        const file = await this.fileStore.retainVerifiedFile(opened.id, { expected: identity, name: selected.name,
          source: { type: 'loop_checkpoint', threadId }, signal });
        return { state: 'matched', message: 'Checkpoint verified and saved', progressDigest, file: {
          ...selected, id: file.id, name: file.name, size: file.size, mime: file.mime, sha256: file.sha256,
        } };
      } finally { await opened.close(); }
    } catch (error) {
      signal?.throwIfAborted();
      return { state: 'invalid', message: `Checkpoint could not be verified: ${error.message}`, file: selected, code: error.code };
    }
  }

  async #chatCandidates(threadId) {
    const { thread, turns, items } = await this.files.threadHistory(threadId);
    if (!thread.metadata?.importedChat) return turns.map(turn => localCandidates(thread, turn));
    const sourceByTurn = new Map(turns.map(turn => [turn.id, turn]));
    const turnsInView = new Set();
    const groups = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.status !== 'completed' || turnsInView.has(item.turnId)) continue;
      const turn = sourceByTurn.get(item.turnId);
      if (turn && ['agent_message', 'artifact'].includes(item.type)) {
        turnsInView.add(item.turnId);
        const candidates = localCandidates(thread, turn);
        if (candidates.length) groups.push(candidates);
      } else if (!turn && item.type === 'agent_message' && item.content?.imported && thread.metadata?.importedHistory?.source === 'conversation-record') {
        turnsInView.add(item.turnId);
        const messageId = item.content.sourceMessageId;
        if (!thread.metadata.importedMessages?.some(message => message.id === messageId && message.role === 'assistant' && message.status !== 'in_progress')) continue;
        const candidates = items.filter(candidate => candidate.type === 'artifact' && candidate.turnId === item.turnId
          && candidate.status === 'completed' && candidate.content?.imported && candidate.content?.sourceMessageId === messageId)
          .map(candidate => candidate.content.artifact).filter(eligible);
        if (candidates.length) groups.push(candidates.map(artifact => ({ artifact, turnId: item.turnId,
          owner: { name: artifact.name, url: artifact.url, historySource: { sessionId: thread.sessionId, messageId } },
        })));
      }
    }
    return groups;
  }
}
