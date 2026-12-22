#!/usr/bin/env node

/**
 * Command Line Interface (CLI) Entry Point for Gymnasticon
 * ====================================================
 *
 * This file is the starting point of the application when run from the command line.
 * It handles:
 * 1. Parsing command line arguments
 * 2. Loading configuration files
 * 3. Setting up environment variables
 * 4. Initializing the main application
 *
 * The shebang line above (#!) tells Unix-like systems to run this with Node.js
 */

// Third-party Dependencies
// ----------------------
// yargs: A command-line argument parser that makes it easy to build interactive commands
// Import yargs using the package's public entrypoint. Avoid importing internal
// subpaths (like 'yargs/yargs.js') because packages may restrict those via
// the "exports" field in package.json which causes ERR_PACKAGE_PATH_NOT_EXPORTED.
import yargs from 'yargs';
// Import the helper from the public helpers subpath. Do not include a .js
// extension here so Node can resolve the package export correctly.
import { hideBin } from 'yargs/helpers';  // Removes Node.js binary path from argv

// Local Application Imports
// ------------------------
import fs from 'fs/promises'; // Read config early so adapter env vars match persisted settings.
import { realpathSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { options as cliOptions } from './cli-options.js'; // Command line option definitions
import { detectAdapters } from '../util/adapter-detect.js'; // Auto-detect Bluetooth and ANT+ adapters when the user does not specify them
import { initializeBluetooth } from '../util/noble-wrapper.js'; // Bluetooth initialization (runs after we set adapter env vars)
import { normalizeAdapterId, normalizeAdapterName } from '../util/adapter-id.js'; // Normalize hci0 -> 0 for noble/bleno env vars
import { isSingleAdapterMultiRoleCapable } from '../util/hardware-info.js'; // Decide when bike adapter can safely advertise too
import { resolveAntOptions } from './ant-options.js'; // Normalize JSON and legacy/new ANT+ CLI switches in one tested place.
import { resolveSpeedFallbackOptions } from './speed-options.js'; // Normalize speed estimation overrides without clobbering JSON fallback values.
import { readConfigFile } from '../config/index.js'; // Shared BOM/trailing-comma tolerant loader + schema validation.

export const DEFAULT_CONFIG_PATH = '/etc/gymnasticon.json';

/**
 * Convert a kebab-case CLI option name into the camelCase property that yargs
 * exposes on the parsed argv object. Example: `heart-rate-enabled` becomes
 * `heartRateEnabled`.
 */
export const toCamelCase = (flagName) => flagName.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());

const normalizeAdapterList = (value) => {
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
};

const dedupeAdapters = (list) => {
    const seen = new Set();
    const result = [];
    list.forEach((adapter) => {
        if (!adapter || seen.has(adapter)) {
            return;
        }
        seen.add(adapter);
        result.push(adapter);
    });
    return result;
};

const buildServerAdapters = ({
    explicit,
    serverAdapter,
    bikeAdapter,
    detectedAdapters,
    bleMultiOutput,
    allowBikeMirror,
    serverAdapterExplicit = false,
}) => {
    const normalizedServer = normalizeAdapterName(serverAdapter);
    const normalizedBike = normalizeAdapterName(bikeAdapter);
    const normalizedDetected = detectedAdapters.map(adapter => normalizeAdapterName(adapter)).filter(Boolean);
    const hasDetected = normalizedDetected.length > 0;
    const nonBikeDetected = normalizedDetected.filter(adapter => adapter && adapter !== normalizedBike);
    const filterDetected = (list) => hasDetected
        ? list.filter(adapter => normalizedDetected.includes(adapter))
        : list;

    const filteredExplicit = filterDetected(explicit);
    if (explicit.length && filteredExplicit.length !== explicit.length) {
        console.warn('[gym-cli] Dropping missing server adapters:', explicit.filter(adapter => !filteredExplicit.includes(adapter)));
    }
    if (filteredExplicit.length) {
        return dedupeAdapters(filteredExplicit);
    }
    if (serverAdapterExplicit && normalizedServer) {
        return [normalizedServer];
    }

    const adapters = [];
    const serverUsesBike = Boolean(normalizedServer && normalizedBike && normalizedServer === normalizedBike);
    const preferDetectedServer = Boolean(
        serverUsesBike &&
        nonBikeDetected.length &&
        !serverAdapterExplicit &&
        bleMultiOutput !== false
    );
    if (preferDetectedServer) {
        adapters.push(nonBikeDetected[0]);
    } else if (normalizedServer) {
        adapters.push(normalizedServer);
    }

    if (bleMultiOutput === false) {
        return dedupeAdapters(adapters);
    }

    if (hasDetected) {
        nonBikeDetected.forEach(adapter => adapters.push(adapter));
    }

    if (allowBikeMirror && normalizedBike) {
        adapters.push(normalizedBike);
    }

    return dedupeAdapters(adapters);
};

