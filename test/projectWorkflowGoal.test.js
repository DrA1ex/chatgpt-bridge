import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeZip } from '../src/zipWriter.js';
import { MetadataStore } from '../src/metadataStore.js';
import { TurnManager } from '../src/turnManager.js';



async function waitForTurnStatus(manager, turnId, expectedStatus, { timeoutMs = 1500, intervalMs = 25 } = {}) {
  const startedAt = Date.now();
  let turn = null;
  while (Date.now() - startedAt <= timeoutMs) {
    turn = await manager.getTurn(turnId);
    if (turn?.status === expectedStatus) return turn;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`Timed out waiting for turn ${turnId} to become ${expectedStatus}; last status: ${turn?.status || 'unknown'}`);
}

async function waitForTurnEvent(manager, turnId, eventType, { timeoutMs = 1500, intervalMs = 25 } = {}) {
  const startedAt = Date.now();
  let events = [];
  while (Date.now() - startedAt <= timeoutMs) {
    events = await manager.getTurnEvents(turnId, { limit: 100 });
    if (events.some((event) => event.type === eventType)) return events;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  assert.fail(`Timed out waiting for turn event ${eventType}; seen: ${events.map((event) => event.type).join(', ') || 'none'}`);
}

test('project turn preserves final answer and completes without artifact when required ZIP is absent', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-goal-no-artifact-'));
  const metadataStore = new MetadataStore(dir);
  await metadataStore.ready;

  const bridge = {
    async sendRequest(request, callbacks = {}) {
      callbacks.onEvent?.({ type: 'request.done', requestId: request.requestId, data: { answerLength: 20, artifactCount: 1 } });
      return {
        requestId: request.requestId,
        answer: 'Final summary from ChatGPT',
        thinking: 'Reasoning summary',
        artifacts: [],
        turnKey: 'assistant-turn-current',
        session: { id: 'session-goal' },
      };
    },
    cancelActive() { return 1; },
  };
  const resultResolver = {
    async resolve() {
      const err = new Error('Expected a .zip artifact or fenced ```file:path``` blocks, but ChatGPT did not expose either.');
      err.code = 'EXPECTED_ZIP_ARTIFACT_NOT_FOUND';
      err.extra = { artifacts: [], answerPreview: 'Final summary from ChatGPT' };
      throw err;
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver });
  const thread = await manager.createThread({ title: 'Project', cwd: dir });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'change project', output: { expected: 'zip', required: true } });

  const completed = await waitForTurnStatus(manager, turn.id, 'completed_without_artifact');
  assert.equal(completed.status, 'completed_without_artifact');
  assert.equal(completed.output.type, 'text');
  assert.equal(completed.output.status, 'missing_required_artifact');
  assert.equal(completed.output.answer, 'Final summary from ChatGPT');

  const items = await manager.getItems({ turnId: turn.id });
  assert.ok(items.some((item) => item.type === 'agent_message' && item.content?.text === 'Final summary from ChatGPT'));

  let events = await manager.getTurnEvents(turn.id, { limit: 100 });
  for (let i = 0; i < 10 && !events.some((event) => event.type === 'turn/completed_without_artifact'); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    events = await manager.getTurnEvents(turn.id, { limit: 100 });
  }
  assert.ok(events.some((event) => event.type === 'turn/completed_without_artifact'));
  assert.ok(events.some((event) => event.type === 'result/missing_required_artifact'));
});

test('optional project ZIP output completes as normal text when no artifact is returned', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-goal-optional-artifact-'));
  const metadataStore = new MetadataStore(dir);
  await metadataStore.ready;
  const bridge = {
    async sendRequest(request) {
      return { requestId: request.requestId, answer: 'Explanation only', artifacts: [], session: { id: 'session-optional' } };
    },
    cancelActive() { return 1; },
  };
  const resultResolver = {
    async resolve() {
      const err = new Error('No ZIP exposed');
      err.code = 'EXPECTED_ZIP_ARTIFACT_NOT_FOUND';
      throw err;
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver });
  const thread = await manager.createThread({ title: 'Project', cwd: dir });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'explain', output: { expected: 'zip', required: false } });
  const completed = await waitForTurnStatus(manager, turn.id, 'completed');
  assert.equal(completed.output.type, 'text');
  assert.equal(completed.output.answer, 'Explanation only');
  assert.equal(completed.output.status, undefined);
  const events = await waitForTurnEvent(manager, turn.id, 'turn/completed');
  assert.ok(events.some((event) => event.type === 'result/optional_artifact_absent'));
});

test('project package and queued attachment are sent on the same optional project-chat request', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-goal-same-turn-package-'));
  const metadataStore = new MetadataStore(dir);
  await metadataStore.ready;
  let sentRequest = null;
  const bridge = {
    async sendRequest(request) {
      sentRequest = request;
      return { requestId: request.requestId, answer: 'Project inspected', artifacts: [], session: { id: 'session-same-turn' } };
    },
    cancelActive() { return 1; },
  };
  const resultResolver = {
    async resolve() {
      const err = new Error('No ZIP exposed');
      err.code = 'EXPECTED_ZIP_ARTIFACT_NOT_FOUND';
      throw err;
    },
  };
  const projectService = {
    async pack(_cwd, options) {
      assert.equal(options.snapshotPolicy, 'always');
      return {
        scan: { root: dir, files: [], ignored: [], totalBytes: 0 },
        project: { id: 'project-same-turn' },
        snapshotId: 'snapshot-same-turn',
        sha256: 'abc123',
        file: { id: 'file-project-zip', name: 'project.zip', size: 100 },
        shouldAttach: true,
        alreadyUploaded: false,
        attachmentIds: ['file-project-zip'],
      };
    },
    buildTaskMessage({ message, output }) {
      assert.deepEqual(output, { expected: 'zip', required: false });
      return `PROJECT_CONTEXT\n${message}`;
    },
    async markSnapshotUploaded() {},
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver, projectService });
  const thread = await manager.createThread({ title: 'Project', cwd: dir });
  const { turn } = await manager.startTurn({
    threadId: thread.id,
    cwd: dir,
    message: 'inspect project',
    attachments: ['file-extra'],
    project: { mode: 'package', snapshotPolicy: 'always' },
    output: { expected: 'zip', required: false },
  });
  await waitForTurnStatus(manager, turn.id, 'completed');
  assert.deepEqual(sentRequest.attachments, ['file-extra', 'file-project-zip']);
  assert.match(sentRequest.message, /^PROJECT_CONTEXT\ninspect project$/);
});

