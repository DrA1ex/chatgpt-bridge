import { PromptLoopController } from './promptLoopController.js';
import { PromptLoopStore } from './promptLoopStore.js';
import { LoopFiles } from './loopFiles.js';
import { LoopCheckpoints } from './loopCheckpoints.js';
import { openLoopRollover } from './loopRollover.js';
import { normalizeLoopRules } from './promptLoopRules.js';

export function createPromptLoopRpc({ turnManager, fileStore, metadataStore, bridge, projectService, existingChats, notify }) {
  const store = new PromptLoopStore(metadataStore?.rootDir);
  const dependencies = { fileStore, metadataStore, turnManager, bridge, projectService, existingChats };
  const files = fileStore?.openVerifiedReadable ? new LoopFiles(dependencies) : null;
  const checkpoints = files ? new LoopCheckpoints({ ...dependencies, files }) : null;
  const rollover = typeof bridge?.openBrowserTab === 'function' ? { open: opts => openLoopRollover(bridge, opts) } : null;
  const loops = new PromptLoopController({ turnManager, bridge, store, files, checkpoints, rollover, notify });
  const methods = new Map([
    ['loop/get', ({ threadId }) => ({ loop: loops.get(threadId) })],
    ['loop/update', params => loops.update(params)],
    ['loop/pause', params => loops.setPaused(params, true)],
    ['loop/resume', params => loops.setPaused(params, false)],
    ['loop/stop', ({ threadId }) => loops.stop(threadId)],
    ['loop/history', ({ threadId }) => ({ loops: loops.list(threadId) })],
    ['loop/continuations', params => loops.listContinuations(params)],
    ['loop/continuation/preview', params => loops.previewContinuation(params)],
    ['loop/rollover/prepare', params => loops.prepareRollover(params)],
    ['loop/preview', params => loops.preview(params)],
    ['loop/files/preflight', params => loops.preflightFiles(params)],
    ['loop/checkpoint/preview', async params => {
      if (!checkpoints) throw new Error('Checkpoint selection is unavailable');
      const { checkpoint } = normalizeLoopRules({ checkpoint: params.checkpoint });
      return { checkpoint: await checkpoints.select(params.threadId, checkpoint, { preview: true, sourceClientId: params.sourceClientId || '' }) };
    }],
    ['loop/scenarios/list', async () => ({ scenarios: await store.scenarios() })],
    ['loop/scenarios/save', async ({ id, name, rules, attachments, promptTemplate }) => {
      if (attachments?.length && !files) throw new Error('Attachment storage is unavailable');
      const savedAttachments = attachments === undefined ? undefined : await (files?.capture(attachments, { workflow: true }) || []);
      return { scenario: await store.saveScenario({ id, name, rules, savedAttachments, promptTemplate }) };
    }],
    ['loop/scenarios/delete', ({ id }) => store.deleteScenario(id)],
    ['file/library/list', ({ threadId, cwd, sourceClientId, view, query, cursor }) => files?.list(threadId, cwd, sourceClientId, { view, query, cursor }) || { files: [], remoteAvailable: false }],
    ['file/library/reference', async params => {
      if (!files) throw new Error('Attachment storage is unavailable');
      return { file: await files.addLibraryReference(params) };
    }],
    ['file/library/select', async params => {
      if (!files) throw new Error('Attachment storage is unavailable');
      return { file: await files.select(params) };
    }],
  ]);
  return { loops, methods };
}
