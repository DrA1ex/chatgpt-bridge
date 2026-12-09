import { randomUUID } from 'node:crypto';
import { describeTransfer } from './transferIntegrity.js';

export const CHATGPT_LIBRARY_REFERENCE = 'chatgpt_library_reference';

export function readLibraryFileReference(value) {
  let url;
  if (typeof value === 'string' && value.length <= 2048) {
    try { url = new URL(value.trim().replaceAll('&amp;', '&')); } catch {}
  }
  const fileId = url?.searchParams.get('fileId') || '';
  const mimeType = url?.searchParams.get('mimeType') || 'application/octet-stream';
  const artifactType = url?.searchParams.get('artifactType') || '';
  if (url?.protocol !== 'chatgpt-library-file:' || !/^libfile_[a-z0-9_-]{8,128}$/i.test(url.hostname)
    || !/^file[_-][a-z0-9_-]{8,128}$/i.test(fileId) || url.username || url.password || url.port || url.pathname || url.hash
    || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType) || !/^[\w-]{0,80}$/.test(artifactType)) {
    throw new Error('Paste a valid ChatGPT Library file reference');
  }
  const params = new URLSearchParams({ fileId, mimeType, entrypoint: 'at_mention' });
  if (artifactType) params.set('artifactType', artifactType);
  return { href: `chatgpt-library-file://${url.hostname}?${params}`, libraryId: url.hostname, fileId, mimeType, artifactType };
}

export function withAttachmentIntegrity(attachment) {
  if (attachment.contentBase64 !== undefined) {
    const bytes = Buffer.from(attachment.contentBase64, 'base64');
    if (bytes.toString('base64') !== attachment.contentBase64) throw new Error('Attachment contains invalid base64');
    return { ...attachment, integrity: describeTransfer(bytes), size: bytes.length };
  }
  return attachment.sha256 ? { ...attachment, integrity: {
    transferId: randomUUID(), size: attachment.size, encodedSize: attachment.size,
    totalChunks: 1, encoding: 'binary', sha256: attachment.sha256,
  } } : attachment;
}
