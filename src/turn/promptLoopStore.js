import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { AsyncMutex } from '../mutex.js';
import { writeJsonFile } from '../storage/jsonFile.js';
import { normalizeLoopRules } from './promptLoopRules.js';

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

export class PromptLoopStore {
  #scenarios = [];
  #scenarioWrites = new AsyncMutex();
  #runWrites = new AsyncMutex();

  constructor(root) {
    this.directory = root ? path.join(root, 'prompt-loops') : '';
    this.ready = this.directory ? readJson(path.join(this.directory, 'scenarios.json'), []).then(scenarios => {
      this.#scenarios = scenarios;
    }) : Promise.resolve();
  }

  async scenarios() {
    await this.ready;
    return structuredClone(this.#scenarios);
  }

  async saveScenario({ id, name, rules, savedAttachments, promptTemplate } = {}) {
    return this.#scenarioWrites.runExclusive(async () => {
      await this.ready;
      const title = typeof name === 'string' ? name.trim() : '';
      if (!title || title.length > 80) throw new Error('Scenario name must contain 1–80 characters');
      const previous = this.#scenarios.find(item => item.id === id);
      if (id && !previous) throw new Error('Loop scenario not found');
      if (this.#scenarios.length >= 100 && !previous) throw new Error('Save up to 100 Loop scenarios');
      if (this.#scenarios.some(item => item.id !== id && item.name.toLowerCase() === title.toLowerCase())) {
        throw new Error('A Loop scenario already has this name');
      }
      let template = previous?.promptTemplate || '';
      if (promptTemplate !== undefined) {
        if (typeof promptTemplate !== 'string') throw new Error('Scenario prompt template must be text');
        template = promptTemplate.trim();
        if (template.length > 20_000) throw new Error('Scenario prompt template must contain at most 20,000 characters');
      }
      const scenario = { id: id || randomUUID(), name: title, rules: normalizeLoopRules(rules ?? previous?.rules ?? {}),
        attachments: savedAttachments ?? previous?.attachments ?? [],
        ...(template ? { promptTemplate: template } : {}) };
      await this.#replaceScenarios([...this.#scenarios.filter(item => item.id !== scenario.id), scenario]);
      return structuredClone(scenario);
    });
  }

  async deleteScenario(id) {
    return this.#scenarioWrites.runExclusive(async () => {
      await this.ready;
      if (!this.#scenarios.some(item => item.id === id)) return { deleted: false };
      await this.#replaceScenarios(this.#scenarios.filter(item => item.id !== id));
      return { deleted: true };
    });
  }

  async #replaceScenarios(scenarios) {
    if (this.directory) await writeJsonFile(path.join(this.directory, 'scenarios.json'), scenarios);
    this.#scenarios = scenarios;
  }

  async saveRun(run) {
    if (this.directory) await this.#runWrites.runExclusive(() => writeJsonFile(path.join(this.directory, 'runs', `${run.id}.json`), run));
  }

  async loadRuns() {
    if (!this.directory) return [];
    const directory = path.join(this.directory, 'runs');
    const files = await fs.readdir(directory).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const runs = await Promise.all(files.filter(file => /^[a-f0-9]{32}\.json$/.test(file))
      .map(file => readJson(path.join(directory, file), null)));
    return runs.filter(Boolean).sort((a, b) => (a.continuedAt || a.startedAt) - (b.continuedAt || b.startedAt));
  }
}
