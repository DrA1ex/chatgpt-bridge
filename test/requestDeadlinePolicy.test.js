import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ArtifactState,
  GenerationState,
  RequestDeadlineKind,
  RequestEventType,
  RequestLifecycle,
  SourceConnection,
  createRequestEvent,
} from '../src/bridge/state/requestEvents.js';
import { createInitialRequestState } from '../src/bridge/state/requestPolicy.js';
import { reduceRequestState } from '../src/bridge/state/requestMachine.js';
import { deadlineIntentsForRequest } from '../src/bridge/deadlines/requestDeadlinePolicy.js';
import { createPromptExecutionPlan } from '../src/bridge/requestExecutionPlan.js';

const options = {
  meaningfulProgressTimeoutMs: 1_000,
  postGenerationTimeoutMs: 200,
  hardLivenessTimeoutMs: 500,
  forcedSnapshotAfterMs: 300,
  forcedSnapshotCooldownMs: 150,
};

function state(overrides = {}) {
  const base = createInitialRequestState({ requestId: 'req-deadline', at: 100 });
  return {
    ...base,
    revision: 4,
    source: { ...base.source, clientId: 'client-1', connection: SourceConnection.CONNECTED },
    timestamps: { ...base.timestamps, meaningfulProgressAt: 200, heartbeatAt: 250 },
    ...overrides,
  };
}

test('deadline policy keeps weak heartbeats separate from meaningful progress', () => {
  const intents = deadlineIntentsForRequest(state(), options);
  const byKind = Object.fromEntries(intents.map((item) => [item.kind, item]));
  assert.equal(byKind[RequestDeadlineKind.PROGRESS_LIVENESS].dueAt, 1_200);
  assert.equal(byKind[RequestDeadlineKind.FORCED_SNAPSHOT].dueAt, 500);
  assert.equal(byKind[RequestDeadlineKind.HARD_LIVENESS].dueAt, 750);
});

