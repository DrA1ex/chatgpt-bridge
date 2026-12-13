import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { TransferAccumulator, describeTransfer, receiveInlineTransfer } from '../src/bridge/transferIntegrity.js';
import { withAttachmentIntegrity } from '../src/bridge/attachmentTransport.js';
import { BridgeCommandRegistry } from '../src/bridge/coordinator/bridgeCommandRegistry.js';

function fixture() {
  const bytes = Buffer.from('A binary payload\0\xff💡');
  const content = bytes.toString('base64');
  const meta = describeTransfer(bytes, content.length, 2);
  const parts = [content.slice(0, 8), content.slice(8)];
  const chunks = parts.map((part, index) => ({ ...meta, index, offset: index ? 8 : 0, contentBase64: part }));
  return { bytes, content, meta, chunks };
}

test('binary and Unicode layout payloads validate bytes independently of encoded length', () => {
  const { bytes, content, meta, chunks } = fixture();
  const accumulator = new TransferAccumulator(meta, 'base64');
  for (const chunk of chunks) accumulator.append(chunk, chunk.contentBase64);
  assert.deepEqual(accumulator.finish(meta), bytes);
  assert.deepEqual(receiveInlineTransfer(describeTransfer(bytes), content, 'base64'), bytes);
  const html = '<html>💡Привет</html>';
  assert.equal(receiveInlineTransfer(describeTransfer(Buffer.from(html), html.length, 1, 'utf8'), html, 'utf8'), html);
});

test('artifact bytes survive legacy chunk boundaries inside base64 quartets', () => {
  const bytes = Buffer.from('archive');
  const encoded = bytes.toString('base64');
  const metadata = describeTransfer(bytes, encoded.length, 3);
  const transfer = new TransferAccumulator(metadata, 'base64');
  transfer.append({ ...metadata, index: 0, offset: 0 }, encoded.slice(0, 3));
  transfer.append({ ...metadata, index: 1, offset: 3 }, encoded.slice(3, -1));
  transfer.append({ ...metadata, index: 2, offset: encoded.length - 1 }, encoded.slice(-1));
  assert.deepEqual(transfer.finish(metadata), bytes);
});

for (const [name, mutate] of [
  ['missing chunk', (f) => f.chunks.pop()],
  ['duplicate chunk', (f) => f.chunks.splice(1, 0, f.chunks[0])],
  ['reordered chunks', (f) => f.chunks.reverse()],
  ['negative index', (f) => { f.chunks[0].index = -1; }],
  ['fractional index', (f) => { f.chunks[0].index = 0.5; }],
  ['string index', (f) => { f.chunks[0].index = '0'; }],
  ['wrong offset', (f) => { f.chunks[1].offset = 9; }],
  ['truncated chunk', (f) => { f.chunks[1].contentBase64 = f.chunks[1].contentBase64.slice(0, -1); }],
  ['oversized chunk', (f) => { f.chunks[1].contentBase64 += 'AAAA'; }],
  ['corrupted chunk', (f) => { f.chunks[0].contentBase64 = 'AAAA' + f.chunks[0].contentBase64.slice(4); }],
  ['mixed transfer', (f) => { f.chunks[1].transferId = 'another'; }],
  ['changed chunk count', (f) => { f.chunks[1].totalChunks += 1; }],
  ['changed terminal hash', (f) => { f.meta.sha256 = '0'.repeat(64); }],
  ['changed terminal size', (f) => { f.meta.size += 1; }],
]) {
  test(`transfer rejects ${name}`, () => {
    const f = fixture();
    const accumulator = new TransferAccumulator(f.meta, 'base64');
    mutate(f);
    assert.throws(() => {
      for (const chunk of f.chunks) accumulator.append(chunk, chunk.contentBase64);
      accumulator.finish(f.meta);
    }, { code: 'TRANSFER_INTEGRITY_INVALID' });
  });
}

test('metadata bounds, decoded size and canonical base64 are checked before success', () => {
  for (const bad of [{ totalChunks: 1e9 }, { size: 2 ** 40 }, { encodedSize: -1 }, { sha256: '' }, { transferId: '' }]) {
    assert.throws(() => new TransferAccumulator({ ...fixture().meta, ...bad }, 'base64'), { code: 'TRANSFER_INTEGRITY_INVALID' });
  }
  const bytes = Buffer.from('hello');
  assert.throws(() => receiveInlineTransfer({ ...describeTransfer(bytes), size: 4 }, bytes.toString('base64'), 'base64'), /raw size mismatch/);
  assert.throws(() => receiveInlineTransfer(describeTransfer(bytes, 9), 'aGVsbG8=!', 'base64'), /invalid base64/);
});

