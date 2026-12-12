import test from 'node:test';
import assert from 'node:assert/strict';
import { TabOperationQueue } from '../tools/chrome-bridge-extension/background/tabOperationQueue.js';
import { serverEnvelopeQueueOptions, contentMessageQueueOptions } from '../tools/chrome-bridge-extension/background/operationPriorityPolicy.js';
import { createExtensionEnvelope, ExtensionMessageType } from '../src/bridge/protocol/v5.js';

function server(type, sequence) {
  const commandId = 'cmd-' + sequence;
  const envelope = createExtensionEnvelope(ExtensionMessageType.COMMAND_EXECUTE, { type, commandId }, {
    request: type === 'request.release' ? { requestId: 'r', leaseId: 'l', ownerServerInstanceId: 'server', responseEpoch: 0 } : null,
    commandId, source: { clientId: 'server', backgroundEpoch: 'server', contentEpoch: '', sequence },
  });
  return serverEnvelopeQueueOptions(envelope);
}

test('mixed priorities cannot move a later server message ahead of an earlier one', async () => {
  const queue = new TabOperationQueue();
  const order = [];
  const run = (label, options) => queue.run(1, () => order.push(label), options);
  await Promise.all([
    run('running'), run('request', server('models.list', 1)),
    run('local', { priority: 15 }), run('release', server('request.release', 2)),
  ]);
  assert.deepEqual(order, ['running', 'local', 'request', 'release']);
});

test('release uses reserved capacity even when observation traffic fills the queue', async () => {
  const queue = new TabOperationQueue({ maxPending: 1, reservedCritical: 1 });
  const running = queue.run(1, () => {});
  const observation = contentMessageQueueOptions({ type: 'bridge.payload', payload: { type: 'tab.observation' } });
  const dropped = assert.rejects(queue.run(1, () => {}, observation), { code: 'TAB_OPERATION_QUEUE_FULL' });
  const release = queue.run(1, () => 'released', server('request.release', 2));
  assert.equal(await release, 'released');
  await Promise.all([running, dropped]);
});
