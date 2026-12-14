import { VirtualFS } from './src/runtime/vfs.js';
import { BrowserDiskBackend } from './src/runtime/browser_vfs.js';
import { TmWasmRuntime } from './src/runtime/engine.js';
import { WebGL2D3D9Renderer } from './src/runtime/webgl2_renderer.js';
import { attachInputBridge } from './src/runtime/input_bridge.js';
import {
  loadInstalledGameMeta,
  loadChecksumCacheXml,
  readGameBinary,
  openAllOpfsGameFiles,
  loadAllUserDataFiles,
  saveUserDataFile,
  removeUserDataFile,
  clearInstalledGameData,
} from './src/runtime/opfs_store.js';

const stage = document.getElementById('stage');
const canvas = document.getElementById('glCanvas');
const overlay = document.getElementById('overlay');
const loadStatus = document.getElementById('loadStatus');
const loadBar = document.getElementById('loadBar');
const logBox = document.getElementById('logBox');
const btnStart = document.getElementById('btnStart');
const btnStats = document.getElementById('btnStats');
const statsOverlay = document.getElementById('statsOverlay');
const btnAudio = document.getElementById('btnAudio');
const btnFullscreen = document.getElementById('btnFullscreen');
const btnPause = document.getElementById('btnPause');
const selRes = document.getElementById('selRes');
const selQuality = document.getElementById('selQuality');
const selAA = document.getElementById('selAA');

const dropzone = document.getElementById('dropzone');
const installedCard = document.getElementById('installedCard');
const installedInfo = document.getElementById('installedInfo');
const btnPickExe = document.getElementById('btnPickExe');
const btnPickFolder = document.getElementById('btnPickFolder');
const btnReimport = document.getElementById('btnReimport');
const inputExe = document.getElementById('inputExe');
const inputFolder = document.getElementById('inputFolder');
const btnSetupOnline = document.getElementById('btnSetupOnline');
const onlinePanel = document.getElementById('onlinePanel');
const onlineStatusPill = document.getElementById('onlineStatusPill');
const linkRelayDownload = document.getElementById('linkRelayDownload');
const inputRelay = document.getElementById('inputRelay');
const btnVerifyRelay = document.getElementById('btnVerifyRelay');
const btnClearRelay = document.getElementById('btnClearRelay');
const relayMsg = document.getElementById('relayMsg');

const stFps = document.getElementById('stFps');
const stAdvFps = document.getElementById('stAdvFps');
const stMips = document.getElementById('stMips');
const stDraws = document.getElementById('stDraws');
const stLat = document.getElementById('stLat');
const stJit = document.getElementById('stJit');
const stShaders = document.getElementById('stShaders');
const stTex = document.getElementById('stTex');
const stInsn = document.getElementById('stInsn');

const params = new URLSearchParams(window.location.search);
const savedRes = params.get('res') || localStorage.getItem('tmnf_res') || '1512x945';
const savedQuality = params.get('quality') || localStorage.getItem('tmnf_quality') || 'pc2';
const savedAA = params.get('aa') || localStorage.getItem('tmnf_aa') || 'auto';
const savedRelay = (params.get('relay') ?? localStorage.getItem('tmnf_relay') ?? '').trim();

if (selRes && Array.from(selRes.options).some((o) => o.value === savedRes)) selRes.value = savedRes;
if (selQuality && Array.from(selQuality.options).some((o) => o.value === savedQuality)) selQuality.value = savedQuality;
if (selAA && Array.from(selAA.options).some((o) => o.value === savedAA)) selAA.value = savedAA;
if (inputRelay) inputRelay.value = savedRelay;

// Auto-detect OS for primary GitHub Release download button
const RELEASES_BASE = 'https://github.com/rstreefland/tmnf-wasm/releases/latest/download/';
function configureRelayDownloadLink() {
  if (!linkRelayDownload) return;
  const ua = (navigator.userAgent || '').toLowerCase();
  const plat = (navigator.platform || '').toLowerCase();
  let asset = null;
  let label = 'Download Relay Executable ↗';
  if (ua.includes('win') || plat.includes('win')) {
    asset = 'tmnf-relay-windows-x64.exe';
    label = 'Download for Windows (.exe) ↗';
  } else if (ua.includes('mac') || plat.includes('mac')) {
    asset = 'tmnf-relay-macos-arm64';
    label = 'Download for macOS (Apple Silicon) ↗';
  } else if (ua.includes('linux') || plat.includes('linux')) {
    asset = 'tmnf-relay-linux-x64';
    label = 'Download for Linux (x64) ↗';
  }
  if (asset) {
    linkRelayDownload.href = RELEASES_BASE + asset;
    linkRelayDownload.textContent = label;
  }
}
configureRelayDownloadLink();

