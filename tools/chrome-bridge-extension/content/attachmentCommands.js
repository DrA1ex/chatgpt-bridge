// Attachment preparation and upload commands for the extension content runtime.
// Loaded as a classic MV3 content script before content.js.
(() => {
  'use strict';

  function createAttachmentCommands(deps = {}) {
    const {
      CONFIG,
      EXTENSION_API,
      delay,
      diagnostic,
      emitChatEvent,
      findComposer,
      findComposerRoot,
      isUsableButton,
      isVisible,
      send,
      visibleText,
    } = deps;

async function attachFiles(attachments, request, { timeoutMs, beforeUpload } = {}) {
  emitChatEvent(request, 'files.attach.started', { count: attachments.length, files: attachments.map(stripAttachmentContent) });
  const files = [];

  for (const attachment of attachments) {
    try {
      files.push(await attachmentToFile(attachment));
      diagnostic('file.prepared', { requestId: request.requestId, id: attachment.id, name: attachment.name, size: attachment.size });
    } catch (err) {
      diagnostic('file.prepare_failed', { requestId: request.requestId, id: attachment.id, name: attachment.name, message: err.message });
      throw err;
    }
  }

  beforeUpload?.();
  const input = await waitForFileInput(request);
  beforeUpload?.();
  const dataTransfer = new DataTransfer();
  for (const file of files) dataTransfer.items.add(file);
  input.files = dataTransfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  diagnostic('file.input.changed', { requestId: request.requestId, count: files.length, names: files.map((file) => file.name) });
  emitChatEvent(request, 'files.attach.changed', { count: files.length, names: files.map((file) => file.name) });

  await waitForAttachmentChips(files, request, timeoutMs ?? CONFIG.attachmentUploadTimeoutMs);
  emitChatEvent(request, 'files.attach.done', { count: files.length, names: files.map((file) => file.name) });
}

function stripAttachmentContent(attachment) {
  if (!attachment || typeof attachment !== 'object') return attachment;
  const { contentBase64, content, ...rest } = attachment;
  return rest;
}

async function attachmentToFile(attachment) {
  const name = String(attachment.name || attachment.filename || attachment.id || 'attachment');
  const mime = String(attachment.mime || attachment.type || 'application/octet-stream');

  let file;
  if (typeof attachment.contentBase64 === 'string') {
    const bytes = base64ToUint8Array(attachment.contentBase64);
    if (btoa(atob(attachment.contentBase64)) !== attachment.contentBase64) throw new Error('Attachment contains invalid base64');
    if (attachment.integrity && attachment.contentBase64.length !== attachment.integrity.encodedSize) throw new Error('Attachment encoded size mismatch');
    file = new File([bytes], name, { type: mime });
  } else if (attachment.content) {
    file = new File([String(attachment.content)], name, { type: mime || 'text/plain' });
  } else if (attachment.url) {
    const blob = await fetchAttachmentBlob(attachment.url, mime, attachment.size);
    file = new File([blob], name, { type: blob.type || mime });
  } else {
    throw new Error(`Attachment has no content: ${name}`);
  }
  if (attachment.integrity) {
    await globalThis.ChatGptTransferIntegrity.verifyBytes(await file.arrayBuffer(), attachment.integrity);
  } else if (Number.isSafeInteger(attachment.size) && attachment.size >= 0 && attachment.size !== file.size) {
    throw new Error('Attachment size mismatch');
  }
  return file;
}

function base64ToUint8Array(base64) {
  const binary = atob(String(base64 || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function fetchAttachmentBlob(url, mime, size) {
  // The background serializes binary bodies as number arrays. Keep each
  // response well below Chrome's runtime message limit.
  const chunkSize = 4 * 1024 * 1024;
  if (Number.isSafeInteger(size) && size > chunkSize && /\/extension\/files\/[^/]+\/download$/.test(new URL(url, location.href).pathname)) {
    const chunks = [];
    for (let start = 0; start < size; start += chunkSize) {
      const end = Math.min(start + chunkSize, size) - 1;
      const data = await fetchAttachmentThroughExtension(url, { Range: `bytes=${start}-${end}` }, 206);
      if (data.byteLength !== end - start + 1) throw new Error('Bridge returned an incomplete attachment chunk');
      chunks.push(data);
    }
    return new Blob(chunks, { type: mime });
  }
  try {
    const response = await fetch(url, { credentials: 'include' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.blob();
  } catch (err) {
    if (typeof EXTENSION_API.httpRequest !== 'function') throw new Error(`Could not fetch attachment URL: ${err.message || err}`);
    return new Blob([await fetchAttachmentThroughExtension(url)], { type: mime });
  }
}

function fetchAttachmentThroughExtension(url, headers, expectedStatus = 200) {
  return new Promise((resolve, reject) => {
    EXTENSION_API.httpRequest({
      method: 'GET', url, headers, responseType: 'arraybuffer', anonymous: false,
      onload({ status, response }) {
        if (status !== expectedStatus || !(response instanceof ArrayBuffer)) {
          return reject(new Error(`Could not fetch attachment bytes through the extension (HTTP ${status})`));
        }
        resolve(response);
      },
      onerror(response) { reject(new Error(`Could not fetch attachment bytes through the extension: ${response?.error || 'request failed'}`)); },
      ontimeout() { reject(new Error('Timed out fetching attachment bytes')); },
    });
  });
}

async function waitForFileInput(request, timeoutMs = 10_000) {
  const existing = findFileInput();
  if (existing) return existing;

  const attachButton = findAttachButton();
  if (attachButton) {
    attachButton.click();
    diagnostic('file.attach_button.clicked', { requestId: request.requestId });
    await delay(350);
  } else {
    diagnostic('file.attach_button.not_found', { requestId: request.requestId });
  }

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const input = findFileInput();
    if (input) return input;
    await delay(200);
  }

  throw new Error('File input not found in ChatGPT composer');
}

function findFileInput() {
  return Array.from(document.querySelectorAll('input[type="file"]')).find((input) => !input.disabled) || null;
}

function findAttachButton() {
  const buttons = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isUsableButton);
  return buttons.find((button) => {
    const text = [button.getAttribute('aria-label'), button.getAttribute('title'), button.getAttribute('data-testid'), button.innerText || button.textContent || ''].filter(Boolean).join(' ');
    return /attach|upload|file|add photos|paperclip|прикреп|загруз|файл|скреп/i.test(text);
  }) || null;
}

function waitForAttachmentChips(files, request, timeoutMs) {
  const started = Date.now();
  const names = files.map((file) => file.name);
  return new Promise((resolve, reject) => {
    let lastProgress = '';
    const observer = new MutationObserver(() => inspect());
    const timer = setTimeout(() => inspect(true), timeoutMs);
    observer.observe(document.body, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['aria-busy', 'aria-label', 'role', 'hidden', 'class', 'style', 'data-testid'],
    });

    function inspect(timedOut = false) {
      try {
        const { ready, visibleNames, readyCount, busy, error } = readAttachmentUploadState(names);
        const visible = visibleNames.length;
        if (error) {
          diagnostic('file.upload_error', { requestId: request.requestId, message: error });
          throw Object.assign(new Error(`Attachment upload failed: ${error}`), { code: 'ATTACHMENT_UPLOAD_FAILED' });
        }
        if (ready) {
          diagnostic('file.upload.complete', { requestId: request.requestId, names, elapsedMs: Date.now() - started });
          resolve();
        } else if (timedOut) {
          throw Object.assign(new Error(`ChatGPT did not finish uploading the attachments within ${Math.ceil(timeoutMs / 1000)} seconds (${visible}/${names.length} files visible). The prompt was not sent.`), {
            code: 'ATTACHMENT_UPLOAD_UNCONFIRMED',
          });
        } else {
          const progress = `${visible}:${readyCount}:${busy}`;
          if (progress !== lastProgress) {
            lastProgress = progress;
            emitChatEvent(request, 'files.attach.progress', { visible, ready: readyCount, total: names.length, busy });
          }
          return;
        }
      } catch (error) {
        reject(error);
      }
      observer.disconnect();
      clearTimeout(timer);
    }
    inspect();
  });
}

function readAttachmentUploadState(names) {
  const root = findComposerRoot();
  const known = Boolean(root && root !== document.body);
  if (!known) return { known, ready: false, visibleNames: [], readyCount: 0, busy: false, error: '' };
  const composer = findComposer?.();
  const textParts = [];
  if (composer && root.contains(composer)) {
    for (let node = composer; node !== root; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling !== node && isVisible(sibling)) textParts.push(visibleText(sibling));
      }
    }
  } else {
    textParts.push(visibleText(root));
  }
  const text = textParts.join('\n');
  const visibleNames = names.filter((name) => text.includes(name));
  const error = text.match(/(upload failed|failed to upload|could not upload|unsupported file|file too large|ошибка загрузки|не удалось загрузить|файл слишком большой)/i)?.[0] || '';
  const indicators = visibleUploadIndicators(root);
  const busy = root.getAttribute('aria-busy') === 'true' || indicators.length > 0;
  const ready = names.length > 0 && visibleNames.length === names.length && !busy && !error;
  const labels = indicators.map(element => element.getAttribute('aria-label') || '');
  const pendingNames = visibleNames.filter(name => labels.some(label => label === name || label.endsWith(` ${name}`)));
  const namedProgress = labels.length > 0 && pendingNames.length === labels.length && !error;
  const readyCount = ready ? names.length : namedProgress ? visibleNames.length - pendingNames.length : 0;
  return { known, ready, visibleNames, readyCount, busy, error };
}

function visibleUploadIndicators(root) {
  const candidates = Array.from(root.querySelectorAll('[aria-busy="true"], [role="progressbar"], progress, [data-testid*="progress" i], [data-testid*="uploading" i], svg[class*="spinner" i], div[class*="spinner" i]'));
  return candidates.filter((element) => isVisible(element) && !/send|submit/i.test(element.getAttribute('data-testid') || ''));
}


function readComposerAttachmentState() {
  const root = findComposerRoot();
  if (!root || root === document.body) return { known: false, count: 0 };
  const buttons = findAttachmentRemoveButtons(root);
  return { known: true, count: buttons.length };
}

async function handleComposerAttachmentsClear(payload) {
  try {
    const result = await clearComposerAttachments();
    send({ type: 'composer.attachments.cleared', commandId: payload.commandId, ...result });
  } catch (err) {
    send({ type: 'command.error', commandId: payload.commandId, message: err.message || String(err) });
  }
}

async function clearComposerAttachments() {
  const root = findComposerRoot();
  const buttons = findAttachmentRemoveButtons(root);
  let removed = 0;
  for (const button of buttons) {
    try {
      button.click();
      removed += 1;
      await delay(120);
    } catch {
      // Continue with other candidates.
    }
  }
  diagnostic('composer.attachments.clear', { removed });
  return { removed, message: removed ? '' : 'No visible composer attachment remove buttons found' };
}

function findAttachmentRemoveButtons(root) {
  const candidates = Array.from((root || document.body).querySelectorAll('button, [role="button"]'));
  return candidates.filter((element) => {
    if (!isUsableButton(element)) return false;
    const attrs = [
      element.getAttribute('aria-label'),
      element.getAttribute('title'),
      element.getAttribute('data-testid'),
      visibleText(element),
    ].filter(Boolean).join(' ');
    if (!/(remove|delete|clear|close|dismiss|attachment|file|удал|убрать|очист|закры)/i.test(attrs)) return false;
    if (/send|submit|voice|microphone|settings|share|regenerate/.test(attrs.toLowerCase())) return false;
    return true;
  });
}

    return Object.freeze({ attachFiles, handleComposerAttachmentsClear, readAttachmentUploadState, readComposerAttachmentState });
  }

  globalThis.ChatGptAttachmentCommands = Object.freeze({ createAttachmentCommands });
})();