/**
 * Best-effort config loader used before BLE init so adapter env vars are correct.
 * Malformed or unreadable files warn and yield an empty config so the service
 * still starts (systemd would otherwise restart it forever).
 */
export async function loadConfigForCli(configPath, {logger = console} = {}) {
    const result = await readConfigFile(configPath);
    for (const warning of result.warnings) {
        if (logger && typeof logger.warn === 'function') {
            logger.warn(`[gym-config] ${warning}`);
        }
    }
    if (result.source === 'file') {
        return result.config;
    }
    return {};
}

/**
 * Resolve the effective config path. `--config-path` is the newer explicit
 * route and wins if both are given; legacy `--config` works when it is the only
 * explicit path flag. The yargs default for --config-path must not shadow
 * --config.
 */
export function resolveConfigPath({argv = {}, providedOptions = []} = {}) {
    const provided = providedOptions instanceof Set ? providedOptions : new Set(providedOptions || []);
    const cliConfigPath = typeof argv.configPath === 'string' && argv.configPath.trim() ? argv.configPath : '';
    const cliConfig = typeof argv.config === 'string' && argv.config.trim() ? argv.config : '';

    if (provided.has('configPath') && cliConfigPath) {
        return cliConfigPath;
    }
    if (provided.has('config') && cliConfig) {
        return cliConfig;
    }
    if (cliConfig) {
        return cliConfig;
    }
    if (cliConfigPath) {
        return cliConfigPath;
    }
    return DEFAULT_CONFIG_PATH;
}

/**
 * Parse a raw argv array with yargs and record which flags were explicitly
 * typed. Kept separate from main() so the whole config/CLI pipeline is testable
 * without touching Bluetooth or the process lifecycle.
 */
export function parseCliArgs(rawArgs, version) {
    const providedOptions = collectProvidedOptions(rawArgs, cliOptions);
    let parser = yargs(rawArgs)
        .options(cliOptions)
        .parserConfiguration({ 'camel-case-expansion': true })
        .help()
        .alias('h', 'help')
        .strict();
    parser = typeof version === 'string' && version ? parser.version(version) : parser.version(false);
    const argv = parser.parse();
    return {argv, providedOptions};
}

/**
 * Scan the raw argv tokens (before yargs parsing) and record which long-form
 * flags the user actually typed. We need this so that defaults coming from
 * yargs do not stomp on values loaded from gymnasticon.json. Think of this as
 * a tiny pre-parser that only cares about presence, not the actual values.
 */
export function collectProvidedOptions(rawArgs, optionDefinitions = cliOptions) {
    const provided = new Set();
    const flagAliases = new Map();
    const knownCamels = new Set();
    for (const key of Object.keys(optionDefinitions)) {
        const camel = toCamelCase(key);
        knownCamels.add(camel);
        flagAliases.set(key, camel);
        flagAliases.set(camel, camel);
    }

    for (let i = 0; i < rawArgs.length; i++) {
        const token = rawArgs[i];
        if (token === '--') {
            break; // everything after `--` is positional data; no more options
        }
        if (!token.startsWith('--')) {
            continue; // we intentionally ignore short aliases to keep logic simple
        }
        let flag = token.slice(2);
        const eqIndex = flag.indexOf('=');
        if (eqIndex >= 0) {
            flag = flag.slice(0, eqIndex); // remove `=value` suffix
        }
        if (flag.startsWith('no-')) {
            flag = flag.slice(3); // yargs models `--no-foo` as the `foo` option
        }
        if (flagAliases.has(flag)) {
            provided.add(flagAliases.get(flag));
            continue;
        }
        const camel = toCamelCase(flag);
        if (knownCamels.has(camel)) {
            provided.add(camel);
        }
    }

    return provided;
}

const CONFIG_MERGE_EXCLUDED = new Set([
    'config',
    'configPath',
    'antAuto',
    'antEnabled',
    'antPlus',
    'speedFallback',
    'speedCircumference',
    'speedGearFactor',
    'speedMin',
    'speedMax',
]);

