import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import '../tools/chrome-bridge-extension/shared/transferIntegrity.js';
import '../tools/chrome-bridge-extension/content/conversationReconciliation.js';
import { BridgeOperations } from '../src/bridge/coordinator/bridgeOperations.js';
import { BridgeCommandRegistry } from '../src/bridge/coordinator/bridgeCommandRegistry.js';
import { BrowserOperationLimiter } from '../src/bridge/browserOperationLimiter.js';

const { reconcile, read } = globalThis.ChatGptConversationReconciliation;
const expected = { conversationId: 'conversation', userMessageId: 'user', assistantMessageId: 'assistant' };
const url = 'https://chatgpt.com/c/conversation';
function record() {
  return { conversation_id: 'conversation', current_node: 'assistant-node', mapping: {
    root: { parent: null, message: null },
    'user-node': { parent: 'root', message: { id: 'user', author: { role: 'user' } } },
    'assistant-node': { parent: 'user-node', message: { id: 'assistant', author: { role: 'assistant' },
      status: 'finished_successfully', end_turn: true, recipient: 'all', channel: 'final',
      content: { content_type: 'text', parts: ['Answer'] } } },
  } };
}

test('conversation reconciliation requires exact branch, role and submitted user boundary', () => {
  const complete = reconcile(record(), expected, 'Answer');
  assert.equal(complete.status, 'matched_complete');
  assert.equal(complete.textMatches, true);
  assert.equal(reconcile(record(), expected, 'Temporarily stable').textMatches, false);
  for (const key of ['conversationId', 'userMessageId', 'assistantMessageId']) {
    assert.equal(reconcile(record(), { ...expected, [key]: 'unrelated' }).status, 'mismatch');
    assert.equal(reconcile(record(), { ...expected, [key]: '' }).status, 'unavailable');
  }
  const branch = record();
  branch.current_node = 'user-node';
  assert.equal(reconcile(branch, expected).reason, 'assistant_not_on_current_branch');
  branch.current_node = 'new-answer';
  branch.mapping['new-answer'] = { parent: 'assistant-node', message: { id: 'new', author: { role: 'assistant' } } };
  assert.equal(reconcile(branch, expected).reason, 'superseded_message');
});

test('exported reconciler fails closed with absent expected identities', () => {
  for (const value of [null, undefined]) {
    assert.deepEqual(reconcile(record(), value), {
      source: 'conversation-record', version: 1, status: 'unavailable', reason: 'missing_identity',
      conversationId: '', userMessageId: '', assistantMessageId: '',
    });
  }
});

test('unfinished, tool and reasoning messages never supply final-message evidence', () => {
  for (const patch of [{ status: 'in_progress' }, { end_turn: false }, { recipient: 'python' }, { channel: 'analysis' }]) {
    const data = record();
    Object.assign(data.mapping['assistant-node'].message, patch);
    assert.equal(reconcile(data, expected).status, 'matched_incomplete');
  }
  const malformed = record();
  delete malformed.mapping['assistant-node'].message.end_turn;
  assert.equal(reconcile(malformed, expected).status, 'unavailable');
  malformed.mapping.root.parent = 'assistant-node';
  assert.equal(reconcile(malformed, expected).reason, 'invalid_branch');
  assert.equal(reconcile({}, expected).status, 'unavailable');
  const duplicate = record();
  duplicate.mapping.root.message = { id: 'assistant' };
  assert.equal(reconcile(duplicate, expected).status, 'unavailable');
});

test('authenticated read stays same-origin and returns no credentials or conversation bodies', async () => {
  const calls = [];
  const response = await read(expected, 'Answer', { url, fetch: async (target, options) => {
    calls.push({ target, options });
    if (calls.length === 1) return new Response('', { status: 401 });
    if (calls.length === 2) return Response.json({ accessToken: 'PRIVATE_TOKEN' });
    return Response.json(record());
  } });
  assert.equal(response.status, 'matched_complete');
  assert.deepEqual(calls.map((call) => call.target), [
    'https://chatgpt.com/backend-api/conversation/conversation',
    'https://chatgpt.com/api/auth/session',
    'https://chatgpt.com/backend-api/conversation/conversation',
  ]);
  for (const call of calls) {
    assert.equal(call.options.method, 'GET');
    assert.equal(call.options.credentials, 'include');
    assert.equal(call.options.redirect, 'error');
  }
  assert.equal(calls[2].options.headers.Authorization, 'Bearer PRIVATE_TOKEN');
  assert.doesNotMatch(JSON.stringify(response), /PRIVATE_TOKEN|Answer|mapping/);
});

test('endpoint failure, schema drift and absent identities degrade to unavailable evidence', async () => {
  for (const fetch of [
    async () => new Response('', { status: 403 }),
    async () => Response.json({ newSchema: true }),
    async () => { throw new Error('network failed PRIVATE_TOKEN'); },
  ]) {
    const response = await read(expected, 'Answer', { url, fetch });
    assert.equal(response.status, 'unavailable');
    assert.doesNotMatch(JSON.stringify(response), /PRIVATE_TOKEN/);
  }
  let calls = 0;
  const fetch = async () => { calls += 1; throw new Error('must not fetch'); };
  await read(expected, '', { url: 'https://example.com/c/conversation', fetch });
  await read(expected, '', { url: 'https://chatgpt.com/c/other', fetch });
  await read({ ...expected, userMessageId: '' }, '', { url, fetch });
  assert.equal((await read(null, '', { url, fetch })).status, 'unavailable');
  assert.equal(calls, 0);
});

test('a generated download button resolves through its exact assistant record and interpreter file', async () => {
  const { readGeneratedFile } = globalThis.ChatGptConversationReconciliation;
  const data = record();
  const message = data.mapping['assistant-node'].message;
  message.content.parts = ['<row><button onClick={()=>GenUI.openUrl("sandbox:/mnt/data/test%20sheet.csv")} variant="outline"><icon name="download"/> Download</button></row>'];
  const calls = [];
  const file = 'https://chatgpt.com/backend-api/estuary/content?fn=test+sheet.csv&sig=EXAMPLE';
  const result = await readGeneratedFile('assistant', 'test sheet.csv', { url, fetch: async (target, options) => {
    calls.push({ target, options });
    if (calls.length === 1) return new Response('', { status: 404 });
    if (calls.length === 2) return Response.json({ accessToken: 'PRIVATE_TOKEN' });
    if (calls.length === 3) return Response.json(data);
    return Response.json({ download_url: file });
  } });
  assert.deepEqual(result, { status: 'available', url: file, fileReferenced: true });
  assert.equal(calls.length, 4);
  const endpoint = new URL(calls.at(-1).target);
  assert.equal(endpoint.pathname, '/backend-api/conversation/conversation/interpreter/download');
  assert.deepEqual(Object.fromEntries(endpoint.searchParams), {
    download_intent: 'true', message_id: 'assistant', sandbox_path: '/mnt/data/test sheet.csv',
  });
  assert.equal(calls.at(-1).options.headers.Authorization, 'Bearer PRIVATE_TOKEN');
  assert.ok(calls.every(call => new URL(call.target).origin === 'https://chatgpt.com' && call.options.redirect === 'error'));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN|GenUI/);
});

