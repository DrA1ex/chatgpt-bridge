import fs from 'node:fs/promises';
import path from 'node:path';
import { CHATGPT_RATE_LIMIT, LOCAL_BROWSER_RATE_LIMIT } from '../../src/bridge/browserOperationLimiter.js';
import { CONVERSATION_LIMIT } from '../../src/turn/promptLoopRules.js';

const markerStatuses = new Set(['completed', 'blocked', 'failed', 'stopped', 'limit', 'interrupted']);
const markerPhases = new Set(['preparing', 'submitting', 'turn', 'waiting', 'verifying_checkpoint', 'opening_tab']);
const markerErrors = new Set([CONVERSATION_LIMIT, CHATGPT_RATE_LIMIT, LOCAL_BROWSER_RATE_LIMIT,
  'CANONICAL_DEADLINE_EXCEEDED', 'ARTIFACT_MATERIALIZATION_FAILED', 'ARTIFACT_GENERATED_REFERENCE_UNVERIFIED']);

export async function writeLoopEvidence(reportDir, report) {
  const scenario = report.scenarios.find(entry => entry.id === 'loop-rollover');
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
  const rollover = (data) => data ? {
    completion: data.completion === true,
    iterations: count(data.iterations),
    ownedReplacementTabs: count(data.ownedReplacementTabs),
    keptOriginalChatLink: data.keptOriginalChatLink === true,
    uploadedNoteAndVerifiedZip: data.uploadedNoteAndVerifiedZip === true,
    testedCheckpointMatch: data.testedCheckpointMatch === true,
    checkpointSize: count(data.checkpointSize),
  } : null;
  const rate = scenario?.data?.rateLimit;
  const openingLimit = scenario?.data?.openingLimit;
  const markerAttempt = scenario?.data?.markerAttempt;
  const preflight = report.browserPreflight;
  const evidence = {
    runId: report.runId,
    status: report.status,
    transport: report.mockChatGpt ? 'mock' : 'chrome',
    browserPreflight: preflight ? { result: preflight.result, connected: count(preflight.connected), eligible: count(preflight.eligible) } : null,
    bootstrapCompleted: Boolean(report.bootstrap),
    sourceTabAdmitted: report.sourceTabAdmitted === true,
    sourceComposerReady: report.sourceComposerReady === true,
    sourceConversationBound: Boolean(report.sessionId),
    scenarioStatus: scenario?.status || 'not_started',
    librarySelectionPinned: scenario?.data?.librarySelectionPinned === true,
    markerAttempt: markerAttempt ? {
      status: markerStatuses.has(markerAttempt.status) ? markerAttempt.status : null,
      phase: markerPhases.has(markerAttempt.phase) ? markerAttempt.phase : null,
      errorCode: markerErrors.has(markerAttempt.errorCode) ? markerAttempt.errorCode : null,
      iterations: count(markerAttempt.iterations),
      rollovers: count(markerAttempt.rollovers),
      verifiedCheckpoints: count(markerAttempt.verifiedCheckpoints),
    } : null,
    markerRollover: rollover(scenario?.data?.marker),
    typedLimitRollover: rollover(scenario?.data?.typedLimit),
    replacementOpeningLimit: openingLimit ? { blocked: openingLimit.blocked === true,
      ownedReplacementTabs: count(openingLimit.ownedReplacementTabs), keptBothChatLinks: openingLimit.keptBothChatLinks === true } : null,
    readBudget: rate ? { secondLimit: count(rate.secondLimit), queued: rate.queued === true,
      writeBudgetUnchanged: rate.writeBudgetUnchanged === true } : null,
    cleanup: { conversationDeleted: report.cleanup?.deleted === true, tabClosed: report.cleanup?.tabClosed === true,
      failed: report.cleanup?.failed === true },
  };
  await fs.mkdir(reportDir, { recursive: true });
  const file = path.join(reportDir, 'loop-evidence.json');
  await fs.writeFile(file, `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  return file;
}

export async function writeFinalDiagnostics({ reportDir, report, timeline, consoleLogPath = '', writeZip }) {
  await fs.mkdir(reportDir, { recursive: true });
  const jsonPath = path.join(reportDir, 'report.json');
  const timelinePath = path.join(reportDir, 'timeline.ndjson');
  const summaryPath = path.join(reportDir, 'SUMMARY.md');
  await fs.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  await fs.writeFile(timelinePath, `${timeline.map((item) => JSON.stringify(item)).join('\n')}\n`);
  const rows = report.scenarios
    .map((item) => `| ${item.id || ''} | ${item.name} | ${item.status} | ${item.durationMs ?? ''} | ${String(item.error?.message || item.note || '').replaceAll('|', '\\|')} |`)
    .join('\n');
  await fs.writeFile(summaryPath, `# Real E2E report\n\n- Run: \`${report.runId}\`\n- Status: **${report.status}**\n- Started: ${report.startedAt}\n- Finished: ${report.finishedAt || ''}\n- Session: ${report.sessionUrl || '(not created)'}\n- Selected scenarios: ${(report.selectedScenarios || []).map((id) => `\`${id}\``).join(', ')}\n\n| ID | Scenario | Status | ms | Detail |\n|---|---|---:|---:|---|\n${rows}\n\n## Cleanup\n\n\`\`\`json\n${JSON.stringify(report.cleanup, null, 2)}\n\`\`\`\n`);

  const runningPath = path.join(reportDir, 'RUNNING.json');
  await fs.rm(runningPath, { force: true }).catch(() => {});
  const bundlePath = `${reportDir}.zip`;
  const entries = [];
  const collectEntries = async (dir, prefix = '') => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) await collectEntries(absolute, name);
      else if (entry.isFile() && !['RUNNING.json', 'report.partial.json', 'timeline.partial.ndjson'].includes(name)) {
        entries.push({ name, path: absolute });
      }
    }
  };
  await collectEntries(reportDir);
  const bundle = await writeZip(bundlePath, entries, { compression: 'deflate', compressionLevel: 6 });

  const verified = {};
  for (const filePath of [jsonPath, timelinePath, summaryPath, bundlePath]) {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size <= 0) throw new Error(`Diagnostics output is empty or missing: ${filePath}`);
    verified[filePath] = stat.size;
  }
  return { jsonPath, timelinePath, summaryPath, bundlePath, consoleLogPath, verified, bundle };
}
