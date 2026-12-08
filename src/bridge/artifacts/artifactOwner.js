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