for (const fault of ['duplicate-start', 'no-start', 'wrong-artifact', 'missing-chunk', 'wrong-terminal', 'inline-corruption', 'mode-change', 'untyped-result']) {
  test(`command rejects ${fault} and releases its transfer memory`, async () => {
    const registry = new BridgeCommandRegistry({ hub: { sendToActive: () => ({ id: 'tab' }) } });
    const pending = registry.send('artifact.fetch', { artifact: { id: 'artifact' } }, { commandId: 'cmd' });
    const rejected = assert.rejects(pending, { code: 'TRANSFER_INTEGRITY_INVALID' });
    await new Promise((resolve) => setImmediate(resolve));
    const f = fixture();
    const send = (type, body) => registry.handleResponse('tab', { type, commandId: 'cmd', artifactId: 'artifact', ...body });
    const start = () => send('command.progress', { progressType: 'artifact.data.started', ...f.meta });
    const chunk = (body) => send('command.progress', { progressType: 'artifact.data.chunk', ...body });
    const finish = (body) => send('command.result', { resultType: 'artifact.data.done', ...f.meta, ...body });
    if (!['no-start', 'inline-corruption'].includes(fault)) start();
    if (fault === 'duplicate-start') start();
    if (fault === 'no-start') chunk(f.chunks[0]);
    if (fault === 'wrong-artifact') chunk({ ...f.chunks[0], artifactId: 'other' });
    if (fault === 'missing-chunk') { chunk(f.chunks[0]); finish(); }
    if (fault === 'wrong-terminal') { for (const c of f.chunks) chunk(c); finish({ transferId: 'other' }); }
    if (fault === 'inline-corruption') finish({ ...describeTransfer(f.bytes), contentBase64: 'AAAA' + f.content.slice(4) });
    if (fault === 'mode-change') finish({ filePath: '/tmp/should-not-import' });
    if (fault === 'untyped-result') send('command.result', { resultType: 'artifact.data', contentBase64: f.content });
    await rejected;
    assert.equal(registry.size, 0);
    assert.equal(finish(), false);
    registry.close();
  });
}

test('attachment corruption is rejected before any composer interaction', async () => {
  const sandbox = vm.createContext({ crypto: globalThis.crypto, Uint8Array, File, Blob, atob, btoa });
  for (const file of ['shared/transferIntegrity.js', 'content/attachmentCommands.js']) {
    vm.runInContext(await fs.readFile(`tools/chrome-bridge-extension/${file}`, 'utf8'), sandbox);
  }
  let interactions = 0;
  const api = sandbox.ChatGptAttachmentCommands.createAttachmentCommands({
    emitChatEvent() {}, diagnostic() {}, findComposerRoot() { interactions += 1; },
  });
  const attachment = withAttachmentIntegrity({ name: 'payload.txt', contentBase64: Buffer.from('correct').toString('base64') });
  attachment.contentBase64 = Buffer.from('corrupt').toString('base64');
  await assert.rejects(api.attachFiles([attachment], { requestId: 'request' }), /SHA-256 mismatch/);
  assert.equal(interactions, 0);
  const goodBytes = Buffer.from('correct');
  const urlAttachment = withAttachmentIntegrity({ name: 'payload.txt', url: 'https://example.test/file',
    size: goodBytes.length, sha256: describeTransfer(goodBytes).sha256 });
  sandbox.fetch = async () => new Response('corrupt');
  await assert.rejects(api.attachFiles([urlAttachment], { requestId: 'url-request' }), /SHA-256 mismatch/);
  assert.equal(interactions, 0);
});

for (const contentBase64 of ['cGF5bG9hZA==', '', null]) {
  test(`chunked artifact rejects an additional inline payload (${JSON.stringify(contentBase64)})`, async () => {
    const registry = new BridgeCommandRegistry({ hub: { sendToActive: () => ({ id: 'tab' }) } });
    const pending = registry.send('artifact.fetch', { artifact: { id: 'artifact' } }, { commandId: 'mixed' });
    const rejected = assert.rejects(pending, { code: 'TRANSFER_INTEGRITY_INVALID', message: 'Mixed artifact transfer modes' });
    await new Promise((resolve) => setImmediate(resolve));
    const { meta, chunks } = fixture();
    const send = (body) => registry.handleResponse('tab', { commandId: 'mixed', artifactId: 'artifact', ...meta, ...body });
    send({ type: 'command.progress', progressType: 'artifact.data.started' });
    for (const chunk of chunks) send({ type: 'command.progress', progressType: 'artifact.data.chunk', ...chunk });
    send({ type: 'command.result', resultType: 'artifact.data.done', contentBase64 });
    await rejected;
    assert.equal(registry.size, 0);
    registry.close();
  });
}

