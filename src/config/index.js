import fs from 'fs/promises';
import path from 'path';

export class ConfigManager {
  constructor(configPath, defaults = {}, requiredFields = ['bike', 'serverName']) {
    this.configPath = configPath;
    this.defaults = defaults;
    this.requiredFields = requiredFields;
    this.config = {};
    this.source = null; // 'file' when read from disk, 'default' when a missing file was created from defaults.
    this.filledFromDefaults = []; // Required fields the file left out that were filled in from defaults.
  }

  async load() {
    try {
      const content = await fs.readFile(this.configPath, 'utf8');
      this.config = JSON.parse(content);
      this.validate();
      this.source = 'file';
    } catch (error) {
      if (error.code === 'ENOENT') {
        await this.createDefault();
        this.source = 'default';
      } else {
        throw error;
      }
    }
    return this.config;
  }

  async save() {
    const directory = path.dirname(this.configPath);
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(
      this.configPath,
      JSON.stringify(this.config, null, 2)
    );
  }

  async createDefault() {
    this.config = { ...this.defaults };
    await this.save();
  }

  validate() {
    const normalizedConfig = this.normalizeKeys(this.config);
    // Teaching note: a partial gymnasticon.json (e.g. only {"powerScale": 0.92})
    // used to be rejected outright, silently discarding every setting in it.
    // Fill required fields from the defaults instead, and only fail when no
    // default exists to fall back on.
    this.filledFromDefaults = [];
    const missing = [];
    for (const field of this.requiredFields) {
      if (field in normalizedConfig) {
        continue;
      }
      if (this.defaults[field] !== undefined) {
        normalizedConfig[field] = this.defaults[field];
        this.filledFromDefaults.push(field);
      } else {
        missing.push(field);
      }
    }
    if (missing.length) {
      throw new Error(`Missing required config field(s): ${missing.join(', ')}`);
    }
    this.config = normalizedConfig;
  }

  normalizeKeys(config) {
    const normalized = {};
    for (const [key, value] of Object.entries(config)) {
      const safeKey = key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      normalized[safeKey] = value;
    }
    return normalized;
  }
}
