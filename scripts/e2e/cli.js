import path from 'node:path';
import process from 'node:process';
import { config } from '../../src/config.js';
import { expandScenarioSelectors, formatScenarioList } from '../e2e-scenarios.js';

function splitOptionValues(value = '') {
  return String(value || '').split(',').map((item) => item.trim()).filter(Boolean);
}

function appendUnique(target, values) {
  for (const value of values) if (value && !target.includes(value)) target.push(value);
}

export function parseArgs(argv) {
  const options = {
    baseUrl: '',
    port: 0,
    apiToken: config.apiToken,
    bridgeToken: config.bridgeToken,
    timeoutMs: 30_000,
    promptTimeoutMs: 360_000,
    resultIdleTimeoutMs: 300_000,
    pipelineIdleTimeoutMs: 60_000,
    workflowWaitTimeoutMs: 120_000,
    turnMaxTimeoutMs: 360_000,
    artifactTimeoutMs: 45_000,
    keepSession: false,
    strictReasoning: false,
    verbose: false,
    reportDir: path.join(process.cwd(), '.bridge-data', 'e2e', 'last-real-e2e'),
    autoStartServer: true,
    autoOpenBrowser: true,
    bootstrapWaitMs: 0,
    tabReadyTimeoutMs: 60_000,
    tabSettleMs: 1_500,
    models: splitOptionValues(process.env.E2E_MODELS || ''),
    efforts: splitOptionValues(process.env.E2E_EFFORTS || ''),
    scenarios: splitOptionValues(process.env.E2E_SCENARIOS || ''),
    reportDirExplicit: false,
    colorMode: 'auto',
    captureDomFixtures: false,
    fixtureOutputDir: '',
    capturePageLayout: false,
    extensionReloadPolicy: process.env.E2E_EXTENSION_RELOAD || 'if-needed',
    extensionReloadPolicyExplicit: Boolean(process.env.E2E_EXTENSION_RELOAD),
    mockChatGpt: process.env.E2E_MOCK_CHATGPT === '1',
    evidenceOnly: false,
    openerBrowserTabId: null,
    foregroundTestTab: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => argv[++index] || '';
    if (arg === '--base-url') options.baseUrl = next();
    else if (arg === '--port') options.port = Math.max(0, Number(next()) || 0);
    else if (arg === '--api-token') options.apiToken = next();
    else if (arg === '--timeout-ms') options.timeoutMs = Math.max(5_000, Number(next()) || options.timeoutMs);
    else if (arg === '--prompt-timeout-ms') options.promptTimeoutMs = Math.max(0, Number(next()) || 0);
    else if (arg === '--result-idle-timeout-ms') options.resultIdleTimeoutMs = Math.max(30_000, Number(next()) || options.resultIdleTimeoutMs);
    else if (arg === '--pipeline-idle-timeout-ms') options.pipelineIdleTimeoutMs = Math.max(10_000, Number(next()) || options.pipelineIdleTimeoutMs);
    else if (arg === '--workflow-wait-timeout-ms') options.workflowWaitTimeoutMs = Math.max(30_000, Number(next()) || options.workflowWaitTimeoutMs);
    else if (arg === '--turn-max-timeout-ms') options.turnMaxTimeoutMs = Math.max(0, Number(next()) || 0);
    else if (arg === '--artifact-timeout-ms') options.artifactTimeoutMs = Math.min(60_000, Math.max(10_000, Number(next()) || options.artifactTimeoutMs));
    else if (arg === '--report-dir') { options.reportDir = path.resolve(next()); options.reportDirExplicit = true; }
    else if (arg === '--report') { options.reportDir = path.dirname(path.resolve(next())); options.reportDirExplicit = true; }
    else if (arg === '--model' || arg === '--models') appendUnique(options.models, splitOptionValues(next()));
    else if (arg === '--effort' || arg === '--efforts') appendUnique(options.efforts, splitOptionValues(next()));
    else if (arg === '--scenario' || arg === '--scenarios') appendUnique(options.scenarios, splitOptionValues(next()));
    else if (arg === '--tab-ready-timeout-ms') options.tabReadyTimeoutMs = Math.max(10_000, Number(next()) || options.tabReadyTimeoutMs);
    else if (arg === '--tab-settle-ms') options.tabSettleMs = Math.max(0, Number(next()) || 0);
    else if (arg === '--keep-session' || arg === '--no-cleanup') options.keepSession = true;
    else if (arg === '--strict-reasoning') options.strictReasoning = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--capture-dom-fixtures') options.captureDomFixtures = true;
    else if (arg === '--capture-page-layout' || arg === '--capture-layout') options.capturePageLayout = true;
    else if (arg === '--fixture-output-dir') { options.fixtureOutputDir = path.resolve(next()); options.captureDomFixtures = true; }
    else if (arg === '--no-start-server') options.autoStartServer = false;
    else if (arg === '--no-open-browser') options.autoOpenBrowser = false;
    else if (arg === '--reload-extension') { options.extensionReloadPolicy = 'if-needed'; options.extensionReloadPolicyExplicit = true; }
    else if (arg === '--force-reload-extension') { options.extensionReloadPolicy = 'always'; options.extensionReloadPolicyExplicit = true; }
    else if (arg === '--no-reload-extension') { options.extensionReloadPolicy = 'never'; options.extensionReloadPolicyExplicit = true; }
    else if (arg === '--mock-chatgpt' || arg === '--local-chatgpt') options.mockChatGpt = true;
    else if (arg === '--evidence-only') options.evidenceOnly = true;
    else if (arg === '--opener-tab-id') {
      const tabId = next();
      if (!/^\d+$/.test(tabId) || !Number.isSafeInteger(Number(tabId))) {
        throw new Error('--opener-tab-id requires a nonnegative Chrome tab ID');
      }
      options.openerBrowserTabId = Number(tabId);
    }
    else if (arg === '--foreground-test-tab') options.foregroundTestTab = true;
    else if (arg === '--list-scenarios') options.listScenarios = true;
    else if (arg === '--color') options.colorMode = 'always';
    else if (arg === '--no-color') options.colorMode = 'never';
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  options.baseUrl = String(options.baseUrl || '').replace(/\/$/, '');
  if (options.mockChatGpt) {
    options.autoOpenBrowser = false;
    if (!options.extensionReloadPolicyExplicit) options.extensionReloadPolicy = 'never';
    options.tabSettleMs = Math.min(Number(options.tabSettleMs) || 0, 100);
    if (!options.reportDirExplicit) options.reportDir = path.join(process.cwd(), '.bridge-data', 'e2e', 'last-local-e2e');
  }
  options.scenarioIds = expandScenarioSelectors(options.scenarios);
  if (options.openerBrowserTabId !== null && (!options.evidenceOnly || options.mockChatGpt)) {
    throw new Error('--opener-tab-id requires real Chrome in --evidence-only mode');
  }
  if (options.foregroundTestTab && options.openerBrowserTabId === null) {
    throw new Error('--foreground-test-tab requires an exact --opener-tab-id');
  }
  if (options.evidenceOnly) {
    if (options.scenarioIds.length !== 1 || options.scenarioIds[0] !== 'loop-rollover') {
      throw new Error('--evidence-only requires --scenario loop-rollover');
    }
    if (options.captureDomFixtures || options.capturePageLayout || options.verbose) {
      throw new Error('--evidence-only excludes raw diagnostics and DOM capture');
    }
    if (options.extensionReloadPolicyExplicit && options.extensionReloadPolicy !== 'never') {
      throw new Error('--evidence-only requires an existing extension connection and cannot reload it');
    }
    if (!options.mockChatGpt) options.autoStartServer = false;
    options.autoOpenBrowser = false;
    options.extensionReloadPolicy = 'never';
  }
  if (!options.reportDirExplicit) {
    const requestedReportKey = options.scenarios.length === 1
      ? String(options.scenarios[0] || '').trim().toLowerCase().replaceAll('_', '-')
      : '';
    const reportKey = requestedReportKey && requestedReportKey !== 'all'
      ? requestedReportKey
      : options.scenarioIds.length === 1 ? options.scenarioIds[0] : '';
    if (reportKey) options.reportDir = path.join(process.cwd(), '.bridge-data', 'e2e', reportKey);
  }
  if (options.captureDomFixtures && !options.fixtureOutputDir) options.fixtureOutputDir = path.join(options.reportDir, 'dom-fixtures');
  return options;
}

export function printHelp() {
  console.log(`ChatGPT browser E2E matrix

Usage:
  npm run test:e2e
  npm run test:e2e -- --scenario response-markdown
  npm run test:e2e -- --scenario reasoning-lifecycle
  npm run test:e2e -- --scenario model-effort --model "GPT-5.6 Thinking" --effort high
  npm run test:e2e -- --keep-session
  npm run test:e2e -- --mock-chatgpt --no-reload-extension

Options:
  --scenario <id>        Run only selected scenario(s); repeat or pass comma-separated values
  --list-scenarios       Print stable scenario ids and aliases, then exit
  --keep-session          Leave the verified ChatGPT conversation and tab open
  --strict-reasoning      Fail when ChatGPT exposes no visible reasoning in either attempt
  --verbose               Print every raw browser diagnostic; full raw events are always archived
  --capture-dom-fixtures  Save sanitized assistant DOM snapshots and canonical traces for offline tests
  --capture-page-layout   Save sanitized structural page layouts at startup and scenario boundaries
  --fixture-output-dir    Override the DOM fixture output directory; also enables capture
  --report-dir <path>     Directory for JSON, Markdown, NDJSON and ZIP diagnostics
  --model <label>         Model label/id to test; repeat or pass comma-separated values
  --effort <value>        Effort to test; repeat or pass comma-separated values
  --tab-settle-ms <ms>    Extra delay after the composer becomes ready (default: 1500)
  --tab-ready-timeout-ms  Timeout waiting for a ready ChatGPT composer (default: 60000)
  --base-url <url>        Existing or auto-started bridge HTTP URL
  --port <port>           Port for an auto-started bridge; default is a free random port
  --api-token <token>     API_TOKEN for the bridge
  --timeout-ms <ms>       Timeout for short bridge HTTP control calls (default: 30000)
  --prompt-timeout-ms <ms> Total timeout for synchronous ChatGPT prompts (default: 360000; 0 disables)
  --result-idle-timeout-ms Fail before completion only after no result progress (default: 300000)
  --pipeline-idle-timeout-ms Fail post-generation processing after no progress (default: 60000)
  --workflow-wait-timeout-ms Absolute limit for each workflow wait stage (default: 120000)
  --turn-max-timeout-ms    Absolute limit for each asynchronous turn (default: 360000; 0 disables)
  --artifact-timeout-ms   Artifact materialization timeout, 10-60s (default: 45000)
  --no-start-server       Require an already running bridge
  --no-open-browser       Disable OS browser fallback
  --opener-tab-id <id>    Use this exact Chrome source tab for evidence-only tab creation
  --foreground-test-tab  Activate the new owned source tab inside the pinned opener window
  --reload-extension      Deploy and reload the unpacked extension only when its files or versions differ (default for real E2E)
  --force-reload-extension Reload the unpacked extension even when it is already current
  --no-reload-extension   Skip the startup extension reload prompt
  --mock-chatgpt          Use the deterministic local ChatGPT layout/state machine
  --evidence-only        Save only sanitized outcome evidence for the loop-rollover scenario
  --color                 Force ANSI colors in E2E console output
  --no-color              Disable ANSI colors in E2E console output

${formatScenarioList()}`);
}
