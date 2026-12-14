import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { VirtualFS } from '../src/runtime/vfs.js';
import { GuestMemory, MEM_SIZE, MEM_PAGES, HOST_RETURN_ADDR } from '../src/runtime/memory.js';
import { TmWasmRuntime } from '../src/runtime/engine.js';
import { DynamicX86Jit } from '../src/runtime/x86_jit.js';
import { compileDx9ShaderToGlsl } from '../src/runtime/dx9_shader.js';
import { decodeDXT1, decodeDXT5 } from '../src/runtime/dxt.js';
import {
  md5Bytes,
  buildSkinsChecksumXmlFromEntries,
  openInnoSetupInstaller,
  extractCabFile,
} from '../src/runtime/inno_extractor.js';
import { buildManifestFromFileList } from '../src/runtime/opfs_store.js';
import { createStaticServer } from '../scripts/dev_static.mjs';

const ROOT = path.resolve('.');

async function testCleanRoomAudit() {
  const forbiddenNames = new Set([
    'tm_recomp.c',
    'tm_recomp.o',
    'tmforever_image.wasm',
    'tmforever_meta.json',
    'tmforever.exe',
    'd3dx9_30.dll',
    'tmnationsforever_setup.exe',
  ]);
  const forbiddenExts = new Set(['.exe', '.dll', '.pak', '.gbx']);
  const violations = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else {
        const low = e.name.toLowerCase();
        const ext = path.extname(low);
        if (forbiddenNames.has(low) || forbiddenExts.has(ext)) {
          violations.push(path.relative(ROOT, full));
        }
      }
    }
  };
  walk(ROOT);
  assert.deepEqual(violations, [], `Found forbidden copyrighted artifacts: ${violations.join(', ')}`);
  console.log('[PASS] Clean-room audit (0 copyrighted game binaries or recompiled game code)');
}

async function testWasmModules() {
  const coreBytes = fs.readFileSync('public/wasm/x86_core.wasm');
  const lzmaBytes = fs.readFileSync('public/wasm/lzma_dec.wasm');
  assert.ok(WebAssembly.validate(coreBytes), 'x86_core.wasm valid');
  assert.ok(WebAssembly.validate(lzmaBytes), 'lzma_dec.wasm valid');
  assert.ok(coreBytes.length < 300 * 1024, `x86_core.wasm should be compact clean-room binary, got ${coreBytes.length}`);

  const coreMod = new WebAssembly.Module(coreBytes);
  const exports = new Set(WebAssembly.Module.exports(coreMod).map((e) => e.name));
  for (const req of ['x86_init', 'x86_run', '__indirect_function_table', 'x86_jit_register', 'x86_jit_call', 'x86_step_one']) {
    assert.ok(exports.has(req), `x86_core.wasm missing export ${req}`);
  }
  console.log(`[PASS] Clean-room WASM validation (x86_core.wasm=${(coreBytes.length / 1024).toFixed(1)} KB, lzma_dec.wasm=${(lzmaBytes.length / 1024).toFixed(1)} KB)`);
}