function updateOnlineStatusUI(urlStr, verified = false) {
  if (!onlineStatusPill) return;
  const clean = (urlStr || '').trim();
  if (clean) {
    onlineStatusPill.textContent = verified ? `Online Ready (${clean})` : `Online Relay (${clean})`;
    onlineStatusPill.classList.add('connected');
  } else {
    onlineStatusPill.textContent = 'Offline (Solo)';
    onlineStatusPill.classList.remove('connected');
  }
}
updateOnlineStatusUI(savedRelay, false);

btnSetupOnline?.addEventListener('click', () => {
  if (!onlinePanel) return;
  const open = onlinePanel.classList.toggle('hidden') === false;
  btnSetupOnline.classList.toggle('active', open);
});

async function verifyAndSaveRelay() {
  const raw = (inputRelay?.value || '').trim().replace(/\/+$/, '');
  if (!raw) {
    localStorage.removeItem('tmnf_relay');
    updateOnlineStatusUI('', false);
    if (relayMsg) { relayMsg.textContent = 'Switched to Offline (Solo) mode.'; relayMsg.className = 'relay-msg'; }
    return;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    if (relayMsg) { relayMsg.textContent = 'Invalid URL. Paste the URL printed by the relay (e.g. http://127.0.0.1:8090).'; relayMsg.className = 'relay-msg err'; }
    return;
  }
  const clean = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  if (inputRelay) inputRelay.value = clean;
  if (relayMsg) { relayMsg.textContent = `Checking ${clean}/health...`; relayMsg.className = 'relay-msg'; }
  try {
    const resp = await fetch(`${clean}/health`, { cache: 'no-store' });
    const data = await resp.json();
    if (resp.ok && data && data.ok) {
      localStorage.setItem('tmnf_relay', clean);
      updateOnlineStatusUI(clean, true);
      if (relayMsg) { relayMsg.textContent = `Connected to relay (${clean}). Online gameplay is ready!`; relayMsg.className = 'relay-msg ok'; }
      appendLog(`[Net] Verified online relay at ${clean}`);
      return;
    }
    throw new Error(`HTTP ${resp.status}`);
  } catch (err) {
    localStorage.setItem('tmnf_relay', clean);
    updateOnlineStatusUI(clean, false);
    if (relayMsg) {
      relayMsg.textContent = `Saved URL, but could not reach ${clean}/health (${err?.message || 'network error'}). Make sure the relay executable is running.`;
      relayMsg.className = 'relay-msg err';
    }
  }
}

btnVerifyRelay?.addEventListener('click', verifyAndSaveRelay);
inputRelay?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') verifyAndSaveRelay();
});
btnClearRelay?.addEventListener('click', () => {
  if (inputRelay) inputRelay.value = '';
  localStorage.removeItem('tmnf_relay');
  updateOnlineStatusUI('', false);
  if (relayMsg) { relayMsg.textContent = 'Offline (Solo) mode selected.'; relayMsg.className = 'relay-msg'; }
});

function getSelectedConfig() {
  const resVal = selRes?.value || '1512x945';
  const [wStr, hStr] = resVal.split('x');
  const width = Math.max(640, parseInt(wStr, 10) || 1512);
  const height = Math.max(480, parseInt(hStr, 10) || 945);
  const quality = selQuality?.value || 'pc2';
  const aa = selAA?.value || 'auto';
  const relayUrl = (inputRelay?.value || '').trim().replace(/\/+$/, '');
  return { resVal, width, height, quality, aa, relayUrl };
}

function applyCanvasSize(w, h) {
  canvas.width = w;
  canvas.height = h;
  canvas.style.setProperty('--aspect', `${w} / ${h}`);
}
{
  const cfg = getSelectedConfig();
  applyCanvasSize(cfg.width, cfg.height);
}