test('generated downloads fail closed for unmatched messages, ambiguous paths, and untrusted URLs', async () => {
  const { readGeneratedFile } = globalThis.ChatGptConversationReconciliation;
  const data = record();
  const message = data.mapping['assistant-node'].message;
  const button = path => `<button onClick={() => GenUI.openUrl("sandbox:${path}")}>Download</button>`;
  for (const [id, parts] of [
    ['other', [button('/mnt/data/result.csv')]],
    ['assistant', [button('/mnt/data/%2e%2e/result.csv')]],
    ['assistant', [button('/mnt/data/first/result.csv'), button('/mnt/data/second/result.csv')]],
  ]) {
    message.content.parts = parts;
    let calls = 0;
    const result = await readGeneratedFile(id, 'result.csv', { url, fetch: async () => {
      calls++;
      return Response.json(data);
    } });
    assert.equal(result.status, 'not_referenced');
    assert.equal(calls, 1);
  }
  message.content.parts = [button('/mnt/data/result.csv')];
  for (const resolvedUrl of [
    'https://example.net/backend-api/estuary/content?fn=result.csv',
    'https://chatgpt.com/backend-api/estuary/content?fn=another.csv',
    'https://chatgpt.com/backend-api/estuary/content?id=file_valid&sig=EXAMPLE&fn=another.csv',
    'https://chatgpt.com/backend-api/estuary/content?id=file_valid&id=file_other&sig=EXAMPLE',
    'https://chatgpt.com/backend-api/estuary/content?id=file_valid',
    'https://user@chatgpt.com/backend-api/estuary/content?fn=result.csv',
  ]) {
    const result = await readGeneratedFile('assistant', 'result.csv', { url, fetch: async target => Response.json(
      target.includes('/interpreter/') ? { download_url: resolvedUrl } : data,
    ) });
    assert.deepEqual(result, { status: 'unavailable', reason: 'unsupported_download', fileReferenced: true });
  }
});

test('a generated historical file with an opaque signed URL requires the response to confirm its filename', async () => {
  const root = 'tools/chrome-bridge-extension';
  const scriptPaths = ['shared/transferIntegrity.js', 'shared/artifactImage.js', 'content/conversationReconciliation.js', 'content/artifactTransfer.js'];
  const scripts = await Promise.all(scriptPaths.map(file => fs.readFile(`${root}/${file}`, 'utf8')));
  const chat = record();
  const reference = 'sandbox:/mnt/data/report.tar.xz';
  chat.mapping['assistant-node'].message.content.parts = [`<link href="${reference}">Download</link>`];
  const signedUrl = 'https://chatgpt.com/backend-api/estuary/content?id=file_archive&sig=EXAMPLE';
  let disposition;
  const messages = [];
  const sandbox = vm.createContext({ location: new URL(url), URL, AbortController, setTimeout, clearTimeout,
    crypto: globalThis.crypto, TextDecoder, btoa,
    fetch: async (target, options) => {
      if (new URL(target).pathname.endsWith('/interpreter/download')) {
        return Response.json({ download_url: signedUrl });
      }
      if (target !== signedUrl) {
        assert.equal(target, 'https://chatgpt.com/backend-api/conversation/conversation');
        return Response.json(chat);
      }
      assert.equal(options.credentials, 'include');
      assert.equal(options.redirect, 'error');
      assert.equal(options.mode, 'same-origin');
      const headers = { 'content-type': 'application/x-xz' };
      if (disposition) headers['content-disposition'] = disposition;
      return new Response(new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0]), { headers });
    } });
  for (const script of scripts) vm.runInContext(script, sandbox);
  const transfer = sandbox.ChatGptArtifactTransfer.createArtifactTransfer({
    CONFIG: {}, isBrowserOnlyArtifactUrl: () => false, isCurrentPageNavigationUrl: () => false,
    diagnostic() {}, EXTENSION_API: { httpRequest: () => assert.fail('Exact downloads must stay in the source origin') },
    send: body => messages.push(body),
  });
  const command = { commandId: 'read', type: 'artifact.history.read',
    artifact: { id: 'archive', kind: 'file', name: 'report.tar.xz', url: reference,
      historySource: { sessionId: 'conversation', messageId: 'assistant' } } };
  for (const header of ['', 'attachment; filename="other.tar.xz"']) {
    disposition = header;
    await transfer.handleArtifactFetch(command);
    assert.equal(messages.length, 1);
    const [error] = messages.splice(0);
    assert.equal(error.type, 'command.error');
    assert.match(error.message, /did not confirm the requested file name/);
  }
  disposition = 'attachment; filename="report.tar.xz"';
  await transfer.handleArtifactFetch(command);
  assert.equal(messages.at(-1).type, 'artifact.data.done', messages.at(-1).message);
  assert.equal(messages.at(-1).name, 'report.tar.xz');
  assert.doesNotMatch(JSON.stringify(messages), /EXAMPLE/);
});

test('historical layout downloads retain exact paths for both targeted and file-only reads', async () => {
  const data = record();
  const assistant = data.mapping['assistant-node'].message;
  const reference = 'sandbox:/mnt/data/report%20archive.tar.xz';
  assistant.content.parts = [
    '<box><row><text><link href="' + reference + '">Скачать архив</link></text></row>'
      + '<caption>40 МиБ · контрольные суммы проверены</caption></box>',
    '`<link href="sandbox:/mnt/data/code-example.zip">Example</link>`',
    '<link href="https://example.test/download.zip">External</link>',
  ];
  const { projectHistory, readGeneratedFile, readHistory } = globalThis.ChatGptConversationReconciliation;
  const historyFiles = [{ name: 'report archive.tar.xz', url: reference }];
  const [projected] = await projectHistory(data, 'conversation', 'assistant');
  assert.deepEqual(projected.historyFiles, historyFiles);
  const catalog = await readHistory('conversation', { url, filesOnly: true, fetch: async () => Response.json(data) });
  assert.deepEqual(catalog.messages, [{ id: 'assistant', role: 'assistant', historyFiles }]);
  const download = 'https://chatgpt.com/backend-api/estuary/content?fn=report+archive.tar.xz';
  const result = await readGeneratedFile('assistant', historyFiles[0].name, {
    url, history: { conversationId: 'conversation', reference },
    fetch: async target => {
      const request = new URL(target);
      if (!request.pathname.endsWith('/interpreter/download')) return Response.json(data);
      assert.equal(request.searchParams.get('message_id'), 'assistant');
      assert.equal(request.searchParams.get('sandbox_path'), '/mnt/data/report archive.tar.xz');
      return Response.json({ download_url: download });
    },
  });
  assert.equal(result.url, download);
});

