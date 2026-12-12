import { EventEmitter } from 'node:events';
import { WebSocketServer } from './runtime/ws.js';
import { sendWebSocketFrame } from './runtime/wsSend.js';
import { config } from './config.js';
import { safeJsonParse } from './protocol.js';
import { secureTokenEqual } from './security/token.js';
import { ExistingChatConnector } from './turn/existingChatConnector.js';
import { createPromptLoopRpc } from './turn/promptLoopRpc.js';
import { loopPrompt } from './turn/promptLoopRules.js';
import { canResolveUnsent } from './turn/conversationHistoryView.js';
import { publicThread } from './turn/turnManagerSupport.js';
import { AsyncMutex } from './mutex.js';
import { isConcreteChatSessionId } from './browserLaunch.js';
import { sessionIdFromClient } from './bridge/clientSelection.js';
import {
  extensionClientMatchesBundle,
  maybeReloadExtensionAtStartup,
  readBundledExtensionInfo,
} from './extensionStartup.js';

function getClientIp(req) { return req.socket?.remoteAddress || ''; }
function isLocalAddress(address) { return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address) || address.endsWith(':127.0.0.1'); }
function tokenFromUpgrade(req) {
  const auth = String(req.headers.authorization || '');
  const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1];
  if (bearer) return bearer;
  try { return new URL(req.url, 'http://127.0.0.1').searchParams.get('token') || ''; } catch { return ''; }
}
function tokenFromPayload(payload = {}) { return String(payload.token || payload.apiToken || payload.api_token || ''); }
function rpcError(id, code, message, data) { return { id, error: { code, message, ...(data ? { data } : {}) } }; }
function rpcResult(id, result) { return { id, result }; }
function wantsAuth() { return Boolean(config.apiToken); }
const CHAT_REFRESH_NOTIFICATIONS = new Set([
  'item/started', 'item/agentMessage/completed', 'item/steering/created',
  'prompt.sent', 'request.retry.accepted',
  'turn/queued', 'turn/started', 'turn/completed', 'turn/completed_without_artifact',
  'turn/failed', 'turn/interrupted', 'turn/cancelled',
]);
const DEFAULT_CHAT_TITLES = /^(?:chatgpt(?: bridge thread)?|new (?:chat|thread)|untitled|untitled chat|новый чат)$/i;

function followsChatGPTTitle(thread) {
  const source = thread.metadata?.chatTitleSource;
  return !thread.archived && (source === 'chatgpt' || (!source && DEFAULT_CHAT_TITLES.test(thread.title)));
}

function chatNotification(method, params) {
  if (method === 'item/agentMessage/delta') {
    return { turnId: params.turnId, itemId: params.itemId, text: params.text };
  }
  if (method === 'item/agentMessage/sources' || method === 'item/agentMessage/references') {
    return { turnId: params.turnId, threadId: params.threadId };
  }
  if (CHAT_REFRESH_NOTIFICATIONS.has(method)) {
    return { turnId: params.turnId || params.turn?.id || params.item?.turnId };
  }
  if (method === 'request.error') return { code: params.code };
  if (method.startsWith('thread/')) return {};
  if (['loop/updated', 'browser.rate_limit', 'item/artifact/created', 'item/artifact/updated', 'thinking.snapshot', 'assistant.progress.snapshot',
    'item/reasoning/snapshot', 'item/reasoning/completed'].includes(method)) {
    const { event, ...visible } = params;
    return visible;
  }
  return null;
}

function chatItem(item) {
  if (item.type !== 'agent_message' || !item.content || typeof item.content !== 'object') return item;
  const { blocks, codeBlocks, codeBlockDiagnostics, parserAudit, ...content } = item.content;
  return { ...item, content };
}

export class CodexRpcServer extends EventEmitter {
  #historyActions = new AsyncMutex();
  #turnStarts = new AsyncMutex();
  #extensionUpdates = new AsyncMutex();
  #extensionUpdating = false;

