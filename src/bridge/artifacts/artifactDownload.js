import timers from 'node:timers/promises';

const historyRetryDelays = [2_000, 5_000, 10_000];

export async function downloadArtifact(sendCommand, artifact, options) {
  const payload = { artifact: { ...artifact, chunkSize: 256 * 1024 } };
  if (!artifact.historySource) {
    return sendCommand(artifact.kind === 'image' ? 'artifact.image.read' : 'artifact.fetch', payload, options);
  }
  const generated = !Number.isInteger(artifact.historySource.attachmentIndex);
  // A verified message can reference a file before its bytes are served.
  // Read the same reference again to obtain a fresh URL, never repeat a click.
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      return await sendCommand('artifact.history.read', payload, options);
    } catch (error) {
      if (!generated || error.code !== 'HISTORY_FILE_NOT_FOUND' || attempt >= historyRetryDelays.length) throw error;
      await timers.setTimeout(historyRetryDelays[attempt], undefined, { signal: options.signal });
      // Each physical read must have its own correlation ID.
      if (options.commandId) options = { ...options, commandId: undefined };
    }
  }
}
