import { config } from '../../config.js';
import { browserLaunchMetadataFromUrl, isChatGptLibraryUrl, safeChatGptUrl } from '../../browserLaunch.js';
import { makeRequestId } from '../../protocol.js';
import {
  busyClientLabel,
  clientDisplayLabel,
  clientMatchesSession,
  makeClientSelectionError,
  normalizeConversationId,
} from '../clientSelection.js';
import { makeEvent } from '../requestState.js';
import { BrowserTabCoordinator } from './browserTabCoordinator.js';
import { isRequestRuntimeFinished } from './requestRuntimeProjection.js';

function assertLoopTarget(client, binding) {
  if (!binding) return;
  const unavailable = message => binding.launchToken ? new Error(message) : makeClientSelectionError(message);
  if (!client?.ready || client.id !== binding.sourceClientId || client.quarantined
    || client.compatible === false || client.compatibility?.compatible === false) {
    throw unavailable('The exact Loop tab is unavailable');
  }
  if (binding.sessionId && !clientMatchesSession(client, binding.sessionId)) {
    throw unavailable('The Loop source tab changed conversations');
  }
  if (binding.launchToken) {
    const token = client.launchToken || browserLaunchMetadataFromUrl(client.url).launchToken;
    const url = new URL(safeChatGptUrl(client.url));
    const sessionId = String(client.session?.id || '');
    if (client.browserTabId !== binding.browserTabId || token !== binding.launchToken || url.pathname !== '/'
      || (sessionId && sessionId !== 'new' && !/^WEB:/i.test(sessionId))) {
      throw new Error('The newly opened Loop tab no longer matches its launch identity and empty ChatGPT composer');
    }
  }
}

/**
 * Owns prompt-tab selection, automatic tab creation, browser-control routing,
 * and extension reload/reconnect waits. It does not own request lifecycle state;
 * request-visible decisions are emitted through the injected lifecycle.
 */
