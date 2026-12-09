import { config } from '../config.js';
import { buildHelpText, normalizeCommand } from './commands.js';
import {
  downloadArtifact,
  listArtifacts,
  listFiles,
  openArtifact,
  printAttachments,
  printClients,
  printCurrentClient,
  printDebugEvents,
  printEfforts,
  printHealth,
  printModels,
  printSessions,
  resolveClientSelector,
  resolveFromList,
  resolveModelToken,
} from './controller.js';
import { bytes, shellSplit } from './format.js';
import {
  EFFORTS,
  EVENT_LEVELS,
  makeDefaultState,
} from './state.js';
import { INTERACTIVE_THEME_PROFILES, interactiveThemeProfile, isInteractiveThemeName } from './terlioThemes.js';
import { recoverLatestResponse } from './recovery.js';

function printHelp() {
  console.log(buildHelpText());
}

function interactiveTabLabel(bridge, client) {
  const clients = bridge.health().clients || [];
  const index = clients.findIndex((candidate) => candidate.id === client?.id);
  const prefix = index >= 0 ? `Tab ${index + 1}` : 'Selected tab';
  const title = String(client?.title || '').trim();
  return title ? `${prefix} · ${title}` : prefix;
}

async function identifyInteractiveTab(bridge, client) {
  if (!client?.id || typeof bridge.identifyBrowserTab !== 'function') return;
  try {
    await bridge.identifyBrowserTab(client.id, {
      label: interactiveTabLabel(bridge, client),
      durationMs: 8_000,
      timeoutMs: 5_000,
    });
  } catch (error) {
    console.log(`Tab selected, but visual identification failed: ${error?.message || error}`);
  }
}