test('one large upload can outlast the generic liveness budget without treating Library mentions as uploads', () => {
  const request = { requestId: 'req-deadline', leaseId: 'lease', ownerServerInstanceId: 'owner' };
  const uploads = [{ id: 'large-file', name: 'large.zip', size: 85_684_352 }];
  const references = ['reference-1', 'reference-2'].map(id => ({ id, name: id, libraryReference: 'native', size: 100_000_000 }));
  const plan = createPromptExecutionPlan({ request, attachments: [...references, ...uploads] });
  const upload = plan.steps.find(step => step.kind === 'attachments.upload');
  assert.deepEqual(upload.preconditions.attachments.map(item => item.id), ['large-file']);
  assert.ok(upload.preconditions.uploadWaitMs > 441_000);

  const started = reduceRequestState(state(), createRequestEvent(RequestEventType.EFFECT_STARTED, request.requestId, {
    effectId: upload.effectId, effectType: upload.kind, uploadWaitMs: upload.preconditions.uploadWaitMs,
  }, { occurredAt: 300, receivedAt: 300 })).state;
  const intents = deadlineIntentsForRequest(started, options);
  const deadline = intents.find(item => item.kind === RequestDeadlineKind.EFFECT);
  assert.equal(deadline.dueAt, 300 + upload.preconditions.uploadWaitMs + options.meaningfulProgressTimeoutMs);
  assert.equal(intents.some(item => item.kind === RequestDeadlineKind.PROGRESS_LIVENESS), false);
  assert.ok(intents.some(item => item.kind === RequestDeadlineKind.HARD_LIVENESS));

  const ended = reduceRequestState(started, createRequestEvent(RequestEventType.DEADLINE_REACHED, request.requestId, deadline,
    { occurredAt: deadline.dueAt, receivedAt: deadline.dueAt })).state;
  assert.equal(ended.terminal.evidence.code, 'ATTACHMENT_UPLOAD_UNCONFIRMED');
  assert.match(ended.terminal.message, /The prompt was not sent/);

  const progress = (current, at, fields) => reduceRequestState(current, createRequestEvent(
    RequestEventType.ATTACHMENT_UPLOAD_PROGRESS, request.requestId, { effectId: upload.effectId, ...fields },
    { occurredAt: at, receivedAt: at },
  ));
  const lastProgressAt = deadline.dueAt - 100;
  const advanced = progress(started, lastProgressAt, { visible: 1, percent: 45 });
  assert.equal(advanced.accepted, true);
  const updatedDeadline = deadlineIntentsForRequest(advanced.state, options).find(item => item.kind === RequestDeadlineKind.EFFECT);
  assert.equal(updatedDeadline.dueAt, lastProgressAt + upload.preconditions.uploadWaitMs + options.meaningfulProgressTimeoutMs);
  assert.equal(progress(advanced.state, deadline.dueAt, { visible: 1, percent: 41 }).accepted, false);
  assert.equal(progress(advanced.state, deadline.dueAt, { effectId: 'stale-effect', percent: 90 }).accepted, false);

  const completedAt = deadline.dueAt + 500;
  const completed = reduceRequestState(advanced.state, createRequestEvent(RequestEventType.EFFECT_SUCCEEDED, request.requestId, {
    effectId: upload.effectId, effectType: upload.kind,
  }, { occurredAt: completedAt, receivedAt: completedAt }));
  assert.equal(deadlineIntentsForRequest(completed.state, options).find(item => item.kind === RequestDeadlineKind.PROGRESS_LIVENESS).dueAt,
    completedAt + options.meaningfulProgressTimeoutMs);
  assert.ok(completed.effects.some(effect => effect.type === 'prompt.execution.step_requested'));

  const retryAt = completedAt + 5_000;
  const retry = reduceRequestState(completed.state, createRequestEvent(RequestEventType.EFFECT_STARTED, request.requestId, {
    effectId: 'next-upload', effectType: upload.kind, uploadWaitMs: upload.preconditions.uploadWaitMs,
  }, { occurredAt: retryAt, receivedAt: retryAt }));
  const retryDeadline = deadlineIntentsForRequest(retry.state, options).find(item => item.kind === RequestDeadlineKind.EFFECT);
  assert.equal(retryDeadline.dueAt, retryAt + upload.preconditions.uploadWaitMs + options.meaningfulProgressTimeoutMs);
  assert.equal(progress(retry.state, retryAt + 100, { effectId: 'next-upload', percent: 5 }).accepted, true);

  const referencesOnly = createPromptExecutionPlan({ request, attachments: references });
  assert.equal(referencesOnly.steps.find(step => step.kind === 'attachments.upload').preconditions.uploadWaitMs, 0);
});

for (const effectType of ['session.apply', 'attachments.upload']) {
  test(`an unresolved ${effectType} keeps its own recovery deadline across heartbeats and observations`, () => {
    let current = state();
    const effect = { effectType, effectId: 'original', message: 'Could not verify an empty new ChatGPT conversation.' };
    const update = (type, at, data) => {
      current = reduceRequestState(current, createRequestEvent(type, current.requestId, data,
        { occurredAt: at, receivedAt: at })).state;
    };
    update(RequestEventType.EFFECT_STARTED, 300, effect);
    update(RequestEventType.EFFECT_UNCERTAIN, 150_000, effect);
    update(RequestEventType.HEARTBEAT, 151_000, {});
    update(RequestEventType.EFFECT_RECONCILED, 152_000, { ...effect, outcome: 'uncertain' });
    update(RequestEventType.OBSERVATION_UPDATED, 153_000, { connection: 'connected', meaningful: false });
    const [deadline] = deadlineIntentsForRequest(current, options);
    assert.equal(deadline.kind, RequestDeadlineKind.RECOVERY);
    assert.equal(deadline.dueAt, 180_000);
    const recovered = reduceRequestState(current, createRequestEvent(RequestEventType.EFFECT_RECONCILED,
      current.requestId, { ...effect, outcome: 'succeeded' }, { occurredAt: 155_000, receivedAt: 155_000 }));
    assert.equal(recovered.state.timestamps.meaningfulProgressAt, 155_000);
    assert.equal(recovered.effects.length, 1);
    update(RequestEventType.DEADLINE_REACHED, deadline.dueAt, deadline);
    assert.equal(current.terminal.code, 'recovery_uncertain');
    if (effectType === 'session.apply') assert.equal(current.terminal.message, effect.message);
    else assert.equal(current.terminal.evidence.code, 'ATTACHMENT_UPLOAD_UNCONFIRMED');
  });
}

