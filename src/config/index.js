import fs from 'fs/promises';
import path from 'path';
import {normalizeConfigKeys, parseConfigText, validateConfigValues} from './schema.js';

const CONFIG_LOG_PREFIX = '[gym-config]';

function prefixWarnings(configPath, warnings) {
  return warnings.map(warning => `${configPath}: ${warning}`);
}

/**
 * Read and validate a config file without mutating it.
 *
 * Returns `source: 'file'` for a valid object config, `'missing'` for ENOENT,
 * or `'invalid'` for unreadable/malformed config (never throws for those).
 */
export async function readConfigFile(configPath) {
  let raw;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return {config: {}, warnings: [], invalidKeys: {}, source: 'missing'};
    }
    const message = `Unable to read config file ${configPath}: ${error?.message || error}; using default settings.`;
    return {
      config: {},
      warnings: [message],
      invalidKeys: {},
      source: 'invalid',
      error: message,
    };
  }

  const parsed = parseConfigText(raw);
  if (!parsed.ok) {
    const message = `Config file ${configPath} could not be parsed (${parsed.error}); using default settings. Fix or remove the file, or place a valid JSON object there.`;
    return {
      config: {},
      warnings: [...prefixWarnings(configPath, parsed.warnings), message],
      invalidKeys: {},
      source: 'invalid',
      error: message,
    };
  }

  if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
    const found = parsed.value === null ? 'null' : Array.isArray(parsed.value) ? 'array' : typeof parsed.value;
    const message = `Config file ${configPath} must contain a JSON object of settings, but found ${found}; using default settings.`;
    return {
      config: {},
      warnings: [...prefixWarnings(configPath, parsed.warnings), message],
      invalidKeys: {},
      source: 'invalid',
      error: message,
    };
  }

  const validated = validateConfigValues(parsed.value);
  return {
    config: validated.config,
    warnings: [...prefixWarnings(configPath, parsed.warnings), ...prefixWarnings(configPath, validated.warnings)],
    invalidKeys: validated.invalidKeys,
    source: 'file',
  };
}

export class ConfigManager {
  constructor(configPath, defaults = {}, requiredFields = ['bike', 'serverName']) {
    this.configPath = configPath;
    this.defaults = defaults;
    this.requiredFields = requiredFields;
    this.config = {};
    this.source = null; // 'file' when read from disk, 'default' when a missing file was created from defaults.
    this.filledFromDefaults = []; // Required fields the file left out that were filled in from defaults.
    this.warnings = [];
    this.invalidKeys = {};
    this.loadError = null;
  }

  async load() {
    this.warnings = [];
    this.invalidKeys = {};
    this.loadError = null;
    const result = await readConfigFile(this.configPath);
    this.warnings = [...result.warnings];
    this.invalidKeys = result.invalidKeys || {};
    for (const warning of this.warnings) {
      console.warn(`${CONFIG_LOG_PREFIX} ${warning}`);
    }

    if (result.source === 'missing') {
      try {
        await this.createDefault();
        this.source = 'default';
      } catch (error) {
        const message = `Unable to create default config at ${this.configPath}: ${error?.message || error}; using defaults in memory.`;
        this.warnings.push(message);
        console.warn(`${CONFIG_LOG_PREFIX} ${message}`);
        this.config = this.fallbackDefaults();
        this.source = null;
        this.loadError = message;
      }
      return this.config;
    }

    if (result.source !== 'file') {
      // A malformed/unreadable config must not stop the service (systemd would
      // restart it forever). Keep running from defaults and leave the file
      // untouched so the user can repair it.
      this.config = this.fallbackDefaults();
      this.source = null;
      this.loadError = result.error || 'Invalid configuration file';
      return this.config;
    }

    this.config = result.config;
    this.source = 'file';
    this.validate();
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

  fallbackDefaults() {
    return {...this.defaults};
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
    return normalizeConfigKeys(config);
  }
}
