import { truncate } from './format.js';

export async function recoverLatestResponse({ bridge, state }, { index, list }) {
  if (list) {
    const responses = await bridge.recoverResponses({ limit: 5, timeoutMs: 30_000 });
    if (!responses.length) {
      console.log('No visible assistant responses found.');
      return;
    }
    for (const [position, item] of responses.entries()) {
      const preview = truncate(item.answer || item.thinking || '(empty)', 160);
      console.log(`  [${position + 1}] ${preview}`);
    }
    console.log('Use /recover <n> to view an answer.');
    return;
  }

  const response = await bridge.recoverLatestResponse({ index, timeoutMs: 30_000 });
  state.lastArtifacts = response.artifacts || [];
  if (response.answer) console.log(response.answer);
  for (const [position, artifact] of state.lastArtifacts.entries()) {
    console.log(`  [${position + 1}] ${artifact.name || artifact.id} · ${artifact.id}`);
  }
}
