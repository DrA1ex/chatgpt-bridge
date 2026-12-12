import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';
import { replayRequestTrace } from '../src/bridge/replay/requestTrace.js';
import { renderMarkdown } from '../tools/codex-chat-ui/markdown.js';

const ROOT = path.resolve('test/fixtures/chat-dom/captured');

async function walk(directory, suffix) {
  const output = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) output.push(...await walk(absolute, suffix));
    else if (entry.isFile() && entry.name.endsWith(suffix)) output.push(absolute);
  }
  return output.sort();
}

function responseBlockProjection(block = {}) {
  return {
    type: String(block.type || ''),
    markdown: String(block.markdown || block.text || ''),
    ...(block.language ? { language: String(block.language) } : {}),
    ...(block.code !== undefined ? { code: String(block.code || '') } : {}),
  };
}

function codeBlockProjection(block = {}) {
  return { language: String(block.language || ''), code: String(block.code || '') };
}

test('native layout keeps full and fractional bars from assistant DOM through WebUI rendering', async () => {
  const html = await fs.readFile(path.join(ROOT, 'progress-bar-layout/01-final.html'), 'utf8');
  const parser = await createAssistantFixtureParser();
  const parsed = parser.parse(html, { captureSourceHtml: true });
  assert.deepEqual(Array.from(parsed.responseBlocks, block => block.type), ['paragraph', 'rich_widget', 'paragraph']);
  assert.deepEqual(Array.from(parsed.parserAudit.warnings), []);
  const rendered = renderMarkdown(parsed.answer);
  assert.match(rendered, /^<p>Comparison before the next batch\.<\/p>\n/);
  assert.match(rendered, /class="card-text card-text-medium">Sample build times</);
  assert.match(rendered, /Baseline &lt; 2 &amp; control<.*card-tabular">90\+<\/strong>/);
  assert.match(rendered, /height:16px;width:100%;background:#ce9651/);
  assert.match(rendered, /height:16px;width:24\.4444%;background:#41966c/);
  assert.equal((rendered.match(/background:var\(--border\)/g) || []).length, 2);
  assert.match(rendered, /card-caption">Seconds per build\./);
  assert.match(rendered, /<p>End of comparison\.<\/p>$/);
  assert.equal(parser.parse(parsed.parserAudit.sourceHtml).answer, parsed.answer);
});

test('unsupported chart dimensions fall back to visible text', async () => {
  const html = await fs.readFile(path.join(ROOT, 'progress-bar-layout/01-final.html'), 'utf8');
  const parser = await createAssistantFixtureParser();
  const parsed = parser.parse(html.replace('width: 24.4444%', 'width: 150%'));
  assert.ok(parsed.responseBlocks.every(block => block.type !== 'rich_widget'));
  for (const text of ['Sample build times', 'Cached', '90+', '22', 'Seconds per build.']) {
    assert.ok(parsed.answer.includes(text), `Missing visible text: ${text}`);
  }
});

test('a native layout download requests exact record references without inferring a filename from its caption', async () => {
  const html = await fs.readFile(path.join(ROOT, 'layout-download/01-final.html'), 'utf8');
  const parser = await createAssistantFixtureParser();
  const parsed = parser.parse(html);
  assert.equal(parsed.parserAudit.hasLayoutDownloadControls, true);
  assert.match(parsed.answer, /Скачать архив результатов/);
  assert.match(parsed.answer, /контрольные суммы проверены/);
  assert.equal(parsed.artifacts.length, 0);
  assert.equal(parser.parse(html.replace('Open Скачать архив результатов', 'Open results documentation'))
    .parserAudit.hasLayoutDownloadControls, undefined);
});

test('captured ChatGPT DOM fixtures reproduce parser semantics without a live browser', async (t) => {
  const fixtureFiles = await walk(ROOT, '.fixture.json');
  assert.ok(fixtureFiles.length > 0, 'At least one captured DOM fixture is required');
  for (const fixturePath of fixtureFiles) {
    await t.test(path.relative(ROOT, fixturePath), async (fixtureTest) => {
      const fixture = JSON.parse(await fs.readFile(fixturePath, 'utf8'));
      assert.equal(fixture.schemaVersion, 1);
      if (fixture.source?.eventId === 'sync-response') {
        fixtureTest.skip('Legacy aggregate sync-response fixtures are not replayable from DOM alone; recapture them with npm run test:e2e -- --capture-dom-fixtures');
        return;
      }
      const htmlPath = path.resolve(path.dirname(fixturePath), fixture.source?.html || '');
      const html = await fs.readFile(htmlPath, 'utf8');
      const parser = await createAssistantFixtureParser();
      const actual = parser.parse(html);
      const expected = fixture.expected || {};
      if (Object.prototype.hasOwnProperty.call(expected, 'answer')) assert.equal(actual.answer, expected.answer);
      if (expected.format) assert.equal(actual.format, expected.format);
      if (Array.isArray(expected.responseBlocks)) {
        assert.deepEqual(Array.from(actual.responseBlocks, responseBlockProjection), expected.responseBlocks.map(responseBlockProjection));
      }
      if (Array.isArray(expected.codeBlocks)) {
        assert.deepEqual(Array.from(actual.codeBlocks, codeBlockProjection), expected.codeBlocks.map(codeBlockProjection));
      }
      if (Array.isArray(expected.artifacts)) {
        const actualArtifacts = Array.from(actual.artifacts, (item) => ({ kind: item.kind || '', name: item.name || '', phase: item.phase || '', downloadable: Boolean(item.downloadable) }));
        const expectedArtifacts = expected.artifacts.map((item) => ({ kind: item.kind || '', name: item.name || '', phase: item.phase || '', downloadable: Boolean(item.downloadable) }));
        assert.deepEqual(actualArtifacts, expectedArtifacts);
      }
      if (Array.isArray(expected.progressItems)) {
        const projection = (item) => ({
          kind: String(item.kind || ''),
          text: String(item.text || ''),
          state: String(item.state || ''),
          active: Boolean(item.active),
          visible: Boolean(item.visible),
        });
        const visibleActual = Array.from(actual.progressItems || []).filter((item) => item?.visible).map(projection);
        const visibleExpected = expected.progressItems.filter((item) => item?.visible).map(projection);
        assert.deepEqual(visibleActual, visibleExpected);
      }
      const expectedCoverage = expected.parserAudit?.coverage || null;
      if (expected.parserAudit?.hasCitationControls !== undefined) {
        assert.equal(Boolean(actual.parserAudit?.hasCitationControls), expected.parserAudit.hasCitationControls);
      }
      if (expectedCoverage) {
        for (const key of ['unknownLeaves', 'unknownVisualElements', 'duplicateLeaves', 'coveragePercent']) {
          if (Object.prototype.hasOwnProperty.call(expectedCoverage, key)) assert.equal(actual.parserAudit?.coverage?.[key], expectedCoverage[key], `coverage.${key}`);
        }
      }
    });
  }
});

test('captured request traces replay through the canonical reducer', async (t) => {
  const traceFiles = await walk(ROOT, 'request-trace.json');
  assert.ok(traceFiles.length > 0, 'At least one self-contained canonical reducer trace is required');
  for (const tracePath of traceFiles) {
    await t.test(path.relative(ROOT, tracePath), async () => {
      const trace = JSON.parse(await fs.readFile(tracePath, 'utf8'));
      const replay = replayRequestTrace(trace);
      assert.equal(replay.requestId, trace.requestId);
    });
  }
});

test('offline corpus includes a ZIP-artifact parser fixture paired with a reducer trace', async () => {
  const fixtureFiles = await walk(ROOT, '.fixture.json');
  const zipFixtures = [];
  for (const fixturePath of fixtureFiles) {
    const fixture = JSON.parse(await fs.readFile(fixturePath, 'utf8'));
    if (Array.isArray(fixture.expected?.artifacts)
      && fixture.expected.artifacts.some((artifact) => /zip/i.test(String(artifact.name || artifact.kind || '')))) {
      zipFixtures.push(fixturePath);
    }
  }
  assert.ok(zipFixtures.length > 0, 'At least one captured ZIP-artifact fixture is required');
  const pairedTrace = zipFixtures.some((fixturePath) => path.basename(fixturePath)
    && requireTraceSibling(fixturePath));
  assert.equal(pairedTrace, true, 'A ZIP-artifact fixture must be paired with request-trace.json in the same captured scenario');
});

function requireTraceSibling(fixturePath) {
  try {
    return existsSync(path.join(path.dirname(fixturePath), 'request-trace.json'));
  } catch {
    return false;
  }
}
