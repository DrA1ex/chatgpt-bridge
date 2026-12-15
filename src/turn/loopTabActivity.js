// Display ownership starts with the actual browser target, even when the first
// turn had no explicit source. Never change the Loop's conversation binding here.
export function createLoopTabActivity(bridge, turnManager, loops) {
  if (!bridge?.updateLoopActivity || !turnManager?.on) return () => {};
  const targets = new WeakMap();

  function publish(loop) {
    const target = targets.get(loop.abort?.signal);
    if (!target || loop.status !== 'running') return;
    if (loop.phase === 'paused') {
      bridge.updateLoopActivity(loop.id, null);
      return;
    }
    const clientId = loop.pendingRollover?.target?.sourceClientId || target;
    bridge.updateLoopActivity(loop.id, {
      clientId, turnId: loop.pendingTurnId || loop.turnId,
      iteration: loop.iteration, maxIterations: loop.maxIterations, phase: loop.phase,
    });
  }

  turnManager.on('notification', ({ method, params }) => {
    if (method !== 'client.target.resolved' || !params.clientId) return;
    const loop = [...loops.values()].find(run => run.status === 'running'
      && (run.pendingTurnId || run.turnId) === params.turnId);
    if (!loop) return;
    const { signal } = loop.abort;
    if (!targets.has(signal)) {
      // A failed terminal save must not strand the input shield.
      signal.addEventListener('abort', () => bridge.updateLoopActivity(loop.id, null), { once: true });
    }
    targets.set(signal, params.clientId);
    publish(loop);
  });
  return publish;
}