for (const el of [selRes, selQuality, selAA]) {
  el?.addEventListener('change', () => {
    const cfg = getSelectedConfig();
    localStorage.setItem('tmnf_res', cfg.resVal);
    localStorage.setItem('tmnf_quality', cfg.quality);
    localStorage.setItem('tmnf_aa', cfg.aa);
    applyCanvasSize(cfg.width, cfg.height);
    if (runtime) {
      const url = new URL(window.location.href);
      url.searchParams.set('res', cfg.resVal);
      url.searchParams.set('quality', cfg.quality);
      url.searchParams.set('aa', cfg.aa);
      if (cfg.relayUrl) url.searchParams.set('relay', cfg.relayUrl);
      else url.searchParams.delete('relay');
      window.location.href = url.toString();
    }
  });
}

let runtime = null;
let paused = false;
let muted = false;
let installedMeta = null;
let importing = false;

function appendLog(msg) {
  logBox.textContent += msg + '\n';
  logBox.scrollTop = logBox.scrollHeight;
}

function setProgress(pct, text) {
  loadBar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  if (text) loadStatus.textContent = text;
}

btnStats?.addEventListener('click', () => {
  if (!statsOverlay) return;
  const open = statsOverlay.classList.toggle('hidden') === false;
  btnStats.classList.toggle('active', open);
});

btnAudio.addEventListener('click', () => {
  muted = !muted;
  btnAudio.textContent = muted ? 'Sound: Off' : 'Sound: On';
  if (runtime?.openal) runtime.openal.setMuted(muted);
});

btnFullscreen.addEventListener('click', () => {
  const target = stage || canvas;
  if (!document.fullscreenElement) target.requestFullscreen?.();
  else document.exitFullscreen?.();
});

btnPause.addEventListener('click', () => {
  paused = !paused;
  btnPause.textContent = paused ? 'Resume' : 'Pause';
});

// ---- Optional Service Worker Registration (best-effort; primary VFS reads use direct OPFS Blob URLs) ----
async function ensureServiceWorkerReady() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const swUrl = new URL('./sw.js', window.location.href).href;
    const reg = await navigator.serviceWorker.register(swUrl);
    await navigator.serviceWorker.ready;
    if (reg.active) reg.active.postMessage({ type: 'clear-cache' });
  } catch {}
}

function showInstalledState(meta) {
  installedMeta = meta;
  const mb = ((meta.totalBytes || 0) / 1048576).toFixed(0);
  installedInfo.textContent = `${meta.fileCount} files (${mb} MB) · Source: ${meta.sourceName || 'Local'}`;
  dropzone.classList.add('hidden');
  installedCard.classList.remove('hidden');
  btnStart.disabled = false;
  btnStart.textContent = 'Launch TrackMania in WebAssembly';
  setProgress(100, 'Game assets cached locally in OPFS. Ready to launch!');
}

function showImportState() {
  installedMeta = null;
  dropzone.classList.remove('hidden');
  installedCard.classList.add('hidden');
  btnStart.disabled = true;
  setProgress(0, 'Provide your own tmnationsforever_setup.exe (or installed folder) to begin.');
}

async function runImportWorker(payload) {
  if (importing) return;
  importing = true;
  btnStart.disabled = true;
  btnPickExe.disabled = true;
  btnPickFolder.disabled = true;
  setProgress(1, 'Starting client-side extraction worker...');
  appendLog(`[Import] Starting ${payload.type === 'import-exe' ? payload.file.name : 'folder import'}...`);

  const workerUrl = new URL('./src/runtime/import_worker.js', window.location.href);
  const worker = new Worker(workerUrl, { type: 'module' });

  return new Promise((resolve) => {
    worker.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type === 'progress') {
        setProgress(m.pct, m.text);
      } else if (m.type === 'done') {
        worker.terminate();
        importing = false;
        btnPickExe.disabled = false;
        btnPickFolder.disabled = false;
        appendLog(`[Import] Extracted ${m.meta.fileCount} files (${(m.meta.totalBytes / 1048576).toFixed(0)} MB) into OPFS in ${m.secs}s!`);
        if (navigator.serviceWorker?.controller) {
          navigator.serviceWorker.controller.postMessage({ type: 'clear-cache' });
        }
        showInstalledState(m.meta);
        resolve(true);
      } else if (m.type === 'error') {
        worker.terminate();
        importing = false;
        btnPickExe.disabled = false;
        btnPickFolder.disabled = false;
        appendLog(`[Import ERROR] ${m.message}`);
        setProgress(0, 'Import failed: ' + m.message);
        resolve(false);
      }
    };
    worker.onerror = (err) => {
      worker.terminate();
      importing = false;
      btnPickExe.disabled = false;
      btnPickFolder.disabled = false;
      const msg = err?.message || 'Worker crashed';
      appendLog(`[Import ERROR] ${msg}`);
      setProgress(0, 'Import failed: ' + msg);
      resolve(false);
    };
    worker.postMessage(payload);
  });
}