for (const scenario of [
  { name: 'missing size allows a nonempty file', attachment: {}, content: 'data', accepted: true },
  { name: 'zero size rejects a nonempty file', attachment: { size: 0 }, content: 'data', accepted: false },
  { name: 'zero size accepts an empty file', attachment: { size: 0 }, content: '', accepted: true },
]) {
  test(`URL attachment ${scenario.name}`, async () => {
    const inputEvents = [];
    const input = { getAttribute: () => null, hasAttribute: () => false, dispatchEvent(event) { inputEvents.push(event.type); } };
    const root = { getAttribute: () => null, querySelectorAll: selector => selector === 'input[type="file"]' ? [input] : [] };
    const sandbox = vm.createContext({ File, Blob, Event: class { constructor(type) { this.type = type; } },
      fetch: async () => new Response(scenario.content),
      document: { body: {} },
      setTimeout, clearTimeout,
      MutationObserver: class { observe() {} disconnect() {} },
      DataTransfer: class {
        constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; }
      },
    });
    vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/attachmentCommands.js', 'utf8'), sandbox);
    const api = sandbox.ChatGptAttachmentCommands.createAttachmentCommands({
      CONFIG: { attachmentUploadTimeoutMs: 50 }, emitChatEvent() {}, diagnostic() {},
      findComposerRoot: () => root, visibleText: () => 'payload',
    });
    const pending = api.attachFiles([{ name: 'payload', url: 'https://example.test/file', ...scenario.attachment }], { requestId: 'request' });
    if (scenario.accepted) {
      await pending;
      assert.deepEqual(inputEvents, ['input', 'change']);
      assert.equal(await input.files[0].text(), scenario.content);
    } else {
      await assert.rejects(pending, { code: 'ATTACHMENT_UPLOAD_FAILED', message: /Attachment size mismatch/ });
      assert.deepEqual(inputEvents, []);
    }
  });
}

const uploadFixture = JSON.parse(await fs.readFile(new URL('./fixtures/chat-dom/attachment-upload-observations.json', import.meta.url), 'utf8'));

test('ZIP attachments use the active composer file input alongside hidden camera and media inputs', async () => {
  const filenames = ['archive.zip', 'notes.zip'];
  const selected = [];
  let visibleNames = [];
  const surfaces = uploadFixture.composerInputs.map(surface => ({
    active: surface.active,
    inputs: surface.inputs.map(attributes => ({
      multiple: 'multiple' in attributes,
      getAttribute: name => attributes[name] ?? null,
      hasAttribute: name => name in attributes,
      dispatchEvent(event) {
        if (event.type !== 'change') return;
        selected.push([surface.active, attributes['aria-label']]);
        if (surface.active && !attributes.accept) visibleNames = this.files.map(file => file.name);
      },
    })),
  }));
  const root = {
    getAttribute: () => null,
    querySelectorAll: selector => selector === 'input[type="file"]' ? surfaces.find(surface => surface.active).inputs : [],
  };
  const sandbox = vm.createContext({
    File, Event: class { constructor(type) { this.type = type; } }, setTimeout, clearTimeout,
    document: { body: {}, querySelectorAll: () => surfaces.flatMap(surface => surface.inputs) },
    MutationObserver: class { observe() {} disconnect() {} },
    DataTransfer: class {
      constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; }
    },
  });
  vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/attachmentCommands.js', 'utf8'), sandbox);
  const { attachFiles } = sandbox.ChatGptAttachmentCommands.createAttachmentCommands({
    CONFIG: { attachmentUploadTimeoutMs: 30 }, emitChatEvent() {}, diagnostic() {},
    findComposerRoot: () => root, visibleText: () => visibleNames.join('\n'),
  });
  await attachFiles(filenames.map(name => ({ name, content: 'fixture' })), { requestId: 'upload' });
  assert.deepEqual(selected, [[true, 'Прикрепить файлы']]);
  assert.deepEqual(visibleNames, filenames);
});

