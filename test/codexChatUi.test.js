import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import {
  createTabPickerSync,
  artifactIdentity,
  artifactsFromItem,
  browserRateBudgetText,
  browserRateNoticeText,
  artifactDownloadLinks,
  diagnosticPreview,
  historicalReasoningSteps,
  isUiActionText,
  keepManualBrowserTab,
  mergeItemsById,
  preserveTranscriptScroll,
  reconcileChildren,
  recoveredArtifactItems,
  reconcileArtifactItems,
} from '../tools/codex-chat-ui/ui-core.js';
import { readApiToken, startCodexChatUi } from '../tools/codex-chat-ui/server.js';
import { CodexRpcServer } from '../src/codexRpcServer.js';
import { sendWebSocketFrame } from '../src/runtime/wsSend.js';
import { createApp } from '../src/server.js';
import { FileStore } from '../src/fileStore.js';
import { config } from '../src/config.js';
import { LOOP_PRESETS, describeLoopPolicy, detectLoopPreset, isRolloverActive, validateLoopDependencies } from '../tools/codex-chat-ui/loop-policy.js';
import {
  checkpointSummary,
  loopOwnsThread,
  loopTurnLabel,
  loopSummary,
  needsLoopHistoryCheck,
} from '../tools/codex-chat-ui/loop-ui.js';
import { evaluateLoopTurn, normalizeLoopRules } from '../src/turn/promptLoopRules.js';

function pickerFixture(onError = assert.fail) {
  const calls = [];
  const picker = createTabPickerSync({
    read: id => new Promise((resolve, reject) => {
      calls.push({ id, reject, finish: (effort = 'high') => resolve({
        current: { id: 'm1' }, models: [{ id: 'm1' }],
        intelligence: { selectedEffort: { id: effort }, efforts: [{ id: effort }], capturedAt: 10 },
      }) });
    }),
    render() {},
    onError,
  });
  const sync = (client, options) => picker.sync(client, { foreground: true, ...options });
  return { picker, sync, calls };
}

test('WebUI keeps a single model and effort read across lost focus, delayed polls and tab switches', async () => {
  const { picker, sync, calls } = pickerFixture();
  const a = { id: 'a', contentEpoch: 'page' };
  const b = { id: 'b', contentEpoch: 'page' };
  sync(a, { foreground: false });
  sync(b, { foreground: false });
  assert.equal(calls.length, 0);
  sync(a);
  const first = picker.current.reading;
  sync(null);
  sync(a);
  assert.equal(picker.current.reading, first);
  sync(b);
  calls[0].finish();
  await first;
  assert.equal(picker.current.state, null);
  calls[1].finish('medium');
  await picker.current.reading;
  assert.equal(picker.current.state.selectedEffort.id, 'medium');
  sync(a);
  assert.equal(picker.current.state.selectedEffort.id, 'high');
  sync(null);
  sync(a);
  assert.deepEqual(calls.map(c => c.id), ['a', 'b']);
});

test('WebUI ignores delayed or missing model observations and only opens for an unresolved native choice', async () => {
  const { picker, sync, calls } = pickerFixture();
  const client = { id: 'a' };
  const observed = (observedAt, modelRevision, fields) => ({
    ...client, contentEpoch: 'page', tabObservation: { observedAt, intelligence: { modelRevision, ...fields } },
  });
  sync(client);
  calls[0].finish();
  await picker.current.reading;
  sync(observed(9, 2));
  sync(client);
  sync(observed(11, 2, { selectedEffort: { id: 'medium' } }));
  assert.equal(picker.current.state.selectedEffort.id, 'medium');
  sync(observed(12, 3, { selectedModel: { id: 'm2' } }));
  assert.equal(picker.current.state.selectedModel.id, 'm2');
  sync(client);
  sync(observed(13, 3));
  sync(observed(14, 4), { foreground: false });
  assert.equal(calls.length, 1);
  sync(observed(15, 4));
  sync(observed(16, 4));
  assert.equal(calls.length, 2);
  calls[1].finish();
  await picker.current.reading;
  sync(observed(17, 4));
  assert.equal(calls.length, 2);
});

test('a failed WebUI picker read waits for explicit refresh instead of reopening on every poll', async () => {
  const errors = [];
  const { picker, sync, calls } = pickerFixture(error => errors.push(error.message));
  const client = { id: 'a', contentEpoch: 'page' };
  sync(client);
  calls[0].reject(new Error('Menu unavailable'));
  await picker.current.reading;
  sync(client);
  sync(null);
  sync(client);
  assert.deepEqual(errors, ['Menu unavailable']);
  assert.equal(calls.length, 1);
  sync(client, { refresh: true });
  calls[1].finish();
  await picker.current.reading;
  assert.equal(picker.current.state.selectedEffort.id, 'high');
});

test('WebUI isolates late picker results by document and conversation and respects manual refresh', async () => {
  const { picker, sync, calls } = pickerFixture();
  const client = { id: 'a', contentEpoch: 'old', session: { id: 'one' } };
  sync({ ...client, pageReady: false });
  sync({ ...client, releasePending: true });
  sync({ ...client, activeRequest: { requestId: 'running' } });
  assert.equal(calls.length, 0);
  sync(client);
  const old = picker.current.reading;
  client.contentEpoch = 'new';
  sync(client);
  calls[1].finish('medium');
  await picker.current.reading;
  calls[0].finish('high');
  await old;
  assert.equal(picker.current.state.selectedEffort.id, 'medium');
  sync(client, { refresh: true });
  sync(client, { refresh: true });
  assert.equal(calls.length, 3);
  calls[2].finish();
  await picker.current.reading;
  client.session.id = 'two';
  sync(client);
  assert.equal(picker.current.state, null);
  calls[3].finish();
  await picker.current.reading;
  picker.reset();
  assert.equal(picker.current, null);
});

test('transcript updates keep surviving rows in place and preserve the reader position', () => {
  const children = [];
  const changes = [];
  const remove = node => children.splice(children.indexOf(node), 1);
  const host = {
    children,
    get firstElementChild() { return children[0] || null; },
    insertBefore(node, next) {
      if (children.includes(node)) remove(node);
      children.splice(next ? children.indexOf(next) : children.length, 0, node);
      changes.push(['insert', node.dataset.itemKey]);
    },
  };
  let scrollTop = 320;
  const scroll = {
    clientHeight: 300,
    get scrollHeight() { return children.reduce((total, row) => total + row.height, 0); },
    get scrollTop() { return scrollTop; },
    set scrollTop(value) {
      changes.push(['scroll']);
      scrollTop = Math.min(value, this.scrollHeight - this.clientHeight);
    },
    getBoundingClientRect: () => ({ top: 0 }),
  };
  const row = itemKey => ({
    dataset: { itemKey },
    height: 100,
    get nextElementSibling() { return children[children.indexOf(this) + 1] || null; },
    getBoundingClientRect() {
      const top = children.slice(0, children.indexOf(this)).reduce((total, child) => total + child.height, 0) - scrollTop;
      return { top, bottom: top + this.height };
    },
    remove() {
      remove(this);
      changes.push(['remove', itemKey]);
    },
  });
  const original = Array.from({ length: 7 }, (_, index) => row(String(index)));
  children.push(...original);
  const update = (rows, mutate = () => {}) => {
    const position = preserveTranscriptScroll(scroll, host, new Set(rows.map(node => node.dataset.itemKey)));
    mutate(position.capture);
    reconcileChildren(host, rows, position.capture);
    position.restore();
  };

  update(original);
  assert.deepEqual(changes, []);
  const readingOffset = original[3].getBoundingClientRect().top;
  const appended = [...original, row('new')];
  update(appended);
  assert.equal(scroll.scrollTop, 320, '80 px from the bottom still counts as reading history');
  assert.deepEqual(changes.splice(0), [['insert', 'new']]);

  const revised = [row('earlier'), ...appended.slice(1)];
  update(revised, capture => {
    capture();
    original[1].height += 40;
  });
  assert.equal(original[3].getBoundingClientRect().top, readingOffset);
  assert.deepEqual(changes.splice(0), [['remove', '0'], ['insert', 'earlier'], ['scroll']]);

  scroll.scrollTop = scroll.scrollHeight;
  update([...revised, row('tail')]);
  assert.equal(scroll.scrollTop, scroll.scrollHeight - scroll.clientHeight);
});

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve) => server.close(resolve));
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for Codex chat UI test state');
}

