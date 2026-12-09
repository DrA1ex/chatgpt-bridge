import { HttpError } from '../httpError.js';

const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i;

export function fileUploadHeaders(req) {
  const length = req.headers['content-length'];
  if (!/^\d+$/.test(length || '')) throw new HttpError(411, 'File uploads require Content-Length');
  if (Number(length) > MAX_UPLOAD_BYTES) throw new HttpError(413, 'File exceeds the 512 MiB Bridge upload limit');
  if (req.headers['content-type'] !== 'application/octet-stream') {
    throw new HttpError(415, 'Send the raw file as application/octet-stream');
  }
  return { 'content-length': length, 'content-type': 'application/octet-stream' };
}

export async function uploadFile(req, res, next, fileStore) {
  try {
    fileUploadHeaders(req);
    const { name, mime } = req.query;
    const file = await fileStore.putUpload({
      name, mime: typeof mime === 'string' && MIME_TYPE.test(mime) ? mime : 'application/octet-stream', stream: req,
    });
    res.status(201).json({ ok: true, file });
  } catch (error) {
    next(error);
  }
}