function importExeFile(file) {
  if (!file) return;
  const lzmaWasmUrl = new URL('./wasm/lzma_dec.wasm', window.location.href).href;
  runImportWorker({ type: 'import-exe', file, lzmaWasmUrl });
}

btnPickExe.addEventListener('click', () => inputExe.click());
btnPickFolder.addEventListener('click', () => inputFolder.click());
inputExe.addEventListener('change', () => {
  if (inputExe.files?.[0]) importExeFile(inputExe.files[0]);
  inputExe.value = '';
});
inputFolder.addEventListener('change', () => {
  if (inputFolder.files && inputFolder.files.length > 0) {
    runImportWorker({ type: 'import-folder', files: Array.from(inputFolder.files) });
  }
  inputFolder.value = '';
});

dropzone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  const f = e.dataTransfer?.files?.[0];
  if (f) importExeFile(f);
});

btnReimport.addEventListener('click', async () => {
  if (importing) return;
  await clearInstalledGameData(false);
  if (navigator.serviceWorker?.controller) {
    navigator.serviceWorker.controller.postMessage({ type: 'clear-cache' });
  }
  appendLog('[OPFS] Cleared cached game assets (your saved profiles & medals were kept).');
  showImportState();
});

// ---- Initial startup probe ----
async function initApp() {
  try {
    if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      setProgress(0, 'This browser does not support OPFS (Origin Private File System). Please use Chrome, Edge, Firefox, or Safari 16.4+.');
      return;
    }
    await ensureServiceWorkerReady();
    const meta = await loadInstalledGameMeta();
    if (meta) {
      showInstalledState(meta);
      appendLog(`[OPFS] Found cached installation (${meta.fileCount} files, ${(meta.totalBytes / 1048576).toFixed(0)} MB).`);
    } else {
      showImportState();
      appendLog('[OPFS] No game files cached yet. Drop tmnationsforever_setup.exe to install locally.');
    }
  } catch (err) {
    appendLog('[Init ERROR] ' + (err?.message || err));
    setProgress(0, 'Initialization error: ' + (err?.message || err));
  }
}