test('tab polling releases a disconnected manual selection when all tabs have closed and the turn is idle', () => {
  assert.equal(keepManualBrowserTab('old-tab', [], false), false);
  assert.equal(keepManualBrowserTab('old-tab', [], true), true);
  assert.equal(keepManualBrowserTab('old-tab', undefined, false), true);
  assert.equal(keepManualBrowserTab('old-tab', [{ id: 'other-tab' }], false), true);
});

test('historical reasoning keeps canonical sequence and filters ChatGPT action labels', () => {
  const items = [
    {
      id: 'reasoning-second', turnId: 'turn-history', type: 'reasoning', status: 'completed',
      createdAt: '2026-09-20T12:00:00.000Z',
      content: { sequence: 2, text: 'Render the final image', firstSeenAt: '2026-09-20T12:00:02.000Z' },
    },
    {
      id: 'reasoning-action', turnId: 'turn-history', type: 'reasoning', status: 'completed',
      createdAt: '2026-09-20T12:00:00.000Z',
      content: { sequence: 3, text: 'Редактировать', firstSeenAt: '2026-09-20T12:00:03.000Z' },
    },
    {
      id: 'reasoning-first', turnId: 'turn-history', type: 'reasoning', status: 'completed',
      createdAt: '2026-09-20T12:00:00.000Z',
      content: { sequence: 1, text: 'Plan the composition', firstSeenAt: '2026-09-20T12:00:01.000Z' },
    },
    {
      id: 'progress-fourth', turnId: 'turn-history', type: 'progress', status: 'in_progress',
      content: { sequence: 4, text: 'Checking the output', active: true, visible: false },
    },
  ];

  assert.equal(isUiActionText('Edit message'), true);
  assert.equal(isUiActionText('Редактировать'), true);
  assert.deepEqual(historicalReasoningSteps(items, 'turn-history').map(({ text, active }) => [text, active]), [
    ['Plan the composition', false],
    ['Render the final image', false],
    ['Checking the output', false],
  ]);
});

test('historical item merge is stable for equal timestamps and old artifact shapes remain renderable', () => {
  const ordered = mergeItemsById([], [
    { id: 'first', createdAt: '2026-09-20T12:00:00.000Z' },
    { id: 'second', createdAt: '2026-09-20T12:00:00.000Z' },
  ]);
  assert.deepEqual(ordered.map((item) => item.id), ['first', 'second']);

  assert.deepEqual(artifactsFromItem({
    id: 'item-image', type: 'artifact', artifactId: 'history-image',
    content: { name: 'history.png', mime: 'image/png', kind: 'image', phase: 'READY' },
  }), [{ id: 'history-image', name: 'history.png', mime: 'image/png', kind: 'image', phase: 'READY' }]);
});

test('conversation recovery adds every missing image and coalesces signed Estuary copies', () => {
  const existing = [{
    id: 'stored-latest', type: 'artifact', artifactId: 'old-latest',
    content: { artifact: { id: 'old-latest', kind: 'image', url: 'https://chatgpt.com/backend-api/estuary/content?id=file-latest&sig=old' } },
  }];
  const candidates = [
    { turnKey: 'assistant-latest', artifacts: [{ id: 'new-latest', kind: 'image', url: 'https://chatgpt.com/backend-api/estuary/content?id=file-latest&sig=new' }] },
    { turnKey: 'assistant-middle', artifacts: [{ id: 'middle', kind: 'image', url: 'https://chatgpt.com/backend-api/estuary/content?id=file-middle&sig=signed' }] },
    { turnKey: 'assistant-oldest', artifacts: [{ id: 'oldest', kind: 'image', url: 'https://chatgpt.com/backend-api/estuary/content?id=file-oldest&sig=signed' }] },
  ];

  assert.equal(artifactIdentity(existing[0].content.artifact), 'estuary:file-latest');
  assert.deepEqual(
    recoveredArtifactItems(candidates, existing, 'turn-current').map((item) => item.artifactId),
    ['oldest', 'middle'],
  );
});

