import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('legacy console state preserves chat preferences, local files, and input history across saves', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'bridge-console-state-'));
  const stateFile = path.join(dataDir, 'interactive-state.json');
  const inputHistories = { '/tmp/work': [{ text: 'a draft', pastes: [] }] };
  try {
    writeFileSync(stateFile, JSON.stringify({
      version: 2,
      sessionId: 'old-project-session',
      model: 'old-project-model',
      effort: 'low',
      projectRoot: '/tmp/work',
      projectThreadId: 'old-project-thread',
      scopes: { global: { activeSessionId: 'chat-session', model: 'chat-model', effort: 'high' } },
      inputHistories,
      pendingAttachmentIds: ['kept-file', 'missing-file'],
      eventLevel: 'verbose',
      themeName: 'ocean',
    }));
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { loadInteractiveState, saveInteractiveState } from './src/interactive/state.js';
      const state = await loadInteractiveState({ get: async (id) => id === 'kept-file' ? { id } : null });
      await saveInteractiveState(state);
    `], {
      env: { ...process.env, DATA_DIR: dataDir, ENV_FILE: path.join(dataDir, '.env') },
      encoding: 'utf8',
    });

    assert.equal(result.status, 0, result.stderr);
    const { updatedAt, ...saved } = JSON.parse(readFileSync(stateFile, 'utf8'));
    assert.ok(Date.parse(updatedAt));
    assert.deepEqual(saved, {
      version: 3,
      model: 'chat-model',
      effort: 'high',
      sessionId: 'chat-session',
      eventLevel: 'verbose',
      themeName: 'ocean',
      pendingAttachmentIds: ['kept-file'],
      inputHistories,
    });
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
