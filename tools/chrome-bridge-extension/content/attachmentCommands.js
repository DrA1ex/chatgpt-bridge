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
    const uploadBaselines = new WeakMap();

async function attachFiles(attachments, request, { effect, timeoutMs, beforeUpload } = {}) {
  const effectId = effect?.effectId;
  emitChatEvent(request, 'files.attach.started', { count: attachments.length, files: attachments.map(stripAttachmentContent) });
  const files = [];
  let transferredBytes = 0;
  const reportPreparation = (bytes = 0) => {
    transferredBytes += bytes;
    emitChatEvent(request, 'files.attach.preparation_progress', { effectId, transferredBytes, prepared: files.length });
  };

  for (const attachment of attachments) {
    try {
      files.push(await attachmentToFile(attachment, reportPreparation));
      reportPreparation();
      diagnostic('file.prepared', { requestId: request.requestId, id: attachment.id, fileName: attachment.name, size: attachment.size });
    } catch (err) {
      diagnostic('file.prepare_failed', { requestId: request.requestId, id: attachment.id, fileName: attachment.name, message: err.message });
      // No input events have been dispatched, even for earlier files in this batch.
      throw Object.assign(new Error(`Could not prepare ${attachment.name || 'attachment'}: ${err.message}. The prompt was not sent.`, { cause: err }), {
        code: 'ATTACHMENT_UPLOAD_FAILED',
      });
    }
  }

  beforeUpload?.();
  let input = await waitForFileInput(request, files.length);
  if (input !== findFileInput(files.length)) {
    diagnostic('file.input.rechecking', { requestId: request.requestId });
    input = await waitForFileInput(request, files.length, 2_000, { openMenu: false });
  }
  beforeUpload?.();
  const dataTransfer = new DataTransfer();
  for (const file of files) dataTransfer.items.add(file);
  const root = findComposerRoot();
  if (input !== findFileInput(files.length, root)) throw fileInputUnavailable();
  uploadBaselines.set(request, {
    labels: readComposerFileCardLabels(root),
    idle: root.getAttribute('aria-busy') !== 'true' && !visibleUploadIndicators(root).length,
    confirmedCards: false,
  });
  input.files = dataTransfer.files;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  diagnostic('file.input.changed', { requestId: request.requestId, count: files.length, names: files.map((file) => file.name) });
  emitChatEvent(request, 'files.attach.changed', { count: files.length, names: files.map((file) => file.name) });

  const idleTimeoutMs = timeoutMs ?? (Number(effect?.preconditions?.uploadWaitMs) || CONFIG.attachmentUploadTimeoutMs);
  await waitForAttachmentChips(files, request, idleTimeoutMs, effectId);
  emitChatEvent(request, 'files.attach.done', { count: files.length, names: files.map((file) => file.name) });
}

function stripAttachmentContent(attachment) {
  if (!attachment || typeof attachment !== 'object') return attachment;
  const { contentBase64, content, ...rest } = attachment;
  return rest;
}