/**
 * Build the normalized runtime options from parsed CLI args plus validated
 * config JSON. Explicit CLI flags win over JSON, JSON wins over yargs defaults.
 * The providedOptions Set is updated with keys whose effective value became
 * explicit (for example --ant-plus normalized to antEnabled and --speed-* to
 * speedFallback), so GymnasticonApp's own config merge keeps the same priority.
 */
export function buildRuntimeOptions({
    argv = {},
    providedOptions = [],
    configOverrides = {},
    discovery = {},
    multiRoleInfo = {},
    logger = console,
} = {}) {
    const provided = providedOptions instanceof Set ? providedOptions : new Set(providedOptions || []);
    const config = configOverrides && typeof configOverrides === 'object' ? configOverrides : {};
    const merged = {...argv};

    for (const [key, value] of Object.entries(config)) {
        if (key.startsWith('_') || CONFIG_MERGE_EXCLUDED.has(key) || value === undefined) {
            continue;
        }
        if (!provided.has(key)) {
            merged[key] = value;
        }
    }

    const detectedAdapters = Array.isArray(discovery.adapters) ? discovery.adapters : [];
    if (!merged.bikeAdapter) {
        merged.bikeAdapter = discovery.bikeAdapter;
    }
    if (!merged.serverAdapter) {
        merged.serverAdapter = discovery.serverAdapter;
    }
    if (merged.bikeAdapter) {
        merged.bikeAdapter = normalizeAdapterName(merged.bikeAdapter) || merged.bikeAdapter;
    }
    if (merged.serverAdapter) {
        merged.serverAdapter = normalizeAdapterName(merged.serverAdapter) || merged.serverAdapter;
    }
    if (merged.heartRateAdapter) {
        merged.heartRateAdapter = normalizeAdapterName(merged.heartRateAdapter) || merged.heartRateAdapter;
    }

    const explicitServerAdapters = normalizeAdapterList(merged.serverAdapters);
    const serverAdaptersExplicit = explicitServerAdapters.length > 0;
    const serverAdapterExplicit = provided.has('serverAdapter') || Boolean(config.serverAdapter);
    const serverAdapters = buildServerAdapters({
        explicit: explicitServerAdapters,
        serverAdapter: merged.serverAdapter,
        bikeAdapter: merged.bikeAdapter,
        detectedAdapters,
        bleMultiOutput: merged.bleMultiOutput,
        allowBikeMirror: Boolean(multiRoleInfo && multiRoleInfo.capable),
        serverAdapterExplicit,
    });
    if (serverAdapters.length) {
        merged.serverAdapters = serverAdapters;
        merged.serverAdapter = serverAdapters[0];
    }
    merged.serverAdapterExplicit = serverAdapterExplicit;
    merged.serverAdaptersExplicit = serverAdaptersExplicit;

    const cliAntAuto = provided.has('antAuto') ? argv.antAuto : undefined;
    let effectiveAntAuto;
    if (typeof cliAntAuto === 'boolean') {
        effectiveAntAuto = cliAntAuto;
    } else if (typeof config.antAuto === 'boolean') {
        effectiveAntAuto = config.antAuto;
    } else if (typeof argv.antAuto === 'boolean') {
        effectiveAntAuto = argv.antAuto;
    } else {
        effectiveAntAuto = true;
    }

    const cliAntEnabled = provided.has('antEnabled') ? argv.antEnabled : undefined;
    const cliAntPlus = provided.has('antPlus') ? argv.antPlus : undefined;
    let configAntEnabled;
    if (typeof config.antEnabled === 'boolean') {
        configAntEnabled = config.antEnabled;
    } else if (typeof config.antPlus === 'boolean') {
        configAntEnabled = config.antPlus;
    }
    const antOptions = resolveAntOptions({
        antEnabled: cliAntEnabled !== undefined ? cliAntEnabled : configAntEnabled,
        antPlus: cliAntPlus,
        antAuto: effectiveAntAuto,
        providedOptions: provided,
    });
    merged.antAuto = antOptions.antAuto;
    merged.antEnabled = antOptions.antEnabled;
    if (antOptions.antEnabledExplicit) {
        provided.add('antEnabled');
    }

    const speedFallbackResolution = resolveSpeedFallbackOptions({
        providedOptions: provided,
        values: {
            speedCircumference: argv.speedCircumference,
            speedGearFactor: argv.speedGearFactor,
            speedMin: argv.speedMin,
            speedMax: argv.speedMax,
        },
        configFallback: config.speedFallback,
        markProvided: (key) => provided.add(key),
    });
    if (speedFallbackResolution.explicit) {
        merged.speedFallback = speedFallbackResolution.speedFallback;
    } else if (config.speedFallback && typeof config.speedFallback === 'object') {
        merged.speedFallback = config.speedFallback;
    } else {
        delete merged.speedFallback;
    }
    delete merged.antPlus;
    delete merged.speedCircumference;
    delete merged.speedGearFactor;
    delete merged.speedMin;
    delete merged.speedMax;

    const adapterPool = new Set(detectedAdapters);
    if (merged.bikeAdapter) adapterPool.add(merged.bikeAdapter);
    if (merged.serverAdapter) adapterPool.add(merged.serverAdapter);
    if (Array.isArray(merged.serverAdapters)) {
        merged.serverAdapters.forEach(adapter => adapterPool.add(adapter));
    }
    const hasMultiAdapter = Boolean(discovery.multiAdapter) || adapterPool.size >= 2;
    merged.multiAdapter = hasMultiAdapter;
    if (!hasMultiAdapter && merged.heartRateEnabled === true && logger && typeof logger.warn === 'function') {
        logger.warn('[gym-cli] Heart-rate bridge forced on with a single adapter; expect BLE contention.');
    }
    return merged;
}

