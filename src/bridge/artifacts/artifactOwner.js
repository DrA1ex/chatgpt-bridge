export function assertArtifactOwner(artifact, expected) {
  if (!expected) return;
  const { historySource, ...identity } = expected;
  if (!artifact || Object.entries(identity).some(([key, value]) => artifact[key] !== value)
    || (historySource && (!artifact.historySource
      || Object.entries(historySource).some(([key, value]) => artifact.historySource[key] !== value)
      || Object.hasOwn(historySource, 'attachmentIndex') !== Object.hasOwn(artifact.historySource, 'attachmentIndex')))) {
    throw Object.assign(new Error('Artifact does not match the authorized turn and source'), { code: 'ARTIFACT_OWNER_MISMATCH' });
  }
}

export function registerObservedArtifact(registry, artifact) {
  if (!artifact.id) return;
  const registered = registry.get(artifact.id);
  if (registered?.requestId && !artifact.requestId) {
    // The passive projection can see the same terminal artifact just after
    // canonical completion. Preserve its exact request-scoped download state.
    if (artifact.sourceClientId === registered.sourceClientId && artifact.sourceTurnKey === registered.sourceTurnKey
      && artifact.name === registered.name) Object.assign(artifact, registered);
    return;
  }
  registry.set(artifact.id, artifact);
}