export class BrowserClientCoordinator {
  constructor({ hub, pending, lifecycle, runtimeOptions, sendCommand, releaseCoordinator = null, recoverStaleLease = null }) {
    this.hub = hub;
    this.pending = pending;
    this.lifecycle = lifecycle;
    this.runtimeOptions = runtimeOptions;
    this.sendCommand = sendCommand;
    this.releaseCoordinator = releaseCoordinator;
    this.recoverStaleLease = recoverStaleLease;
    this.tabs = new BrowserTabCoordinator({
      hub,
      runtimeOptions,
      sendCommand,
      rankClients: (clients) => this.rankPromptClients(clients),
    });
  }

canAutoOpenPromptTab(options = {}) {
  if (typeof options.autoOpenTab === 'boolean') return options.autoOpenTab;
  return Boolean(this.runtimeOptions.autoOpenTab);
}

activeRequestCandidates() {
  return Array.from(this.hub.clients || [])
    .filter((client) => client?.ready && client.compatible !== false && client.compatibility?.compatible !== false && client.activeRequest?.requestId)
    .map((client) => ({
      clientId: client.id,
      client,
      activeRequest: client.activeRequest,
      selected: Boolean(client.selected),
    }));
}

findActiveRequest(options = {}) {
  return this.resolveResumeTarget(options, { throwOnMissing: false });
}

pendingUsesClient(clientId = '', excludeRequestId = '') {
  const id = String(clientId || '');
  if (!id) return false;
  return Array.from(this.pending.values()).some((state) => !isRequestRuntimeFinished(state)
    && state.requestId !== excludeRequestId
    && (state.clientId === id || state.reservedClientId === id));
}

isPromptClientIdle(client = {}, excludeRequestId = '') {
  if (!client?.ready && client.ready !== undefined) return false;
  if (client.compatible === false || client.compatibility?.compatible === false) return false;
  if (isChatGptLibraryUrl(client.url)) return false;
  if (client.quarantined) return false;
  if (client.activeRequest?.requestId) return false;
  if (this.releaseCoordinator?.isReleasePending?.(client.id)) return false;
  if (this.pendingUsesClient(client.id, excludeRequestId)) return false;
  return true;
}

rankPromptClients(clients = []) {
  return clients.slice().sort((a, b) => {
    const selectedScore = Number(Boolean(b.selected)) - Number(Boolean(a.selected));
    if (selectedScore) return selectedScore;
    const focusedScore = Number(Boolean(b.focused)) - Number(Boolean(a.focused));
    if (focusedScore) return focusedScore;
    const visibleScore = Number(b.visibilityState === 'visible') - Number(a.visibilityState === 'visible');
    if (visibleScore) return visibleScore;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

async confirmPromptClient(state, client, details = {}) {
  const confirm = details.options?.confirmClientSelection;
  const sessionId = normalizeConversationId(details.sessionId || '');
  const message = details.message || `Use available ChatGPT tab ${clientDisplayLabel(client)}${sessionId ? ` and switch it to session ${sessionId}` : ''}? [y/N] `;
  this.lifecycle.emitRequestEvent(state, makeEvent('client.selection.confirmation_required', {
    requestId: state.requestId,
    clientId: client.id,
    sessionId: sessionId || undefined,
    reason: details.reason || 'idle_fallback',
    message,
  }));
  if (typeof confirm !== 'function') {
    throw makeClientSelectionError(`${message}\nRun /tab list and /tab <clientId>, or retry from interactive mode to confirm this tab.`, [client]);
  }
  const accepted = await confirm({ message, client, sessionId, reason: details.reason || 'idle_fallback' });
  if (!accepted) throw makeClientSelectionError('No ChatGPT tab selected for this request.', [client]);
  return client;
}

autoOpenPromptEnabled(chatOptions = {}, options = {}) {
  if (typeof options.autoOpenTab === 'boolean') return options.autoOpenTab;
  if (typeof chatOptions.autoOpenTab === 'boolean') return chatOptions.autoOpenTab;
  return Boolean(this.runtimeOptions.autoOpenTab);
}

promptTargetUrl(chatOptions = {}) {
  const sessionId = !chatOptions.newSession ? normalizeConversationId(chatOptions.sessionId || '') : '';
  return sessionId
    ? `https://chatgpt.com/c/${encodeURIComponent(sessionId)}`
    : 'https://chatgpt.com/';
}

async autoOpenPromptClient(state, chatOptions = {}, options = {}, reason = 'no_prompt_client') {
  const timeoutMs = Math.max(5_000, Number(options.autoOpenTabTimeoutMs) || this.runtimeOptions.autoOpenTabTimeoutMs);
  const launchToken = `bridge-auto-${makeRequestId()}`;
  const url = this.promptTargetUrl(chatOptions);
  this.lifecycle.emitRequestEvent(state, makeEvent('client.auto_open.requested', {
    requestId: state.requestId,
    reason,
    url,
    launchToken,
  }));
  try {
    const opened = await this.openBrowserTab({
      url,
      active: options.autoOpenTabActive !== false,
      launchToken,
      timeoutMs,
      bootstrapWaitMs: Number(options.autoOpenTabBootstrapWaitMs ?? this.runtimeOptions.autoOpenTabBootstrapWaitMs),
      allowSystemFallback: true,
      signal: state.dispatchAbort?.signal || options.signal,
    });
    const client = opened.client;
    if (!client?.id || !this.isPromptClientIdle(client, state.requestId)) {
      throw new Error(`Auto-opened ChatGPT tab is not idle: ${client?.id || 'unknown client'}`);
    }
    this.lifecycle.emitRequestEvent(state, makeEvent('client.auto_open.completed', {
      requestId: state.requestId,
      reason,
      clientId: client.id,
      launchToken,
      openedBy: opened.openedBy || 'extension',
      sourceClientId: opened.sourceClientId || '',
      url: client.url || url,
    }));
    return this.#reservePromptTarget(state, {
      client,
      reason: opened.openedBy === 'system' ? 'auto_opened_system_tab' : 'auto_opened_extension_tab',
      sessionSwitch: false,
      autoOpened: true,
      launchToken,
    });
  } catch (err) {
    this.lifecycle.emitRequestEvent(state, makeEvent('client.auto_open.failed', {
      requestId: state.requestId,
      reason,
      url,
      launchToken,
      message: err.message || String(err),
    }));
    throw new Error(`Could not automatically open a ChatGPT tab: ${err.message || String(err)}`);
  }
}

#reservePromptTarget(state, target) {
  const client = target?.client;
  if (!client?.id || !this.isPromptClientIdle(client, state?.requestId || '')) {
    throw new Error(`Browser extension client ${client?.id || 'unknown'} became busy before the prompt could be reserved.`);
  }
  state.reservedClientId = client.id;
  return target;
}

async #recoverPromptClient(state, client, sessionId, allowSessionSwitch) {
  const active = client.activeRequest;
  const result = await this.recoverStaleLease({
    clientId: client.id,
    requestId: active.requestId,
    leaseId: active.leaseId,
    ownerServerInstanceId: active.ownerServerInstanceId,
    responseEpoch: active.responseEpoch,
  });
  if (result.status === 'rejected') return null;
  if (result.status !== 'confirmed') {
    throw new Error(`Browser tab ${client.id} did not confirm release of request ${active.requestId}.`);
  }

