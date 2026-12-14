import test from 'node:test';
import assert from 'node:assert/strict';
import { annotateLocalDelivery, mergeConversationItems } from '../src/turn/conversationHistoryView.js';

const user = { id: 'local', threadId: 'thread', turnId: 'turn', type: 'user_message', status: 'completed', content: { text: 'Continue' } };
const remoteId = '12345678-1234-1234-1234-123456789abc';
const remote = { id: 'remote', threadId: 'thread', turnId: 'remote', type: 'user_message', status: 'completed', content: { text: 'Continue', sourceMessageId: remoteId } };
const failed = { id: 'turn', status: 'failed', startedAt: '2026-01-01', error: { message: 'Timeout' } };

test('a queued cancelled prompt is not sent, a failed started one is unconfirmed', async () => {
  const [unconfirmed] = await annotateLocalDelivery([user], [failed], async () => []);
  assert.equal(unconfirmed.delivery.state, 'unconfirmed');
  const [notSent] = await annotateLocalDelivery([user], [{ ...failed, startedAt: '' }], async () => []);
  assert.equal(notSent.delivery.state, 'not_sent');
  assert.equal(mergeConversationItems([remote], [unconfirmed]).length, 2);
});

test('native submission evidence reconciles failed responses without a red duplicate', async () => {
  const events = [{ type: 'request.effect.succeeded', data: { effectType: 'prompt.submit', result: { submittedUserTurnKey: remoteId } } }];
  const [accepted] = await annotateLocalDelivery([user], [failed], async () => events);
  assert.equal(accepted.delivery.state, 'confirmed');
  const merged = mergeConversationItems([remote], [accepted]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].id, user.id);
  assert.equal(merged[0].delivery.state, 'confirmed');
});

test('an uncertain Loop write cannot be retried from history', async () => {
  const loopTurn = { ...failed, input: { metadata: { promptLoopId: 'loop' } } };
  const [unconfirmed] = await annotateLocalDelivery([user], [loopTurn], async () => []);
  assert.equal(unconfirmed.delivery.retryBlocked, true);
  const [proved] = await annotateLocalDelivery([user], [{ ...loopTurn, error: { delivery: 'proved_not_started' } }], async () => []);
  assert.equal(proved.delivery.state, 'not_sent');
  assert.equal(proved.delivery.retryBlocked, undefined);
});

test('dismissed local attempt stays hidden but its artifact and canonical message survive', async () => {
  const [unconfirmed] = await annotateLocalDelivery([{ ...user, content: { ...user.content, historyDismissed: true } }], [failed], async () => []);
  const artifact = { id: 'artifact', turnId: 'turn', threadId: 'thread', type: 'artifact' };
  const merged = mergeConversationItems([remote], [unconfirmed, artifact]);
  assert.deepEqual(merged.map(item => item.id), ['remote', 'artifact']);
});


test('a later exact native match wins over an older text-only local attempt', () => {
  const old = { ...user, id: 'legacy', turnId: 'legacy' };
  const exact = { ...user, id: 'exact', turnId: 'exact', content: { ...user.content, sourceMessageId: remoteId } };
  const items = mergeConversationItems([remote], [old, exact]);
  assert.equal(items[0].id, 'exact');
  assert.equal(items[0].delivery.state, 'confirmed');
  assert.equal(items[1].id, 'legacy');
});

test('two legacy turns cannot consume one canonical message by arbitrary order', () => {
  const duplicate = { ...user, id: 'duplicate', turnId: 'duplicate' };
  const items = mergeConversationItems([remote], [user, duplicate]);
  assert.deepEqual(items.map(item => item.id), ['remote', 'local', 'duplicate']);
});

test('a repeated external prompt with a new native ID is visible during generation', () => {
  const answer = { ...remote, id: 'remote-answer', type: 'agent_message', content: { text: 'Previous answer' } };
  const liveId = '12345678-1234-1234-1234-123456789abd';
  const live = [{ id: liveId, role: 'user', text: 'Continue' }, { id: 'live-answer', role: 'assistant', text: 'New response' }];
  const items = mergeConversationItems([remote, answer], [], live);
  assert.deepEqual(items.map(item => item.content.text), ['Continue', 'Previous answer', 'Continue', 'New response']);
  assert.equal(items.at(-1).status, 'in_progress');
});