async function launch() {
  if (!installedMeta || importing) return;
  btnStart.disabled = true;
  btnStart.textContent = 'Booting...';
  btnReimport.disabled = true;

  // Unlock WebAudio inside user click gesture
  let preAudioCtx = null;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      preAudioCtx = new Ctx();
      if (preAudioCtx.state === 'suspended') preAudioCtx.resume().catch(() => {});
    }
  } catch {}

  try {
    await ensureServiceWorkerReady();
    setProgress(5, 'Loading clean-room x86_core.wasm & guest binaries from OPFS...');

    const coreUrl = new URL('./wasm/x86_core.wasm', window.location.href).href;
    const [coreResp, exeBytes, d3dx9Bytes, mapBytes, checksumXml, savedUserFiles, opfsFiles] = await Promise.all([
      fetch(coreUrl, { cache: 'no-store' }),
      readGameBinary('TmForever.exe'),
      readGameBinary('d3dx9_30.dll'),
      readGameBinary('TmForever.map'),
      loadChecksumCacheXml(),
      loadAllUserDataFiles(),
      openAllOpfsGameFiles(),
    ]);
    if (!coreResp.ok) throw new Error(`Failed to fetch x86_core.wasm (HTTP ${coreResp.status})`);
    if (!exeBytes) throw new Error('TmForever.exe missing in OPFS. Click Re-import to restore.');
    const coreBytes = await coreResp.arrayBuffer();
    const mapText = mapBytes ? new TextDecoder('latin1').decode(mapBytes) : null;
    appendLog(`[WASM] Loaded clean-room x86_core.wasm (${(coreBytes.byteLength / 1024).toFixed(1)} KB) + user TmForever.exe (${(exeBytes.length / 1048576).toFixed(1)} MB)`);

    // Include all campaign .Challenge.Gbx tracks in boot preload (even for older cached manifests!)
    const bootSet = new Set((installedMeta.bootFiles || []).map((p) => p.toLowerCase()));
    const bootFiles = [...(installedMeta.bootFiles || [])];
    for (const [k, f] of Object.entries(installedMeta.files || {})) {
      if (k.startsWith('gamedata/tracks/campaigns/') && k.endsWith('.challenge.gbx') && !bootSet.has(k)) {
        bootSet.add(k);
        bootFiles.push(f.path);
      }
    }
    setProgress(18, `Preloading ${bootFiles.length} core game assets from OPFS...`);
    const gamedataBase = new URL('./__opfs__/gamedata/', window.location.href).href;
    const disk = new BrowserDiskBackend(installedMeta, { baseUrl: gamedataBase, opfsFiles });
    await disk.preloadFiles(bootFiles, (done, total) => {
      setProgress(18 + (done / Math.max(1, total)) * 47, `Preloading game assets (${done}/${total})...`);
    });
    appendLog(`[VFS] Preloaded ${bootFiles.length} assets into RAM (${opfsFiles.size} OPFS disk handles ready for on-demand streaming).`);

    // Silently warm Stadium.pak & core track assets in background
    disk.preloadFiles([
      'Packs/Stadium.pak',
      'GameData/Skins/Vehicles/StadiumCar/Other.zip',
      'GameData/Stadium/Media/Texture/Image/LoadScreen.dds',
      'GameData/Stadium/Media/Moods/Sunset/SkyColor.tga',
      'GameData/Stadium/Media/Moods/Sunset/EnvCubic.dds',
      'GameData/Stadium/Media/Moods/Sunset/EnvCubicSpecA.dds',
      'GameData/Stadium/Media/Audio/Sound/Wav/AmbStadium.ogg',
      'GameData/Interface/Media/Texture/Image/EditorBackground.dds',
      'GameData/Vehicles/Media/Audio/Sound/WavData/SportCarEngineIdle.wav',
    ]).catch(() => {});

    const cfg = getSelectedConfig();
    applyCanvasSize(cfg.width, cfg.height);
    setProgress(70, `Initializing WebAssembly + Direct3D 9 (${cfg.width}×${cfg.height} ${cfg.quality.toUpperCase()})...`);

    const vfs = new VirtualFS(disk);
    if (checksumXml) {
      vfs.writeMemFile('C:\\Users\\Player\\Documents\\TmForever\\Config\\checksum.txt', checksumXml);
      appendLog(`[VFS] Seeded Config\\checksum.txt (${(checksumXml.length / 1024).toFixed(1)} KB) for instant skin scan.`);
    }

    // Restore persisted user profiles, medals, replays, and settings from OPFS
    if (savedUserFiles.length > 0) {
      for (const f of savedUserFiles) {
        vfs.writeMemFile('C:\\Users\\Player\\Documents\\TmForever\\' + f.path.replace(/\//g, '\\'), f.bytes);
      }
      appendLog(`[OPFS] Restored ${savedUserFiles.length} saved profile/medal files.`);
    }
    const USER_PREFIX = 'c:\\users\\player\\documents\\tmforever\\';
    const toUserRel = (winPath) => {
      const lower = winPath.toLowerCase();
      if (!lower.startsWith(USER_PREFIX)) return null;
      const rel = winPath.slice(USER_PREFIX.length).replace(/\\/g, '/');
      if (!rel || rel.toLowerCase() === 'config/checksum.txt') return null;
      return rel;
    };
    vfs.onFileWrite = (winPath, data) => {
      const rel = toUserRel(winPath);
      if (!rel || data.length > 16 * 1024 * 1024) return;
      saveUserDataFile(rel, data.slice()).catch(() => {});
    };
    vfs.onFileDelete = (winPath) => {
      const rel = toUserRel(winPath);
      if (!rel) return;
      removeUserDataFile(rel).catch(() => {});
    };

    const wantOnline = cfg.relayUrl.length > 0;
    runtime = new TmWasmRuntime({
      vfs,
      width: cfg.width,
      height: cfg.height,
      quality: cfg.quality,
      aa: cfg.aa,
      online: wantOnline,
      relayUrl: cfg.relayUrl,
      requireRelay: true,
      log: (m) => {
        console.log(m);
        appendLog(m);
      },
    });

    const renderer = new WebGL2D3D9Renderer(canvas, runtime);
    appendLog(`[WebGL2] Backbuffer ${cfg.width}×${cfg.height}, ${renderer.msaaSamples}× MSAA, ${renderer.maxAniso}× AF, Quality=${cfg.quality.toUpperCase()}`);
    runtime.renderer = renderer;
    window.__tm = runtime;

    await runtime.init(coreBytes, exeBytes, { d3dx9Bytes, mapText });
    runtime.d3d9.backend = renderer;
    runtime.openal.unlock(preAudioCtx);
    attachInputBridge(canvas, runtime);

    setProgress(80, 'Executing TmForever.exe startup & shader compilation in WASM...');
    let lastTs = performance.now();
    let lastRafNow = lastTs;
    let vsyncMs = 16.67;
    let lastInsns = 0;
    let lastFrames = 0;
    let booting = true;

    function tick(now) {
      requestAnimationFrame(tick);
      const rafDelta = now - lastRafNow;
      lastRafNow = now;
      if (rafDelta >= 4 && rafDelta <= 40) {
        vsyncMs = vsyncMs * 0.92 + rafDelta * 0.08;
      }

      if (!paused && runtime && !runtime.win32.exited) {
        try {
          const tickStart = performance.now();
          let res;
          do {
            const drawsBefore = runtime.d3d9.drawCalls;
            const framesBefore = runtime.d3d9.frames;
            const budget = 25000000;
            res = runtime.stepFrame(budget);
            if (res.status === 'error') {
              appendLog(`[ERROR] Runtime stopped at EIP=0x${res.eip?.toString(16)}`);
              paused = true;
              break;
            }
            const frameDraws = runtime.d3d9.drawCalls - drawsBefore;
            const presented = runtime.d3d9.frames > framesBefore;
            if (booting || !presented || frameDraws > 22 || runtime.win32.msgQueue.length > 0) break;
          } while (performance.now() - tickStart < 65 && !runtime.win32.exited);

          if (booting) {
            const prog = Math.min(99, 80 + (runtime.mem.insnCount / 1450000000) * 19);
            setProgress(prog, `Booting TmForever.exe in WASM (${(runtime.mem.insnCount / 1e6).toFixed(0)}M insns, ${runtime.d3d9.shadersCreated.vs} VS / ${runtime.d3d9.shadersCreated.ps} PS)...`);
            if (runtime.d3d9.frames >= 2) {
              booting = false;
              overlay.classList.add('hidden');
            }
          }
        } catch (err) {
          console.error('[tick error]', err);
          appendLog('[TICK ERROR] ' + (err?.stack || err));
          paused = true;
        }
      }

      if (now - lastTs >= 500) {
        const dt = (now - lastTs) / 1000;
        const insns = runtime.mem.insnCount;
        const frames = runtime.d3d9.frames;
        const fpsStr = ((frames - lastFrames) / dt).toFixed(1);
        stFps.textContent = fpsStr;
        if (stAdvFps) stAdvFps.textContent = fpsStr;
        stMips.textContent = (((insns - lastInsns) / 1e6) / dt).toFixed(1);
        stDraws.textContent = String(runtime.d3d9.drawCalls);
        if (stLat) {
          const lat = runtime.inputLatency;
          stLat.textContent = lat.samples > 0 ? `${lat.avgTotalMs.toFixed(1)}ms` : '-';
          stLat.title = `HW→JS: ${lat.hwToJsMs.toFixed(1)}ms | JS→Game: ${lat.jsToGameMs.toFixed(1)}ms | Game→Present: ${lat.gameToPresentMs.toFixed(1)}ms | rAF: ${vsyncMs.toFixed(1)}ms`;
        }
        if (stJit && runtime.jit) {
          stJit.textContent = String(runtime.jit.totalFunctions);
          stJit.title = `${runtime.jit.totalFunctions} hot x86 functions compiled to WASM across ${runtime.jit.totalModules} modules (${runtime.jit.totalCompileMs.toFixed(0)}ms)`;
        }
        stShaders.textContent = `${runtime.d3d9.shadersCreated.vs}/${runtime.d3d9.shadersCreated.ps}`;
        stTex.textContent = String(runtime.d3d9.texturesCreated);
        if (stInsn) stInsn.textContent = `${(insns / 1e6).toFixed(1)}M`;
        lastTs = now;
        lastInsns = insns;
        lastFrames = frames;
      }
    }

    requestAnimationFrame(tick);
  } catch (err) {
    console.error(err);
    appendLog('[FATAL] ' + (err?.stack || err));
    loadStatus.textContent = 'Boot failed: ' + err.message;
    btnStart.disabled = false;
    btnReimport.disabled = false;
    btnStart.textContent = 'Retry';
  }
}

btnStart.addEventListener('click', launch);
initApp();
