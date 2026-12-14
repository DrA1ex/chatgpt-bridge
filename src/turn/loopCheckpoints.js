import { config } from '../config.js';
import { isConcreteChatSessionId } from '../browserLaunch.js';
import { clientMatchesSession } from '../bridge/clientSelection.js';
import { validateZipFile } from '../zipUtils.js';
import { matchesName, safeName } from './checkpointNames.js';
import { historyFileArtifact } from '../bridge/artifacts/historyFiles.js';

const MAX_BYTES = 100 * 1024 * 1024;

function eligible(artifact) {
  if (!artifact?.id || artifact.phase !== 'READY' || artifact.downloadable === false || !safeName(artifact.name)) return false;
  return ['file', 'archive'].includes(artifact.kind)
    || (artifact.kind === 'action' && artifact.downloadActionPresent === true && /\.[a-z][a-z0-9]{0,11}$/i.test(artifact.name));
}

function completedSource(thread, turn) {
  if (!thread || thread.archived || !turn || turn.threadId !== thread.id || turn.status !== 'completed') return null;
  const response = turn.output?.response || turn.output;
  const sessionId = response?.session?.id || response?.sessionId || turn.input?.sessionId;
  const sourceClientId = response?.sourceClientId;
  const sourceTurnKey = response?.turnKey || response?.sourceTurnKey;
  if (!isConcreteChatSessionId(sessionId) || sessionId !== thread.sessionId || !sourceClientId) return null;
  return { sessionId, sourceClientId, sourceTurnKey, messageId: response.messageId };
}

function localCandidates(thread, turn, source = completedSource(thread, turn)) {
  if (!source?.sourceTurnKey) return [];
  const { sessionId, sourceClientId, sourceTurnKey } = source;
  const messageId = String(source.messageId || sourceTurnKey).replace(/^assistant:/, '');
  return (turn.output.artifacts || []).filter(artifact => eligible(artifact) && artifact.requestId === turn.id
    && artifact.sourceClientId === sourceClientId && artifact.sourceTurnKey === sourceTurnKey
    && (!artifact.sessionId || artifact.sessionId === sessionId)).map(artifact => ({ artifact,
    owner: { name: artifact.name, requestId: turn.id, sourceClientId, sourceTurnKey }, turnId: turn.id, sessionId, messageId }));
}

function descriptor(candidate) {
  const { artifact, turnId } = candidate;
  return { artifactId: artifact.id, turnId, name: artifact.name,
    ...(Number.isSafeInteger(artifact.size) ? { size: artifact.size } : {}), mime: artifact.mime || '' };
}

function matchingCandidates(group, match) {
  const ids = new Set(group.filter(({ artifact }) => match(artifact.name)).map(({ artifact }) => artifact.id));
  const candidates = group.filter(({ artifact }) => ids.has(artifact.id));
  return [...new Map(candidates.map(candidate => {
    const identity = JSON.stringify([descriptor(candidate), candidate.owner, candidate.artifact.kind]);
    return [identity, candidate];
  })).values()];
}

function noMatch(policy, candidates = []) {
  if (!candidates.length) return { state: 'none', message: 'No eligible checkpoint matched in a completed turn' };
  const names = [...new Set(candidates.map(({ artifact }) => artifact.name))].slice(0, 3);
  return { state: 'none', code: 'CHECKPOINT_NAME_MISMATCH',
    message: `No eligible checkpoint matched “${policy.filename}”. The latest reply with files includes ${names.map(name => `“${name}”`).join(', ')}.` };
}

function historyUnavailable(live) {
  return { state: 'invalid', code: 'CHECKPOINT_HISTORY_UNAVAILABLE',
    message: 'Could not refresh the source chat to verify its latest checkpoint.',
    ...(live?.rateLimit ? { rateLimit: live.rateLimit } : {}) };
}

// A manual exception can only be offered for the exact last reply that
// blocked rollover. Never infer the user's choice from the filename alone.
function latestAlternative(thread, turns, live, onBranch, choice) {
  const turn = turns.find(candidate => candidate.id === choice.turnId);
  const source = completedSource(thread, turn);
  if (!source?.messageId || source.messageId !== live.lastReplyId
    || turn.input?.metadata?.promptLoopId !== choice.loopId) return null;
  const latest = live.groups[0];
  if (latest?.length !== 1 || latest[0].messageId !== source.messageId) return null;
  const [candidate] = latest;
  if (onBranch.some(group => group[0].messageId === source.messageId
    && group.some(item => item.artifact.id !== candidate.artifact.id))) return null;
  return candidate;
}