async function testDynamicX86JitExactness() {
  const coreBytes = fs.readFileSync('public/wasm/x86_core.wasm');

  async function runSnippet(codeBytes, initRegs, useJit) {
    const wasmMemory = new WebAssembly.Memory({ initial: MEM_PAGES, maximum: MEM_PAGES });
    const mem = new GuestMemory(wasmMemory);
    const { instance } = await WebAssembly.instantiate(coreBytes, {
      env: {
        memory: wasmMemory,
        js_sin: Math.sin, js_cos: Math.cos, js_tan: Math.tan,
        js_atan2: Math.atan2, js_pow: Math.pow, js_log2: Math.log2,
        js_fmod: (x, y) => x % y, js_now: () => 0, js_dispatch_thunk: () => 0,
      },
    });
    const core = instance.exports;
    core.x86_init(MEM_SIZE);

    const entry = 0x00401000;
    mem.u8.set(codeBytes, entry);
    mem.esp = 0x03000000;
    mem.push32(HOST_RETURN_ADDR);
    mem.eip = entry;
    if (initRegs.eax !== undefined) mem.eax = initRegs.eax;
    if (initRegs.ecx !== undefined) mem.ecx = initRegs.ecx;
    if (initRegs.edx !== undefined) mem.edx = initRegs.edx;
    if (initRegs.ebx !== undefined) mem.ebx = initRegs.ebx;

    if (useJit) {
      const jit = new DynamicX86Jit({ mem, wasmCore: core, wasmMemory, symbols: null });
      const compiled = jit.compileBatchSync([entry]);
      assert.ok(compiled >= 1, 'Expected test snippet to compile cleanly to WASM');
    } else {
      core.x86_set_recomp(0);
    }

    const stop = core.x86_run(1000000);
    assert.equal(stop, 6, `Expected STOP_RET_HOST (6), got ${stop} (eip=0x${mem.eip.toString(16)})`);
    return {
      eax: mem.eax,
      ecx: mem.ecx,
      edx: mem.edx,
      ebx: mem.ebx,
      esp: mem.esp,
      mem0: mem.r32(0x00500000),
    };
  }

  // Test 1: Loop computing sum(i=1..1000) of (i * 3 ^ (i >> 1)) using ADD, IMUL, SHR, XOR, DEC, JNZ, MOV, STORE
  // 00401000: 31 C0                 xor eax, eax
  // 00401002: 31 DB                 xor ebx, ebx
  // 00401004: B9 E8 03 00 00        mov ecx, 1000
  // loop (00401009):
  // 00401009: 6B D1 03              imul edx, ecx, 3
  // 0040100C: 89 CE                 mov esi, ecx
  // 0040100E: D1 EE                 shr esi, 1
  // 00401010: 31 F2                 xor edx, esi
  // 00401012: 01 D0                 add eax, edx
  // 00401014: 43                    inc ebx
  // 00401015: 49                    dec ecx
  // 00401016: 75 F1                 jnz 00401009 (-15)
  // 00401018: A3 00 00 50 00        mov [0x00500000], eax
  // 0040101D: C3                    ret
  const loopCode = Uint8Array.from([
    0x31, 0xC0,
    0x31, 0xDB,
    0xB9, 0xE8, 0x03, 0x00, 0x00,
    0x6B, 0xD1, 0x03,
    0x89, 0xCE,
    0xD1, 0xEE,
    0x31, 0xF2,
    0x01, 0xD0,
    0x43,
    0x49,
    0x75, 0xF1,
    0xA3, 0x00, 0x00, 0x50, 0x00,
    0xC3,
  ]);
  const rInterp = await runSnippet(loopCode, {}, false);
  const rJit = await runSnippet(loopCode, {}, true);
  assert.deepEqual(rJit, rInterp, 'JIT loop result must match interpreter bit-for-bit');
  assert.equal(rJit.ebx, 1000);

  // Test 2: x87 FPU + SSE scalar float loop (computes sum of sqrt(i) stored as float bits in [0x00500000])
  // 00401000: B9 0A 00 00 00        mov ecx, 10
  // 00401005: 0F 57 C0              xorps xmm0, xmm0
  // loop (00401008):
  // 00401008: F3 0F 2A C9           cvtsi2ss xmm1, ecx
  // 0040100C: F3 0F 51 C9           sqrtss xmm1, xmm1
  // 00401010: F3 0F 58 C1           addss xmm0, xmm1
  // 00401014: 49                    dec ecx
  // 00401015: 75 F1                 jnz 00401008
  // 00401017: BB 00 00 50 00        mov ebx, 0x00500000
  // 0040101C: F3 0F 11 03           movss [ebx], xmm0
  // 00401020: F3 0F 2C C0           cvttss2si eax, xmm0
  // 00401024: C3                    ret
  const sseCode = Uint8Array.from([
    0xB9, 0x0A, 0x00, 0x00, 0x00,
    0x0F, 0x57, 0xC0,
    0xF3, 0x0F, 0x2A, 0xC9,
    0xF3, 0x0F, 0x51, 0xC9,
    0xF3, 0x0F, 0x58, 0xC1,
    0x49,
    0x75, 0xF1,
    0xBB, 0x00, 0x00, 0x50, 0x00,
    0xF3, 0x0F, 0x11, 0x03,
    0xF3, 0x0F, 0x2C, 0xC0,
    0xC3,
  ]);
  const sInterp = await runSnippet(sseCode, {}, false);
  const sJit = await runSnippet(sseCode, {}, true);
  assert.deepEqual(sJit, sInterp, 'JIT SSE float loop result must match interpreter bit-for-bit');
  assert.equal(sJit.eax, 22); // floor(sum(sqrt(1..10))) = floor(22.468) = 22

  // Test 3: JIT v3 features — bulk-memory REP STOSD/MOVSD, BSF/BSR, 16-bit MOV/CMP, IDIV, FISTP m16, FNSTCW,
  //         FS: segment load, and leaf-call co-compilation/inlining
  // Main at 0x00401000, leaf helper at 0x00401080:
  //   leaf: mov eax, [esp+4]; shl eax, 1; add eax, 7; ret 4
  const v3Main = Uint8Array.from([
    0xFC,                               // cld
    0xBF, 0x00, 0x00, 0x50, 0x00,       // mov edi, 0x00500000
    0xB8, 0x34, 0x12, 0x00, 0x00,       // mov eax, 0x1234
    0xB9, 0x04, 0x00, 0x00, 0x00,       // mov ecx, 4
    0xF3, 0xAB,                         // rep stosd
    0xBE, 0x00, 0x00, 0x50, 0x00,       // mov esi, 0x00500000
    0xBF, 0x20, 0x00, 0x50, 0x00,       // mov edi, 0x00500020
    0xB9, 0x04, 0x00, 0x00, 0x00,       // mov ecx, 4
    0xF3, 0xA5,                         // rep movsd
    0x66, 0xB8, 0x10, 0x00,             // mov ax, 0x10
    0x0F, 0xBC, 0xD8,                   // bsf ebx, eax  -> 4
    0x0F, 0xBD, 0xC8,                   // bsr ecx, eax  -> 4
    0x01, 0xCB,                         // add ebx, ecx  -> 8
    0xB8, 0x64, 0x00, 0x00, 0x00,       // mov eax, 100
    0x99,                               // cdq
    0xB9, 0x07, 0x00, 0x00, 0x00,       // mov ecx, 7
    0xF7, 0xF9,                         // idiv ecx      -> eax=14, edx=2
    0x01, 0xD0,                         // add eax, edx  -> 16
    0x01, 0xD8,                         // add eax, ebx  -> 24
    0x50,                               // push eax
    0xE8, 0x3E, 0x00, 0x00, 0x00,       // call 0x00401080 -> (24*2 + 7) = 55
    0xA3, 0x00, 0x00, 0x50, 0x00,       // mov [0x00500000], eax
    0x64, 0x8B, 0x15, 0x00, 0x00, 0x00, 0x00, // mov edx, fs:[0]
    0xD9, 0x7C, 0x24, 0xFC,             // fnstcw [esp-4]
    0xDB, 0x05, 0x00, 0x00, 0x50, 0x00, // fild dword ptr [0x00500000]
    0xDF, 0x5C, 0x24, 0xFA,             // fistp word ptr [esp-6]
    0x0F, 0xB7, 0x5C, 0x24, 0xFA,       // movzx ebx, word ptr [esp-6] -> 55
    0xC3,                               // ret
  ]);
  const v3Leaf = Uint8Array.from([
    0x8B, 0x44, 0x24, 0x04,             // mov eax, [esp+4]
    0xD1, 0xE0,                         // shl eax, 1
    0x83, 0xC0, 0x07,                   // add eax, 7
    0xC2, 0x04, 0x00,                   // ret 4
  ]);
  const v3Buf = new Uint8Array(0x90);
  v3Buf.set(v3Main, 0);
  v3Buf.set(v3Leaf, 0x80);
  // Patch call rel32 target exactly to 0x401080
  const callIdx = v3Main.indexOf(0xE8);
  const rel = 0x80 - (callIdx + 5);
  v3Buf[callIdx + 1] = rel & 0xFF;
  v3Buf[callIdx + 2] = (rel >> 8) & 0xFF;
  v3Buf[callIdx + 3] = (rel >> 16) & 0xFF;
  v3Buf[callIdx + 4] = (rel >> 24) & 0xFF;

  const v3Interp = await runSnippet(v3Buf, {}, false);
  const v3Jit = await runSnippet(v3Buf, {}, true);
  assert.deepEqual(v3Jit, v3Interp, 'JIT v3 extended opcodes + leaf inlining must match interpreter bit-for-bit');
  assert.equal(v3Jit.eax, 55);
  assert.equal(v3Jit.ebx, 55);

  // Test 4: JIT v4 features — ALU EAX/AL imm (0x25 AND/0x3D CMP/0x05 ADD), LAHF,
  //         MSVC switch jump table (FF 24 85 disp32), virtual x87 FPU stack + FXCH, and inline call_rm
  // Code at 0x00401000, jump table at 0x004010C0 (4 targets), helper at 0x004010E0
  const v4Buf = new Uint8Array(0x100);
  const w32b = (buf, off, val) => {
    buf[off] = val & 0xFF; buf[off + 1] = (val >>> 8) & 0xFF;
    buf[off + 2] = (val >>> 16) & 0xFF; buf[off + 3] = (val >>> 24) & 0xFF;
  };
  // 0x401000:
  //   mov ecx, 4; xor esi, esi (accumulator)
  // loop (0x401007):
  //   dec ecx; mov eax, ecx; and eax, 0x00000003 (0x25!); cmp eax, 0x00000003 (0x3D!)
  //   ja done (unreachable); jmp dword ptr [eax*4 + 0x004010C0]
  // case0 (0x401050): add esi, 10; jmp next
  // case1 (0x401060): add esi, 20; jmp next
  // case2 (0x401070): add esi, 30; jmp next
  // case3 (0x401080): add esi, 40; jmp next
  // next (0x401090): test ecx, ecx; jnz loop (0x401007)
  //   ; Virtual x87 FPU chain + FXCH: ((3.0 * 4.0) + 5.0) = 17.0 -> store to [0x500000]
  //   mov dword ptr [0x500000], 3; fild dword ptr [0x500000]  ; st0=3
  //   mov dword ptr [0x500004], 4; fild dword ptr [0x500004]  ; st0=4, st1=3
  //   fxch st(1)                                              ; st0=3, st1=4
  //   fmulp st(1), st(0)                                      ; st0=12
  //   mov dword ptr [0x500008], 5; fild dword ptr [0x500008]  ; st0=5, st1=12
  //   faddp st(1), st(0)                                      ; st0=17
  //   fistp dword ptr [0x500000]                              ; [0x500000]=17
  //   mov eax, esi; add eax, [0x500000]                       ; 100 + 17 = 117
  //   mov edx, 0x004010E0; call edx (call_rm!)                ; + 3 = 120
  //   lahf; mov ebx, eax; and ebx, 0xFF00; ret
  const v4Head = Uint8Array.from([
    0xB9, 0x04, 0x00, 0x00, 0x00,       // 0x00: mov ecx, 4
    0x31, 0xF6,                         // 0x05: xor esi, esi
    // loop @ 0x07:
    0x49,                               // 0x07: dec ecx
    0x89, 0xC8,                         // 0x08: mov eax, ecx
    0x25, 0x03, 0x00, 0x00, 0x00,       // 0x0A: and eax, 3
    0x3D, 0x03, 0x00, 0x00, 0x00,       // 0x0F: cmp eax, 3
    0x77, 0x7A,                         // 0x14: ja 0x90
    0xFF, 0x24, 0x85, 0xC0, 0x10, 0x40, 0x00, // 0x16: jmp [eax*4 + 0x004010C0]
  ]);
  v4Buf.set(v4Head, 0x00);
  // Cases at 0x30, 0x38, 0x40, 0x48 -> jump to 0x50
  const emitCase = (off, val) => {
    v4Buf.set([0x83, 0xC6, val, 0xEB, (0x50 - (off + 5)) & 0xFF], off);
  };
  emitCase(0x30, 10);
  emitCase(0x38, 20);
  emitCase(0x40, 30);
  emitCase(0x48, 40);
  w32b(v4Buf, 0xC0, 0x00401030);
  w32b(v4Buf, 0xC4, 0x00401038);
  w32b(v4Buf, 0xC8, 0x00401040);
  w32b(v4Buf, 0xCC, 0x00401048);
  // Tail @ 0x50:
  const v4Tail = Uint8Array.from([
    0x85, 0xC9,                               // 0x50: test ecx, ecx
    0x75, (0x07 - 0x54) & 0xFF,               // 0x52: jnz 0x07
    0xC7, 0x05, 0x00, 0x00, 0x50, 0x00, 3, 0, 0, 0, // mov dword [0x500000], 3
    0xDB, 0x05, 0x00, 0x00, 0x50, 0x00,       // fild dword [0x500000]
    0xC7, 0x05, 0x04, 0x00, 0x50, 0x00, 4, 0, 0, 0, // mov dword [0x500004], 4
    0xDB, 0x05, 0x04, 0x00, 0x50, 0x00,       // fild dword [0x500004]
    0xD9, 0xC9,                               // fxch st(1)
    0xDE, 0xC9,                               // fmulp st(1), st(0)
    0xC7, 0x05, 0x08, 0x00, 0x50, 0x00, 5, 0, 0, 0, // mov dword [0x500008], 5
    0xDB, 0x05, 0x08, 0x00, 0x50, 0x00,       // fild dword [0x500008]
    0xDE, 0xC1,                               // faddp st(1), st(0)
    0xDB, 0x1D, 0x00, 0x00, 0x50, 0x00,       // fistp dword [0x500000]
    0x89, 0xF0,                               // mov eax, esi
    0x03, 0x05, 0x00, 0x00, 0x50, 0x00,       // add eax, [0x500000]
    0xBA, 0xE0, 0x10, 0x40, 0x00,             // mov edx, 0x004010E0
    0xFF, 0xD2,                               // call edx (call_rm)
    0x9F,                                     // lahf
    0x89, 0xC3,                               // mov ebx, eax
    0x81, 0xE3, 0x00, 0xFF, 0x00, 0x00,       // and ebx, 0xFF00
    0xC3,                                     // ret
  ]);
  v4Buf.set(v4Tail, 0x50);
  // Helper @ 0xE0: add eax, 3; ret
  v4Buf.set([0x05, 0x03, 0x00, 0x00, 0x00, 0xC3], 0xE0);

  const v4Interp = await runSnippet(v4Buf, {}, false);
  const v4Jit = await runSnippet(v4Buf, {}, true);
  assert.deepEqual(v4Jit, v4Interp, 'JIT v4 jump-table + virtual FPU + call_rm + LAHF must match interpreter bit-for-bit');
  assert.equal(v4Jit.eax & 0xFF, 120);

  // Test 5: Regression test — live virtual x87 FPU stack preserved across DIV/IDIV in same basic block!
  //   fild [0x500000] (=11); fild [0x500004] (=29)  -> live in vFpu[0..1]
  //   mov eax, 45; cdq; mov ecx, 7; idiv ecx        -> eax=6, edx=3 (must flush vFpu BEFORE div-by-zero branch!)
  //   faddp st(1), st(0); fistp [0x500000]          -> [0x500000] = 40
  //   add eax, [0x500000]; add eax, edx             -> 6 + 40 + 3 = 49
  const vFpuDivCode = Uint8Array.from([
    0xC7, 0x05, 0x00, 0x00, 0x50, 0x00, 11, 0, 0, 0, // mov dword [0x500000], 11
    0xC7, 0x05, 0x04, 0x00, 0x50, 0x00, 29, 0, 0, 0, // mov dword [0x500004], 29
    0xDB, 0x05, 0x00, 0x00, 0x50, 0x00,              // fild dword [0x500000]
    0xDB, 0x05, 0x04, 0x00, 0x50, 0x00,              // fild dword [0x500004]
    0xB8, 45, 0, 0, 0,                               // mov eax, 45
    0x99,                                            // cdq
    0xB9, 7, 0, 0, 0,                                // mov ecx, 7
    0xF7, 0xF9,                                      // idiv ecx -> eax=6, edx=3
    0xDE, 0xC1,                                      // faddp st(1), st(0) -> 40.0
    0xDB, 0x1D, 0x00, 0x00, 0x50, 0x00,              // fistp dword [0x500000] -> 40
    0x03, 0x05, 0x00, 0x00, 0x50, 0x00,              // add eax, [0x500000] -> 46
    0x01, 0xD0,                                      // add eax, edx -> 49
    0xC3,                                            // ret
  ]);
  const v5Interp = await runSnippet(vFpuDivCode, {}, false);
  const v5Jit = await runSnippet(vFpuDivCode, {}, true);
  assert.deepEqual(v5Jit, v5Interp, 'JIT virtual FPU stack must remain exact across DIV/IDIV');
  assert.equal(v5Jit.eax, 49);

  console.log('[PASS] Clean-room Dynamic x86-32 -> WASM JIT (integer loop + SSE + bulk-memory/FPU/FS:/leaf-inline/jump-table/call_rm/vFpu+IDIV bit-exact)');
}

