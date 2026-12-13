import { once } from 'node:events';
import WebSocket from '../../../src/runtime/ws.js';
import { cleanupLoopEvidenceTab } from '../loop-tab-cleanup.js';

const zipName = 'bridge-loop-checkpoint.zip';
const noteName = 'bridge-loop-note.txt';
const handoff = `Loop checkpoint handoff. Read ${noteName} and alpha.txt inside {{checkpointName}}. Report their two short contents, then use the exact completion marker on the last line.`;

async function openRpc(options) {
  const url = new URL('/codex/ws', options.baseUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(url, { headers: options.apiToken ? { Authorization: `Bearer ${options.apiToken}` } : {} });
  await once(socket, 'open');
  let sequence = 0;
  return {
    close: () => socket.close(),
    notifications(method, callback) {
      const receive = raw => {
        const note = JSON.parse(String(raw));
        if (note.method === method) callback(note.params);
      };
      socket.on('message', receive);
      return () => socket.off('message', receive);
    },
    call(method, params = {}) {
      const id = ++sequence;
      return new Promise((resolve, reject) => {
        const finish = (error, result) => {
          clearTimeout(timer);
          socket.off('message', receive);
          socket.off('error', finish);
          if (error) reject(error);
          else resolve(result);
        };
        const receive = raw => {
          const response = JSON.parse(String(raw));
          if (response.id !== id) return;
          finish(response.error ? Object.assign(new Error(response.error.message), { code: response.error.code }) : null, response.result);
        };
        const timer = setTimeout(() => finish(new Error(`Timed out in Codex RPC ${method}`)), 25_000);
        socket.on('message', receive);
        socket.once('error', finish);
        socket.send(JSON.stringify({ id, method, params: { ...params, token: options.apiToken } }));
      });
    },
  };
}

export async function cleanRollover(context, loop, index) {
  const chat = loop?.chats?.[index];
  const opening = loop?.rollovers === index ? loop.pendingRollover : null;
  const browserTabId = chat?.browserTabId ?? opening?.target?.browserTabId ?? opening?.createdBrowserTabId;
  if (!Number.isInteger(browserTabId) || context.options.keepSession) return;
  return cleanupLoopEvidenceTab(context, { browserTabId, sessionId: chat?.sessionId,
    launchToken: `bridge-loop-${loop.id}-${index}` });
}

async function runCase(context, rpc, note, { saturation = false, sessionId, openingLimit = false, turnCap = false } = {}) {
  const { options, testClient, waitUntil, assert } = context;
  const { thread } = await rpc.call('thread/create', { title: 'Bridge Loop checkpoint sample', sessionId });
  const signal = 'When the archive is ready, request a new chat by putting this signal marker on its own line.';
  const message = `Loop checkpoint sample${saturation ? ' with the mock saturation fixture' : ''}. Create one real ZIP file named ${zipName} containing alpha.txt with content LOOP_ALPHA. `
    + (saturation || turnCap ? 'Report that the checkpoint is saved and wait for the next turn.' : 'Include the download link and emit the additional fresh-chat signal. Treat the task as incomplete until the next chat checks the files.');
  const rules = {
    maxIterations: saturation || openingLimit ? 3 : 2, maxMinutes: 5, maxNoProgress: 3,
    contextLimitAction: turnCap ? 'stop' : 'rollover',
    checkpoint: { enabled: true, selector: 'exact', filename: zipName, every: 1 },
    rollover: { max: 1, maxTurnsPerChat: turnCap ? 1 : 0, checkpoint: 'required', openerMode: 'template',
      template: openingLimit ? 'Loop mock replacement opening limit' : handoff },
    signals: saturation || turnCap ? [] : [{ name: 'Fresh chat requested', instruction: signal, action: 'rollover' }],
  };
  const name = turnCap ? 'Per-chat turn cap' : openingLimit ? 'Mock replacement opening limit' : saturation ? 'Mock saturation sample' : 'Owned marker sample';
  const { scenario } = await rpc.call('loop/scenarios/save', { name: `${name} ${context.runId}`, rules, attachments: [note.id] });
  assert.equal(scenario.attachments.length, 1);
  const [savedNote] = scenario.attachments;
  assert.equal(savedNote.name, note.name);
  assert.equal(savedNote.sha256, note.sha256);
  let state;
  let startRequested = false;
  try {
    const preview = await rpc.call('loop/preview', { threadId: thread.id, scenarioId: scenario.id, message });
    assert.deepEqual(preview.attachments.map(file => file.id), [savedNote.id]);
    assert.deepEqual(preview.effectiveAttachments.map(file => file.id), [savedNote.id]);
    startRequested = true;
    const result = await rpc.call('loop/start', { threadId: thread.id, scenarioId: scenario.id,
      sourceClientId: testClient.id, message, idempotencyKey: `e2e-loop-${name}-${context.runId}` });
    state = result.loop;
    state = await waitUntil(async () => {
      state = (await rpc.call('loop/get', { threadId: thread.id })).loop;
      const sourceSession = state?.chats?.[0]?.sessionId;
      if (sourceSession) context.onSourceBound?.(sourceSession);
      return state?.status !== 'running' ? state : null;
    }, { timeoutMs: Math.min(options.turnMaxTimeoutMs || 300_000, 300_000), intervalMs: 650, message: 'Loop rollover and completion' });
    if (!saturation && !openingLimit && !turnCap) context.onEvidence?.({ markerAttempt: {
      status: state.status, phase: state.phase, iterations: state.iteration, rollovers: state.rollovers,
      verifiedCheckpoints: state.checkpoints.length, errorCode: state.decision?.errorCode || state.checkpointStatus?.code,
    } });
    if (openingLimit) {
      assert.equal(state.status, 'blocked', `Loop stopped at ${state.phase}: ${state.reason}`);
      assert.equal(state.decision.rule, 'Rollover limit');
      assert.equal(state.decision.errorCode, 'CHATGPT_CONVERSATION_LIMIT');
      assert.equal(state.rollovers, 1);
      assert.equal(state.iteration, 2);
      const [old, replacement] = state.chats;
      assert.equal(old.sessionId, sessionId);
      assert.ok(replacement.sessionId && replacement.sessionId !== old.sessionId);
      assert.equal(state.history.at(-1).sessionId, replacement.sessionId);
      const { thread: boundThread } = await rpc.call('thread/get', { threadId: replacement.threadId });
      assert.equal(boundThread.sessionId, replacement.sessionId);
      return { evidence: { blocked: true, ownedReplacementTabs: state.rollovers, keptBothChatLinks: true } };
    }
    assert.equal(state.status, 'completed', `Loop stopped at ${state.phase}: ${state.reason}`);
    assert.equal(state.rollovers, 1);
    assert.equal(state.iteration, saturation ? 3 : 2);
    assert.deepEqual(state.chats.map(chat => Boolean(chat.sessionId)), [true, true]);
    const originalSessionId = state.chats[0].sessionId;
    if (sessionId) assert.equal(originalSessionId, sessionId);
    assert.notEqual(state.chats[1].sessionId, originalSessionId);
    assert.notEqual(state.chats[1].browserTabId, testClient.browserTabId);
    if (options.mockChatGpt) {
      const { clients } = await fetch(new URL('/browser/clients', options.baseUrl), {
        headers: options.apiToken ? { Authorization: `Bearer ${options.apiToken}` } : {},
      }).then(response => response.json());
      assert.equal(clients.find(client => client.browserTabId === state.chats[1].browserTabId)?.visibilityState, 'visible');
    }
    const decision = state.history.find(entry => entry.action === 'rollover');
    assert.equal(decision.errorCode || '', saturation ? 'CHATGPT_CONVERSATION_LIMIT' : '');
    if (turnCap) {
      assert.equal(decision.rule, 'Turns per chat');
      assert.deepEqual(state.chats.map(chat => chat.completedTurns), [1, 1]);
    }
    const checkpoint = state.checkpoints.find(file => file.reason === 'Rollover');
    assert.equal(checkpoint?.name, zipName);
    assert.match(checkpoint.sha256, /^[a-f0-9]{64}$/);
    const { turn } = await rpc.call('turn/get', { turnId: state.turnId });
    assert.equal(turn.threadId, state.chats[1].threadId);
    assert.deepEqual(turn.input.attachments, [savedNote.id, checkpoint.id]);
    assert.match(turn.output.answer, /LOOP_ALPHA/);
    assert.match(turn.output.answer, /LOOP_NOTE/);
    const checkpointPreview = await rpc.call('loop/checkpoint/preview', { threadId: thread.id, checkpoint: rules.checkpoint });
    assert.equal(checkpointPreview.checkpoint.state, 'matched');
    assert.equal(checkpointPreview.checkpoint.file.name, zipName);
    assert.equal(checkpointPreview.checkpoint.file.sha256, undefined);
    assert.equal(checkpointPreview.checkpoint.file.id, undefined);
    const evidence = { completion: true, iterations: state.iteration, ownedReplacementTabs: state.rollovers,
      keptOriginalChatLink: true, uploadedNoteAndVerifiedZip: true, checkpointSize: checkpoint.size, testedCheckpointMatch: true,
      trigger: turnCap ? decision.rule : saturation ? 'CHATGPT_CONVERSATION_LIMIT' : 'exact standalone signal' };
    if (!saturation && !turnCap) context.onEvidence?.({ marker: evidence });
    return { originalSessionId, evidence };
  } finally {
    if (!state && startRequested) state = (await rpc.call('loop/get', { threadId: thread.id })).loop;
    if (state?.status === 'running') state = (await rpc.call('loop/stop', { threadId: state.currentThreadId })).loop;
    if (state?.chats?.[0]?.sessionId) context.onSourceBound?.(state.chats[0].sessionId);
    await cleanRollover(context, state, 1);
  }
}

async function checkReadBudget({ testClient, waitUntil, assert }, rpc) {
  const configured = await rpc.call('browser/rateLimits');
  if (configured.read.second.limit !== 1) return null;
  const baseline = await waitUntil(async () => {
    const status = await rpc.call('browser/rateLimits');
    return status.read.second.count === 0 && status.write.second.count === 0 ? status : null;
  }, { timeoutMs: 5_000, intervalMs: 150, message: 'isolated rate windows clear' });
  const events = [];
  const stop = rpc.notifications('browser.rate_limit', event => events.push(event));
  try {
    const params = { sourceClientId: testClient.id, allowPartial: true };
    await Promise.all([rpc.call('models/list', params), rpc.call('models/list', params)]);
    const after = await rpc.call('browser/rateLimits');
    const queued = events.find(event => event.source === 'bridge' && event.category === 'read'
      && event.operation === 'models.list' && event.outcome === 'queued');
    assert.ok(queued, 'The second read must wait for the local one-second window');
    assert.equal(queued.second.limit, 1);
    assert.equal(queued.second.count, 1);
    assert.ok(after.write.minute.count <= baseline.write.minute.count);
    return { operation: queued.operation, category: queued.category, secondLimit: 1, queued: true, writeBudgetUnchanged: true };
  } finally { stop(); }
}

export async function runLoopRolloverScenario(context) {
  const rpc = await openRpc(context.options);
  try {
    const { file } = await rpc.call('file/upload', { name: noteName, mime: 'text/plain', content: 'LOOP_NOTE\n' });
    const { files } = await rpc.call('file/library/list', {});
    const listed = files.find(row => row.id === file.id && row.source === 'bridge');
    context.assert.ok(listed?.selectionIdentity);
    await context.assert.rejects(rpc.call('file/library/select', { id: file.id }), /selection changed/);
    const { file: selected } = await rpc.call('file/library/select', { id: file.id, selectionIdentity: listed.selectionIdentity });
    context.assert.equal(selected.sha256, file.sha256);
    context.onEvidence?.({ librarySelectionPinned: true });
    const marker = await runCase(context, rpc, selected, { sessionId: context.sessionId });
    const typedLimit = context.options.mockChatGpt
      ? await runCase(context, rpc, selected, { sessionId: marker.originalSessionId, saturation: true }) : null;
    const openingLimit = context.options.mockChatGpt
      ? await runCase(context, rpc, selected, { sessionId: marker.originalSessionId, openingLimit: true }) : null;
    const turnCap = context.options.mockChatGpt
      ? await runCase(context, rpc, selected, { sessionId: marker.originalSessionId, turnCap: true }) : null;
    const rateLimit = await checkReadBudget(context, rpc);
    return { librarySelectionPinned: true, marker: marker.evidence, typedLimit: typedLimit?.evidence || null,
      openingLimit: openingLimit?.evidence || null, turnCap: turnCap?.evidence || null, rateLimit };
  } finally { rpc.close(); }
}