test('integrated page eagerly requests historical image previews and keeps failed cards retryable by download', async () => {
  const html = await fs.readFile(new URL('../tools/codex-chat-ui/index.html', import.meta.url), 'utf8');
  assert.match(html, /from '\.\/ui-core\.js'/);
  assert.match(html, /image\.loading = 'eager'/);
  assert.match(html, /hydrateHistoricalReasoning\(threadItems\)/);
  assert.match(html, /rpc\('thread\/reconcile'/);
  assert.match(html, /npm run ui:codex/);
  assert.doesNotMatch(html, /run\.py/);
  assert.doesNotMatch(html, /link\.remove\(\)/);
});

test('Node launcher keeps API_TOKEN server-side while proxying Codex RPC and artifacts', async (t) => {
  const apiToken = 'codex-ui-secret';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-webui-upload-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const fileStore = new FileStore(root);
  const app = createApp({}, fileStore);
  const upstreamMessages = [];
  const upstreamAuth = [];
  const upstreamWss = new WebSocketServer({ noServer: true });
  const bridge = http.createServer((req, res) => {
    if (req.url.startsWith('/files/upload?')) {
      assert.equal(req.headers.authorization, `Bearer ${apiToken}`);
      req.headers.authorization = `Bearer ${config.apiToken || apiToken}`;
      return app(req, res);
    }
    if (req.url === '/setup/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true,"clients":[]}');
      return;
    }
    if (req.url === '/files/file_seed/download') {
      assert.equal(req.headers.authorization, `Bearer ${apiToken}`);
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': 'attachment; filename="seed.txt"' });
      res.end('stored attachment');
      return;
    }
    if (req.url === '/artifacts/history-image/download?sourceClientId=extension%3Atab%3A1'
      || req.url === '/artifacts/download-csv/download?stored=1') {
      assert.equal(req.headers.authorization, `Bearer ${apiToken}`);
      if (req.url.includes('stored=1')) {
        res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="weather.csv"' });
        res.end('dawn,1\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return;
    }
    res.writeHead(404).end();
  });
  bridge.on('upgrade', (req, socket, head) => {
    upstreamAuth.push(req.headers.authorization || '');
    upstreamWss.handleUpgrade(req, socket, head, (ws) => upstreamWss.emit('connection', ws));
  });
  upstreamWss.on('connection', (ws) => ws.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    upstreamMessages.push(message);
    ws.send(JSON.stringify({ id: message.id, result: { ok: true } }));
  }));

  const bridgePort = await listen(bridge);
  const runtime = await startCodexChatUi({ port: 0, bridgePort, apiToken });
  t.after(async () => {
    await runtime.close();
    upstreamWss.close();
    await closeServer(bridge);
  });

  const page = await fetch(runtime.url);
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie').split(';', 1)[0];
  assert.doesNotMatch(await page.text(), new RegExp(apiToken));
  const bootstrap = await fetch(`${runtime.url}bootstrap`, { headers: { cookie } }).then((response) => response.json());
  assert.equal(bootstrap.tokenLoaded, true);
  assert.doesNotMatch(JSON.stringify(bootstrap), new RegExp(apiToken));

  const loopModule = await fetch(`${runtime.url}loop-ui.js`);
  assert.equal(loopModule.status, 200);
  assert.match(loopModule.headers.get('content-type'), /javascript/);

  const mathModule = await fetch(`${runtime.url}vendor/katex.mjs`);
  assert.equal(mathModule.status, 200);
  assert.match(mathModule.headers.get('content-type'), /javascript/);
  assert.match(await mathModule.text(), /renderToString/);

  const image = await fetch(`${runtime.url}artifact/history-image?inline=1&sourceClientId=extension%3Atab%3A1`, { headers: { cookie } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(image.headers.get('content-disposition'), 'inline');
  const download = await fetch(`${runtime.url}artifact/download-csv?inline=1&stored=1`, { headers: { cookie } });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /^attachment;.*weather\.csv/);
  const upload = await fetch(`${runtime.url}attachment/file_seed`, { headers: { cookie } });
  assert.equal(upload.status, 200);
  assert.match(upload.headers.get('content-disposition'), /attachment; filename="seed\.txt"/);
  assert.equal(await upload.text(), 'stored attachment');
  assert.equal(await download.text(), 'dawn,1\n');

  const browser = new WebSocket(bootstrap.wsUrl, { headers: { cookie } });
  const browserResponses = [];
  browser.on('message', (raw) => browserResponses.push(String(raw)));
  await once(browser, 'open');
  browser.send(JSON.stringify({ id: 1, method: 'initialize', params: {} }));
  await waitFor(() => browserResponses.length === 1);
  const zipBytes = Buffer.alloc(76 * 1024 * 1024, 0x5a);
  const uploadUrl = `${runtime.url}attachment/upload?${new URLSearchParams({ name: 'Чекпойнт + files.zip', mime: 'application/zip' })}`;
  const uploadRequest = { method: 'POST', headers: { 'content-type': 'application/octet-stream' } };
  const unauthorized = await fetch(uploadUrl, { ...uploadRequest, body: 'test' });
  assert.equal(unauthorized.status, 403);
  const uploaded = await fetch(uploadUrl, { ...uploadRequest, headers: { ...uploadRequest.headers, cookie }, body: zipBytes });
  assert.equal(uploaded.status, 201);
  const { file } = await uploaded.json();
  assert.equal(file.name, 'Чекпойнт + files.zip');
  assert.equal(file.mime, 'application/zip');
  assert.equal(file.size, zipBytes.length);
  assert.equal(file.sha256, createHash('sha256').update(zipBytes).digest('hex'));
  assert.deepEqual((await fileStore.listFiles()).map(record => record.id), [file.id]);

  const oversized = await new Promise((resolve, reject) => {
    const request = http.request(uploadUrl, {
      method: 'POST', headers: { ...uploadRequest.headers, cookie, 'content-length': 512 * 1024 * 1024 + 1 },
    }, response => {
      response.resume();
      response.once('end', () => { resolve(response.statusCode); request.destroy(); });
    });
    request.on('error', reject);
    request.flushHeaders();
  });
  assert.equal(oversized, 413);
  browser.send(JSON.stringify({ id: 2, method: 'thread/list', params: {} }));
  await waitFor(() => browserResponses.length === 2);
  assert.deepEqual(upstreamAuth, [`Bearer ${apiToken}`]);
  assert.equal(upstreamMessages[0].params.token, undefined);
  assert.equal(upstreamMessages[1].params.token, apiToken);
  assert.doesNotMatch(browserResponses.join('\n'), new RegExp(apiToken));
  const closed = once(browser, 'close');
  browser.close();
  await closed;
});

test('Node launcher reads quoted API_TOKEN values from the bridge env file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-chat-ui-'));
  const envFile = path.join(root, '.env');
  try {
    await fs.writeFile(envFile, "export API_TOKEN='quoted-token' # comment\n");
    assert.equal(readApiToken(envFile), 'quoted-token');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('the diagnostics view still shows the event identity without retaining attachment bodies', () => {
  const preview = diagnosticPreview({
    method: 'file/upload',
    params: { contentBase64: 'private'.repeat(100_000), name: 'sample.zip' },
    text: 'large '.repeat(100_000),
  });
  assert.match(preview, /file\/upload.*sample\.zip/);
  assert.match(preview, /\[redacted\]/);
  assert.doesNotMatch(preview, /private/);
  assert.ok(preview.length < 2_000);
});

test('a slow WebSocket subscriber is closed before it can retain an unbounded queue', () => {
  const sent = [];
  let terminated = false;
  const socket = {
    readyState: 1, bufferedAmount: 0, send: frame => sent.push(frame),
    terminate: () => { terminated = true; },
  };
  const oversized = Buffer.alloc(10 * 1024 * 1024);
  assert.equal(sendWebSocketFrame(socket, oversized), true);
  socket.bufferedAmount = oversized.length;
  assert.equal(sendWebSocketFrame(socket, 'next message'), false);
  assert.equal(terminated, true);
  assert.equal(sent.length, 1);
});


test('recovery keeps four images in source order across chat switches and repairs the latest preview in place', () => {
  const image = (n, id = `image-${n}`) => ({ id, kind: 'image', phase: 'READY', storedFileId: id,
    downloadUrl: `/artifacts/${id}/download`, url: `https://chatgpt.com/backend-api/estuary/content?id=file-${n}&sig=${id}` });
  const third = { id: 'third', turnId: 'local-third', type: 'artifact', createdAt: '2026-09-19', content: { artifact: image(3) } };
  const fourth = { id: 'fourth', turnId: 'local-fourth', type: 'artifact', createdAt: '2026-09-22',
    content: { artifact: { ...image(4, 'failed-fourth'), phase: 'FAILED', storedFileId: '', materializationError: { code: 'BROWSER_TAB_LEASED' } } } };
  const existing = [{ id: 'prompt-third', type: 'user_message' }, third, { id: 'prompt-fourth', type: 'user_message' }, fourth];
  const candidates = [4, 3, 2, 1].map((n) => ({ turnKey: `browser-${n}`, recoveredAt: '2026-09-23', artifacts: [image(n)] }));
  const first = reconcileArtifactItems(candidates, existing);
  assert.deepEqual(first.flatMap(artifactsFromItem).map(artifactIdentity), [1, 2, 3, 4].map((n) => `estuary:file-${n}`));
  assert.equal(first.find((item) => item.id === 'fourth').turnId, 'local-fourth');
  assert.equal(first.find((item) => item.id === 'fourth').createdAt, fourth.createdAt);
  assert.equal(first.find((item) => item.id === 'fourth').artifactId, 'image-4');
  assert.equal(first.find((item) => item.id === 'fourth').content.artifact.phase, 'READY');
  for (const item of first.filter((item) => item.content?.recovered && item.id.startsWith('recovered-'))) {
    assert.equal(item.turnId, '');
    assert.equal(item.createdAt, undefined);
  }
  assert.deepEqual(reconcileArtifactItems(candidates, first), first);
  assert.deepEqual(reconcileArtifactItems(candidates, existing), first);
  assert.equal(fourth.content.artifact.phase, 'FAILED');
});

test('safe Markdown renders chat formatting and escapes untrusted HTML and unsafe links', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const source = '# Heading\n\n**bold** and *italic*\n\n- first\n- second\n\n| A | B |\n| --- | --- |\n| x | y |\n\n```js\n<unsafe>\n```\n\n<script>alert(1)</script> [bad](javascript:alert) [good](https://example.com)';
  const html = renderMarkdown(source);
  for (const fragment of ['<h1>Heading</h1>', '<strong>bold</strong>', '<em>italic</em>', '<li>first</li>', '<th>A</th>', '<td>y</td>', '&lt;unsafe&gt;', '&lt;script&gt;', 'href="https://example.com/"']) assert.ok(html.includes(fragment), fragment);
  assert.doesNotMatch(html, /<script>|href="javascript:/);
});

test('stored ChatGPT card markup renders a safe grid outside code blocks', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const card = [
    '<card gap={3}>', '<grid columns={2}>', '<grid-item>', '<caption>Регрессионные тесты</caption>',
    '<title size="2xl" color="success" tabularNums={true}>748 / 748</title>', '<caption>34 набора</caption>',
    '</grid-item>', '</grid>', '<divider/>',
    '<row><icon name="check-circle-filled" color="success"/><text size="sm">Все файлы проверены</text></row>',
    '</card>',
  ];
  const escaped = card.map(line => line.replaceAll('<', '\\<').replaceAll('>', '\\>') + '\\');
  const normal = renderMarkdown(card.join('\n'));
  assert.equal(renderMarkdown(escaped.join('\n')), normal);
  assert.match(normal, /<section class="assistant-card"><div class="card-grid card-columns-2">/);
  assert.match(normal, /<strong class="card-title card-title-large card-tabular card-success">748 \/ 748<\/strong>/);
  assert.match(normal, /aria-hidden="true">✓<\/span><span class="card-text">Все файлы проверены<\/span>/);
  assert.match(renderMarkdown(['~~~jsx', ...card, '~~~'].join('\n')), /^<pre><code>&lt;card/);
  assert.doesNotMatch(renderMarkdown('<card><text><img src="https://example.com/image" onerror="alert(1)"></text></card>'), /<img\b/);
  assert.doesNotMatch(renderMarkdown('<card><grid columns={2}>'), /<section\b/);
});

