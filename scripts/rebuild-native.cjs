// Helper script to rebuild native modules (CommonJS) - use .cjs when package.json "type": "module"
const { spawnSync } = require('child_process'); // import the synchronous process spawner so we can run npm rebuild commands inline
const path = require('path'); // bring in path helpers for cross-platform safe file resolution
const fs = require('fs'); // load the filesystem module to check if dependencies exist before rebuilding

const nodeVersion = process.versions.node; // capture the current Node runtime version string (e.g. "14.21.3")
const nodeMajor = Number(nodeVersion.split('.')[0]); // extract the major version number for logging
const npmCommand = 'npm';
const npmSpawnOptions = process.platform === 'win32' ? {shell: true} : {};

const modulesToRebuild = [
  '@abandonware/noble', // BLE scanning library used for ANT+/Bluetooth communication
  '@abandonware/bleno', // BLE peripheral library that advertises the virtual device
  'serialport' // Serial interface used for trainer and bike hardware communication
]; // collect the pinned native modules that should be rebuilt for the active Node version

console.log(`Rebuilding native modules for the Node ${nodeMajor} runtime...`); // inform the user which Node major version triggered this rebuild pass
const failures = [];

// Ensure node-gyp is available globally (best-effort)
try {
  require.resolve('node-gyp');
} catch (e) {
  console.log('node-gyp not found globally; continuing — npm rebuild will use local node-gyp if available.');
}

modulesToRebuild.forEach(moduleName => {
  const modulePath = path.join(__dirname, '..', 'node_modules', moduleName);
  if (!fs.existsSync(modulePath)) {
    console.log(`Skipping ${moduleName} - not installed`);
    return;
  }

  console.log(`\nRebuilding ${moduleName}...`);
  const env = {
    ...process.env,
    npm_config_build_from_source: 'true'
  };
  if (!env.CXXFLAGS) {
    env.CXXFLAGS = '-std=gnu++14';
  }

  const result = spawnSync(npmCommand, ['rebuild', moduleName, '--build-from-source'], {
    stdio: 'inherit',
    env,
    ...npmSpawnOptions
  });

  if (result.error || result.status !== 0) {
    const detail = result.error?.message || `exit ${result.status}`;
    failures.push(`${moduleName} (${detail})`);
    console.error(`Failed to rebuild ${moduleName} (${detail})`);
  } else {
    console.log(`Successfully rebuilt ${moduleName}`);
  }
});

if (failures.length) {
  console.error(`\nNative module rebuild failed: ${failures.join(', ')}`);
  process.exitCode = 1;
} else {
  console.log('\nNative module rebuild complete');
}
