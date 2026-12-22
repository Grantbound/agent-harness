#!/usr/bin/env node
/**
 * Compiles dist/bundle/grantbound.cjs into a zero-dependency native executable
 * using Node.js >= 22 Single Executable Applications (SEA) + postject.
 */
import { spawnSync } from 'node:child_process';
import { copyFile, chmod, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const bundleFile = resolve(root, 'dist', 'bundle', 'grantbound.mjs');
if (!existsSync(bundleFile)) {
  console.error('Missing dist/bundle/grantbound.mjs — run `npm run build:all && npm run bundle:cli` first.');
  process.exit(1);
}

const seaDir = resolve(process.env.GRANTBOUND_SEA_OUT_DIR || resolve(root, 'dist', 'sea'));
await mkdir(seaDir, { recursive: true });

const seaConfigPath = resolve(seaDir, 'sea-config.json');
const seaEntryPath = resolve(seaDir, 'sea-entry.cjs');
const blobPath = resolve(seaDir, 'sea-prep.blob');
const binName = process.platform === 'win32' ? 'grantbound.exe' : 'grantbound';
const outBin = resolve(seaDir, binName);
const targetNodeBin = process.env.GRANTBOUND_SEA_NODE_BIN
  ? resolve(process.env.GRANTBOUND_SEA_NODE_BIN)
  : process.execPath;
if (!existsSync(targetNodeBin)) {
  console.error(`Target Node binary not found: ${targetNodeBin}`);
  process.exit(1);
}

// Node 22 SEA executes a CJS entry point; load our ESM bundle from embedded SEA assets via a data: URL.
const seaEntrySource = `'use strict';
process.env.GRANTBOUND_SEA = '1';

// Suppress experimental node:sqlite warning inside SEA before ESM loads
const origEmitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === 'string' ? warning : (warning && warning.message) || '';
  if (/sqlite/i.test(msg) && /experimental/i.test(String(args[0] || '') + ' ' + msg)) return;
  return origEmitWarning(warning, ...args);
};

const sea = require('node:sea');
const bundleSource = sea.getAsset('grantbound.mjs', 'utf8');
const dataUrl = 'data:text/javascript;base64,' + Buffer.from(bundleSource, 'utf8').toString('base64');

import(dataUrl).catch((err) => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
`;
await writeFile(seaEntryPath, seaEntrySource, 'utf8');

await writeFile(
  seaConfigPath,
  `${JSON.stringify({
    main: seaEntryPath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useCodeCache: false,
    assets: {
      'grantbound.mjs': bundleFile,
    },
  }, null, 2)}\n`,
  'utf8',
);

const prep = spawnSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });
if (prep.status !== 0) process.exit(prep.status ?? 1);

await copyFile(targetNodeBin, outBin);
if (process.platform === 'darwin') {
  const rmSig = spawnSync('codesign', ['--remove-signature', outBin], { stdio: 'inherit' });
  if (rmSig.status !== 0) {
    console.error(`codesign --remove-signature failed (exit ${rmSig.status ?? 1})`);
    process.exit(rmSig.status ?? 1);
  }
}

const postjectArgs = [
  'postject@1.0.0-alpha.6',
  outBin,
  'NODE_SEA_BLOB',
  blobPath,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ...(process.platform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : []),
];
const inject = spawnSync('npx', ['--yes', ...postjectArgs], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});
if (inject.status !== 0) {
  console.error('postject injection failed. Install postject (`npm i -g postject`) and re-run.');
  process.exit(inject.status ?? 1);
}

if (process.platform === 'darwin') {
  const signRes = spawnSync('codesign', ['--sign', '-', outBin], { stdio: 'inherit' });
  if (signRes.status !== 0) {
    console.error(`codesign --sign failed (exit ${signRes.status ?? 1})`);
    process.exit(signRes.status ?? 1);
  }
}
if (process.platform !== 'win32') {
  await chmod(outBin, 0o755);
}

console.log(`Built standalone SEA binary: ${outBin}`);
