function normalizedText(value = '') {
  return String(value || '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function comparableText(value = '') {
  return normalizedText(value)
    .toLocaleLowerCase()
    .replace(/[\s.!?…·•:;,_-]+/gu, ' ')
    .trim();
}

function parsedTime(value) {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? time : 0;
}

export function itemTimestamp(item = {}) {
  return parsedTime(item.createdAt || item.updatedAt);
}

export function keepManualBrowserTab(clientId, connectedClients, turnActive) {
  return Boolean(clientId) && (turnActive || !Array.isArray(connectedClients) || connectedClients.length > 0);
}

export function normalizeOption(item) {
  if (typeof item === 'string') return { value: item, label: item };
  const value = item?.id || item?.value || item?.slug || item?.name || '';
  const label = item?.label || item?.displayName || item?.display_name || item?.name || value;
  return value ? { value: String(value), label: String(label) } : null;
}

// A WebUI selection can disappear between two focus reports. Keep the read
// with its ChatGPT document, including while another tab is selected.
export function createTabPickerSync({ read, render, onError }) {
  const tabs = new Map();
  let current = null;

  function select(client) {
    if (!client) return null;
    const epoch = client.contentEpoch || '';
    const observer = client.tabObservation?.observerId || '';
    const session = client.session?.id || '';
    let tab = tabs.get(client.id);
    const replaced = epoch && tab?.epoch ? epoch !== tab.epoch
      : observer && tab?.observer && observer !== tab.observer;
    if (!tab || replaced || (session && tab.session && session !== tab.session)) {
      tab = { clientId: client.id, state: null, reading: null, applying: null, requested: {} };
      tabs.set(client.id, tab);
    }
    tab.epoch ||= epoch;
    if (observer) tab.observer = observer;
    tab.session ||= session;
    return tab;
  }

  function clearChangedPreference(tab, field, value, kind) {
    if (normalizeOption(value)?.value === normalizeOption(tab.state?.[field])?.value) return false;
    delete tab.requested[kind];
    return true;
  }

  async function readPicker(tab) {
    try {
      const { models, current: selectedModel, intelligence } = await read(tab.clientId);
      clearChangedPreference(tab, 'selectedModel', selectedModel, 'model');
      clearChangedPreference(tab, 'selectedEffort', intelligence?.selectedEffort, 'effort');
      tab.state = { ...intelligence, models, selectedModel };
    } catch (error) {
      if (tab === current) onError(error);
    } finally {
      tab.reading = null;
      if (tab === current) render();
    }
  }

  function sync(client, { foreground, refresh = false, busy = false, clients }) {
    const tab = select(client);
    if (tab !== current) {
      if (current) current.requested = {};
      current = tab;
      if (tab && clients) {
        for (const [id, other] of tabs) {
          if (!other.reading && !other.applying && !clients.some(item => item.id === id)) tabs.delete(id);
        }
      }
      render();
    }
    if (!tab || busy || tab.reading || tab.applying || client.activeRequest?.requestId
      || client.releasePending || client.pageReady === false) return;

    const observation = client.tabObservation;
    const observed = observation?.intelligence;
    const revision = observed?.modelRevision ?? tab.modelRevision ?? 0;
    const newer = observation?.observedAt > (tab.state?.capturedAt || 0);
    if (tab.state && observation?.observedAt && !newer && !refresh) {
      tab.modelRevision = Math.max(tab.modelRevision || 0, revision);
      return;
    }
    const modelChanged = newer && observed?.selectedModel
      && normalizeOption(observed.selectedModel)?.value !== normalizeOption(tab.state?.selectedModel)?.value;
    // A native model choice can close the menu before the checked row is visible.
    // Missing observations during a turn must never roll back its revision.
    if (tab.modelRevision === undefined || refresh || (revision > tab.modelRevision && !modelChanged)) {
      if (!foreground) return;
      tab.modelRevision = Math.max(tab.modelRevision || 0, revision);
      tab.reading = readPicker(tab);
      render();
      return;
    }
    if (revision < tab.modelRevision || !newer || !observed || !tab.state) return;
    tab.modelRevision = revision;
    let dirty = false;
    for (const [field, kind] of [['selectedEffort', 'effort'], ['selectedModel', 'model']]) {
      const value = observed[field];
      if (value && clearChangedPreference(tab, field, value, kind)) {
        tab.state[field] = value;
        dirty = true;
      }
    }
    tab.state.capturedAt = observation.observedAt;
    if (dirty) render();
  }

  function reset() {
    tabs.clear();
    current = null;
    render();
  }

  return { sync, reset, get current() { return current; } };
}

export function mergeItemsById(baseItems = [], updates = []) {
  const ordered = [];
  const byId = new Map();

  const accept = (item, fallbackIndex) => {
    if (!item || typeof item !== 'object') return;
    const key = String(item.id || `${item.turnId || 'turn'}:${item.type || 'item'}:${fallbackIndex}`);
    const existing = byId.get(key);
    if (existing) {
      const canonical = existing.content?.historyCanonical && !item.content?.historyCanonical
        ? { content: existing.content, status: existing.status } : null;
      Object.assign(existing, item, canonical || {});
      return;
    }
    const copy = { ...item, _uiOrder: Number.isFinite(item._uiOrder) ? item._uiOrder : ordered.length };
    byId.set(key, copy);
    ordered.push(copy);
  };

  baseItems.forEach(accept);
  updates.forEach((item, index) => accept(item, baseItems.length + index));
  ordered.sort((left, right) => (
    (Number.isFinite(left.historyOrder) || Number.isFinite(right.historyOrder)
      ? (left.historyOrder ?? Number.MAX_SAFE_INTEGER) - (right.historyOrder ?? Number.MAX_SAFE_INTEGER)
      : 0)
    || itemTimestamp(left) - itemTimestamp(right)
    || Number(left._uiOrder || 0) - Number(right._uiOrder || 0)
  ));
  return ordered;
}

export function isUiActionText(value = '') {
  const text = comparableText(value);
  return /^(?:edit|edit message|edit response|copy|copy response|share|retry|regenerate|download|open|save|preview|full screen|редактировать|редактировать сообщение|редактировать ответ|копировать|скопировать|поделиться|повторить|скачать|открыть|сохранить|предпросмотр)$/iu.test(text);
}

function isReasoningNoise(value = '') {
  const text = normalizedText(value);
  if (!text || isUiActionText(text)) return true;
  if (/^(?:thinking|thoughts?|думаю)[\s.!?…·•:;-]*$/iu.test(text)) return true;
  if (/^#?\d+\s*[·•]\s*(?:active|completed|in_progress)(?:\s*[·•].*)?$/i.test(text)) return true;
  return false;
}

function reasoningBlocks(value = '') {
  const blocks = [];
  for (const paragraph of normalizedText(value).split(/\n{2,}/)) {
    for (const line of paragraph.split(/\n+/)) {
      const text = normalizedText(line);
      if (!isReasoningNoise(text)) blocks.push(text);
    }
  }
  return blocks;
}

function reasoningSortValue(entry) {
  const content = entry.item?.content || {};
  const sequence = Number(content.sequence || entry.item?.sequence || 0);
  return {
    hasSequence: sequence > 0,
    sequence,
    firstSeenAt: parsedTime(content.firstSeenAt),
    createdAt: itemTimestamp(entry.item),
    index: entry.index,
  };
}

export function isTurnProgressItem(item) {
  return item?.type === 'reasoning' || item?.type === 'progress';
}

export function historicalReasoningSteps(items = [], turnId = '') {
  const candidates = items
    .map((item, index) => ({ item, index, sort: null }))
    .filter(({ item }) => isTurnProgressItem(item) && (!turnId || item.turnId === turnId));

  for (const entry of candidates) entry.sort = reasoningSortValue(entry);
  candidates.sort((left, right) => {
    if (left.sort.hasSequence && right.sort.hasSequence && left.sort.sequence !== right.sort.sequence) {
      return left.sort.sequence - right.sort.sequence;
    }
    return left.sort.firstSeenAt - right.sort.firstSeenAt
      || left.sort.createdAt - right.sort.createdAt
      || left.sort.index - right.sort.index;
  });

  const result = [];
  const byText = new Map();
  for (const { item, sort } of candidates) {
    const content = item.content && typeof item.content === 'object' ? item.content : {};
    const blocks = reasoningBlocks(content.text || '');
    for (let index = 0; index < blocks.length; index += 1) {
      const text = blocks[index];
      const identity = comparableText(text);
      const existing = byText.get(identity);
      if (existing) {
        if (text.length > existing.text.length) existing.text = text;
        continue;
      }
      const active = item.status !== 'completed' && content.state !== 'completed' && content.active !== false && content.visible !== false;
      const step = {
        _uiId: `history:${item.id || content.logicalId || sort.index}:${index}`,
        sequence: sort.hasSequence ? sort.sequence + index : result.length + 1,
        text,
        state: active ? 'active' : 'completed',
        active,
        firstSeenAt: sort.firstSeenAt || sort.createdAt || sort.index,
        revision: Number(content.revision || 0),
        source: content.source || 'history',
      };
      byText.set(identity, step);
      result.push(step);
    }
  }

  result.sort((left, right) => Number(left.sequence || 0) - Number(right.sequence || 0)
    || Number(left.firstSeenAt || 0) - Number(right.firstSeenAt || 0));
  return result.map((step, index) => ({ ...step, sequence: index + 1 }));
}

function artifactCandidate(value, fallbackId = '') {
  if (!value || typeof value !== 'object') return null;
  const id = String(value.id || value.artifactId || fallbackId || '').trim();
  return id ? { ...value, id } : null;
}

export function artifactsFromItem(item = {}) {
  const content = item.content && typeof item.content === 'object' ? item.content : {};
  const values = [];
  const accept = (value) => {
    const artifact = artifactCandidate(value, item.artifactId);
    if (artifact) values.push(artifact);
  };

  accept(content.artifact);
  accept(item.artifact);
  for (const value of content.artifacts || []) accept(value);
  for (const value of item.artifacts || []) accept(value);
  if (item.type === 'artifact' && (content.id || content.name || content.mime || content.kind || content.phase)) accept(content);
  if (!values.length && item.artifactId) accept({ ...content, id: item.artifactId, name: content.name || 'Artifact' });

  const byId = new Map();
  for (const artifact of values) {
    const previous = byId.get(artifact.id) || {};
    byId.set(artifact.id, { ...previous, ...artifact });
  }
  return [...byId.values()];
}

function artifactLinkKey(value) {
  const source = String(value || '').trim();
  if (!source) return '';
  try {
    if (/^(?:blob|sandbox|filesystem):/.test(source)) return source;
    if (source.startsWith('//')) return '';
    const url = new URL(source, 'https://chatgpt.com');
    if (url.protocol !== 'https:' || !['chatgpt.com', 'chat.openai.com'].includes(url.hostname)) return '';
    if (/^\/(?:library|space)(?:\/|$)/.test(url.pathname)) return '';
    if (url.pathname === '/backend-api/estuary/content') {
      const id = url.searchParams.get('id') || url.searchParams.get('file_id');
      if (id) return `estuary:${id}`;
    }
    return url.href;
  } catch {
    return '';
  }
}

export function artifactDownloadLinks(artifacts, toHref = artifact => `/artifact/${artifact.id}?download=1`) {
  const byLink = new Map();
  for (const artifact of artifacts) {
    const id = artifact.id;
    if (!/^[a-zA-Z0-9_-]+$/.test(id || '') || (artifact.phase && artifact.phase !== 'READY')) continue;
    for (const value of [artifact.url, artifact.src, artifact.downloadUrl, artifact.historyUrl]) {
      const key = artifactLinkKey(value);
      if (!key) continue;
      if (!byLink.has(key)) byLink.set(key, artifact);
      else if (byLink.get(key)?.id !== id) byLink.set(key, null);
    }
  }
  return value => {
    const artifact = byLink.get(artifactLinkKey(value));
    return artifact ? toHref(artifact) : '';
  };
}

export function artifactDownloadId(href) {
  return /^\/artifact\/([a-zA-Z0-9_-]+)\?download=1(?:&sourceClientId=(?:[a-zA-Z0-9._~-]|%[0-9a-fA-F]{2})+)?$/.exec(href || '')?.[1] || '';
}

export function artifactIdentity(artifact = {}) {
  const source = String(artifact.downloadUrl || artifact.url || artifact.src || '').trim();
  for (const alias of [artifact.url, artifact.src, artifact.downloadUrl]) {
    if (!alias) continue;
    try {
      const parsed = new URL(alias, 'https://chatgpt.com/');
      if (/\/backend-api\/estuary\/content(?:\/|$)/i.test(parsed.pathname)) {
        const contentId = parsed.searchParams.get('id')
          || parsed.searchParams.get('file_id')
          || parsed.pathname.match(/\/content\/([^/?#]+)/i)?.[1]
          || '';
        if (contentId) return `estuary:${contentId}`;
      }
    } catch {}
  }
  const sha256 = String(artifact.sha256 || '').toLowerCase();
  if (/^[a-f0-9]{64}$/.test(sha256)) return `sha256:${sha256}`;
  const id = String(artifact.id || artifact.artifactId || '').trim();
  return id ? `id:${id}` : source ? `source:${source}` : '';
}

export function recoveredArtifactItems(candidates = [], existingItems = []) {
  const seen = new Set();
  for (const item of existingItems || []) {
    for (const artifact of artifactsFromItem(item)) {
      const identity = artifactIdentity(artifact);
      if (identity) seen.add(identity);
    }
  }

  const items = [];
  for (const candidate of [...(candidates || [])].reverse()) {
    for (const artifact of candidate?.artifacts || []) {
      const identity = artifactIdentity(artifact);
      if (!identity || seen.has(identity)) continue;
      seen.add(identity);
      const id = String(artifact.id || artifact.artifactId || '').trim();
      if (!id) continue;
      items.push({
        id: `recovered-artifact:${id}`,
        turnId: String(candidate.turnId || ''),
        type: 'artifact',
        status: 'completed',
        artifactId: id,
        sourceTurnKey: String(candidate.turnKey || ''),
        content: { artifact: { ...artifact, id, recovered: true }, recovered: true,
          ...(artifact.fromHistory ? { sourceMessageId: candidate.messageId } : {}),
        },
      });
    }
  }
  return items;
}

// Older content scripts stopped at .tar even when the card's filename line
// was complete. Only the exact title on this download can confirm an alias.
function truncatedArchiveButton(action, name) {
  return action?.kind === 'action' && action.actionTag === 'button' && action.downloadActionPresent
    && !action.storedFileId && !action.url && !action.src && !action.downloadUrl && !action.historyUrl
    && /^(?:download|скачать)(?:\s|$)/iu.test(action.actionLabel)
    && /\.tar\.(?:xz|bz2|zst)$/i.test(name) && action.name === name.slice(0, name.lastIndexOf('.'))
    && (!action.fileName || action.fileName === action.name) && (!action.filename || action.filename === action.name)
    && action.blockText?.split('\n', 1)[0].trim() === name;
}

// A layout download can surface twice: a button in the live turn and a
// named sandbox file in the exact message record. Keep the durable download.
function preferLayoutFiles(items, answersByTurn) {
  const cardsByTurn = new Map();
  for (const item of items) {
    if (item.type !== 'artifact' || !item.turnId || !answersByTurn.has(item.turnId)) continue;
    if (!cardsByTurn.has(item.turnId)) cardsByTurn.set(item.turnId, []);
    cardsByTurn.get(item.turnId).push(item);
  }
  const redundant = new Set();
  for (const [turnId, cards] of cardsByTurn) {
    if (cards.length !== 2 || cards.some(card => artifactsFromItem(card).length !== 1)) continue;
    const answer = answersByTurn.get(turnId).content || {};
    const messageId = answer.sourceMessageId?.replace(/^assistant:/, '');
    if (!messageId) continue;
    const history = cards.find(card => card.content?.artifact?.fromHistory);
    const file = history?.content.artifact;
    if (!file || file.phase !== 'READY' || file.downloadable === false || !file.url?.startsWith('sandbox:/mnt/data/')
      || (history.content.sourceMessageId || file.historySource?.messageId) !== messageId) continue;
    if (answer.historyFiles?.length && (answer.historyFiles.length !== 1 || answer.historyFiles[0]?.url !== file.url)) continue;
    const button = cards.find(card => card !== history);
    const action = button.content?.artifact;
    if (action?.requestId === turnId && truncatedArchiveButton(action, file.name)) {
      redundant.add(button);
      continue;
    }
    const label = action?.actionLabel;
    if (!/^(?:download|скачать)(?:\s+(?:archive|file|архив|файл))?$/iu.test(label)) continue;
    if (/(?:archive|архив)$/iu.test(label) && !/\.(?:zip|tar|gz|bz2|xz|zst|tgz|rar|7z)$/i.test(file.name)) continue;
    if (action.kind === 'action' && action.actionTag === 'button' && action.requestId === turnId && action.downloadActionPresent
      && action.name === label && (!action.fileName || action.fileName === label) && (!action.filename || action.filename === label)
      && !action.storedFileId && !action.url && !action.src && !action.downloadUrl && !action.historyUrl) {
      redundant.add(button);
    }
  }
  return redundant.size ? items.filter(item => !redundant.has(item)) : items;
}

// Recovery order belongs to one browser snapshot (newest first). Recovery
// timestamps and temporary browser turn keys cannot date or own local turns.
export function reconcileArtifactItems(candidates = [], existingItems = []) {
  const items = existingItems.map((item) => ({ ...item }));
  const anchors = new Map();
  const historyNames = new Map();
  const rememberFile = (messageId, name) => {
    if (!historyNames.has(messageId)) historyNames.set(messageId, new Set());
    historyNames.get(messageId).add(name);
  };
  const answersByTurn = new Map(items.filter(item => item.type === 'agent_message')
    .map(item => [item.turnId, item]));
  for (const item of items) {
    for (const artifact of artifactsFromItem(item)) {
      anchors.set(artifactIdentity(artifact), item);
      const messageId = item.content?.sourceMessageId;
      if (messageId && (artifact.historyUrl || ((item.content.imported || artifact.fromHistory) && artifact.url?.startsWith('sandbox:')))) {
        rememberFile(messageId, artifact.name);
      }
    }
  }
  // The DOM scan and file-only history read can finish in either order.
  candidates = candidates.map(candidate => {
    const sourceMessageId = answersByTurn.get(candidate.turnId)?.content?.sourceMessageId?.replace(/^assistant:/, '');
    const artifacts = (candidate.artifacts || []).filter(file => {
      if (!file.fromHistory) return true;
      if (!candidate.messageId || sourceMessageId !== candidate.messageId
        || historyNames.get(candidate.messageId)?.has(file.name)) return false;
      if (file.phase === 'READY' && file.downloadable !== false && file.url?.startsWith('sandbox:/mnt/data/')) {
        rememberFile(candidate.messageId, file.name);
      }
      return true;
    });
    return { ...candidate, artifacts };
  });
  for (const candidate of candidates) {
    const names = historyNames.get(candidate.messageId);
    if (!names) continue;
    const [onlyName] = names;
    candidate.artifacts = candidate.artifacts.filter(artifact => artifact.fromHistory
      || !(names.has(artifact.name) || (names.size === 1 && truncatedArchiveButton(artifact, onlyName))));
  }
  const recovered = recoveredArtifactItems(candidates, items);
  const missing = new Map(recovered.map((item) => [artifactIdentity(artifactsFromItem(item)[0]), item]));
  const ordered = [];
  const seen = new Set();
  for (const candidate of [...candidates].reverse()) {
    for (const artifact of candidate.artifacts || []) {
      const identity = artifactIdentity(artifact);
      if (!identity || seen.has(identity)) continue;
      seen.add(identity);
      const anchor = anchors.get(identity);
      if (anchor) {
        // A fresh verified capture can repair a failed preview in place without
        // moving its item or borrowing the currently selected local turn.
        if (anchor.type === 'artifact' && artifact.phase === 'READY' && artifact.storedFileId) {
          anchor.artifactId = artifact.id;
          anchor.content = { artifact: { ...artifact, recovered: true }, recovered: true };
          delete anchor.artifact;
          delete anchor.artifacts;
        }
        ordered.push(anchor);
      } else if (missing.has(identity)) {
        const recoveredItem = missing.get(identity);
        const answer = artifact.fromHistory ? answersByTurn.get(candidate.turnId) : null;
        if (answer) {
          let position = items.indexOf(answer) + 1;
          while (items[position]?.type === 'artifact' && items[position].turnId === candidate.turnId) position++;
          items.splice(position, 0, recoveredItem);
        }
        ordered.push(recoveredItem);
      }
    }
  }
  for (let index = 0; index < ordered.length; index += 1) {
    const item = ordered[index];
    if (items.includes(item)) continue;
    const next = ordered.slice(index + 1).find((entry) => items.includes(entry));
    const previous = ordered.slice(0, index).reverse().find((entry) => items.includes(entry));
    const position = next ? items.indexOf(next) : previous ? items.indexOf(previous) + 1 : items.length;
    items.splice(position, 0, item);
  }
  return preferLayoutFiles(items, answersByTurn);
}
export function diagnosticPreview(value) {
  let remaining = 1200;
  const shorten = (text) => {
    const size = Math.min(text.length, remaining, 320);
    remaining -= size;
    return text.length > size ? text.slice(0, size) + '…' : text;
  };
  const project = (item, depth) => {
    if (typeof item === 'string') return shorten(item);
    if (!item || typeof item !== 'object') return item;
    if (depth >= 3 || remaining <= 0) return Array.isArray(item) ? `[${item.length} items]` : '{…}';
    if (Array.isArray(item)) return item.slice(0, 4).map(value => project(value, depth + 1));
    const result = Object.create(null);
    let count = 0;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      if (++count > 10 || remaining <= 0) break;
      remaining -= Math.min(remaining, key.length + 8);
      result[key.slice(0, 48)] = /token|authorization|cookie|contentBase64|sourceHtml/i.test(key)
        ? '[redacted]' : project(item[key], depth + 1);
    }
    return result;
  };
  const projected = project(value, 0);
  return typeof projected === 'string' ? projected : JSON.stringify(projected);
}

export function reconcileChildren(parent, children, beforeChange) {
  const desired = new Set(children);
  for (const child of Array.from(parent.children)) {
    if (!desired.has(child)) {
      beforeChange();
      child.remove();
    }
  }

  let next = parent.firstElementChild;
  for (const child of children) {
    if (child === next) {
      next = next.nextElementSibling;
    } else {
      beforeChange();
      parent.insertBefore(child, next);
    }
  }
}

export function setupScrollIndicators(root) {
  const timers = new WeakMap();
  root.addEventListener('scroll', ({ target }) => {
    if (!target.dataset) return;
    if (timers.has(target)) clearTimeout(timers.get(target));
    else target.dataset.scrolling = '';
    timers.set(target, setTimeout(() => {
      delete target.dataset.scrolling;
      timers.delete(target);
    }, 600));
  }, { capture: true, passive: true });
}

export function preserveTranscriptScroll(scroll, host, itemKeys) {
  let position;
  let anchor;

  return {
    capture() {
      if (position) return;
      const top = scroll.scrollTop;
      position = { top, atBottom: scroll.scrollHeight - scroll.clientHeight - top <= 2 };
      if (position.atBottom) return;
      const viewportTop = scroll.getBoundingClientRect().top;
      for (const child of host.children) {
        if (!itemKeys.has(child.dataset.itemKey)) continue;
        const bounds = child.getBoundingClientRect();
        if (bounds.bottom <= viewportTop) continue;
        anchor = { child, offset: bounds.top - viewportTop };
        break;
      }
    },
    restore() {
      if (!position) return;
      if (position.atBottom) {
        scroll.scrollTop = scroll.scrollHeight;
      } else if (anchor) {
        const offset = anchor.child.getBoundingClientRect().top - scroll.getBoundingClientRect().top;
        const difference = offset - anchor.offset;
        if (Math.abs(difference) > 0.5) scroll.scrollTop += difference;
      } else if (scroll.scrollTop !== position.top) {
        scroll.scrollTop = position.top;
      }
    },
  };
}

function observedBrowserCounts({ second, minute }) {
  if (!second || !minute) return '';
  return `${second.count}/${second.limit} in 1s, ${minute.count}/${minute.limit} in 60s`;
}

export function browserRateNoticeText(limit, formatTime = time => new Date(time).toLocaleTimeString()) {
  const category = limit.category === 'write' ? 'writes' : 'reads';
  const counts = observedBrowserCounts(limit);
  const when = formatTime(limit.retryAt);
  const operation = limit.operation ? ` (${limit.operation})` : '';
  const summary = limit.source === 'chatgpt' ? `ChatGPT returned HTTP 429 for browser ${category}${operation}.`
    : limit.outcome === 'queued' ? `Bridge queued a browser operation${operation} under its ${category} budget.`
      : `Bridge reached its browser ${category} budget${operation}.`;
  const localCounts = counts ? `Local Bridge counters show ${counts}.` : '';
  return [summary, localCounts, `Retry after ${when}.`, limit.recommendation].filter(Boolean).join(' ');
}

export function browserRateBudgetText(snapshot, formatTime = time => new Date(time).toLocaleTimeString()) {
  const lane = (label, budget) => [label, observedBrowserCounts(budget), `${budget.queued} queued`,
    budget.retryAt ? `retry after ${formatTime(budget.retryAt)}` : ''].filter(Boolean).join(' · ');
  const lines = [lane('Reads', snapshot.read), lane('Writes', snapshot.write), `Maximum queue wait ${snapshot.maxWaitMs / 1000}s`];
  for (const limit of snapshot.upstream || []) lines.push(`ChatGPT throttled ${limit.operation} · retry after ${formatTime(limit.retryAt)}`);
  return lines.join('\n');
}
