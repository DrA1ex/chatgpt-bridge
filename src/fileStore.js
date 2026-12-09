import crypto from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isImageArtifact, normalizeImageArtifact } from './results/artifactImage.js';
import { config } from './config.js';
import { writeJsonFile } from './storage/jsonFile.js';
import { fileStoreError, openVerifiedFile, storedFileFacts } from './storage/verifiedFile.js';
import { AsyncMutex } from './mutex.js';

function safeName(name = 'file') {
  return String(name || 'file')
    .replace(/[\\/\0]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180) || 'file';
}

function extensionFromName(name) {
  const ext = path.extname(name || '').replace(/[^.a-zA-Z0-9_-]/g, '');
  return ext.slice(0, 20);
}

function safeStoredId(id = 'file') {
  const value = String(id || 'file');
  const stem = value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 140) || 'file';
  return `${stem}-${crypto.createHash('sha256').update(value).digest('hex')}`;
}

function decodeContent({ contentBase64, content }) {
  if (typeof contentBase64 === 'string' && contentBase64) return Buffer.from(contentBase64, 'base64');
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  return Buffer.alloc(0);
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export class FileStore {
  #mutations = new AsyncMutex();

  constructor(rootDir = config.dataDir) {
    this.rootDir = rootDir;
    this.filesDir = path.join(rootDir, 'files');
    this.artifactsDir = path.join(rootDir, 'artifacts');
    this.indexPath = path.join(rootDir, 'index.json');
    this.index = { files: Object.create(null), artifacts: Object.create(null) };
    this.ready = this.#init();
  }

  async #init() {
    await fs.mkdir(this.filesDir, { recursive: true });
    await fs.mkdir(this.artifactsDir, { recursive: true });

    try {
      const raw = await fs.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw);
      this.index = {
        files: Object.assign(Object.create(null), parsed.files || {}),
        artifacts: Object.assign(Object.create(null), parsed.artifacts || {}),
      };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await this.#saveIndex();
    }
  }

  async #saveIndex(index = this.index) {
    await writeJsonFile(this.indexPath, index);
    this.index = index;
  }

  async #mutate(operation) {
    await this.ready;
    return this.#mutations.runExclusive(operation);
  }

  putUpload(options) { return this.#putUpload(options); }
  importLocalPath(options) { return this.#mutate(() => this.#importLocalPath(options)); }
  importArtifactPath(options) { return this.#mutate(() => this.#importArtifactPath(options)); }
  putArtifact(options) { return this.#mutate(() => this.#putArtifact(options)); }
  readForTransport(fileId) { return this.#mutate(() => this.#readForTransport(fileId)); }
  openVerifiedReadable(fileId, expected) { return this.#mutate(() => this.#openVerifiedReadable(fileId, expected)); }
  retainVerifiedFile(fileId, options) { return this.#mutate(() => this.#retainVerifiedFile(fileId, options)); }
  remove(fileId) { return this.#mutate(() => this.#remove(fileId)); }
  pruneArtifacts(options) { return this.#mutate(() => this.#pruneArtifacts(options)); }

  async #storeBytes(target, write) {
    try {
      await write();
      return await storedFileFacts(target);
    } catch (error) {
      if (error.code !== 'EEXIST') await fs.unlink(target).catch(() => {});
      throw error;
    }
  }

  async #commitRecord(record) {
    const table = record.kind === 'artifact' ? 'artifacts' : 'files';
    const previous = this.index[table][record.id];
    let committed;
    try {
      committed = structuredClone(record);
      const index = {
        ...this.index,
        [table]: Object.assign(Object.create(null), this.index[table], { [record.id]: committed }),
      };
      await this.#saveIndex(index);
    } catch (error) {
      await fs.unlink(record.path).catch(() => {});
      throw error;
    }
    if (previous && previous.path !== record.path) await fs.unlink(previous.path).catch(() => {});
    return this.#publicRecord(committed);
  }

  async #putUpload({ name, mime = 'application/octet-stream', contentBase64 = '', content = '', stream, source = 'api' }) {
    await this.ready;
    const fileName = safeName(name);
    const id = `file_${crypto.randomBytes(10).toString('hex')}`;
    const ext = extensionFromName(fileName);
    const storedName = `${safeStoredId(id)}${ext}`;
    const absolutePath = path.join(this.filesDir, storedName);
    const facts = await this.#storeBytes(absolutePath, () => stream
      ? pipeline(stream, createWriteStream(absolutePath, { flags: 'wx' }))
      : fs.writeFile(absolutePath, decodeContent({ contentBase64, content }), { flag: 'wx' }));

    const record = {
      id,
      kind: 'upload',
      name: fileName,
      mime: mime || 'application/octet-stream',
      size: Number(facts.fileIdentity.size),
      path: absolutePath,
      sha256: facts.sha256,
      fileIdentity: facts.fileIdentity,
      createdAt: new Date().toISOString(),
      source,
    };

    return this.#mutate(() => this.#commitRecord(record));
  }

  async #importLocalPath({ filePath, name, mime = 'application/octet-stream', source = 'local-path' }) {
    await this.ready;
    const absoluteSource = path.resolve(filePath || '');
    const stat = await fs.stat(absoluteSource);
    if (!stat.isFile()) throw new Error(`Not a file: ${absoluteSource}`);
    const fileName = safeName(name || path.basename(absoluteSource));
    const id = `file_${crypto.randomBytes(10).toString('hex')}`;
    const ext = extensionFromName(fileName);
    const storedName = `${safeStoredId(id)}${ext}`;
    const absolutePath = path.join(this.filesDir, storedName);
    const facts = await this.#storeBytes(absolutePath, () => fs.copyFile(absoluteSource, absolutePath, fsConstants.COPYFILE_EXCL));

    const record = {
      id,
      kind: 'upload',
      name: fileName,
      mime: mime || 'application/octet-stream',
      size: Number(facts.fileIdentity.size),
      path: absolutePath,
      sha256: facts.sha256,
      fileIdentity: facts.fileIdentity,
      createdAt: new Date().toISOString(),
      source,
    };

    return this.#commitRecord(record);
  }


  async #importArtifactPath({ artifactId, filePath, name, mime = 'application/octet-stream', source = {}, metadata = {}, removeSource = false }) {
    await this.ready;
    const absoluteSource = path.resolve(filePath || '');
    const stat = await fs.stat(absoluteSource);
    if (!stat.isFile()) throw new Error(`Not a file: ${absoluteSource}`);
    if (isImageArtifact(metadata) || isImageArtifact({ mime })) {
      const buffer = await fs.readFile(absoluteSource);
      const stored = await this.#putArtifact({ artifactId, name: name || path.basename(absoluteSource), mime,
        bytes: buffer, source, metadata });
      if (removeSource && (await this.getReadable(stored.id)).absolutePath !== absoluteSource) {
        await fs.unlink(absoluteSource).catch(() => null);
      }
      return stored;
    }
    const fileName = safeName(name || path.basename(absoluteSource));
    const id = artifactId || `artifact_${crypto.randomBytes(10).toString('hex')}`;
    const ext = extensionFromName(fileName);
    const storedName = `${safeStoredId(id)}-${crypto.randomUUID()}${ext}`;
    const absolutePath = path.join(this.artifactsDir, storedName);
    const facts = await this.#storeBytes(absolutePath, () => fs.copyFile(absoluteSource, absolutePath, fsConstants.COPYFILE_EXCL));

    const record = {
      id,
      kind: 'artifact',
      name: fileName,
      mime: mime || 'application/octet-stream',
      size: Number(facts.fileIdentity.size),
      path: absolutePath,
      sha256: facts.sha256,
      fileIdentity: facts.fileIdentity,
      createdAt: new Date().toISOString(),
      source,
      metadata,
    };

    const stored = await this.#commitRecord(record);
    if (removeSource && path.resolve(absolutePath) !== absoluteSource) {
      await fs.unlink(absoluteSource).catch(() => null);
    }
    return stored;
  }

  async #putArtifact({ artifactId, name, mime = 'application/octet-stream', bytes, contentBase64, content, source = {}, metadata = {} }) {
    await this.ready;
    const buffer = bytes ?? decodeContent({ contentBase64, content });
    if (isImageArtifact(metadata) || isImageArtifact({ mime })) {
      const normalized = normalizeImageArtifact(buffer, { ...metadata, kind: 'image', name, mime });
      mime = normalized.mime;
      if (!Number.isInteger(metadata.historySource?.attachmentIndex)) {
        name = normalized.name;
        metadata = { ...metadata, kind: 'image', phase: 'READY', mime, name, size: buffer.length };
      }
    }
    const fileName = safeName(name || artifactId || 'artifact');
    const id = artifactId || `artifact_${crypto.randomBytes(10).toString('hex')}`;
    const ext = extensionFromName(fileName);
    const storedName = `${safeStoredId(id)}-${crypto.randomUUID()}${ext}`;
    const absolutePath = path.join(this.artifactsDir, storedName);
    const facts = await this.#storeBytes(absolutePath, () => fs.writeFile(absolutePath, buffer, { flag: 'wx' }));

    const record = {
      id,
      kind: 'artifact',
      name: fileName,
      mime: mime || 'application/octet-stream',
      size: buffer.length,
      path: absolutePath,
      sha256: sha256Buffer(buffer),
      fileIdentity: facts.fileIdentity,
      createdAt: new Date().toISOString(),
      source,
      metadata,
    };

    return this.#commitRecord(record);
  }

  async #readForTransport(fileId) {
    await this.ready;
    const record = this.index.files[fileId] || this.index.artifacts[fileId];
    if (!record) throw new Error(`File not found: ${fileId}`);
    const buffer = await fs.readFile(record.path);
    if (buffer.length !== record.size || (record.sha256 && sha256Buffer(buffer) !== record.sha256)) {
      throw new Error(`Stored attachment integrity mismatch: ${fileId}`);
    }
    return {
      id: record.id,
      name: record.name,
      mime: record.mime || 'application/octet-stream',
      size: record.size,
      contentBase64: buffer.toString('base64'),
      sha256: record.sha256,
    };
  }

  async get(fileId) {
    await this.ready;
    const record = this.index.files[fileId] || this.index.artifacts[fileId];
    if (!record) return null;
    return this.#publicRecord(record);
  }

  async getReadable(fileId) {
    await this.ready;
    const record = this.index.files[fileId] || this.index.artifacts[fileId];
    if (!record) return null;
    return {
      ...this.#publicRecord(record),
      get stream() {
        return createReadStream(record.path);
      },
      absolutePath: record.path,
    };
  }

  async #openVerifiedReadable(fileId, expected = {}) {
    await this.ready;
    const record = this.index.files[fileId] || this.index.artifacts[fileId];
    if (!record) return null;
    return { ...this.#publicRecord(record), ...await openVerifiedFile(record, expected) };
  }

  async #retainVerifiedFile(fileId, { expected = {}, source, signal, name: selectedName } = {}) {
    signal?.throwIfAborted();
    const opened = await this.#openVerifiedReadable(fileId, expected);
    if (!opened) throw fileStoreError('FILE_NOT_FOUND', 'The selected file is no longer available');
    try {
      const { mime, size, sha256 } = opened;
      if (expected.name && expected.name !== opened.name) throw fileStoreError('FILE_IDENTITY_CHANGED', 'The selected filename changed');
      const name = selectedName ? safeName(selectedName) : opened.name;
      const digest = sha256Buffer(Buffer.from(JSON.stringify([name, mime, size, sha256, source])));
      const id = `file_retained_${digest}`;
      const existing = await this.#openVerifiedReadable(id, { size, sha256 });
      if (existing) {
        await existing.close();
        return this.#publicRecord(this.index.files[id]);
      }
      const target = path.join(this.filesDir, `${safeStoredId(id)}-${crypto.randomUUID()}${extensionFromName(name)}`);
      const facts = await this.#storeBytes(target, () => pipeline(opened.createReadStream(),
        createWriteStream(target, { flags: 'wx' }), { signal }));
      if (facts.sha256 !== sha256 || Number(facts.fileIdentity.size) !== size || signal?.aborted) {
        await fs.unlink(target);
        signal?.throwIfAborted();
        throw fileStoreError('FILE_HASH_MISMATCH', 'The file changed during retention');
      }
      return this.#commitRecord({
        id, kind: 'upload', name, mime, size, sha256, path: target, fileIdentity: facts.fileIdentity,
        createdAt: new Date().toISOString(), source,
      });
    } finally { await opened.close(); }
  }

  async listFiles() {
    await this.ready;
    return Object.values(this.index.files).map((record) => this.#publicRecord(record));
  }

  async listArtifacts() {
    await this.ready;
    return Object.values(this.index.artifacts).map((record) => this.#publicRecord(record));
  }

  async #remove(fileId) {
    await this.ready;
    const record = this.index.files[fileId] || this.index.artifacts[fileId];
    if (!record) return false;
    const index = {
      files: Object.assign(Object.create(null), this.index.files),
      artifacts: Object.assign(Object.create(null), this.index.artifacts),
    };
    delete index.files[fileId];
    delete index.artifacts[fileId];
    await this.#saveIndex(index);
    await fs.unlink(record.path).catch(() => {});
    return true;
  }

  async #pruneArtifacts({ keepIds = [], maxCount = config.artifactRetentionCount, maxBytes = config.artifactRetentionBytes } = {}) {
    await this.ready;
    const keep = new Set((keepIds || []).filter(Boolean).map(String));
    const records = Object.values(this.index.artifacts)
      .filter((record) => record && !keep.has(record.id))
      .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));

    const removed = [];
    const artifacts = Object.assign(Object.create(null), this.index.artifacts);
    let keptCount = 0;
    let keptBytes = 0;
    for (const record of records) {
      const size = Number(record.size) || 0;
      const overCount = Number.isFinite(maxCount) && maxCount >= 0 && keptCount >= maxCount;
      const overBytes = Number.isFinite(maxBytes) && maxBytes >= 0 && keptBytes + size > maxBytes;
      if (overCount || overBytes) {
        delete artifacts[record.id];
        removed.push(record);
        continue;
      }
      keptCount += 1;
      keptBytes += size;
    }
    if (removed.length) {
      await this.#saveIndex({ ...this.index, artifacts });
      for (const record of removed) await fs.unlink(record.path).catch(() => {});
    }
    return removed.map((record) => this.#publicRecord(record));
  }

  #publicRecord(record) {
    return {
      id: record.id,
      kind: record.kind,
      name: record.name,
      mime: record.mime,
      size: record.size,
      createdAt: record.createdAt,
      source: structuredClone(record.source),
      metadata: structuredClone(record.metadata),
      sha256: record.sha256,
    };
  }
}