async function attachmentToFile(attachment, reportProgress) {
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
    const blob = await fetchAttachmentBlob(attachment.url, mime, attachment.size, reportProgress);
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

async function fetchAttachmentBlob(url, mime, size, reportProgress) {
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
      reportProgress(data.byteLength);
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

async function waitForFileInput(request, fileCount, timeoutMs = 10_000, { openMenu = true } = {}) {
  const existing = findFileInput(fileCount);
  if (existing) return existing;

  if (openMenu) {
    const attachButton = findAttachButton();
    if (attachButton) {
      attachButton.click();
      diagnostic('file.attach_button.clicked', { requestId: request.requestId });
      await delay(350);
    } else {
      diagnostic('file.attach_button.not_found', { requestId: request.requestId });
    }
  }

  const started = Date.now();
  for (;;) {
    const input = findFileInput(fileCount);
    if (input) return input;
    if (Date.now() - started >= timeoutMs) throw fileInputUnavailable();
    await delay(200);
  }
}

function fileInputUnavailable() {
  return Object.assign(new Error('The active ChatGPT composer did not expose a file attachment control. The prompt was not sent.'), {
    code: 'ATTACHMENT_UPLOAD_FAILED',
  });
}

function findFileInput(fileCount, root = findComposerRoot()) {
  if (!root || root === document.body) return null;
  // The composer also mounts separate hidden camera and media inputs.
  return Array.from(root.querySelectorAll('input[type="file"]')).find(input =>
    !input.disabled && !input.getAttribute('accept')?.trim() && !input.hasAttribute('capture')
    && (fileCount === 1 || input.multiple)) || null;
}

function findAttachButton() {
  const root = findComposerRoot();
  if (!root || root === document.body) return null;
  const buttons = Array.from(root.querySelectorAll('button, [role="button"]')).filter(isUsableButton);
  return buttons.find((button) => {
    const text = [button.getAttribute('aria-label'), button.getAttribute('title'), button.getAttribute('data-testid'), button.innerText || button.textContent || ''].filter(Boolean).join(' ');
    return /attach|upload|file|add photos|paperclip|прикреп|загруз|файл|скреп/i.test(text);
  }) || null;
}

function waitForAttachmentChips(files, request, timeoutMs, effectId) {
  const clock = () => globalThis.performance?.now?.() ?? Date.now();
  const started = clock();
  const names = files.map((file) => file.name);
  return new Promise((resolve, reject) => {
    let lastProgress = '';
    let mostVisible = 0;
    let mostReady = 0;
    let highestPercent = 0;
    let sawUploadBusy = false;
    let readySince = null;
    let readyTimer = null;
    let rechecking = false;
    let confirmingAtDeadline = false;
    let settled = false;
    const observer = new MutationObserver(() => inspect());
    let timer = setTimeout(() => inspect(true), timeoutMs);
    const poll = typeof setInterval === 'function' ? setInterval(() => inspect(), 400) : null;
    observer.observe(document.body, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: [
        'aria-busy', 'aria-label', 'aria-keyshortcuts', 'data-composer-attachments',
        'aria-valuenow', 'aria-valuemax', 'aria-valuemin', 'aria-valuetext',
        'value', 'max', 'title', 'role', 'hidden', 'class', 'style', 'data-testid',
        'stroke-dasharray', 'stroke-dashoffset',
      ],
    });

    function inspect(timedOut = false) {
      if (settled) return;
      try {
        const { ready, visibleNames, fileCardLabels, readyCount, busy, error, percent } = readAttachmentUploadState(names, request);
        const visible = visibleNames.length;
        if (error) {
          diagnostic('file.upload_error', { requestId: request.requestId, message: error });
          throw Object.assign(new Error(`Attachment upload failed: ${error}`), { code: 'ATTACHMENT_UPLOAD_FAILED' });
        }
        sawUploadBusy ||= busy;
        if (!ready) {
          readySince = null;
          if (readyTimer != null) clearTimeout(readyTimer);
          readyTimer = null;
        }
        // A filename can precede progress, and the spinner can disappear between files.
        const now = clock();
        const settleMs = sawUploadBusy ? 400 : 1_500;
        if (ready) readySince ??= now;
        if (ready && now - readySince >= settleMs) {
          uploadBaselines.get(request).confirmedCards = fileCardLabels.length > 0;
          diagnostic('file.upload.complete', { requestId: request.requestId, names, fileCardLabels, elapsedMs: now - started });
          resolve();
        } else {
          if (timedOut && rechecking && (!ready || confirmingAtDeadline)) {
            throw Object.assign(new Error(`ChatGPT could not confirm the attachment upload after ${Math.ceil(timeoutMs / 1000)} seconds without progress and a final check (${visible}/${names.length} files visible). The prompt was not sent.`), {
              code: 'ATTACHMENT_UPLOAD_UNCONFIRMED',
            });
          }
          if (ready) {
            const remaining = settleMs - (now - readySince);
            if (timedOut) {
              // The last observation may be the first full receipt. Bound the
              // final confirmation even if the indicators keep flickering.
              rechecking = true;
              confirmingAtDeadline = true;
              if (readyTimer != null) clearTimeout(readyTimer);
              readyTimer = null;
              const deadline = readySince + settleMs;
              function confirmAtDeadline() {
                // Timer precision can be coarser than the readiness clock.
                // Keep the original deadline even if the UI remounts.
                const left = deadline - clock();
                if (settled) return;
                if (left > 0) timer = setTimeout(confirmAtDeadline, Math.ceil(left));
                else inspect(true);
              }
              timer = setTimeout(confirmAtDeadline, Math.ceil(remaining));
            } else if (readyTimer == null && !confirmingAtDeadline) {
              readyTimer = setTimeout(() => {
                readyTimer = null;
                inspect();
              }, remaining);
            }
            return;
          }
          if (visible > mostVisible || readyCount > mostReady || percent > highestPercent) {
            mostVisible = Math.max(mostVisible, visible);
            mostReady = Math.max(mostReady, readyCount);
            highestPercent = Math.max(highestPercent, percent);
            if (!rechecking) {
              clearTimeout(timer);
              timer = setTimeout(() => inspect(true), timeoutMs);
            }
          } else if (timedOut) {
            rechecking = true;
            diagnostic('file.upload.rechecking', { requestId: request.requestId, timeoutMs: 2_000 });
            timer = setTimeout(() => inspect(true), 2_000);
          }
          const progress = `${visible}:${readyCount}:${busy}:${percent ?? ''}`;
          if (progress !== lastProgress) {
            lastProgress = progress;
            emitChatEvent(request, 'files.attach.progress', {
              effectId, visible, ready: readyCount, total: names.length, busy,
              ...(percent != null ? { percent } : {}),
            });
          }
          return;
        }
      } catch (error) {
        reject(error);
      }
      settled = true;
      observer.disconnect();
      clearTimeout(timer);
      if (readyTimer != null) clearTimeout(readyTimer);
      if (poll != null && typeof clearInterval === 'function') clearInterval(poll);
    }
    inspect();
  });
}

function readComposerFileCardLabels(root) {
  const selector = '[data-composer-attachments] button[aria-label][aria-keyshortcuts="Alt+Enter"]';
  return Array.from(root.querySelectorAll(selector), button => isVisible(button) ? button.getAttribute('aria-label') : null).filter(Boolean);
}

function originalDuplicateName(label) {
  const dot = label.lastIndexOf('.');
  const stem = dot > 0 ? label.slice(0, dot) : label;
  const suffix = stem.match(/\([1-9]\d*\)$/);
  return suffix && stem.slice(0, suffix.index) + (dot > 0 ? label.slice(dot) : '');
}

function matchFileText(names, text) {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  return names.map(name => {
    const index = lines.indexOf(name);
    return index < 0 ? null : lines.splice(index, 1)[0];
  });
}

function matchFileCards(names, labels, baseline) {
  const previouslyVisible = baseline?.labels.slice() || [];
  const available = labels.filter(label => {
    const index = previouslyVisible.indexOf(label);
    if (index < 0) return true;
    previouslyVisible.splice(index, 1);
    return false;
  });
  // Reserve exact names before allowing ChatGPT's numbered duplicate names.
  const matched = names.map(name => {
    const index = available.indexOf(name);
    return index < 0 ? null : available.splice(index, 1)[0];
  });
  if (!baseline?.idle) return matched;

  const missing = names.filter((_name, index) => !matched[index]);
  const aliases = new Map();
  for (const label of available) {
    const original = originalDuplicateName(label);
    if (!missing.includes(original)) continue;
    if (!aliases.has(original)) aliases.set(original, []);
    aliases.get(original).push(label);
  }
  for (const [name, candidates] of aliases) {
    if (missing.filter(expected => expected === name).length !== candidates.length) continue;
    names.forEach((expected, index) => {
      if (expected === name && !matched[index]) matched[index] = candidates.shift();
    });
  }
  return matched;
}

function readAttachmentUploadState(names, request) {
  const root = findComposerRoot();
  const known = Boolean(root && root !== document.body);
  if (!known) return { known, ready: false, visibleNames: [], fileCardLabels: [], readyCount: 0, busy: false, error: '', percent: null };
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
  const fileCardLabels = readComposerFileCardLabels(root);
  const baseline = uploadBaselines.get(request);
  const matched = fileCardLabels.length || baseline?.confirmedCards
    ? matchFileCards(names, fileCardLabels, baseline)
    : matchFileText(names, text);
  const visibleNames = names.filter((_name, index) => matched[index]);
  const error = text.match(/(upload failed|failed to upload|could not upload|unsupported file|file too large|ошибка загрузки|не удалось загрузить|файл слишком большой)/i)?.[0] || '';
  const indicators = visibleUploadIndicators(root);
  const busy = root.getAttribute('aria-busy') === 'true' || indicators.length > 0;
  const ready = names.length > 0 && visibleNames.length === names.length && !busy && !error;
  const labels = indicators.map(element => element.getAttribute('aria-label') || '');
  const pendingNames = matched.filter(name => name && labels.some(label => label === name || label.endsWith(` ${name}`)));
  const namedProgress = labels.length > 0 && pendingNames.length === labels.length && !error;
  const readyCount = ready ? names.length : namedProgress ? visibleNames.length - pendingNames.length : 0;
  const percent = ready ? 100 : readUploadPercent(root, composer, indicators, names.length, readyCount);
  return { known, ready, visibleNames, fileCardLabels, readyCount, busy, error, percent,
    confirmedFromUploadBaseline: Boolean(ready && baseline?.confirmedCards && fileCardLabels.length) };
}

function readUploadPercent(root, composer, indicators, total, readyCount) {
  const values = [];
  const seen = new Set();
  const pushFrom = (element) => {
    if (!element || seen.has(element) || (composer && composer.contains(element))) return;
    seen.add(element);
    const pct = extractElementPercent(element);
    if (pct != null) values.push(pct);
  };
  for (const indicator of indicators) {
    let found = extractElementPercent(indicator);
    if (found == null) {
      for (let parent = indicator.parentElement, depth = 0; parent && parent !== root && depth < 3; parent = parent.parentElement, depth += 1) {
        if (composer && composer.contains(parent)) break;
        found = extractElementPercent(parent);
        if (found != null) break;
      }
    }
    if (found != null) values.push(found);
  }
  if (!values.length) {
    const extra = root.querySelectorAll('[aria-valuenow], progress, [title*="%"], [aria-label*="%"], [aria-valuetext*="%"]');
    for (const element of extra) {
      if (isVisible(element)) pushFrom(element);
    }
  }
  if (!values.length) return null;
  if (total <= 1) return Math.max(0, Math.min(99, Math.round(values[0])));
  const pendingSlots = Math.max(1, total - readyCount);
  const active = values.slice(0, pendingSlots);
  const totalPct = readyCount * 100 + active.reduce((sum, v) => sum + v, 0);
  return Math.max(0, Math.min(99, Math.round(totalPct / total)));
}

function extractElementPercent(element) {
  if (!element || typeof element.getAttribute !== 'function') return null;
  const nowAttr = element.getAttribute('aria-valuenow');
  if (nowAttr != null && nowAttr !== '') {
    const now = Number(nowAttr);
    const min = Number(element.getAttribute('aria-valuemin') || 0);
    const max = Number(element.getAttribute('aria-valuemax') || 100);
    if (Number.isFinite(now) && Number.isFinite(min) && Number.isFinite(max) && max > min) {
      return Math.max(0, Math.min(100, ((now - min) / (max - min)) * 100));
    }
  }
  if (element.tagName === 'PROGRESS') {
    const value = Number(element.value ?? element.getAttribute('value'));
    const max = Number(element.max || element.getAttribute('max') || 100);
    if (Number.isFinite(value) && Number.isFinite(max) && max > 0) {
      return Math.max(0, Math.min(100, (value / max) * 100));
    }
  }
  for (const attr of ['aria-valuetext', 'title', 'aria-label', 'data-progress', 'data-percent']) {
    const raw = element.getAttribute(attr);
    const parsed = parsePercentText(raw, attr.startsWith('data-'));
    if (parsed != null) return parsed;
  }
  const ownText = visibleText(element);
  const textPct = parsePercentText(ownText, false);
  if (textPct != null) return textPct;

  const svgPct = extractSvgCirclePercent(element);
  if (svgPct != null) return svgPct;

  const widthMatch = String(element.style?.width || '').match(/^(\d{1,3}(?:\.\d+)?)%$/);
  if (widthMatch && /progressbar|progress|upload/i.test(`${element.getAttribute('role') || ''} ${element.getAttribute('data-testid') || ''} ${element.className || ''}`)) {
    const pct = Number(widthMatch[1]);
    if (pct >= 0 && pct <= 100) return pct;
  }
  const scaleMatch = String(element.style?.transform || '').match(/scaleX\(\s*([0-9]*\.?[0-9]+)\s*\)/i);
  if (scaleMatch) {
    const f = Number(scaleMatch[1]);
    if (Number.isFinite(f) && f >= 0 && f <= 1) return f * 100;
  }
  return null;
}

function parsePercentText(raw, allowBareNumber) {
  if (raw == null || raw === '') return null;
  const text = String(raw).trim();
  const pctMatch = text.match(/\b(\d{1,3}(?:\.\d+)?)\s*%/);
  if (pctMatch) {
    const n = Number(pctMatch[1]);
    if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
  }
  if (allowBareNumber && /^\d{1,3}(?:\.\d+)?$/.test(text)) {
    const n = Number(text);
    if (Number.isFinite(n) && n >= 0 && n <= 100) return n;
  }
  return null;
}

function extractSvgCirclePercent(element) {
  const circles = element.tagName?.toLowerCase() === 'circle'
    ? [element]
    : typeof element.querySelectorAll === 'function' ? Array.from(element.querySelectorAll('circle')) : [];
  for (const circle of circles) {
    const dashArrayRaw = circle.style?.strokeDasharray || circle.getAttribute('stroke-dasharray') || '';
    const dashOffsetRaw = circle.style?.strokeDashoffset || circle.getAttribute('stroke-dashoffset') || '';
    const dashNums = String(dashArrayRaw).match(/\d+(?:\.\d+)?/g)?.map(Number).filter(Number.isFinite) || [];
    if (!dashNums.length) continue;
    if (dashOffsetRaw !== '') {
      const offset = Number(String(dashOffsetRaw).replace(/px$/i, '').trim());
      const circumference = dashNums[0];
      if (Number.isFinite(offset) && circumference > 0 && offset >= 0 && offset <= circumference * 1.05) {
        return Math.max(0, Math.min(100, (1 - offset / circumference) * 100));
      }
    } else if (dashNums.length >= 2 && dashNums[1] > 0 && dashNums[0] <= dashNums[1]) {
      return Math.max(0, Math.min(100, (dashNums[0] / dashNums[1]) * 100));
    }
  }
  return null;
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