  const current = Array.from(this.hub.clients || []).find((candidate) => candidate.id === client.id);
  const sessionSwitch = Boolean(sessionId && !clientMatchesSession(current || {}, sessionId));
  if (current && sessionSwitch && !allowSessionSwitch) {
    throw new Error(`Browser tab ${client.id} changed conversation while releasing request ${active.requestId}.`);
  }
  return this.#reservePromptTarget(state, { client: current, reason: 'stale_lease_released', sessionSwitch });
}

async resolvePromptClient(state, chatOptions = {}, options = {}) {
  const explicitClientId = String(options.sourceClientId || options.clientId || chatOptions.sourceClientId || chatOptions.clientId || '').trim();
  if (chatOptions.freshTab) {
    if (explicitClientId) throw new Error('freshTab cannot be combined with sourceClientId/clientId');
    if (normalizeConversationId(chatOptions.sessionId || '')) throw new Error('freshTab cannot be combined with sessionId');
    const target = await this.autoOpenPromptClient(
      state,
      { ...chatOptions, newSession: true, sessionId: '' },
      { ...options, autoOpenTab: true },
      'explicit_fresh_tab',
    );
    const rawUrl = String(target.client?.url || '');
    let existingConversation = false;
    try { existingConversation = new URL(rawUrl).pathname.startsWith('/c/'); } catch {}
    const sessionId = String(target.client?.session?.id || '').trim();
    if (existingConversation || (sessionId && !/^new$/i.test(sessionId) && !/^web:/i.test(sessionId))) {
      throw new Error('Bridge opened a fresh tab, but it resolved to an existing ChatGPT conversation');
    }
    return { ...target, reason: 'explicit_fresh_tab', sessionSwitch: false };
  }
  const allClients = Array.from(this.hub.clients || []).filter((client) =>
    client?.id && client.ready !== false && !isChatGptLibraryUrl(client.url));
  const incompatibleClients = allClients.filter((client) => client.compatible === false || client.compatibility?.compatible === false);
  const clients = allClients.filter((client) => client.compatible !== false && client.compatibility?.compatible !== false);
  const idleClients = clients.filter((client) => this.isPromptClientIdle(client, state.requestId));
  const desiredSessionId = !chatOptions.newSession ? normalizeConversationId(chatOptions.sessionId || '') : '';
  const autoOpenEnabled = this.autoOpenPromptEnabled(chatOptions, options);
  const sessionClients = desiredSessionId ? clients.filter((client) => clientMatchesSession(client, desiredSessionId)) : [];
  const explicitClient = explicitClientId ? clients.find((client) => client.id === explicitClientId) : null;
  if (explicitClientId && !explicitClient) {
    const message = `Browser extension client not found or not ready: ${explicitClientId}`;
    throw options.loopBinding && !options.loopBinding.launchToken ? makeClientSelectionError(message) : new Error(message);
  }
  assertLoopTarget(explicitClient, options.loopBinding);

  const releaseTargets = explicitClient ? [explicitClient] : desiredSessionId ? sessionClients : clients;
  const releasePendingClients = releaseTargets.filter((client) => this.releaseCoordinator?.isReleasePending?.(client.id));
  if (releasePendingClients.length === 1 && !releaseTargets.some((client) => idleClients.includes(client)) && !options.releaseBarrierWaited) {
    const [client] = releasePendingClients;
    this.lifecycle.emitRequestEvent(state, makeEvent('client.release.wait_started', { requestId: state.requestId, clientId: client.id }));
    await this.releaseCoordinator.waitForReleaseBarrier(client.id, Number(options.releaseTimeoutMs) || 10_500);
    this.lifecycle.emitRequestEvent(state, makeEvent('client.release.wait_completed', { requestId: state.requestId, clientId: client.id }));
    return await this.resolvePromptClient(state, chatOptions, { ...options, releaseBarrierWaited: true });
  }

  const recoveryTarget = explicitClient || (sessionClients.length === 1 ? sessionClients[0] : null);
  if (recoveryTarget?.activeRequest?.requestId && this.recoverStaleLease && !options.staleLeaseRecoveryAttempted) {
    const allowSessionSwitch = Boolean(explicitClient && desiredSessionId && !sessionClients.includes(explicitClient));
    const recovered = await this.#recoverPromptClient(state, recoveryTarget, desiredSessionId, allowSessionSwitch);
    if (recovered) return recovered;
    return await this.resolvePromptClient(state, chatOptions, { ...options, staleLeaseRecoveryAttempted: true });
  }

  if (explicitClient) {
    const client = explicitClient;
    if (client.quarantined) {
      const error = new Error(`Browser tab ${client.id} is quarantined: ${client.quarantineReason || 'request release was not confirmed'}`);
      error.code = 'BROWSER_TAB_QUARANTINED';
      throw error;
    }
    if (!this.isPromptClientIdle(client, state.requestId)) throw new Error(`Browser extension client ${explicitClientId} is busy with ${client.activeRequest?.requestId || 'another local request'}.`);
    return this.#reservePromptTarget(state, { client, reason: 'explicit_client', sessionSwitch: Boolean(desiredSessionId && !clientMatchesSession(client, desiredSessionId)) });
  }

  if (desiredSessionId) {
    const exactIdle = this.rankPromptClients(sessionClients.filter((client) => idleClients.includes(client)));
    if (exactIdle.length === 1) return this.#reservePromptTarget(state, { client: exactIdle[0], reason: 'session_match', sessionSwitch: false });
    if (exactIdle.length > 1) {
      const selected = exactIdle.find((client) => client.selected) || exactIdle.find((client) => client.focused) || null;
      if (selected) return this.#reservePromptTarget(state, { client: selected, reason: selected.selected ? 'selected_session_match' : 'focused_session_match', sessionSwitch: false });
      throw makeClientSelectionError(`Multiple idle ChatGPT tabs already have session ${desiredSessionId}. Use /tab <clientId>.`, exactIdle);
    }

    if (autoOpenEnabled && sessionClients.length) {
      const busy = sessionClients.map((client) => busyClientLabel(client, this.hub.serverInstanceId)).join(', ');
      throw new Error(`Session ${desiredSessionId} is open, but its tab is busy (${busy}). Wait for the active request or use /resume in the CLI, since auto-open will not duplicate an actively used conversation.`);
    }
    if (!clients.length && incompatibleClients.length) {
      const details = incompatibleClients.map((client) => `${client.id}: ${client.compatibility?.message || 'extension update required'}`).join('; ');
      throw new Error(`Connected browser extension is incompatible. ${details}`);
    }
    if (autoOpenEnabled) return await this.autoOpenPromptClient(state, chatOptions, options, 'requested_session_not_connected');

    const selectedIdle = idleClients.find((client) => client.selected);
    if (selectedIdle) {
      const client = await this.confirmPromptClient(state, selectedIdle, {
        options,
        sessionId: desiredSessionId,
        reason: 'selected_idle_session_switch',
        message: `Selected tab ${clientDisplayLabel(selectedIdle)} is not on session ${desiredSessionId}. Switch this idle tab before sending? [y/N] `,
      });
      return this.#reservePromptTarget(state, { client, reason: 'confirmed_selected_session_switch', sessionSwitch: true });
    }

    const fallbackIdle = this.rankPromptClients(idleClients);
    if (fallbackIdle.length === 1) {
      const client = await this.confirmPromptClient(state, fallbackIdle[0], {
        options,
        sessionId: desiredSessionId,
        reason: 'idle_session_switch',
        message: `No connected tab is currently on session ${desiredSessionId}. Use available idle tab ${clientDisplayLabel(fallbackIdle[0])} and switch it before sending? [y/N] `,
      });
      return this.#reservePromptTarget(state, { client, reason: 'confirmed_idle_session_switch', sessionSwitch: true });
    }
    if (fallbackIdle.length > 1) {
      throw makeClientSelectionError(`No connected tab is currently on session ${desiredSessionId}, and multiple idle tabs are available. Use /tab list and /tab <clientId>.`, fallbackIdle);
    }
    if (sessionClients.length) {
      const busy = sessionClients.map((client) => busyClientLabel(client, this.hub.serverInstanceId)).join(', ');
      throw new Error(`Session ${desiredSessionId} is open, but its tab is busy (${busy}). Wait for the active request, use /resume in the CLI, or select an idle tab.`);
    }

  }

  const activeReference = this.hub.activeClient;
  const active = clients.find((client) => client.id === activeReference?.id) || activeReference;
  if (active && this.isPromptClientIdle(active, state.requestId)) return this.#reservePromptTarget(state, { client: active, reason: active.selected ? 'selected_client' : 'active_client', sessionSwitch: false });

  const rankedIdle = this.rankPromptClients(idleClients);
  if (rankedIdle.length === 1 && clients.length === 1) return this.#reservePromptTarget(state, { client: rankedIdle[0], reason: 'single_client', sessionSwitch: false });
  if (!clients.length && incompatibleClients.length) {
    const details = incompatibleClients.map((client) => `${client.id}: ${client.compatibility?.message || 'extension update required'}`).join('; ');
    throw new Error(`Connected browser extension is incompatible. ${details}`);
  }
  if (autoOpenEnabled && (rankedIdle.length !== 1 || clients.length !== 1)) {
    const reason = rankedIdle.length > 1
      ? 'multiple_unselected_idle_tabs'
      : rankedIdle.length === 1
        ? 'unselected_idle_tab'
        : clients.length
          ? 'all_connected_tabs_busy'
          : 'no_connected_tabs';
    return await this.autoOpenPromptClient(state, chatOptions, options, reason);
  }
  if (rankedIdle.length === 1) {
    const client = await this.confirmPromptClient(state, rankedIdle[0], {
      options,
      reason: 'idle_fallback',
      message: `No ChatGPT tab is selected. Use available idle tab ${clientDisplayLabel(rankedIdle[0])}? [y/N] `,
    });
    return this.#reservePromptTarget(state, { client, reason: 'confirmed_idle_fallback', sessionSwitch: false });
  }
  if (rankedIdle.length > 1) {
    throw makeClientSelectionError('Multiple idle ChatGPT tabs are connected. Use /tab list and /tab <clientId>.', rankedIdle);
  }

  const busy = clients.filter((client) => !this.isPromptClientIdle(client, state.requestId));
  if (busy.length) {
    const details = busy.map((client) => busyClientLabel(client, this.hub.serverInstanceId)).join(', ');
    throw new Error(`No idle ChatGPT tab is available. Busy tabs: ${details}. Wait for the current request, use /resume, or open another ChatGPT tab.`);
  }
  if (incompatibleClients.length) {
    const details = incompatibleClients.map((client) => `${client.id}: ${client.compatibility?.message || 'extension update required'}`).join('; ');
    throw new Error(`Connected browser extension is incompatible. ${details}`);
  }
  throw new Error('No browser extension client connected. Open ChatGPT with the ChatGPT Bridge extension enabled.');
}