  constructor({ turnManager, bridge, fileStore, metadataStore, eventBus, projectService = null, extensionUpdater = null }) {
    super();
    this.turnManager = turnManager;
    this.bridge = bridge;
    this.fileStore = fileStore;
    this.metadataStore = metadataStore;
    this.eventBus = eventBus;
    this.projectService = projectService;
    this.extensionUpdater = extensionUpdater || {
      readBundledExtensionInfo,
      maybeReloadExtensionAtStartup,
    };
    this.existingChats = new ExistingChatConnector({ bridge, turnManager, metadataStore });
    const loopRpc = createPromptLoopRpc({ turnManager, fileStore, metadataStore, bridge, projectService,
      existingChats: this.existingChats, notify: (loop) => this.broadcast('loop/updated', { loop }) });
    this.promptLoops = loopRpc.loops;
    this.loopMethods = loopRpc.methods;
    this.wss = null;
    this.clients = new Set();
    this.turnManager?.on('notification', (note) => this.broadcast(note.method, note.params));
  }

  #onBrowserRateLimit = ({ type, requestId, data }) => {
    if (type === 'browser.rate_limit') this.broadcast(type, { ...data, requestId });
  };

  attach(server) {
    if (this.wss) return;
    this.eventBus?.on('event', this.#onBrowserRateLimit);
    this.wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const pathname = (() => { try { return new URL(req.url, 'http://127.0.0.1').pathname; } catch { return ''; } })();
      if (pathname !== '/codex/ws') return;
      if (!this.#isUpgradeAllowed(req)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws, req));
    });
    this.wss.on('connection', (ws) => this.#handleConnection(ws));
  }

  close() {
    this.eventBus?.off('event', this.#onBrowserRateLimit);
    for (const client of this.clients) {
      try { client.close(1001, 'Server shutting down'); } catch {}
    }
    this.clients.clear();
    this.wss?.close();
    this.wss = null;
  }

  broadcast(method, params = {}) {
    let fullPayload;
    let chatPayload;
    for (const client of this.clients) {
      if (client.readyState !== 1) continue;
      if (client.chatView) {
        if (chatPayload === undefined) {
          const visible = chatNotification(method, params);
          chatPayload = visible ? JSON.stringify({ method, params: visible }) : null;
        }
        if (chatPayload) sendWebSocketFrame(client, chatPayload);
      } else {
        fullPayload ||= JSON.stringify({ method, params });
        sendWebSocketFrame(client, fullPayload);
      }
    }
  }

  async handleMessage(payload = {}, { trusted = false } = {}) {
    const id = payload.id ?? null;
    const method = String(payload.method || '');
    const params = payload.params && typeof payload.params === 'object' ? payload.params : {};
    if (!method) return rpcError(id, -32600, 'Missing method');
    if (!trusted && wantsAuth() && method !== 'initialize' && !secureTokenEqual(tokenFromPayload(params), config.apiToken)) {
      return rpcError(id, 401, 'Unauthorized: missing or invalid API_TOKEN');
    }
    try {
      return rpcResult(id, await this.#dispatch(method, params));
    } catch (err) {
      return rpcError(id, err.code || -32000, err.message || 'Request failed', err.extra);
    }
  }

  async #dispatch(method, params) {
    if (method.startsWith('loop/') || method.startsWith('thread/') || method === 'turn/start') await this.promptLoops.ready;
    const loopMethod = this.loopMethods.get(method);
    if (loopMethod) return loopMethod(params);
    switch (method) {
      case 'initialize': return this.#initialize();
      case 'thread/list': return this.#threadList(params);
      case 'thread/create': return { thread: await this.turnManager.createThread(params) };
      case 'thread/existing/list': return this.existingChats.list(params);
      case 'thread/attach': return this.existingChats.attach(params);
      case 'thread/history/refresh': {
        if (this.promptLoops.get(params.threadId)?.status === 'running') {
          const thread = await this.turnManager.getThread(params.threadId);
          return { thread, reused: true, refreshed: false };
        }
        const result = await this.existingChats.refresh(params);
        if (!params.includeItems || (!result.refreshed && !result.liveChanged)) return result;
        return { ...result, ...await this.#threadGet({ threadId: params.threadId, view: 'chat', includeItems: true }) };
      }
      case 'thread/history/dismiss': return this.#resolveUnsent(params, false);
      case 'thread/history/retry': return this.#resolveUnsent(params, true);
      case 'thread/history/regenerate': return this.#turnStarts.runExclusive(async () => {
        if (this.promptLoops.get(params.threadId)?.status === 'running') throw new Error('Stop the active prompt loop before regenerating');
        return await this.existingChats.regenerate(params);
      });
      case 'thread/history/edit': return this.#turnStarts.runExclusive(async () => {
        if (this.promptLoops.get(params.threadId)?.status === 'running') throw new Error('Stop the active prompt loop before editing');
        return await this.existingChats.editUserMessage(params);
      });
      case 'thread/history/version': return this.#turnStarts.runExclusive(async () => {
        if (this.promptLoops.get(params.threadId)?.status === 'running') throw new Error('Stop the active prompt loop before viewing versions');
        return await this.existingChats.readVersion(params);
      });
      case 'thread/get': return this.#threadGet(params);
      case 'thread/reconcile': return this.#threadReconcile(params);
      case 'thread/rebuild': return this.#turnStarts.runExclusive(async () => {
        const threadId = String(params.threadId || params.id || '').trim();
        if (!threadId) throw new Error('No threadId provided');
        await this.promptLoops.ready;
        if (this.promptLoops.get(threadId)?.status === 'running') {
          throw new Error('Stop the active Loop before rebuilding this chat');
        }
        const keepTurnIds = this.promptLoops.rebuildTurnIds(threadId);
        const result = await this.existingChats.rebuild({ threadId, sourceClientId: params.sourceClientId, keepTurnIds });
        this.broadcast('thread/updated', { thread: result.thread });
        return result;
      });
      case 'thread/rename': return this.#threadRename(params);
      case 'thread/archive': return this.#threadArchive(params, true);
      case 'thread/delete': return this.#threadArchive(params, true);
      case 'turn/start': return this.#turnStart(params);
      case 'loop/start': return this.#loopStart(params);
      case 'loop/continue': return this.#turnStarts.runExclusive(() => {
        if (this.existingChats.isBranchChanging(params.threadId)) throw new Error('Wait for ChatGPT to finish changing the conversation');
        return this.promptLoops.continueSaved(params);
      });
      case 'loop/recover': return this.#turnStarts.runExclusive(() => {
        if (this.existingChats.isBranchChanging(params.threadId)) throw new Error('Wait for ChatGPT to finish changing the conversation');
        return this.promptLoops.recover(params);
      });
      case 'turn/get': return this.#turnGet(params);
      case 'turn/list': return { turns: (await this.turnManager.listTurns(params)).map(turn => this.#withTurnActivity(turn)) };
      case 'turn/interrupt': return this.#turnInterrupt(params);
      case 'turn/steer': return this.turnManager.steerTurn(params.turnId, params.message);
      case 'browser/tabs/open': return this.#openBrowserTab(params);
      case 'browser/extension/status': return this.#extensionStatus();
      case 'browser/extension/update': return this.#extensionUpdate(params);
      case 'browser/rateLimits': return this.bridge.browserRateLimits?.() || null;
      case 'browser/rateLimits/update': return this.bridge.updateBrowserRateLimits?.(params) || null;
      case 'models/list': return await this.bridge.listModels({ sourceClientId: params.sourceClientId, timeoutMs: Number(params.timeoutMs) || 10_000, allowPartial: params.allowPartial === true });
      case 'efforts/list': return await this.bridge.listEfforts({ sourceClientId: params.sourceClientId, timeoutMs: Number(params.timeoutMs) || 10_000 });
      case 'intelligence/apply': {
        const sourceClientId = String(params.sourceClientId || '').trim();
        const model = String(params.model || '').trim();
        const effort = String(params.effort || '').trim();
        if (!sourceClientId || (!model && !effort)) throw new Error('Choose a ChatGPT tab and a model or reasoning effort');
        return await this.#turnStarts.runExclusive(() => this.bridge.applyIntelligence({ model, effort }, { sourceClientId }));
      }
      case 'file/upload': return this.#fileUpload(params);
      case 'artifact/download': return this.#artifactDownload(params);
      case 'project/open': return this.#projectOpen(params);
      case 'project/scan': return this.#projectScan(params);
      case 'project/pack': return this.#projectPack(params);
      default: {
        const err = new Error(`Unknown method: ${method}`);
        err.code = -32601;
        throw err;
      }
    }
  }

  #initialize() {
    return {
      server: { name: 'chatgpt-browser-bridge-node', protocol: 'codex-like', version: 1 },
      capabilities: {
        threads: true,
        turns: true,
        items: true,
        streamingItems: true,
        steering: typeof this.turnManager?.steerTurn === 'function',
        browserTabOpening: typeof this.bridge?.openBrowserTab === 'function',
        artifacts: true,
        threadArtifactReconciliation: true,
        existingChatAttachment: true,
        promptLoops: Boolean(this.turnManager?.startTurn && this.turnManager?.on),
        files: true,
        projectPackaging: Boolean(this.projectService),
        fileEdits: 'zip-artifact',
        shellCommands: false,
        workflowCommands: false,
        worktrees: false,
        sandbox: false,
        transports: { websocket: true, stdio: true, rest: true },
      },
    };
  }

  async #threadGet(params) {
    const id = params.threadId || params.id;
    if (!id) throw new Error('No threadId provided');
    const thread = await this.turnManager.getThread(id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    const chatView = params.view === 'chat';
    const turns = params.includeTurns === false && !params.includeItems
      ? undefined : await this.turnManager.listTurns({ threadId: id, limit: params.includeItems ? 1000 : 100,
        outputView: chatView ? 'artifacts' : undefined });
    const view = params.includeItems ? await this.existingChats.historyView(
      await this.metadataStore.getThread(id), await this.turnManager.getItems({ threadId: id, limit: 5000 }), turns,
    ) : {};
    if (chatView && view.items) view.items = await this.#chatItems(view.items);
    return { thread, ...(params.includeTurns !== false && turns ? { turns: turns.map(turn => this.#withTurnActivity(turn)) } : {}), ...view };
  }

  #withTurnActivity(turn) {
    if (!['queued', 'running'].includes(turn.status) || !this.turnManager.isTurnActive) return turn;
    const active = this.turnManager.isTurnActive(turn.id);
    return { ...turn, active, activity: active ? this.bridge?.turnActivity?.(turn.id) : undefined };
  }

  async #chatItems(items) {
    const records = new Map();
    return Promise.all(items.map(async (item) => {
      const ids = item.content?.attachments;
      if (item.type !== 'user_message') return chatItem(item);
      const history = item.content?.historyAttachments || [];
      const attachments = Array.isArray(ids) && typeof this.fileStore?.get === 'function' ? await Promise.all(ids.map(async (id) => {
        if (!records.has(id)) records.set(id, this.fileStore.get(id));
        const file = await records.get(id);
        return file ? { fileId: id, name: file.name, size: file.size, mime: file.mime } : null;
      })) : [];
      const local = attachments.filter(Boolean);
      const matched = new Set();
      const additional = [];
      for (const file of history) {
        const index = local.findIndex((entry, i) => !matched.has(i) && entry.name === file.name
          && (entry.size == null || file.size == null || entry.size === file.size));
        if (index >= 0) matched.add(index);
        else additional.push(file);
      }
      return local.length || additional.length ? { ...item, attachments: [...local, ...additional] } : item;
    }));
  }

  async #resolveUnsent(params, retry) {
    return await this.#historyActions.runExclusive(async () => {
      const turn = await this.turnManager.getTurn(params.turnId);
      const thread = turn && await this.metadataStore.getThread(turn.threadId);
      if (!thread || thread.archived || thread.id !== params.threadId) {
        throw new Error('Choose an unsuccessful local prompt in this chat');
      }
      if (this.promptLoops.get(thread.id)?.status === 'running') throw new Error('Stop the active prompt loop first');
      const turns = await this.turnManager.listTurns({ threadId: thread.id, limit: 1000 });
      const { items } = await this.existingChats.historyView(thread,
        await this.turnManager.getItems({ threadId: thread.id, limit: 5000 }), turns);
      const user = items.find(item => item.turnId === turn.id && item.type === 'user_message');
      if (!canResolveUnsent(user)) throw new Error('This prompt is no longer an unresolved local attempt. Refresh history.');
      if (retry && user.delivery.retryBlocked) {
        throw new Error('Bridge cannot prove the Loop prompt was unsent. Inspect the conversation before starting a new prompt.');
      }
      if (retry && user.delivery.state === 'unconfirmed' && params.confirmUncertain !== true) {
        throw new Error('ChatGPT may already have accepted this prompt. Confirm before retrying.');
      }
      let next = null;
      let loop = null;
      if (retry) {
        if (turns.some(item => !['completed', 'completed_without_artifact', 'failed', 'cancelled', 'interrupted'].includes(item.status))) {
          throw new Error('Wait for the current turn to finish before retrying');
        }
        const { metadata = {}, ...input } = turn.input || {};
        const { promptLoopId, promptLoopIteration, promptLoopMarker, promptLoopTask, promptLoopSignals, ...rest } = metadata;
        const sourceClientId = params.sourceClientId || input.sourceClientId;
        const retryLoop = user.delivery.loop === true;
        if (promptLoopId && (!sourceClientId || (!retryLoop && !thread.sessionId))) {
          throw new Error('Choose a ChatGPT tab before retrying this Loop message');
        }
        let message = input.message || '';
        if (promptLoopId && promptLoopTask) {
          message = promptLoopTask;
        } else if (promptLoopId) {
          const protocolStart = message.lastIndexOf('\n\n[Completion protocol]\n');
          const marker = promptLoopMarker || message.slice(protocolStart).match(/BRIDGEDONE-[a-f0-9]{48}/)?.[0];
          if (protocolStart >= 0 && marker) {
            const original = message.slice(0, protocolStart);
            if (loopPrompt(original, marker, promptLoopIteration) === message || !promptLoopMarker) message = original;
          }
        }
        const retryInput = {
          ...input, message, input: message === input.message ? input.input : message,
          threadId: thread.id, sessionId: thread.sessionId || '',
          sessionPolicy: thread.sessionId ? 'reuse' : input.sessionPolicy, newSession: !thread.sessionId && input.sessionPolicy === 'new_per_turn',
          sourceClientId,
          metadata: { ...rest, retriedTurnId: turn.id },
          idempotencyKey: `history-retry:${turn.id}`,
        };
        let result;
        if (retryLoop) {
          const previous = this.promptLoops.list(thread.id).find(run => run.id === promptLoopId && run.turnId === turn.id);
          if (!previous || previous.currentThreadId !== thread.id || previous.status !== 'failed') {
            throw new Error('This Loop attempt is no longer available for retry.');
          }
          result = await this.#loopStart({ ...retryInput, sessionPolicy: undefined, autoOpenTab: false, rules: previous.policy });
          loop = result.loop;
        } else {
          const loopBinding = promptLoopId ? { sourceClientId, sessionId: thread.sessionId } : undefined;
          result = await this.#turnStart(retryInput, { loopBinding });
        }
        next = result.turn;
      }
      // Hide the local attempt from the transcript only. Keep the turn,
      // events and artifacts for diagnostics; never mutate ChatGPT history.
      const stored = await this.metadataStore.getItem(user.id);
      if (stored) await this.metadataStore.updateItem(user.id, { content: { ...stored.content, historyDismissed: true } });
      return { dismissed: true, ...(next ? { turn: next } : {}), ...(loop ? { loop } : {}) };
    });
  }

  async #threadReconcile(params) {
    const id = params.threadId || params.id;
    if (!id) throw new Error('No threadId provided');
    const thread = await this.turnManager.getThread(id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    const sessionId = String(thread.sessionId || '');
    if (!sessionId) return { available: false, reason: 'thread_has_no_session', sessionId, candidates: [] };
    const historyFilesOnly = params.historyFilesOnly === true;
    const recover = historyFilesOnly ? this.bridge?.readConversationHistory : this.bridge?.recoverResponses;
    if (typeof recover !== 'function' || typeof this.bridge?.health !== 'function') {
      return { available: false, reason: 'recovery_unavailable', sessionId, candidates: [] };
    }

    const health = this.bridge.health();
    const matches = (health?.clients || []).filter((client) => client?.compatible !== false
      && (sessionIdFromClient(client) || client.sessionId) === sessionId);
    const requestedSource = String(params.sourceClientId || '');
    let source = requestedSource ? matches.find((client) => client.id === requestedSource) : null;
    if (!requestedSource && health?.selectedClientId) source = matches.find((client) => client.id === health.selectedClientId) || null;
    if (!requestedSource && !source && matches.length === 1) [source] = matches;
    if (!source) return {
      available: false,
      reason: matches.length > 1 ? 'session_client_ambiguous' : 'session_not_connected',
      sessionId,
      candidates: [],
    };

    if (historyFilesOnly) {
      if (source.quarantined) {
        return { available: false, reason: 'recovery_unavailable', sessionId, candidates: [] };
      }
      const candidates = await this.existingChats.recoverHistoryFileCandidates(thread, source.id);
      return { available: true, sessionId, sourceClientId: source.id, candidates };
    }

    // Keep the expensive DOM scan off a leased tab.
    if (source.quarantined || source.activeRequest?.requestId || source.releasePending
      || this.promptLoops.get(id)?.status === 'running') {
      return { available: false, reason: 'session_client_busy', sessionId, candidates: [] };
    }
    const candidates = await this.bridge.recoverResponses({
      sourceClientId: source.id,
      limit: Math.max(1, Math.min(10, Number(params.limit) || 10)),
      timeoutMs: Math.max(2_000, Math.min(30_000, Number(params.timeoutMs) || 15_000)),
    });
    return { available: true, sessionId, sourceClientId: source.id, candidates };
  }

  async #threadList(params) {
    let threads = await this.turnManager.listThreads(params);
    if (!params.includeActivity) return { threads };
    const titles = new Map();
    for (const client of this.bridge?.health?.()?.clients || []) {
      const sessionId = sessionIdFromClient(client);
      if (!client.ready || client.quarantined || client.compatible === false
        || client.compatibility?.compatible === false || !isConcreteChatSessionId(sessionId)) continue;
      const title = [client.title, client.session?.title].map(value => String(value || '').trim())
        .find(value => value && value !== sessionId && !DEFAULT_CHAT_TITLES.test(value) && !/[\r\n]/.test(value));
      if (!title) continue;
      titles.set(sessionId, !titles.has(sessionId) || titles.get(sessionId) === title ? title : '');
    }
    threads = await Promise.all(threads.map(async thread => {
      const title = titles.get(thread.sessionId);
      if (!title || title === thread.title || !followsChatGPTTitle(thread)) return thread;
      const updated = await this.metadataStore.updateThread(thread.id, { title }, {
        when: current => current.sessionId === thread.sessionId && followsChatGPTTitle(current) && current.title !== title,
        metadataPatch: { chatTitleSource: 'chatgpt' },
      });
      return publicThread(updated) || thread;
    }));
    const turns = await this.metadataStore.listThreadActivity(threads.map(thread => thread.id));
    const loops = this.promptLoops.activity();
    const latest = new Map(), active = new Set();
    for (const turn of turns) {
      if (!latest.has(turn.threadId)) latest.set(turn.threadId, turn);
      if (['queued', 'running'].includes(turn.status) && this.turnManager.isTurnActive(turn.id)) active.add(turn.threadId);
    }
    return { threads: threads.map(thread => {
      const loop = loops.get(thread.id);
      if (loop?.status === 'running' || active.has(thread.id)) return { ...thread, activity: 'running' };
      const turn = latest.get(thread.id);
      const useLoop = loop && (!turn || loop.turnId === turn.id || loop.at > Date.parse(turn.updatedAt));
      const status = useLoop ? loop.status : turn?.status;
      if (status === 'completed_without_artifact') return { ...thread, activity: 'failed' };
      return ['paused', 'failed', 'blocked', 'limit', 'interrupted'].includes(status) ? { ...thread, activity: status } : thread;
    }) };
  }

  async #threadArchive(params, archived) {
    return this.#turnStarts.runExclusive(async () => {
      const id = params.threadId || params.id;
      if (!id) throw new Error('No threadId provided');
      if (this.promptLoops.get(id)?.status === 'running') throw new Error('Stop the active prompt loop before archiving');
      for (const status of ['running', 'queued']) {
        const turns = await this.turnManager.listTurns({ threadId: id, status });
        if (turns.some(turn => this.turnManager.isTurnActive?.(turn.id))) {
          throw new Error('Wait for the current turn to finish before removing this chat.');
        }
      }
      const thread = await this.metadataStore.updateThread(id, { archived });
      if (!thread) throw new Error(`Thread not found: ${id}`);
      this.broadcast('thread/updated', { thread });
      return { thread };
    });
  }

  async #threadRename({ threadId, title }) {
    if (!threadId) throw new Error('No threadId provided');
    const name = typeof title === 'string' ? title.trim() : '';
    if (!name || name.length > 160 || /[\r\n]/.test(name)) {
      throw new Error('Enter a single-line chat name of up to 160 characters.');
    }
    const thread = publicThread(await this.metadataStore.updateThread(threadId, { title: name }, { metadataPatch: { chatTitleSource: 'local' } }));
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    this.broadcast('thread/updated', { thread });
    return { thread };
  }

  async #loopStart(params) {
    return this.#turnStarts.runExclusive(() => {
      if (this.existingChats.isBranchChanging(params.threadId || params.thread_id)) {
        throw new Error('Wait for ChatGPT to finish changing the conversation');
      }
      return this.promptLoops.start(params);
    });
  }

  async #turnStart(params, { loopBinding } = {}) {
    return this.#turnStarts.runExclusive(async () => {
      if (this.existingChats.isBranchChanging(params.threadId || params.thread_id)) throw new Error('Wait for ChatGPT to finish changing the conversation');
      if (this.promptLoops.get(params.threadId || params.thread_id)?.status === 'running') throw new Error('Stop the active prompt loop before sending another message');
      const { turn, reused } = await this.turnManager.startTurn(params, { idempotencyKey: params.idempotencyKey || params.idempotency_key || '', loopBinding });
      return { turn, reused };
    });
  }

  async #turnGet(params) {
    const id = params.turnId || params.id;
    if (!id) throw new Error('No turnId provided');
    const chatView = params.view === 'chat';
    const turn = await this.turnManager.getTurn(id, { outputView: chatView ? 'artifacts' : undefined });
    if (!turn) throw new Error(`Turn not found: ${id}`);
    const items = await this.turnManager.getItems({ turnId: id });
    return { turn: this.#withTurnActivity(turn), items: chatView ? await this.#chatItems(items) : items };
  }

  async #turnInterrupt(params) {
    const id = params.turnId || params.id;
    if (!id) throw new Error('No turnId provided');
    const current = await this.turnManager.getTurn(id);
    if (current && this.#withTurnActivity(current).active === false) {
      throw new Error('This turn is no longer running. Refresh history to check its result.');
    }
    const turn = await this.turnManager.cancelTurn(id, params.reason || 'Interrupted by client');
    if (!turn) throw new Error(`Turn not found: ${id}`);
    return { turn };
  }

  async #openBrowserTab(params) {
    const sessionId = String(params.sessionId || '').trim();
    if (sessionId && !isConcreteChatSessionId(sessionId)) throw new Error('Invalid ChatGPT conversation ID');
    const opened = await this.bridge.openBrowserTab({
      sourceClientId: String(params.sourceClientId || '').trim(),
      allowSystemFallback: true,
      active: params.active !== false,
      ...(sessionId ? { url: `https://chatgpt.com/c/${encodeURIComponent(sessionId)}` } : {}),
    });
    return { sourceClientId: opened.client.id, browserTabId: opened.tabId ?? opened.client.browserTabId ?? null };
  }

  async #extensionStatus() {
    const info = await this.extensionUpdater.readBundledExtensionInfo();
    const health = await Promise.resolve(this.bridge?.health?.() || {});
    const clients = Array.isArray(health.clients) ? health.clients : [];
    const connected = clients.filter((client) => client?.ready);
    const outdated = connected.filter((client) => !extensionClientMatchesBundle(client, info));
    const incompatible = connected.filter((client) => client.compatible === false || client.compatibility?.compatible === false);
    const activeClient = connected.find((client) => client.id === health.selectedClientId || client.id === health.activeClient?.id) || null;
    const referenceClient = outdated[0] || activeClient || connected[0] || null;
    const canReload = connected.some((client) => Number(client.extensionProtocolVersion) === 5);
    const trackedTurns = (this.turnManager?.controllers?.size || 0) + (this.turnManager?.turnQueue?.size || 0);
    const bridgeActive = Array.isArray(health.activeRequests)
      ? health.activeRequests.length
      : Number(health.activeRequestCount ?? (health.activeRequest ? 1 : 0)) || 0;
    const activeRequestsCount = Math.max(trackedTurns, bridgeActive);
    let activeLoopsCount = 0;
    for (const item of this.promptLoops?.activity?.()?.values() || []) {
      if (item?.status === 'running' || item?.status === 'paused') activeLoopsCount += 1;
    }
    return {
      bundledVersion: String(info.version || ''),
      bundledContentVersion: String(info.contentVersion || ''),
      bundledBundleId: String(info.bundleId || ''),
      connectedCount: connected.length,
      outdatedCount: outdated.length,
      incompatibleCount: incompatible.length,
      connectedVersion: String(referenceClient?.extensionVersion || ''),
      connectedContentVersion: String(referenceClient?.clientVersion || ''),
      connectedBundleId: String(referenceClient?.extensionBundleId || ''),
      updateAvailable: outdated.length > 0,
      incompatible: incompatible.length > 0,
      canReload,
      activeRequestsCount,
      browserLeasesCount: connected.filter((client) => client.activeRequest?.requestId || client.releasePending || client.quarantined).length,
      activeLoopsCount,
      updating: this.#extensionUpdating,
    };
  }

  async #extensionUpdate(params = {}) {
    if (typeof this.bridge?.reloadExtension !== 'function') {
      throw new Error('Extension reload is not supported by this bridge');
    }
    return this.#extensionUpdates.runExclusive(async () => {
      this.#extensionUpdating = true;
      try {
        const result = await this.extensionUpdater.maybeReloadExtensionAtStartup({
          policy: 'always',
          mode: 'webui',
          reloadTabs: params.reloadTabs !== false,
          preferredClientId: String(params.sourceClientId || '').trim(),
          initialWaitTimeoutMs: 2_500,
          reloadTimeoutMs: Number(params.timeoutMs) || 30_000,
          getHealth: async () => await Promise.resolve(this.bridge.health()),
          reload: async (options) => await this.bridge.reloadExtension(options),
        });
        return {
          status: result.status,
          reason: result.reason || '',
          bundledVersion: String(result.version || ''),
          bundledContentVersion: String(result.contentVersion || ''),
          reconnectedVersion: String(result.reconnectedVersion || result.connectedVersion || ''),
          reconnectedContentVersion: String(result.reconnectedContentVersion || result.connectedContentVersion || ''),
          deployed: Boolean(result.deployment?.deployed),
        };
      } finally {
        this.#extensionUpdating = false;
      }
    });
  }

  async #fileUpload(params) {
    const file = params.path
      ? await this.fileStore.importLocalPath({ filePath: params.path, name: params.name, mime: params.mime || params.type, source: 'webui-library' })
      : await this.fileStore.putUpload({ name: params.name, mime: params.mime || params.type, contentBase64: params.contentBase64 || params.content_base64, content: params.content });
    return { file };
  }

  async #artifactDownload(params) {
    const artifactId = params.artifactId || params.id;
    if (!artifactId) throw new Error('No artifactId provided');
    const historySourceClientId = typeof params.sourceClientId === 'string' ? params.sourceClientId.trim() : '';
    const file = await this.bridge.fetchArtifact(artifactId, { historySourceClientId });
    return { file };
  }

  async #projectOpen(params) {
    if (!this.projectService) throw new Error('Project service is not available');
    const cwd = params.cwd || params.path || '';
    if (!cwd) throw new Error('No cwd provided');
    const thread = params.createThread === false ? null : await this.turnManager.createThread({ title: params.title || (cwd ? cwd.split(/[\/]/).pop() : 'Project'), cwd, metadata: { project: true } });
    const project = await this.projectService.open(cwd, { threadId: thread?.id || params.threadId || '', title: params.title || '' });
    return { project, ...(thread ? { thread } : {}) };
  }

  async #projectScan(params) {
    if (!this.projectService) throw new Error('Project service is not available');
    const cwd = params.cwd || params.path || '';
    if (!cwd) throw new Error('No cwd provided');
    return { scan: await this.projectService.scan(cwd, params) };
  }

  async #projectPack(params) {
    if (!this.projectService) throw new Error('Project service is not available');
    const cwd = params.cwd || params.path || '';
    if (!cwd) throw new Error('No cwd provided');
    return { pack: await this.projectService.pack(cwd, params) };
  }

  #handleConnection(ws) {
    this.clients.add(ws);
    ws.on('message', async (raw) => {
      const payload = safeJsonParse(String(raw));
      if (!payload || typeof payload !== 'object') return;
      if (payload.method === 'initialize') ws.chatView = payload.params?.view === 'chat';
      const response = await this.handleMessage(payload);
      if (response && payload.id !== undefined && ws.readyState === 1) sendWebSocketFrame(ws, JSON.stringify(response));
    });
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
  }

  #isUpgradeAllowed(req) {
    if (!isLocalAddress(getClientIp(req))) return false;
    if (!wantsAuth()) return true;
    return secureTokenEqual(tokenFromUpgrade(req), config.apiToken);
  }
}

export async function runCodexStdio(rpcServer, { input = process.stdin, output = process.stdout } = {}) {
  input.setEncoding('utf8');
  let buffer = '';
  for await (const chunk of input) {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const payload = safeJsonParse(line);
      const response = payload && typeof payload === 'object'
        ? await rpcServer.handleMessage(payload, { trusted: true })
        : rpcError(null, -32700, 'Parse error');
      if (response && payload?.id !== undefined) output.write(`${JSON.stringify(response)}\n`);
    }
  }
}