test('stored progress cards render row counts and clipped fractional bars', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const source = String.raw`\<card gap={3}>\
\<row align="center">\
\<text weight="medium">Продолжение управления строем\</text>\
\<spacer/>\
**23/26**\
\</row>\
\<box height={3} radius="full" background="surface-tertiary" clip={true}>\
\<box height={3} width="88.46%" background="#16a34a" radius="full"/>\
\</box>\
\<row align="center">\
\<text weight="medium">Переход к индивидуальному движению\</text>\
\<spacer/>\
**3/26**\
\</row>\
\<box height={3} radius="full" background="surface-tertiary" clip={true}>\
\<box height={3} width="11.54%" background="#d97706" radius="full"/>\
\</box>\
\</card>`;
  const html = renderMarkdown(source + '\nFollowing paragraph.');
  assert.match(html, /^<section class="assistant-card">/);
  assert.match(html, /card-spacer[^>]*><\/span><strong>23\/26<\/strong>/);
  assert.match(html, /card-spacer[^>]*><\/span><strong>3\/26<\/strong>/);
  assert.equal((html.match(/card-box-clip/g) || []).length, 2);
  assert.match(html, /width:88\.46%;background:#16a34a/);
  assert.match(html, /width:11\.54%;background:#d97706/);
  assert.match(html, /<\/section>\n<p>Following paragraph\.<\/p>$/);
  assert.doesNotMatch(html, /&lt;|\\/);
  assert.doesNotMatch(renderMarkdown('<card><box width="999%" background="red;position:fixed"/></card>'), /style=/);
});

test('stored status cards render a segmented bar and finite legend rows', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const card = [
    '<card gap={2}>',
    '<box height={10} radius="full" direction="row" clip={true} gap={0}>',
    '<box background="#40966b" width="90.496%"/>',
    '<box background="#d6a34d" width="7.851%"/>',
    '<box background="#9ca3af" width="1.653%"/>',
    '</box>',
    '{#each [{n:219,t:"Ограниченно исследованы",c:"#40966b"},{n:19,t:"Активные задачи",c:"#d6a34d"},{n:4,t:"Отложенные задачи",c:"#9ca3af"}] as item}',
    '<row align="center">',
    '<box size="10px" radius="sm" background={item.c}/>',
    '<text>{item.t}</text>',
    '<spacer/>',
    '**{item.n}**',
    '</row>',
    '{/each}',
    '<divider/>',
    '<row><text>Частично воспроизводимые сценарии</text><spacer/>**13/13**</row>',
    '<row><text>Полная доказанная нативная эквивалентность</text><spacer/>**0/13**</row>',
    '</card>',
  ];
  const source = card.join('\n') + '\n\nFollowing paragraph.';
  const escaped = card.map((line, index) => line.replaceAll('<', '\\<') + (index < card.length - 1 ? '\\' : '')).join('\n');
  const html = renderMarkdown(source);
  assert.equal(renderMarkdown(escaped + '\n\nFollowing paragraph.'), html);
  assert.match(html, /card-box-row card-box-rounded card-box-clip/);
  assert.deepEqual([...html.matchAll(/width:([\d.]+%);background:(#[\da-f]+)/g)].map(match => match.slice(1)),
    [['90.496%', '#40966b'], ['7.851%', '#d6a34d'], ['1.653%', '#9ca3af']]);
  assert.deepEqual([...html.matchAll(/<strong>([^<]+)<\/strong>/g)].map(match => match[1]), ['219', '19', '4', '13/13', '0/13']);
  assert.match(html, /width:10px;height:10px;flex:none;background:#40966b"><\/div><span class="card-text">Ограниченно исследованы/);
  assert.match(html, /<\/section>\n<p>Following paragraph\.<\/p>$/);
  assert.doesNotMatch(html, /\{[#/]|\{item\./);
  assert.match(renderMarkdown(['~~~jsx', ...card, '~~~'].join('\n')), /^<pre><code>&lt;card/);

  const unsafe = source.replace('Ограниченно исследованы', '<b>**literal**</b>');
  assert.match(renderMarkdown(unsafe), /&lt;b&gt;\*\*literal\*\*&lt;\/b&gt;/);
  assert.doesNotMatch(renderMarkdown(unsafe), /<b>|<strong>literal/);
  assert.doesNotMatch(renderMarkdown(source.replace('n:219', 'n:compute()')), /<section\b/);
});

test('Markdown table cells render safe inline text styling from stored history', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const source = String.raw`| Progress | Next |
| --- | --- |
| \<text color="success">25/25\</text> | **Done** |`;
  assert.match(renderMarkdown(source), /<td><span class="card-text card-success">25\/25<\/span><\/td><td><strong>Done<\/strong><\/td>/);
  assert.match(renderMarkdown('<text color="success">**25/25**</text>'), /<span class="card-text card-success"><strong>25\/25<\/strong><\/span>/);
  assert.doesNotMatch(renderMarkdown('`<text color="success">25/25</text>`'), /<span/);
  assert.doesNotMatch(renderMarkdown('<text color="success" onclick="alert(1)">25/25</text>'), /onclick=/);
});

test('stored archive cards render Markdown copy, the file icon and the local download action', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const source = String.raw`\<card gap={3}>\
\<row align="center">\
\<icon name="file-archive" size="3xl" color="secondary"/>\
\<box gap={1}>\
**AoE4 Unit Control — v750 COMPACT**\
\<caption>98,1 МиБ · 18 450 файлов\</caption>\
Целостность и SHA-256 файлов проверены\
\</box>\
\</row>\
[Скачать архив v750](http://127.0.0.1:8090/artifact/history_fixture?download=1\&sourceClientId=extension%3Atab%3A1)\
\</card>`;
  const html = renderMarkdown(source, { artifactOrigin: 'http://127.0.0.1:8090' });
  assert.match(html, /^<section class="assistant-card">/);
  assert.match(html, /class="card-archive-icon card-icon-large"/);
  assert.match(html, /<strong>AoE4 Unit Control — v750 COMPACT<\/strong>/);
  assert.match(html, /<small class="card-caption">98,1 МиБ · 18 450 файлов<\/small>/);
  assert.match(html, /Целостность и SHA-256 файлов проверены/);
  assert.match(html, /<a href="\/artifact\/history_fixture\?download=1&amp;sourceClientId=extension%3Atab%3A1"[^>]*>Скачать архив v750<\/a>/);
});

test('a live layout button and the exact message file render one named download after refresh and recovery', async () => {
  const thread = { id: 'thread', sessionId: 'session' };
  const turnId = 'turn';
  const messageId = 'c0ffee00-1111-2222-3333-444444444444';
  const file = { name: 'handoff.tar.xz', url: 'sandbox:/mnt/data/handoff.tar.xz' };
  const label = 'Скачать архив';
  const answer = { id: 'answer', turnId, type: 'agent_message', status: 'completed', content: {
    text: 'Ready', sourceMessageId: messageId, historyFiles: [file],
    parserAudit: { hasLayoutDownloadControls: true, interfaceControls: [{ tag: 'button', text: label }] },
  } };
  const artifact = { id: 'action', kind: 'action', phase: 'READY', requestId: turnId,
    actionLabel: label, actionTag: 'button', name: label, fileName: label, downloadActionPresent: true, mime: 'application/octet-stream' };
  const button = { id: 'button', turnId, type: 'artifact', status: 'completed', content: { artifact } };
  const progress = { id: 'progress', turnId, type: 'progress', status: 'completed' };
  const registered = [];
  const metadataStore = { getThread: async () => thread };
  const rpc = new CodexRpcServer({ metadataStore,
    turnManager: { ...metadataStore, on() {}, listTurns: async () => [], getItems: async () => [answer, progress, button] },
    bridge: { registerObservedArtifacts(files) { registered.push(...files); } },
  });
  const { result } = await rpc.handleMessage({ id: 1, method: 'thread/get',
    params: { threadId: thread.id, view: 'chat', includeItems: true } }, { trusted: true });
  const items = mergeItemsById([], result.items);
  const visible = reconcileArtifactItems([], items);
  assert.deepEqual(visible.map(item => item.type), ['agent_message', 'artifact', 'progress']);
  const card = visible[1];
  assert.equal(card.content.artifact.name, file.name);
  assert.equal(card.artifactId, registered[0].id);
  assert.deepEqual(registered[0].historySource, { sessionId: thread.sessionId, messageId });
  assert.deepEqual(reconcileArtifactItems([], visible), visible);

  const local = items.filter(item => !item.content?.imported);
  const recover = (artifacts, source = local) => reconcileArtifactItems([{ messageId, turnId, artifacts }], source)
    .filter(item => item.type === 'artifact').map(item => item.artifactId || item.content.artifact.id);
  assert.deepEqual(recover([]), ['action']);
  assert.deepEqual(recover(registered), [card.artifactId]);
  const beforeHistory = { ...local[0], content: { sourceMessageId: messageId } };
  assert.deepEqual(recover(registered, [beforeHistory, button]), [card.artifactId]);
  const other = { ...registered[0], id: 'other', name: 'second.csv', url: 'sandbox:/mnt/data/second.csv' };
  assert.deepEqual(recover([other], [beforeHistory, button]), ['action', 'other']);
  assert.deepEqual(recover([...registered, other]).sort(), [card.artifactId, 'action', 'other'].sort());
  for (const change of [{ name: 'other.zip' }, { requestId: 'other' }, { storedFileId: 'stored' }, { url: 'blob:file' }]) {
    const separate = { ...button, content: { artifact: { ...artifact, ...change } } };
    assert.equal(recover(registered, [local[0], separate]).length, 2);
  }
  const mismatch = { ...card, content: { ...card.content, sourceMessageId: 'different' } };
  assert.equal(reconcileArtifactItems([], [...local, mismatch]).filter(item => item.type === 'artifact').length, 2);
});

test('a recovered historical download stays next to its exact answer across transcript refreshes', () => {
  const answer = { id: 'answer', type: 'agent_message', turnId: 'original', content: { sourceMessageId: 'message' } };
  const next = { id: 'next', type: 'user_message', turnId: 'next-turn' };
  const artifact = { id: 'history_fixture', name: 'result.tar.xz', fromHistory: true, url: 'sandbox:/mnt/data/result.tar.xz' };
  const candidates = [{ messageId: 'message', turnId: 'original', artifacts: [artifact] }];
  const result = reconcileArtifactItems(candidates, [answer, next]);
  assert.deepEqual(result.map(item => item.id), ['answer', 'recovered-artifact:history_fixture', 'next']);
  assert.deepEqual(artifactsFromItem(result[1])[0], { ...artifact, recovered: true });
  assert.deepEqual(reconcileArtifactItems(candidates, result), result);
  assert.deepEqual(reconcileArtifactItems(candidates, [{ ...answer, content: { sourceMessageId: 'replacement' } }, next])
    .map(item => item.id), ['answer', 'next']);
});

test('a top-level history grid renders its nested cards in source order', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const source = [
    '<grid columns={2} gap={3}>',
    ...[['Новые сценарии', '26'], ['Снимки состояния', '1 243'],
      ['Кадры управления строем после удаления юнитов', '225'], ['Проверенные обращения к позициям в строю', '596']]
      .flatMap(([caption, count]) => ['<grid-item>', '<card gap={1}>', '<caption>' + caption + '</caption>',
        '<title size="2xl" tabularNums={true}>' + count + '</title>', '</card>', '</grid-item>']),
    '</grid>',
  ];
  const escaped = source.map((line, index) => line.replaceAll('<', '\\<') + (index < source.length - 1 ? '\\' : '')).join('\n');
  const html = renderMarkdown(escaped);
  assert.equal(html, renderMarkdown(source.join('\n')));
  assert.match(html, /^<div class="card-grid card-columns-2">/);
  assert.equal((html.match(/<div class="card-grid-item"><section class="assistant-card"/g) || []).length, 4);
  assert.deepEqual([...html.matchAll(/<strong class="card-title card-title-large card-tabular">([^<]+)<\/strong>/g)]
    .map(match => match[1]), ['26', '1 243', '225', '596']);
  assert.match(renderMarkdown(['~~~jsx', ...source, '~~~'].join('\n')), /^<pre><code>&lt;grid/);
});

test('stored diagram boxes render nested steps and keep SVG in the image context', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const source = [
    '<box border radius="xl" padding={3} gap={1} align="center">',
    '<box border radius="md" width="100%"><caption textAlign="center">Ready</caption></box>',
    '<icon name="arrow-down" color="secondary"/>',
    '<box border radius="lg"><text weight="medium">Complete</text></box>',
    '</box>',
    '<box border padding={3}>',
    '<svg viewBox="0 0 12 12" onload="alert(1)">',
    '{#each [0,1] as r}',
    '{#each [0,1] as c}',
    '<circle cx={2+c*5} cy={3+r*5} r="1" strokeWidth="2"/>',
    '{/each}',
    '{/each}',
    '</svg>',
    '<caption>Diagram</caption>',
    '</box>',
  ].map(line => line.replaceAll('<', '\\<') + '\\').join('\n');
  const html = renderMarkdown(source);
  assert.match(html, /^<div class="card-box card-box-border card-box-centered card-box-radius-xl" style="gap:4px;padding:12px">/);
  assert.match(html, /<small class="card-caption card-text-centered">Ready<\/small>/);
  assert.match(html, /<span class="card-arrow" aria-hidden="true">↓<\/span>/);
  assert.match(html, /<span class="card-text card-text-medium">Complete<\/span>/);
  const image = html.match(/<img class="inline-media" src="data:image\/svg\+xml;charset=utf-8,([^"]+)"/);
  assert.ok(image);
  const svg = decodeURIComponent(image[1]);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.equal((svg.match(/<circle /g) || []).length, 4);
  assert.match(svg, /<circle cx="7" cy="8" r="1" stroke-width="2"\/>/);
  assert.doesNotMatch(svg, /\{#each/);
  assert.match(html, /<small class="card-caption">Diagram<\/small>/);
  assert.doesNotMatch(html, /<svg\b|onload=|&lt;box/);
});

test('chat bubbles display encoded SVG and raster images without enabling raw document media', async () => {
  const { renderMarkdown, renderPlainTextWithImages } = await import('../tools/codex-chat-ui/markdown.js');
  const svg = 'data:image/svg+xml;charset=utf-8,%3Csvg%20style%3D%22color%3Argb(13%2C13%2C13)%22%2F%3E';
  const raster = 'data:image/png;base64,iVBORw0KGgo=';
  const source = `![Диаграмма](${svg})\n![Graph](${raster})\n![bad](data:text/html,%3Cscript%3E) <svg onload="alert(1)">`;
  for (const rendered of [renderMarkdown(source), renderPlainTextWithImages(source)]) {
    assert.ok(rendered.includes(`src="${svg}" alt="Диаграмма"`));
    assert.ok(rendered.includes(`src="${raster}" alt="Graph"`));
    assert.equal((rendered.match(/<img\b/g) || []).length, 2);
    assert.doesNotMatch(rendered, /<(?:svg|iframe|object|embed)|(?:src|href)="data:text\/html/);
  }
  assert.doesNotMatch(renderMarkdown('`![Diagram](' + svg + ')`'), /<img/);
});

test('Markdown keeps nested lists, resolves exact artifacts, and opens Library and Space links in ChatGPT', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const artifact = { id: 'weather-csv', phase: 'READY', url: 'sandbox:/mnt/data/weather.csv' };
  const spaceFile = '/space/file/libfile_fixture';
  const source = [
    '3. Parent', '   - Child', '4. Second',
    '', '[Generated CSV](sandbox:/mnt/data/weather.csv)', '[Library](/library)',
    `[Open CSV in Space](${spaceFile})`,
  ].join('\n');
  const html = renderMarkdown(source, { resolveLink: artifactDownloadLinks([artifact, { ...artifact, id: 'stale-preview', url: spaceFile }]) });
  assert.match(html, /<ol start="3"><li>Parent<ul><li>Child<\/li><\/ul><\/li><li>Second<\/li><\/ol>/);
  assert.match(html, /href="\/artifact\/weather-csv\?download=1"/);
  assert.match(html, /href="https:\/\/chatgpt\.com\/library"/);
  assert.ok(html.includes(`href="https://chatgpt.com${spaceFile}"`));
  assert.doesNotMatch(html, /\/artifact\/stale-preview/);
  const selectedTab = artifactDownloadLinks([artifact], file => `/artifact/${file.id}?download=1&sourceClientId=extension%3Atab%3A1`);
  assert.match(renderMarkdown(source, { resolveLink: selectedTab }), /download=1&amp;sourceClientId=extension%3Atab%3A1/);
  const ambiguous = artifactDownloadLinks([artifact, { ...artifact, id: 'different-csv' }]);
  assert.equal(ambiguous(artifact.url), '');
  assert.equal(artifactDownloadLinks([{ ...artifact, phase: 'MATERIALIZING' }])(artifact.url), '');
});

test('Markdown keeps code indentation and position within an answer with lists and tables', async () => {
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const source = [
    '## Update sequence', '', '**World update**', '', '    PHASE_A', '',
    '\tPHASE_B → PHASE_C', '', '| Phase | Result |', '| --- | --- |', '| A | Ready |', '',
    '3. Apply the update:', '', '   ````text', '     route < active && state', '   ```', '   ````', '',
    '   Continue after code.', '4. Verify the result.', '', '## Summary', '',
    '>     quoted_code', '', 'Ordinary prose', '    continuation', '',
    '   ~~~text', '     two spaces  ', '   ~~~', '',
    '- ```text', '  started but still streaming',
  ].join('\n');
  const html = renderMarkdown(source);
  assert.match(html, /<strong>World update<\/strong><\/p>\n<pre><code>PHASE_A\n\nPHASE_B → PHASE_C<\/code><\/pre>\n<div class="md-table">/);
  assert.match(html, /<ol start="3"><li>Apply the update:<pre><code>  route &lt; active &amp;&amp; state\n```<\/code><\/pre>\n<p>Continue after code\.<\/p><\/li><li>Verify the result\.<\/li><\/ol>/);
  assert.match(html, /<h2>Summary<\/h2>\n<blockquote><pre><code>quoted_code<\/code><\/pre><\/blockquote>/);
  assert.match(html, /<p>Ordinary prose<br>    continuation<\/p>/);
  assert.match(html, /<pre><code>  two spaces  <\/code><\/pre>/);
  assert.match(html, /<li><pre><code>started but still streaming<\/code><\/pre><\/li>/);
});

test('literal list markers in ChatGPT paragraphs survive the WebUI Markdown round trip', async () => {
  const { parseAssistantFixture } = await import('./helpers/offlineChatDom.js');
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const { answer } = await parseAssistantFixture(`
    <article data-testid="conversation-turn-2">
      <div data-message-author-role="assistant" data-message-id="assistant-fixture">
        <div class="markdown"><p>- Parent</p><p>3. Plain <strong>paragraph</strong></p><ul><li>Child</li></ul></div>
      </div>
    </article>`);
  assert.equal(renderMarkdown(answer), '<p>- Parent</p>\n<p>3. Plain <strong>paragraph</strong></p>\n<ul><li>Child</li></ul>');
});

test('ChatGPT formulas and checkbox states reach WebUI without flattening math or changing literal markers', async () => {
  const { parseAssistantFixture } = await import('./helpers/offlineChatDom.js');
  const { renderMarkdown } = await import('../tools/codex-chat-ui/markdown.js');
  const { default: katex } = await import('katex');
  const source = await fs.readFile('test/fixtures/chat-dom/captured/response-with-math-and-checklist/01-final.html', 'utf8');
  const { answer } = await parseAssistantFixture(source);
  const render = value => renderMarkdown(value, { renderMath: katex.renderToString });
  const html = render(answer);
  assert.equal((html.match(/<math /g) || []).length, 2);
  assert.match(html, /<mfrac><mi>a<\/mi><mi>b<\/mi><\/mfrac>/);
  assert.match(html, /<math [^>]+display="block">.*<msubsup>.*<mfrac><mn>1<\/mn><mn>3<\/mn><\/mfrac>/);
  assert.match(html, /<input type="checkbox" disabled checked aria-label="Complete"> Done/);
  assert.match(html, /<input type="checkbox" disabled aria-label="Incomplete"> Pending/);
  assert.match(html, /<li>\[x\] Literal marker<\/li>/);
  assert.ok(html.includes('<code>$12.00</code>, while the other prices are $15 and $20.'));
  assert.doesNotMatch(render(String.raw`\(\href{https://example.com}{external}\)`), /href="https:/);
  assert.doesNotMatch(render('`' + String.raw`\(x^2\)` + '`'), /<math /);
  assert.match(render(String.raw`\[` + '\n# Visible heading'), /<h1>Visible heading<\/h1>/);
});

test('CSV previews handle quoted fields and cap the amount displayed', async () => {
  const { csvPreview, readPreview } = await import('../tools/codex-chat-ui/file-preview.js');
  const csv = 'type,notes\r\n"cirrus","high, thin"\r\n"stratus","has ""layers""\nnext line"\r\n';
  assert.deepEqual(csvPreview(csv), {
    rows: [['type', 'notes'], ['cirrus', 'high, thin'], ['stratus', 'has "layers"\nnext line']],
    truncated: false,
  });
  const preview = await readPreview(new Response('x'.repeat(70_000)));
  assert.equal(preview.text.length, 64 * 1024);
  assert.equal(preview.truncated, true);
});


test('Loop status labels preserve separate task outcomes and ownership across chats', () => {
  const loop = { threadId: 'original', currentThreadId: 'new', chats: [{ threadId: 'intermediate' }], iteration: 2, maxIterations: 8 };
  assert.equal(loopOwnsThread(loop, 'original'), false);
  assert.equal(loopOwnsThread(loop, 'new'), true);
  assert.equal(loopOwnsThread(loop, 'intermediate'), false);
  assert.equal(loopOwnsThread(loop, 'unrelated'), false);
  assert.match(loopSummary({ ...loop, status: 'completed' }), /^Task completed · Turn 2 of 8/);
  assert.match(loopSummary({ ...loop, status: 'blocked', decision: { rule: 'Missing file' } }), /^Unable to continue .*Missing file/);
  assert.match(loopSummary({ ...loop, status: 'running', phase: 'opening_tab' }), /^Opening a new ChatGPT tab/);
  assert.match(loopSummary({ ...loop, status: 'stopped', pendingRollover: { openError: 'Browser tab wait cancelled' } }),
    /Replacement tab creation unconfirmed · Browser tab wait cancelled$/);
  assert.match(loopSummary({ status: 'stopped', iteration: 1, maxIterations: 4,
    pendingRollover: { createdBrowserTabId: 14 } }), /Replacement tab created, connection unconfirmed$/);
  assert.match(loopSummary({ ...loop, status: 'stopped', pendingRollover: { target: { browserTabId: 22 } } }),
    /Replacement tab admitted, delivery unconfirmed$/);
  assert.match(loopSummary({ ...loop, status: 'failed', pendingRollover: { target: { browserTabId: 22 } },
    decision: { errorCode: 'ATTACHMENTS_MISSING_BEFORE_SUBMIT' }, reason: 'The prompt was not sent.' }),
    /The prompt was not sent\. · Replacement tab admitted$/);
  assert.match(loopSummary({ ...loop, status: 'blocked', pendingRollover: { openDelivery: 'proved_not_started' } }),
    /Replacement tab open ended before dispatch$/);
});

test('a local Loop requests a history check only for its own abandoned running turn', () => {
  const loop = { status: 'interrupted', phase: 'turn', currentThreadId: 'original', turnId: 'saved' };
  const turn = { id: 'saved', status: 'running', active: false };
  assert.equal(needsLoopHistoryCheck(loop, 'original', turn), true);
  assert.equal(needsLoopHistoryCheck(loop, 'different', turn), false);
  assert.equal(needsLoopHistoryCheck(null, 'original', turn), false);
  assert.equal(needsLoopHistoryCheck(loop, 'original', null), false);
  for (const change of [{ id: 'other' }, { active: true }, { active: undefined }, { status: 'completed' }]) {
    assert.equal(needsLoopHistoryCheck(loop, 'original', { ...turn, ...change }), false);
  }
  for (const change of [{ status: 'running' }, { phase: 'waiting' }, { pendingTurnId: 'next' }, { pendingRollover: {} }]) {
    assert.equal(needsLoopHistoryCheck({ ...loop, ...change }, 'original', turn), false);
  }
});

test('the interrupted banner does not present the previous turn decision as an available action', () => {
  const loop = { status: 'interrupted', iteration: 42, maxIterations: 0, decision: { rule: 'Continue', action: 'continue' } };
  for (const reason of ['Bridge restarted between turns. The last response was saved.',
    'Bridge restarted. A pending browser action may require inspection.']) {
    assert.equal(loopSummary({ ...loop, reason }), `Interrupted · Turn 42 (unlimited) · ${reason}`);
  }
});

test('the Loop banner distinguishes completed turns here from the global iteration', () => {
  const chat = { threadId: 'new', completedTurns: 1 };
  const loop = { currentThreadId: 'new', iteration: 42, maxIterations: 0, policy: { rollover: { maxTurnsPerChat: 20 } },
    chats: [{ threadId: 'original', completedTurns: 20 }, { threadId: 'previous', completedTurns: 21 }, chat] };
  assert.equal(loopTurnLabel(loop), 'This chat 1 / 20 completed · Loop turn 42 / ∞');
  Object.assign(chat, { completedTurns: 21, turnsAtReset: 20 });
  assert.equal(loopTurnLabel(loop), 'Since continuation 1 / 20 completed · Loop turn 42 / ∞');
});

test('checkpoint feedback exposes absence, ambiguity, integrity and the selected filename', () => {
  const mismatch = { state: 'none', code: 'CHECKPOINT_NAME_MISMATCH', checkedIteration: 10, message: 'Expected HANDOFF*.zip, saw WORK.zip' };
  const running = { status: 'running', phase: 'turn', iteration: 11, checkpointStatus: mismatch };
  assert.match(loopSummary(running), /Turn 10 · Expected HANDOFF.*WORK.zip/);
  assert.equal(loopSummary({ ...running, status: 'blocked', reason: mismatch.message }).split(mismatch.message).length, 2);
  assert.match(checkpointSummary({ state: 'invalid', code: 'HISTORY_FILE_NOT_FOUND' }), /404.*retry the download/);
  assert.match(checkpointSummary({ state: 'none', message: 'No eligible file' }), /^No match\nNo eligible file$/);
  for (const code of [undefined, 'CHECKPOINT_NAME_MISMATCH']) {
    assert.match(checkpointSummary({ state: 'none', code }, true), /Continue in this chat.*Continue in new chat/);
  }
  assert.match(checkpointSummary({ state: 'ambiguous', candidates: [{ name: 'one.zip' }, { name: 'two.zip' }] }), /Ambiguous · one.zip, two.zip/);
  assert.match(checkpointSummary({ state: 'matched', file: { name: 'snapshot.zip', size: 12, sha256: 'digest' } }), /snapshot.zip · 12 bytes · SHA-256 digest/);
  assert.match(checkpointSummary({ state: 'invalid' }), /^Verification failed$/);
  assert.match(checkpointSummary({ state: 'invalid', file: { name: 'snapshot.zip' }, rateLimit: {
    source: 'chatgpt', category: 'read', operation: 'artifact.history.read', retryAt: Date.now(),
    second: { count: 1, limit: 8 }, minute: { count: 4, limit: 120 }, recommendation: 'Stagger file selection.',
  } }), /snapshot\.zip\nChatGPT returned HTTP 429 for browser reads \(artifact\.history\.read\)\. Local Bridge counters show 1\/8 in 1s, 4\/120 in 60s\. Retry after .*Stagger file selection/);
});

test('rate budget messages distinguish Bridge counters from ChatGPT throttle hints', () => {
  const lane = { second: { count: 2, limit: 3 }, minute: { count: 11, limit: 20 }, queued: 1, retryAt: 123 };
  const clock = value => String(value);
  assert.match(browserRateNoticeText({ ...lane, category: 'write', source: 'bridge', operation: 'prompt.send',
    outcome: 'queued', recommendation: 'Stagger prompts.' }, clock), /Bridge queued .*writes.*2\/3 in 1s, 11\/20 in 60s.*123.*Stagger prompts/);
  assert.equal(browserRateNoticeText({ ...lane, category: 'read', source: 'chatgpt', operation: 'conversation.history.read' }, clock),
    'ChatGPT returned HTTP 429 for browser reads (conversation.history.read). Local Bridge counters show 2/3 in 1s, 11/20 in 60s. Retry after 123.');
  assert.match(browserRateBudgetText({ read: lane, write: lane, maxWaitMs: 2000,
    upstream: [{ operation: 'history.read', retryAt: 999 }] }, clock), /Reads .*1 queued · retry after 123\nWrites .*\nMaximum queue wait 2s\nChatGPT throttled history.read · retry after 999/);
});

test('Loop presets are backend-valid, detectable, and summarize their active capabilities', () => {
  for (const [name, preset] of Object.entries(LOOP_PRESETS)) {
    const normalized = normalizeLoopRules(preset);
    assert.equal(detectLoopPreset(normalized), name);
  }
  assert.equal(isRolloverActive(LOOP_PRESETS.simple), false);
  assert.equal(isRolloverActive(LOOP_PRESETS.rollover), true);
  assert.equal(isRolloverActive({
    ...LOOP_PRESETS.simple,
    signals: [{ name: 'Fresh chat', action: 'rollover', instruction: 'Roll over early.' }],
  }), true);
  assert.equal(describeLoopPolicy(LOOP_PRESETS.simple), 'Up to 25 turns · 60 min limit · Single chat');
  assert.equal(describeLoopPolicy(LOOP_PRESETS.rollover), 'Up to 50 turns · 120 min limit · Rollover up to 2 chats');
  assert.equal(describeLoopPolicy(LOOP_PRESETS.deliverable), 'Up to 50 turns · 120 min limit · Rollover up to 3 chats · Checkpoints (sole file)');
  assert.equal(validateLoopDependencies(LOOP_PRESETS.simple), null);
  assert.equal(validateLoopDependencies(LOOP_PRESETS.deliverable), null);
  assert.deepEqual(validateLoopDependencies({
    ...LOOP_PRESETS.rollover,
    rollover: { ...LOOP_PRESETS.rollover.rollover, checkpoint: 'required' },
  }), { tab: 'rollover', message: 'Enable Checkpoints to attach a checkpoint file on rollover.' });
  assert.deepEqual(validateLoopDependencies({
    ...LOOP_PRESETS.simple,
    signals: [{ name: 'Save', action: 'checkpoint', instruction: 'Save snapshot.' }],
  }), { tab: 'signals', message: 'Enable Checkpoints to use a checkpoint signal rule.' });
});

test('unlimited turns and rollovers normalize, evaluate, and format cleanly', () => {
  const policy = normalizeLoopRules({
    maxIterations: 0,
    maxMinutes: 0,
    contextLimitAction: 'rollover',
    rollover: { max: 0, unlimited: true, openerMode: 'original', checkpoint: 'none' },
  });
  assert.equal(policy.maxIterations, 0);
  assert.equal(policy.rollover.unlimited, true);
  assert.equal(describeLoopPolicy(policy), 'Unlimited turns · Unlimited rollovers');
  assert.match(loopSummary({ status: 'running', phase: 'turn', iteration: 12, maxIterations: 0 }), /Turn 12 \(unlimited\)/);
  const continued = evaluateLoopTurn({
    policy,
    signals: { completion: 'DONE', custom: [] },
    turn: { status: 'completed' },
    answer: 'Still working',
    iteration: 999,
    errors: 0,
    noProgress: 0,
    rollovers: 0,
  });
  assert.equal(continued.action, 'continue');
  const rolledOver = evaluateLoopTurn({
    policy,
    signals: { completion: 'DONE', custom: [] },
    turn: { status: 'failed', error: { code: 'CHATGPT_CONVERSATION_LIMIT', message: 'Limit' } },
    answer: '',
    iteration: 999,
    errors: 0,
    noProgress: 0,
    rollovers: 50,
  });
  assert.equal(rolledOver.action, 'rollover');
});

test('completed turns per chat trigger rollover within Loop budgets', () => {
  const policy = normalizeLoopRules({ maxIterations: 4, rollover: { max: 1, maxTurnsPerChat: 2 } });
  const state = {
    policy, signals: { completion: 'DONE', custom: [] },
    turn: { status: 'completed' }, answer: 'Still working', iteration: 2,
    noProgress: 0, rollovers: 0, completedTurnsInChat: 2,
  };
  assert.equal(isRolloverActive(policy), true);
  assert.match(describeLoopPolicy(policy), /2 turns per chat/);
  assert.equal(evaluateLoopTurn(state).action, 'rollover');
  assert.equal(evaluateLoopTurn({ ...state, completedTurnsInChat: 1, rollovers: 1 }).action, 'continue');
  assert.equal(evaluateLoopTurn({ ...state, rollovers: 1 }).rule, 'Rollover limit');
  assert.equal(evaluateLoopTurn({ ...state, iteration: 4 }).action, 'limit');
  assert.equal(evaluateLoopTurn({ ...state, answer: 'DONE' }).action, 'complete');
});

test('continuing after a rollover failure prepares a reviewable draft only for the original conversation', async () => {
  const { setupLoopContinuation } = await import('../tools/codex-chat-ui/loop-continuation-ui.js');
  const context = { threadId: 'original', message: 'Keep the appendix' };
  const loop = { id: 'loop', currentThreadId: 'original', sessionId: 'session', finishedAt: 123, canContinueHere: true };
  const selections = [];
  let sessionId = 'different';
  const continuation = setupLoopContinuation({
    $: () => new globalThis.EventTarget(),
    getContext: () => context,
    rpc: async (method, params) => {
      assert.equal(method, 'loop/continuation/preview');
      assert.deepEqual(params, { threadId: 'original', loopId: loop.id, finishedAt: 123 });
      return { sessionId, message: 'Continue the report' };
    },
    activeArmed: () => selections.at(-1),
    arm: selection => selections.push(selection),
    setPrompt: message => { context.message = message; },
  });
  await assert.rejects(continuation.prepare(() => true, loop), /original conversation changed/);
  sessionId = 'session';
  await continuation.prepare(() => false, loop);
  assert.equal(selections.length, 0);
  await continuation.prepare(() => true, loop);
  assert.deepEqual(selections, [{ threadId: 'original', continuation: { sessionId, loopId: 'loop', finishedAt: 123 } }]);
  assert.match(context.message, /^Continue the report[\s\S]*Keep the appendix$/);
});

test('manual rollover confirms a different checkpoint once and opens only a verified draft', async t => {
  const { setupManualRollover } = await import('../tools/codex-chat-ui/loop-continuation-ui.js');
  const policy = { checkpoint: { selector: 'glob', filename: 'HANDOFF_v*.*' }, rollover: { checkpoint: 'required' } };
  const loop = { id: 'loop', currentThreadId: 'original', finishedAt: 123, policy, workflowAttachments: [{ id: 'rules' }] };
  const request = { threadId: 'original', sourceClientId: 'tab', loopId: loop.id, finishedAt: loop.finishedAt };
  const alternative = { artifactId: 'artifact', turnId: 'turn', name: 'WORK_v5.tar.xz' };
  const checkpoint = { ...alternative, id: 'verified' };
  const draft = { opener: 'Continue the report', attachments: [...loop.workflowAttachments, checkpoint], checkpoint };

  for (const outcome of ['accept', 'decline', 'chat changed', 'tab changed', 'file changed', 'ordinary draft']) {
    await t.test(outcome, async () => {
      const context = { threadId: request.threadId, sourceClientId: request.sourceClientId, title: 'Report' };
      const calls = [], questions = [], effects = [], errors = [];
      const resume = setupManualRollover({
        dialog: { open: false },
        getContext: () => context,
        rpc: async (method, params) => {
          calls.push([method, params]);
          if (outcome === 'ordinary draft') return draft;
          if (params.offerAlternative) {
            if (outcome === 'chat changed') context.threadId = 'elsewhere';
            return { alternative };
          }
          if (outcome === 'tab changed') context.sourceClientId = 'other-tab';
          if (outcome === 'file changed') return { ...draft, checkpoint: { ...checkpoint, turnId: 'other' } };
          return draft;
        },
        confirmFile: prompt => { questions.push(prompt); return outcome !== 'decline'; },
        createNewChat: async options => {
          effects.push(options);
          context.threadId = 'next';
          return { id: 'next' };
        },
        replaceAttachments: files => effects.push(files),
        setPrompt: message => effects.push(message),
        arm: selection => effects.push(selection),
        notify: (message, error) => { if (error) errors.push(message); },
      });
      await Promise.all([resume(loop), resume(loop)]);
      const offered = !['chat changed', 'ordinary draft'].includes(outcome);
      assert.equal(questions.length, offered ? 1 : 0);
      if (offered) {
        assert.ok(questions[0].includes('HANDOFF_v*.*'));
        assert.ok(questions[0].includes(alternative.name));
        assert.match(questions[0], /only.*saved rules/);
      }
      const expected = [['loop/rollover/prepare', { ...request, offerAlternative: true }]];
      if (offered && outcome !== 'decline') expected.push(['loop/rollover/prepare', { ...request, confirmedAlternative: alternative }]);
      assert.deepEqual(calls, expected);
      if (outcome === 'file changed') assert.match(errors[0], /checkpoint changed/);
      else assert.deepEqual(errors, []);
      assert.deepEqual(effects, ['accept', 'ordinary draft'].includes(outcome) ? [
        { title: 'Report · Continued' }, draft.attachments, draft.opener,
        { threadId: 'next', scenarioId: '', rules: policy, workflowFiles: loop.workflowAttachments },
      ] : []);
      assert.equal(policy.checkpoint.filename, 'HANDOFF_v*.*');
    });
  }
});

test('the Loop menu always includes both destinations even when the primary button fits', async () => {
  const { setupLoopBannerActions } = await import('../tools/codex-chat-ui/loop-continuation-ui.js');
  let resize, split, menu, action;
  class Button extends globalThis.EventTarget {
    attrs = new Set();
    classList = { add() {} };
    append(...children) { this.firstElementChild = children[0]; this.lastElementChild = children.at(-1); }
    setAttribute(name) { this.attrs.add(name); }
    removeAttribute(name) { this.attrs.delete(name); }
    hasAttribute(name) { return this.attrs.has(name); }
    toggleAttribute(name, on) { if (on) this.setAttribute(name); else this.removeAttribute(name); }
    click() { this.dispatchEvent(new globalThis.Event('click')); }
  }
  const notice = {
    ownerDocument: {
      createElement: () => new Button(),
      defaultView: { ResizeObserver: class {
        constructor(callback) { resize = width => { notice.clientWidth = width; callback([{ contentRect: { width } }]); }; }
        observe(target) { assert.equal(target, notice); }
      } },
    },
    querySelector: () => split,
    clientWidth: 800,
    get scrollWidth() { return this.clientWidth; },
    get offsetHeight() { return this.clientWidth < 600 && !split.hasAttribute('data-compact') ? 80 : 60; },
  };
  const render = setupLoopBannerActions(notice, (_, entries) => { menu = entries; });
  const entries = [['Continue in this chat', () => { action = 'here'; }], ['Continue in new chat…'], ['Details']];
  render({ prepend(node) { split = node; } }, entries);
  const primary = split.firstElementChild, toggle = split.lastElementChild;
  assert.equal(primary.textContent, entries[0][0]);
  assert.equal(split.hasAttribute('data-compact'), false);
  primary.click();
  assert.equal(action, 'here');
  action = null;
  toggle.click();
  assert.deepEqual(menu, entries);
  assert.equal(action, null);
  menu[0][1]();
  assert.equal(action, 'here');
  resize(390);
  assert.equal(split.hasAttribute('data-compact'), true);
  assert.equal(toggle.firstElementChild.textContent, 'More');
  toggle.click();
  assert.deepEqual(menu, entries);
  resize(800);
  assert.equal(split.hasAttribute('data-compact'), false);
  toggle.click();
  assert.deepEqual(menu, entries);
});
