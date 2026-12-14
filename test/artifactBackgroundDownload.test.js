import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { parseCapturedHtml } from './helpers/offlineChatDom.js';

async function loadArtifactParserCore() {
  const source = await fs.readFile(path.resolve('tools/chrome-bridge-extension/artifactParserCore.js'), 'utf8');
  const context = { globalThis: null };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'artifactParserCore.js' });
  return context.ChatGptArtifactParserCore;
}

async function loadArtifactTransfer(overrides = {}) {
  const source = await fs.readFile(path.resolve('tools/chrome-bridge-extension/content/artifactTransfer.js'), 'utf8');
  const context = {
    URL,
    Blob,
    Response,
    Uint8Array,
    ArrayBuffer,
    TextDecoder,
    TextEncoder,
    location: new URL('https://chatgpt.com/c/session-test'),
    document: { body: {} },
    fetch: async () => { throw new Error('page fetch should not run'); },
    btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
    console,
    crypto: globalThis.crypto,
    globalThis: null,
    ...overrides,
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(await fs.readFile(path.resolve('tools/chrome-bridge-extension/shared/artifactImage.js'), 'utf8'), context);
  vm.runInContext(await fs.readFile(path.resolve('tools/chrome-bridge-extension/shared/transferIntegrity.js'), 'utf8'), context);
  for (const module of ['conversationReconciliation.js', 'turnDom.js', 'artifactDom.js']) {
    vm.runInContext(await fs.readFile(path.resolve('tools/chrome-bridge-extension/content', module), 'utf8'), context);
  }
  if (overrides.ChatGptConversationReconciliation) {
    context.ChatGptConversationReconciliation = {
      ...context.ChatGptConversationReconciliation, ...overrides.ChatGptConversationReconciliation,
    };
  }
  vm.runInContext(source, context, { filename: 'artifactTransfer.js' });
  return { ...context.ChatGptArtifactTransfer, ...context.ChatGptArtifactDom };
}

async function assertExactBrowserDownload({ roleLink = false, resourceRow = false, previewOnly = false, buttonOnly = false, generatedCard = false, namedGeneratedLink = false, openGeneratedLink = false, verifiedReference = true } = {}) {
  const generated = generatedCard || namedGeneratedLink;
  const parserCore = await loadArtifactParserCore();
  let fileName = 'workflow-fixed.zip';
  let root = {};
  const generatedName = namedGeneratedLink ? 'checkpoint.zip' : 'bridge-generic-card-qa.csv';
  const generatedUrl = `https://chatgpt.com/backend-api/estuary/content?fn=${generatedName}&sig=EXAMPLE`;
  const csv = 'name,value\nNorth,14\nSouth,27\n';
  const expectedBytes = namedGeneratedLink
    ? Buffer.from('UEsDBBQAAAAAAAAAIQAgMDo2BgAAAAYAAAAJAAAAaGVsbG8udHh0aGVsbG8KUEsBAhQDFAAAAAAAAAAhACAwOjYGAAAABgAAAAkAAAAAAAAAAAAAAIABAAAAAGhlbGxvLnR4dFBLBQYAAAAAAQABADcAAAAtAAAAAAA=', 'base64')
    : Buffer.from(csv);
  const fileLookups = [];
  const factory = await loadArtifactTransfer(generated ? {
    ChatGptConversationReconciliation: {
      async readGeneratedFile(messageId, name) {
        fileLookups.push({ messageId, name });
        return verifiedReference ? { status: 'available', fileReferenced: true, url: generatedUrl } : { status: 'not_referenced' };
      },
    },
    fetch: async url => {
      assert.equal(url, generatedUrl);
      return new Response(expectedBytes, { headers: { 'content-type': namedGeneratedLink ? 'application/zip' : 'text/csv' } });
    },
  } : {});
  if (resourceRow) {
    fileName = 'parity-layout.csv';
    const fixture = await fs.readFile('test/fixtures/chat-dom/captured/artifact-resource-row/01-final.html', 'utf8');
    root = parseCapturedHtml(previewOnly ? fixture.replace(/<p><span aria-label="Download [^\n]+<\/p>\n/, '') : fixture);
  }
  if (buttonOnly) {
    fileName = 'bridge-weather-proof.csv';
    root = parseCapturedHtml(`<section><p><strong>${fileName}</strong></p><span>CSV · 3 rows · Verified</span><button><span>Download</span></button></section>`);
  }
  if (namedGeneratedLink) {
    fileName = generatedName;
    const verb = openGeneratedLink ? 'Open' : 'Download';
    root = parseCapturedHtml(`<section><div data-response-body="message-test"><p><span role="link" aria-label="${verb} ${fileName}">${fileName}</span></p></div><span role="link" aria-label="Open unrelated.zip">unrelated.zip</span></section>`);
  }
  if (generatedCard) {
    fileName = generatedName;
    if (generatedCard === 'layout') {
      const fixture = await fs.readFile('test/fixtures/chat-dom/captured/layout-archive/01-final.html', 'utf8');
      root = parseCapturedHtml(fixture.replaceAll('fixture-archive-message', 'message-test')
        .replace(/<strong>.*<\/strong>/, `<strong>${fileName}</strong>`));
    } else {
      const fixture = await fs.readFile('test/fixtures/chat-dom/captured/artifact-generated-card/01-final.html', 'utf8');
      root = parseCapturedHtml(fixture);
    }
  }
  const finalResponse = {};
  const url = 'https://chatgpt.com/backend-api/estuary/content?id=file-test&fn=workflow-fixed.zip&cd=attachment';
  const actionSelector = 'button, [role="button"], a[href], [role="link"][aria-label]';
  const actionRole = roleLink ? 'link' : '';
  const actionLabel = previewOnly ? `Открыть предпросмотр файла ${fileName}` : buttonOnly || generatedCard ? 'Download' : `Download ${fileName}`;
  let locator = {
    blockStart: 0, blockEnd: 1, blockTestId: 'artifact-card', actionOrdinal: 0,
    actionTag: previewOnly ? 'button' : roleLink ? 'span' : 'a', actionRole, actionTestId: '', actionAriaLabel: actionLabel,
  };
  const requests = [];
  const sent = [];
  let resolveDownload;
  const download = new Promise((resolve) => { resolveDownload = resolve; });
  const completeDownload = () => resolveDownload({
    id: 41,
    filename: `/Downloads/${fileName}`,
    name: fileName,
    state: 'complete',
    fileSize: 512,
    expectedNames: [fileName],
  });
  let clicks = 0;
  const action = namedGeneratedLink ? root.querySelector('[role="link"]')
    : buttonOnly || generatedCard ? root.querySelector('button') : {
    tagName: roleLink ? 'SPAN' : 'A',
    href: roleLink ? '' : url,
    getAttribute(name) { return { href: this.href, role: actionRole, 'aria-label': actionLabel }[name] ?? null; },
    matches(selector) { return !roleLink && selector === 'a[href]'; },
    closest(selector) { return this.matches(selector) ? this : null; },
  };
  action.click = () => {
    assert.equal(generated, false, 'A verified generated file must be read without clicking its UI action');
    assert.ok(requests.some((entry) => entry.type === 'bridge.download.capture.activate'));
    assert.equal(resourceRow, false, 'The same-file native download button takes precedence');
    clicks += 1;
    completeDownload();
  };
  const preview = {
    getAttribute(name) { return name === 'role' ? 'button' : null; },
    click() { assert.fail('The companion preview must not be clicked'); },
  };
  let nativeDownload = null;
  let resourceFocused = false;
  if (resourceRow) {
    const row = root.querySelector('[class~="group/resource-row"]');
    const otherRow = parseCapturedHtml(row.outerHTML.replaceAll(fileName, 'parity-layout-copy.csv'));
    otherRow.querySelector('button[aria-label="Скачать файл"]').click = () => assert.fail('A different file must never be clicked');
    for (const button of root.querySelectorAll('button')) {
      if (button.getAttribute('aria-label') === 'Скачать файл') {
        nativeDownload = button;
        button.focus = () => { resourceFocused = true; };
      }
      button.click = () => {
        assert.ok(requests.some((entry) => entry.type === 'bridge.download.capture.activate'));
        assert.equal(button.getAttribute('aria-label'), 'Скачать файл');
        assert.ok(resourceFocused, 'The hidden download button must become visible on focus');
        clicks += 1;
        completeDownload();
      };
    }
    row.parentElement.appendChild(otherRow);
  }
  const isVisible = (element) => element !== nativeDownload || resourceFocused;
  const artifactDom = factory.createArtifactDom({
    DOM_PARSER: parserCore,
    actionSelectorHint: () => '',
    guessMime: () => 'application/zip',
    guessNameFromUrl: () => '',
    simpleHash: (value) => value,
    normalizeText: (value) => String(value).trim(),
    visibleText: (element) => element?.textContent || '',
    isUsableButton: isVisible,
    isVisible,
  });
  if (buttonOnly || generated) {
    assert.equal(artifactDom.artifactFileName(action, root), fileName);
    locator = artifactDom.artifactLocatorMeta(action, root);
  }
  if (openGeneratedLink) {
    const discovered = artifactDom.collectArtifactsFromNode(root, { turnKey: 'assistant-turn' });
    assert.deepEqual(Array.from(discovered, row => row.name), [fileName]);
    assert.equal(discovered[0].generatedFileOpen, true);
  }
  let turnRootReads = 0;
  const transfer = factory.createArtifactTransfer({
    CONFIG: { artifactDownloadTimeoutMs: 15_000, artifactChunkSize: 1024 },
    DOM_PARSER: {
      ...parserCore,
      selectArtifactActionCandidate(artifact, candidates) {
        if (!previewOnly) assert.equal(candidates.length, 1);
        return parserCore.selectArtifactActionCandidate(artifact, candidates);
      },
    },
    EXTENSION_API: {},
    artifactActionSelector: actionSelector,
    async armPageArtifactCapture() {
      return { captureId: 'page-capture', wait: new Promise(() => {}), cancel() {}, addExpectedNames() {} };
    },
    artifactFileName(element, scope) { return previewOnly || buttonOnly || generated ? artifactDom.artifactFileName(element, scope) : fileName; },
    artifactLocatorMeta(element) {
      return previewOnly ? { ...locator, actionAriaLabel: element.getAttribute('aria-label') } : locator;
    },
    async closeArtifactPreview() {},
    async closeVisibleArtifactPreviewsBeforeAction() {},
    collectArtifactsFromNode() { return []; },
    async delay() {},
    diagnostic() {},
    async enqueueArtifactAction(fn) { return await fn(); },
    async extensionRequest(type, payload) {
      requests.push({ type, payload });
      if (type === 'bridge.download.capture.begin') return { captureId: 'download-capture' };
      if (type === 'bridge.download.capture.wait') return await download;
      if (type === 'bridge.download.capture.activate') {
        return { captureId: 'download-capture', actionActivationId: 'activation-1', actionActivatedAt: Date.now() };
      }
      if (type === 'bridge.download.capture.start') {
        assert.equal(payload.url, url);
        completeDownload();
        return { captureId: 'download-capture', downloadId: 41, bound: true };
      }
      if (type === 'bridge.download.capture.release') return { captureId: 'download-capture', bound: false, cancelled: true };
      if (type === 'bridge.download.capture.cancel') return { captureId: 'download-capture', cancelled: true };
      throw new Error(`Unexpected extension request: ${type}`);
    },
    findTurnByKey() {
      if (generatedCard && turnRootReads++ === 0) return null;
      return root;
    },
    getFinalAssistantNode() {
      if (generated) return root.querySelector('[data-response-body]');
      return roleLink ? finalResponse : null;
    },
    getExtensionPort() { return {}; },
    guessMime() { return fileName.endsWith('.csv') ? 'text/csv' : 'application/zip'; },
    guessNameFromUrl() { return fileName; },
    isBrowserOnlyArtifactUrl() { return true; },
    isCurrentPageNavigationUrl(candidate) { return candidate === 'https://chatgpt.com/c/session-test'; },
    isExcludedArtifactAction(element) { return generated && artifactDom.isExcludedArtifactAction(element); },
    isUsableButton: isVisible,
    isVisible,
    materializeArtifactPreview() { return new Promise(() => {}); },
    normalizeComparable(value) { return String(value || '').trim().toLowerCase(); },
    queryAllWithSelf(node, selector) {
      assert.ok(node === root || (roleLink && node === finalResponse));
      if (selector !== actionSelector) return [];
      if (previewOnly) return root.querySelectorAll('button');
      if (!roleLink) return [action];
      return node === finalResponse ? [action] : (resourceRow ? root.querySelectorAll('button') : [preview]);
    },
    resourceRowDownloadName: artifactDom.resourceRowDownloadName,
    send(payload) { sent.push(payload); },
    visibleArtifactPreviewContainers() { return []; },
    async waitForLateArtifactPreview() { return null; },
  });

  await transfer.handleArtifactFetch({
    commandId: 'artifact-command',
    artifact: {
      id: 'artifact-direct-download',
      kind: 'action',
      name: fileName,
      sourceTurnKey: 'assistant-turn',
      ...locator,
      ...(openGeneratedLink ? { generatedFileOpen: true } : {}),
      actionLabel,
    },
  });

  if (generated) {
    assert.deepEqual(fileLookups, [{ messageId: 'message-test', name: fileName }]);
    assert.deepEqual(requests, []);
    assert.equal(clicks, 0);
    const error = sent.find(entry => entry.type === 'command.error');
    if (!verifiedReference) {
      assert.equal(error?.code, 'ARTIFACT_GENERATED_REFERENCE_UNVERIFIED');
      return;
    }
    assert.equal(error, undefined, error?.message);
    const done = sent.find(entry => entry.type === 'artifact.data.done');
    const encoded = sent.filter(entry => entry.type === 'artifact.data.chunk').map(entry => entry.contentBase64).join('');
    assert.equal(done?.captureSource, 'chatgpt-interpreter-file');
    assert.deepEqual(Buffer.from(encoded, 'base64'), expectedBytes);
    return;
  }

  const expectsClick = roleLink || previewOnly || buttonOnly;
  assert.equal(clicks, expectsClick ? 1 : 0,
    sent.find((entry) => entry.type === 'command.error')?.message);
  assert.equal(requests.some((entry) => entry.type === 'bridge.download.capture.start'), !expectsClick);
  const done = sent.find((entry) => entry.type === 'artifact.data.done');
  assert.equal(done?.filePath, `/Downloads/${fileName}`);
  assert.equal(done?.captureSource, 'chrome-downloads');
  assert.equal(sent.some((entry) => entry.type === 'command.error'), false);
}

test('artifact transfer starts an exact HTTPS download through the background without clicking the same-tab anchor',
  () => assertExactBrowserDownload());

test('artifact transfer clicks the exact turn-bound download link without an href',
  () => assertExactBrowserDownload({ roleLink: true }));

test('artifact transfer uses the exact native resource-row download when a link has a companion card',
  () => assertExactBrowserDownload({ roleLink: true, resourceRow: true }));

test('artifact transfer downloads the exact resource-row file when only a preview action is exposed',
  () => assertExactBrowserDownload({ previewOnly: true, resourceRow: true }));

test('artifact transfer clicks a scoped Download button and imports the exact CSV reported by Chrome',
  () => assertExactBrowserDownload({ buttonOnly: true }));

test('a late-mounted generated Download card retrieves CSV bytes using its final message identity',
  () => assertExactBrowserDownload({ generatedCard: true }));

test('a descriptive layout button reads the verified interpreter file without clicking',
  () => assertExactBrowserDownload({ generatedCard: 'layout' }));

test('an exact named ChatGPT Download link retrieves its file through the owned assistant message',
  () => assertExactBrowserDownload({ namedGeneratedLink: true }));

test('an Open filename link is scoped to the assistant message and verifies archive bytes before any click',
  () => assertExactBrowserDownload({ namedGeneratedLink: true, openGeneratedLink: true }));

test('an Open filename link is never clicked if the assistant record cannot verify its file',
  () => assertExactBrowserDownload({ namedGeneratedLink: true, openGeneratedLink: true, verifiedReference: false }));

test('artifact transfer resolves a generic ChatGPT ZIP action label without an exposed filename', async () => {
  const factory = await loadArtifactTransfer();
  const parserCore = await loadArtifactParserCore();
  const root = {};
  const label = 'Download the complete project ZIP';
  const url = 'https://chatgpt.com/backend-api/estuary/content?id=file-generic&fn=workflow-actual.zip&cd=attachment';
  let clicks = 0;
  const anchor = {
    href: url,
    textContent: label,
    innerText: label,
    getAttribute(name) {
      if (name === 'href') return url;
      if (name === 'aria-label' || name === 'title') return null;
      return null;
    },
    matches(selector) { return selector === 'a[href]'; },
    closest(selector) { return selector === 'a[href]' ? this : null; },
    click() { clicks += 1; },
  };
  const sent = [];
  let resolveDownload;
  const download = new Promise((resolve) => { resolveDownload = resolve; });
  const transfer = factory.createArtifactTransfer({
    CONFIG: { artifactDownloadTimeoutMs: 15_000, artifactChunkSize: 1024 },
    DOM_PARSER: parserCore,
    EXTENSION_API: {},
    async armPageArtifactCapture() {
      return { captureId: 'page-capture-generic', wait: new Promise(() => {}), cancel() {}, addExpectedNames() {} };
    },
    artifactFileName() { return ''; },
    artifactLocatorMeta() {
      return { blockStart: null, blockEnd: null, blockTestId: '', actionOrdinal: null, actionTag: 'a', actionRole: 'button', actionTestId: '', actionAriaLabel: '' };
    },
    async closeArtifactPreview() {},
    async closeVisibleArtifactPreviewsBeforeAction() {},
    collectArtifactsFromNode() { return []; },
    async delay() {},
    diagnostic() {},
    async enqueueArtifactAction(fn) { return await fn(); },
    async extensionRequest(type, payload) {
      if (type === 'bridge.download.capture.begin') return { captureId: 'download-capture-generic' };
      if (type === 'bridge.download.capture.wait') return await download;
      if (type === 'bridge.download.capture.activate') return { captureId: 'download-capture-generic', actionActivationId: 'activation-generic', actionActivatedAt: Date.now() };
      if (type === 'bridge.download.capture.start') {
        assert.equal(payload.url, url);
        resolveDownload({
          id: 52,
          filename: '/Downloads/workflow-actual.zip',
          name: 'workflow-actual.zip',
          state: 'complete',
          fileSize: 768,
          expectedNames: [label],
        });
        return { captureId: 'download-capture-generic', downloadId: 52, bound: true };
      }
      if (type === 'bridge.download.capture.release') return { captureId: 'download-capture-generic', bound: false, cancelled: true };
      if (type === 'bridge.download.capture.cancel') return { captureId: 'download-capture-generic', cancelled: true };
      throw new Error(`Unexpected extension request: ${type}`);
    },
    findTurnByKey() { return root; },
    getExtensionPort() { return {}; },
    guessMime() { return 'application/zip'; },
    guessNameFromUrl() { return 'workflow-actual.zip'; },
    isBrowserOnlyArtifactUrl() { return true; },
    isCurrentPageNavigationUrl(candidate) { return candidate === 'https://chatgpt.com/c/session-test'; },
    isExcludedArtifactAction() { return false; },
    isUsableButton() { return true; },
    isVisible() { return true; },
    materializeArtifactPreview() { return new Promise(() => {}); },
    normalizeComparable(value) { return String(value || '').trim().toLowerCase(); },
    queryAllWithSelf(_node, selector) { return selector === 'button, [role="button"], a[href]' ? [anchor] : []; },
    send(payload) { sent.push(payload); },
    visibleArtifactPreviewContainers() { return []; },
    async waitForLateArtifactPreview() { return null; },
  });

  await transfer.handleArtifactFetch({
    commandId: 'artifact-command-generic',
    artifact: {
      id: 'artifact-generic-download',
      kind: 'action',
      name: label,
      actionLabel: label,
      sourceTurnKey: 'assistant-turn-generic',
    },
  });

  assert.equal(clicks, 0);
  const done = sent.find((entry) => entry.type === 'artifact.data.done');
  assert.equal(done?.name, 'workflow-actual.zip');
  assert.equal(done?.filePath, '/Downloads/workflow-actual.zip');
  assert.equal(done?.captureSource, 'chrome-downloads');
  assert.equal(sent.some((entry) => entry.type === 'command.error'), false);
});