for (const outcome of ['ready', 'progress', 'late receipt', 'at deadline', 'early timer', 'optimistic receipt', 'progress remount', 'timeout', 'error']) {
  test(`composer attachment observer settles with ${outcome} before allowing the prompt`, async () => {
    const optimistic = outcome === 'optimistic receipt';
    let state = optimistic ? uploadFixture.optimisticReceipt : uploadFixture.uploading;
    let notify;
    let expire;
    let confirmReady;
    let now = 0;
    let timerCount = 0;
    let uploadChanges = 0;
    let disconnected = false;
    const events = [];
    const input = { getAttribute: () => null, hasAttribute: () => false,
      dispatchEvent(event) { if (event.type === 'change') uploadChanges++; } };
    const root = {
      getAttribute: name => name === 'aria-busy' && state.busy ? 'true' : null,
      querySelectorAll(selector) {
        if (selector === 'input[type="file"]') return [input];
        if (state.percent != null && selector.includes('[role="progressbar"]')) {
          return [{ getAttribute: name => name === 'aria-valuenow' ? String(state.percent) : null }];
        }
        return [];
      },
    };
    const body = {};
    const sandbox = vm.createContext({ File, Blob, Event: class { constructor(type) { this.type = type; } },
      document: { body }, Date: { now: () => now },
      setTimeout(callback, timeout) {
        if (timeout === 1_500 || timeout === 400 || timeout === 1) {
          confirmReady = callback;
          return 'confirm-ready';
        }
        assert.ok(timeout === 520_000 || timeout === 2_000);
        expire = callback;
        return ++timerCount;
      },
      clearTimeout(id) {
        if (id === 'confirm-ready') confirmReady = null;
        else expire = null;
      },
      MutationObserver: class {
        constructor(callback) { notify = callback; }
        observe(node) { assert.equal(node, body); }
        disconnect() { disconnected = true; }
      },
      DataTransfer: class {
        constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; }
      },
    });
    vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/attachmentCommands.js', 'utf8'), sandbox);
    const api = sandbox.ChatGptAttachmentCommands.createAttachmentCommands({
      CONFIG: { attachmentUploadTimeoutMs: 90_000 },
      emitChatEvent(_request, name, data) { events.push([name, data]); }, diagnostic() {},
      findComposerRoot: () => root, isVisible: () => true,
      findSendButton: () => state.sendEnabled ? {} : null,
      visibleText: node => (node === body || state.visibleFiles ? uploadFixture.name : '') + (state.error || ''),
    });
    const pending = api.attachFiles([{ name: uploadFixture.name, content: 'fixture' }], { requestId: 'upload' }, { timeoutMs: 520_000 });
    await new Promise(resolve => setImmediate(resolve));
    if (optimistic) {
      assert.equal(typeof confirmReady, 'function');
      assert.equal(events.at(-1)[0], 'files.attach.changed', 'a filename alone cannot complete the upload immediately');
      state = { ...uploadFixture.uploading, percent: state.laterPercent };
      notify();
      assert.equal(confirmReady, null);
      assert.equal(events.at(-1)[1].percent, uploadFixture.optimisticReceipt.laterPercent);
      assert.equal(uploadChanges, 1);
    }
    assert.ok(events.some(([name, data]) => name === 'files.attach.progress' && data.visible === 1 && data.busy));
    assert.ok(!disconnected);

    if (outcome === 'progress') {
      const before = timerCount;
      state = { ...uploadFixture.uploading, percent: 40 };
      expire();
      assert.equal(timerCount, before + 1, 'forward progress at the old deadline renews the idle budget');
      assert.equal(events.at(-1)[1].percent, 40);
      state = { ...state, percent: 30 };
      notify();
      assert.equal(timerCount, before + 1, 'a percentage regression cannot renew the idle budget');
    }
    if (['late receipt', 'at deadline', 'early timer'].includes(outcome)) {
      expire();
      assert.equal(disconnected, false);
      assert.equal(uploadChanges, 1);
    }
    if (outcome === 'progress remount') {
      state = uploadFixture.settled;
      notify();
      assert.equal(disconnected, false);
      now += uploadFixture.progressRemount.gapMs;
      state = uploadFixture.progressRemount.resumed;
      notify();
      assert.equal(confirmReady, null);
      assert.equal(events.at(-1)[1].percent, state.percent);
    }
    if (['ready', 'progress', 'late receipt', 'at deadline', 'early timer', 'optimistic receipt', 'progress remount'].includes(outcome)) {
      state = uploadFixture.settled;
      if (outcome === 'at deadline' || outcome === 'early timer') {
        const finalRead = expire;
        expire = null;
        finalRead();
      } else notify();
      assert.equal(disconnected, false);
      if (outcome === 'early timer') {
        now += 399;
        const early = confirmReady;
        confirmReady = null;
        early();
        assert.equal(disconnected, false, 'early timer must wait for the remaining millisecond');
        assert.equal(typeof confirmReady, 'function');
        now += 1;
      } else now += 400;
      confirmReady();
      await pending;
      assert.equal(events.at(-1)[0], 'files.attach.done');
    } else {
      const code = outcome === 'timeout' ? 'ATTACHMENT_UPLOAD_UNCONFIRMED' : 'ATTACHMENT_UPLOAD_FAILED';
      const rejected = assert.rejects(pending, { code });
      if (outcome === 'timeout') {
        state = { visibleFiles: 0, busy: false, sendEnabled: true };
        expire();
        assert.equal(disconnected, false);
        expire();
      } else {
        state = { ...uploadFixture.settled, error: ' Upload failed' };
        notify();
      }
      await rejected;
      assert.ok(!events.some(([name]) => name === 'files.attach.done'));
    }
    assert.equal(disconnected, true);
    assert.equal(expire, null);
    assert.equal(uploadChanges, 1);
  });
}