// A later reply may repeat a sandbox link whose bytes are only served for
// the original message. Each read keeps its own verified message identity.
async function selectHistoryReference(groups, clientId, select) {
  const [latest] = groups[0];
  const missingReferences = [];
  let result = await select(groups[0], clientId);
  for (const group of groups.slice(1)) {
    if (result.code !== 'HISTORY_FILE_NOT_FOUND' || !latest.owner.historySource || !latest.owner.url) break;
    const [prior] = group;
    if (group.length !== 1 || !prior.owner.historySource || prior.sessionId !== latest.sessionId
      || prior.owner.url !== latest.owner.url || prior.artifact.name !== latest.artifact.name) break;
    missingReferences.push(result);
    result = await select(group, clientId);
  }
  return missingReferences.length ? { ...result, missingReferences } : result;
}

export class LoopCheckpoints {
  constructor({ files, fileStore, metadataStore, turnManager, bridge }) {
    Object.assign(this, { files, fileStore, metadataStore, turnManager, bridge });
  }

  async select(threadId, policy, {
    turnId, sourceClientId = '', signal, preview = false, retain = false, previousFailures = [], requireFresh = false, manualChoice,
  } = {}) {
    const match = matchesName(policy);
    const select = (candidates, clientId = sourceClientId) => this.#selectCandidate(threadId, candidates, {
      sourceClientId: clientId, signal, preview, retain, previousFailures, checkArchiveLimits: policy.checkArchiveLimits === true,
    });
    const matchingGroups = groups => groups.map(group => matchingCandidates(group, match)).filter(group => group.length);
    if (turnId) {
      const thread = await this.metadataStore?.getThread?.(threadId);
      const turn = await this.turnManager.getTurn(turnId);
      const source = completedSource(thread, turn);
      const local = localCandidates(thread, turn, source);
      const matches = matchingCandidates(local, match);
      if (matches.length) return select(matches);
      // Progress and interval snapshots share the same exact message boundary.
      // Retention only determines whether to save a copy of the verified bytes.
      if (!source?.messageId || source.sourceClientId !== sourceClientId) return noMatch(policy, local);
      const live = await this.#liveHistoryCandidates(thread, sourceClientId, { preview, signal, filesOnly: true });
      if (!live?.positions) return live ? historyUnavailable(live) : noMatch(policy, local);
      const start = live.groups.findIndex(group => group[0].messageId === source.messageId);
      if (start < 0) return noMatch(policy, local);
      const current = matchingCandidates(live.groups[start], match);
      if (!current.length) return noMatch(policy, live.groups[start]);
      return selectHistoryReference([current, ...matchingGroups(live.groups.slice(start + 1))], live.clientId, select);
    }

    const { thread, turns, items } = await this.files.threadHistory(threadId);
    if (!isConcreteChatSessionId(thread.sessionId)) return noMatch(policy);
    const savedGroups = this.#chatCandidates(thread, turns, items).filter(group => group.length);

    const live = await this.#liveHistoryCandidates(thread, sourceClientId, { preview, signal });
    if (live?.positions) {
      // Keep one group per current-branch message. Live history takes precedence
      // over a saved copy of the same reference.
      const onBranch = savedGroups.filter(group => live.positions.has(group[0].messageId));
      const newestFirst = (a, b) => live.positions.get(b[0].messageId) - live.positions.get(a[0].messageId);
      const groups = matchingGroups(live.groups);
      const liveIds = new Set(groups.map(group => group[0].messageId));
      for (const group of matchingGroups(onBranch)) {
        if (!liveIds.has(group[0].messageId)) groups.push(group);
      }
      if (manualChoice) {
        const candidate = !groups.length && latestAlternative(thread, turns, live, onBranch, manualChoice);
        const confirmed = manualChoice.confirmed;
        if (confirmed !== undefined) {
          if (!candidate || candidate.artifact.id !== confirmed?.artifactId
            || candidate.turnId !== confirmed.turnId || candidate.artifact.name !== confirmed.name) {
            throw new Error('The checkpoint selection changed. Review the latest reply before continuing.');
          }
          return select([candidate], live.clientId);
        }
        if (candidate) return { ...noMatch(policy, [candidate]), alternative: descriptor(candidate) };
      }
      if (!groups.length) return noMatch(policy, [...live.groups, ...onBranch].sort(newestFirst)[0]);
      return selectHistoryReference(groups.sort(newestFirst), live.clientId, select);
    }
    const [saved] = matchingGroups(savedGroups);
    const latestTurn = turns.find(turn => turn.status === 'completed');
    const fromLatestTurn = saved?.[0].owner.requestId && saved[0].turnId === latestTurn?.id;
    if (manualChoice?.confirmed !== undefined || (requireFresh && !fromLatestTurn)) return historyUnavailable(live);
    return saved ? select(saved) : noMatch(policy, savedGroups[0]);
  }

  async #selectCandidate(threadId, candidates, { sourceClientId, signal, preview, retain, previousFailures, checkArchiveLimits }) {
    if (candidates.length > 1) return { state: 'ambiguous', message: 'Several file identities matched in the newest eligible turn', candidates: candidates.map(descriptor) };
    const target = candidates[0];
    const selected = descriptor(target);
    if (preview) return { state: 'matched', message: 'Found in a completed turn in chat history.', file: selected };
    const previousFailure = previousFailures.find(({ file }) => file?.artifactId === selected.artifactId && file.turnId === selected.turnId);
    if (previousFailure) return previousFailure;
    try {
      signal?.throwIfAborted();
      const historySource = target.owner.historySource;
      const exactClients = () => (this.bridge.health().clients || []).filter(client => client.id && client.ready
        && client.compatible !== false && client.compatibility?.compatible !== false && !client.quarantined
        && clientMatchesSession(client, target.sessionId));
      const expectedClientId = historySource ? sourceClientId : target.owner.sourceClientId;
      const validateDispatch = clientId => {
        if (clientId === expectedClientId && exactClients().some(client => client.id === expectedClientId)) return;
        throw Object.assign(new Error('The exact checkpoint conversation tab is unavailable'), { code: 'CHECKPOINT_SOURCE_CHANGED' });
      };
      if (historySource) validateDispatch(expectedClientId);
      const stored = await this.bridge.fetchArtifact(selected.artifactId, {
        expectedArtifact: target.owner, historySourceClientId: historySource ? expectedClientId : sourceClientId, signal, validateDispatch,
      });
      signal?.throwIfAborted();
      const opened = await this.fileStore.openVerifiedReadable(stored.id, { size: selected.size, sha256: stored.sha256 });
      if (!opened) throw new Error('Checkpoint was not materialized in Bridge storage');
      try {
        if (opened.size <= 0 || opened.size > MAX_BYTES) throw new Error('Checkpoint must contain 1 byte to 100 MiB');
        let progressDigest = `file:${opened.sha256}`;
        if (/\.zip$/i.test(selected.name) || opened.mime === 'application/zip' || target.artifact.kind === 'archive') {
          const zip = await validateZipFile(opened.absolutePath, {
            maxEntries: checkArchiveLimits ? config.zipMaxEntries : Infinity,
            maxUncompressedSize: checkArchiveLimits ? config.zipMaxUncompressedSize : Infinity,
            fingerprintContents: true,
          });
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
      const structuralFailure = error.message.startsWith('ZIP_VALIDATION_FAILED: ');
      if (structuralFailure) return { state: 'invalid', file: selected, code: 'ZIP_VALIDATION_FAILED',
        message: `Invalid ZIP structure: ${error.message.slice('ZIP_VALIDATION_FAILED: '.length)}` };
      return { state: 'invalid', message: error.message, file: selected, code: error.code,
        ...(error.extra?.rateLimit ? { rateLimit: error.extra.rateLimit } : {}) };
    }
  }

  async #liveHistoryCandidates(thread, sourceClientId, { preview = false, signal, filesOnly = false } = {}) {
    if (typeof this.bridge?.readConversationHistory !== 'function') return null;
    signal?.throwIfAborted();
    const eligibleClients = (this.bridge.health?.()?.clients || []).filter(client => client.id && client.ready
      && client.compatible !== false && client.compatibility?.compatible !== false && !client.quarantined
      && (!client.activeRequest?.requestId || client.releasePending) && clientMatchesSession(client, thread.sessionId));
    const client = sourceClientId
      ? eligibleClients.find(candidate => candidate.id === sourceClientId)
      : (preview && eligibleClients.length === 1 ? eligibleClients[0] : null);
    if (!client) return {};
    let history;
    try {
      history = await this.bridge.readConversationHistory(thread.sessionId, {
        sourceClientId: client.id, background: true, requireCurrentSession: true, signal, filesOnly,
      });
    } catch (error) {
      signal?.throwIfAborted();
      return { rateLimit: error.extra?.rateLimit };
    }
    signal?.throwIfAborted();
    if (history?.status !== 'available' || history.source !== 'conversation-record' || !Array.isArray(history.messages)) {
      return { rateLimit: history?.rateLimit };
    }
    const groups = [];
    const positions = new Map();
    const registered = [];
    for (let i = history.messages.length - 1; i >= 0; i--) {
      const message = history.messages[i];
      if (!message?.id || message.role !== 'assistant' || message.status === 'in_progress') continue;
      positions.set(message.id, i);
      if (!Array.isArray(message.historyFiles) || !message.historyFiles.length) continue;
      const seen = new Set();
      const candidates = [];
      for (const file of message.historyFiles) {
        if (typeof file?.name !== 'string' || typeof file.url !== 'string' || !file.url.startsWith('sandbox:/mnt/data/')
          || !safeName(file.name) || seen.has(file.url)) continue;
        seen.add(file.url);
        const artifact = historyFileArtifact(thread.sessionId, message.id, file);
        registered.push({ ...artifact, historySource: { sessionId: thread.sessionId, messageId: message.id } });
        candidates.push({
          artifact,
          turnId: `${thread.id}:history:${message.id}`,
          sessionId: thread.sessionId,
          messageId: message.id,
          owner: { name: artifact.name, url: artifact.url, historySource: { sessionId: thread.sessionId, messageId: message.id } },
        });
      }
      if (candidates.length) groups.push(candidates);
    }
    if (registered.length) this.bridge.registerObservedArtifacts?.(registered, { sessionId: thread.sessionId });
    const last = history.messages.at(-1);
    const lastReplyId = !history.partial && !history.sourceGenerating && !history.sourceRequestActive
      && last?.role === 'assistant' && positions.has(last.id) ? last.id : '';
    return { clientId: client.id, groups, positions, lastReplyId };
  }

  #chatCandidates(thread, turns, items) {
    if (!thread.metadata?.importedChat) return turns.map(turn => localCandidates(thread, turn));
    const sourceByTurn = new Map(turns.map(turn => [turn.id, turn]));
    const turnsInView = new Set();
    const groups = [];
    const importedArtifactsFor = (turnId, messageId) => {
      if (!messageId || thread.metadata?.importedHistory?.source !== 'conversation-record') return [];
      if (!thread.metadata.importedMessages?.some(message => message.id === messageId && message.role === 'assistant' && message.status !== 'in_progress')) return [];
      const artifacts = items.filter(candidate => candidate.type === 'artifact' && candidate.turnId === turnId
        && candidate.status === 'completed' && candidate.content?.imported && candidate.content?.sourceMessageId === messageId)
        .map(candidate => candidate.content.artifact).filter(eligible);
      return artifacts.map(artifact => ({ artifact, turnId, sessionId: thread.sessionId, messageId,
        owner: { name: artifact.name, url: artifact.url, historySource: { sessionId: thread.sessionId, messageId } },
      }));
    };
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.status !== 'completed' || turnsInView.has(item.turnId)) continue;
      const turn = sourceByTurn.get(item.turnId);
      if (turn && ['agent_message', 'artifact'].includes(item.type)) {
        turnsInView.add(item.turnId);
        const candidates = localCandidates(thread, turn);
        if (candidates.length) {
          groups.push(candidates);
        } else {
          const answer = item.type === 'agent_message' ? item
            : items.find(candidate => candidate.turnId === item.turnId && candidate.type === 'agent_message' && candidate.status === 'completed');
          const fallback = importedArtifactsFor(item.turnId, answer?.content?.sourceMessageId || item.content?.sourceMessageId);
          if (fallback.length) groups.push(fallback);
        }
      } else if (!turn && item.type === 'agent_message' && item.content?.imported && thread.metadata?.importedHistory?.source === 'conversation-record') {
        turnsInView.add(item.turnId);
        const candidates = importedArtifactsFor(item.turnId, item.content.sourceMessageId);
        if (candidates.length) groups.push(candidates);
      }
    }
    return groups;
  }
}