test('imported history preserves file cards and upload labels while keeping code examples literal', async () => {
  const data = record();
  const user = data.mapping['user-node'].message;
  user.content = { content_type: 'multimodal_text', parts: [{ asset_pointer: 'private' }] };
  user.metadata = { attachments: [{ id: 'file_private-fixture', name: 'seed.txt', mimeType: 'text/plain', size: 12 }] };
  const button = '<button onClick={()=>GenUI.openUrl("sandbox:/mnt/data/card.csv")} variant="outline">Download</button>';
  const markdown = '[Data](sandbox:/mnt/data/report%20data.csv)';
  const code = '`[Example](sandbox:/mnt/data/inline.csv)`\n\n```jsx\n' + button.replace('card.csv', 'literal.csv') + '\n```';
  data.mapping['assistant-node'].message.content.parts = [
    `Summary\n\n<card gap={2}><row><col>**card.csv** <caption>CSV file</caption></col>${button}</row></card>\n\n${markdown}\n\n${code}`,
  ];
  const { projectHistory, readGeneratedFile } = globalThis.ChatGptConversationReconciliation;
  const projected = await projectHistory(data, 'conversation');
  const uploadIdentity = createHash('sha256').update(JSON.stringify(['conversation', 'user', 0, 'file_private-fixture'])).digest('hex');
  assert.ok(!JSON.stringify(projected).includes('file_private-fixture'));
  assert.deepEqual(projected, [
    { id: 'user', role: 'user', text: '', historyAttachments: [{ name: 'seed.txt', mime: 'text/plain', size: 12, attachmentIndex: 0, uploadIdentity }] },
    { id: 'assistant', role: 'assistant', text: `Summary\n\nCSV file\n\n${markdown}\n\n${code}`,
      historyFiles: [{ name: 'card.csv', url: 'sandbox:/mnt/data/card.csv' },
        { name: 'report data.csv', url: 'sandbox:/mnt/data/report%20data.csv' }] },
  ]);
  const download = 'https://chatgpt.com/backend-api/estuary/content?fn=report+data.csv';
  const history = { conversationId: 'conversation', reference: 'sandbox:/mnt/data/report%20data.csv' };
  const options = { url: 'https://chatgpt.com/c/other', history, fetch: async target => {
    const request = new URL(target);
    if (!request.pathname.endsWith('/interpreter/download')) {
      assert.equal(request.pathname, '/backend-api/conversation/conversation');
      return Response.json(data);
    }
    assert.equal(request.pathname, '/backend-api/conversation/conversation/interpreter/download');
    assert.equal(request.searchParams.get('message_id'), 'assistant');
    assert.equal(request.searchParams.get('sandbox_path'), '/mnt/data/report data.csv');
    return Response.json({ download_url: download });
  } };
  assert.equal((await readGeneratedFile('assistant', 'report data.csv', options)).url, download);
  assert.equal((await readGeneratedFile('assistant', 'report data.csv', { ...options,
    history: { ...history, reference: 'sandbox:/mnt/data/other/report%20data.csv' },
  })).status, 'not_referenced');
  let requests = 0;
  const wrongConversation = await readGeneratedFile('assistant', 'report data.csv', { ...options, fetch: async () => {
    requests++;
    return Response.json({ ...data, conversation_id: 'other' });
  } });
  assert.equal(wrongConversation.status, 'not_referenced');
  assert.equal(requests, 1);
});

test('historical upload download proves the exact user attachment and scopes its signed URL', async () => {
  const { readUploadedFile } = globalThis.ChatGptConversationReconciliation;
  const data = record();
  data.mapping['user-node'].message.metadata = { attachments: [
    { id: 'file_first', name: 'seed.txt', size: 10 },
    { id: 'file_original', name: 'seed.txt', size: 12 },
  ] };
  const expectedUpload = { conversationId: 'conversation', userMessageId: 'user', fileName: 'seed.txt', fileSize: 12, attachmentIndex: 1 };
  const uploadIdentity = createHash('sha256').update(JSON.stringify(['conversation', 'user', 1, 'file_original'])).digest('hex');
  const signedUrl = 'https://chatgpt.com/backend-api/estuary/content?id=file_original&sig=EXAMPLE';
  let signerUrl = signedUrl;
  let signerCalls = 0;
  const deps = { url: 'https://chatgpt.com/c/other', fetch: async (target, options) => {
    const request = new URL(target);
    assert.equal(request.origin, 'https://chatgpt.com');
    assert.equal(options.redirect, 'error');
    if (request.pathname === '/backend-api/conversation/conversation') return Response.json(data);
    signerCalls++;
    assert.equal(request.pathname, '/backend-api/files/download/file_original');
    assert.equal(request.searchParams.get('download_intent'), 'false');
    assert.equal(request.searchParams.get('check_context_scopes_for_conversation_id'), 'conversation');
    return Response.json({ download_url: signerUrl });
  } };
  assert.equal((await readUploadedFile({ ...expectedUpload, uploadIdentity }, deps)).url, signedUrl);
  for (const invalid of [{ attachmentIndex: 0 }, { userMessageId: 'assistant' }, { fileName: 'other.txt' }]) {
    assert.equal((await readUploadedFile({ ...expectedUpload, ...invalid }, deps)).status, 'not_referenced');
  }
  assert.equal(signerCalls, 1);
  const attachment = data.mapping['user-node'].message.metadata.attachments[1];
  attachment.id = 'file_replacement';
  const changed = await readUploadedFile({ ...expectedUpload, uploadIdentity }, deps);
  assert.deepEqual(changed, { status: 'not_referenced', reason: 'upload_identity_changed' });
  assert.equal(signerCalls, 1);
  attachment.id = 'file_original';
  for (const url of [signedUrl.replace('file_original', 'file_first'), signedUrl.replace('chatgpt.com', 'example.com'),
    `${signedUrl}&id=file_first`]) {
    signerUrl = url;
    assert.equal((await readUploadedFile(expectedUpload, deps)).reason, 'unsupported_download');
  }
});

test('a pinned history upload requires a compatible runtime and rejects replaced bytes before requesting a download', async () => {
  const data = record();
  data.mapping['user-node'].message.metadata = { attachments: [{ id: 'file_replacement', name: 'seed.txt', size: 12 }] };
  const uploadIdentity = createHash('sha256').update(JSON.stringify(['conversation', 'user', 0, 'file_original'])).digest('hex');
  const artifact = { id: 'history-upload', kind: 'file', name: 'seed.txt', size: 12,
    historySource: { sessionId: 'conversation', messageId: 'user', attachmentIndex: 0, uploadIdentity } };
  let recordReads = 0;
  const sandbox = vm.createContext({ location: new URL(url), URL, AbortController, setTimeout, clearTimeout,
    TextEncoder, crypto: globalThis.crypto, fetch: async target => {
      assert.equal(target, 'https://chatgpt.com/backend-api/conversation/conversation');
      recordReads++;
      return Response.json(data);
    } });
  const root = 'tools/chrome-bridge-extension';
  const files = ['shared/transferIntegrity.js', 'shared/artifactImage.js', 'content/conversationReconciliation.js', 'content/artifactTransfer.js'];
  for (const script of await Promise.all(files.map(file => fs.readFile(root + '/' + file, 'utf8')))) vm.runInContext(script, sandbox);
  const client = { id: 'tab', clientVersion: '4.9.8' };
  const registry = new BridgeCommandRegistry({ hub: {
    clients: [client],
    sendToClientWithDelivery(_clientId, payload) {
      setImmediate(() => void transfer.handleArtifactFetch(payload));
      return { client, delivered: Promise.resolve() };
    },
  } });
  const transfer = sandbox.ChatGptArtifactTransfer.createArtifactTransfer({
    isBrowserOnlyArtifactUrl: () => false, isCurrentPageNavigationUrl: () => false,
    diagnostic() {}, send: body => registry.handleResponse(client.id, body),
  });
  const readPinned = () => registry.send('artifact.history.read', { artifact }, { sourceClientId: client.id });
  await assert.rejects(readPinned(), { code: 'UPLOAD_IDENTITY_UNSUPPORTED' });
  assert.equal(recordReads, 0);
  client.clientVersion = '4.9.9';
  await assert.rejects(readPinned(), { code: 'UPLOAD_IDENTITY_CHANGED' });
  assert.equal(recordReads, 1);
  registry.close();
});

