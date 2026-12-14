# TrackMania Nations Forever — Static Browser WASM Runtime

A **100% static, zero-server, clean-room** WebAssembly + WebGL2 + Web Audio runtime that runs TrackMania Nations Forever (`TmForever.exe`) directly in the browser — designed for GitHub Pages.

**Zero copyrighted game files, binaries, or recompiled game code are stored or served in this repository.** Users supply their own official `tmnationsforever_setup.exe` (or local installation folder) in the browser.

## How It Works

1. **Client-Side Installer Unpacking (`src/runtime/inno_extractor.js` + `public/wasm/lzma_dec.wasm`)**
   - Unpacks the official `tmnationsforever_setup.exe` (7-Zip SFX → Inno Setup 5.2.3 + LZMA1 + x86 CallInstructionOptimized filter + MSZIP CAB extraction for `d3dx9_30.dll`) completely inside a Web Worker.
   - Pre-generates TrackMania's `Config\checksum.txt` directly from the installer's embedded MD5 table so skin scanning is instant on launch.
   - Persists extracted files and player saves (profiles, medals, replays) in the browser's **Origin Private File System (OPFS)** so repeat launches boot immediately.

2. **OPFS Byte-Range VFS (`src/runtime/opfs_store.js` + `src/runtime/browser_vfs.js`)**
   - Streams byte ranges directly from disk-backed OPFS `File` handles via `File.slice()` + Blob URLs (zero Service Worker dependency, zero COOP/COEP headers, minimal memory footprint).

3. **Clean-Room x86-32 WASM Core + Dynamic Browser JIT (`src/wasm/x86_core.c` + `src/runtime/x86_jit.js`)**
   - `public/wasm/x86_core.wasm` (~110 KB) is a 100% clean-room x86-32 + x87 FPU + SSE/SSE2 emulator + generic HLE accelerator.
   - `src/runtime/x86_jit.js` dynamically compiles hot x86-32 functions from guest memory into native WebAssembly modules at runtime and installs them into `x86_core.wasm`'s growable `__indirect_function_table` for zero-crossing WASM-to-WASM `call_indirect` execution.

4. **Direct3D 9 → WebGL2, DirectInput → DOM, OpenAL → Web Audio**
   - Full D3D9 SM2.0/SM3.0 HLSL/ASM shader transpilation to GLSL ES 3.00, hardware MSAA + 16× AF, low-latency capture-phase input, and streaming Web Audio.

5. **Optional Online Multiplayer Relay (`src/relay/tmnf_relay.c` / `tmnf-relay.com`)**
   - Offline mode (Solo Campaign, Time Attack, Track Editor, Replays, Hotseat) works with **zero server** on GitHub Pages.
   - Because browsers cannot open raw TCP/UDP/TLS 1.0 sockets, optional online multiplayer can be enabled via **Set up online gameplay** in the launch modal: download the single universal [`tmnf-relay.com`](https://github.com/rstreefland/tmnf-wasm/releases/latest/download/tmnf-relay.com) binary (an Actually Portable Executable compiled with Cosmopolitan Libc + mbedTLS 2.28 that runs natively on Windows, macOS Apple Silicon & Intel, Linux x64/arm64, and BSDs), run it, and paste the printed Relay URL (`http://127.0.0.1:8090`). You can also run the Node.js relay (`npm run relay`).

## Development & Deployment

```bash
# Build static GitHub Pages bundle into dist/
npm run build:pages

# Preview dist/ locally (zero backend APIs)
npm run preview
# Open http://127.0.0.1:8088/

# Test GitHub Pages project subpath locally
BASE_PATH=/tmnf-wasm npm run preview

# Run automated verification suite
npm test

# (Optional) Rebuild WASM binaries from C sources (requires LLVM clang + wasm-ld)
npm run build:wasm
```

### GitHub Pages Setup

Push to `main` and enable **Settings → Pages → Source: GitHub Actions**. The included `.github/workflows/deploy-pages.yml` builds `dist/`, runs the test suite, and publishes directly to GitHub Pages.
