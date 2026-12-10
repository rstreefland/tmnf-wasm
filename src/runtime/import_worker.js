// Dedicated Web Worker for fast, non-blocking client-side installation into OPFS
// Supports:
//   1. Importing official tmnationsforever_setup.exe (via WASM LZMA1 + Inno 5.2.3 + MSZIP CAB)
//   2. Importing an already-installed folder of files (FileList / webkitRelativePath)

import {
  openInnoSetupInstaller,
  extractCabFile,
  md5Bytes,
  buildSkinsChecksumXmlFromEntries,
} from './inno_extractor.js';
import { buildManifestFromFileList, writeOpfsFile } from './opfs_store.js';

const GAME_DIR = 'tmnf_game';
const META_DIR = 'tmnf_meta';

self.onmessage = async (ev) => {
  const msg = ev.data || {};
  try {
    if (msg.type === 'import-exe') {
      await handleImportExe(msg.file, msg.lzmaWasmUrl);
    } else if (msg.type === 'import-folder') {
      await handleImportFolder(msg.files);
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: err?.message || String(err) });
  }
};

async function handleImportExe(file, lzmaWasmUrl) {
  self.postMessage({ type: 'progress', pct: 2, text: 'Loading WASM LZMA1 decompressor & scanning installer...' });
  const lzmaResp = await fetch(lzmaWasmUrl);
  if (!lzmaResp.ok) throw new Error(`Failed to fetch lzma_dec.wasm (HTTP ${lzmaResp.status})`);
  const lzmaBytes = await lzmaResp.arrayBuffer();

  const reader = {
    size: file.size,
    async readSlice(offset, length) {
      const ab = await file.slice(offset, offset + length).arrayBuffer();
      return new Uint8Array(ab);
    },
  };

  const installer = await openInnoSetupInstaller(reader, lzmaBytes);
  self.postMessage({
    type: 'progress',
    pct: 6,
    text: `Found ${installer.versionStr} (${installer.files.length} files). Clearing previous cache...`,
  });

  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry(GAME_DIR, { recursive: true }); } catch {}
  try { await root.removeEntry(META_DIR, { recursive: true }); } catch {}

  const dirCache = new Map();
  const getDirCached = async (dirPath) => {
    const key = dirPath.toLowerCase();
    if (dirCache.has(key)) return dirCache.get(key);
    const parts = dirPath ? dirPath.split('/').filter(Boolean) : [];
    let cur = await root.getDirectoryHandle(GAME_DIR, { create: true });
    for (const p of parts) {
      cur = await cur.getDirectoryHandle(p, { create: true });
    }
    dirCache.set(key, cur);
    return cur;
  };

  const writeFast = async (relPath, bytes) => {
    const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const idx = clean.lastIndexOf('/');
    const parent = idx >= 0 ? clean.slice(0, idx) : '';
    const name = idx >= 0 ? clean.slice(idx + 1) : clean;
    const dir = await getDirCached(parent);
    const fh = await dir.getFileHandle(name, { create: true });
    if (typeof fh.createSyncAccessHandle === 'function') {
      const sah = await fh.createSyncAccessHandle();
      try {
        sah.truncate(0);
        sah.write(bytes, { at: 0 });
      } finally {
        sah.close();
      }
    } else {
      const w = await fh.createWritable();
      await w.write(bytes);
      await w.close();
    }
  };

  const installedList = [];
  let lastReport = 0;
  const t0 = performance.now();

  await installer.extractAll(
    async (relPath, bytes) => {
      await writeFast(relPath, bytes);
      installedList.push({ path: relPath, size: bytes.length });
    },
    (done, total, relPath, totalBytes) => {
      const now = performance.now();
      if (now - lastReport > 120 || done === total) {
        lastReport = now;
        const pct = 8 + (done / Math.max(1, total)) * 88;
        const mb = (totalBytes / 1048576).toFixed(0);
        self.postMessage({
          type: 'progress',
          pct,
          text: `Extracting ${done}/${total} (${mb} MB): ${relPath}`,
        });
      }
    }
  );

  self.postMessage({ type: 'progress', pct: 97, text: 'Writing VFS manifest & skins checksum cache...' });
  const manifest = buildManifestFromFileList(installedList);
  const meta = {
    version: 1,
    sourceName: file.name,
    installedAt: new Date().toISOString(),
    fileCount: installedList.length,
    totalBytes: installedList.reduce((a, f) => a + f.size, 0),
    ...manifest,
  };

  await writeOpfsFile(root, META_DIR, 'manifest.json', new TextEncoder().encode(JSON.stringify(meta)));
  await writeOpfsFile(root, META_DIR, 'checksum.txt', new TextEncoder().encode(installer.checksumXml));

  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  self.postMessage({
    type: 'done',
    meta,
    secs,
  });
}