test('historical attachments encode and hand off one bounded chunk at a time', async () => {
  const raw = Buffer.alloc(96 * 1024 + 1, 0xab);
  const messages = [];
  const downloadUrl = 'https://chatgpt.com/backend-api/estuary/content?id=file_original';
  let fetches = 0;
  const sandbox = vm.createContext({
    crypto: globalThis.crypto,
    fetch: async target => {
      assert.equal(target, downloadUrl);
      fetches++;
      return new Response(raw, { headers: { 'Content-Type': 'application/octet-stream' } });
    },
    btoa(value) {
      assert.ok(value.length <= 36 * 1024);
      return btoa(value);
    },
    ChatGptConversationReconciliation: {
      readUploadedFile: async () => ({ status: 'available', url: downloadUrl }),
      fetchChatGpt: (...args) => sandbox.fetch(...args),
    },
  });
  const root = 'tools/chrome-bridge-extension';
  const files = ['shared/transferIntegrity.js', 'shared/artifactImage.js', 'content/artifactTransfer.js'];
  for (const script of await Promise.all(files.map(file => fs.readFile(`${root}/${file}`, 'utf8')))) vm.runInContext(script, sandbox);
  vm.runInContext('delete Uint8Array.prototype.toBase64', sandbox);
  let markFirstChunk;
  const firstChunk = new Promise(resolve => { markFirstChunk = resolve; });
  let acknowledge;
  const receipt = new Promise(resolve => { acknowledge = resolve; });
  const transfer = sandbox.ChatGptArtifactTransfer.createArtifactTransfer({
    CONFIG: { artifactChunkSize: 48 * 1024 + 1 },
    isBrowserOnlyArtifactUrl: () => false, isCurrentPageNavigationUrl: () => false,
    diagnostic() {},
    send: body => messages.push(body),
    async sendArtifactProgress(body) {
      messages.push(body);
      if (body.index === 0) {
        markFirstChunk();
        await receipt;
      }
    },
  });
  const artifact = { id: 'history-upload', kind: 'file', name: 'seed.bin', size: raw.length,
    historySource: { sessionId: 'conversation', messageId: 'user', attachmentIndex: 0 } };
  const retrieve = transfer.handleArtifactFetch({ type: 'artifact.history.read', commandId: 'upload', artifact });
  assert.equal(await Promise.race([firstChunk.then(() => 'waiting'), retrieve.then(() => 'finished')]), 'waiting');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(messages.map(body => body.type), ['artifact.data.started', 'artifact.data.chunk']);
  acknowledge();
  await retrieve;
  const chunks = messages.filter(body => body.type === 'artifact.data.chunk');
  assert.deepEqual(chunks.map(body => body.offset), [0, 48 * 1024, 96 * 1024]);
  const encoded = chunks.map(body => body.contentBase64).join('');
  assert.equal(encoded, raw.toString('base64'));
  assert.equal(messages.at(-1).type, 'artifact.data.done');
  assert.equal(messages.at(-1).sha256, createHash('sha256').update(raw).digest('hex'));

  messages.length = 0;
  await transfer.handleArtifactFetch({ type: 'artifact.history.read', commandId: 'large',
    artifact: { ...artifact, size: sandbox.ChatGptTransferIntegrity.MAX_RAW_SIZE + 1 } });
  assert.equal(fetches, 1);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].code, 'ARTIFACT_TOO_LARGE');
});

test('navigation and cancellation invalidate a pending record read', async () => {
  const location = new URL(url);
  const sandbox = vm.createContext({ URL, location, AbortController, setTimeout, clearTimeout,
    fetch: async () => { location.href = 'https://chatgpt.com/c/other'; return Response.json(record()); } });
  vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/conversationReconciliation.js', 'utf8'), sandbox);
  assert.equal((await sandbox.ChatGptConversationReconciliation.read(expected, 'Answer')).reason, 'page_conversation_changed');
  const controller = new AbortController();
  controller.abort();
  const cancelled = await read(expected, 'Answer', { url, signal: controller.signal, fetch: async (_url, options) => {
    assert.equal(options.signal.aborted, true);
    throw new Error('aborted');
  } });
  assert.equal(cancelled.status, 'unavailable');
  assert.equal(cancelled.reason, 'cancelled');
});

for (const first of ['cancelled', 'timeout']) {
  test(`pending reconciliation reports ${first} when it aborts first`, async () => {
    let expire;
    let cleared = false;
    const controller = new AbortController();
    const sandbox = vm.createContext({ URL, AbortController,
      setTimeout(callback, ms) { assert.equal(ms, 4000); expire = callback; return 1; },
      clearTimeout(timer) { assert.equal(timer, 1); cleared = true; },
      fetch: async (_url, { signal }) => {
        if (first === 'cancelled') { controller.abort('caller reason'); expire(); }
        else { expire(); controller.abort('caller reason'); }
        signal.throwIfAborted();
      },
    });
    vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/conversationReconciliation.js', 'utf8'), sandbox);
    const result = await sandbox.ChatGptConversationReconciliation.read(expected, 'Answer', { url, signal: controller.signal });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.reason, first);
    assert.equal(cleared, true);
  });
}

