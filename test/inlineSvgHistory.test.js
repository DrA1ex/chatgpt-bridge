import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';
import { renderMarkdown } from '../tools/codex-chat-ui/markdown.js';
import { CodexRpcServer } from '../src/codexRpcServer.js';

const diagram = [
  '<svg viewBox="0 0 320 198" width="100%">',
  '  {#each Array.from({length:7}) as _,i}',
  '    <path d={`M${27+i*44} 22 V154`} stroke="currentColor" opacity=".13"/>',
  '  {/each}',
  '  {#each Array.from({length:4}) as _,i}',
  '    <path d={`M27 ${22+i*44} H291`} stroke="currentColor" opacity=".13"/>',
  '  {/each}',
  '  <rect x="71" y="66" width="44" height="44" fill="#D97706" fillOpacity=".3"/>',
  '  <path d="M49 88 V55 L137 55 L160 88 H269" stroke="#24936D" strokeWidth="2" fill="none" strokeLinecap="round"/>',
  '  <text x="49" y="124" fontSize="10" textAnchor="middle" fill="currentColor">Старт</text>',
  '</svg>',
].join('\n');
const caption = 'Схема маршрута.';
const boxed = ['Before', '', '<box border radius="lg" padding={3} gap={2}>', diagram, '  <caption>' + caption + '</caption>', '</box>', '', 'After'].join('\n');

function imageSource(html) {
  const sources = [...html.matchAll(/<img class="inline-media" src="([^"]+)"/g)];
  assert.equal(sources.length, 1);
  assert.doesNotMatch(html, /<svg\b|&lt;svg|<script\b|href="data:/);
  return sources[0][1];
}

test('the SVG from a completed answer survives the history overlay and the compact chat RPC', async () => {
  const source = await fs.readFile(new URL('./fixtures/chat-dom/captured/inline-svg/01-final.html', import.meta.url), 'utf8');
  const parser = await createAssistantFixtureParser();
  const parsed = parser.parse(source);
  const data = source.match(/src="([^"]+)"/)[1];
  assert.equal(imageSource(renderMarkdown(parsed.answer)), data);
  assert.equal(parsed.artifacts.length, 0);
  assert.deepEqual(Array.from(parsed.parserAudit.warnings), []);
  const messageId = '11111111-2222-3333-4444-555555555555';
  const userId = '77777777-2222-3333-4444-555555555555';
  const thread = { id: 'thread', sessionId: 'original', metadata: { importedChat: true,
    importedHistory: { source: 'conversation-record' }, importedMessages: [
      { role: 'user', id: userId, text: 'Show the route' },
      { role: 'assistant', id: messageId, text: boxed },
    ] } };
  const items = [
    { id: 'prompt', turnId: 'local', type: 'user_message', status: 'completed', content: { text: 'Show the route', sourceMessageId: userId } },
    { id: 'reply', turnId: 'local', type: 'agent_message', status: 'completed',
      content: { text: parsed.answer, sourceMessageId: messageId, blocks: parsed.responseBlocks } },
  ];
  const metadataStore = { getThread: async () => thread };
  const rpc = new CodexRpcServer({ metadataStore, bridge: {},
    turnManager: { ...metadataStore, on() {}, listTurns: async () => [], getItems: async () => items } });
  const { result } = await rpc.handleMessage({ id: 1, method: 'thread/get',
    params: { threadId: thread.id, view: 'chat', includeItems: true } }, { trusted: true });
  const { content } = result.items.find(item => item.type === 'agent_message');
  assert.equal(content.text, boxed);
  assert.equal(content.blocks, undefined);
  const html = renderMarkdown(content.text, { inlineSvg: content.inlineSvg });
  assert.equal(imageSource(html), data);
  assert.match(html, /card-box-border card-box-radius-lg/);
  assert.match(html, /<img .*<small class="card-caption">Схема маршрута\.<\/small>/);
  assert.equal(html.split(caption).length, 2);
});

test('history-only SVG grids expand bounded literal coordinates in a box, card or standalone diagram', () => {
  for (const text of [boxed, '<card>\n' + diagram + '\n</card>', diagram,
    boxed.split('\n').map(line => line.replaceAll('<', '\\<') + (line.includes('<') ? '\\' : '')).join('\n')]) {
    const html = renderMarkdown(text);
    const svg = decodeURIComponent(imageSource(html).split(',')[1]);
    assert.match(svg, /xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.match(svg, /font-family="system-ui, sans-serif"/);
    assert.deepEqual([...svg.matchAll(/<path d="(M[^"]+)" stroke="currentColor"/g)].map(match => match[1]),
      ['M27 22 V154', 'M71 22 V154', 'M115 22 V154', 'M159 22 V154', 'M203 22 V154', 'M247 22 V154', 'M291 22 V154',
        'M27 22 H291', 'M27 66 H291', 'M27 110 H291', 'M27 154 H291']);
    assert.match(svg, /fill-opacity=".3"/);
    assert.match(svg, /stroke-linecap="round"/);
    assert.match(svg, /text-anchor="middle" fill="currentColor">Старт/);
    assert.doesNotMatch(svg, /[{}`]/);
    if (text.includes(caption)) assert.match(html, /^<p>Before<\/p>[\s\S]*Схема маршрута\.[\s\S]*<p>After<\/p>$/);
  }
});

test('unsupported templates stay inert and keep the caption without a broken image', () => {
  for (const input of [boxed.replace('length:7', 'length:100000'), boxed.replace('27+i*44', '27+j*44'),
    boxed.replace('27+i*44', 'untrusted()'), boxed.replace('Array.from', 'other')]) {
    const html = renderMarkdown(input, { inlineSvg: 'data:text/html,untrusted' });
    assert.doesNotMatch(html, /<img|<svg|<script|<iframe|href="data:/);
    assert.ok(html.includes(caption));
  }
  assert.doesNotMatch(renderMarkdown('~~~jsx\n' + diagram + '\n~~~'), /<img/);
});