export async function handleCommand(message, context) {
  message = normalizeCommand(message);
  const { bridge, fileStore, state } = context;
  const [command, ...tokens] = shellSplit(message);
  if (message === '/help') { printHelp(); return true; }

  if (message === '/connect') {
    console.log(`Setup page: ${config.publicBaseUrl}/setup`);
    console.log(`Server URL: ${config.publicBaseUrl}`);
    console.log(`Bridge token: ${config.bridgeToken}`);
    console.log('Open an actual ChatGPT chat, click the floating Bridge button, paste the token, and press Save & connect.');
    console.log(`Diagnostics: ${config.publicBaseUrl}/diagnostics`);
    return true;
  }
  if (message === '/status') { printHealth(bridge, state); return true; }

  if (command === '/tab') {
    const sub = tokens[0] || 'current';
    if (sub === 'list') { printClients(bridge); return true; }
    if (sub === 'current') {
      printCurrentClient(bridge);
      const health = bridge.health();
      const current = health.activeClient || health.clients.find((item) => item.selected) || null;
      if (current) await identifyInteractiveTab(bridge, current);
      return true;
    }
    if (sub === 'auto') {
      bridge.clearSelectedClient();
      state.sessionId = '';
      state.lastSessions = [];
      console.log('Client selection cleared. Auto-selection is used only when exactly one tab is connected.');
      return true;
    }
    if (sub === 'drop') {
      const selector = tokens.slice(1).join(' ').trim();
      if (!selector) { console.log('Usage: /tab drop <id|index>'); return true; }
      const target = resolveClientSelector(bridge, selector);
      const wasSelected = bridge.health().activeClient?.id === target.id;
      const dropped = bridge.dropClient(target.id);
      if (wasSelected) {
        state.sessionId = '';
        state.lastSessions = [];
      }
      console.log(`Dropped client locally: ${dropped.id}`);
      return true;
    }
    const selector = tokens.join(' ').trim();
    const target = resolveClientSelector(bridge, selector);
    const selected = bridge.selectClient(target.id);
    state.sessionId = '';
    state.lastSessions = [];
    console.log(`Selected client: ${selected.id}`);
    if (selected.url) console.log(selected.url);
    await identifyInteractiveTab(bridge, selected);
    return true;
  }

  if (message === '/reset') {
    Object.assign(state, makeDefaultState());
    console.log('Interactive state reset. Active ChatGPT tab was not modified.');
    return true;
  }

  if (command === '/theme') {
    const name = String(tokens[0] || '').trim().toLowerCase();
    if (!name) {
      const profile = interactiveThemeProfile(state.themeName);
      console.log(`Theme: ${profile.id} · ${profile.description}`);
      console.log('Usage: /theme list | /theme <name>');
      return true;
    }
    if (name === 'list') {
      console.log('Themes:');
      for (const profile of INTERACTIVE_THEME_PROFILES) {
        const active = profile.id === state.themeName ? '*' : ' ';
        console.log(` ${active} ${profile.id.padEnd(8)} ${profile.description}`);
      }
      return true;
    }
    if (!isInteractiveThemeName(name)) {
      console.log(`Unknown theme: ${name}`);
      console.log(`Available themes: ${INTERACTIVE_THEME_PROFILES.map((profile) => profile.id).join(', ')}`);
      return true;
    }
    state.themeName = name;
    const profile = interactiveThemeProfile(name);
    console.log(`Theme changed: ${profile.id} · ${profile.description}`);
    return true;
  }

  if (command === '/events') {
    const level = tokens[0];
    if (!level) console.log(`Events: ${state.eventLevel}`);
    else if (!EVENT_LEVELS.has(level)) console.log('Usage: /events quiet|normal|verbose');
    else { state.eventLevel = level; console.log(`Events: ${level}`); }
    return true;
  }

  if (message === '/session list') {
    state.lastSessions = await bridge.listSessions({ timeoutMs: 10_000 });
    printSessions(state);
    return true;
  }

  if (message === '/session current') {
    console.log(`Session: ${state.sessionId || bridge.health().activeClient?.session?.id || '(current tab)'}`);
    return true;
  }

  if (message === '/session new') {
    const result = await bridge.newSession();
    const session = result.session || result.current || null;
    state.sessionId = session?.id === 'new' ? '' : session?.id || '';
    state.lastSessions = result.sessions || (session ? [session] : []);
    console.log('Created new interactive session');
    console.log(`Session: ${session?.id || session?.title || '(unknown)'}`);
    if (session?.url) console.log(session.url);
    return true;
  }

  if (command === '/session') {
    const sub = tokens[0];
    const target = sub === 'select' ? tokens.slice(1).join(' ') : tokens.join(' ');
    if (!target) { console.log('Usage: /session select <id|index>'); return true; }
    if (!state.lastSessions.length && /^\d+$/.test(target)) state.lastSessions = await bridge.listSessions({ timeoutMs: 10_000 });
    const session = resolveFromList(target, state.lastSessions, 'session');
    const result = await bridge.selectSession(session.id);
    const selected = result.session || session;
    state.sessionId = selected.id || session.id;
    state.lastSessions = result.sessions || state.lastSessions;
    console.log(`Selected session: ${selected.title || selected.id}`);
    if (selected.url) console.log(selected.url);
    return true;
  }

  if (command === '/model') {
    if (tokens[0] === 'list') {
      const result = await bridge.listModels({ timeoutMs: 10_000 });
      state.lastModels = result.models || [];
      state.currentModel = String(result.current?.label || result.current?.value || result.current?.name || result.current?.id || '');
      printModels(state);
      return true;
    }
    if (tokens[0] === 'default' || tokens[0] === 'clear' || tokens[0] === 'auto') {
      state.model = '';
      console.log('Model reset to ChatGPT default');
      return true;
    }
    const modelName = resolveModelToken(tokens.join(' '), state.lastModels);
    if (!modelName) printModels(state);
    else { state.model = modelName; console.log(`Model set: ${state.model}`); }
    return true;
  }

  if (command === '/effort') {
    if (tokens[0] === 'list') {
      const result = await bridge.listEfforts({ timeoutMs: 10_000 });
      state.lastEfforts = result.efforts || [];
      state.currentEffort = String(result.current?.value || result.current?.id || result.current?.label || '').toLowerCase();
      printEfforts(state);
      return true;
    }
    if (tokens[0] === 'default' || tokens[0] === 'clear') {
      state.effort = '';
      console.log('Effort reset to ChatGPT default');
      return true;
    }
    const effort = resolveModelToken(tokens.join(' '), state.lastEfforts, { preferValue: true }).toLowerCase();
    if (!effort) printEfforts(state);
    else if (!EFFORTS.has(effort)) console.log('Usage: /effort auto|instant|low|medium|high|xhigh');
    else { state.effort = effort; console.log(`Effort set: ${state.effort}`); }
    return true;
  }

  if (command === '/recover') {
    const [arg = 'list'] = tokens;
    const index = Number(arg);
    if (tokens.length > 1 || (arg !== 'list' && (!/^\d+$/.test(arg) || !Number.isSafeInteger(index) || index < 1))) {
      console.log('Usage: /recover [list|n]');
      return true;
    }
    await recoverLatestResponse(context, { list: arg === 'list', index });
    return true;
  }

  if (command === '/file') {
    const sub = tokens[0] || 'list';
    if (sub === 'list') { printAttachments(state); return true; }
    if (sub === 'clear-ui') {
      const result = await bridge.clearComposerAttachments({ timeoutMs: 10_000 });
      console.log(`Composer attachments cleared: ${result.removed ?? 0}`);
      if (result.message) console.log(result.message);
      return true;
    }
    if (sub === 'clear') {
      state.pendingAttachments = [];
      console.log('Queued attachments cleared.');
      return true;
    }
    if (sub === 'remove') {
      const target = tokens[1];
      if (!target) { console.log('Usage: /file remove <index|fileId>'); return true; }
      const before = state.pendingAttachments.length;
      const index = Number.parseInt(target, 10);
      if (Number.isInteger(index) && String(index) === target && index >= 1 && index <= state.pendingAttachments.length) {
        const [removed] = state.pendingAttachments.splice(index - 1, 1);
        console.log(`Removed from queue: ${removed.name}`);
      } else {
        state.pendingAttachments = state.pendingAttachments.filter((file) => file.id !== target);
        console.log(before === state.pendingAttachments.length ? `No queued attachment matched: ${target}` : `Removed from queue: ${target}`);
      }
      return true;
    }
    if (sub === 'add') {
      const paths = tokens.slice(1);
      if (!paths.length) { console.log('Usage: /file <path> [path...]'); return true; }
      for (const filePath of paths) {
        const file = await fileStore.importLocalPath({ filePath });
        state.pendingAttachments.push(file);
        console.log(`[file] added and queued ${file.name} · ${file.id} · ${bytes(file.size)}`);
      }
      return true;
    }
    if (sub === 'stored') { await listFiles(fileStore); return true; }
    if (sub === 'delete') {
      const fileId = tokens[1];
      if (!fileId) { console.log('Usage: /file delete <fileId>'); return true; }
      const removed = await fileStore.remove(fileId);
      state.pendingAttachments = state.pendingAttachments.filter((file) => file.id !== fileId);
      console.log(removed ? `Removed: ${fileId}` : `Not found: ${fileId}`);
      console.log('If this file is still visible in the ChatGPT composer, use /file clear-ui.');
      return true;
    }
    console.log('Usage: /file [path...] | /file list | /file add <path...> | /file remove <index|fileId> | /file clear-ui | /file clear | /file stored | /file delete <fileId>');
    return true;
  }

  if (command === '/artifact') {
    const sub = tokens[0] || 'list';
    if (sub === 'list') { await listArtifacts(bridge, fileStore, state); return true; }
    if (sub === 'download') { await downloadArtifact(bridge, fileStore, state, tokens.slice(1)); return true; }
    if (sub === 'open') { await openArtifact(bridge, fileStore, state, tokens.slice(1)); return true; }
    console.log('Usage: /artifact [list|download <index|artifactId> [path]|open <index|artifactId>]');
    return true;
  }

  if (command === '/debug') {
    const limit = Number.parseInt(tokens[0] || '20', 10);
    printDebugEvents(bridge, Number.isFinite(limit) ? limit : 20);
    return true;
  }

  return false;
}
