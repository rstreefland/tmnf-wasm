// Bundles src/server/net_proxy.mjs + relay.mjs into a single standalone CJS script
// and compiles it into a native OS executable via Node.js Single Executable Applications (SEA).
// Supports:
//   - Node 25.5+ native `node --build-sea` (zero external tools!)
//   - Node 22/24 `--experimental-sea-config` + `postject` fallback

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = path.resolve('.');
const OUT_DIR = path.join(ROOT, 'dist-relay');
fs.mkdirSync(OUT_DIR, { recursive: true });

// 1. Bundle net_proxy.mjs + relay.mjs into one zero-dependency CommonJS file
function bundleRelayCjs() {
  const netProxySrc = fs.readFileSync(path.join(ROOT, 'src/server/net_proxy.mjs'), 'utf8');
  const relaySrc = fs.readFileSync(path.join(ROOT, 'relay.mjs'), 'utf8');

  // Convert ESM imports/exports to clean CommonJS, deduplicating shared node:* imports
  const seenRequires = new Set();
  const convertEsm = (src) =>
    src
      .replace(/^import\s+(\w+)\s+from\s+['"]node:([^'"]+)['"];?\s*$/gm, (_m, name, mod) => {
        if (seenRequires.has(name)) return '';
        seenRequires.add(name);
        return `const ${name} = require('node:${mod}');`;
      })
      .replace(/^import\s+\{[^}]+\}\s+from\s+['"]\.\/src\/server\/net_proxy\.mjs['"];?\s*$/gm, '')
      .replace(/^export\s+(const|function|async function)\s+/gm, '$1 ')
      .replace(/import\.meta\.url === `file:\/\/\$\{process\.argv\[1\]\}`/g, 'true');

  const bundled = [
    "'use strict';",
    '// Bundled standalone TrackMania Nations Forever Online Relay (zero external deps)',
    convertEsm(netProxySrc),
    convertEsm(relaySrc),
  ].join('\n\n');

  const cjsPath = path.join(OUT_DIR, 'tmnf-relay.cjs');
  fs.writeFileSync(cjsPath, bundled, 'utf8');
  return cjsPath;
}

function getDefaultBinaryName() {
  const plat = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
  const ext = process.platform === 'win32' ? '.exe' : '';
  return `tmnf-relay-${plat}-${process.arch}${ext}`;
}

const cjsPath = bundleRelayCjs();
if (process.argv.includes('--bundle-only')) {
  console.log(`Bundled standalone CJS relay: ${cjsPath}`);
  process.exit(0);
}
const outName = process.env.RELAY_OUT_NAME || getDefaultBinaryName();
const outExe = path.join(OUT_DIR, outName);

// Check if current Node supports native `--build-sea` (Node 25.5+)
const helpOut = spawnSync(process.execPath, ['--help'], { encoding: 'utf8' }).stdout || '';
const hasBuildSea = helpOut.includes('--build-sea');

if (hasBuildSea) {
  const cfgPath = path.join(OUT_DIR, 'sea-config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      main: cjsPath,
      output: outExe,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
    }, null, 2)
  );
  execFileSync(process.execPath, ['--build-sea', cfgPath], { stdio: 'inherit' });
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', '--force', outExe], { stdio: 'inherit' });
  }
} else {
  const blobPath = path.join(OUT_DIR, 'sea-prep.blob');
  const cfgPath = path.join(OUT_DIR, 'sea-config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      main: cjsPath,
      output: blobPath,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
    }, null, 2)
  );
  execFileSync(process.execPath, ['--experimental-sea-config', cfgPath], { stdio: 'inherit' });
  fs.copyFileSync(process.execPath, outExe);
  if (process.platform !== 'win32') fs.chmodSync(outExe, 0o755);
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--remove-signature', outExe], { stdio: 'inherit' });
  }
  const postjectArgs = [
    '-y',
    'postject',
    outExe,
    'NODE_SEA_BLOB',
    blobPath,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ];
  if (process.platform === 'darwin') {
    postjectArgs.push('--macho-segment-name', 'NODE_SEA');
  }
  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  execFileSync(npxCmd, postjectArgs, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (process.platform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', '--force', outExe], { stdio: 'inherit' });
  }
}

const sizeMb = (fs.statSync(outExe).size / 1048576).toFixed(1);
console.log(`Built standalone relay executable: ${outExe} (${sizeMb} MB)`);
