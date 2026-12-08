import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeLoopEvidence } from '../scripts/e2e/diagnostics.js';
import { resolveBridgeRuntime } from '../scripts/e2e/runtime.js';

test('mock E2E auto-start uses fresh isolated API and extension tokens', async () => {
  const inheritedApiToken = 'inherited-api-token';
  const inheritedBridgeToken = 'inherited-bridge-token';
  const first = await resolveBridgeRuntime({
    baseUrl: '',
    port: 0,
    autoStartServer: true,
    mockChatGpt: true,
    apiToken: inheritedApiToken,
    bridgeToken: inheritedBridgeToken,
  }, 'isolation-a', { publicBaseUrl: 'http://127.0.0.1:8080', dataDir: os.tmpdir() });
  const second = await resolveBridgeRuntime({
    baseUrl: '',
    port: 0,
    autoStartServer: true,
    mockChatGpt: true,
    apiToken: inheritedApiToken,
    bridgeToken: inheritedBridgeToken,
  }, 'isolation-b', { publicBaseUrl: 'http://127.0.0.1:8080', dataDir: os.tmpdir() });

  assert.notEqual(first.apiToken, inheritedApiToken);
  assert.notEqual(first.bridgeToken, inheritedBridgeToken);
  assert.notEqual(first.apiToken, second.apiToken);
  assert.notEqual(first.bridgeToken, second.bridgeToken);
  assert.match(first.apiToken, /^[A-Za-z0-9_-]{64}$/);
  assert.match(first.bridgeToken, /^[A-Za-z0-9_-]{64}$/);
  assert.equal(first.serverDataDir, path.join(os.tmpdir(), 'e2e', 'runtime', 'isolation-a'));
});

test('live or externally managed E2E keeps explicitly supplied credentials', async () => {
  const options = await resolveBridgeRuntime({
    baseUrl: 'http://127.0.0.1:9123',
    port: 9123,
    autoStartServer: false,
    mockChatGpt: false,
    apiToken: 'live-api',
    bridgeToken: 'live-bridge',
  }, 'live', { publicBaseUrl: 'http://127.0.0.1:9123', dataDir: os.tmpdir() });

  assert.equal(options.apiToken, 'live-api');
  assert.equal(options.bridgeToken, 'live-bridge');
});

test('Loop evidence excludes raw diagnostic and conversation data', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-loop-evidence-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const privateText = 'private-test-field';
  const report = {
    runId: '012345abcdef', status: 'failed', mockChatGpt: false,
    bootstrap: { sessionId: privateText }, error: { message: privateText },
    bridgeEvents: [{ data: privateText }], cleanup: { failed: true, clientId: privateText },
    scenarios: [{ id: 'loop-rollover', status: 'failed', data: {
      marker: { completion: true, iterations: 2, checkpointSize: privateText, attachmentId: privateText },
    } }],
  };
  const file = await writeLoopEvidence(directory, report);
  assert.deepEqual(await fs.readdir(directory), ['loop-evidence.json']);
  const saved = await fs.readFile(file, 'utf8');
  assert.ok(!saved.includes(privateText));
  const evidence = JSON.parse(saved);
  assert.equal(evidence.transport, 'chrome');
  assert.equal(evidence.bootstrapCompleted, true);
  assert.equal(evidence.markerRollover.iterations, 2);
  assert.equal(evidence.markerRollover.checkpointSize, null);
  assert.equal(evidence.cleanup.failed, true);
});