test('queued identical local prompt does not borrow an older canonical answer', async () => {
  const local = await annotateLocalDelivery([user], [{ id: user.turnId, status: 'queued' }], async () => []);
  const items = mergeConversationItems([remote], local);
  assert.equal(items.length, 2);
  assert.equal(items[1].delivery.state, 'pending');
});

const answerId = '23456789-1234-1234-1234-123456789abc';
const svg = '<svg xmlns="http://www.w3.org/2000/svg" style="color:rgb(13, 13, 13)" viewBox="0 0 320 198"><path d="M27 22 V154"/></svg>';
const imageUrl = xml => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
const media = { type: 'media', tag: 'img', markdown: `![media](${imageUrl(svg)})` };
const historyText = '<box border><svg viewBox="0 0 320 198" width="100%">{#each rows as row}<path d={row}/>{/each}</svg><caption>Chart</caption></box>';

function mergedDiagram({ blocks = [media], localId = answerId, historyId = answerId, localStatus = 'completed',
  historyStatus = 'completed', canonical = historyText } = {}) {
  const localAnswer = { ...user, id: 'answer', type: 'agent_message', status: localStatus,
    content: { sourceMessageId: localId, sourceUserMessageId: remoteId, blocks, text: media.markdown } };
  const historyAnswer = { ...remote, id: 'history-answer', type: 'agent_message', status: historyStatus,
    content: { sourceMessageId: historyId, text: canonical } };
  const merged = mergeConversationItems([remote, historyAnswer], [user, localAnswer]);
  assert.equal(merged.length, 2);
  assert.equal(merged[1].content.text, canonical);
  assert.ok(!Object.hasOwn(merged[0].content, 'inlineSvg'));
  assert.ok(!Object.hasOwn(localAnswer.content, 'inlineSvg'));
  assert.ok(!Object.hasOwn(historyAnswer.content, 'inlineSvg'));
  return merged[1].content;
}

test('canonical answer preserves the exact completed diagram as image data alongside history text', () => {
  const content = mergedDiagram({ localId: 'assistant:' + answerId, blocks: [{ type: 'paragraph' }, media] });
  assert.equal(content.inlineSvg, imageUrl(svg));
  assert.equal(content.historyCanonical, true);
});

test('a shared user prompt or an unfinished reply cannot donate an SVG to another answer', () => {
  for (const change of [{ localId: '' }, { localId: 'legacy', historyId: 'legacy' }, { localId: remoteId }, { localId: 'user:' + answerId },
    { historyId: '' }, { localStatus: 'in_progress' }, { historyStatus: 'in_progress' }]) {
    assert.ok(!Object.hasOwn(mergedDiagram(change), 'inlineSvg'), JSON.stringify(change));
  }
});

test('diagram overlay rejects ambiguous, malformed, oversized and mismatched images', () => {
  const withUrl = url => ({ blocks: [{ ...media, markdown: `![caption](${url})` }] });
  for (const change of [{ blocks: [media, media] }, { blocks: [{ ...media, tag: 'figure' }] },
    { blocks: [{ ...media, type: 'paragraph' }] }, { canonical: 'No diagram' }, { canonical: historyText + historyText },
    { canonical: historyText.replace('320 198', '320 197') }, { canonical: historyText.replace('viewBox', 'width') },
    { canonical: historyText.replace('viewBox', 'title=\' viewBox="0 0 320 198"\' width') },
    withUrl('data:text/html,' + encodeURIComponent(svg)), withUrl('data:image/svg+xml;charset=utf-8,%FF'),
    withUrl(imageUrl(svg.slice(0, -6))), withUrl(imageUrl(svg + svg)), withUrl(imageUrl('<html>' + svg + '</html>')),
    withUrl(imageUrl(svg.replace('</svg>', 'x'.repeat(2_000_000) + '</svg>')))]) {
    assert.ok(!Object.hasOwn(mergedDiagram(change), 'inlineSvg'));
  }
});
