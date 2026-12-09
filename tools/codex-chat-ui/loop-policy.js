export const LOOP_PRESETS = {
  simple: {
    maxIterations: 25, maxErrors: 1, maxNoProgress: 0, maxMinutes: 60, contextLimitAction: 'stop',
    rollover: { max: 1, unlimited: false, openerMode: 'original', template: '', checkpoint: 'none' },
    checkpoint: { enabled: false, selector: 'sole', filename: '', every: 0, checkArchiveLimits: false }, signals: [],
  },
  rollover: {
    maxIterations: 50, maxErrors: 1, maxNoProgress: 0, maxMinutes: 120, contextLimitAction: 'rollover',
    rollover: { max: 2, unlimited: false, openerMode: 'original', template: '', checkpoint: 'none' },
    checkpoint: { enabled: false, selector: 'sole', filename: '', every: 0, checkArchiveLimits: false }, signals: [],
  },
  deliverable: {
    maxIterations: 50, maxErrors: 1, maxNoProgress: 5, maxMinutes: 120, contextLimitAction: 'rollover',
    rollover: { max: 3, unlimited: false, openerMode: 'original', template: '', checkpoint: 'optional' },
    checkpoint: { enabled: true, selector: 'sole', filename: '', every: 0, checkArchiveLimits: false }, signals: [],
  },
};

export function isRolloverActive(policy) {
  return policy?.contextLimitAction === 'rollover'
    || policy?.rollover?.maxTurnsPerChat > 0
    || Boolean(policy?.signals?.some(signal => signal.action === 'rollover'));
}

export function detectLoopPreset(policy) {
  if (!policy) return '';
  const hasSignals = Boolean(policy.signals?.length);
  if (hasSignals) return '';
  const cpEnabled = Boolean(policy.checkpoint?.enabled);
  const rolloverOn = isRolloverActive(policy);
  if (!cpEnabled && !rolloverOn && !policy.maxNoProgress) return 'simple';
  if (!cpEnabled && rolloverOn && !policy.maxNoProgress) return 'rollover';
  if (cpEnabled && rolloverOn && (policy.rollover?.checkpoint || 'none') !== 'none') return 'deliverable';
  return '';
}

export function describeLoopPolicy(policy) {
  if (!policy) return '';
  const parts = [];
  const turns = Number(policy.maxIterations);
  if (turns === 0) parts.push('Unlimited turns');
  else if (Number.isFinite(turns) && turns > 0) parts.push(`Up to ${turns} ${turns === 1 ? 'turn' : 'turns'}`);
  const mins = Number(policy.maxMinutes);
  if (Number.isFinite(mins) && mins > 0) parts.push(`${mins} min limit`);
  if (isRolloverActive(policy)) {
    const perChat = policy.rollover?.maxTurnsPerChat;
    if (perChat > 0) parts.push(`${perChat} ${perChat === 1 ? 'turn' : 'turns'} per chat`);
    if (policy.rollover?.unlimited) {
      parts.push('Unlimited rollovers');
    } else {
      const max = Number(policy.rollover?.max ?? 0);
      parts.push(max > 0 ? `Rollover up to ${max} ${max === 1 ? 'chat' : 'chats'}` : 'Rollover (0 chats allowed)');
    }
  } else {
    parts.push('Single chat');
  }
  if (policy.checkpoint?.enabled) {
    const mode = policy.checkpoint.selector === 'sole'
      ? 'sole file'
      : (policy.checkpoint.filename?.trim() || policy.checkpoint.selector);
    parts.push(`Checkpoints (${mode})`);
  }
  const signalCount = policy.signals?.length || 0;
  if (signalCount) parts.push(`${signalCount} custom ${signalCount === 1 ? 'signal' : 'signals'}`);
  return parts.join(' · ');
}

export function validateLoopDependencies(policy) {
  if (!policy) return null;
  if (isRolloverActive(policy) && policy.rollover?.checkpoint && policy.rollover.checkpoint !== 'none' && !policy.checkpoint?.enabled) {
    return { tab: 'rollover', message: 'Enable Checkpoints to attach a checkpoint file on rollover.' };
  }
  if (policy.signals?.some(signal => signal.action === 'checkpoint') && !policy.checkpoint?.enabled) {
    return { tab: 'signals', message: 'Enable Checkpoints to use a checkpoint signal rule.' };
  }
  return null;
}
