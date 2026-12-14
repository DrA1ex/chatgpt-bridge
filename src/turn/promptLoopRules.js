import { randomBytes } from 'node:crypto';
import { checkpointFilename, checkpointNamingRule } from './checkpointNames.js';

export const CONVERSATION_LIMIT = 'CHATGPT_CONVERSATION_LIMIT';
const SIGNAL_ACTIONS = new Set(['continue', 'complete', 'blocked', 'checkpoint', 'rollover']);
const MINUTE = 60_000;

function integer(value, fallback, min, max, label) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`${label} must be between ${min} and ${max}`);
  }
  return number;
}

function choice(value, allowed, fallback, label) {
  if (value == null) return fallback;
  if (!allowed.includes(value)) throw new Error(`Invalid ${label}`);
  return value;
}

function shortText(value, maxLength, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maxLength) throw new Error(`${label} must contain 1–${maxLength} characters`);
  return text;
}

export function normalizeLoopRules(value, legacyMaxIterations) {
  const policy = value ?? {};
  if (typeof policy !== 'object' || Array.isArray(policy)) throw new Error('Loop rules must be an object');
  const signals = policy.signals ?? [];
  if (!Array.isArray(signals) || signals.length > 12) throw new Error('Use up to 12 signal rules');
  const names = new Set();
  const rules = signals.map(signal => {
    const name = shortText(signal?.name, 60, 'Signal name');
    const key = name.toLowerCase();
    if (names.has(key)) throw new Error(`Duplicate signal name: ${name}`);
    names.add(key);
    if (!SIGNAL_ACTIONS.has(signal.action)) throw new Error(`Invalid action for ${name}`);
    return { name, instruction: shortText(signal.instruction, 400, 'Signal instruction'), action: signal.action };
  });
  const mode = choice(policy.rollover?.openerMode, ['original', 'template'], 'original', 'rollover opener mode');
  const selection = choice(policy.checkpoint?.selector, ['exact', 'glob', 'sole'], 'sole', 'checkpoint selector');
  const checkpoint = {
    enabled: policy.checkpoint?.enabled === true,
    selector: selection,
    filename: selection === 'sole' ? '' : shortText(policy.checkpoint?.filename, 180, 'Checkpoint filename or pattern'),
    every: integer(policy.checkpoint?.every, 0, 0, 500, 'Checkpoint interval'),
    checkArchiveLimits: policy.checkpoint?.checkArchiveLimits === true,
  };
  if (checkpoint.enabled) checkpoint.filename = checkpointFilename(checkpoint);
  const contextLimitAction = choice(policy.contextLimitAction, ['stop', 'rollover'], 'stop', 'context limit action');
  const maxRollovers = integer(policy.rollover?.max, 1, 0, 5, 'Rollover limit');
  const rolloverUnlimited = policy.rollover?.unlimited === true;
  const checkpointMode = choice(policy.rollover?.checkpoint, ['none', 'optional', 'required'], 'none', 'rollover checkpoint policy');
  if (checkpointMode !== 'none' && !checkpoint.enabled) throw new Error('Enable checkpoint selection for this rollover policy');
  if (rules.some(rule => rule.action === 'checkpoint') && !checkpoint.enabled) throw new Error('Enable checkpoint selection before adding a checkpoint signal');
  return {
    maxIterations: integer(policy.maxIterations, legacyMaxIterations ?? 50, 0, 500, 'Loop limit'),
    maxErrors: integer(policy.maxErrors, 1, 1, 10, 'Consecutive error limit'),
    maxNoProgress: integer(policy.maxNoProgress, value == null ? 0 : 5, 0, 500, 'No-progress limit'),
    maxMinutes: integer(policy.maxMinutes, value == null ? 0 : 60, 0, 1440, 'Run time limit in minutes'),
    verifyAttachmentsBeforeStart: policy.verifyAttachmentsBeforeStart === true,
    contextLimitAction,
    rollover: {
      maxTurnsPerChat: integer(policy.rollover?.maxTurnsPerChat, 0, 0, 500, 'Turns per chat'),
      max: maxRollovers,
      unlimited: rolloverUnlimited,
      openerMode: mode,
      template: mode === 'template' ? shortText(policy.rollover?.template, 20_000, 'Rollover opener') : '',
      checkpoint: checkpointMode,
    },
    checkpoint,
    signals: rules,
  };
}

export function makeLoopSignals(policy) {
  return {
    completion: `BRIDGEDONE-${randomBytes(24).toString('hex')}`,
    custom: policy.signals.map(rule => ({ ...rule, marker: `BRIDGESIGNAL-${randomBytes(24).toString('hex')}` })),
  };
}

