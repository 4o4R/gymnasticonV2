// GymnasticonApp is a thin wrapper around the core App class. It glues in the
// optional subsystems (configuration persistence, connection retries, metrics
// smoothing, and health monitoring) so the higher-level abstractions described
// in the docs become part of the actual runtime.

import {App, defaults as appDefaults} from './app.js';
import {ConfigManager} from '../config/index.js';
import {MetricsProcessor} from '../util/metrics-processor.js';
import {HealthMonitor} from '../util/health-monitor.js';
import {BluetoothConnectionManager} from '../util/connection-manager.js';
import {detectAdapters} from '../util/adapter-detect.js';
import {normalizeAdapterName} from '../util/adapter-id.js';

const DEFAULT_CONFIG_PATH = '/etc/gymnasticon.json'; // Matches deploy/gymnasticon.service expectations.

function resolveConfigPathFromOptions(options = {}) {
  const provided = new Set(options.providedOptions || []);
  const cliConfigPath = typeof options.configPath === 'string' && options.configPath.trim() ? options.configPath : '';
  const cliConfig = typeof options.config === 'string' && options.config.trim() ? options.config : '';
  if (provided.has('configPath') && cliConfigPath) {
    return cliConfigPath;
  }
  if (provided.has('config') && cliConfig) {
    return cliConfig;
  }
  return cliConfigPath || cliConfig || DEFAULT_CONFIG_PATH;
}

/**
 * There are a few option keys that are injected by the CLI/runtime and should
 * always override whatever is in the config file (for example, the BLE noble
 * instance or the helper singletons we construct below). Keeping those keys in
 * a set makes the precedence logic easier to read.
 */
const RUNTIME_ONLY_KEYS = new Set([
  'noble',
  'configManager',
  'metricsProcessor',
  'healthMonitor',
  'connectionManager',
  'configPath',
]);

export class GymnasticonApp {
  constructor(options = {}) {
    this.options = {...options}; // Keep a local copy so we can add helper instances without mutating caller state.

    // Resolve the config path. Support both the legacy --config flag and the new --config-path option.
    const configPath = resolveConfigPathFromOptions(this.options);
    console.log('[gym-cli] Resolved config path:', configPath);

    // Instantiate helpers, but allow callers (tests) to inject their own instances when needed.
    this.configManager = this.options.configManager || new ConfigManager(configPath, {
      bike: appDefaults.bike,
      defaultBike: appDefaults.defaultBike,
      serverName: appDefaults.serverName,
      bikeReceiveTimeout: appDefaults.bikeReceiveTimeout,
      bikeDisconnectTimeout: appDefaults.bikeDisconnectTimeout,
      serverReconnectGrace: appDefaults.serverReconnectGrace,
      powerScale: appDefaults.powerScale,
      powerOffset: appDefaults.powerOffset,
    });
    this.injectedMetricsProcessor = this.options.metricsProcessor || null;
    this.injectedHealthMonitor = this.options.healthMonitor || null;
    this.injectedConnectionManager = this.options.connectionManager || null;
    this.metricsProcessor = null;
    this.healthMonitor = null;
    this.connectionManager = null;

    this.app = null; // Will hold the underlying App once start() runs.
  }