sendPromptToClient(client, payload, options = {}) {
  if (!client?.id) throw new Error('No idle browser extension client was resolved for this prompt.');
  if (options.loopBinding) {
    const latest = Array.from(this.hub.clients || []).find(candidate => candidate.id === client.id);
    assertLoopTarget(latest, options.loopBinding);
  }
  if (typeof this.hub.sendToClientWithDelivery === 'function') {
    return this.hub.sendToClientWithDelivery(client.id, payload, { ...options, timeoutMs: config.promptDeliveryTimeoutMs });
  }
  if (typeof this.hub.sendToClient === 'function') {
    const sentClient = this.hub.sendToClient(client.id, payload);
    return { client: sentClient && typeof sentClient === 'object' ? sentClient : client, delivered: Promise.resolve({ clientId: client.id, deliveredAt: Date.now() }) };
  }
  throw new Error(`Browser extension transport cannot send directly to resolved client ${client.id}.`);
}

resolveResumeTarget(options = {}, { throwOnMissing = true } = {}) {
  const sourceClientId = String(options.sourceClientId || options.clientId || '').trim();
  const expectedRequestId = String(options.expectedRequestId || '').trim();
  const preferredRequestId = String(options.preferredRequestId || '').trim();
  const clients = Array.from(this.hub.clients || []).filter((client) => !client.quarantined && client.compatible !== false && client.compatibility?.compatible !== false);
  const candidates = clients
    .filter((client) => client?.ready && client.activeRequest?.requestId)
    .map((client) => ({ clientId: client.id, client, activeRequest: client.activeRequest, selected: Boolean(client.selected) }));

  const fail = (message) => {
    if (!throwOnMissing) return null;
    throw new Error(message);
  };

  if (sourceClientId) {
    const client = clients.find((candidate) => candidate.id === sourceClientId && candidate.ready);
    if (!client) return fail(`Browser extension client not found or not ready: ${sourceClientId}`);
    if (!client.activeRequest?.requestId) return fail(`Browser extension client ${sourceClientId} has no active ChatGPT prompt to resume.`);
    if (expectedRequestId && client.activeRequest.requestId !== expectedRequestId) {
      return fail(`Client ${sourceClientId} is running ${client.activeRequest.requestId}, not ${expectedRequestId}.`);
    }
    return { clientId: client.id, client, activeRequest: client.activeRequest, selected: Boolean(client.selected) };
  }

  if (expectedRequestId) {
    const matches = candidates.filter((candidate) => candidate.activeRequest.requestId === expectedRequestId);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return fail(`Multiple browser extension clients report active prompt ${expectedRequestId}; select one with /tab <clientId>.`);
    return fail(`No connected ChatGPT tab reports active prompt ${expectedRequestId}.`);
  }

  if (preferredRequestId) {
    const preferred = candidates.filter((candidate) => candidate.activeRequest.requestId === preferredRequestId);
    if (preferred.length === 1) return preferred[0];
    if (preferred.length > 1) return fail(`Multiple browser extension clients report active prompt ${preferredRequestId}; select one with /tab <clientId>.`);
  }

  const activeId = this.hub.activeClient?.id;
  const active = candidates.find(candidate => candidate.clientId === activeId);
  if (active) return { ...active, selected: true };

  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1) {
    const list = candidates.map((candidate) => `${candidate.clientId}:${candidate.activeRequest.requestId}`).join(', ');
    return fail(`Multiple ChatGPT prompts are running (${list}). Select the source tab with /tab <clientId> or use /resume after closing other running prompts.`);
  }

  return fail('No active ChatGPT prompt is running in any connected tab.');
}