export function renderRolloverOpener(policy, { prompt, sessionId, checkpointName = '' }) {
  if (policy.rollover.openerMode === 'original') return prompt;
  const values = { originalPrompt: prompt, previousSessionId: sessionId, checkpointName };
  return policy.rollover.template.replace(/\{\{\s*(\w+)\s*\}\}/g, (original, key) => {
    if (!Object.hasOwn(values, key)) throw new Error(`Unknown rollover template variable: ${key}`);
    return values[key];
  });
}

export function checkpointInstruction({ policy, completedTurns, rollovers, checkpointStatus }, turnsInChat, iteration) {
  const { checkpoint, rollover, maxIterations } = policy;
  if (!checkpoint?.enabled) return '';
  const handoff = rollover.checkpoint === 'required' && rollover.maxTurnsPerChat > 0
    && turnsInChat + 1 >= rollover.maxTurnsPerChat && (!maxIterations || iteration < maxIterations)
    && (rollover.unlimited || rollovers < rollover.max);
  const scheduled = checkpoint.every > 0 && (completedTurns + 1) % checkpoint.every === 0;
  // Only react on the next planned turn. Filenames from replies are never instructions.
  const previous = turnsInChat && checkpointStatus?.checkedIteration === iteration - 1 ? checkpointStatus.code : '';
  const feedback = previous === 'CHECKPOINT_NAME_MISMATCH' ? 'The last file did not match the checkpoint naming rule. '
    : previous === 'HISTORY_FILE_NOT_FOUND' ? 'The previous download returned 404. Rebuild the file before linking it. ' : '';
  const timing = handoff ? 'This is the last planned turn in this chat. If work remains,'
    : scheduled ? 'A scheduled checkpoint is due in this reply. Please'
    : feedback ? 'Please' : 'When updating the deliverable or requesting a new chat,';
  return `${feedback}${timing} create a fresh downloadable checkpoint of the current work and link it directly in this reply. ${checkpointNamingRule(checkpoint)}`;
}

export function loopPrompt(prompt, marker, iteration = 1, custom = [], checkpoint = '') {
  const task = iteration === 1 ? prompt : 'Continue the original task using the plan and results already recorded in this conversation.';
  const instructions = `${task}\n\n[Completion protocol]\nWork through the task in order and build on completed work. If work remains after this turn, report what you finished and what comes next. Only when the entire original task is complete, append this exact marker as the final standalone line, in plain text without Markdown formatting: ${marker}\nIf any work remains, omit the marker.`;
  const protocol = checkpoint ? `${instructions}\n\n[Loop checkpoint]\n${checkpoint}` : instructions;
  if (!custom.length) return protocol;
  return `${protocol}\n\n[Additional Loop signals]\nUse an exact marker on its own unformatted line only when its condition holds.\n${custom.map(rule => `${rule.instruction} Marker: ${rule.marker}`).join('\n')}`;
}

function answerSignals(answer) {
  const lines = String(answer || '').replace(/(?:\r?\n)+$/, '').split(/\r?\n/);
  const standalone = new Set();
  let fence = '';
  for (const line of lines) {
    const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (match) {
      const [, delimiter, rest] = match;
      if (!fence) fence = delimiter;
      else if (delimiter[0] === fence[0] && delimiter.length >= fence.length && !rest.trim()) fence = '';
    } else if (!fence) {
      standalone.add(line);
    }
  }
  return { standalone, finalLine: fence ? '' : lines.at(-1) };
}

export function hasCompletionMarker(answer, marker) {
  if (!marker) return false;
  // Preserve the whitespace rule used by the original completion protocol.
  const { standalone, finalLine } = answerSignals(String(answer || '').trimEnd());
  return finalLine === marker && standalone.has(marker);
}

function matchedSignal(answer, custom) {
  const { standalone } = answerSignals(answer);
  return custom.find(signal => standalone.has(signal.marker));
}

export function loopCompletesTask(answer, completion, custom = []) {
  return hasCompletionMarker(answer, completion) || matchedSignal(answer, custom)?.action === 'complete';
}

