import { createHash } from 'node:crypto';

export function historyFileArtifact(sessionId, messageId, file) {
  const hash = createHash('sha256').update(JSON.stringify([sessionId, messageId, file.url])).digest('hex');
  return { id: `history_${hash}`, kind: 'file', name: file.name, url: file.url,
    phase: 'READY', downloadable: true, fromHistory: true };
}

export function historyFileReferences(files) {
  return [...new Map(files.filter(file => typeof file?.name === 'string' && file.name.length > 0
    && file.name.length <= 255 && typeof file.url === 'string' && file.url.startsWith('sandbox:/mnt/data/'))
    .map(({ name, url }) => [url, { name, url }])).values()];
}

export function historyReplyArtifacts(sessionId, message, { requestId, sourceClientId, turnKey }) {
  return historyFileReferences(message.historyFiles || []).map(file => ({
    ...historyFileArtifact(sessionId, message.id, file), requestId, sourceClientId, sourceTurnKey: turnKey,
    sessionId, historySource: { sessionId, messageId: message.id },
  }));
}
