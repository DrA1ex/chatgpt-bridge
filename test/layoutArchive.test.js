import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createAssistantFixtureParser } from './helpers/offlineChatDom.js';
import '../tools/chrome-bridge-extension/content/conversationReconciliation.js';
import { renderMarkdown } from '../tools/codex-chat-ui/markdown.js';
import { artifactDownloadLinks, reconcileArtifactItems } from '../tools/codex-chat-ui/ui-core.js';

const name = 'Test_Project_v12.tar.xz';
const url = 'sandbox:/mnt/data/' + name;
const messageId = 'fixture-archive-message';
const caption = '3,39 МиБ · 1283 файла · целостность проверена';
const card = `<card gap={2}>
  <row align="center">
    <icon name="file-archive" size="3xl" color="secondary"/>
    <box gap=1>
      **${name}**
      <caption>${caption}</caption>
    </box>
  </row>
  <button block onClick={()=>GenUI.openUrl("${url}")}>Скачать рабочий архив</button>
</card>`;
const checks = `<box gap={2}>
  {#each [["Основные тесты","13/13"],["Тесты жизненного цикла","3/3"],["Публичные примеры","18/18"]] as item}
    <row align="center">
      <icon name="check-circle-filled" color="success" size="sm"/>
      <box flex={1}><text size="sm">{item[0]}</text></box>
      <text weight="medium" tabularNums={true}>{item[1]}</text>
    </row>
  {/each}
  <divider/>
  <row align="center">
    <icon name="check-circle-filled" color="success"/>
    **SHA-256 проверены**
  </row>
</box>`;
const escaped = source => source.replaceAll('<', '\\<').replaceAll('\n', '\\\n');
const historyFile = { id: 'history_fixture', kind: 'file', name, url, phase: 'READY', fromHistory: true };
const resolveLink = artifactDownloadLinks([historyFile], file => '/artifact/' + file.id + '?download=1&sourceClientId=tab');

test('history renders indexed verification rows, a divider, and the original local archive action', async () => {
  const body = [card, '## Проверки', checks, '## Далее'].join('\n\n');
  const message = { id: messageId, author: { role: 'assistant' }, status: 'finished_successfully', end_turn: true,
    content: { content_type: 'text', parts: [body] } };
  const record = { conversation_id: 'session', current_node: 'answer', mapping: { answer: { parent: null, message } } };
  const [answer] = await globalThis.ChatGptConversationReconciliation.projectHistory(record, 'session');
  assert.deepEqual(answer.historyFiles, [{ name, url }]);
  const html = renderMarkdown(answer.text, { resolveLink });
  assert.equal(renderMarkdown([escaped(card), '## Проверки', escaped(checks), '## Далее'].join('\n\n'), { resolveLink }), html);
  assert.match(html, /card-archive-icon card-icon-large/);
  assert.match(html, /style="gap:4px"><div class="card-copy"><strong>Test_Project_v12.tar.xz<\/strong>/);
  assert.ok(html.includes(caption));
  assert.match(html, /<a href="\/artifact\/history_fixture\?download=1&amp;sourceClientId=tab">Скачать рабочий архив<\/a>/);
  assert.equal(html.match(/class="card-check"/g).length, 4);
  assert.equal(html.match(/style="flex:1"/g).length, 3);
  assert.deepEqual([...html.matchAll(/card-tabular card-text-medium">([^<]+)</g)].map(m => m[1]), ['13/13', '3/3', '18/18']);
  assert.match(html, /Основные тесты.*13\/13.*Тесты жизненного цикла.*3\/3.*Публичные примеры.*18\/18.*<hr>.*SHA-256 проверены/);
  assert.match(html, /<h2>Далее<\/h2>$/);
  assert.doesNotMatch(html, /GenUI|sandbox:|onClick|#each|\{item|&lt;|<em>/);
  const compact = checks.replace('<text size="sm">{item[0]}</text>', '{item[0]}')
    .replace('<text weight="medium" tabularNums={true}>{item[1]}</text>', '**{item[1]}**');
  assert.match(renderMarkdown(escaped(compact)), /Основные тесты<\/div><\/div><strong>13\/13<\/strong>/);
});

test('layout values stay literal and an unverified file button never becomes a download', () => {
  const injected = checks.replace('Основные тесты', '<img onerror=alert(1)> **bold**');
  assert.match(renderMarkdown(injected), /&lt;img onerror=alert\(1\)&gt; \*\*bold\*\*/);
  for (const invalid of ['{item[2]}', '{item[run()]}', '{item.constructor}']) {
    assert.doesNotMatch(renderMarkdown(checks.replace('{item[0]}', invalid)), /class="card-check"/);
  }
  for (const resolveLink of [undefined, () => 'javascript:alert(1)', () => 'https://other.invalid']) {
    assert.doesNotMatch(renderMarkdown(card, { resolveLink }), /<a |<button|onClick|sandbox:/);
  }
  for (const invalid of [card.replace(url, 'https://other.invalid'), card.replace('GenUI.openUrl', 'run')]) {
    assert.doesNotMatch(renderMarkdown(invalid, { resolveLink }), /<button|<a |<section/);
  }
  assert.match(renderMarkdown('~~~jsx\n' + card + '\n~~~', { resolveLink }), /^<pre><code>&lt;card/);
});

test('the split DOM filename and the exact message record reconcile to one download', async () => {
  const parser = await createAssistantFixtureParser();
  const html = await fs.readFile('test/fixtures/chat-dom/captured/layout-archive/01-final.html', 'utf8');
  const snapshot = parser.parse(html);
  assert.equal(snapshot.messageId, messageId);
  assert.equal(snapshot.answer, '**' + name + '**\n\n' + caption);
  assert.deepEqual(Array.from(snapshot.parserAudit.warnings), []);
  assert.deepEqual(Array.from(snapshot.artifacts, a => [a.name, a.phase, a.kind]), [[name, 'READY', 'action']]);
  const action = snapshot.artifacts[0];
  const items = [
    { type: 'agent_message', turnId: 'turn', content: { sourceMessageId: messageId, historyFiles: [{ name, url }] } },
    { type: 'artifact', turnId: 'turn', content: { sourceMessageId: messageId, imported: true, artifact: historyFile } },
  ];
  const recover = (artifact, id = messageId) => reconcileArtifactItems([{ messageId: id, artifacts: [artifact] }], items);
  assert.deepEqual(recover(action), items);
  const old = { ...action, name: name.slice(0, -3), fileName: name.slice(0, -3) };
  assert.deepEqual(recover(old), items);
  assert.equal(recover(old, 'other').length, 3);
  for (const change of [{ blockText: old.name }, { storedFileId: 'stored' }, { url: 'blob:file' }, { actionLabel: 'Other' }]) {
    assert.equal(recover({ ...old, ...change }).length, 3);
  }
  const local = { type: 'artifact', turnId: 'turn', content: { artifact: { ...old, requestId: 'turn' } } };
  assert.deepEqual(reconcileArtifactItems([], [...items, local]), items);
  const history = { turnId: 'turn', messageId, artifacts: [historyFile] };
  for (const artifact of [old, action]) {
    const dom = { messageId, artifacts: [artifact] };
    for (const candidates of [[history, dom], [dom, history]]) {
      const merged = reconcileArtifactItems(candidates, [items[0]]);
      assert.deepEqual(merged.slice(1).map(item => item.artifactId), [historyFile.id]);
      assert.deepEqual(reconcileArtifactItems(candidates, merged), merged);
    }
  }
});
