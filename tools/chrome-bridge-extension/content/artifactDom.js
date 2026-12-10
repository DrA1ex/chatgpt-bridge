// Assistant-turn artifact discovery and metadata normalization.
// Loaded as a classic MV3 content script before content.js.
(() => {
  'use strict';

  function createArtifactDom(deps = {}) {
    const {
      DOM_PARSER,
      actionSelectorHint,
      diagnostic,
      guessMime,
      guessNameFromUrl,
      isUsableButton,
      isVisible,
      normalizeText,
      simpleHash,
      visibleText,
    } = deps;

    if (typeof isUsableButton !== 'function') {
      throw new TypeError('ChatGptArtifactDom requires isUsableButton(deps)');
    }

    const turnDom = globalThis.ChatGptTurnDom.createTurnDom();
    const imageDiagnosticStates = new Map();
    const MAX_IMAGE_DIAGNOSTIC_STATES = 512;

    function reportImageDiagnostic(name, identity, state, details) {
      if (typeof diagnostic !== 'function') return;
      const key = `${name}:${identity}`;
      if (imageDiagnosticStates.get(key) === state) return;
      imageDiagnosticStates.set(key, state);
      while (imageDiagnosticStates.size > MAX_IMAGE_DIAGNOSTIC_STATES) {
        imageDiagnosticStates.delete(imageDiagnosticStates.keys().next().value);
      }
      diagnostic(name, details);
    }

function isZipLikeLabel(text = '') {
  return /\.zip(?:\b|$)|application\/zip|zip archive|архив zip/i.test(String(text || ''));
}

function hasStrictArtifactIntent(text = '') {
  const value = String(text || '');
  return isZipLikeLabel(value) || /download|скачать|export|artifact|canvas|sandbox:|archive file|download file|save (?:file|artifact|archive)|сохранить (?:файл|архив)|выгрузить (?:файл|архив)/i.test(value);
}

function looksLikeThinkingProgressText(text = '') {
  const value = String(text || '');
  return /thinking|think|reasoning|thought|думаю|размыш|inspect|list|read|scan|upload|prepare|analyz|смотрю|читаю|провер|анализ/i.test(value);
}

const ARTIFACT_ACTION_SELECTOR = 'button, [role="button"], a[href], [role="link"][aria-label]';
const FILE_PREVIEW_LABEL = /^(?:(?:open (?:the )?)?file preview(?: (?:for|of))?|открыть предпросмотр файла)\s+/i;
const FILE_DOWNLOAD_LABEL = /^(?:download|скачать)\s+/i;
const RESOURCE_ROW_SELECTOR = '[class~="group/resource-row"]';

function resourceRowDownloadName(element, scope, preview = null) {
  if (!element.matches?.('button[aria-label]')
    || !/^(?:download file|скачать файл)$/i.test((element.getAttribute('aria-label') || '').trim())) return '';
  const row = element.closest?.(RESOURCE_ROW_SELECTOR);
  if (!row || !scope.contains?.(row) || !isVisible(row)) return '';
  const name = row.querySelector?.('[title]')?.getAttribute('title')?.trim() || '';
  const hasMatchingPreview = Array.from(row.querySelectorAll('button[aria-label]')).some((button) => {
    const label = button.getAttribute('aria-label') || '';
    return (!preview || button === preview) && isVisible(button)
      && FILE_PREVIEW_LABEL.test(label) && label.replace(FILE_PREVIEW_LABEL, '').trim() === name;
  });
  return hasMatchingPreview ? name : '';
}

function collectArtifactsForAssistantNode(node, meta = {}) {
  const scopes = [];
  const addScope = (scope) => {
    if (!scope || scopes.includes(scope)) return;
    scopes.push(scope);
  };
  addScope(node);
  addScope(meta.finalNode);
  const containingTurn = turnDom.owner(node);
  addScope(containingTurn);
  const effectiveMeta = {
    ...meta,
    turnKey: meta.turnKey || turnDom.key(containingTurn || node),
  };
  // Output files can be children of the final Markdown node or sibling tool
  // result blocks, but the scan must remain inside the owning assistant turn.
  const artifacts = mergeArtifacts(...scopes.map((scope) => collectArtifactsFromNode(scope, effectiveMeta)));
  const inlineDownloads = new Set(artifacts.filter(artifact => artifact.actionRole === 'link' && artifact.phase === 'READY')
    .map(artifact => artifact.name));
  // The download link inside the answer and its companion preview card
  // expose the same file. Keep preview-only files when there is no link.
  return artifacts.filter(artifact => !(artifact.nativeResourceRow || FILE_PREVIEW_LABEL.test(artifact.actionAriaLabel))
    || !inlineDownloads.has(artifact.name));
}

function artifactPhaseRank(phase = '') {
  return ({ FAILED: 4, READY: 3, GENERATING: 2, UPLOADING: 1 }[String(phase || '').toUpperCase()] || 0);
}

function mergeArtifactRecords(left, right) {
  if (!left) return right;
  if (!right) return left;
  const preferred = artifactPhaseRank(right.phase) >= artifactPhaseRank(left.phase) ? right : left;
  const fallback = preferred === right ? left : right;
  return {
    ...fallback,
    ...preferred,
    url: preferred.url || fallback.url || '',
    downloadUrl: preferred.downloadUrl || fallback.downloadUrl || '',
    src: preferred.src || fallback.src || '',
    selectorHint: preferred.selectorHint || fallback.selectorHint || '',
    actionLabel: preferred.actionLabel || fallback.actionLabel || '',
    downloadable: Boolean(preferred.downloadable || fallback.downloadable),
    downloadActionPresent: Boolean(preferred.downloadActionPresent || fallback.downloadActionPresent),
    rawAttributes: { ...(fallback.rawAttributes || {}), ...(preferred.rawAttributes || {}) },
  };
}

function mergeArtifacts(...lists) {
  const byKey = new Map();
  for (const artifact of lists.flat().filter(Boolean)) {
    const key = artifact.id || artifact.downloadUrl || artifact.url || artifact.src || [artifact.kind, artifact.name, artifact.blockStart, artifact.blockEnd, artifact.actionLabel].filter(Boolean).join('|');
    if (!key) continue;
    byKey.set(key, mergeArtifactRecords(byKey.get(key), artifact));
  }
  return [...byKey.values()];
}

function queryAllWithSelf(root, selector) {
  if (!root?.querySelectorAll) return [];
  const result = [];
  try {
    if (root.matches?.(selector)) result.push(root);
    result.push(...Array.from(root.querySelectorAll(selector)));
  } catch {
    // Ignore selector incompatibilities in older Chromium builds.
  }
  return result;
}

function elementDescriptor(element) {
  if (!element) return '';
  const own = [
    visibleText(element),
    element.getAttribute?.('aria-label'),
    element.getAttribute?.('title'),
    element.getAttribute?.('data-testid'),
    element.getAttribute?.('download'),
    element.getAttribute?.('href'),
    element.getAttribute?.('class'),
    element.getAttribute?.('data-state'),
    element.getAttribute?.('aria-busy'),
  ];
  const descendants = Array.from(element.querySelectorAll?.('[aria-label], [title], [data-testid], [data-state], [aria-busy], a[href], [download]') || [])
    .slice(0, 24)
    .flatMap((child) => [child.getAttribute('aria-label'), child.getAttribute('title'), child.getAttribute('data-testid'), child.getAttribute('data-state'), child.getAttribute('aria-busy'), child.getAttribute('download'), child.getAttribute('href')]);
  return normalizeText([...own, ...descendants].filter(Boolean).join(' '));
}

function artifactActionSignal(element) {
  if (!element) return '';
  return normalizeText([
    visibleText(element),
    element.getAttribute?.('aria-label'),
    element.getAttribute?.('title'),
    element.getAttribute?.('data-testid'),
    element.getAttribute?.('download'),
    element.getAttribute?.('href'),
    element.getAttribute?.('data-state'),
    element.getAttribute?.('aria-busy'),
  ].filter(Boolean).join(' '));
}

function isBrowserOnlyArtifactUrl(url = '') {
  const value = String(url || '');
  return /^sandbox:/i.test(value) || /^filesystem:/i.test(value) || /\/mnt\/data\//i.test(value);
}

function isCurrentPageNavigationUrl(url = '') {
  const value = String(url || '').trim();
  if (!value || /^(?:blob|data|sandbox|filesystem):/i.test(value)) return false;
  try {
    const currentHref = String(globalThis.location?.href || '');
    if (!currentHref) return false;
    const current = new URL(currentHref);
    const candidate = new URL(value, current);
    return candidate.origin === current.origin
      && candidate.pathname === current.pathname
      && candidate.search === current.search;
  } catch {
    return false;
  }
}

function hasIntrinsicArtifactEvidence(element) {
  if (!element) return false;
  const href = element.href || element.getAttribute?.('href') || '';
  const download = element.getAttribute?.('download') || '';
  const signal = artifactActionSignal(element);
  const directNames = typeof DOM_PARSER.extractFileLikeNames === 'function'
    ? DOM_PARSER.extractFileLikeNames(signal)
    : [DOM_PARSER.extractFileLikeName(signal)].filter(Boolean);
  const stableArtifactContainer = element.closest?.('[data-testid*="artifact" i], [data-testid*="file" i]');
  return Boolean(
    download
    || stableArtifactContainer
    || directNames.length
    || hasStrictArtifactIntent(signal)
    || isBrowserOnlyArtifactUrl(href)
    || /\/(?:download|files?|artifacts?)(?:\/|\?|$)/i.test(href)
  );
}

function isExcludedArtifactAction(element) {
  if (!element) return true;
  if (element.tagName?.toLowerCase() === 'a') {
    const href = element.getAttribute?.('href') || '';
    if (href && isChatGptLibraryPage(href)) return true;
  }
  const signal = artifactActionSignal(element);
  const role = element.getAttribute?.('role');
  const label = element.getAttribute?.('aria-label') || '';
  if (role === 'link' && element.tagName?.toLowerCase() !== 'a') {
    const fileLabel = label.replace(FILE_DOWNLOAD_LABEL, '');
    const namedOpen = element.closest?.('[data-response-body]') && DOM_PARSER.namedGeneratedFileOpen?.(label);
    if (!namedOpen && (fileLabel === label || !DOM_PARSER.extractFileLikeName(fileLabel))) return true;
  }
  // Input-file reference pills in assistant text open a tooltip and have
  // only the file label. They cannot provide an output download.
  if (role === 'button' && element.tagName?.toLowerCase() === 'span' && !hasStrictArtifactIntent(signal)
    && !element.closest?.('[data-testid*="artifact" i], [data-testid*="file" i]')) return true;
  if (/copy|копировать|citation|цитирование кода|share|поделиться|regenerate|повторить ответ/i.test(signal)) return true;
  if (element.closest?.('[data-testid="webpage-citation-pill"], [data-testid="copy-turn-action-button"], [data-testid*="turn-action" i], [role="group"][aria-label*="action" i]')) return true;
  // Reasoning rows can mention filenames and archives in prose while exposing
  // unrelated controls such as "Respond now". Ambient reasoning text is not
  // artifact identity; accept controls in that subtree only when the control
  // itself or a stable file/artifact container supplies materializable evidence.
  if (element.closest?.('[data-testid^="cot-v5-"]') && !hasIntrinsicArtifactEvidence(element)) return true;
  return false;
}

function isChatGptLibraryPage(href) {
  try {
    const url = new URL(href, 'https://chatgpt.com');
    return url.protocol === 'https:' && ['chatgpt.com', 'chat.openai.com'].includes(url.hostname)
      && /^\/(?:library|space)(?:\/|$)/.test(url.pathname);
  } catch {
    return false;
  }
}

function artifactBlockElement(element, root) {
  if (!element) return null;
  const stable = element.closest?.(`[data-start][data-end], [data-testid*="artifact" i], [data-testid*="file" i], ${RESOURCE_ROW_SELECTOR}`);
  if (stable && (!root?.contains || root.contains(stable))) return stable;
  const semantic = element.closest?.('p, li, figure');
  if (semantic && (!root?.contains || root.contains(semantic))) return semantic;
  return element.parentElement && (!root?.contains || root.contains(element.parentElement)) ? element.parentElement : element;
}

function artifactLocatorMeta(element, root) {
  const block = artifactBlockElement(element, root);
  const actions = block ? queryAllWithSelf(block, ARTIFACT_ACTION_SELECTOR) : [];
  return {
    blockStart: block?.getAttribute?.('data-start') || '',
    blockEnd: block?.getAttribute?.('data-end') || '',
    blockTestId: block?.getAttribute?.('data-testid') || '',
    blockText: normalizeText(visibleText(block)).slice(0, 500),
    actionOrdinal: Math.max(0, actions.indexOf(element)),
    actionTag: element?.tagName?.toLowerCase?.() || '',
    actionRole: element?.getAttribute?.('role') || '',
    actionTestId: element?.getAttribute?.('data-testid') || '',
    actionAriaLabel: element?.getAttribute?.('aria-label') || '',
  };
}

function artifactFileName(element, root, url = '') {
  const namesFrom = (value) => {
    if (!value) return [];
    if (typeof DOM_PARSER.extractFileLikeNames === 'function') return DOM_PARSER.extractFileLikeNames(value);
    const one = DOM_PARSER.extractFileLikeName(value);
    return one ? [one] : [];
  };
  const directSignals = [
    element?.getAttribute?.('download'),
    element?.getAttribute?.('aria-label'),
    element?.getAttribute?.('title'),
    visibleText(element),
    guessNameFromUrl(url),
    element?.closest?.(RESOURCE_ROW_SELECTOR)?.querySelector?.('[title]')?.getAttribute('title'),
  ].filter(Boolean);
  for (const signal of directSignals) {
    const direct = namesFrom(signal.replace(FILE_PREVIEW_LABEL, ''));
    if (direct.length === 1) return direct[0];
    const directZip = direct.find((name) => /\.zip$/i.test(name));
    if (directZip) return directZip;
  }

  const block = artifactBlockElement(element, root);
  const nearby = [];
  if (element?.previousElementSibling) nearby.push(element.previousElementSibling);
  if (element?.nextElementSibling) nearby.push(element.nextElementSibling);
  const parentChildren = Array.from(element?.parentElement?.children || []);
  const ownIndex = parentChildren.indexOf(element);
  if (ownIndex >= 0) {
    for (const distance of [1, 2]) {
      if (parentChildren[ownIndex - distance]) nearby.push(parentChildren[ownIndex - distance]);
      if (parentChildren[ownIndex + distance]) nearby.push(parentChildren[ownIndex + distance]);
    }
  }
  for (const candidateNode of nearby) {
    const candidates = namesFrom(visibleText(candidateNode));
    if (candidates.length === 1) return candidates[0];
  }

  const blockCandidates = namesFrom(visibleText(block));
  if (blockCandidates.length === 1) return blockCandidates[0];
  if (blockCandidates.length > 1) {
    const actionSignal = artifactActionSignal(element);
    const zipCandidate = blockCandidates.find((name) => /\.zip$/i.test(name));
    if (zipCandidate && /zip|archive|архив|bundle|download|скачать/i.test(actionSignal)) return zipCandidate;
  }
  return guessNameFromUrl(url) || '';
}

function generatedImageEvidence(image, src = '') {
  if (!image) return { generated: false, signal: '', container: null };
  const container = image.closest?.([
    '[data-testid*="generated-image" i]',
    '[data-testid*="imagegen" i]',
    '[data-testid*="image-gen" i]',
    '[data-testid*="image-generation" i]',
    '[class*="imagegen-image" i]',
  ].join(', ')) || null;
  const signal = normalizeText([
    image.getAttribute?.('alt'),
    image.getAttribute?.('aria-label'),
    image.getAttribute?.('title'),
    image.getAttribute?.('data-testid'),
    image.getAttribute?.('class'),
    container?.getAttribute?.('data-testid'),
    container?.getAttribute?.('aria-label'),
    container?.getAttribute?.('title'),
  ].filter(Boolean).join(' '));
  const explicit = Boolean(container)
    || /generated[\s_-]*image|image[\s_-]*(?:gen|generation)|imagegen|dall[\s_-]*e/i.test(signal);
  const estuary = /\/backend-api\/estuary\/content(?:\/|\?|$)/i.test(String(src || ''));
  return { generated: explicit || estuary, signal, container, estuary };
}

function generatedImageReady(image, evidence = {}) {
  if (!image || !isVisible(image)) return false;
  if (image.getAttribute?.('aria-busy') === 'true') return false;
  const busyRoot = image.closest?.('[aria-busy="true"], [role="progressbar"], [data-state="loading"], [data-state="running"], [data-state="generating"], [data-state="pending"]');
  if (busyRoot && busyRoot !== evidence.container) return false;
  if (evidence.container?.matches?.('[aria-busy="true"], [data-state="loading"], [data-state="running"], [data-state="generating"], [data-state="pending"]')) return false;
  // Historical multi-image turns leave unselected Estuary images lazy. Their
  // signed source is already materializable even though Chromium has not loaded
  // the <img>, so publishing must not depend on image.complete/naturalWidth.
  if (!evidence.estuary && typeof image.complete === 'boolean' && !image.complete) return false;
  if (!evidence.estuary && typeof image.naturalWidth === 'number' && image.naturalWidth === 0 && image.complete) return false;
  const rect = image.getBoundingClientRect?.() || { width: 0, height: 0 };
  return Math.max(Number(rect.width) || 0, Number(rect.height) || 0) >= 40;
}

function generatedImageSourceKey(src = '') {
  if (!/\/backend-api\/estuary\/content(?:\/|\?|$)/i.test(String(src || ''))) return '';
  try {
    const parsed = new URL(String(src), globalThis.location?.href || 'https://chatgpt.com/');
    const contentId = parsed.searchParams.get('id') || parsed.searchParams.get('file_id') || parsed.pathname.match(/\/content\/([^/?#]+)/i)?.[1] || '';
    return contentId ? `estuary:${contentId}` : '';
  } catch {
    return '';
  }
}

function generatedImageSource(image) {
  const direct = image?.currentSrc
    || image?.getAttribute?.('src')
    || image?.getAttribute?.('data-src')
    || image?.src
    || '';
  if (direct) return String(direct);
  const srcset = image?.getAttribute?.('srcset') || image?.getAttribute?.('data-srcset') || '';
  return String(srcset).split(',')[0]?.trim().split(/\s+/)[0] || '';
}

function generatedImageMime(image, src = '') {
  const declared = [
    image?.getAttribute?.('data-mime'),
    image?.getAttribute?.('data-mime-type'),
    image?.getAttribute?.('type'),
  ].find((value) => /^image\//i.test(String(value || '')));
  if (declared) return String(declared);
  const guessed = guessMime('', src);
  return /^image\//i.test(String(guessed || '')) ? guessed : 'image/*';
}

function generatedImageSize(image) {
  const value = Number(image?.getAttribute?.('data-size') || image?.getAttribute?.('data-file-size') || 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function artifactState(element, root, extra = {}) {
  const block = artifactBlockElement(element, root);
  const busy = element?.getAttribute?.('aria-busy') === 'true' || block?.getAttribute?.('aria-busy') === 'true';
  const progressVisible = Boolean(block?.querySelector?.('[role="progressbar"], [aria-busy="true"]'));
  const disabled = Boolean(element?.disabled || element?.getAttribute?.('aria-disabled') === 'true');
  const state = [element?.getAttribute?.('data-state'), block?.getAttribute?.('data-state')].filter(Boolean).join(' ');
  const isDedicatedCard = Boolean(block?.matches?.(`[data-testid*="artifact" i], [data-testid*="file" i], ${RESOURCE_ROW_SELECTOR}`));
  const ownSignal = artifactActionSignal(element);
  const blockText = visibleText(block);
  // Ambient prose around an inline download link (e.g. "0 errors, pending next phase")
  // must not demote a ready download control to FAILED or GENERATING.
  const phaseText = isDedicatedCard || (!extra.downloadable && !extra.downloadActionPresent && !extra.href)
    ? normalizeText(`${ownSignal} ${blockText}`)
    : ownSignal;
  const phase = DOM_PARSER.classifyArtifactPhase({
    state,
    text: phaseText,
    busy,
    progressVisible,
    disabled,
    failed: Boolean(extra.failed),
    downloadable: Boolean(extra.downloadable),
    downloadActionPresent: Boolean(extra.downloadActionPresent),
    href: extra.href || '',
  });
  return { phase, state, busy, progressVisible, disabled, text: normalizeText(`${ownSignal} ${blockText}`) };
}

function collectArtifactsFromNode(node, meta = {}) {
  const artifacts = [];
  if (!node?.querySelectorAll) return artifacts;
  const fileAnchors = new Set();

  const push = (artifact) => {
    const url = artifact.downloadUrl || artifact.url || artifact.src || '';
    const locator = artifact.locator || artifactLocatorMeta(artifact.element || null, node);
    const selectorHint = artifact.selectorHint || actionSelectorHint(artifact.element || null);
    const fileName = artifact.fileName || artifactFileName(artifact.element || null, node, url);
    const name = normalizeText(fileName || artifact.name || artifact.title || artifact.text || guessNameFromUrl(url) || artifact.kind || 'artifact');
    const stateInfo = artifact.stateInfo || artifactState(artifact.element || null, node, {
      downloadable: artifact.downloadable,
      downloadActionPresent: artifact.downloadActionPresent,
      href: url,
      failed: artifact.failed,
    });
    const sourceTurnKey = artifact.sourceTurnKey || meta.turnKey || '';
    const structuralOrdinal = artifact.stableKey ? '' : (artifact.groupOrdinal ?? locator.actionOrdinal);
    const roleIdentity = locator.actionRole === 'link' ? 'link' : '';
    const identity = artifact.stableKey
      ? [sourceTurnKey, artifact.stableKey].join('|')
      : [sourceTurnKey, name, locator.blockStart, locator.blockEnd, locator.blockTestId, structuralOrdinal, url && !name ? url : '']
        .concat(roleIdentity ? [roleIdentity] : []).join('|');
    const id = artifact.id || `artifact_${simpleHash(identity)}`;
    const { element, locator: ignoredLocator, stateInfo: ignoredState, ...publicArtifact } = artifact;
    const record = {
      id,
      name,
      fileName: name,
      extension: name.includes('.') ? name.split('.').pop().toLowerCase() : '',
      mime: artifact.mime || guessMime(name, url),
      sourceTurnKey: artifact.sourceTurnKey || meta.turnKey || '',
      sourceTurnIndex: artifact.sourceTurnIndex ?? meta.turnIndex ?? -1,
      sourceCandidateIndex: artifact.sourceCandidateIndex ?? meta.candidateIndex ?? 0,
      selectorHint,
      phase: artifact.phase || stateInfo.phase,
      state: artifact.state || stateInfo.state || '',
      progressText: artifact.progressText || (stateInfo.phase === 'GENERATING' ? stateInfo.text.slice(0, 300) : ''),
      errorText: artifact.errorText || (stateInfo.phase === 'FAILED' ? stateInfo.text.slice(0, 300) : ''),
      downloadable: Boolean(artifact.downloadable || url || artifact.downloadActionPresent),
      downloadActionPresent: Boolean(artifact.downloadActionPresent),
      urlMayExpire: Boolean(url && (/^blob:|^data:|^sandbox:|token=|signature=/i.test(url))),
      blockStart: locator.blockStart,
      blockEnd: locator.blockEnd,
      blockTestId: locator.blockTestId,
      blockText: locator.blockText,
      actionOrdinal: locator.actionOrdinal,
      actionTag: locator.actionTag,
      actionRole: locator.actionRole,
      actionTestId: locator.actionTestId,
      actionAriaLabel: locator.actionAriaLabel,
      rawAttributes: {
        href: artifact.element?.getAttribute?.('href') || '',
        download: artifact.element?.getAttribute?.('download') || '',
        ariaLabel: artifact.element?.getAttribute?.('aria-label') || '',
        testId: artifact.element?.getAttribute?.('data-testid') || '',
        state: artifact.element?.getAttribute?.('data-state') || '',
        busy: artifact.element?.getAttribute?.('aria-busy') || '',
      },
      ...publicArtifact,
    };
    const existingIndex = artifacts.findIndex((item) => item.id === id);
    if (existingIndex >= 0) {
      artifacts[existingIndex] = mergeArtifactRecords(artifacts[existingIndex], record);
      return artifacts[existingIndex];
    }
    artifacts.push(record);
    return record;
  };

  for (const anchor of queryAllWithSelf(node, 'a[href]')) {
    if (!isVisible(anchor) || isExcludedArtifactAction(anchor)) continue;
    const rawHref = anchor.getAttribute('href') || '';
    const href = anchor.href || rawHref;
    const download = anchor.getAttribute('download') || '';
    const stableArtifactContainer = anchor.closest?.('[data-testid*="artifact" i], [data-testid*="file" i], [download]');
    if ((!rawHref || isCurrentPageNavigationUrl(href))
      && !download
      && !stableArtifactContainer
      && !isBrowserOnlyArtifactUrl(rawHref)) continue;
    if (isCurrentPageNavigationUrl(href)) continue;
    const text = visibleText(anchor);
    const descriptor = elementDescriptor(anchor);
    const fileName = artifactFileName(anchor, node, href);
    const inFileCard = Boolean(anchor.closest?.('[data-testid*="file" i], [data-testid*="artifact" i], [download]'));
    const looksDownload = Boolean(
      download
      || href.startsWith('blob:')
      || href.startsWith('data:')
      || isBrowserOnlyArtifactUrl(href)
      || /\/(?:download|files?|artifacts?)(?:\/|\?|$)/i.test(href)
      || hasStrictArtifactIntent(`${download} ${text} ${descriptor}`)
      || (inFileCard && fileName)
    );
    if (!looksDownload) continue;
    fileAnchors.add(anchor);
    push({
      kind: isBrowserOnlyArtifactUrl(href) ? 'action' : 'file',
      url: href,
      downloadUrl: href,
      name: fileName || download || text || guessNameFromUrl(href),
      text,
      actionLabel: text || download || descriptor,
      downloadable: true,
      downloadActionPresent: true,
      element: anchor,
    });
  }

  // Lazy historical outputs can expose currentSrc/srcset/data-src before React
  // writes a literal src attribute, so the selector itself must not require it.
  const imageCandidates = queryAllWithSelf(node, 'img');
  let generatedImageOrdinal = 0;
  let generatedContainerOrdinal = 0;
  const generatedContainerOrdinals = new WeakMap();
  for (const image of imageCandidates) {
    const src = generatedImageSource(image);
    if (!src || /^data:image\/svg/i.test(src) || image.getAttribute?.('aria-hidden') === 'true') continue;
    const evidence = generatedImageEvidence(image, src);
    if (!evidence.generated) continue;
    const alt = normalizeText(image.getAttribute('alt') || image.getAttribute('aria-label') || '');
    const ready = generatedImageReady(image, evidence);
    const sourceKind = /\/backend-api\/estuary\/content(?:\/|\?|$)/i.test(src) ? 'estuary' : 'generated-image-ui';
    const sourceIdentity = generatedImageSourceKey(src) || `source:${simpleHash(src)}`;
    const diagnosticIdentity = `${meta.turnKey || ''}|${sourceIdentity}`;
    reportImageDiagnostic('image.candidate.observed', diagnosticIdentity, [ready, Boolean(evidence.signal), sourceKind].join('|'), {
      sourceTurnKey: meta.turnKey || '',
      ordinal: generatedImageOrdinal,
      ready,
      hasExplicitSignal: Boolean(evidence.signal),
      sourceKind,
    });
    if (!ready) continue;
    const rect = image.getBoundingClientRect?.() || { width: 0, height: 0 };
    const stableContainer = evidence.container || image.closest?.('[id^="image-"]') || null;
    // ChatGPT renders the selected output both full-size and in its picker, and
    // may reuse container ids across picker entries. Estuary content identity
    // distinguishes real variants while collapsing those presentation copies.
    let stableKey = generatedImageSourceKey(src) || stableContainer?.getAttribute?.('id') || '';
    if (!stableKey && stableContainer) {
      if (!generatedContainerOrdinals.has(stableContainer)) {
        generatedContainerOrdinals.set(stableContainer, generatedContainerOrdinal++);
      }
      const containerSignal = stableContainer.getAttribute?.('data-testid') || 'generated-image-container';
      stableKey = `${containerSignal}:${generatedContainerOrdinals.get(stableContainer)}`;
    }
    if (!stableKey) stableKey = `generated-image-${generatedImageOrdinal}`;
    const artifact = push({
      kind: 'image',
      src,
      url: src,
      downloadUrl: src,
      name: DOM_PARSER.extractFileLikeName(alt) || alt || guessNameFromUrl(src) || 'generated-image',
      mime: generatedImageMime(image, src),
      size: generatedImageSize(image),
      width: Math.round(Number(image.naturalWidth) || Number(image.getAttribute?.('width')) || Number(rect.width) || 0),
      height: Math.round(Number(image.naturalHeight) || Number(image.getAttribute?.('height')) || Number(rect.height) || 0),
      stableKey,
      groupOrdinal: generatedImageOrdinal,
      downloadable: true,
      downloadActionPresent: false,
      generatedImage: true,
      element: image,
    });
    if (artifact) {
      reportImageDiagnostic('image.artifact.registered', artifact.id, [
        artifact.name,
        artifact.mime,
        artifact.size || 0,
        artifact.sourceTurnKey || meta.turnKey || '',
      ].join('|'), {
        artifactId: artifact.id,
        name: artifact.name,
        mime: artifact.mime,
        size: artifact.size || 0,
        sourceTurnKey: artifact.sourceTurnKey || meta.turnKey || '',
        ordinal: generatedImageOrdinal,
      });
    }
    generatedImageOrdinal += 1;
  }

  const actionElements = queryAllWithSelf(node, ARTIFACT_ACTION_SELECTOR);
  for (const action of actionElements) {
    if (!isVisible(action) || isExcludedArtifactAction(action)) continue;
    const label = artifactActionSignal(action);
    const actionHref = action.href || action.getAttribute?.('href') || '';
    const actionTag = action.tagName?.toLowerCase?.() || '';
    // Both streaming placeholders and ordinary navigation links lack the
    // download evidence required by the anchor scan above.
    if (actionTag === 'a' && !fileAnchors.has(action)) continue;
    const fileName = artifactFileName(action, node, isCurrentPageNavigationUrl(actionHref) ? '' : actionHref);
    const generatedFileOpen = Boolean(action.getAttribute?.('role') === 'link' && action.closest?.('[data-response-body]')
      && DOM_PARSER.namedGeneratedFileOpen?.(action.getAttribute('aria-label')));
    const strictIntent = hasStrictArtifactIntent(label);
    if (!strictIntent && !fileName) continue;
    if (!fileName && looksLikeThinkingProgressText(label)) continue;
    const stateInfo = artifactState(action, node, { downloadActionPresent: true, downloadable: isUsableButton(action) });
    const nativeResourceRow = Boolean(action.closest?.(RESOURCE_ROW_SELECTOR));
    push({
      kind: /canvas/i.test(label) ? 'canvas' : 'action',
      name: fileName || label || 'artifact action',
      text: label,
      actionLabel: label || fileName,
      phase: stateInfo.phase,
      downloadable: stateInfo.phase === 'READY' && isUsableButton(action),
      downloadActionPresent: true,
      ...(generatedFileOpen ? { generatedFileOpen } : {}),
      ...(nativeResourceRow ? { nativeResourceRow } : {}),
      stateInfo,
      element: action,
    });
  }

  const stateElements = queryAllWithSelf(node, '[aria-busy="true"], [role="progressbar"], [data-state]');
  for (const element of stateElements) {
    if (!isVisible(element) || isExcludedArtifactAction(element)) continue;
    const lifecycleObserved = DOM_PARSER.isArtifactLifecycleStateDescriptor({
      ariaBusy: element.getAttribute?.('aria-busy') || '',
      role: element.getAttribute?.('role') || '',
      dataState: element.getAttribute?.('data-state') || '',
      testId: element.getAttribute?.('data-testid') || '',
      className: element.getAttribute?.('class') || '',
      tagName: element.tagName || '',
      ownText: visibleText(element),
    });
    if (!lifecycleObserved) continue;
    const fileName = artifactFileName(element, node, '');
    if (!fileName) continue;
    const stateInfo = artifactState(element, node, {});
    if (!['GENERATING', 'FAILED'].includes(stateInfo.phase)) continue;
    push({
      kind: 'file',
      name: fileName,
      text: stateInfo.text,
      phase: stateInfo.phase,
      downloadable: false,
      downloadActionPresent: false,
      lifecycleObserved: true,
      stateInfo,
      element,
    });
  }

  return artifacts;
}


    return Object.freeze({
      collectArtifactsForAssistantNode,
      queryAllWithSelf,
      isBrowserOnlyArtifactUrl,
      isCurrentPageNavigationUrl,
      isExcludedArtifactAction,
      artifactLocatorMeta,
      artifactFileName,
      artifactActionSelector: ARTIFACT_ACTION_SELECTOR,
      collectArtifactsFromNode,
      resourceRowDownloadName,
    });
  }

  globalThis.ChatGptArtifactDom = Object.freeze({ createArtifactDom });
})();
