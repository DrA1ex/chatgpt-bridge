import { randomUUID } from 'node:crypto';
import { describeTransfer } from './transferIntegrity.js';

export const CHATGPT_LIBRARY_REFERENCE = 'chatgpt_library_reference';

function parseReferenceUrl(value) {
  if (typeof value === 'string' && value.length <= 2048) {
    try { return new URL(value.trim().replaceAll('&amp;', '&')); } catch {}
  }
  return null;
}

export function readLibraryFilePageLink(value) {
  const url = parseReferenceUrl(value);
  if (url?.origin !== 'https://chatgpt.com' || url.username || url.password) return null;
  const libraryId = url.pathname.match(/^\/(?:space\/file|library\/share)\/(libfile[_-][a-z0-9_-]{8,128})\/?$/i)?.[1];
  const accountId = url.searchParams.get('account_id') || '';
  if (!libraryId || !/^[a-z0-9_-]{0,128}$/i.test(accountId)) return null;
  return { libraryId, accountId };
}

export function readLibraryFileReference(value) {
  const url = parseReferenceUrl(value);
  const fileId = url?.searchParams.get('fileId') || '';
  const mimeType = url?.searchParams.get('mimeType') || 'application/octet-stream';
  const artifactType = url?.searchParams.get('libraryArtifactType') || url?.searchParams.get('artifactType') || '';
  const entrypoint = url?.searchParams.get('entrypoint') || 'at_mention';
  if (url?.protocol !== 'chatgpt-library-file:' || !/^libfile[_-][a-z0-9_-]{8,128}$/i.test(url.hostname)
    || !/^file[_-][a-z0-9_-]{8,128}$/i.test(fileId) || url.username || url.password || url.port || url.pathname || url.hash
    || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType) || !/^[\w-]{0,80}$/.test(artifactType) || !/^[\w-]{1,80}$/.test(entrypoint)) {
    throw new Error('Paste a valid ChatGPT Library link or native file mention');
  }
  const params = new URLSearchParams({ fileId, mimeType });
  if (artifactType) params.set('libraryArtifactType', artifactType);
  params.set('entrypoint', entrypoint);
  return { href: `chatgpt-library-file://${url.hostname}?${params}`, libraryId: url.hostname, fileId, mimeType, artifactType, entrypoint };
}

export function createLibraryFileReference(libraryId, { fileId, mimeType, artifactType }) {
  const params = new URLSearchParams({ fileId, mimeType, entrypoint: 'composer_library_picker' });
  if (artifactType) params.set('libraryArtifactType', artifactType);
  return readLibraryFileReference(`chatgpt-library-file://${libraryId}?${params}`);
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
