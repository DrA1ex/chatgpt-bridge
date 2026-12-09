import test from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, buildHelpText, commandSuggestions, normalizeCommand } from '../src/interactive/commands.js';

test('interactive commands expose one compact canonical surface', () => {
  assert.deepEqual(COMMANDS.map((item) => item.cmd), [
    '/help', '/chat', '/status', '/connect', '/tab', '/session', '/model', '/effort', '/events', '/theme',
    '/resume', '/recover', '/file', '/artifact', '/debug', '/stop',
    '/reset', '/clear', '/quit',
  ]);

  for (const removed of [
    '/tabs', '/sessions', '/themes', '/scan', '/pack', '/skills enable tests', '/files',
    '/files remove file-1', '/artifacts', '/download 1 out.zip', '/open 1', '/exit',
  ]) {
    assert.equal(normalizeCommand(removed), removed, `${removed} must not be rewritten`);
  }
  assert.equal(normalizeCommand('/tab'), '/tab current');
  assert.equal(normalizeCommand('/file'), '/file list');
  assert.equal(normalizeCommand('/file ./notes.txt'), '/file add ./notes.txt');
  assert.equal(normalizeCommand('/state'), '/state');
  assert.equal(normalizeCommand('/info'), '/info');

  for (const removed of [
    '/tabs', '/sessions', '/themes', '/state', '/info', '/files', '/artifacts', '/download', '/open',
    '/project', '/workflow', '/task', '/apply', '/result', '/responses', '/skills', '/agent', '/watch', '/watch-status', '/unwatch', '/exit',
  ]) {
    assert.equal(commandSuggestions(removed).length, 0, `${removed} must not be advertised`);
  }
});



test('theme suggestions keep the persisted theme selected first for preview navigation', () => {
  const suggestions = commandSuggestions('/theme ', { state: { themeName: 'slate' } });
  assert.equal(suggestions[0]?.value, 'slate');
  assert.equal(suggestions[0]?.previewTheme, 'slate');
  assert.notEqual(suggestions[1]?.value, 'slate');
  assert.ok(suggestions.some((item) => item.value === 'list'));
});

test('interactive help renders each category heading once', () => {
  const help = buildHelpText();
  for (const category of new Set(COMMANDS.map((item) => item.category))) {
    const heading = `${category}:`;
    assert.equal(help.split('\n').filter((line) => line === heading).length, 1, heading);
  }
});