async function handleImportFolder(files) {
  // Normalize paths by finding the directory containing TmForever.exe
  const entries = [];
  let prefix = null;
  for (const f of files) {
    const rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/').replace(/^\/+/, '');
    if (rel.toLowerCase().endsWith('/tmforever.exe') || rel.toLowerCase() === 'tmforever.exe') {
      const idx = rel.lastIndexOf('/');
      prefix = idx >= 0 ? rel.slice(0, idx + 1) : '';
      break;
    }
  }
  if (prefix === null) {
    throw new Error('Selected folder does not contain TmForever.exe. Please select your TrackMania Nations Forever install folder.');
  }

  for (const f of files) {
    const rel = (f.webkitRelativePath || f.name).replace(/\\/g, '/').replace(/^\/+/, '');
    if (prefix && !rel.startsWith(prefix)) continue;
    const trimmed = rel.slice(prefix.length);
    if (!trimmed || trimmed.endsWith('/.DS_Store') || trimmed === '.DS_Store') continue;
    entries.push({ file: f, relPath: trimmed });
  }

  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry(GAME_DIR, { recursive: true }); } catch {}
  try { await root.removeEntry(META_DIR, { recursive: true }); } catch {}

  const dirCache = new Map();
  const getDirCached = async (dirPath) => {
    const key = dirPath.toLowerCase();
    if (dirCache.has(key)) return dirCache.get(key);
    const parts = dirPath ? dirPath.split('/').filter(Boolean) : [];
    let cur = await root.getDirectoryHandle(GAME_DIR, { create: true });
    for (const p of parts) cur = await cur.getDirectoryHandle(p, { create: true });
    dirCache.set(key, cur);
    return cur;
  };

  const installedList = [];
  const skinChecksums = [];
  let hasD3dx = false;
  let lastReport = 0;
  const t0 = performance.now();

  for (let i = 0; i < entries.length; i++) {
    const { file, relPath } = entries[i];
    let bytes = new Uint8Array(await file.arrayBuffer());
    const low = relPath.toLowerCase();
    if (low === 'd3dx9_30.dll') hasD3dx = true;
    if (low === 'nadeo.ini') {
      const txt = new TextDecoder('latin1').decode(bytes);
      if (!/distro\s*=/i.test(txt)) {
        bytes = new TextEncoder().encode(txt.trimEnd() + '\r\nDistro=MILIN\r\n');
      }
    }
    if (low.endsWith('apr2006_d3dx9_30_x86.cab') && !hasD3dx) {
      try {
        const dll = extractCabFile(bytes, 'd3dx9_30.dll');
        if (dll) {
          const dir = await getDirCached('');
          const fh = await dir.getFileHandle('d3dx9_30.dll', { create: true });
          if (typeof fh.createSyncAccessHandle === 'function') {
            const sah = await fh.createSyncAccessHandle();
            try { sah.truncate(0); sah.write(dll, { at: 0 }); } finally { sah.close(); }
          } else {
            const w = await fh.createWritable(); await w.write(dll); await w.close();
          }
          installedList.push({ path: 'd3dx9_30.dll', size: dll.length });
          hasD3dx = true;
        }
      } catch {}
    }

    const idx = relPath.lastIndexOf('/');
    const parent = idx >= 0 ? relPath.slice(0, idx) : '';
    const name = idx >= 0 ? relPath.slice(idx + 1) : relPath;
    const dir = await getDirCached(parent);
    const fh = await dir.getFileHandle(name, { create: true });
    if (typeof fh.createSyncAccessHandle === 'function') {
      const sah = await fh.createSyncAccessHandle();
      try { sah.truncate(0); sah.write(bytes, { at: 0 }); } finally { sah.close(); }
    } else {
      const w = await fh.createWritable(); await w.write(bytes); await w.close();
    }
    installedList.push({ path: relPath, size: bytes.length });
    if (low.startsWith('gamedata/skins/')) {
      skinChecksums.push({ path: relPath, size: bytes.length, md5: md5Bytes(bytes) });
    }

    const now = performance.now();
    if (now - lastReport > 120 || i + 1 === entries.length) {
      lastReport = now;
      self.postMessage({
        type: 'progress',
        pct: 5 + ((i + 1) / Math.max(1, entries.length)) * 90,
        text: `Importing ${i + 1}/${entries.length}: ${relPath}`,
      });
    }
  }

  const manifest = buildManifestFromFileList(installedList);
  const meta = {
    version: 1,
    sourceName: 'Local Install Folder',
    installedAt: new Date().toISOString(),
    fileCount: installedList.length,
    totalBytes: installedList.reduce((a, f) => a + f.size, 0),
    ...manifest,
  };
  await writeOpfsFile(root, META_DIR, 'manifest.json', new TextEncoder().encode(JSON.stringify(meta)));
  if (skinChecksums.length > 0) {
    const xml = buildSkinsChecksumXmlFromEntries(skinChecksums);
    await writeOpfsFile(root, META_DIR, 'checksum.txt', new TextEncoder().encode(xml));
  }

  self.postMessage({
    type: 'done',
    meta,
    secs: ((performance.now() - t0) / 1000).toFixed(1),
  });
}
