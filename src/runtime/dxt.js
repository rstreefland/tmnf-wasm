// Fast DXT1/DXT3/DXT5 & D3D9 pixel format -> RGBA8888 decoder + bilinear resampler
// Used by both D3DXLoadSurfaceFromMemory HLE and WebGL2 texture upload.

export function decodeRGB565(c) {
  const r = ((c >> 11) & 31) * 255 / 31;
  const g = ((c >> 5) & 63) * 255 / 63;
  const b = (c & 31) * 255 / 31;
  return [r | 0, g | 0, b | 0];
}

export function decodeDXT1(src, srcOff, width, height) {
  const out = new Uint8Array(width * height * 4);
  const bw = Math.max(1, (width + 3) >> 2);
  const bh = Math.max(1, (height + 3) >> 2);
  let p = srcOff;
  const colors = new Uint8Array(16);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const c0 = src[p] | (src[p + 1] << 8);
      const c1 = src[p + 2] | (src[p + 3] << 8);
      const bits = (src[p + 4] | (src[p + 5] << 8) | (src[p + 6] << 16) | (src[p + 7] << 24)) >>> 0;
      p += 8;

      const r0 = ((c0 >> 11) & 31) * 255 / 31;
      const g0 = ((c0 >> 5) & 63) * 255 / 63;
      const b0 = (c0 & 31) * 255 / 31;
      const r1 = ((c1 >> 11) & 31) * 255 / 31;
      const g1 = ((c1 >> 5) & 63) * 255 / 63;
      const b1 = (c1 & 31) * 255 / 31;

      colors[0] = r0; colors[1] = g0; colors[2] = b0; colors[3] = 255;
      colors[4] = r1; colors[5] = g1; colors[6] = b1; colors[7] = 255;
      if (c0 > c1) {
        colors[8]  = (2 * r0 + r1) / 3; colors[9]  = (2 * g0 + g1) / 3; colors[10] = (2 * b0 + b1) / 3; colors[11] = 255;
        colors[12] = (r0 + 2 * r1) / 3; colors[13] = (g0 + 2 * g1) / 3; colors[14] = (b0 + 2 * b1) / 3; colors[15] = 255;
      } else {
        colors[8]  = (r0 + r1) / 2; colors[9]  = (g0 + g1) / 2; colors[10] = (b0 + b1) / 2; colors[11] = 255;
        colors[12] = 0; colors[13] = 0; colors[14] = 0; colors[15] = 0;
      }

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const idx = ((bits >>> ((py * 4 + px) * 2)) & 3) * 4;
          const di = (y * width + x) * 4;
          out[di] = colors[idx];
          out[di + 1] = colors[idx + 1];
          out[di + 2] = colors[idx + 2];
          out[di + 3] = colors[idx + 3];
        }
      }
    }
  }
  return out;
}

export function decodeDXT3(src, srcOff, width, height) {
  const out = new Uint8Array(width * height * 4);
  const bw = Math.max(1, (width + 3) >> 2);
  const bh = Math.max(1, (height + 3) >> 2);
  let p = srcOff;
  const colors = new Uint8Array(16);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const aOff = p;
      p += 8;
      const c0 = src[p] | (src[p + 1] << 8);
      const c1 = src[p + 2] | (src[p + 3] << 8);
      const bits = (src[p + 4] | (src[p + 5] << 8) | (src[p + 6] << 16) | (src[p + 7] << 24)) >>> 0;
      p += 8;

      const r0 = ((c0 >> 11) & 31) * 255 / 31;
      const g0 = ((c0 >> 5) & 63) * 255 / 63;
      const b0 = (c0 & 31) * 255 / 31;
      const r1 = ((c1 >> 11) & 31) * 255 / 31;
      const g1 = ((c1 >> 5) & 63) * 255 / 63;
      const b1 = (c1 & 31) * 255 / 31;

      colors[0] = r0; colors[1] = g0; colors[2] = b0;
      colors[4] = r1; colors[5] = g1; colors[6] = b1;
      colors[8]  = (2 * r0 + r1) / 3; colors[9]  = (2 * g0 + g1) / 3; colors[10] = (2 * b0 + b1) / 3;
      colors[12] = (r0 + 2 * r1) / 3; colors[13] = (g0 + 2 * g1) / 3; colors[14] = (b0 + 2 * b1) / 3;

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        const aRow = src[aOff + py * 2] | (src[aOff + py * 2 + 1] << 8);
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const idx = ((bits >>> ((py * 4 + px) * 2)) & 3) * 4;
          const a4 = (aRow >>> (px * 4)) & 0xF;
          const di = (y * width + x) * 4;
          out[di] = colors[idx];
          out[di + 1] = colors[idx + 1];
          out[di + 2] = colors[idx + 2];
          out[di + 3] = (a4 << 4) | a4;
        }
      }
    }
  }
  return out;
}

