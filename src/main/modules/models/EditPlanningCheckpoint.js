import { createHash } from 'node:crypto';

export class EditPlanningCheckpoint {
  constructor(path, storage) { Object.assign(this, { path, storage, entries: null }); }
  static fromObject({ path, storage }) { return new EditPlanningCheckpoint(path, storage); }
  async run(stage, inputs, produce, validate, onEvent = () => {}) {
    if (!this.entries) {
      const saved = await this.storage.exists(this.path) ? await this.storage.readJson(this.path) : null;
      if (saved && (saved.schema_version !== 1 || !saved.entries || typeof saved.entries !== 'object' || Array.isArray(saved.entries))) throw new Error('Invalid edit planning checkpoint');
      this.entries = saved?.entries ?? {};
    }
    const key = createHash('sha256').update(JSON.stringify({ stage, inputs })).digest('hex');
    if (Object.hasOwn(this.entries, key)) {
      validate(this.entries[key]); onEvent({ phase: `resuming_${stage}` }); return structuredClone(this.entries[key]);
    }
    const result = await produce(); validate(result);
    const entries = { ...this.entries, [key]: structuredClone(result) };
    await this.storage.writeJson(this.path, { schema_version: 1, entries }); this.entries = entries;
    return result;
  }
  async clear() { await this.storage.remove(this.path); this.entries = {}; }
}