test('DOM recovery is unchanged by default and optional evidence survives server projection', async () => {
  const sent = [];
  let fetches = 0;
  const sandbox = vm.createContext({ location: new URL(url), document: { title: 'Chat' }, URL, AbortController,
    setTimeout, clearTimeout, fetch: async () => { fetches += 1; return new Response('', { status: 403 }); } });
  for (const file of ['conversationReconciliation', 'responseRecovery']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/content/${file}.js`, 'utf8'), sandbox);
  }
  const snapshot = { answer: 'DOM answer', messageId: 'assistant', artifacts: [] };
  const api = sandbox.ChatGptResponseRecovery.createResponseRecovery({
    readRecentAssistantSnapshots: () => [snapshot], getCurrentSession: () => ({ id: 'conversation' }),
    normalizeText: (value) => value, diagnostic() {}, send: (payload) => sent.push(payload),
  });
  await api.handleResponseRecoverLatest({ commandId: 'default' });
  assert.equal(fetches, 0);
  assert.equal(sent[0].answer, 'DOM answer');
  await api.handleResponseRecoverLatest({ commandId: 'opt-in', reconcileConversation: expected });
  assert.equal(fetches, 1);
  assert.equal(sent[1].answer, 'DOM answer');
  assert.equal(sent[1].reconciliation.status, 'unavailable');
  const bridge = new BridgeOperations({ artifacts: new Map(), sendCommand: async (type, payload) => {
    assert.equal(type, 'response.recover.latest');
    assert.deepEqual(payload.reconcileConversation, expected);
    return sent[1];
  } });
  const recovered = await bridge.recoverLatestResponse({ reconcileConversation: expected });
  assert.equal(recovered.reconciliation.status, 'unavailable');
  assert.equal(recovered.answer, 'DOM answer');

  const differentAssistant = { ...expected, assistantMessageId: 'expected-assistant' };
  await api.handleResponseRecoverLatest({ commandId: 'mismatch', reconcileConversation: differentAssistant });
  assert.equal(fetches, 1, 'local identity mismatch must not fetch the record');
  assert.deepEqual(JSON.parse(JSON.stringify(sent[2].reconciliation)), {
    source: 'conversation-record', version: 1, status: 'mismatch', reason: 'observed_assistant_identity',
    ...differentAssistant,
  });
});

test('history import projects only visible text on the selected branch', async () => {
  const data = record();
  data.mapping['user-node'].message.content = { content_type: 'multimodal_text', parts: ['Question', { asset_pointer: 'private' }] };
  data.mapping.root.message = { id: 'hidden', author: { role: 'user' }, metadata: { is_visually_hidden_from_conversation: true }, content: { content_type: 'text', parts: ['hidden'] } };
  data.mapping.alternate = { parent: 'user-node', message: { id: 'alternate', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['alternate'] } } };
  const expectedMessages = [{ id: 'user', role: 'user', text: 'Question' }, { id: 'assistant', role: 'assistant', text: 'Answer' }];
  const { readHistory, projectHistory } = globalThis.ChatGptConversationReconciliation;
  assert.deepEqual(await projectHistory(data, 'conversation'), expectedMessages);
  const history = await readHistory('conversation', { url, fetch: async () => Response.json(data) });
  assert.deepEqual(history.messages, expectedMessages);
  assert.deepEqual(history.completedAssistantIds, ['assistant']);
  data.mapping['assistant-node'].message.status = 'finished_partial';
  const partial = await readHistory('conversation', { url, fetch: async () => Response.json(data) });
  assert.deepEqual(partial.messages, expectedMessages);
  assert.deepEqual(partial.completedAssistantIds, []);
  assert.equal(await projectHistory(data, 'wrong'), null);
  data.mapping.root.parent = 'assistant-node';
  assert.equal(await projectHistory(data, 'conversation'), null);
});

test('imported history preserves only citations backed by the same assistant text and public URLs', async () => {
  const data = record();
  const { projectHistory } = globalThis.ChatGptConversationReconciliation;
  const first = '<Cite ref="turn1search3"/>';
  const second = '<Cite ref="turn1search13"/>';
  const ambiguous = '<Cite ref="turn2search11"/>';
  const unmatched = '<Cite ref="turn3search22"/>';
  const assistant = data.mapping['assistant-node'].message;
  assistant.content.parts = [`First. ${first}\n\nSecond. ${second}\n\n${ambiguous} ${unmatched}`];
  const result = (turn_index, ref_index, attributes) => ({ ref_id: { turn_index, ref_index, ref_type: 'search' }, ...attributes });
  assistant.metadata = { search_result_groups: [{ entries: [
    result(1, 3, { url: 'https://example.com/public(a)', attribution: 'Official [reference]' }),
    result(1, 13, { url: 'javascript:unsafe', title: 'Invalid' }),
    result(1, 13, { url: 'https://example.org/article', title: 'Second page' }),
    result(2, 11, { url: 'https://example.org/conflict-one' }),
    result(2, 11, { url: 'https://example.org/conflict-two' }),
    result(2, 12, { url: 'https://example.net/unreferenced', title: 'Unreferenced' }),
    result(3, 22, { url: 'https://name:password@example.org/private' }),
  ] }] };
  data.mapping['user-node'].message.content = { content_type: 'text', parts: [first] };
  assert.deepEqual(await projectHistory(data, 'conversation'), [
    { id: 'user', role: 'user', text: first },
    { id: 'assistant', role: 'assistant', text: `First. [Official reference](https://example.com/public%28a%29)\n\nSecond. [Second page](https://example.org/article)\n\n${ambiguous} ${unmatched}` },
  ]);
});

test('imported history resolves persisted zero-based result groups only for one marker turn', async () => {
  const { projectHistory } = globalThis.ChatGptConversationReconciliation;
  const data = record();
  const assistant = data.mapping['assistant-node'].message;
  assistant.metadata = { search_result_groups: [{ entries: [
    { ref_id: { turn_index: 0, ref_index: 3, ref_type: 'search' }, url: 'https://example.com/three' },
    { ref_id: { turn_index: 0, ref_index: 13, ref_type: 'search' }, url: 'https://example.com/thirteen' },
  ] }] };
  const first = '<Cite ref="turn380716search3"/>';
  assistant.content.parts = [`${first} <Cite ref="turn380716search13"/>`];
  assert.equal((await projectHistory(data, 'conversation')).at(-1).text, '[example.com](https://example.com/three) [example.com](https://example.com/thirteen)');
  assert.deepEqual((await projectHistory(data, 'conversation', 'assistant')).map(message => message.sources), [[
    { label: 'example.com', url: 'https://example.com/three' },
    { label: 'example.com', url: 'https://example.com/thirteen' },
  ]]);
  assert.deepEqual(await projectHistory(data, 'conversation', 'user'), []);
  assert.deepEqual(await projectHistory(data, 'conversation', 'other-assistant'), []);
  assistant.content.parts = [`${first} <Cite ref="turn42search13"/>`];
  assert.equal((await projectHistory(data, 'conversation')).at(-1).text, assistant.content.parts[0]);
  assistant.content.parts = [`${first} <Cite ref="turn0search13"/>`];
  assert.equal((await projectHistory(data, 'conversation')).at(-1).text, assistant.content.parts[0]);
});

test('history learns authenticated reads for the exact conversation without retaining the token', async () => {
  const sandbox = vm.createContext({ URL, AbortController, setTimeout, clearTimeout });
  vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/conversationReconciliation.js', 'utf8'), sandbox);
  const { readHistory } = sandbox.ChatGptConversationReconciliation;
  const calls = [];
  let tokenNumber = 0;
  let authStatus = 200;
  const deps = {
    url: 'https://chatgpt.com/c/another-chat',
    fetch: async (target, options) => {
      const pathname = new URL(target).pathname;
      const authorization = options.headers?.Authorization;
      calls.push([pathname, authorization]);
      if (pathname === '/api/auth/session') return Response.json({ accessToken: `PRIVATE_TOKEN_${++tokenNumber}` });
      if (!authorization) return new Response('', { status: 404 });
      if (authStatus !== 200) return new Response('', { status: authStatus });
      return Response.json({ ...record(), conversation_id: pathname.split('/').at(-1) });
    },
  };
  const result = await readHistory('conversation', deps);
  assert.equal(result.status, 'available');
  assert.equal(result.initialStatus, 404);
  assert.equal(result.authRetry, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_TOKEN|mapping/);
  assert.deepEqual(calls.splice(0), [
    ['/backend-api/conversation/conversation', undefined],
    ['/api/auth/session', undefined],
    ['/backend-api/conversation/conversation', 'Bearer PRIVATE_TOKEN_1'],
  ]);

  const next = await readHistory('conversation', deps);
  assert.equal(next.status, 'available');
  assert.equal(next.authRetry, false);
  assert.deepEqual(calls.splice(0), [
    ['/api/auth/session', undefined],
    ['/backend-api/conversation/conversation', 'Bearer PRIVATE_TOKEN_2'],
  ]);
  assert.equal((await readHistory('other', deps)).status, 'available');
  assert.deepEqual(calls.splice(0)[0], ['/backend-api/conversation/other', undefined]);

  authStatus = 401;
  assert.equal((await readHistory('conversation', deps)).reason, 'http_401');
  assert.deepEqual(calls.splice(0)[0], ['/api/auth/session', undefined]);
  authStatus = 200;
  assert.equal((await readHistory('conversation', deps)).status, 'available');
  assert.deepEqual(calls[0], ['/backend-api/conversation/conversation', undefined]);
});