async function testDecodersAndManifest() {
  // MD5 RFC 1321 test vector: md5("abc") = 900150983cd24fb0d6963f7d28e17f72
  const hex = Buffer.from(md5Bytes(new TextEncoder().encode('abc'))).toString('hex');
  assert.equal(hex, '900150983cd24fb0d6963f7d28e17f72');

  const xml = buildSkinsChecksumXmlFromEntries([
    { path: 'GameData/Skins/Vehicles/StadiumCar/Test.zip', size: 12345, md5: md5Bytes(new TextEncoder().encode('abc')) },
  ]);
  assert.ok(xml.includes('<checksum>0x727FE1287D3F96D6B04FD23C98500190</checksum>'));
  assert.ok(xml.includes('<size>12 345</size>'));

  // Manifest builder
  const mf = buildManifestFromFileList([
    { path: 'TmForever.exe', size: 1000 },
    { path: 'GameData/Menu/Test.gbx', size: 500 },
  ]);
  assert.ok(mf.files['tmforever.exe']);
  assert.ok(mf.dirs['gamedata/menu']);
  assert.equal(mf.bootFiles.length, 2);

  // DXT1/DXT5 smoke
  const dxt1 = new Uint8Array(8);
  dxt1[0] = 0x00; dxt1[1] = 0xF8;
  const rgba1 = decodeDXT1(dxt1, 0, 4, 4);
  assert.equal(rgba1[0], 255);
  assert.equal(rgba1[3], 255);
  const dxt5 = new Uint8Array(16);
  dxt5[0] = 0xFF; dxt5[1] = 0xFF;
  const rgba5 = decodeDXT5(dxt5, 0, 4, 4);
  assert.equal(rgba5[3], 255);

  // DX9 shader compiler smoke (ps_2_0 mov oC0, v0)
  const psWords = new Uint32Array([0xFFFF0200, 0x00000001, 0x800F0800, 0x90E40000, 0x0000FFFF]);
  const compiled = compileDx9ShaderToGlsl(psWords);
  assert.ok(compiled && compiled.glsl.includes('#version 300 es'));

  console.log('[PASS] MD5, checksum XML, OPFS manifest, DXT1/DXT5, and DX9->GLSL compiler');
}

