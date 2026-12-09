import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { bytes } from './format.js';

export function printModels(state) {
  console.log(`Current model: ${state.currentModel || '(not read yet)'}`);
  console.log(`Console preference: ${state.model || '(ChatGPT default)'}`);
  if (!state.lastModels.length) {
    console.log('No model list loaded. Use /model list to ask the ChatGPT tab for visible model options.');
    return;
  }
  console.log('Known model options:');
  for (const [index, model] of state.lastModels.entries()) {
    const label = model.label || model.name || model.id || String(model);
    const marker = model.selected ? '*' : ' ';
    console.log(` ${marker} [${index + 1}] ${label}`);
  }
}

export function printEfforts(state) {
  console.log(`Current effort: ${state.currentEffort || '(not read yet)'}`);
  console.log(`Console preference: ${state.effort || '(ChatGPT default)'}`);
  if (!state.lastEfforts.length) {
    console.log('No effort list loaded. Use /effort list to ask the ChatGPT tab for visible effort options.');
    return;
  }
  console.log('Known effort options:');
  for (const [index, effort] of state.lastEfforts.entries()) {
    const label = effort.label || effort.name || effort.id || String(effort);
    const internal = effort.value || effort.id || '';
    const suffix = internal && String(internal).toLowerCase() !== String(label).toLowerCase() ? ` (${internal})` : '';
    const marker = effort.selected ? '*' : ' ';
    console.log(` ${marker} [${index + 1}] ${label}${suffix}`);
  }
}

export function resolveModelToken(token, list, { preferValue = false } = {}) {
  const value = String(token || '').trim();
  const numeric = Number.parseInt(value, 10);
  if (Number.isInteger(numeric) && String(numeric) === value && numeric >= 1 && numeric <= list.length) {
    const item = list[numeric - 1];
    if (preferValue) return item.value || item.id || item.label || item.name || value;
    return item.label || item.name || item.value || item.id || value;
  }
  return value;
}

function openPathWithSystem(targetPath) {
  const absolute = path.resolve(targetPath);
  let command;
  let args;
  if (process.platform === 'darwin') {
    command = 'open';
    args = [absolute];
  } else if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', absolute];
  } else {
    command = 'xdg-open';
    args = [absolute];
  }

  const child = spawn(command, args, { detached: true, stdio: 'ignore' });
  child.unref();
  return absolute;
}



export function printHealth(bridge, state) {
  const health = bridge.health();
  console.log(`Transport: ${health.transport}`);
  console.log(`Connected clients: ${health.clients.length}`);
  console.log(`Selected client: ${health.selectedClientId || '(auto if exactly one tab)'}`);
  console.log(`Pending requests: ${health.pendingRequests}`);
  console.log(`Session: ${state.sessionId || '(current tab)'}`);
  console.log(`Model: ${state.model || '(ChatGPT default)'}`);
  console.log(`Effort: ${state.effort || '(ChatGPT default)'}`);
  console.log(`Queued attachments: ${state.pendingAttachments.length}`);
  if (health.activeClient) {
    console.log(`Active tab: ${health.activeClient.url || '(unknown url)'}`);
    console.log(`Client id: ${health.activeClient.id}`);
  } else if (health.clients.some((client) => client.compatible === false || client.compatibility?.compatible === false)) {
    const incompatible = health.clients.find((client) => client.compatible === false || client.compatibility?.compatible === false);
    console.log(`Extension update required: ${incompatible?.compatibility?.message || 'install the extension packaged with this bridge.'}`);
  } else if (health.needsSelection) {
    console.log('Multiple compatible ChatGPT tabs connected. Use /tab list and /tab <clientId>.');
  } else {
    console.log('No compatible ChatGPT tab connected yet.');
  }
}