  async start() {
    let fileConfig = {};
    const configPath = this.configManager?.configPath || DEFAULT_CONFIG_PATH;
    console.log('[gym-cli] Loading config from', configPath);
    try {
      fileConfig = await this.configManager.load(); // Load persisted settings (bike type, server name, etc.).
    } catch (error) {
      console.warn(`[GymnasticonApp] ${error.message}; continuing with CLI arguments only.`);
    }

    // CLI options should override file values, so spread fileConfig first.
    const providedOptionKeys = new Set(this.options.providedOptions || []); // CLI passes camelCase keys it explicitly received.

    // Build the final option bag in three passes:
    //   1. Start from the persisted config so user's saved preferences win by default.
    //   2. Overlay CLI/runtime values *only* when the user explicitly passed the flag
    //      or when the config file did not specify a value.
    //   3. Force-inject the helper singletons so downstream code always shares them.
    const mergedOptions = {...fileConfig};
    for (const [key, value] of Object.entries(this.options)) {
      if (key === 'providedOptions') {
        continue; // This metadata is only used for precedence calculations.
      }
      if (value === undefined) {
        continue; // Ignore undefined CLI values so config-backed data sticks around.
      }
      const wasExplicitlyPassed = providedOptionKeys.has(key);
      const missingFromConfig = !(key in mergedOptions);
      if (RUNTIME_ONLY_KEYS.has(key) || wasExplicitlyPassed || missingFromConfig) {
        mergedOptions[key] = value;
      }
    }

    mergedOptions.configManager = this.configManager;
    // Helpers are built from the effective merged settings (including JSON
    // values), unless the caller injected explicit instances for tests/runtime.
    if (!this.metricsProcessor) {
      this.metricsProcessor = this.injectedMetricsProcessor || new MetricsProcessor({
        smoothingFactor: mergedOptions.powerSmoothing,
      });
    }
    if (!this.healthMonitor) {
      this.healthMonitor = this.injectedHealthMonitor || new HealthMonitor(mergedOptions.healthCheckInterval);
    }
    if (!this.connectionManager) {
      this.connectionManager = this.injectedConnectionManager || new BluetoothConnectionManager(mergedOptions.noble, {
        timeout: mergedOptions.connectionTimeout,
        maxRetries: mergedOptions.connectionRetries,
      });
    }
    mergedOptions.metricsProcessor = this.metricsProcessor;
    mergedOptions.healthMonitor = this.healthMonitor;
    mergedOptions.connectionManager = this.connectionManager;
    // Preserve whether the adapter roles came from the user or from hardware
    // detection. Derived lists must be recomputed when a dongle is unplugged.
    mergedOptions.serverAdaptersExplicit =
      providedOptionKeys.has('serverAdapters') ||
      normalizeAdapterList(fileConfig.serverAdapters).length > 0 ||
      this.options.serverAdaptersExplicit === true ||
      (this.options.serverAdaptersExplicit !== false && normalizeAdapterList(this.options.serverAdapters).length > 0);
    mergedOptions.serverAdapterExplicit =
      providedOptionKeys.has('serverAdapter') ||
      Boolean(fileConfig.serverAdapter) ||
      this.options.serverAdapterExplicit === true ||
      mergedOptions.serverAdapterExplicit === true;
    // Teaching note: configs can get stale if hardware changes (for example,
    // moving from dual-adapter to single-adapter). We validate adapters here
    // so Gymnasticon keeps running without manual edits.
    // Teaching note: detectAdapters() is Linux-centric, but it fails safely on
    // unsupported platforms, so this check is a no-op during desktop dev.
    const detection = detectAdapters();
    const detectedAdapters = detection.adapters || [];
    if (detectedAdapters.length) {
      const normalizedBikeAdapter = normalizeAdapterName(mergedOptions.bikeAdapter) || mergedOptions.bikeAdapter;
      const normalizedServerAdapter = normalizeAdapterName(mergedOptions.serverAdapter) || mergedOptions.serverAdapter;
      // Teaching note: if the configured adapter is missing, fall back to the
      // detected default so BLE advertising and scanning still come up.
      if (!detectedAdapters.includes(normalizedBikeAdapter)) {
        console.warn(`[GymnasticonApp] bike adapter ${mergedOptions.bikeAdapter} not found; falling back to ${detection.bikeAdapter}`);
        mergedOptions.bikeAdapter = detection.bikeAdapter;
      } else {
        mergedOptions.bikeAdapter = normalizedBikeAdapter;
      }
      if (!detectedAdapters.includes(normalizedServerAdapter)) {
        console.warn(`[GymnasticonApp] server adapter ${mergedOptions.serverAdapter} not found; falling back to ${detection.serverAdapter}`);
        mergedOptions.serverAdapter = detection.serverAdapter;
      } else {
        mergedOptions.serverAdapter = normalizedServerAdapter;
      }
      const requestedServers = normalizeAdapterList(mergedOptions.serverAdapters);
      if (requestedServers.length) {
        const filteredServers = requestedServers.filter(adapter => detectedAdapters.includes(adapter));
        if (filteredServers.length !== requestedServers.length) {
          const missing = requestedServers.filter(adapter => !filteredServers.includes(adapter));
          console.warn(`[GymnasticonApp] dropping missing server adapters: ${missing.join(', ')}`);
        }
        if (filteredServers.length) {
          mergedOptions.serverAdapters = filteredServers;
          mergedOptions.serverAdapter = filteredServers[0];
        } else {
          mergedOptions.serverAdapters = [mergedOptions.serverAdapter];
        }
      } else if (mergedOptions.serverAdapter) {
        mergedOptions.serverAdapters = [mergedOptions.serverAdapter];
      }
    }
    // Always print what was read from the config file (not gated on DEBUG) so
    // a ride log shows which settings were in effect.
    for (const line of formatConfigReport({
      configPath,
      source: this.configManager?.source,
      fileConfig,
      filledFromDefaults: this.configManager?.filledFromDefaults,
      invalidKeys: this.configManager?.invalidKeys,
      effectiveOptions: mergedOptions,
      providedOptions: providedOptionKeys,
    })) {
      console.log(line);
    }

    console.log('[gym-cli] Effective bike options:', JSON.stringify({
      bike: mergedOptions.bike,
      defaultBike: mergedOptions.defaultBike,
      bikeAdapter: mergedOptions.bikeAdapter,
      serverAdapter: mergedOptions.serverAdapter,
      serverAdapters: mergedOptions.serverAdapters,
    }));

    try {
      this.app = new App(mergedOptions);
      await this.app.start();
    } catch (error) {
      if (this.healthMonitor?.stop) {
        try {
          this.healthMonitor.stop();
        } catch (_stopError) {
          // Preserve the startup error.
        }
      }
      throw error;
    }
  }