export function decodeDXT5(src, srcOff, width, height) {
  const out = new Uint8Array(width * height * 4);
  const bw = Math.max(1, (width + 3) >> 2);
  const bh = Math.max(1, (height + 3) >> 2);
  let p = srcOff;
  const colors = new Uint8Array(16);
  const alphas = new Uint8Array(8);

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      const a0 = src[p], a1 = src[p + 1];
      alphas[0] = a0; alphas[1] = a1;
      if (a0 > a1) {
        for (let i = 1; i <= 6; i++) alphas[i + 1] = ((7 - i) * a0 + i * a1) / 7;
      } else {
        for (let i = 1; i <= 4; i++) alphas[i + 1] = ((5 - i) * a0 + i * a1) / 5;
        alphas[6] = 0; alphas[7] = 255;
      }
      const aLo = (src[p + 2] | (src[p + 3] << 8) | (src[p + 4] << 16)) >>> 0;
      const aHi = (src[p + 5] | (src[p + 6] << 8) | (src[p + 7] << 16)) >>> 0;
      p += 8;

      const c0 = src[p] | (src[p + 1] << 8);
      const c1 = src[p + 2] | (src[p + 3] << 8);
      const bits = (src[p + 4] | (src[p + 5] << 8) | (src[p + 6] << 16) | (src[p + 7] << 24)) >>> 0;
      p += 8;

      const r0 = ((c0 >> 11) & 31) * 255 / 31;
      const g0 = ((c0 >> 5) & 63) * 255 / 63;
      const b0 = (c0 & 31) * 255 / 31;
      const r1 = ((c1 >> 11) & 31) * 255 / 31;
      const g1 = ((c1 >> 5) & 63) * 255 / 63;
      const b1 = (c1 & 31) * 255 / 31;

      colors[0] = r0; colors[1] = g0; colors[2] = b0;
      colors[4] = r1; colors[5] = g1; colors[6] = b1;
      colors[8]  = (2 * r0 + r1) / 3; colors[9]  = (2 * g0 + g1) / 3; colors[10] = (2 * b0 + b1) / 3;
      colors[12] = (r0 + 2 * r1) / 3; colors[13] = (g0 + 2 * g1) / 3; colors[14] = (b0 + 2 * b1) / 3;

      for (let py = 0; py < 4; py++) {
        const y = by * 4 + py;
        if (y >= height) continue;
        for (let px = 0; px < 4; px++) {
          const x = bx * 4 + px;
          if (x >= width) continue;
          const k = py * 4 + px;
          const aIdx = k < 8 ? ((aLo >>> (k * 3)) & 7) : ((aHi >>> ((k - 8) * 3)) & 7);
          const cIdx = ((bits >>> (k * 2)) & 3) * 4;
          const di = (y * width + x) * 4;
          out[di] = colors[cIdx];
          out[di + 1] = colors[cIdx + 1];
          out[di + 2] = colors[cIdx + 2];
          out[di + 3] = alphas[aIdx];
        }
      }
    }
  }
  return out;
}

