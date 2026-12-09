import { INTERACTIVE_THEME_PROFILES } from './terlioThemes.js';
import { keyboardHelpText } from './terlioHelp.js';

export const EXIT_COMMANDS = new Set(['/quit']);

export const COMMANDS = [
  { cmd: '/help', category: 'System', usage: '/help', detail: '', description: 'Show command overview' },
  { cmd: '/chat', category: 'Messages', usage: '/chat <text>', detail: '<text>', description: 'Send a prompt to ChatGPT' },
  { cmd: '/status', category: 'Connection', usage: '/status', detail: '', description: 'Show connection, session, and queued files' },
  { cmd: '/connect', category: 'Connection', usage: '/connect', detail: '', description: 'Show setup URL and connection hint' },
  { cmd: '/tab', category: 'Connection', usage: '/tab [list|id|auto|drop id]', detail: '<action>', description: 'List, show, select, or drop a browser tab' },
  { cmd: '/session', category: 'Session', usage: '/session [list|id|new]', detail: '<action>', description: 'List, show, select, or create a ChatGPT session' },
  { cmd: '/model', category: 'Model', usage: '/model [name|default|list]', detail: '<name>', description: 'Show or set model' },
  { cmd: '/effort', category: 'Model', usage: '/effort [value|default|list]', detail: '<value>', description: 'Show or set reasoning effort' },
  { cmd: '/events', category: 'Model', usage: '/events [quiet|normal|verbose]', detail: '<level>', description: 'Show or set event verbosity' },
  { cmd: '/theme', category: 'Appearance', usage: '/theme [list|name]', detail: '<name>', description: 'Show, list, or apply a Terlio theme' },
  { cmd: '/resume', category: 'Messages', usage: '/resume', detail: '', description: 'Attach to a prompt already running in the active tab' },
  { cmd: '/recover', category: 'Messages', usage: '/recover [list|n]', detail: '<answer>', description: 'Recover a recent visible ChatGPT answer' },
  { cmd: '/file', category: 'Files', usage: '/file [list|add|remove|clear|clear-ui|stored|delete]', detail: '<action>', description: 'Manage queued and locally stored files' },
  { cmd: '/artifact', category: 'Artifacts', usage: '/artifact [list|download|open]', detail: '<action>', description: 'List, download, or open answer artifacts' },
  { cmd: '/debug', category: 'System', usage: '/debug [n]', detail: '<count>', description: 'Show recent diagnostic events' },
  { cmd: '/stop', category: 'System', usage: '/stop', detail: '', description: 'Cancel the active request' },
  { cmd: '/reset', category: 'System', usage: '/reset', detail: '', description: 'Reset local console settings and history' },
  { cmd: '/clear', category: 'System', usage: '/clear', detail: '', description: 'Clear the terminal transcript' },
  { cmd: '/quit', category: 'System', usage: '/quit', detail: '', description: 'Exit interactive mode' },
];

const COMMAND_NAMES = COMMANDS.map((item) => item.cmd);

const BARE_COMMAND_HELP = new Map([
  ['/tab', 'Show the currently selected browser tab'],
  ['/session', 'Show the currently selected ChatGPT session'],
  ['/model', 'Show the current model setting'],
  ['/effort', 'Show the current reasoning effort'],
  ['/events', 'Show the current event verbosity'],
  ['/theme', 'Show the current terminal theme'],
  ['/file', 'List queued attachments'],
  ['/artifact', 'List artifacts from recent answers'],
  ['/debug', 'Show the default recent diagnostic snapshot'],
  ['/recover', 'List recent recoverable ChatGPT answers'],
]);

const COMMAND_PRIORITY = new Map([
  ['/session', 0],
  ['/chat', 1],
  ['/help', 2],
]);