export function printClients(bridge) {
  const health = bridge.health();
  if (!health.clients.length) {
    console.log('No connected ChatGPT tabs.');
    return;
  }
  for (const [index, client] of health.clients.entries()) {
    const marker = client.selected || health.activeClient?.id === client.id ? '*' : ' ';
    const presence = [client.visibilityState, client.focused ? 'focused' : ''].filter(Boolean).join(', ');
    const active = client.activeRequest?.requestId ? ` · active request: ${client.activeRequest.requestId}` : '';
    const compatibility = client.compatible === false || client.compatibility?.compatible === false ? ' · INCOMPATIBLE' : '';
    console.log(`${marker} [${index + 1}] ${client.id}${presence ? ` · ${presence}` : ''}${active}${compatibility}`);
    console.log(`    ${client.url || '(unknown url)'}`);
    if (client.title) console.log(`    ${client.title}`);
    console.log(`    transport: ${client.transport || 'unknown'} · extension: ${client.extensionVersion || '?'} · content: ${client.clientVersion || '?'} · queued: ${client.queuedCommands || 0} · last seen: ${client.lastSeenAt}`);
    if (client.compatibility?.compatible === false) console.log(`    compatibility: ${client.compatibility.message || client.compatibility.status || 'update required'}`);
  }
  if (health.needsSelection) console.log('Multiple tabs are connected. Use /tab <index> or /tab <clientId>.');
}

export function resolveClientSelector(bridge, selector) {
  const value = String(selector || '').trim();
  const health = bridge.health();
  if (!value) throw new Error('No client selector provided');

  if (['active', 'current', 'selected'].includes(value)) {
    const client = health.activeClient || health.clients.find((item) => item.selected);
    if (!client) throw new Error('No active client. Use /tab list and /tab <index|clientId>.');
    return client;
  }

  const index = Number.parseInt(value, 10);
  if (Number.isInteger(index) && String(index) === value && index >= 1 && index <= health.clients.length) {
    return health.clients[index - 1];
  }

  const exact = health.clients.find((client) => client.id === value);
  if (exact) return exact;

  const prefixMatches = health.clients.filter((client) => client.id.startsWith(value));
  if (prefixMatches.length === 1) return prefixMatches[0];
  if (prefixMatches.length > 1) throw new Error(`Client selector is ambiguous: ${value}. Use a longer id or an index from /tab list.`);

  throw new Error(`Client not found: ${value}. Use /tab list to see connected tabs.`);
}

export function printCurrentClient(bridge) {
  const health = bridge.health();
  const client = health.activeClient || health.clients.find((item) => item.selected);
  if (!client) {
    if (health.needsSelection) console.log('No active tab because multiple tabs are connected. Use /tab list then /tab <index>.');
    else console.log('No active ChatGPT tab connected yet.');
    return;
  }
  console.log(`Current client: ${client.id}`);
  console.log(`URL: ${client.url || '(unknown)'}`);
  if (client.title) console.log(`Title: ${client.title}`);
  console.log(`Transport: ${client.transport || 'unknown'} · ${client.visibilityState || 'visibility unknown'}${client.focused ? ' · focused' : ''}`);
  if (client.activeRequest?.requestId) console.log(`Active request: ${client.activeRequest.requestId}`);
}

export function printDebugEvents(bridge, limit = 20) {
  const events = bridge.debugEvents().slice(-limit);
  if (!events.length) {
    console.log('No debug events yet.');
    return;
  }
  for (const event of events) {
    const requestId = event.payload?.requestId ? ` request=${event.payload.requestId}` : '';
    const status = event.payload?.status ? ` status=${event.payload.status}` : '';
    const message = event.payload?.message ? ` message=${JSON.stringify(event.payload.message)}` : '';
    console.log(`${event.time} ${event.clientId} ${event.type}${requestId}${status}${message}`);
  }
}