/**
 * Builds the application options object by filtering out yargs-specific properties
 *
 * @param {Object} args - The parsed command line arguments
 * @param {string} args._ - Contains all non-option arguments (removed)
 * @param {string} args.$0 - The script name (removed)
 * @param {Object} args.config - The config file contents (removed)
 * @param {Object} rest - All other arguments that will be passed to the app
 * @returns {Object} Clean options object for the application
 */
export function buildAppOptions(args) {
    const options = {...args};
    delete options._;
    delete options.$0;
    delete options.config;
    delete options.speedCircumference;
    delete options.speedGearFactor;
    delete options.speedMin;
    delete options.speedMax;
    delete options.antPlus;
    for (const key of Object.keys(options)) {
        if (key.includes('-')) {
            delete options[key]; // yargs camel-case-expansion emits both spellings; App takes camelCase only.
        }
    }
    return options;
}

/**
 * Main Application Entry Point
 * ---------------------------
 * This async function initializes and runs the entire application.
 * It handles:
 * 1. Command line argument parsing
 * 2. Environment setup
 * 3. Bluetooth initialization
 * 4. Application startup
 * 5. Graceful shutdown
 */
const isMainModule = () => {
    if (!process.argv[1]) {
        return false;
    }
    try {
        const invoked = realpathSync(process.argv[1]);
        const own = realpathSync(fileURLToPath(import.meta.url));
        return process.platform === 'win32' ? invoked.toLowerCase() === own.toLowerCase() : invoked === own;
    } catch (_error) {
        const invoked = path.resolve(process.argv[1]);
        const own = path.resolve(fileURLToPath(import.meta.url));
        return process.platform === 'win32' ? invoked.toLowerCase() === own.toLowerCase() : invoked === own;
    }
};