export function normalizeCommand(line) {
  const raw = String(line || '').trim();
  if (!raw.startsWith('/')) return raw;
  const [cmd, ...restParts] = raw.split(/\s+/);
  const rest = restParts.join(' ');

  if (cmd === '/tab') {
    if (!rest) return '/tab current';
    return raw;
  }
  if (cmd === '/session') {
    if (!rest) return '/session current';
    if (['new', 'current', 'list'].includes(rest)) return raw;
    if (rest.startsWith('select ')) return raw;
    return `/session select ${rest}`;
  }
  if (cmd === '/file') {
    if (!rest) return '/file list';
    if (/^(clear-ui|clear|list|stored|remove|delete|add)(?:\s|$)/.test(rest)) return raw;
    return `/file add ${rest}`;
  }
  if (cmd === '/artifact') {
    if (!rest) return '/artifact list';
    return raw;
  }
  return raw;
}

export function parseInteractiveRequestCommand(line) {
  const normalized = normalizeCommand(line);
  const match = normalized.match(/^\/chat(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  return { prompt: String(match[1] || '').trim() };
}

export function buildHelpText() {
  const groups = new Map();
  for (const item of COMMANDS) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }
  const lines = [
    'Type a message or use /chat to send it to ChatGPT. Use /file add to attach local files.',
    'Type / to see commands. Complete a command to see its parameters. Ctrl+B opens full runtime details.',
    '',
    'Keyboard:',
    keyboardHelpText(),
    '',
  ];
  for (const [category, items] of groups.entries()) {
    lines.push(`${category}:`);
    for (const item of items) lines.push(`  ${item.usage.padEnd(42)} ${item.description}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}

export function commandSuggestions(input, context = {}) {
  const value = String(input || '').trimStart();
  if (!value.startsWith('/')) return [];
  const parsed = parseCommandInput(value);
  if (!parsed) return [];
  const command = parsed.command.toLowerCase();

  if (!parsed.hasArgumentSeparator) {
    const matches = COMMANDS
      .filter((item) => item.cmd.startsWith(command))
      .sort((a, b) => {
        const aExact = a.cmd === command ? 0 : 1;
        const bExact = b.cmd === command ? 0 : 1;
        const aPriority = COMMAND_PRIORITY.get(a.cmd) ?? 100;
        const bPriority = COMMAND_PRIORITY.get(b.cmd) ?? 100;
        return aExact - bExact || aPriority - bPriority || a.cmd.localeCompare(b.cmd);
      });
    const result = [];
    for (const item of matches) {
      const bareDescription = item.cmd === command ? BARE_COMMAND_HELP.get(item.cmd) : '';
      if (bareDescription) {
        result.push({
          ...item,
          kind: 'command-bare',
          label: item.cmd,
          detail: '(no arguments)',
          description: bareDescription,
          insert: item.cmd,
          executeBare: true,
          appendSpace: false,
        });
        if (item.detail) {
          result.push({
            ...item,
            kind: 'command-options',
            label: `${item.cmd} …`,
            insert: `${item.cmd} `,
            appendSpace: false,
          });
        }
        continue;
      }
      result.push({
        ...item,
        kind: 'command',
        label: item.cmd,
        insert: `${item.cmd}${item.detail ? ' ' : ''}`,
        appendSpace: Boolean(item.detail),
      });
    }
    return result;
  }

  if (!COMMAND_NAMES.includes(command)) return [];
  return argumentSuggestions(command, parsed.argumentsText, context);
}

export function shouldCompleteSlashCommand(input, selected) {
  if (!selected?.insert) return false;
  return String(input || '') !== selected.insert;
}

export function completeCommand(input) {
  const value = String(input || '');
  const match = value.match(/^(\s*\/\S*)(.*)$/);
  if (!match) return value;
  const prefix = match[1].trimStart().toLowerCase();
  const matches = COMMAND_NAMES.filter((cmd) => cmd.startsWith(prefix));
  if (!matches.length) return value;
  if (matches.length === 1) return `${matches[0]}${match[2] || ' '}`;
  let common = matches[0];
  for (const cmd of matches.slice(1)) {
    let i = 0;
    while (i < common.length && common[i] === cmd[i]) i += 1;
    common = common.slice(0, i);
  }
  return common.length > prefix.length ? `${common}${match[2] || ''}` : value;
}

function argumentSuggestions(command, argumentsText, context) {
  const normalized = String(argumentsText || '').replace(/^\s+/, '');
  const trailingSpace = /\s$/.test(normalized);
  const tokens = normalized ? normalized.trim().split(/\s+/) : [];
  const current = trailingSpace ? '' : tokens.at(-1) || '';
  const completed = trailingSpace ? tokens : tokens.slice(0, -1);

  if (command === '/session') return sessionSuggestions({ current, completed, context, command });
  if (command === '/theme') return themeSuggestions({ current, completed, context, command });
  if (command === '/tab') return tabSuggestions({ current, completed, context, command });
  if (command === '/model') {
    if (completed.length) return [];
    return filterChoices(modelChoices(context), current, command, completed);
  }
  if (command === '/effort') {
    if (completed.length) return [];
    return filterChoices([
      choice('auto', 'Use automatic/default reasoning effort'),
      choice('instant', 'Fast response with minimal reasoning'),
      choice('low', 'Low reasoning effort'),
      choice('medium', 'Medium reasoning effort'),
      choice('high', 'High reasoning effort'),
      choice('xhigh', 'Maximum reasoning effort'),
      choice('default', 'Reset to ChatGPT default'),
      choice('list', 'Read visible effort options from ChatGPT'),
    ], current, command, completed);
  }
  if (command === '/events') {
    if (completed.length) return [];
    return filterChoices([
      choice('quiet', 'Only important milestones and errors'),
      choice('normal', 'Normal interactive activity'),
      choice('verbose', 'Include raw diagnostic events'),
    ], current, command, completed);
  }
  if (command === '/file') return fileSuggestions({ current, completed, command });
  if (command === '/artifact') return artifactSuggestions({ current, completed, context, command });
  if (command === '/recover' && !completed.length) {
    return filterChoices([choice('list', 'List recent assistant answers')], current, command, completed);
  }
  return [];
}

function tabSuggestions({ current, completed, context, command }) {
  if (completed[0] === 'drop') {
    if (completed.length > 1) return [];
    return filterChoices(clientChoices(context), current, command, completed);
  }
  if (completed.length) return [];
  return filterChoices([
    choice('list', 'List connected browser tabs'),
    choice('current', 'Show the selected browser tab'),
    choice('auto', 'Return to automatic tab selection'),
    choice('drop', 'Disconnect one browser tab', { continue: true }),
    ...clientChoices(context),
  ], current, command, completed);
}

function sessionSuggestions({ current, completed, context, command }) {
  if (completed.length) return [];
  return filterChoices([
    choice('list', 'Refresh and list visible ChatGPT sessions'),
    choice('new', 'Create and select a new ChatGPT session'),
    choice('current', 'Show the currently selected session'),
    ...indexedChoices(context.state?.lastSessions, 'session', (item) => item?.title || item?.id || 'ChatGPT session'),
  ], current, command, completed);
}

function themeSuggestions({ current, completed, context, command }) {
  if (completed.length) return [];
  return filterChoices([
    ...themeChoices(context),
    choice('list', 'List available terminal themes'),
  ], current, command, completed);
}

function fileSuggestions({ current, completed, command }) {
  if (completed.length) return [];
  return filterChoices([
    choice('list', 'List queued attachments'),
    choice('add', 'Queue one or more local paths', { continue: true }),
    choice('remove', 'Remove a queued attachment', { continue: true }),
    choice('clear-ui', 'Clear attachments visible in ChatGPT composer'),
    choice('clear', 'Clear all queued attachments'),
    choice('stored', 'List files stored by Bridge'),
    choice('delete', 'Delete a stored file by ID', { continue: true }),
  ], current, command, completed);
}

function artifactSuggestions({ current, completed, context, command }) {
  if (!completed.length) {
    return filterChoices([
      choice('list', 'List artifacts from recent answers'),
      choice('download', 'Download an artifact', { continue: true }),
      choice('open', 'Open an artifact with the OS', { continue: true }),
    ], current, command, completed);
  }
  if (['download', 'open'].includes(completed[0]) && completed.length === 1) {
    return filterChoices(artifactChoices(context), current, command, completed);
  }
  return [];
}

function themeChoices(context = {}) {
  const current = String(context.state?.themeName || '');
  return [...INTERACTIVE_THEME_PROFILES]
    .sort((a, b) => Number(b.id === current) - Number(a.id === current))
    .map((profile) => choice(profile.id, profile.description, { previewTheme: profile.id }));
}

function modelChoices(context) {
  return [
    choice('default', 'Reset to ChatGPT default model'),
    choice('list', 'Read visible model options from ChatGPT'),
    ...listValues(context.state?.lastModels, (item, index) => {
      const value = String(item?.value || item?.label || item?.name || item?.id || index + 1);
      return {
        value,
        label: value,
        description: item?.label && item.label !== value ? `Select model · ${item.label}` : 'Select this model',
      };
    }),
  ];
}

function clientChoices(context) {
  const clients = context.health?.clients || context.health?.connectedClients || [];
  return indexedChoices(clients, 'tab', (item) => item?.title || item?.url || item?.id || 'ChatGPT tab');
}

function artifactChoices(context) {
  return listValues(context.state?.lastArtifacts, (item, index) => ({
    value: String(item?.id || item?.artifactId || index + 1),
    label: String(item?.id || item?.artifactId || index + 1),
    description: item?.name ? `Artifact · ${item.name}` : 'Use this artifact',
  }));
}

function filterChoices(items, current, command, completed) {
  const query = String(current || '').toLowerCase();
  const prefix = [command, ...completed].filter(Boolean).join(' ');
  const matches = [];
  for (const item of items) {
    const defaultMatch = !query || item.value.toLowerCase().startsWith(query) || item.label.toLowerCase().includes(query);
    const alias = query ? (item.aliases || []).find((value) => String(value).toLowerCase().startsWith(query)) : '';
    if (!defaultMatch && !alias) continue;
    const selectedValue = alias && !defaultMatch ? String(alias) : item.value;
    matches.push({
      cmd: command,
      kind: 'argument',
      label: alias && !defaultMatch ? String(alias) : item.label,
      detail: alias && !defaultMatch ? item.aliasDetail || 'full id' : item.detail || '',
      description: item.description,
      insert: `${prefix}${prefix ? ' ' : ''}${selectedValue}${item.continue ? ' ' : ''}`,
      appendSpace: Boolean(item.continue),
      value: selectedValue,
      previewTheme: item.previewTheme || '',
    });
  }
  return matches;
}

function choice(value, description, options = {}) {
  return {
    value: String(value),
    label: String(options.label || value),
    detail: String(options.detail || ''),
    description: String(description || ''),
    continue: Boolean(options.continue),
    aliases: Array.isArray(options.aliases) ? options.aliases.map(String) : [],
    aliasDetail: String(options.aliasDetail || ''),
    previewTheme: String(options.previewTheme || ''),
  };
}

function indexedChoices(values, kind, titleFor, action = 'Select') {
  return listValues(values, (item, index) => {
    const id = String(item?.id || '');
    const title = String(titleFor(item, index) || id || `${kind} ${index + 1}`);
    return choice(String(index + 1), `${action} ${kind} · ${title}${id ? ` · id ${id}` : ''}`, {
      label: `[${index + 1}] ${title}`,
      aliases: id ? [id] : [],
      aliasDetail: `${kind} id`,
    });
  });
}

function listValues(values, mapper) {
  return Array.isArray(values) ? values.map(mapper).filter((item) => item?.value) : [];
}

function parseCommandInput(value) {
  const match = String(value || '').match(/^(\/\S*)([\s\S]*)$/);
  if (!match) return null;
  return {
    command: match[1],
    hasArgumentSeparator: /^\s/.test(match[2] || ''),
    argumentsText: match[2] || '',
  };
}