  async stop() {
    let firstError = null;
    try {
      if (this.app) {
        await this.app.stop();
      }
    } catch (error) {
      firstError = error;
    } finally {
      if (this.healthMonitor?.stop) {
        try {
          await this.healthMonitor.stop();
        } catch (error) {
          if (!firstError) {
            firstError = error;
          }
        }
      }
    }
    if (firstError) {
      throw firstError;
    }
  }
}

/**
 * Build a human-readable listing of the settings read from gymnasticon.json.
 * Each setting is printed as `key = value`; when startup uses a different
 * value (a command-line flag, or a missing adapter fallback) that is noted.
 * Keys starting with `_` (comments) are skipped.
 *
 * @param {object} params
 * @param {string} params.configPath - path the config was read from
 * @param {string|null} [params.source] - 'file', 'default' (file was missing and created), or null (load failed)
 * @param {object} params.fileConfig - settings as read from the file
 * @param {object} params.effectiveOptions - merged options handed to the App
 * @param {string[]} [params.filledFromDefaults] - required keys the file omitted that were filled from defaults
 * @param {Set<string>} [params.providedOptions] - camelCase keys passed explicitly on the command line
 * @returns {string[]} lines to print
 */
export function formatConfigReport({configPath, source, fileConfig = {}, effectiveOptions = {}, providedOptions = new Set(), filledFromDefaults = [], invalidKeys = {}}) {
  const prefix = '[gym-cli]';
  const filled = new Set(filledFromDefaults || []);
  const invalid = invalidKeys && typeof invalidKeys === 'object' ? invalidKeys : {};
  const entries = Object.entries(fileConfig || {}).filter(([key]) => !key.startsWith('_'));
  const fromFileCount = entries.filter(([key]) => !filled.has(key)).length;
  let header;
  if (source === 'default') {
    header = `${prefix} Config file ${configPath} not found; created it with default settings:`;
  } else if (source === 'file') {
    header = `${prefix} Config read from ${configPath} (${fromFileCount} setting${fromFileCount === 1 ? '' : 's'}):`;
  } else {
    return [`${prefix} No settings read from ${configPath}; using command-line options and defaults.`];
  }
  const lines = [header];
  if (!entries.length) {
    lines.push(`${prefix}   (no settings)`);
  }
  for (const [key, value] of entries) {
    let line = `${prefix}   ${key} = ${formatValue(value)}`;
    if (filled.has(key)) {
      line += '  (not in file; default)';
    }
    if (Object.prototype.hasOwnProperty.call(invalid, key)) {
      const info = invalid[key];
      line += `  (invalid value ${formatValue(info.value)}; using default ${formatValue(info.fallback)})`;
    }
    const nestedInvalid = Object.keys(invalid).filter(name => name.startsWith(`${key}.`));
    if (nestedInvalid.length) {
      const details = nestedInvalid.map(name => {
        const info = invalid[name];
        return `${name} = ${formatValue(info.value)} (using default ${formatValue(info.fallback)})`;
      });
      line += `  (invalid nested setting${nestedInvalid.length === 1 ? '' : 's'}: ${details.join(', ')})`;
    }
    if (key in effectiveOptions) {
      const effective = effectiveOptions[key];
      if (formatValue(effective) !== formatValue(value)) {
        const reason = providedOptions.has(key) ? 'command-line flag' : 'adjusted at startup';
        line += `  -> using ${formatValue(effective)} (${reason})`;
      }
    }
    lines.push(line);
  }
  return lines;
}

function formatValue(value) {
  if (value === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(value);
  } catch (_error) {
    return String(value);
  }
}

function normalizeAdapterList(value) {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value
      .map(item => normalizeAdapterName(item))
      .map(item => (item ? String(item).trim() : ''))
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map(item => normalizeAdapterName(item))
      .map(item => (item ? String(item).trim() : ''))
      .filter(Boolean);
  }
  return [];
}