test('ChatGPT history rate limits honor Retry-After and pause reads in the same tab', async () => {
  const start = Date.UTC(2026, 11, 7);
  const source = await fs.readFile('tools/chrome-bridge-extension/content/conversationReconciliation.js', 'utf8');
  for (const { previous, header, delay, stage } of [
    { previous: [], delay: 30_000, stage: 'conversation_get' },
    { previous: [401], header: '12', delay: 12_000, stage: 'auth_session' },
    { previous: [401, 200], header: new Date(start + 48_000).toUTCString(), delay: 48_000, stage: 'authenticated_conversation_get' },
  ]) {
    let now = start;
    const calls = [];
    const sandbox = vm.createContext({ URL, AbortController, setTimeout, clearTimeout });
    vm.runInContext(source, sandbox);
    const { readHistory, read } = sandbox.ChatGptConversationReconciliation;
    const deps = { url, now: () => now, fetch: async target => {
      calls.push(target);
      const index = calls.length - 1;
      if (previous[index] === 401) return new Response('', { status: 401 });
      if (previous[index] === 200) return Response.json({ accessToken: 'PRIVATE_TOKEN' });
      if (index === previous.length) return new Response('', {
        status: 429, headers: header ? { 'Retry-After': header } : {},
      });
      return Response.json(record());
    } };
    const limited = await readHistory('conversation', deps);
    assert.equal(limited.status, 'unavailable');
    assert.equal(limited.reason, 'http_429');
    assert.equal(limited.stage, stage);
    assert.equal(limited.rateLimit.source, 'chatgpt');
    assert.equal(limited.rateLimit.retryAt, start + delay);
    assert.doesNotMatch(JSON.stringify(limited), /PRIVATE_TOKEN/);
    now = start + delay - 1;
    assert.equal((await readHistory('other-conversation', deps)).stage, 'rate_limit_backoff');
    assert.equal((await read(expected, 'Answer', deps)).reason, 'http_429');
    assert.equal(calls.length, previous.length + 1);
    now += 1;
    assert.equal((await readHistory('conversation', deps)).status, 'available');
    assert.equal(calls.length, previous.length + 2);
  }
});

test('history recovery on 429 uses the visible chat and skips scrolling', async () => {
  const sent = [];
  let fetches = 0;
  const sandbox = vm.createContext({
    location: new URL(url), document: { title: 'Chat' }, URL, AbortController, setTimeout, clearTimeout,
    fetch: async () => { fetches++; return new Response('', { status: 429 }); },
  });
  for (const file of ['conversationReconciliation', 'responseRecovery']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/content/${file}.js`, 'utf8'), sandbox);
  }
  const api = sandbox.ChatGptResponseRecovery.createResponseRecovery({
    getCurrentSession: () => ({ id: 'conversation' }), isGenerating: () => false,
    readVisibleHistory: () => [{ id: 'user', role: 'user', text: 'Question' }],
    readOlderVisibleHistory: () => assert.fail('rate-limited history should not scroll the tab'),
    diagnostic() {},
    send: payload => sent.push(payload),
  });
  await api.handleResponseRecoverList({ commandId: 'first', historySessionId: 'conversation' });
  await api.handleResponseRecoverList({ commandId: 'second', historySessionId: 'conversation' });
  assert.equal(fetches, 1);
  for (const { history } of sent) {
    assert.equal(history.status, 'available');
    assert.equal(history.source, 'visible-dom');
    assert.equal(history.reason, 'http_429');
    assert.equal(history.rateLimit.source, 'chatgpt');
    assert.equal(history.rateLimit.retryAt, sent[0].history.rateLimit.retryAt);
    assert.equal(history.messages[0].text, 'Question');
  }
  assert.equal(sent.length, 2);
});

test('background history uses the visible transcript during generation and reads the record once stopped', async () => {
  const sent = [];
  let fetches = 0;
  let generating = true;
  const sandbox = vm.createContext({ location: new URL(url), document: { title: 'Chat' }, URL, AbortController,
    setTimeout, clearTimeout, fetch: async () => { fetches++; return Response.json(record()); } });
  for (const file of ['conversationReconciliation', 'responseRecovery']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/content/${file}.js`, 'utf8'), sandbox);
  }
  const api = sandbox.ChatGptResponseRecovery.createResponseRecovery({
    getCurrentSession: () => ({ id: 'conversation' }), isGenerating: () => generating,
    readVisibleHistory: () => [{ id: 'user', role: 'user', text: 'Question' }, { id: 'assistant', role: 'assistant', text: 'Partial reply' }],
    readOlderVisibleHistory: () => assert.fail('background history should not scroll the tab'),
    diagnostic() {}, send: payload => sent.push(payload),
  });
  const request = { commandId: 'refresh', historySessionId: 'conversation', historyBackground: true, historyObserveGeneration: true };
  await api.handleResponseRecoverList(request);
  assert.equal(fetches, 0);
  assert.equal(sent[0].history.source, 'visible-dom');
  assert.equal(sent[0].history.messages.length, 1);
  assert.equal(sent[0].history.live.messages.at(-1).text, 'Partial reply');

  generating = false;
  await api.handleResponseRecoverList(request);
  assert.equal(fetches, 1);
  assert.equal(sent[1].history.source, 'conversation-record');
  assert.equal(sent[1].history.messages.at(-1).text, 'Answer');
});

