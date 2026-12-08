import { createHash, randomUUID } from 'node:crypto';
import '../../tools/chrome-bridge-extension/shared/transferIntegrity.js';

const { validate, fail } = globalThis.ChatGptTransferIntegrity;
const fields = ['transferId', 'size', 'encodedSize', 'totalChunks', 'encoding', 'sha256'];
const BASE64_BLOCK_SIZE = 256 * 1024;

export function describeTransfer(bytes, encodedSize = Math.ceil(bytes.length / 3) * 4, totalChunks = 1, encoding = 'base64') {
  return validate({ transferId: randomUUID(), size: bytes.length, encodedSize, totalChunks, encoding,
    sha256: createHash('sha256').update(bytes).digest('hex') });
}

// Command correlation owns lifetime; this accumulator owns only bounded bytes.
export class TransferAccumulator {
  constructor(metadata, encoding) {
    validate(metadata);
    if (metadata.encoding !== encoding) fail('unexpected encoding');
    this.metadata = Object.fromEntries(fields.map((key) => [key, metadata[key]]));
    this.chunks = [];
    this.chunkCount = 0;
    this.length = 0;
    this.bytes = null;
    this.decodedLength = 0;
    this.base64Tail = '';
    this.base64Padded = false;
  }

  check(metadata) {
    if (fields.some((key) => metadata[key] !== this.metadata[key])) fail('transfer metadata changed');
  }

  append(metadata, content) {
    this.check(metadata);
    if (!Number.isSafeInteger(metadata.index) || metadata.index !== this.chunkCount
      || metadata.index >= this.metadata.totalChunks) fail('missing, duplicate or reordered chunk');
    if (metadata.offset !== this.length || typeof content !== 'string') fail('invalid chunk offset or content');
    if (this.length + content.length > this.metadata.encodedSize) fail('encoded payload too large');
    if (this.metadata.encoding === 'base64') this.#decodeBase64(content);
    else this.chunks.push(content);
    this.chunkCount += 1;
    this.length += content.length;
  }

  #decodeBase64(content) {
    const encoded = this.base64Tail + content;
    // Older senders can split a quartet across chunks. Only its short tail needs to survive.
    const completeLength = encoded.length - encoded.length % 4;
    for (let offset = 0; offset < completeLength; offset += BASE64_BLOCK_SIZE) {
      if (this.base64Padded) fail('invalid base64');
      const block = encoded.slice(offset, Math.min(completeLength, offset + BASE64_BLOCK_SIZE));
      const decoded = Buffer.from(block, 'base64');
      if (decoded.toString('base64') !== block) fail('invalid base64');
      const end = this.decodedLength + decoded.length;
      if (end > this.metadata.size) fail('raw size mismatch');
      this.bytes ||= Buffer.allocUnsafe(this.metadata.size);
      decoded.copy(this.bytes, this.decodedLength);
      this.decodedLength = end;
      this.base64Padded = block.endsWith('=');
    }
    this.base64Tail = encoded.slice(completeLength);
  }

  finish(metadata) {
    this.check(metadata);
    if (this.chunkCount !== this.metadata.totalChunks || this.length !== this.metadata.encodedSize) fail('incomplete payload');
    const binary = this.metadata.encoding === 'base64';
    const content = binary ? this.bytes || Buffer.alloc(0) : this.chunks.join('');
    if (binary && this.base64Tail) fail('invalid base64');
    const bytes = binary ? content : Buffer.from(content, this.metadata.encoding);
    if ((binary ? this.decodedLength : bytes.length) !== this.metadata.size) fail('raw size mismatch');
    if (createHash('sha256').update(bytes).digest('hex') !== this.metadata.sha256) fail('SHA-256 mismatch');
    return content;
  }
}

export function receiveInlineTransfer(metadata, content, encoding) {
  const transfer = new TransferAccumulator(metadata, encoding);
  transfer.append({ ...metadata, index: 0, offset: 0 }, content);
  return transfer.finish(metadata);
}