export function evaluateLoopTurn({ policy, signals, turn, answer, iteration, errors, noProgress, rollovers, completedTurnsInChat }) {
  const errorCode = turn.error?.code || '';
  const decision = (rule, action, reason) => ({ rule, action, reason, ...(errorCode ? { errorCode } : {}) });
  let selected;
  if (['cancelled', 'interrupted'].includes(turn.status)) return decision('Cancellation', 'stopped', turn.error?.message || turn.status);
  if (turn.status === 'failed' && errorCode === CONVERSATION_LIMIT) {
    selected = decision('Conversation length limit', policy.contextLimitAction === 'rollover' ? 'rollover' : 'blocked',
      turn.error?.message || 'ChatGPT reached the conversation length limit');
  } else if (turn.status === 'failed' && errorCode === 'CLIENT_SELECTION_REQUIRED') {
    return decision('Browser tab required', 'failed', 'Choose a ChatGPT tab to retry this Loop.');
  } else if (turn.status === 'failed' && ['ATTACHMENT_UPLOAD_FAILED', 'ATTACHMENT_UPLOAD_UNCONFIRMED', 'ATTACHMENTS_MISSING_BEFORE_SUBMIT'].includes(errorCode)) {
    return decision(errorCode === 'ATTACHMENTS_MISSING_BEFORE_SUBMIT' ? 'Attachment verification' : 'Attachment upload', 'failed', turn.error.message);
  } else if (turn.status !== 'completed') {
    if (turn.error?.delivery !== 'proved_not_started') {
      return decision('Turn failure', 'failed', turn.error?.message || turn.status);
    }
    if (errors >= policy.maxErrors) return decision('Consecutive error limit', 'failed', turn.error.message || 'Consecutive error limit reached');
    selected = decision('Proved-unsent turn', 'retry', turn.error.message || 'Retry after verified non-delivery');
  } else if (hasCompletionMarker(answer, signals.completion)) {
    return decision('Task completed', 'complete', 'Completion marker received');
  } else {
    const rule = matchedSignal(answer, signals.custom);
    if (rule) selected = decision(rule.name, rule.action, `Signal received: ${rule.name}`);
  }
  if (selected && ['complete', 'blocked'].includes(selected.action)) return selected;
  return evaluateLoopAdmission({ policy, iteration, noProgress, rollovers, completedTurnsInChat, turnStatus: turn.status, errorCode }, selected);
}

export function evaluateLoopAdmission({ policy, iteration, noProgress, rollovers, completedTurnsInChat, turnStatus, errorCode }, selected) {
  const decision = (rule, action, reason) => ({ rule, action, reason, ...(errorCode ? { errorCode } : {}) });
  if (policy.maxIterations > 0 && iteration >= policy.maxIterations) return decision('Iteration limit', 'limit', 'Iteration limit reached');
  const { maxTurnsPerChat } = policy.rollover;
  if (turnStatus === 'completed' && selected?.action !== 'rollover'
    && maxTurnsPerChat > 0 && completedTurnsInChat >= maxTurnsPerChat) {
    selected = {
      ...decision('Turns per chat', 'rollover', `Reached the ${maxTurnsPerChat}-turn limit for this chat`),
      beforeChatLimit: selected ?? null,
      ...(selected?.action === 'checkpoint' && policy.rollover.checkpoint === 'none' ? { saveCheckpoint: true } : {}),
    };
  }
  if (selected?.action === 'rollover' && !policy.rollover.unlimited && rollovers >= policy.rollover.max) {
    return decision('Rollover limit', 'blocked', 'Rollover limit reached');
  }
  if (turnStatus === 'completed' && policy.maxNoProgress && noProgress >= policy.maxNoProgress) {
    return decision('No-progress limit', 'blocked', 'No new verified deliverable within the configured turn limit');
  }
  return selected || decision('Continue', 'continue', 'Continue in the verified conversation');
}

export function editLoopSettings(policy, limits, instruction) {
  if (limits != null && (typeof limits !== 'object' || Array.isArray(limits))) throw new Error('Loop limits must be an object');
  const { maxIterations, maxTurnsPerChat, maxRollovers, unlimitedRollovers } = limits ?? {};
  if (unlimitedRollovers !== undefined && typeof unlimitedRollovers !== 'boolean') throw new Error('Invalid new-chat limit mode');
  const rollover = {
    ...policy.rollover,
    max: integer(maxRollovers, policy.rollover.max, 0, 5, 'Rollover limit'),
    maxTurnsPerChat: integer(maxTurnsPerChat, policy.rollover.maxTurnsPerChat, 0, 500, 'Turns per chat'),
    unlimited: unlimitedRollovers ?? policy.rollover.unlimited,
  };
  const nextPolicy = { ...policy, maxIterations: integer(maxIterations, policy.maxIterations, 0, 500, 'Loop limit'), rollover };
  const changes = {};
  if (nextPolicy.maxIterations !== policy.maxIterations) changes.maxIterations = nextPolicy.maxIterations;
  if (rollover.maxTurnsPerChat !== policy.rollover.maxTurnsPerChat) changes.maxTurnsPerChat = rollover.maxTurnsPerChat;
  if (rollover.max !== policy.rollover.max || rollover.unlimited !== policy.rollover.unlimited) {
    changes.maxRollovers = rollover.unlimited ? 'unlimited' : rollover.max;
  }
  if (instruction === undefined || instruction === null) return { policy: nextPolicy, changes, instruction };
  return { policy: nextPolicy, changes, instruction: {
    text: shortText(instruction.text, 4000, 'Continuation instruction'),
    scope: choice(instruction.scope, ['next', 'remaining'], 'next', 'continuation instruction scope'),
  } };
}

export function loopDeadline(policy, startedAt) {
  return policy.maxMinutes ? startedAt + policy.maxMinutes * MINUTE : 0;
}