test('normal project request.done with answer and zip enters result resolver under the project turn id', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-goal-normal-pipeline-'));
  const metadataStore = new MetadataStore(dir);
  await metadataStore.ready;

  const bridge = {
    async sendRequest(request, callbacks = {}) {
      callbacks.onEvent?.({ type: 'request.done', requestId: request.requestId, data: { answerLength: 20, artifactCount: 1 } });
      return {
        id: request.requestId,
        requestId: request.requestId,
        answer: 'Final normal summary',
        thinking: 'Visible thinking',
        artifacts: [{ id: 'artifact-zip', name: 'result.zip', mime: 'application/zip', requestId: request.requestId, sourceClientId: 'client-a' }],
        sourceClientId: 'client-a',
        turnKey: 'assistant-turn-normal',
        session: { id: 'session-normal' },
      };
    },
    cancelActive() { return 1; },
  };
  const resolverCalls = [];
  const resultResolver = {
    async resolve(operation, response) {
      resolverCalls.push({ operation, response });
      return {
        type: 'zip',
        status: 'ready',
        answer: response.answer,
        text: response.answer,
        artifacts: response.artifacts,
        artifactId: 'artifact-zip',
        fileId: 'file-zip',
        name: 'result.zip',
        sourceClientId: response.sourceClientId,
        sourceRequestId: response.requestId,
        sourceTurnKey: response.turnKey,
      };
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver });
  const thread = await manager.createThread({ title: 'Project', cwd: dir });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'change project', output: { expected: 'zip', required: true } });

  const completed = await waitForTurnStatus(manager, turn.id, 'completed');
  assert.equal(completed.status, 'completed');
  assert.equal(resolverCalls.length, 1);
  assert.equal(resolverCalls[0].operation.id, turn.id);
  assert.equal(resolverCalls[0].response.requestId, turn.id);
  assert.equal(completed.output.type, 'zip');
  assert.equal(completed.output.fileId, 'file-zip');
  assert.equal(completed.output.sourceRequestId, turn.id);

  const events = await waitForTurnEvent(manager, turn.id, 'turn/completed');
  assert.ok(events.some((event) => event.type === 'request.done'));
  assert.ok(events.some((event) => event.type === 'normal.done.received'));
  assert.ok(events.some((event) => event.type === 'normal.pipeline.started'));
  assert.ok(events.some((event) => event.type === 'result/resolving'));
  assert.ok(events.some((event) => event.type === 'turn/completed'));
});

test('normal result pipeline records a recoverable failure and preserves the final answer when ZIP resolution fails', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-goal-pipeline-failed-'));
  const metadataStore = new MetadataStore(dir);
  await metadataStore.ready;

  const bridge = {
    async sendRequest(request, callbacks = {}) {
      callbacks.onEvent?.({ type: 'request.done', requestId: request.requestId, data: { answerLength: 28, artifactCount: 1 } });
      return {
        requestId: request.requestId,
        answer: 'Final answer before ZIP failure',
        thinking: '',
        artifacts: [{ id: 'artifact-bad-zip', name: 'result.zip', mime: 'application/zip', sourceClientId: 'client-a' }],
        sourceClientId: 'client-a',
        turnKey: 'assistant-turn-bad-zip',
        session: { id: 'session-failed' },
      };
    },
    cancelActive() { return 1; },
  };
  const resultResolver = {
    async resolve() {
      const err = new Error('ZIP validation failed after final response');
      err.code = 'ZIP_VALIDATION_FAILED';
      throw err;
    },
  };
  const manager = new TurnManager({ bridge, metadataStore, resultResolver });
  const thread = await manager.createThread({ title: 'Project', cwd: dir });
  const { turn } = await manager.startTurn({ threadId: thread.id, input: 'change project', output: { expected: 'zip', required: true } });

  const failed = await waitForTurnStatus(manager, turn.id, 'failed');
  assert.equal(failed.error.code, 'ZIP_VALIDATION_FAILED');
  assert.equal(failed.error.recoverable, true);

  const items = await manager.getItems({ turnId: turn.id });
  assert.ok(items.some((item) => item.type === 'agent_message' && item.content?.text === 'Final answer before ZIP failure'));

  const events = await waitForTurnEvent(manager, turn.id, 'turn/failed');
  assert.ok(events.some((event) => event.type === 'normal.done.received'));
  assert.ok(events.some((event) => event.type === 'normal.pipeline.started'));
  assert.ok(events.some((event) => event.type === 'normal.pipeline.failed'));
  assert.equal(events.some((event) => event.type === 'normal.pipeline.missing_after_done'), false);
});
