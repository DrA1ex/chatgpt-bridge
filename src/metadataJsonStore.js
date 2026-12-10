import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const sections = ['downloads', 'threads', 'turns', 'items', 'turnEvents'];
const diskKey = key => createHash('sha256').update(key).digest('hex');

async function readOptional(file) {
  try { return await fs.readFile(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// The old snapshot remains a read-only base. Keep current records in atomic
// overlays and append only the newly committed event to a turn's journal.
export class MetadataJsonStore {
  #writes = Promise.resolve();

  constructor(root) {
    this.base = path.join(root, 'metadata.json');
    this.directory = path.join(root, 'metadata-records');
    this.state = Object.fromEntries(sections.map(section => [section, Object.create(null)]));
  }

  async hasOverlays() {
    try { return (await fs.stat(this.directory)).isDirectory(); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  }

  async load() {
    const base = await readOptional(this.base);
    if (base) {
      const saved = JSON.parse(base);
      for (const section of sections) Object.assign(this.state[section], saved[section]);
    }
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    for (const name of await fs.readdir(this.directory)) {
      const file = path.join(this.directory, name);
      if (name.endsWith('.json')) {
        const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
        if (parsed.deleted) this.#removeRecord(parsed.section, parsed.id);
        else this.#applyRecord(parsed.section, parsed.id, parsed.record);
      } else if (name.endsWith('.jsonl')) {
        const raw = await fs.readFile(file);
        const complete = raw.lastIndexOf(10) + 1;
        // A crash during append may leave only the start of the final line.
        if (complete < raw.length) await fs.truncate(file, complete);
        for (const line of raw.subarray(0, complete).toString('utf8').trimEnd().split('\n')) {
          if (!line) continue;
          const { id, event } = JSON.parse(line);
          (this.state.turnEvents[id] ??= []).push(event);
        }
      }
    }
    return this.state;
  }

  #applyRecord(section, id, record) {
    this.state[section][id] = record;
    if (section === 'turns' && record.idempotencyKey) {
      this.state.turns[`idempotency:${record.idempotencyKey}`] = { ref: id };
    }
  }

  #removeRecord(section, id) {
    const existing = this.state[section]?.[id];
    if (section === 'turns') {
      if (existing?.idempotencyKey) delete this.state.turns[`idempotency:${existing.idempotencyKey}`];
      delete this.state.turnEvents[id];
    }
    if (this.state[section]) delete this.state[section][id];
  }

  #write(operation) {
    const task = this.#writes.then(operation);
    this.#writes = task.catch(() => {});
    return task;
  }

  put(section, id, record) {
    const file = path.join(this.directory, `${section}-${diskKey(String(id))}.json`);
    const content = JSON.stringify({ section, id, record });
    return this.#write(async () => {
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, content, { mode: 0o600 });
        await fs.rename(temporary, file);
      } catch (error) {
        await fs.unlink(temporary).catch(() => {});
        throw error;
      }
      this.#applyRecord(section, id, JSON.parse(content).record);
    });
  }

  remove(section, id) {
    const file = path.join(this.directory, `${section}-${diskKey(String(id))}.json`);
    const content = JSON.stringify({ section, id, deleted: true });
    return this.#write(async () => {
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, content, { mode: 0o600 });
        await fs.rename(temporary, file);
      } catch (error) {
        await fs.unlink(temporary).catch(() => {});
        throw error;
      }
      if (section === 'turns') {
        await fs.unlink(path.join(this.directory, `events-${diskKey(String(id))}.jsonl`)).catch(() => {});
      }
      this.#removeRecord(section, id);
    });
  }

  appendEvent(id, event) {
    const file = path.join(this.directory, `events-${diskKey(String(id))}.jsonl`);
    const line = JSON.stringify({ id, event });
    return this.#write(async () => {
      const handle = await fs.open(file, 'a', 0o600);
      try {
        const { size } = await handle.stat();
        try { await handle.writeFile(line + '\n'); }
        catch (error) {
          await handle.truncate(size);
          throw error;
        }
      } finally { await handle.close(); }
      (this.state.turnEvents[id] ??= []).push(JSON.parse(line).event);
    });
  }
}