export const main = async () => {
    console.log('[gym-cli] Gymnasticon CLI starting...');
    const rawArgs = hideBin(process.argv); // Capture the raw argv first so we can see what the user actually typed.
    const packageVersion = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8')).version;
    const {argv, providedOptions} = parseCliArgs(rawArgs, packageVersion);

    const configPath = resolveConfigPath({argv, providedOptions});
    console.log('[gym-cli] Using config path:', configPath);
    const configOverrides = await loadConfigForCli(configPath); // Read config early so BLE env vars match the validated file.

    const discovery = detectAdapters(); // Gather available adapters and ANT+ presence for sensible defaults.
    const multiRoleInfo = isSingleAdapterMultiRoleCapable();
    const runtimeOptions = buildRuntimeOptions({
        argv,
        providedOptions,
        configOverrides,
        discovery,
        multiRoleInfo,
    });

    // Configure Bluetooth Adapters and Settings
    // ----------------------------------------
    // If a specific Bluetooth adapter is specified for the bike connection
    if (runtimeOptions.bikeAdapter) {
        // Teaching note: noble expects a numeric HCI index (0, 1, ...), so we
        // normalize "hci0" style names before exporting the environment var.
        const nobleAdapterId = normalizeAdapterId(runtimeOptions.bikeAdapter);
        if (nobleAdapterId === undefined) {
            console.warn('[gym-cli] Unable to normalize bike adapter ID:', runtimeOptions.bikeAdapter);
        } else {
            // Set the Noble (BLE client) adapter ID
            // Noble is used to connect to the exercise bike
            process.env.NOBLE_HCI_DEVICE_ID = nobleAdapterId;
        }

    }

    // If a specific Bluetooth adapter is specified for the server (connects to apps)
    if (runtimeOptions.serverAdapter) {
        // Teaching note: bleno also expects a numeric HCI index in the env var,
        // so normalize "hci1" -> "1" to avoid "unknown" adapter state.
        const blenoAdapterId = normalizeAdapterId(runtimeOptions.serverAdapter);
        if (blenoAdapterId === undefined) {
            console.warn('[gym-cli] Unable to normalize server adapter ID:', runtimeOptions.serverAdapter);
        } else {
            // Set the Bleno (BLE peripheral) adapter ID
            // Bleno is used to advertise to and connect with fitness apps
            process.env.BLENO_HCI_DEVICE_ID = blenoAdapterId;
        }

        // Set maximum number of simultaneous connections if not already set
        // This allows multiple apps to connect at once (e.g., Zwift + heart rate app)
        if (!process.env.BLENO_MAX_CONNECTIONS) {
            process.env.BLENO_MAX_CONNECTIONS = '3';
        }
    }

    // Teaching note: multi-role is only needed when one adapter handles both
    // scanning (bike) and advertising (server). With two adapters, leaving it
    // off avoids unnecessary HCI quirks on older stacks.
    const serverAdapterList = Array.isArray(runtimeOptions.serverAdapters)
        ? runtimeOptions.serverAdapters
        : [runtimeOptions.serverAdapter].filter(Boolean);
    const usesSingleAdapter = Boolean(
        runtimeOptions.bikeAdapter &&
        serverAdapterList.includes(runtimeOptions.bikeAdapter)
    );
    if (usesSingleAdapter) {
        process.env.NOBLE_MULTI_ROLE = '1';
    } else {
        delete process.env.NOBLE_MULTI_ROLE;
    }

    // Initialize Bluetooth Stack
    // -------------------------
    // This sets up the BLE (Bluetooth Low Energy) subsystem
    const { noble } = await initializeBluetooth(runtimeOptions.bikeAdapter);
    console.log('[gym-cli] Bluetooth initialized; noble state:', noble?.state);

    // Delay importing the heavy Gymnasticon runtime until after the environment
    // variables above are set so noble/bleno honor the adapter overrides.
    const { GymnasticonApp } = await import('./gymnasticon-app.js');

    let heartRateNoble;
    if (runtimeOptions.heartRateAdapter && runtimeOptions.heartRateAdapter !== runtimeOptions.bikeAdapter) {
        try {
            const hrBluetooth = await initializeBluetooth(runtimeOptions.heartRateAdapter, {forceNewInstance: true});
            heartRateNoble = hrBluetooth.noble;
        } catch (err) {
            console.warn('[Gymnasticon] Unable to initialize heart-rate adapter', runtimeOptions.heartRateAdapter, err);
        }
    }

    // Create and Start Application
    // ---------------------------
    const appOptions = {
        ...buildAppOptions(runtimeOptions),
        noble,
        heartRateNoble,
        configPath,
        providedOptions: Array.from(providedOptions), // Pass the explicit CLI keys through so config merging can respect user intent.
    };
    const app = new GymnasticonApp(appOptions);

    let shutdownPromise;
    const shutdown = (signal) => {
        if (!shutdownPromise) {
            console.log(`[gym-cli] ${signal} received; shutting down...`);
            shutdownPromise = app.stop().catch((error) => {
                console.error('[gym-cli] shutdown failed:', error);
                process.exitCode = 1;
            });
        }
        return shutdownPromise;
    };

    ['SIGINT', 'SIGTERM'].forEach((signal) => {
        process.once(signal, () => {
            void shutdown(signal);
        });
    });

    // start() owns the long-running connection loop, so signal handlers must
    // be active before awaiting it.
    await app.start();
};

// Run the Application
// -----------------
// Call our main function and handle any unhandled errors
if (isMainModule()) {
    main().catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
}