import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

function identityFromStat(stat) {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs ?? BigInt(Math.trunc(Number(stat.mtimeMs || 0) * 1_000_000))),
    ctimeNs: String(stat.ctimeNs ?? BigInt(Math.trunc(Number(stat.ctimeMs || 0) * 1_000_000))),
  };
}

function sameIdentity(left, right) {
  if (!left || !right) return false;
  return ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((key) => String(left[key]) === String(right[key]));
}

export function fileStoreError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

async function hashFileHandle(handle) {
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(128 * 1024);
  let position = 0;
  while (true) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (!bytesRead) break;
    hash.update(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
  return hash.digest('hex');
}

export async function storedFileFacts(target) {
  const handle = await fs.open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw fileStoreError('UNSAFE_FILE_PATH', `Stored file is not a regular file: ${target}`);
    const sha256 = await hashFileHandle(handle);
    const after = await handle.stat({ bigint: true });
    if (!sameIdentity(identityFromStat(before), identityFromStat(after))) {
      throw fileStoreError('FILE_IDENTITY_CHANGED', `Stored file changed while it was being recorded: ${target}`);
    }
    return { sha256, fileIdentity: identityFromStat(after) };
  } finally {
    await handle.close();
  }
}

export async function openVerifiedFile(record, expected) {
  const fileId = record.id;
  const target = path.resolve(record.path);
  const listed = await fs.lstat(target, { bigint: true }).catch((error) => {
    if (error.code === 'ENOENT') throw fileStoreError('FILE_NOT_FOUND', `Stored file is missing: ${fileId}`);
    throw error;
  });
  if (listed.isSymbolicLink() || !listed.isFile()) {
    throw fileStoreError('UNSAFE_FILE_PATH', `Stored file is not a regular file: ${fileId}`);
  }

  const handle = await fs.open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)).catch((error) => {
    if (error.code === 'ELOOP') throw fileStoreError('UNSAFE_FILE_PATH', `Stored file is a symbolic link: ${fileId}`);
    throw error;
  });
  try {
    const opened = await handle.stat({ bigint: true });
    const listedIdentity = identityFromStat(listed);
    const openedIdentity = identityFromStat(opened);
    if (!opened.isFile() || !sameIdentity(listedIdentity, openedIdentity)) {
      throw fileStoreError('FILE_IDENTITY_CHANGED', `Stored file identity changed before it could be opened: ${fileId}`);
    }
    if (record.fileIdentity && !sameIdentity(record.fileIdentity, openedIdentity)) {
      throw fileStoreError('FILE_IDENTITY_CHANGED', `Stored file changed after it was imported: ${fileId}`);
    }
    const size = Number(opened.size);
    const requiredSize = expected.size ?? record.size;
    if (Number.isFinite(Number(requiredSize)) && size !== Number(requiredSize)) {
      throw fileStoreError('FILE_IDENTITY_CHANGED', `Stored file size changed after it was imported: ${fileId}`);
    }
    const sha256 = await hashFileHandle(handle);
    const afterHash = await handle.stat({ bigint: true });
    if (!sameIdentity(openedIdentity, identityFromStat(afterHash))) {
      throw fileStoreError('FILE_IDENTITY_CHANGED', `Stored file changed while it was being verified: ${fileId}`);
    }
    const requiredHash = String(expected.sha256 || record.sha256 || record.metadata?.sha256 || '').toLowerCase();
    if (requiredHash && sha256 !== requiredHash) {
      throw fileStoreError('FILE_HASH_MISMATCH', `Stored file hash no longer matches its imported identity: ${fileId}`);
    }
    let closed = false;
    return {
      absolutePath: target,
      size,
      sha256,
      identity: openedIdentity,
      handle,
      createReadStream: () => {
        if (closed) throw fileStoreError('FILE_HANDLE_CLOSED', `Stored file is already closed: ${fileId}`);
        return handle.createReadStream({ autoClose: false, start: 0 });
      },
      close: async () => {
        if (closed) return;
        closed = true;
        await handle.close();
      },
    };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}
