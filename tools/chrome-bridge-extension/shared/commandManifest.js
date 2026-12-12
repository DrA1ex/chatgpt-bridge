(() => {
  'use strict';

  const CommandMode = Object.freeze({
    RESULT: 'result',
    EFFECT: 'effect',
    RELEASE: 'release',
  });
  const CommandScope = Object.freeze({
    STANDALONE: 'standalone',
    REQUEST: 'request',
    EITHER: 'either',
  });
  const CommandOperation = Object.freeze({
    READ: 'read',
    WRITE: 'write',
    CONTROL: 'control',
    MAINTENANCE: 'maintenance',
  });
  const CommandReloadRecovery = Object.freeze({
    SAFE_REPEAT: 'safe_repeat',
    BROWSER_EFFECT: 'browser_effect',
    LEASE_BARRIER: 'lease_barrier',
    TARGET_COMMAND: 'target_command',
    OBSERVATION: 'observation',
    DOWNLOAD_CAPTURE: 'download_capture',
    CONTENT_EPOCH: 'content_epoch',
    MAINTENANCE_EPOCH: 'maintenance_epoch',
    TYPED_UNCERTAINTY: 'typed_uncertainty',
    READ_PROBE: 'read_probe',
  });
  const RELOAD_RECOVERY_VALUES = new Set(Object.values(CommandReloadRecovery));

  function text(value) { return String(value ?? '').trim(); }
  function object(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : null; }
  function array(value) { return Array.isArray(value) ? value : null; }
  function issue(errors, condition, message) { if (!condition) errors.push(message); }
  function effectDescriptor(errors, payload, field = 'effect') {
    const descriptor = object(payload?.[field]);
    issue(errors, descriptor, `${field} descriptor is required`);
    if (!descriptor) return;
    issue(errors, text(descriptor.effectId), `${field}.effectId is required`);
    issue(errors, text(descriptor.kind), `${field}.kind is required`);
    issue(errors, text(descriptor.idempotencyKey), `${field}.idempotencyKey is required`);
    issue(errors, text(descriptor.preconditionsHash), `${field}.preconditionsHash is required`);
  }

  const validators = Object.freeze({
    none() { return []; },
    promptSend(payload) {
      const errors = [];
      const attachments = array(payload.attachments) || [];
      issue(errors, text(payload.message) || attachments.length > 0, 'prompt.send requires message or attachments');
      issue(errors, object(payload.executionPlan), 'prompt.send executionPlan is required');
      issue(errors, payload.executionStepOnly === true, 'prompt.send executionStepOnly must be true');
      return errors;
    },
    promptSteer(payload) {
      const errors = [];
      issue(errors, text(payload.message), 'prompt.steer message is required');
      effectDescriptor(errors, payload);
      return errors;
    },
    promptCancel(payload) {
      const errors = [];
      effectDescriptor(errors, payload);
      return errors;
    },
    commandCancel(payload) {
      const errors = [];
      issue(errors, text(payload.targetCommandId), 'command.cancel targetCommandId is required');
      return errors;
    },
    passivePrompt(payload) {
      const errors = [];
      issue(errors, text(payload.message), 'passive.prompt.submit message is required');
      return errors;
    },
    sessionSelect(payload) {
      const errors = [];
      issue(errors, text(payload.sessionId), 'sessions.select sessionId is required');
      return errors;
    },
    sessionDelete(payload) {
      const errors = [];
      issue(errors, text(payload.sessionId), 'sessions.delete sessionId is required');
      issue(errors, text(payload.expectedUrl), 'sessions.delete expectedUrl is required');
      return errors;
    },
    intelligence(payload) {
      const errors = [];
      const options = object(payload.options);
      issue(errors, options, 'intelligence.apply options are required');
      issue(errors, options && (text(options.model) || text(options.effort)), 'intelligence.apply requires model or effort');
      return errors;
    },
    artifactFetch(payload) {
      const errors = [];
      const artifact = object(payload.artifact);
      issue(errors, artifact, 'artifact.fetch artifact is required');
      issue(errors, artifact && (text(artifact.id) || text(artifact.url) || text(artifact.src) || text(artifact.downloadUrl)), 'artifact.fetch artifact identity is required');
      return errors;
    },
    artifactImageRead(payload) {
      const errors = validators.artifactFetch(payload);
      const artifact = object(payload.artifact) || {};
      issue(errors, artifact.kind === 'image', 'artifact.image.read requires an image');
      issue(errors, /^(?:https?:\/\/|blob:|data:image\/)/i.test(text(artifact.downloadUrl || artifact.url || artifact.src)),
        'artifact.image.read requires a direct image URL');
      return errors;
    },
    artifactHistoryRead(payload) {
      const artifact = object(payload.artifact) || {};
      const source = object(artifact.historySource) || {};
      const nativeId = /^[a-zA-Z0-9_-]{1,128}$/;
      const errors = [];
      issue(errors, text(artifact.id) && artifact.kind === 'file', 'artifact.history.read requires a file identity');
      issue(errors, nativeId.test(text(source.sessionId)) && nativeId.test(text(source.messageId)),
        'artifact.history.read requires a conversation and source message');
      issue(errors, text(artifact.name).length > 0 && text(artifact.name).length <= 255,
        'artifact.history.read requires a file name');
      if (Object.hasOwn(source, 'uploadIdentity')) {
        issue(errors, Object.hasOwn(source, 'attachmentIndex') && /^[a-f0-9]{64}$/.test(text(source.uploadIdentity)),
          'artifact.history.read upload identity is invalid');
      }
      if (Object.hasOwn(source, 'attachmentIndex')) {
        issue(errors, Number.isInteger(source.attachmentIndex) && source.attachmentIndex >= 0 && source.attachmentIndex < 100
          && !artifact.url && !artifact.src && !artifact.downloadUrl, 'artifact.history.read requires a user attachment index');
        issue(errors, artifact.size === undefined || (Number.isSafeInteger(artifact.size) && artifact.size >= 0),
          'artifact.history.read attachment size is invalid');
      } else {
        issue(errors, text(artifact.url).startsWith('sandbox:/mnt/data/'), 'artifact.history.read requires a sandbox file reference');
      }
      return errors;
    },
    recoverTurn(payload) {
      const errors = [];
      issue(errors, text(payload.turnKey), 'response.recover.turnKey turnKey is required');
      return errors;
    },
    regenerate(payload) {
      const errors = [];
      for (const field of ['sessionId', 'userMessageId', 'assistantMessageId']) {
        issue(errors, /^[a-zA-Z0-9_-]{1,128}$/.test(text(payload[field])), `response.regenerate requires ${field}`);
      }
      return errors;
    },
    editUserMessage(payload) {
      const errors = [];
      for (const field of ['sessionId', 'userMessageId']) {
        issue(errors, /^[a-zA-Z0-9_-]{1,128}$/.test(text(payload[field])), `user_message.edit requires ${field}`);
      }
      issue(errors, typeof payload.message === 'string' && payload.message.trim(), 'user_message.edit requires nonempty text');
      return errors;
    },
    conversationVersion(payload) {
      const errors = [];
      for (const field of ['sessionId', 'userMessageId']) {
        issue(errors, /^[a-zA-Z0-9_-]{1,128}$/.test(text(payload[field])), `conversation.version.read requires ${field}`);
      }
      issue(errors, Number.isSafeInteger(payload.index) && payload.index > 0, 'conversation.version.read requires a positive index');
      return errors;
    },
    libraryFile(payload) {
      const errors = [];
      issue(errors, /^libfile[_-][a-z0-9_-]{8,128}$/i.test(text(payload.libraryId)), 'library.file.resolve requires a Library file ID');
      issue(errors, /^[a-z0-9_-]{0,128}$/i.test(text(payload.accountId)), 'library.file.resolve account ID is invalid');
      return errors;
    },
    libraryFiles(payload) {
      const errors = [];
      issue(errors, typeof payload.query === 'string' && payload.query.length <= 256, 'library.files.list query is invalid');
      issue(errors, typeof payload.cursor === 'string' && payload.cursor.length <= 4096, 'library.files.list cursor is invalid');
      return errors;
    },
    effectReconcile(payload) {
      const errors = [];
      issue(errors, text(payload.effectId), 'request.effect.reconcile effectId is required');
      issue(errors, text(payload.effectType), 'request.effect.reconcile effectType is required');
      issue(errors, ['never', 'if_unconfirmed', 'always'].includes(text(payload.effectRetryPolicy)), 'request.effect.reconcile effectRetryPolicy is invalid');
      return errors;
    },
    requestRelease(payload) {
      const errors = [];
      if (Object.prototype.hasOwnProperty.call(payload, 'recoveryMode')) {
        issue(errors, payload.recoveryMode === 'stale_lease', 'request.release recoveryMode must be stale_lease');
      }
      return errors;
    },
  });

  function define(scope, mode, operation, retryPolicy, reconcile, validate = validators.none, options = {}) {
    const reloadRecovery = text(options.reloadRecovery);
    if (!RELOAD_RECOVERY_VALUES.has(reloadRecovery)) throw new Error(`Command reload recovery is invalid: ${reloadRecovery || '<missing>'}`);
    return Object.freeze({
      scope,
      mode,
      operation,
      retryPolicy,
      reconcile,
      reloadRecovery,
      allowDuringLease: options.allowDuringLease === true,
      validate,
    });
  }

  const recovery = (reloadRecovery, options = {}) => ({ ...options, reloadRecovery });

  const definitions = Object.freeze({
    'prompt.send': define(CommandScope.REQUEST, CommandMode.EFFECT, CommandOperation.WRITE, 'never', 'submitted_turn', validators.promptSend, recovery(CommandReloadRecovery.BROWSER_EFFECT)),
    'prompt.steer': define(CommandScope.REQUEST, CommandMode.EFFECT, CommandOperation.WRITE, 'never', 'submitted_turn', validators.promptSteer, recovery(CommandReloadRecovery.BROWSER_EFFECT)),
    'prompt.cancel': define(CommandScope.REQUEST, CommandMode.EFFECT, CommandOperation.WRITE, 'if_unconfirmed', 'generation_state', validators.promptCancel, recovery(CommandReloadRecovery.BROWSER_EFFECT)),
    'request.release': define(CommandScope.REQUEST, CommandMode.RELEASE, CommandOperation.CONTROL, 'always', 'lease_cleanup', validators.requestRelease, recovery(CommandReloadRecovery.LEASE_BARRIER)),
    'request.resume': define(CommandScope.REQUEST, CommandMode.RESULT, CommandOperation.READ, 'always', 'request_projection', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT)),
    'request.effect.reconcile': define(CommandScope.REQUEST, CommandMode.RESULT, CommandOperation.READ, 'always', 'effect_evidence', validators.effectReconcile, recovery(CommandReloadRecovery.SAFE_REPEAT)),
    'response.snapshot.request': define(CommandScope.REQUEST, CommandMode.RESULT, CommandOperation.READ, 'always', 'request_projection', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT)),

    'command.cancel': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.CONTROL, 'if_unconfirmed', 'target_command', validators.commandCancel, recovery(CommandReloadRecovery.TARGET_COMMAND, { allowDuringLease: true })),
    'passive.prompt.submit': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'submitted_turn', validators.passivePrompt, recovery(CommandReloadRecovery.OBSERVATION)),
    'sessions.list': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'current_sessions', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'sessions.new': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'conversation_identity', validators.none, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY)),
    'sessions.select': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'if_unconfirmed', 'conversation_identity', validators.sessionSelect, recovery(CommandReloadRecovery.OBSERVATION)),
    'sessions.delete': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'session_absence', validators.sessionDelete, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY)),
    'browser.tab.open': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'if_unconfirmed', 'tab_identity', validators.none, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY, { allowDuringLease: true })),
    'browser.tab.close': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'if_unconfirmed', 'tab_absent', validators.none, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY)),
    'browser.tab.close-owned': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'if_unconfirmed', 'tab_absent', validators.none, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY)),
    'browser.tab.reload': define(CommandScope.EITHER, CommandMode.RESULT, CommandOperation.WRITE, 'if_unconfirmed', 'content_epoch', validators.none, recovery(CommandReloadRecovery.CONTENT_EPOCH)),
    'browser.tab.identify': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.CONTROL, 'always', 'visual_indicator', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'debug.layout.capture': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'none', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'extension.reload': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.MAINTENANCE, 'never', 'background_epoch', validators.none, recovery(CommandReloadRecovery.MAINTENANCE_EPOCH)),
    'artifact.image.read': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'image_bytes', validators.artifactImageRead, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'artifact.history.read': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'history_file_bytes', validators.artifactHistoryRead, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'artifact.fetch': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'if_unconfirmed', 'download_capture', validators.artifactFetch, recovery(CommandReloadRecovery.DOWNLOAD_CAPTURE)),
    'library.file.resolve': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'library_file_metadata', validators.libraryFile, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'library.files.list': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'library_file_metadata', validators.libraryFiles, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'response.recover.latest': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'current_turns', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'response.recover.list': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'current_turns', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'response.recover.turnKey': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'current_turns', validators.recoverTurn, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'response.regenerate': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'new_answer_branch', validators.regenerate, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY)),
    'user_message.edit': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'edited_user_branch', validators.editUserMessage, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY)),
    'conversation.version.read': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'version_preview', validators.conversationVersion, recovery(CommandReloadRecovery.TYPED_UNCERTAINTY)),
    'models.list': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'current_selection', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'efforts.list': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.READ, 'always', 'current_selection', validators.none, recovery(CommandReloadRecovery.SAFE_REPEAT, { allowDuringLease: true })),
    'intelligence.apply': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'current_selection', validators.intelligence, recovery(CommandReloadRecovery.READ_PROBE)),
    'composer.attachments.clear': define(CommandScope.STANDALONE, CommandMode.RESULT, CommandOperation.WRITE, 'never', 'composer_attachments', validators.none, recovery(CommandReloadRecovery.READ_PROBE)),
  });

  function commandDefinition(type = '') { return definitions[text(type)] || null; }
  function commandTypes() { return Object.freeze(Object.keys(definitions)); }
  function validateCommandPayload(type, payload = {}, options = {}) {
    const errors = [];
    const normalizedType = text(type || payload?.type);
    const definition = commandDefinition(normalizedType);
    if (!definition) return Object.freeze({ valid: false, errors: Object.freeze([`unsupported command type: ${normalizedType || 'missing'}`]), definition: null });
    if (!object(payload)) errors.push(`${normalizedType} payload must be an object`);
    if (text(payload?.type) && text(payload.type) !== normalizedType) errors.push(`${normalizedType} payload.type mismatch`);
    const scope = options.requestScoped === true ? CommandScope.REQUEST : CommandScope.STANDALONE;
    if (definition.scope !== CommandScope.EITHER && definition.scope !== scope) errors.push(`${normalizedType} requires ${definition.scope} scope`);
    for (const validationError of definition.validate(payload || {})) errors.push(validationError);
    return Object.freeze({ valid: errors.length === 0, errors: Object.freeze(errors), definition });
  }

  const api = Object.freeze({
    CommandMode,
    CommandOperation,
    CommandReloadRecovery,
    CommandScope,
    definitions,
    commandDefinition,
    commandTypes,
    validateCommandPayload,
  });
  globalThis.ChatGptBridgeCommandManifest = api;
})();