export function decodeSurfaceToRGBA(srcU8, srcOff, width, height, pitch, format) {
  if (format === 0x31545844) return decodeDXT1(srcU8, srcOff, width, height);
  if (format === 0x33545844) return decodeDXT3(srcU8, srcOff, width, height);
  if (format === 0x35545844) return decodeDXT5(srcU8, srcOff, width, height);

  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = srcOff + y * pitch;
    for (let x = 0; x < width; x++) {
      const di = (y * width + x) * 4;
      if (format === 21 || format === 22) { // A8R8G8B8 / X8R8G8B8 (BGRA in LE)
        const si = row + x * 4;
        out[di] = srcU8[si + 2]; out[di + 1] = srcU8[si + 1]; out[di + 2] = srcU8[si];
        out[di + 3] = format === 21 ? srcU8[si + 3] : 255;
      } else if (format === 32 || format === 33) { // A8B8G8R8 / X8B8G8R8
        const si = row + x * 4;
        out[di] = srcU8[si]; out[di + 1] = srcU8[si + 1]; out[di + 2] = srcU8[si + 2];
        out[di + 3] = format === 32 ? srcU8[si + 3] : 255;
      } else if (format === 20) { // R8G8B8 (BGR)
        const si = row + x * 3;
        out[di] = srcU8[si + 2]; out[di + 1] = srcU8[si + 1]; out[di + 2] = srcU8[si]; out[di + 3] = 255;
      } else if (format === 23) { // R5G6B5
        const si = row + x * 2;
        const v = srcU8[si] | (srcU8[si + 1] << 8);
        out[di] = ((v >> 11) & 31) * 255 / 31;
        out[di + 1] = ((v >> 5) & 63) * 255 / 63;
        out[di + 2] = (v & 31) * 255 / 31;
        out[di + 3] = 255;
      } else if (format === 25) { // A1R5G5B5
        const si = row + x * 2;
        const v = srcU8[si] | (srcU8[si + 1] << 8);
        out[di] = ((v >> 10) & 31) * 255 / 31;
        out[di + 1] = ((v >> 5) & 31) * 255 / 31;
        out[di + 2] = (v & 31) * 255 / 31;
        out[di + 3] = (v & 0x8000) ? 255 : 0;
      } else if (format === 26) { // A4R4G4B4
        const si = row + x * 2;
        const v = srcU8[si] | (srcU8[si + 1] << 8);
        out[di] = ((v >> 8) & 15) * 17;
        out[di + 1] = ((v >> 4) & 15) * 17;
        out[di + 2] = (v & 15) * 17;
        out[di + 3] = ((v >> 12) & 15) * 17;
      } else if (format === 28) { // A8
        out[di] = 255; out[di + 1] = 255; out[di + 2] = 255; out[di + 3] = srcU8[row + x];
      } else if (format === 34) { // D3DFMT_G16R16
        const si = row + x * 4;
        const r16 = srcU8[si] | (srcU8[si + 1] << 8);
        const g16 = srcU8[si + 2] | (srcU8[si + 3] << 8);
        out[di] = r16 >> 8; out[di + 1] = g16 >> 8; out[di + 2] = 0; out[di + 3] = 255;
      } else if (format === 50) { // L8
        const l = srcU8[row + x];
        out[di] = l; out[di + 1] = l; out[di + 2] = l; out[di + 3] = 255;
      } else if (format === 51) { // A8L8
        const si = row + x * 2;
        const l = srcU8[si];
        out[di] = l; out[di + 1] = l; out[di + 2] = l; out[di + 3] = srcU8[si + 1];
      } else {
        out[di] = 255; out[di + 1] = 255; out[di + 2] = 255; out[di + 3] = 255;
      }
    }
  }
  return out;
}

export function resampleRGBA(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const sy = Math.min(sh - 1, Math.floor((y + 0.5) * sh / dh));
    for (let x = 0; x < dw; x++) {
      const sx = Math.min(sw - 1, Math.floor((x + 0.5) * sw / dw));
      const si = (sy * sw + sx) * 4;
      const di = (y * dw + x) * 4;
      out[di] = src[si]; out[di + 1] = src[si + 1]; out[di + 2] = src[si + 2]; out[di + 3] = src[si + 3];
    }
  }
  return out;
}
