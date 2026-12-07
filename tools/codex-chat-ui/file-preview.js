const previewLimit = 64 * 1024;
const rowLimit = 50;
const columnLimit = 30;

export function previewType(file) {
  const name = file.name || file.fileName || file.filename || '';
  const mime = String(file.mime || file.type || '').split(';')[0].toLowerCase();
  if (mime === 'text/csv' || /\.csv$/i.test(name)) return 'csv';
  if (['text/plain', 'text/markdown', 'application/json'].includes(mime) || /\.(?:txt|md|json|log)$/i.test(name)) {
    return 'text';
  }
  if (/^image\/(?:png|jpeg|gif|webp|avif)$/.test(mime) || /\.(?:png|jpe?g|gif|webp|avif)$/i.test(name)) return 'image';
  return '';
}

export async function readPreview(response) {
  if (!response.ok || !response.body) throw new Error('File preview is unavailable.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let remaining = previewLimit;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: text + decoder.decode(), truncated: false };
      if (value.length > remaining) {
        return { text: text + decoder.decode(value.subarray(0, remaining)), truncated: true };
      }
      text += decoder.decode(value, { stream: true });
      remaining -= value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function csvPreview(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let truncated = false;
  const pushField = () => {
    if (row.length < columnLimit) row.push(field);
    else truncated = true;
    field = '';
  };
  for (let index = 0; index < text.length; index++) {
    if (rows.length === rowLimit) return { rows, truncated: true };
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && !field) quoted = true;
    else if (char === ',') pushField();
    else if (char === '\r' || char === '\n') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      pushField();
      rows.push(row);
      row = [];
    } else field += char;
  }
  if (field || row.length || quoted || text.endsWith('"')) {
    pushField();
    rows.push(row);
  }
  return { rows, truncated };
}