test('active generation has snapshots and hard liveness but no progress cancellation', () => {
  const intents = deadlineIntentsForRequest(state({ generation: GenerationState.ACTIVE }), options);
  assert.equal(intents.some((item) => item.kind === RequestDeadlineKind.PROGRESS_LIVENESS), false);
  assert.equal(intents.some((item) => item.kind === RequestDeadlineKind.FORCED_SNAPSHOT), true);
  assert.equal(intents.some((item) => item.kind === RequestDeadlineKind.HARD_LIVENESS), true);
});

test('artifact settling uses probe and settle deadlines instead of the request watchdog', () => {
  const base = state();
  const intents = deadlineIntentsForRequest({
    ...base,
    lifecycle: RequestLifecycle.ARTIFACT_SETTLING,
    artifact: { ...base.artifact, required: true, status: ArtifactState.PENDING },
    completion: {
      ...base.completion,
      pending: true,
      requestedAt: 400,
      nextProbeAt: 500,
      deadlineAt: 900,
    },
  }, options);
  assert.deepEqual(intents.map((item) => item.kind).sort(), [
    RequestDeadlineKind.ARTIFACT_PROBE,
    RequestDeadlineKind.ARTIFACT_SETTLE,
    RequestDeadlineKind.HARD_LIVENESS,
  ].sort());
});

test('a disconnect after a long turn starts a full reconnect window, once per outage', () => {
  let current = state({ generation: GenerationState.ACTIVE });
  const update = (type, at, data = {}) => {
    const outcome = reduceRequestState(current, createRequestEvent(type, current.requestId, data, { occurredAt: at, receivedAt: at }));
    assert.equal(outcome.accepted, true);
    current = outcome.state;
    return deadlineIntentsForRequest(current, options);
  };

  const [disconnected] = update(RequestEventType.CONNECTION_CHANGED, 10_000, { connected: false });
  assert.equal(disconnected.kind, RequestDeadlineKind.SOURCE_RECONNECT);
  assert.equal(disconnected.dueAt, 11_000);

  const repeated = update(RequestEventType.CONNECTION_CHANGED, 10_500, { connected: false });
  assert.equal(repeated.length, 1);
  assert.equal(repeated[0].dueAt, disconnected.dueAt);

  const connected = update(RequestEventType.HEARTBEAT, 10_750);
  assert.equal(connected.some(item => item.kind === RequestDeadlineKind.SOURCE_RECONNECT), false);

  const [nextDisconnect] = update(RequestEventType.DEADLINE_REACHED, 11_250, { kind: RequestDeadlineKind.HARD_LIVENESS });
  assert.equal(nextDisconnect.kind, RequestDeadlineKind.SOURCE_RECONNECT);
  assert.equal(nextDisconnect.dueAt, 12_250);
});

test('either explicit effect domain suppresses overlapping snapshot and artifact probes', () => {
  for (const domain of ['browser', 'coordinator']) {
    const base = state();
    const activeEffect = {
      ...base.effect,
      [domain]: {
        ...base.effect[domain],
        activeId: `${domain}-effect`,
        activeType: domain === 'browser' ? 'prompt.steer' : 'effect.reconcile.requested',
      },
    };
    const regular = deadlineIntentsForRequest({ ...base, effect: activeEffect }, options);
    assert.equal(
      regular.some((item) => item.kind === RequestDeadlineKind.FORCED_SNAPSHOT),
      false,
      `${domain} effect must suppress a competing forced snapshot`,
    );

    const settling = deadlineIntentsForRequest({
      ...base,
      effect: activeEffect,
      lifecycle: RequestLifecycle.ARTIFACT_SETTLING,
      artifact: { ...base.artifact, required: true, status: ArtifactState.PENDING },
      completion: {
        ...base.completion,
        pending: true,
        requestedAt: 400,
        nextProbeAt: 500,
        deadlineAt: 900,
      },
    }, options);
    assert.equal(
      settling.some((item) => item.kind === RequestDeadlineKind.ARTIFACT_PROBE),
      false,
      `${domain} effect must suppress a competing artifact probe`,
    );
  }
});