test('named ChatGPT upload indicators reveal partial file completion while the submit guard stays closed', async () => {
  const sandbox = vm.createContext({ document: { body: {} } });
  vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/attachmentCommands.js', 'utf8'), sandbox);
  const indicator = label => ({ getAttribute: name => name === 'aria-label' ? label : null });
  const names = ['first.zip', 'second.zip', 'large.zip'];
  let visible = names.map(name => indicator(`Загрузка ${name}`));
  const root = { getAttribute: () => null, querySelectorAll: selector => selector.includes('aria-busy') ? visible : [] };
  const { readAttachmentUploadState } = sandbox.ChatGptAttachmentCommands.createAttachmentCommands({
    findComposerRoot: () => root, isVisible: () => true, visibleText: () => names.join('\n'),
  });
  assert.equal(readAttachmentUploadState(names).readyCount, 0);
  visible = visible.slice(2);
  const partial = readAttachmentUploadState(names);
  assert.equal(partial.readyCount, 2);
  assert.equal(partial.ready, false);
  visible = [];
  assert.equal(readAttachmentUploadState(names).readyCount, 3);
  assert.equal(readAttachmentUploadState(names).ready, true);
  assert.equal(readAttachmentUploadState(names).percent, 100);
  assert.equal(readAttachmentUploadState(['first.zip', 'first.zip']).ready, false);
  assert.equal(readAttachmentUploadState(['first.zip', 'irst.zip']).ready, false);
});

test('upload progress extraction reads aria-valuenow, hover title percentages, and SVG rings', async () => {
  const sandbox = vm.createContext({ document: { body: {} } });
  vm.runInContext(await fs.readFile('tools/chrome-bridge-extension/content/attachmentCommands.js', 'utf8'), sandbox);
  let indicators = [];
  const root = {
    getAttribute: () => null,
    querySelectorAll: selector => selector.includes('aria-busy') ? indicators : [],
  };
  const { readAttachmentUploadState } = sandbox.ChatGptAttachmentCommands.createAttachmentCommands({
    findComposerRoot: () => root, isVisible: () => true, visibleText: () => 'bundle.zip\nnotes.md',
  });

  // 1. aria-valuenow / aria-valuemax on single file
  indicators = [{ getAttribute: name => ({ 'aria-label': 'bundle.zip', 'aria-valuenow': '42', 'aria-valuemax': '100' }[name] ?? null) }];
  assert.equal(readAttachmentUploadState(['bundle.zip']).percent, 42);

  // 2. Hover title percentage on parent chip + multi-file aggregation (1 ready + 1 at 50% => 75%)
  const parentChip = { getAttribute: name => (name === 'title' ? 'Uploading 50%' : null), parentElement: root };
  indicators = [{ getAttribute: name => (name === 'aria-label' ? 'bundle.zip' : null), parentElement: parentChip }];
  const multi = readAttachmentUploadState(['bundle.zip', 'notes.md']);
  assert.equal(multi.readyCount, 1);
  assert.equal(multi.percent, 75);

  // 3. SVG circle stroke-dasharray / stroke-dashoffset (60% done)
  const circle = {
    tagName: 'circle',
    style: { strokeDasharray: '100', strokeDashoffset: '40' },
    getAttribute: () => null,
  };
  indicators = [{ getAttribute: () => null, querySelectorAll: () => [circle] }];
  assert.equal(readAttachmentUploadState(['bundle.zip']).percent, 60);
});