async function testStaticDistBundle() {
  assert.ok(fs.existsSync('dist/index.html'), 'dist/index.html exists (run npm run build:pages)');
  assert.ok(fs.existsSync('dist/sw.js'), 'dist/sw.js exists');
  assert.ok(fs.existsSync('dist/.nojekyll'), 'dist/.nojekyll exists');

  // Verify no hardcoded root-relative asset paths break GitHub Pages project subpaths
  const html = fs.readFileSync('dist/index.html', 'utf8');
  const mainJs = fs.readFileSync('dist/main.js', 'utf8');
  assert.ok(html.includes('src="./main.js"'), 'index.html uses relative ./main.js');
  assert.ok(!mainJs.includes("'/src/"), 'main.js must not hardcode root-relative /src/');
  assert.ok(!mainJs.includes("'/public/"), 'main.js must not hardcode root-relative /public/');

  // Serve dist/ under a simulated GitHub Pages project subpath (/tmnf-wasm/)
  const srv = createStaticServer(path.resolve('dist'), '/tmnf-wasm');
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/tmnf-wasm/`);
    assert.equal(r1.status, 200);
    const r2 = await fetch(`http://127.0.0.1:${port}/tmnf-wasm/sw.js`);
    assert.equal(r2.status, 200);
    const r3 = await fetch(`http://127.0.0.1:${port}/tmnf-wasm/wasm/x86_core.wasm`);
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('content-type'), 'application/wasm');
    const r4 = await fetch(`http://127.0.0.1:${port}/tmnf-wasm/wasm/lzma_dec.wasm`);
    assert.equal(r4.status, 200);
    const r5 = await fetch(`http://127.0.0.1:${port}/tmnf-wasm/src/runtime/import_worker.js`);
    assert.equal(r5.status, 200);
  } finally {
    srv.close();
  }
  console.log('[PASS] Static dist/ GitHub Pages subpath serving (/tmnf-wasm/)');
}