test('current-session history avoids HTTP when the tab changes before dispatch', async () => {
  const sent = [];
  const otherUrl = new URL('https://chatgpt.com/c/other');
  const sandbox = vm.createContext({ location: otherUrl, URL, AbortController, setTimeout, clearTimeout,
    fetch: async () => assert.fail('a different tab session must not fetch the conversation'),
    chrome: { runtime: { async sendMessage() {
      sandbox.location = otherUrl;
      return { validUntil: Date.now() + 100 };
    } } },
  });
  for (const file of ['conversationReconciliation', 'responseRecovery']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/content/${file}.js`, 'utf8'), sandbox);
  }
  const api = sandbox.ChatGptResponseRecovery.createResponseRecovery({
    getCurrentSession: () => ({ id: sandbox.location.pathname.split('/').at(-1) }),
    collectSessions: () => [{ id: 'conversation' }], diagnostic() {}, send: payload => sent.push(payload),
  });
  const request = { commandId: 'refresh', historySessionId: 'conversation', historyRequireCurrentSession: true };
  await api.handleResponseRecoverList(request);
  assert.equal(sent[0].type, 'command.error');
  assert.match(sent[0].message, /conversation changed/);

  sandbox.location = new URL(url);
  await api.handleResponseRecoverList(request);
  assert.equal(sent[1].history.status, 'unavailable');
  assert.equal(sent[1].history.reason, 'page_conversation_changed');
});

test('artifact lookups and transfers preserve ChatGPT Retry-After across browser tabs', async t => {
  const root = 'tools/chrome-bridge-extension';
  const scriptPaths = ['shared/transferIntegrity.js', 'shared/artifactImage.js', 'content/conversationReconciliation.js', 'content/artifactTransfer.js'];
  const scripts = await Promise.all(scriptPaths.map(file => fs.readFile(`${root}/${file}`, 'utf8')));
  const chat = record();
  chat.mapping['assistant-node'].message.content.parts = ['[Checkpoint](sandbox:/mnt/data/checkpoint.zip)'];
  const responses = [
    () => Response.json(chat),
    () => Response.json({ download_url: 'https://chatgpt.com/backend-api/estuary/content?fn=checkpoint.zip' }),
  ];
  for (const [phase, requestsBeforeThrottle] of [['record', 0], ['signed link', 1], ['file bytes', 2]]) {
    await t.test(phase, async () => {
      const retryAt = Math.ceil((Date.now() + 45_000) / 1000) * 1000;
      const header = new Date(retryAt).toUTCString();
      const fetches = [];
      const sandbox = vm.createContext({ location: new URL(url), URL, AbortController, setTimeout, clearTimeout,
        fetch: async target => {
          fetches.push(target);
          if (fetches.length <= requestsBeforeThrottle) return responses[fetches.length - 1]();
          assert.equal(fetches.length, requestsBeforeThrottle + 1);
          return new Response('', { status: 429, headers: { 'Retry-After': header } });
        },
      });
      for (const script of scripts) vm.runInContext(script, sandbox);
      const limiter = new BrowserOperationLimiter({ limits: {
        read: { perSecond: 8, perMinute: 120 }, write: { perSecond: 2, perMinute: 30 }, maxWaitMs: 1_000,
      } });
      const sent = [];
      const registry = new BridgeCommandRegistry({ limiter, hub: {
        sendToClientWithDelivery(clientId, payload) {
          sent.push(clientId);
          setImmediate(() => void transfer.handleArtifactFetch(payload));
          return { client: { id: clientId }, delivered: Promise.resolve() };
        },
      } });
      const transfer = sandbox.ChatGptArtifactTransfer.createArtifactTransfer({
        isBrowserOnlyArtifactUrl: () => false, isCurrentPageNavigationUrl: () => false,
        diagnostic() {},
        EXTENSION_API: { httpRequest: () => assert.fail('Throttle must end this attempt') },
        send: body => registry.handleResponse('tab-a', body),
      });
      const artifact = { id: 'fixture-file', kind: 'file', name: 'checkpoint.zip', url: 'sandbox:/mnt/data/checkpoint.zip',
        historySource: { sessionId: 'conversation', messageId: 'assistant' } };
      for (const sourceClientId of ['tab-a', 'tab-b']) {
        await assert.rejects(registry.send('artifact.history.read', { artifact }, { sourceClientId }), error => {
          assert.equal(error.code, 'CHATGPT_RATE_LIMIT');
          assert.equal(error.statusCode, 429);
          assert.equal(error.extra.rateLimit.retryAt, retryAt);
          assert.equal(error.extra.rateLimit.operation, 'artifact.history.read');
          assert.equal(error.extra.rateLimit.category, 'read');
          assert.equal(error.extra.rateLimit.second.count, 1);
          return true;
        });
      }
      const history = await sandbox.ChatGptConversationReconciliation.readHistory('conversation');
      assert.equal(history.stage, 'rate_limit_backoff');
      assert.equal(history.rateLimit.retryAt, retryAt);
      assert.deepEqual(sent, ['tab-a']);
      assert.equal(fetches.length, requestsBeforeThrottle + 1);
      registry.close();
    });
  }
});

test('history recovery accepts a generating chat and falls back to its visible messages on 404', async () => {
  const sent = [];
  const diagnostics = [];
  const sandbox = vm.createContext({
    location: new URL(url), document: { title: 'Chat' }, URL, AbortController, setTimeout, clearTimeout,
    fetch: async (target) => target.endsWith('/api/auth/session')
      ? Response.json({ accessToken: 'PRIVATE_TOKEN' }) : new Response('', { status: 404 }),
  });
  for (const file of ['conversationReconciliation', 'responseRecovery']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/content/${file}.js`, 'utf8'), sandbox);
  }
  const api = sandbox.ChatGptResponseRecovery.createResponseRecovery({
    getCurrentSession: () => ({ id: 'conversation' }), isGenerating: () => true,
    readVisibleHistory: () => [{ id: 'user', role: 'user', text: 'Question' }],
    diagnostic: (name, data) => diagnostics.push({ name, data }),
    send: (payload) => sent.push(payload),
  });
  await api.handleResponseRecoverList({ commandId: 'import', historySessionId: 'conversation' });
  assert.equal(sent[0].history.status, 'available');
  assert.equal(sent[0].history.source, 'visible-dom');
  assert.equal(sent[0].history.partial, true);
  assert.equal(sent[0].sourceGenerating, true);
  assert.equal(sent[0].history.messages[0].text, 'Question');
  assert.equal(diagnostics[0].data.reason, 'http_404');
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_TOKEN|Question/);
});

test('history timeout retains the HTTP stage and status', async () => {
  const sandbox = vm.createContext({ URL, AbortController,
    setTimeout(callback, ms) { assert.equal(ms, 10000); sandbox.expire = callback; return 1; },
    clearTimeout() {},
    fetch: async (target, options) => {
      if (target.endsWith('/conversation')) return new Response('', { status: 404 });
      sandbox.expire();
      options.signal.throwIfAborted();
    },
  });
  vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/conversationReconciliation.js', 'utf8'), sandbox);
  const result = await sandbox.ChatGptConversationReconciliation.readHistory('conversation', { url });
  assert.equal(result.reason, 'timeout');
  assert.equal(result.initialStatus, 404);
  assert.equal(result.stage, 'auth_session');
  assert.equal(typeof result.elapsedMs, 'number');
});

test('canonical history excludes intermediate non-final assistant messages', async () => {
  const data = record();
  data.mapping['user-node'].message.content = { content_type: 'text', parts: ['Question'] };
  data.mapping['assistant-node'].message.end_turn = false;
  const { projectHistory } = globalThis.ChatGptConversationReconciliation;
  const user = { id: 'user', role: 'user', text: 'Question' };
  assert.deepEqual(await projectHistory(data, 'conversation'), [user]);

  data.mapping['final-node'] = { parent: 'assistant-node', message: {
    ...data.mapping['assistant-node'].message, id: 'final-answer', end_turn: true,
    content: { content_type: 'text', parts: ['Final answer'] },
  } };
  data.current_node = 'final-node';
  assert.deepEqual(await projectHistory(data, 'conversation'), [
    user, { id: 'final-answer', role: 'assistant', text: 'Final answer' },
  ]);
});

