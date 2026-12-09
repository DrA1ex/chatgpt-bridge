import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { writeJsonFile } from '../storage/jsonFile.js';
import { DEFAULT_INTERACTIVE_THEME_NAME, isInteractiveThemeName } from './terlioThemes.js';

export const EFFORTS = new Set(['auto', 'instant', 'low', 'medium', 'high', 'xhigh']);
export const EVENT_LEVELS = new Set(['quiet', 'normal', 'verbose']);
const INTERACTIVE_STATE_FILE = path.join(config.dataDir, 'interactive-state.json');

export function makeDefaultState() {
  return {
    model: '',
    effort: '',
    currentModel: '',
    currentEffort: '',
    sessionId: '',
    pendingAttachments: [],
    lastArtifacts: [],
    lastSessions: [],
    lastModels: [],
    lastEfforts: [],
    eventLevel: 'normal',
    themeName: DEFAULT_INTERACTIVE_THEME_NAME,
    inputHistories: {},
  };
}

export async function loadInteractiveState(fileStore) {
  const state = makeDefaultState();
  let saved;
  try {
    saved = JSON.parse(await fs.readFile(INTERACTIVE_STATE_FILE, 'utf8'));
  } catch {
    return state;
  }
  if (!saved || typeof saved !== 'object') return state;

  const legacyChat = saved.scopes?.global;
  const sessionId = saved.projectRoot ? legacyChat?.activeSessionId : saved.sessionId;
  const model = legacyChat?.model ?? saved.model;
  const effort = legacyChat?.effort ?? saved.effort;
  if (typeof sessionId === 'string' && sessionId !== 'new') state.sessionId = sessionId;
  if (typeof model === 'string') state.model = model;
  if (EFFORTS.has(effort)) state.effort = effort;
  if (EVENT_LEVELS.has(saved.eventLevel)) state.eventLevel = saved.eventLevel;
  if (isInteractiveThemeName(saved.themeName)) state.themeName = saved.themeName;
  if (saved.inputHistories && typeof saved.inputHistories === 'object' && !Array.isArray(saved.inputHistories)) {
    state.inputHistories = saved.inputHistories;
  }

  const attachmentIds = Array.isArray(saved.pendingAttachmentIds) ? saved.pendingAttachmentIds : [];
  for (const id of attachmentIds) {
    if (typeof id !== 'string' || !id) continue;
    const file = await fileStore.get(id).catch(() => null);
    if (file) state.pendingAttachments.push(file);
  }
  return state;
}

export async function saveInteractiveState(state) {
  await writeJsonFile(INTERACTIVE_STATE_FILE, {
    version: 3,
    updatedAt: new Date().toISOString(),
    model: state.model,
    effort: state.effort,
    sessionId: state.sessionId,
    eventLevel: state.eventLevel,
    themeName: state.themeName,
    pendingAttachmentIds: state.pendingAttachments.map((file) => file.id).filter(Boolean),
    inputHistories: state.inputHistories,
  });
}
