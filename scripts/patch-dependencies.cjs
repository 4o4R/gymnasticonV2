// Patch installed dependencies that have known bugs. Runs from postinstall on
// Node 14 / npm 6 (CommonJS, no syntax newer than ES2020).
'use strict';

const fs = require('fs');
const path = require('path');

const PACKAGE_NAME = 'gd-ant-plus';
const EXPECTED_VERSION = '0.0.29';
const PATCH_MARKER = 'gym-patch:gd-ant-plus-checksum';
const BUGGY_PATTERN = /\(\s*checksum\s*\^\s*byte\s*\)\s*%\s*0xFF/;
const FIXED_EXPRESSION = '(checksum ^ byte) & 0xFF';
const ALREADY_FIXED_PATTERN = /\(\s*checksum\s*\^\s*byte\s*\)\s*(?:&\s*0xFF|%\s*256)/i;

function findPackageDir(rootDir) {
  const candidates = [path.join(rootDir, 'node_modules', PACKAGE_NAME)];
  try {
    const resolved = require.resolve(PACKAGE_NAME + '/package.json', {paths: [rootDir]});
    candidates.push(path.dirname(resolved));
  } catch (_error) {
    // Not resolvable; the direct node_modules candidate above is still checked.
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function readPackageInfo(packageDir) {
  const packageFile = path.join(packageDir, 'package.json');
  if (!fs.existsSync(packageFile)) {
    throw new Error(`[patch-dependencies] ${PACKAGE_NAME} is present but package.json is missing: ${packageFile}`);
  }
  let info;
  try {
    info = JSON.parse(fs.readFileSync(packageFile, 'utf8'));
  } catch (error) {
    throw new Error(`[patch-dependencies] could not parse ${packageFile}: ${error.message}`);
  }
  if (info.name !== PACKAGE_NAME) {
    throw new Error(`[patch-dependencies] unexpected package at ${packageDir}: ${info.name}`);
  }
  return info;
}

function patchFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  if (content.includes(PATCH_MARKER)) {
    return 'already-patched';
  }
  if (!BUGGY_PATTERN.test(content)) {
    if (ALREADY_FIXED_PATTERN.test(content)) {
      return 'already-fixed';
    }
    throw new Error(`[patch-dependencies] unexpected checksum code in ${filePath}; expected the gd-ant-plus 0.0.29 "(checksum ^ byte) % 0xFF" expression`);
  }
  const globalPattern = new RegExp(BUGGY_PATTERN.source, 'g');
  const replacement = `${FIXED_EXPRESSION} /* ${PATCH_MARKER} */`;
  const updated = content.replace(globalPattern, replacement);
  if (updated.includes('% 0xFF') || !updated.includes(PATCH_MARKER)) {
    throw new Error(`[patch-dependencies] checksum patch verification failed for ${filePath}`);
  }
  fs.writeFileSync(filePath, updated, 'utf8');
  return 'patched';
}

function patchDependencies(options = {}) {
  const rootDir = options.rootDir || path.resolve(__dirname, '..');
  const log = options.log || console.log;
  const warn = options.warn || console.warn;
  const packageDir = findPackageDir(rootDir);
  if (!packageDir) {
    warn(`[patch-dependencies] ${PACKAGE_NAME} is not installed; skipping checksum patch.`);
    return {status: 'missing', patched: [], alreadyPatched: []};
  }
  const info = readPackageInfo(packageDir);
  if (info.version !== EXPECTED_VERSION) {
    warn(`[patch-dependencies] ${PACKAGE_NAME}@${info.version} differs from the known-buggy ${EXPECTED_VERSION}; checking the checksum implementation anyway.`);
  }

  const targets = [
    {relative: path.join('build', 'ant.js'), required: true},
    {relative: path.join('src', 'ant.ts'), required: false},
  ];
  const patched = [];
  const alreadyPatched = [];
  for (const target of targets) {
    const filePath = path.join(packageDir, target.relative);
    if (!fs.existsSync(filePath)) {
      if (target.required) {
        throw new Error(`[patch-dependencies] expected file not found: ${filePath}. Reinstall ${PACKAGE_NAME}@${EXPECTED_VERSION}.`);
      }
      warn(`[patch-dependencies] optional source file not found, skipping: ${filePath}`);
      continue;
    }
    const result = patchFile(filePath);
    if (result === 'patched') {
      patched.push(target.relative);
      log(`[patch-dependencies] patched gd-ant-plus checksum in ${target.relative}`);
    } else {
      alreadyPatched.push(target.relative);
    }
  }
  if (alreadyPatched.length) {
    log(`[patch-dependencies] gd-ant-plus@${info.version} checksum already applied (${alreadyPatched.join(', ')})`);
  }
  return {status: patched.length ? 'patched' : 'already-patched', patched, alreadyPatched};
}

if (require.main === module) {
  try {
    patchDependencies();
  } catch (error) {
    console.error(error && error.message ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  PACKAGE_NAME,
  EXPECTED_VERSION,
  PATCH_MARKER,
  patchDependencies,
  patchFile,
  findPackageDir,
};
