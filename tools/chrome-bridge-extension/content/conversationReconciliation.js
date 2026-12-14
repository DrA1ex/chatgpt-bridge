(() => {
  'use strict';

  const text = (value) => typeof value === 'string' ? value : '';
  const DEFAULT_RATE_LIMIT_DELAY_MS = 30_000;
  const MAX_AUTHENTICATED_CONVERSATIONS = 256;
  const authenticatedConversations = new Set();
  let recordRetryAt = 0;

  async function recordRateLimit(response, now = Date.now()) {
    if (response.status !== 429) return null;
    const header = text(response.headers?.get('Retry-After')).trim();
    const estimate = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
    const retryAt = Number.isFinite(estimate) && estimate <= 8.64e15 ? Math.max(now + 1000, estimate) : now + DEFAULT_RATE_LIMIT_DELAY_MS;
    recordRetryAt = Math.max(recordRetryAt, retryAt);
    try {
      const shared = await globalThis.chrome?.runtime?.sendMessage?.({ type: 'bridge.conversation.fetch.rateLimited', retryAt: recordRetryAt });
      if (Number.isSafeInteger(shared?.upstreamRetryAt)) recordRetryAt = Math.max(recordRetryAt, shared.upstreamRetryAt);
    } catch { /* The current tab still honors the pause if the extension is restarting. */ }
    return { source: 'chatgpt', retryAt: recordRetryAt };
  }

  function waitForFetchBudget(ms, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  async function fetchWithinBudget(url, options, fetchImpl, now, checkPage) {
    const runtime = globalThis.chrome?.runtime;
    while (true) {
      checkPage?.();
      options.signal?.throwIfAborted();
      if (recordRetryAt > now()) return null;
      if (!runtime?.sendMessage) return fetchImpl(url, options);
      const reservation = await runtime.sendMessage({ type: 'bridge.conversation.fetch.reserve' });
      checkPage?.();
      options.signal?.throwIfAborted();
      if (Number.isSafeInteger(reservation?.upstreamRetryAt) && reservation.upstreamRetryAt > now()) {
        recordRetryAt = Math.max(recordRetryAt, reservation.upstreamRetryAt);
      }
      if (recordRetryAt > now()) return null;
      if (Number.isSafeInteger(reservation?.validUntil)) {
        if (Date.now() < reservation.validUntil) return fetchImpl(url, options);
      } else if (Number.isSafeInteger(reservation?.retryAt)) {
        await waitForFetchBudget(Math.max(0, reservation.retryAt - Date.now()), options.signal);
      } else {
        throw new Error('Conversation fetch budget unavailable');
      }
    }
  }

  async function fetchChatGpt(url, options, fetchImpl = globalThis.fetch, now = Date.now, checkPage) {
    const response = await fetchWithinBudget(url, options, fetchImpl, now, checkPage);
    const rateLimit = !response ? { source: 'chatgpt', retryAt: recordRetryAt }
      : response.redirected ? null : await recordRateLimit(response, now());
    if (rateLimit) {
      throw Object.assign(new Error(`ChatGPT paused browser reads. Retry after ${new Date(rateLimit.retryAt).toISOString()}.`), {
        code: 'CHATGPT_RATE_LIMIT', evidence: { rateLimit },
      });
    }
    return response;
  }
  const completedAssistant = message => message?.author?.role === 'assistant'
    && message.status === 'finished_successfully' && message.end_turn === true
    && (!message.recipient || message.recipient === 'all') && (!message.channel || message.channel === 'final');
  function createResult(expected, status, reason, extra = {}) {
    return { source: 'conversation-record', version: 1, status, reason,
      conversationId: text(expected?.conversationId), userMessageId: text(expected?.userMessageId),
      assistantMessageId: text(expected?.assistantMessageId), ...extra };
  }

  // Internal endpoint schemas are not authoritative lifecycle contracts. Only
  // exact message IDs on the selected branch can yield positive evidence.
  function reconcile(record, expected, observedAnswer) {
    const unknown = (reason) => createResult(expected, 'unavailable', reason);
    const mismatch = (reason) => createResult(expected, 'mismatch', reason);
    if (!expected?.conversationId || !expected?.userMessageId || !expected?.assistantMessageId) return unknown('missing_identity');
    if (!record || !record.mapping || typeof record.mapping !== 'object' || Array.isArray(record.mapping)
      || !text(record.current_node) || !text(record.conversation_id)) return unknown('unsupported_record');
    if (record.conversation_id !== expected.conversationId) return mismatch('conversation_identity');
    const branch = currentBranch(record);
    if (!branch) return unknown('invalid_branch');
    const index = branch.findIndex((node) => node.message?.id === expected.assistantMessageId);
    if (index < 0) return mismatch('assistant_not_on_current_branch');
    const message = branch[index].message;
    if (message.author?.role !== 'assistant') return mismatch('assistant_role');
    const parentUser = branch.slice(index + 1).find((node) => node.message?.author?.role === 'user');
    if (parentUser?.message?.id !== expected.userMessageId) return mismatch('user_boundary');
    // A later assistant message can supersede a finished earlier message.
    if (branch.slice(0, index).some((node) => ['user', 'assistant'].includes(node.message?.author?.role))) return mismatch('superseded_message');
    if (!['finished_successfully', 'in_progress', 'finished_partial', 'finished_error', 'cancelled'].includes(message.status)
      || typeof message.end_turn !== 'boolean') return unknown('unsupported_completion');
    const complete = completedAssistant(message);
    const parts = message.content?.content_type === 'text' && Array.isArray(message.content.parts)
      && message.content.parts.every((part) => typeof part === 'string') ? message.content.parts : null;
    return createResult(expected, complete ? 'matched_complete' : 'matched_incomplete', 'exact_branch_boundary', {
      backendStatus: message.status, endTurn: message.end_turn,
      textMatches: parts && typeof observedAnswer === 'string' ? parts.join('') === observedAnswer : null,
    });
  }

  function currentBranch(record) {
    if (!record?.mapping || typeof record.mapping !== 'object' || Array.isArray(record.mapping) || !text(record.current_node)) return null;
    const branch = [];
    const seen = new Set();
    const messageIds = new Set();
    let key = record.current_node;
    while (key != null) {
      if (seen.has(key) || branch.length >= 10000) return null;
      seen.add(key);
      const node = record.mapping[key];
      if (!node || !Object.hasOwn(node, 'parent') || (node.parent !== null && typeof node.parent !== 'string')) return null;
      if (node.message?.id) {
        if (messageIds.has(node.message.id)) return null;
        messageIds.add(node.message.id);
      }
      branch.push(node);
      key = node.parent;
    }
    return branch;
  }

  const citationMarker = /<Cite ref="turn(\d+)([a-z]{1,16})(\d+)"\s*\/>/g;

  function citationSource(source) {
    let url;
    try { url = new URL(text(source?.url)); } catch { return null; }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    const label = (text(source.attribution) || text(source.title) || url.hostname)
      .replace(/[\[\]\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) || url.hostname;
    return { label, url: url.href };
  }

  function citedSources(message, body) {
    const references = Array.from(body.matchAll(citationMarker));
    const sources = new Map();
    const groups = message.metadata?.search_result_groups;
    if (!references.length || !Array.isArray(groups)) return sources;
    const markerTurnsByType = new Map();
    for (const [, turn, type] of references) {
      if (!markerTurnsByType.has(type)) markerTurnsByType.set(type, new Set());
      markerTurnsByType.get(type).add(turn);
    }
    const entries = [];
    for (const group of groups) {
      if (!Array.isArray(group?.entries)) continue;
      for (const entry of group.entries) {
        const { turn_index, ref_type, ref_index } = entry?.ref_id || {};
        if (!Number.isSafeInteger(turn_index) || turn_index < 0 || !Number.isSafeInteger(ref_index) || ref_index < 0
          || !markerTurnsByType.has(ref_type)) continue;
        entries.push({ turn: String(turn_index), type: ref_type, index: ref_index, source: citationSource(entry) });
      }
    }
    const retainedTurns = new Set(entries.filter(entry => entry.turn !== '0').map(entry => entry.type));
    const refKey = (turn, type, index) => `turn${turn}${type}${index}`;
    const referencedKeys = new Set(references.map(([, turn, type, index]) => refKey(turn, type, index)));
    for (const { turn, type, index, source } of entries) {
      const markerTurns = markerTurnsByType.get(type);
      // Some records zero the result turn indexes. The original turn is
      // recoverable only when every marker of this type has the same turn.
      const turnsWereReset = !retainedTurns.has(type);
      if (turnsWereReset && markerTurns.size !== 1) continue;
      const sourceTurn = turnsWereReset ? markerTurns.values().next().value : turn;
      const key = refKey(sourceTurn, type, index);
      if (!source || !referencedKeys.has(key)) continue;
      if (!sources.has(key)) sources.set(key, source);
      else if (sources.get(key)?.url !== source.url) sources.set(key, null);
    }
    return sources;
  }

  function projectCitations(message, body, includeSources) {
    const sources = citedSources(message, body);
    const links = includeSources ? new Map() : null;
    const text = body.replace(citationMarker, (marker, turn, type, index) => {
      const source = sources.get(`turn${turn}${type}${index}`);
      if (!source) return marker;
      if (links && links.size < 24 && !links.has(source.url)) links.set(source.url, source);
      const href = source.url.replaceAll('(', '%28').replaceAll(')', '%29');
      return `[${source.label}](${href})`;
    });
    return { text, ...(links ? { sources: [...links.values()] } : {}) };
  }

  const fileButton = /<button\b[^<>]*?\bonClick\s*=\s*\{\s*\(\s*\)\s*=>\s*GenUI\.openUrl\(\s*(["'])(sandbox:\/mnt\/data\/[^"'<>\\\r\n]+)\1\s*\)\s*\}[^<>]*>/g;
  const layoutFileLink = /<(?:link|a)\b[^<>]*?\shref\s*=\s*(["'])(sandbox:\/mnt\/data\/[^"'<>\\\r\n]+)\1[^<>]*>/g;
  const fileLink = /(?<![!\\])\[[^\]\n]+\]\((sandbox:\/mnt\/data\/[^\s()<>]+|<sandbox:\/mnt\/data\/[^<>\n]+>)\)/g;

  function fileReference(url) {
    if (!url.startsWith('sandbox:/mnt/data/')) return null;
    let path;
    try { path = decodeURIComponent(url.slice('sandbox:'.length)); } catch { return null; }
    if (!path.startsWith('/mnt/data/') || path.length > 4096 || /[\u0000-\u001f\u007f\\?#]|%[0-9a-f]{2}/i.test(path)
      || path.split('/').slice(1).some(segment => !segment || segment === '.' || segment === '..')) return null;
    const name = path.split('/').at(-1);
    return name.length <= 255 ? { name, path, url } : null;
  }

  function mapProse(body, project) {
    // Keep literal examples out of both artifact discovery and card projection.
    const chunks = [];
    let start = 0;
    let fence = null;
    for (const match of body.matchAll(/^ {0,3}(`{3,}|~{3,})([^\n]*)(?:\n|$)/gm)) {
      const marker = match[1];
      if (!fence) {
        chunks.push(mapInline(body.slice(start, match.index), project));
        start = match.index;
        fence = marker;
      } else if (marker[0] === fence[0] && marker.length >= fence.length && !match[2].trim()) {
        const end = match.index + match[0].length;
        chunks.push(body.slice(start, end));
        start = end;
        fence = null;
      }
    }
    chunks.push(fence ? body.slice(start) : mapInline(body.slice(start), project));
    return chunks.join('');
  }

  function mapInline(body, project) {
    const chunks = [];
    let start = 0;
    for (const code of body.matchAll(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g)) {
      chunks.push(project(body.slice(start, code.index)), code[0]);
      start = code.index + code[0].length;
    }
    chunks.push(project(body.slice(start)));
    return chunks.join('');
  }

  function generatedFiles(body) {
    const paths = new Map();
    mapProse(body, prose => {
      const add = url => {
        const file = fileReference(url);
        if (!file) return;
        if (!paths.has(file.name)) paths.set(file.name, file);
        else if (paths.get(file.name)?.path !== file.path) paths.set(file.name, null);
      };
      const references = [
        ...[...prose.matchAll(fileLink)].map(match => ({ at: match.index, url: match[1].replace(/^<|>$/g, '') })),
        ...[...prose.matchAll(fileButton)].map(match => ({ at: match.index, url: match[2] })),
        ...[...prose.matchAll(layoutFileLink)].map(match => ({ at: match.index, url: match[2] })),
      ];
      for (const { url } of references.sort((a, b) => a.at - b.at)) add(url);
      return '';
    });
    return paths;
  }

  function projectFileCards(body, paths) {
    return mapProse(body, prose => prose.replace(/<(card|row)\b[^<>]*>[\s\S]*?<\/\1>/g, card => {
      const actions = [...card.matchAll(fileButton)];
      if (actions.length !== 1) return card;
      const file = fileReference(actions[0][2]);
      if (!file || paths.get(file.name)?.path !== file.path) return card;
      const content = card.replace(/<button\b[^<>]*>[\s\S]*?<\/button>/g, (button) =>
        button.startsWith(actions[0][0]) && /^(?:Download|Скачать)$/i.test(
          button.slice(actions[0][0].length, -'</button>'.length).replace(/<icon\b[^<>]*\/>/g, '').trim(),
        ) ? '' : button);
      const caption = content.match(/<caption>([^<>]*)<\/caption>/)?.[1]?.trim() || '';
      const label = content.replace(/<\/?(?:card|row|col|box)\b[^<>]*>|<icon\b[^<>]*\/>|<caption>[^<>]*<\/caption>/g, '').trim();
      return [file.name, `**${file.name}**`, ''].includes(label) ? caption : card;
    }));
  }

  function uploadId(file) {
    const id = text(file?.id);
    return /^file[-_][a-zA-Z0-9_-]{1,120}$/.test(id) ? id : '';
  }

  function uploadIdentity(conversationId, messageId, index, id) {
    const bytes = new TextEncoder().encode(JSON.stringify([conversationId, messageId, index, id]));
    return globalThis.ChatGptTransferIntegrity.sha256(bytes);
  }

  async function uploadedFiles(message, conversationId) {
    const attachments = message.metadata?.attachments;
    if (!Array.isArray(attachments)) return [];
    const projected = await Promise.all(attachments.slice(0, 100).map(async (file, attachmentIndex) => {
      const name = text(file?.name).trim();
      if (!name || name.length > 255 || /[\u0000-\u001f\u007f]/.test(name)) return null;
      const mime = text(file.mimeType);
      const id = uploadId(file);
      return { name,
        ...(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mime) ? { mime } : {}),
        ...(Number.isSafeInteger(file.size) && file.size >= 0 ? { size: file.size } : {}),
        ...(id ? { attachmentIndex, uploadIdentity: await uploadIdentity(conversationId, message.id, attachmentIndex, id) } : {}),
      };
    }));
    return projected.filter(Boolean);
  }

  // Hidden context, upload identifiers and signed URLs stay in the browser.
  async function projectHistory(record, conversationId, sourceMessageId = '', { filesOnly = false } = {}) {
    if (!conversationId || record?.conversation_id !== conversationId) return null;
    const branch = currentBranch(record);
    if (!branch) return null;
    const messages = [];
    for (const { message } of branch.reverse()) {
      if (!message?.id || message.metadata?.is_visually_hidden_from_conversation) continue;
      const role = message.author?.role;
      if (sourceMessageId && (message.id !== sourceMessageId || !completedAssistant(message))) continue;
      if (role !== 'user' && role !== 'assistant') continue;
      if (message.recipient && message.recipient !== 'all') continue;
      if (role === 'assistant' && ((message.channel && message.channel !== 'final')
        || message.status === 'in_progress' || message.end_turn === false)) continue;
      if (!['text', 'multimodal_text'].includes(message.content?.content_type) || !Array.isArray(message.content.parts)) continue;
      let body = message.content.parts.filter((part) => typeof part === 'string').join('\n');
      const files = role === 'assistant' && completedAssistant(message) ? generatedFiles(body) : null;
      const historyFiles = files ? [...files.values()].filter(Boolean).map(({ name, url }) => ({ name, url })) : [];
      if (filesOnly) {
        if (historyFiles.length) messages.push({ id: String(message.id), role, historyFiles });
        continue;
      }
      const historyAttachments = role === 'user' ? await uploadedFiles(message, conversationId) : [];
      if (historyFiles.length) body = projectFileCards(body, files);
      if (body.trim() || historyFiles.length || historyAttachments.length) messages.push({
        id: String(message.id), role,
        ...(role === 'assistant' ? projectCitations(message, body, Boolean(sourceMessageId)) : { text: body }),
        ...(historyFiles.length ? { historyFiles } : {}),
        ...(historyAttachments.length ? { historyAttachments } : {}),
      });
    }
    return messages;
  }

  async function readHistory(conversationId, deps = {}) {
    return await read({ conversationId, sourceMessageId: deps.sourceMessageId }, undefined, deps, true);
  }

  function generatedFilePath(record, expected) {
    if (record?.conversation_id !== expected.conversationId) return '';
    const message = currentBranch(record)?.find(node => node.message?.id === expected.assistantMessageId)?.message;
    if (!completedAssistant(message) || message.metadata?.is_visually_hidden_from_conversation
      || !Array.isArray(message.content?.parts)) return '';
    const body = message.content.parts.filter(part => typeof part === 'string').join('\n');
    const file = generatedFiles(body).get(expected.fileName);
    return file && (!expected.filePath || file.path === expected.filePath) ? file.path : '';
  }

  function uploadedFileId(record, expected) {
    if (record?.conversation_id !== expected.conversationId) return '';
    const message = currentBranch(record)?.find(node => node.message?.id === expected.userMessageId)?.message;
    if (message?.author?.role !== 'user' || message.metadata?.is_visually_hidden_from_conversation
      || (message.recipient && message.recipient !== 'all') || !Array.isArray(message.metadata?.attachments)) return '';
    const file = message.metadata.attachments[expected.attachmentIndex];
    if (text(file?.name).trim() !== expected.fileName
      || (expected.fileSize !== undefined && file?.size !== expected.fileSize)) return '';
    return uploadId(file);
  }

  async function resolveFileDownload(expected, reference, page, fetchImpl, options, now, checkPage) {
    const uploaded = Number.isInteger(expected.attachmentIndex);
    const endpoint = uploaded
      ? new URL(`/backend-api/files/download/${encodeURIComponent(reference)}`, page.origin)
      : new URL(`/backend-api/conversation/${encodeURIComponent(expected.conversationId)}/interpreter/download`, page.origin);
    endpoint.searchParams.set('download_intent', uploaded ? 'false' : 'true');
    if (uploaded) {
      endpoint.searchParams.set('check_context_scopes_for_conversation_id', expected.conversationId);
    } else {
      endpoint.searchParams.set('message_id', expected.assistantMessageId);
      endpoint.searchParams.set('sandbox_path', reference);
    }
    const response = await fetchChatGpt(endpoint.href, options, fetchImpl, now, checkPage);
    if (!response.ok) return { status: 'unavailable', reason: `http_${response.status}` };
    const payload = await response.json();
    let download;
    try { download = new URL(text(payload?.download_url), page.origin); } catch { return { status: 'unavailable', reason: 'unsupported_download' }; }
    if (download.origin !== page.origin || download.username || download.password
      || download.pathname !== '/backend-api/estuary/content') {
      return { status: 'unavailable', reason: 'unsupported_download' };
    }
    const ids = download.searchParams.getAll('id');
    const names = download.searchParams.getAll('fn');
    if (uploaded ? ids.length === 1 && ids[0] === reference : names.length === 1 && names[0] === expected.fileName) {
      return { status: 'available', url: download.href };
    }
    // Estuary can sign an opaque file ID without including the basename.
    // The byte response then has to prove the name in Content-Disposition.
    const signatures = download.searchParams.getAll('sig');
    if (!uploaded && !names.length && ids.length === 1 && /^file[-_][a-zA-Z0-9_-]{1,128}$/.test(ids[0])
      && signatures.length === 1 && signatures[0]) {
      return { status: 'available', url: download.href, requireResponseName: true };
    }
    return { status: 'unavailable', reason: 'unsupported_download' };
  }

  async function readGeneratedFile(assistantMessageId, fileName, deps = {}) {
    const url = deps.url || location.href;
    const history = deps.history;
    const conversationId = history ? history.conversationId
      : new URL(url).pathname.match(/\/c\/([a-zA-Z0-9_-]{1,128})(?:\/|$)/)?.[1];
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(text(assistantMessageId)) || !text(fileName) || fileName.length > 255) {
      return { status: 'unavailable', reason: 'missing_identity' };
    }
    const requested = history && text(history.reference) ? fileReference(history.reference) : null;
    if (history && requested?.name !== fileName) return { status: 'unavailable', reason: 'wrong_file_reference' };
    return await read({ conversationId, assistantMessageId, fileName, filePath: requested?.path }, undefined, deps);
  }

  async function readUploadedFile({ conversationId, userMessageId, fileName, fileSize, attachmentIndex, uploadIdentity }, deps = {}) {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(text(userMessageId)) || !text(fileName) || fileName.length > 255
      || !Number.isInteger(attachmentIndex) || attachmentIndex < 0 || attachmentIndex >= 100
      || (uploadIdentity !== undefined && !/^[a-f0-9]{64}$/.test(text(uploadIdentity)))) {
      return { status: 'unavailable', reason: 'missing_identity' };
    }
    return await read({ conversationId, userMessageId, fileName, fileSize, attachmentIndex, uploadIdentity }, undefined, deps);
  }

  async function read(expected, observedAnswer, deps = {}, history = false) {
    const fileRead = Boolean(expected?.fileName);
    const uploaded = Number.isInteger(expected?.attachmentIndex);
    const started = Date.now();
    let stage = 'validate';
    let initialStatus;
    let authRetry = false;
    let fileReferenced = false;
    const now = deps.now || Date.now;
    const unavailable = (reason) => createResult(expected, 'unavailable', reason, {
      ...(history ? { stage, initialStatus, authRetry, elapsedMs: Date.now() - started } : fileRead ? { fileReferenced } : {}),
      ...(reason === 'http_429' && recordRetryAt > now() ? { rateLimit: { source: 'chatgpt', retryAt: recordRetryAt } } : {}),
    });
    if (!expected?.conversationId || (!history && !fileRead && (!expected.userMessageId || !expected.assistantMessageId))) return unavailable('missing_identity');
    const page = new URL(deps.url || location.href);
    if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(page.origin)) return unavailable('unsupported_origin');
    const conversation = page.pathname.match(/\/c\/([^/]+)/)?.[1];
    const crossConversation = (history && !deps.requireCurrentSession) || uploaded || (fileRead && Boolean(expected.filePath));
    if (!crossConversation && conversation !== expected.conversationId) return unavailable('page_conversation_changed');
    if (crossConversation && !/^[a-zA-Z0-9_-]{1,128}$/.test(expected.conversationId)) return unavailable('invalid_conversation_id');
    if (recordRetryAt > now()) {
      stage = 'rate_limit_backoff';
      return unavailable('http_429');
    }
    const fetchImpl = deps.fetch || globalThis.fetch;
    const controller = new AbortController();
    const checkPage = deps.requireCurrentSession && !deps.url ? () => {
      if (location.href !== page.href) controller.abort('page_conversation_changed');
    } : undefined;
    const cancel = () => controller.abort('cancelled');
    deps.signal?.addEventListener('abort', cancel, { once: true });
    if (deps.signal?.aborted) cancel();
    const timer = setTimeout(() => controller.abort('timeout'), fileRead || (history && !expected.sourceMessageId) ? 10_000 : 4000);
    const options = { method: 'GET', credentials: 'include', cache: 'no-store', redirect: 'error', signal: controller.signal };
    const url = `${page.origin}/backend-api/conversation/${encodeURIComponent(expected.conversationId)}`;
    const preferAuthenticated = history && authenticatedConversations.has(url);
    let authenticatedOptions = options;
    const authenticate = async () => {
      if (recordRetryAt > now()) return false;
      const session = await fetchWithinBudget(`${page.origin}/api/auth/session`, options, fetchImpl, now, checkPage);
      if (!session) { stage = 'rate_limit_backoff'; return false; }
      if (await recordRateLimit(session, now())) return false;
      const token = session.ok ? text((await session.json())?.accessToken) : '';
      if (token) authenticatedOptions = { ...options, headers: { Authorization: `Bearer ${token}` } };
      return Boolean(token);
    };
    try {
      let response;
      if (!preferAuthenticated) {
        stage = 'conversation_get';
        response = await fetchWithinBudget(url, options, fetchImpl, now, checkPage);
        if (!response) { stage = 'rate_limit_backoff'; return unavailable('http_429'); }
        initialStatus = response.status;
        if (await recordRateLimit(response, now())) return unavailable('http_429');
      }
      if (preferAuthenticated || initialStatus === 401 || ((history || fileRead) && [403, 404].includes(initialStatus))) {
        // A cookie-only request may look like a missing conversation. Try
        // the existing authenticated read once; never forward credentials.
        stage = 'auth_session';
        if (!(await authenticate())) {
          if (recordRetryAt > now()) return unavailable('http_429');
          if (preferAuthenticated) authenticatedConversations.delete(url);
          if (!history || preferAuthenticated) return unavailable('authentication_unavailable');
          return { ...unavailable(`http_${initialStatus}`), initialStatus, authRetry: 'unavailable' };
        }
        authRetry = !preferAuthenticated;
        stage = 'authenticated_conversation_get';
        response = await fetchWithinBudget(url, authenticatedOptions, fetchImpl, now, checkPage);
        if (!response) { stage = 'rate_limit_backoff'; return unavailable('http_429'); }
        initialStatus ??= response.status;
        if (await recordRateLimit(response, now())) return unavailable('http_429');
        if (preferAuthenticated && [401, 403, 404].includes(response.status)) authenticatedConversations.delete(url);
      }
      if (!response.ok) return history
        ? { ...unavailable(`http_${response.status}`), initialStatus, authRetry }
        : unavailable(`http_${response.status}`);
      stage = 'record_json';
      const record = await response.json();
      if (!deps.url && location.href !== page.href) return unavailable('page_conversation_changed');
      if (fileRead) {
        const reference = uploaded ? uploadedFileId(record, expected) : generatedFilePath(record, expected);
        if (!reference) return { status: 'not_referenced' };
        if (uploaded && expected.uploadIdentity) {
          const identity = await uploadIdentity(expected.conversationId, expected.userMessageId, expected.attachmentIndex, reference);
          if (identity !== expected.uploadIdentity) return { status: 'not_referenced', reason: 'upload_identity_changed' };
          if (!deps.url && location.href !== page.href) return unavailable('page_conversation_changed');
          controller.signal.throwIfAborted();
        }
        fileReferenced = true;
        let result = await resolveFileDownload(expected, reference, page, fetchImpl, authenticatedOptions, now, checkPage);
        if (authenticatedOptions === options && ['http_401', 'http_403', 'http_404'].includes(result.reason)) {
          const authenticated = await authenticate();
          if (recordRetryAt > now()) return unavailable('http_429');
          if (authenticated) result = await resolveFileDownload(expected, reference, page, fetchImpl, authenticatedOptions, now, checkPage);
        }
        if (!deps.url && location.href !== page.href) return unavailable('page_conversation_changed');
        return { ...result, fileReferenced };
      }
      if (history) {
        if (deps.submittedUserTurnKey) {
          // Check the unfiltered branch before projecting a single reply. A
          // hidden or unfinished successor must not expose an older answer.
          const tip = currentBranch(record)?.find(({ message }) =>
            ['user', 'assistant'].includes(message?.author?.role))?.message;
          const boundary = { conversationId: expected.conversationId,
            userMessageId: deps.submittedUserTurnKey, assistantMessageId: tip?.id };
          const proof = reconcile(record, boundary);
          if (proof.status !== 'matched_complete') return proof;
          const [message] = await projectHistory(record, expected.conversationId, tip.id);
          if (!deps.url && location.href !== page.href) return unavailable('page_conversation_changed');
          controller.signal.throwIfAborted();
          if (!message?.text?.trim() || JSON.stringify(message).length > 500_000) return unavailable('unsupported_reply');
          return { ...proof, message };
        }
        const messages = await projectHistory(record, expected.conversationId, expected.sourceMessageId, deps);
        if (!deps.url && location.href !== page.href) return unavailable('page_conversation_changed');
        controller.signal.throwIfAborted();
        if (!messages) return unavailable('unsupported_record');
        if (JSON.stringify(messages).length > 500_000) return unavailable('history_too_large');
        const branch = currentBranch(record);
        const availableIds = new Set(messages.map(message => message.id));
        const completedAssistantIds = branch.filter(({ message }) =>
          availableIds.has(message?.id) && completedAssistant(message)).map(({ message }) => message.id);
        const partial = branch.some(({ message }) =>
          message?.author?.role === 'assistant' && message.status === 'in_progress');
        if (authenticatedOptions !== options) {
          authenticatedConversations.delete(url);
          authenticatedConversations.add(url);
          if (authenticatedConversations.size > MAX_AUTHENTICATED_CONVERSATIONS) {
            authenticatedConversations.delete(authenticatedConversations.values().next().value);
          }
        }
        return { status: 'available', source: 'conversation-record', conversationId: expected.conversationId,
          ...(typeof record.title === 'string' && record.title.trim() ? { title: record.title.trim().slice(0, 256) } : {}),
          messages, completedAssistantIds, partial, initialStatus, authRetry, stage: 'complete', elapsedMs: Date.now() - started };
      }
      return { ...reconcile(record, expected, observedAnswer), checkedAt: Date.now() };
    } catch (error) {
      if (error?.code === 'CHATGPT_RATE_LIMIT') return unavailable('http_429');
      return unavailable(controller.signal.aborted ? controller.signal.reason : 'record_unavailable');
    } finally {
      clearTimeout(timer);
      deps.signal?.removeEventListener('abort', cancel);
    }
  }

  globalThis.ChatGptConversationReconciliation = Object.freeze({
    createResult, reconcile, read, readHistory, projectHistory, readGeneratedFile, readUploadedFile, fetchChatGpt,
  });
})();