test('only a verified generated file missing at the message download endpoint reports a missing reference', async () => {
  const chat = record();
  const reference = 'sandbox:/mnt/data/repeated.tar.zst';
  chat.mapping['assistant-node'].message.content.parts = [`[Archive](${reference})`];
  let missingRecord = false;
  let missingBytes = false;
  const sandbox = vm.createContext({ location: new URL(url), URL, AbortController, setTimeout, clearTimeout,
    fetch: async target => {
      if (target.endsWith('/api/auth/session')) return Response.json({ accessToken: 'test' });
      if (missingBytes && target.includes('/interpreter/download')) {
        return Response.json({ download_url: '/backend-api/estuary/content?fn=repeated.tar.zst' });
      }
      if (missingRecord || target.includes('/interpreter/download') || target.includes('/estuary/content')) {
        return new Response('', { status: 404 });
      }
      return Response.json(chat);
    },
  });
  for (const file of ['shared/transferIntegrity', 'shared/artifactImage', 'content/conversationReconciliation', 'content/artifactTransfer']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/${file}.js`, 'utf8'), sandbox);
  }
  const sent = [];
  const transfer = sandbox.ChatGptArtifactTransfer.createArtifactTransfer({
    CONFIG: {}, isBrowserOnlyArtifactUrl: () => false, isCurrentPageNavigationUrl: () => false,
    diagnostic() {}, send: body => sent.push(body),
  });
  const command = { commandId: 'read', type: 'artifact.history.read',
    artifact: { id: 'archive', kind: 'file', name: 'repeated.tar.zst', url: reference,
      historySource: { sessionId: 'conversation', messageId: 'assistant' } } };
  await transfer.handleArtifactFetch(command);
  const missing = sent.pop();
  assert.equal(missing.code, 'HISTORY_FILE_NOT_FOUND', missing.message);
  missingBytes = true;
  await transfer.handleArtifactFetch(command);
  assert.equal(sent.pop().code, 'HISTORY_FILE_NOT_FOUND');
  missingRecord = true;
  await transfer.handleArtifactFetch(command);
  assert.equal(sent.pop().code, 'ARTIFACT_MATERIALIZATION_FAILED');
});

test('cancellation stops a pending file retry and other command failures are never retried', async () => {
  const artifact = { id: 'archive', kind: 'file', name: 'latest.zip', url: 'sandbox:/mnt/data/latest.zip',
    historySource: { sessionId: 'conversation', messageId: 'assistant' } };
  const controller = new AbortController();
  const calls = [];
  let code = 'HISTORY_FILE_NOT_FOUND';
  const operations = new BridgeOperations({ artifacts: new Map([[artifact.id, artifact]]),
    historyArtifactClient: () => 'tab',
    sendCommand: async method => {
      calls.push(method);
      throw Object.assign(new Error('Unavailable'), { code });
    },
  });
  const read = operations.fetchArtifact(artifact.id, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(read, { name: 'AbortError' });
  assert.deepEqual(calls, ['artifact.history.read']);
  code = 'CHATGPT_RATE_LIMIT';
  await assert.rejects(operations.fetchArtifact(artifact.id), { code });
  code = 'HISTORY_FILE_NOT_FOUND';
  artifact.historySource.attachmentIndex = 0;
  await assert.rejects(operations.fetchArtifact(artifact.id), { code });
  delete artifact.historySource;
  artifact.kind = 'action';
  await assert.rejects(operations.fetchArtifact(artifact.id), { code });
  assert.deepEqual(calls, ['artifact.history.read', 'artifact.history.read', 'artifact.history.read', 'artifact.fetch']);
});

test('empty stopped Loop snapshots recover only the exact completed branch tip and recheck generation', async () => {
  const sent = [];
  let data = record();
  let generating = false;
  let resume = false;
  let fetches = 0;
  const empty = { turnKey: 'user::assistant', answer: '', artifacts: [] };
  let observed = empty;
  let afterRead;
  const sandbox = vm.createContext({ location: new URL(url), document: { title: 'Chat' }, URL, AbortController,
    setTimeout, clearTimeout, fetch: async () => {
      fetches++;
      if (resume) generating = true;
      if (afterRead) observed = afterRead;
      return Response.json(data);
    } });
  for (const file of ['requestSnapshotPolicy', 'conversationReconciliation', 'responseRecovery']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/content/${file}.js`, 'utf8'), sandbox);
  }
  const request = { requestId: 'loop', submittedUserTurnKey: 'user', responseEpoch: 0, phase: 'waiting_for_assistant_turn' };
  const api = sandbox.ChatGptResponseRecovery.createResponseRecovery({
    getActiveRequest: () => request, publicRequestStatus: value => ({ ...value }), refreshRequestTurnAnchors() {},
    readAssistantSnapshot: () => observed,
    readRecentAssistantSnapshots: () => [], isGenerating: () => generating, getCurrentSession: () => ({ id: 'conversation' }),
    REQUEST_SNAPSHOT_POLICY: sandbox.ChatGptRequestSnapshotPolicy,
    diagnostic() {}, send: payload => sent.push(payload),
  });
  async function snapshot(patch = {}) {
    await api.handleResponseSnapshotRequest({ requestId: 'loop', commandId: 'watchdog', submittedUserTurnKey: 'user',
      recoverLoopReply: 'conversation', ...patch });
    assert.equal(sent.at(-1).type, 'request.snapshot', sent.at(-1).message);
    return sent.at(-1).loopReply;
  }
  await snapshot({ recoverLoopReply: undefined });
  await snapshot({ submittedUserTurnKey: 'different' });
  generating = true;
  await snapshot();
  assert.equal(fetches, 0);
  generating = false;
  const reply = await snapshot();
  assert.equal(reply.status, 'matched_complete');
  assert.equal(reply.message.text, 'Answer');
  assert.equal(reply.userMessageId, 'user');
  assert.equal(reply.assistantMessageId, 'assistant');
  const body = { ...empty, hasFinalMessage: true, messageId: 'assistant' };
  observed = { ...body, messageId: '' };
  assert.equal(await snapshot(), undefined);
  assert.equal(fetches, 1);
  observed = { ...body, messageId: 'different' };
  assert.equal(await snapshot(), undefined);
  for (const change of [{ messageId: '' }, { messageId: 'different' }, { answer: 'Now visible' }]) {
    observed = body;
    afterRead = { ...body, ...change };
    assert.equal(await snapshot(), undefined);
  }
  observed = empty;
  afterRead = undefined;
  for (const next of [
    { author: { role: 'user' }, id: 'other' },
    { author: { role: 'assistant' }, id: 'next', status: 'in_progress' },
    { author: { role: 'assistant' }, id: 'hidden', metadata: { is_visually_hidden_from_conversation: true },
      end_turn: true, status: 'finished_successfully' },
  ]) {
    data = record();
    data.mapping.next = { parent: data.current_node, message: next };
    data.current_node = 'next';
    assert.equal((await snapshot())?.message, undefined);
  }
  data = record();
  resume = true;
  assert.equal((await snapshot())?.message, undefined);
});