export function printSessions(state) {
  if (!state.lastSessions.length) {
    console.log('No sessions found. Use /session refresh or open the ChatGPT sidebar.');
    return;
  }
  console.log('Sessions:');
  for (const [index, session] of state.lastSessions.entries()) {
    const active = session.active || state.sessionId === session.id ? '*' : ' ';
    console.log(` ${active} [${index + 1}] ${session.title || session.id}`);
    console.log(`     id: ${session.id}`);
    if (session.url) console.log(`     ${session.url}`);
  }
}

export function printAttachments(state) {
  if (!state.pendingAttachments.length) {
    console.log('No queued attachments.');
    return;
  }
  console.log('Queued attachments for next message:');
  for (const [index, file] of state.pendingAttachments.entries()) {
    console.log(`  [${index + 1}] ${file.name} · ${file.id} · ${bytes(file.size)}`);
  }
}

export async function listFiles(fileStore) {
  const files = await fileStore.listFiles();
  if (!files.length) {
    console.log('No local files in bridge storage.');
    return;
  }
  console.log('Local files:');
  for (const file of files) console.log(`  ${file.id} · ${file.name} · ${bytes(file.size)} · ${file.createdAt}`);
}

export async function listArtifacts(bridge, fileStore, state) {
  const known = bridge.listKnownArtifacts();
  const stored = await fileStore.listArtifacts();
  const map = new Map();
  for (const artifact of known) map.set(artifact.id, artifact);
  for (const artifact of stored) map.set(artifact.id, { ...artifact, stored: true });
  const artifacts = Array.from(map.values());
  state.lastArtifacts = artifacts;

  if (!artifacts.length) {
    console.log('No known artifacts yet.');
    return;
  }
  console.log('Artifacts:');
  for (const [index, artifact] of artifacts.entries()) {
    const storedMarker = artifact.stored || artifact.storedFileId ? ' stored' : '';
    console.log(`  [${index + 1}] ${artifact.kind || 'artifact'} · ${artifact.name || artifact.id} · ${artifact.id}${storedMarker}`);
    if (artifact.downloadUrl || artifact.url || artifact.src) console.log(`      ${artifact.downloadUrl || artifact.url || artifact.src}`);
  }
}

export function resolveFromList(token, list, label) {
  const value = String(token || '').trim();
  if (!value) throw new Error(`No ${label} provided`);
  const numeric = Number.parseInt(value, 10);
  if (Number.isInteger(numeric) && String(numeric) === value && numeric >= 1 && numeric <= list.length) return list[numeric - 1];
  return list.find((item) => item.id === value || item.fileId === value || item.artifactId === value) || { id: value };
}

export async function downloadArtifact(bridge, fileStore, state, args) {
  if (!args.length) {
    console.log('Usage: /artifact download <index|artifactId> [path]');
    return;
  }
  if (!state.lastArtifacts.length) await listArtifacts(bridge, fileStore, state);
  const artifact = resolveFromList(args[0], state.lastArtifacts, 'artifact');
  const stored = await bridge.fetchArtifact(artifact.id);
  const readable = await fileStore.getReadable(stored.id || artifact.id);
  if (!readable?.absolutePath) throw new Error(`Downloaded artifact is not readable: ${artifact.id}`);

  let target = args[1] || '';
  if (!target) target = path.join(config.dataDir, 'downloads', readable.name || stored.name || artifact.name || artifact.id);
  target = path.resolve(target);

  try {
    const stat = await fs.stat(target).catch(() => null);
    if (stat?.isDirectory()) target = path.join(target, readable.name || stored.name || artifact.name || artifact.id);
  } catch {
    // ignore
  }

  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.copyFile(readable.absolutePath, target);
  console.log(`[artifact] downloaded ${readable.name || stored.name || artifact.id} → ${target}`);
  return target;
}

export async function openArtifact(bridge, fileStore, state, args) {
  if (!args.length) {
    console.log('Usage: /artifact open <index|artifactId>');
    return;
  }
  const target = await downloadArtifact(bridge, fileStore, state, [args[0]]);
  if (!target) return;
  const opened = openPathWithSystem(target);
  console.log(`[artifact] opened ${opened}`);
}