browserControlClients() { return this.tabs.browserControlClients(); }

browserControlClient(options = {}) { return this.tabs.browserControlClient(options); }

waitForBrowserClient(predicate, timeoutMs = 20_000) { return this.tabs.waitForBrowserClient(predicate, timeoutMs); }

waitForBrowserControlClient(timeoutMs = 0) { return this.tabs.waitForBrowserControlClient(timeoutMs); }

openSystemBrowserTab(options = {}) { return this.tabs.openSystemBrowserTab(options); }

openBrowserTab(options = {}) { return this.tabs.openBrowserTab(options); }

closeBrowserTab(options = {}) { return this.tabs.closeBrowserTab(options); }

async closeOwnedBrowserTab(options = {}) {
  const sourceClientId = String(options.sourceClientId || options.clientId || '').trim();
  const tabId = Number(options.tabId);
  const expectedLaunchToken = String(options.expectedLaunchToken || '').trim();
  if (!sourceClientId) throw new Error('sourceClientId is required to close an owned browser tab safely');
  if (!Number.isInteger(tabId)) throw new Error('tabId is required to close an owned browser tab safely');
  if (!expectedLaunchToken) throw new Error('expectedLaunchToken is required to close an owned browser tab safely');
  const timeoutMs = Number(options.timeoutMs) || 10_000;
  return await this.sendCommand('browser.tab.close-owned', {
    tabId, expectedLaunchToken, timeoutMs,
  }, { sourceClientId, timeoutMs });
}

reloadExtension(options = {}) { return this.tabs.reloadExtension(options); }

}