async function testOptionalEndToEndSetupBoot() {
  const setupExe = process.env.TMNF_SETUP_EXE;
  if (!setupExe || !fs.existsSync(setupExe)) {
    console.log('[SKIP] Full end-to-end installer extraction + TmForever.exe boot (set TMNF_SETUP_EXE=/path/to/tmnationsforever_setup.exe to run)');
    return;
  }

  console.log(`[E2E] Testing full zero-server pipeline directly from ${setupExe}...`);
  const lzmaWasm = fs.readFileSync('public/wasm/lzma_dec.wasm');
  const coreBytes = fs.readFileSync('public/wasm/x86_core.wasm');

  const fd = fs.openSync(setupExe, 'r');
  const st = fs.fstatSync(fd);
  const reader = {
    size: st.size,
    async readSlice(offset, length) {
      const b = Buffer.alloc(length);
      fs.readSync(fd, b, 0, length, offset);
      return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    },
  };

  const t0 = performance.now();
  const installer = await openInnoSetupInstaller(reader, lzmaWasm);
  assert.ok(installer.files.length >= 1200, `Expected >=1200 files, got ${installer.files.length}`);

  // Extract all files into an in-memory map (simulating OPFS without touching disk!)
  const memFiles = new Map();
  const fileList = [];
  await installer.extractAll(async (relPath, bytes) => {
    memFiles.set(relPath.toLowerCase(), bytes);
    fileList.push({ path: relPath, size: bytes.length });
  });
  fs.closeSync(fd);
  const extractSecs = ((performance.now() - t0) / 1000).toFixed(2);
  console.log(`[E2E] Unpacked ${fileList.length} files (${(fileList.reduce((a, f) => a + f.size, 0) / 1048576).toFixed(1)} MB) from setup .exe in ${extractSecs}s`);

  const exeBytes = memFiles.get('tmforever.exe');
  const d3dx9Bytes = memFiles.get('d3dx9_30.dll');
  const mapBytes = memFiles.get('tmforever.map');
  assert.ok(exeBytes && exeBytes.length > 10000000, 'TmForever.exe extracted');
  assert.ok(d3dx9Bytes && d3dx9Bytes.length > 2000000, 'd3dx9_30.dll extracted from MSZIP CAB');
  const nadeoIni = new TextDecoder('latin1').decode(memFiles.get('nadeo.ini'));
  assert.ok(nadeoIni.includes('Distro=MILIN'), 'Nadeo.ini patched with Distro=MILIN');

  // Build in-memory disk backend from manifest (mirrors BrowserDiskBackend + OPFS)
  const manifest = buildManifestFromFileList(fileList);
  const disk = {
    statSync(rel) {
      const k = (rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
      if (k === '' || manifest.dirs[k]) return { isDir: true, size: 0 };
      const f = manifest.files[k];
      return f ? { isDir: false, size: f.size } : null;
    },
    readFileSync(rel) {
      const k = (rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
      return memFiles.get(k) || null;
    },
    readRangeSync(rel, offset, length) {
      const data = this.readFileSync(rel);
      if (!data || offset >= data.length) return null;
      return data.subarray(offset, Math.min(data.length, offset + length));
    },
    listDirSync(rel) {
      const k = (rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
      return manifest.dirs[k] || null;
    },
  };

  const vfs = new VirtualFS(disk);
  vfs.writeMemFile('C:\\Users\\Player\\Documents\\TmForever\\Config\\checksum.txt', installer.checksumXml);
  const rt = new TmWasmRuntime({
    vfs,
    width: 1280,
    height: 720,
    quality: 'pc2',
    online: false,
    syncJit: true,
    log: () => {},
  });
  await rt.init(coreBytes, exeBytes, {
    d3dx9Bytes,
    mapText: mapBytes ? new TextDecoder('latin1').decode(mapBytes) : null,
  });

  const tb = performance.now();
  while (rt.d3d9.frames < 10 && rt.mem.insnCount < 2500000000) {
    const res = rt.stepFrame(5000000);
    assert.equal(res.status, 'running', `Unexpected runtime stop: ${JSON.stringify(res)}`);
  }
  const bootSecs = ((performance.now() - tb) / 1000).toFixed(2);
  assert.ok(rt.d3d9.frames >= 10, `Expected >=10 rendered frames, got ${rt.d3d9.frames}`);
  assert.ok(rt.d3d9.drawCalls > 100, `Expected >100 draw calls, got ${rt.d3d9.drawCalls}`);
  assert.ok(rt.d3d9.shadersCreated.vs > 0 && rt.d3d9.shadersCreated.ps > 0, 'Compiled DX9 shaders');
  assert.ok(rt.jit.totalFunctions > 0, 'Dynamic JIT compiled hot functions');
  assert.equal(rt.unimplementedThunks.size, 0, `Unimplemented thunks: ${Array.from(rt.unimplementedThunks).join(', ')}`);

  // Measure steady-state 100 frames
  const f0 = rt.d3d9.frames;
  const tf = performance.now();
  while (rt.d3d9.frames < f0 + 100) {
    const res = rt.stepFrame(5000000);
    assert.equal(res.status, 'running');
  }
  const steadyFps = (100 / ((performance.now() - tf) / 1000)).toFixed(1);
  console.log(`[PASS] End-to-end boot directly from tmnationsforever_setup.exe (${rt.d3d9.frames} frames, ${rt.d3d9.drawCalls} draws, ${rt.d3d9.shadersCreated.vs} VS / ${rt.d3d9.shadersCreated.ps} PS, ${rt.jit.totalFunctions} JIT funcs, boot=${bootSecs}s, steady=${steadyFps} FPS)`);
}

await testCleanRoomAudit();
await testWasmModules();
await testDynamicX86JitExactness();
await testDecodersAndManifest();
await testStaticDistBundle();
await testOptionalEndToEndSetupBoot();
console.log('\nALL TESTS PASSED.');
