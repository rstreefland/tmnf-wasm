import { decodeSurfaceToRGBA } from './dxt.js';
import { compileDx9ShaderToGlsl, usageToAttrLoc } from './dx9_shader.js';

function d3dBlendToGL(gl, b) {
  switch (b) {
    case 1: return gl.ZERO;
    case 2: return gl.ONE;
    case 3: return gl.SRC_COLOR;
    case 4: return gl.ONE_MINUS_SRC_COLOR;
    case 5: return gl.SRC_ALPHA;
    case 6: return gl.ONE_MINUS_SRC_ALPHA;
    case 7: return gl.DST_ALPHA;
    case 8: return gl.ONE_MINUS_DST_ALPHA;
    case 9: return gl.DST_COLOR;
    case 10: return gl.ONE_MINUS_DST_COLOR;
    case 11: return gl.SRC_ALPHA_SATURATE;
    case 14: return gl.CONSTANT_COLOR;
    case 15: return gl.ONE_MINUS_CONSTANT_COLOR;
    default: return gl.ONE;
  }
}

function d3dCmpToGL(gl, f) {
  switch (f) {
    case 1: return gl.NEVER;
    case 2: return gl.LESS;
    case 3: return gl.EQUAL;
    case 4: return gl.LEQUAL;
    case 5: return gl.GREATER;
    case 6: return gl.NOTEQUAL;
    case 7: return gl.GEQUAL;
    case 8: return gl.ALWAYS;
    default: return gl.LEQUAL;
  }
}

function d3dAddressToGL(gl, a) {
  switch (a) {
    case 1: return gl.REPEAT;
    case 2: return gl.MIRRORED_REPEAT;
    case 3: return gl.CLAMP_TO_EDGE;
    case 4: return gl.CLAMP_TO_EDGE;
    default: return gl.REPEAT;
  }
}

function d3dPrimToGL(gl, primType, primCount) {
  switch (primType) {
    case 1: return { mode: gl.POINTS, count: primCount };
    case 2: return { mode: gl.LINES, count: primCount * 2 };
    case 3: return { mode: gl.LINE_STRIP, count: primCount + 1 };
    case 4: return { mode: gl.TRIANGLES, count: primCount * 3 };
    case 5: return { mode: gl.TRIANGLE_STRIP, count: primCount + 2 };
    case 6: return { mode: gl.TRIANGLE_FAN, count: primCount + 2 };
    default: return { mode: gl.TRIANGLES, count: primCount * 3 };
  }
}

function mulMat4(a, b) {
  const o = new Float32Array(16);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      o[r * 4 + c] =
        a[r * 4 + 0] * b[0 * 4 + c] +
        a[r * 4 + 1] * b[1 * 4 + c] +
        a[r * 4 + 2] * b[2 * 4 + c] +
        a[r * 4 + 3] * b[3 * 4 + c];
    }
  }
  return o;
}

const IDENTITY_MAT4 = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);

function parseFvfElements(fvf) {
  const elems = [];
  let off = 0;
  const posMask = fvf & 0x000E;
  if (posMask === 0x0004) { // XYZRHW
    elems.push({ stream: 0, offset: off, type: 3, usage: 0, usageIndex: 0, isRhw: true });
    off += 16;
  } else if (posMask === 0x0002) { // XYZ
    elems.push({ stream: 0, offset: off, type: 2, usage: 0, usageIndex: 0 });
    off += 12;
  } else if (posMask >= 0x0006) { // XYZB1..5
    const nWeights = ((posMask - 0x0006) >> 1) + 1;
    elems.push({ stream: 0, offset: off, type: 2, usage: 0, usageIndex: 0 });
    off += 12 + nWeights * 4;
  }
  if (fvf & 0x0010) { elems.push({ stream: 0, offset: off, type: 2, usage: 3, usageIndex: 0 }); off += 12; } // NORMAL
  if (fvf & 0x0020) { off += 4; } // PSIZE
  if (fvf & 0x0040) { elems.push({ stream: 0, offset: off, type: 4, usage: 10, usageIndex: 0 }); off += 4; } // DIFFUSE (D3DCOLOR)
  if (fvf & 0x0080) { elems.push({ stream: 0, offset: off, type: 4, usage: 10, usageIndex: 1 }); off += 4; } // SPECULAR
  const texCount = (fvf >> 8) & 0xF;
  for (let i = 0; i < texCount; i++) {
    const fmtBits = (fvf >> (16 + i * 2)) & 3;
    const nFloat = fmtBits === 0 ? 2 : (fmtBits === 1 ? 3 : (fmtBits === 2 ? 4 : 1));
    elems.push({ stream: 0, offset: off, type: nFloat - 1, usage: 5, usageIndex: i });
    off += nFloat * 4;
  }
  return { elements: elems, stride: off };
}

export class WebGL2D3D9Renderer {
  constructor(canvas, runtime) {
    this.canvas = canvas;
    this.runtime = runtime;
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      depth: true,
      stencil: true,
      antialias: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 context unavailable');
    this.gl = gl;
    this.s3tc = gl.getExtension('WEBGL_compressed_texture_s3tc');
    const quality = (runtime?.options?.quality || 'pc2').toLowerCase();
    const aaOpt = String(runtime?.options?.aa ?? 'auto').toLowerCase();
    const pixels = (runtime?.width || canvas.width || 1280) * (runtime?.height || canvas.height || 720);
    const targetAniso = quality === 'pc0' ? 2 : (quality === 'pc1' ? 8 : 16);
    // Configurable MSAA: 'auto' uses 2x MSAA on HiDPI (>1.5M px) & 4x MSAA below 1.5M px (0 on PC0)
    let targetMsaa = quality === 'pc0' ? 0 : (quality === 'pc1' ? 2 : (pixels > 1500000 ? 2 : 4));
    if (aaOpt === '0' || aaOpt === 'off') targetMsaa = 0;
    else if (aaOpt === '2') targetMsaa = 2;
    else if (aaOpt === '4') targetMsaa = 4;
    this.anisoExt = gl.getExtension('EXT_texture_filter_anisotropic')
      || gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic')
      || gl.getExtension('MOZ_EXT_texture_filter_anisotropic');
    this.maxAniso = this.anisoExt
      ? Math.min(targetAniso, gl.getParameter(this.anisoExt.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1)
      : 1;
    this.msaaSamples = targetMsaa > 0 ? Math.min(targetMsaa, gl.getParameter(gl.MAX_SAMPLES) || 0) : 0;
    this.programs = new Map();
    this.progIntCache = new Map();
    this.compiledShaders = new Map();
    this._glShaderCache = new Map(); // `${type}:${src}` -> WebGLShader (reused across programs!)
    this.fbos = new Map();
    this._fvfCache = new Map();
    this._vsConstViews = new Map();
    this._psConstViews = new Map();
    this._vsConstBufRef = null;
    this._invDepth = [gl.DEPTH_STENCIL_ATTACHMENT];
    this.dynVb = gl.createBuffer();
    this.dynIb = gl.createBuffer();
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);

    // Constant fallback attribute values (persist across enable/disable in WebGL2!)
    gl.vertexAttrib4f(2, 1, 1, 1, 1);
    gl.vertexAttrib4f(3, 0, 0, 0, 0);
    gl.frontFace(gl.CW);

    // Full WebGL2 state shadow cache (eliminates ~85% of redundant gl.* calls + ZERO allocations per draw!)
    this._st = {
      fbo: undefined,
      fboIsBack: false,
      vpX: -1, vpY: -1, vpW: -1, vpH: -1,
      depthTest: -1,
      depthFunc: -1,
      depthMask: -1,
      cullEnabled: -1,
      cullFace: -1,
      blendEnabled: -1,
      srcBlend: -1,
      dstBlend: -1,
      scissorEnabled: -1,
      scX: -1, scY: -1, scW: -1, scH: -1,
      colorMask: -1,
      prog: null,
      activeTex: -1,
      tex2D: new Array(16).fill(null),
      texCube: new Array(16).fill(null),
      arrayBuf: null,
      elemBuf: null,
      enabledAttrMask: 0,
      // Last vertex layout cache (6 ints — zero string allocation!)
      vlValid: false,
      vlVdecl: 0, vlFvf: 0, vlVb0: 0, vlOff0: 0, vlStr0: 0, vlBase: 0,
      vlIsRhw: false,
      vlIsBgra: false,
      // Last programmable shader lookup cache
      lastVsPtr: 0, lastPsPtr: 0, lastAlphaTest: -1, lastBgra: -1, lastRec: null,
    };
    this._primMode = gl.TRIANGLES;
    this._primCount = 0;

    // 1x1 white fallback texture for unbound samplers
    this.whiteTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    this._st.activeTex = 0;
    gl.bindTexture(gl.TEXTURE_2D, this.whiteTex);
    this._st.tex2D[0] = this.whiteTex;
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.whiteCube = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.whiteCube);
    this._st.texCube[0] = this.whiteCube;
    for (let f = 0; f < 6; f++) {
      gl.texImage2D(gl.TEXTURE_CUBE_MAP_POSITIVE_X + f, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([180, 210, 255, 255]));
    }
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.stats = { compiledPrograms: 0, shaderErrors: 0, drawsThisFrame: 0 };
  }

  _bindFbo(fbo, isBack = false) {
    if (this._st.fbo !== fbo) {
      // Discard transient RTT depth/stencil buffer on Apple Silicon TBDR before switching away!
      if (this._st.fbo && !this._st.fboIsBack) {
        this.gl.invalidateFramebuffer(this.gl.FRAMEBUFFER, this._invDepth);
      }
      this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, fbo);
      this._st.fbo = fbo;
      this._st.fboIsBack = isBack;
    }
  }

  _setActiveTex(unit) {
    if (this._st.activeTex !== unit) {
      this.gl.activeTexture(this.gl.TEXTURE0 + unit);
      this._st.activeTex = unit;
    }
  }

  _bindTex2D(unit, glTex) {
    if (this._st.tex2D[unit] !== glTex) {
      this._setActiveTex(unit);
      this.gl.bindTexture(this.gl.TEXTURE_2D, glTex);
      this._st.tex2D[unit] = glTex;
    }
  }

  _bindTexCube(unit, glTex) {
    if (this._st.texCube[unit] !== glTex) {
      this._setActiveTex(unit);
      this.gl.bindTexture(this.gl.TEXTURE_CUBE_MAP, glTex);
      this._st.texCube[unit] = glTex;
    }
  }

  _bindArrayBuf(buf) {
    if (this._st.arrayBuf !== buf) {
      this.gl.bindBuffer(this.gl.ARRAY_BUFFER, buf);
      this._st.arrayBuf = buf;
    }
  }

  _bindElemBuf(buf) {
    if (this._st.elemBuf !== buf) {
      this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, buf);
      this._st.elemBuf = buf;
    }
  }

  _getVsConstView(dev, count) {
    if (this._vsConstBufRef !== dev.vsConstF.buffer) {
      this._vsConstViews.clear();
      this._psConstViews.clear();
      this._vsConstBufRef = dev.vsConstF.buffer;
    }
    let v = this._vsConstViews.get(count);
    if (!v) {
      v = dev.vsConstF.subarray(0, count * 4);
      this._vsConstViews.set(count, v);
    }
    return v;
  }

  _getPsConstView(dev, count) {
    if (this._vsConstBufRef !== dev.vsConstF.buffer) {
      this._vsConstViews.clear();
      this._psConstViews.clear();
      this._vsConstBufRef = dev.vsConstF.buffer;
    }
    let v = this._psConstViews.get(count);
    if (!v) {
      v = dev.psConstF.subarray(0, count * 4);
      this._psConstViews.set(count, v);
    }
    return v;
  }

  _ensureBackbuffer(w, h) {
    const gl = this.gl;
    if (this.backFbo && this.backFbo.width === w && this.backFbo.height === h) {
      return this.backFbo;
    }
    if (this.backFbo) {
      gl.deleteFramebuffer(this.backFbo.fbo);
      if (this.backFbo.tex) gl.deleteTexture(this.backFbo.tex);
      if (this.backFbo.colorRb) gl.deleteRenderbuffer(this.backFbo.colorRb);
      gl.deleteRenderbuffer(this.backFbo.rb);
    }
    if (this.resolveFbo) {
      gl.deleteFramebuffer(this.resolveFbo.fbo);
      gl.deleteTexture(this.resolveFbo.tex);
      this.resolveFbo = null;
    }
    const fbo = gl.createFramebuffer();
    this._bindFbo(fbo);
    const samples = this.msaaSamples || 0;
    let tex = null;
    let colorRb = null;
    const rb = gl.createRenderbuffer();
    if (samples >= 2) {
      colorRb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, colorRb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.RGBA8, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, colorRb);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, gl.DEPTH24_STENCIL8, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, rb);
    } else {
      tex = gl.createTexture();
      this._bindTex2D(0, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, w, h);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, rb);
    }
    this.backFbo = { fbo, tex, colorRb, rb, width: w, height: h, isBackbuffer: true, isMultisample: samples >= 2 };
    return this.backFbo;
  }

  _ensureResolveFbo(w, h) {
    const gl = this.gl;
    if (this.resolveFbo && this.resolveFbo.width === w && this.resolveFbo.height === h) {
      return this.resolveFbo;
    }
    if (this.resolveFbo) {
      gl.deleteFramebuffer(this.resolveFbo.fbo);
      gl.deleteTexture(this.resolveFbo.tex);
    }
    const fbo = gl.createFramebuffer();
    this._bindFbo(fbo);
    const tex = gl.createTexture();
    this._bindTex2D(0, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    this.resolveFbo = { fbo, tex, width: w, height: h };
    return this.resolveFbo;
  }

  _getOrCreateFbo(dev, surfPtr) {
    const gl = this.gl;
    if (!surfPtr || surfPtr === dev.backBufferPtr) {
      return this._ensureBackbuffer(dev.width, dev.height);
    }
    const surf = this.runtime.com.get(surfPtr);
    if (!surf) {
      return this._ensureBackbuffer(dev.width, dev.height);
    }
    let fboRec = this.fbos.get(surfPtr);
    if (!fboRec) {
      const fbo = gl.createFramebuffer();
      this._bindFbo(fbo);
      let tex = null;
      let ownedTex = null;
      if (surf.ownerTex) {
        if (!surf.ownerTex.glTex) this.uploadTexture(surf.ownerTex);
        tex = surf.ownerTex.glTex;
      } else {
        tex = gl.createTexture();
        ownedTex = tex;
        this._bindTex2D(0, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, surf.width, surf.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, 0);
      }
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, surf.level || 0);
      const rb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, surf.width, surf.height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, rb);
      fboRec = { fbo, rb, ownedTex, width: surf.width, height: surf.height, isBackbuffer: false };
      this.fbos.set(surfPtr, fboRec);
    }
    return fboRec;
  }

  _bindRenderTarget(dev) {
    const rtPtr = dev.renderTargets[0];
    const rec = this._getOrCreateFbo(dev, rtPtr);
    this._bindFbo(rec.fbo, !!rec.isBackbuffer);
    return rec;
  }

  stretchRect(dev, srcPtr, dstPtr, srcRect = null, dstRect = null) {
    const gl = this.gl;
    const st = this._st;
    let src = this._getOrCreateFbo(dev, srcPtr);
    const dst = this._getOrCreateFbo(dev, dstPtr);
    if (st.scissorEnabled !== 0) { gl.disable(gl.SCISSOR_TEST); st.scissorEnabled = 0; }
    if (st.colorMask !== 0xF) { gl.colorMask(true, true, true, true); st.colorMask = 0xF; }
    if (src.isMultisample) {
      const res = this._ensureResolveFbo(src.width, src.height);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, src.fbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, res.fbo);
      gl.blitFramebuffer(0, 0, src.width, src.height, 0, 0, res.width, res.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      src = res;
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, src.fbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dst.fbo);
    const sx0 = srcRect ? srcRect.l : 0;
    const sy0 = srcRect ? (src.height - srcRect.b) : 0;
    const sx1 = srcRect ? srcRect.r : src.width;
    const sy1 = srcRect ? (src.height - srcRect.t) : src.height;
    const dx0 = dstRect ? dstRect.l : 0;
    const dy0 = dstRect ? (dst.height - dstRect.b) : 0;
    const dx1 = dstRect ? dstRect.r : dst.width;
    const dy1 = dstRect ? (dst.height - dstRect.t) : dst.height;
    gl.blitFramebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, gl.COLOR_BUFFER_BIT, dst.isMultisample ? gl.NEAREST : gl.LINEAR);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    st.fbo = null;
  }

  setViewport(vp) {
    const gl = this.gl;
    const h = this.canvas.height;
    const vy = Math.max(0, h - vp.y - vp.height);
    const st = this._st;
    if (st.vpX !== vp.x || st.vpY !== vy || st.vpW !== vp.width || st.vpH !== vp.height) {
      gl.viewport(vp.x, vy, vp.width, vp.height);
      st.vpX = vp.x; st.vpY = vy; st.vpW = vp.width; st.vpH = vp.height;
    }
    gl.depthRange(vp.minZ, vp.maxZ);
  }

  clear(dev, flags, color, z, stencil) {
    const gl = this.gl;
    const st = this._st;
    this._bindRenderTarget(dev);
    if (st.scissorEnabled !== 0) { gl.disable(gl.SCISSOR_TEST); st.scissorEnabled = 0; }
    if (st.colorMask !== 0xF) { gl.colorMask(true, true, true, true); st.colorMask = 0xF; }
    if (st.depthMask !== 1) { gl.depthMask(true); st.depthMask = 1; }
    let mask = 0;
    if (flags & 1) {
      const a = ((color >>> 24) & 0xFF) / 255;
      const r = ((color >>> 16) & 0xFF) / 255;
      const g = ((color >>> 8) & 0xFF) / 255;
      const b = (color & 0xFF) / 255;
      gl.clearColor(r, g, b, a);
      mask |= gl.COLOR_BUFFER_BIT;
    }
    if (flags & 2) { gl.clearDepth(z); mask |= gl.DEPTH_BUFFER_BIT; }
    if (flags & 4) { gl.clearStencil(stencil); mask |= gl.STENCIL_BUFFER_BIT; }
    if (mask) gl.clear(mask);
  }

  deleteBuffer(glBuf) {
    if (!glBuf) return;
    const gl = this.gl;
    if (this._st.arrayBuf === glBuf) {
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      this._st.arrayBuf = null;
    }
    if (this._st.elemBuf === glBuf) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);
      this._st.elemBuf = null;
    }
    this._st.vlValid = false;
    gl.deleteBuffer(glBuf);
  }

  deleteTexture(glTex) {
    if (!glTex) return;
    const gl = this.gl;
    for (let i = 0; i < this._st.tex2D.length; i++) {
      if (this._st.tex2D[i] === glTex) {
        this._setActiveTex(i);
        gl.bindTexture(gl.TEXTURE_2D, this.whiteTex);
        this._st.tex2D[i] = this.whiteTex;
      }
      if (this._st.texCube[i] === glTex) {
        this._setActiveTex(i);
        gl.bindTexture(gl.TEXTURE_CUBE_MAP, this.whiteCube);
        this._st.texCube[i] = this.whiteCube;
      }
    }
    gl.deleteTexture(glTex);
  }

  deleteSurfaceFbo(surfPtr) {
    const rec = this.fbos.get(surfPtr);
    if (!rec) return;
    const gl = this.gl;
    if (this._st.fbo === rec.fbo) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      this._st.fbo = null;
      this._st.fboIsBack = false;
    }
    if (rec.fbo) gl.deleteFramebuffer(rec.fbo);
    if (rec.rb) gl.deleteRenderbuffer(rec.rb);
    if (rec.ownedTex) this.deleteTexture(rec.ownedTex);
    this.fbos.delete(surfPtr);
  }

  uploadVertexBuffer(vb) {
    const gl = this.gl;
    const isNew = !vb.glBuf;
    if (isNew) vb.glBuf = gl.createBuffer();
    this._bindArrayBuf(vb.glBuf);
    const mem = this.runtime.mem;
    const u8 = mem.u8;
    // Merge dirty range from both in-WASM fast Lock (vb._ptr+16..24) and JS Lock
    let dMin = vb.dirtyMin;
    let dMax = vb.dirtyMax;
    if (vb._ptr) {
      const base = vb._ptr >> 2;
      const wMin = mem.u32[base + 5];
      const wMax = mem.u32[base + 6];
      if (wMax > wMin) {
        if (dMin === undefined || wMin < dMin) dMin = wMin;
        if (dMax === undefined || wMax > dMax) dMax = wMax;
      }
      mem.u32[base + 4] = 0;          // clear dirtyFlag
      mem.u32[base + 5] = 0xFFFFFFFF; // reset dirtyMin
      mem.u32[base + 6] = 0;          // reset dirtyMax
    }
    if (!isNew && vb._glAllocLen === vb.length && dMin !== undefined && dMax !== undefined && dMax > dMin && dMax <= vb.length) {
      gl.bufferSubData(gl.ARRAY_BUFFER, dMin, u8.subarray(vb.bufPtr + dMin, vb.bufPtr + dMax));
    } else {
      gl.bufferData(gl.ARRAY_BUFFER, u8.subarray(vb.bufPtr, vb.bufPtr + vb.length), (vb.usage & 512) ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      vb._glAllocLen = vb.length;
    }
    vb.dirty = false;
    vb.dirtyMin = undefined;
    vb.dirtyMax = undefined;
  }

  uploadIndexBuffer(ib) {
    const gl = this.gl;
    const isNew = !ib.glBuf;
    if (isNew) ib.glBuf = gl.createBuffer();
    this._bindElemBuf(ib.glBuf);
    const u8 = this.runtime.mem.u8;
    if (!isNew && ib._glAllocLen === ib.length && ib.dirtyMin !== undefined && ib.dirtyMax !== undefined && ib.dirtyMax > ib.dirtyMin && ib.dirtyMax <= ib.length) {
      gl.bufferSubData(gl.ELEMENT_ARRAY_BUFFER, ib.dirtyMin, u8.subarray(ib.bufPtr + ib.dirtyMin, ib.bufPtr + ib.dirtyMax));
    } else {
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, u8.subarray(ib.bufPtr, ib.bufPtr + ib.length), (ib.usage & 512) ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      ib._glAllocLen = ib.length;
    }
    ib.dirty = false;
    ib.dirtyMin = undefined;
    ib.dirtyMax = undefined;
  }

  _s3tcFormat(d3dFmt) {
    if (!this.s3tc) return null;
    if (d3dFmt === 0x31545844) return { glFmt: this.s3tc.COMPRESSED_RGBA_S3TC_DXT1_EXT, blockBytes: 8 };
    if (d3dFmt === 0x33545844) return { glFmt: this.s3tc.COMPRESSED_RGBA_S3TC_DXT3_EXT, blockBytes: 16 };
    if (d3dFmt === 0x35545844) return { glFmt: this.s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT, blockBytes: 16 };
    return null;
  }

  uploadTexture(tex) {
    const gl = this.gl;
    const isNew = !tex.glTex;
    if (isNew) tex.glTex = gl.createTexture();
    this._bindTex2D(0, tex.glTex);
    const com = this.runtime.com;
    const mem = this.runtime.mem;

    // For render-target textures with no CPU data, only allocate storage once
    const isRT = (tex.usage & 1) !== 0;
    const levelCount = tex.levels ? tex.levels.length : 0;
    if (isRT && !isNew) {
      const s0 = levelCount > 0 ? com.get(tex.levels[0]) : null;
      if (!s0 || (!s0.rgba && !s0.bufPtr)) {
        tex.dirty = false;
        return;
      }
    }

    // Check if we can upload directly via hardware S3TC (4x-8x lower GPU memory & bandwidth!)
    let useS3tc = null;
    if (!isRT && levelCount > 0) {
      const s0 = com.get(tex.levels[0]);
      if (s0 && !s0.rgba && s0.bufPtr && s0.width >= 4 && s0.height >= 4 && (s0.width & 3) === 0 && (s0.height & 3) === 0) {
        const info = this._s3tcFormat(s0.format);
        if (info) {
          let allOk = true;
          for (let i = 0; i < levelCount; i++) {
            const sf = com.get(tex.levels[i]);
            if (!sf || (!sf.rgba && !sf.bufPtr)) break;
            if (sf.rgba || sf.format !== s0.format) { allOk = false; break; }
            const need = Math.max(1, (sf.width + 3) >> 2) * Math.max(1, (sf.height + 3) >> 2) * info.blockBytes;
            if (sf.bufPtr + need > mem.u8.length) { allOk = false; break; }
          }
          if (allOk) useS3tc = info;
        }
      }
    }

    let maxUploaded = -1;
    if (useS3tc) {
      for (let i = 0; i < levelCount; i++) {
        const surf = com.get(tex.levels[i]);
        if (!surf || !surf.bufPtr) break;
        const byteLen = Math.max(1, (surf.width + 3) >> 2) * Math.max(1, (surf.height + 3) >> 2) * useS3tc.blockBytes;
        gl.compressedTexImage2D(gl.TEXTURE_2D, i, useS3tc.glFmt, surf.width, surf.height, 0, mem.u8.subarray(surf.bufPtr, surf.bufPtr + byteLen));
        maxUploaded = i;
      }
    } else {
      // Upload all contiguous populated mip levels uniformly as gl.RGBA so WebGL2 never marks textures incomplete
      for (let i = 0; i < levelCount; i++) {
        const surf = com.get(tex.levels[i]);
        if (!surf) break;
        if (surf.rgba) {
          gl.texImage2D(gl.TEXTURE_2D, i, gl.RGBA, surf.width, surf.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, surf.rgba);
          maxUploaded = i;
        } else if (surf.bufPtr) {
          const rgba = decodeSurfaceToRGBA(mem.u8, surf.bufPtr, surf.width, surf.height, surf.pitch, surf.format);
          gl.texImage2D(gl.TEXTURE_2D, i, gl.RGBA, surf.width, surf.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
          maxUploaded = i;
        } else if (i === 0 || isRT) {
          gl.texImage2D(gl.TEXTURE_2D, i, gl.RGBA, surf.width, surf.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
          maxUploaded = i;
          if (!isRT) break;
        } else {
          break;
        }
      }
    }

    if (maxUploaded >= 0) {
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_BASE_LEVEL, 0);
      if (maxUploaded === 0 && !isRT && !useS3tc && levelCount > 1) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, levelCount - 1);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, maxUploaded);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, maxUploaded > 0 ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      if (!isRT && this.anisoExt && this.maxAniso > 1) {
        gl.texParameterf(gl.TEXTURE_2D, this.anisoExt.TEXTURE_MAX_ANISOTROPY_EXT, this.maxAniso);
      }
    }
    tex._wrapS = 0;
    tex._wrapT = 0;
    tex.dirty = false;
  }

  uploadCubeTexture(cube) {
    const gl = this.gl;
    if (!cube.glTex) cube.glTex = gl.createTexture();
    this._bindTexCube(0, cube.glTex);
    const com = this.runtime.com;
    const mem = this.runtime.mem;
    for (let f = 0; f < 6; f++) {
      const sp = cube.faces.get(`${f}_0`);
      const surf = sp ? com.get(sp) : null;
      const target = gl.TEXTURE_CUBE_MAP_POSITIVE_X + f;
      if (surf && surf.rgba) {
        gl.texImage2D(target, 0, gl.RGBA, surf.width, surf.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, surf.rgba);
      } else if (surf && surf.bufPtr) {
        const rgba = decodeSurfaceToRGBA(mem.u8, surf.bufPtr, surf.width, surf.height, surf.pitch, surf.format);
        gl.texImage2D(target, 0, gl.RGBA, surf.width, surf.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      } else {
        gl.texImage2D(target, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([160, 200, 255, 255]));
      }
    }
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_CUBE_MAP, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    cube.dirty = false;
  }

  _getFfpVsSource(isRhw, isBgraColor) {
    const colExpr = isBgraColor ? 'a_col.bgra' : 'a_col';
    if (isRhw) {
      return `#version 300 es
precision highp float;
layout(location=0) in vec4 a_pos;
layout(location=2) in vec4 a_col;
layout(location=4) in vec4 a_uv0;
uniform vec2 u_screenSize;
out vec4 v_color0; out vec4 v_color1;
out vec4 v_tex0; out vec4 v_tex1; out vec4 v_tex2; out vec4 v_tex3;
out vec4 v_tex4; out vec4 v_tex5; out vec4 v_tex6; out vec4 v_tex7;
void main() {
  float x = (a_pos.x / max(u_screenSize.x, 1.0)) * 2.0 - 1.0;
  float y = 1.0 - (a_pos.y / max(u_screenSize.y, 1.0)) * 2.0;
  gl_Position = vec4(x, y, a_pos.z * 2.0 - 1.0, 1.0);
  v_color0 = ${colExpr}; v_color1 = vec4(0.0);
  v_tex0 = a_uv0; v_tex1 = vec4(0.0); v_tex2 = vec4(0.0); v_tex3 = vec4(0.0);
  v_tex4 = vec4(0.0); v_tex5 = vec4(0.0); v_tex6 = vec4(0.0); v_tex7 = vec4(0.0);
}`;
    }
    return `#version 300 es
precision highp float;
layout(location=0) in vec4 a_pos;
layout(location=2) in vec4 a_col;
layout(location=3) in vec4 a_spec;
layout(location=4) in vec4 a_uv0;
layout(location=5) in vec4 a_uv1;
layout(location=6) in vec4 a_uv2;
layout(location=7) in vec4 a_uv3;
uniform mat4 u_wvp;
out vec4 v_color0; out vec4 v_color1;
out vec4 v_tex0; out vec4 v_tex1; out vec4 v_tex2; out vec4 v_tex3;
out vec4 v_tex4; out vec4 v_tex5; out vec4 v_tex6; out vec4 v_tex7;
void main() {
  vec4 p = u_wvp * vec4(a_pos.xyz, 1.0);
  p.z = p.z * 2.0 - p.w;
  gl_Position = p;
  v_color0 = ${colExpr}; v_color1 = a_spec;
  v_tex0 = a_uv0; v_tex1 = a_uv1; v_tex2 = a_uv2; v_tex3 = a_uv3;
  v_tex4 = vec4(0.0); v_tex5 = vec4(0.0); v_tex6 = vec4(0.0); v_tex7 = vec4(0.0);
}`;
  }

  _getFfpTssConfig(dev) {
    const tss = dev.texStageStates;
    const stages = [];
    for (let i = 0; i < 4; i++) {
      const b = i << 5;
      const defCop = i === 0 ? (dev.textures[0] ? 4 : 2) : 1; // MODULATE / SELECTARG1 / DISABLE
      const rawCop = tss[b | 1];
      const cop = rawCop !== 0xFFFFFFFF ? rawCop : defCop;
      if (cop === 1) break; // D3DTOP_DISABLE
      const hasTex = !!(dev.textures[i]);
      const rCa1 = tss[b | 2], rCa2 = tss[b | 3], rAop = tss[b | 4], rAa1 = tss[b | 5], rAa2 = tss[b | 6], rTci = tss[b | 11];
      const ca1 = rCa1 !== 0xFFFFFFFF ? rCa1 : (hasTex ? 2 : 0);
      const ca2 = rCa2 !== 0xFFFFFFFF ? rCa2 : 1;
      const aop = rAop !== 0xFFFFFFFF ? rAop : (i === 0 ? (hasTex ? 2 : 3) : 1);
      const aa1 = rAa1 !== 0xFFFFFFFF ? rAa1 : (hasTex ? 2 : 0);
      const aa2 = rAa2 !== 0xFFFFFFFF ? rAa2 : 1;
      const tci = rTci !== 0xFFFFFFFF ? (rTci & 7) : i;
      stages.push({ i, hasTex, cop, ca1, ca2, aop, aa1, aa2, tci });
    }
    const key = stages.map(s => `${s.i}:${s.hasTex?1:0}:${s.cop}:${s.ca1}:${s.ca2}:${s.aop}:${s.aa1}:${s.aa2}:${s.tci}`).join('|') || 'none';
    return { stages, key };
  }

  _getFfpPsSource(ffpCfg, alphaTest) {
    const argExpr = (arg, stage, isAlpha) => {
      const base = arg & 0x0F;
      let e = 'cur';
      if (base === 0) e = 'v_color0';
      else if (base === 1) e = 'cur';
      else if (base === 2) e = stage.hasTex ? `t${stage.i}` : 'vec4(1.0)';
      else if (base === 3) e = 'u_tfactor';
      else if (base === 4) e = 'v_color1';
      if (arg & 0x20) e = `vec4((${e}).a)`; // D3DTA_ALPHAREPLICATE
      if (arg & 0x10) e = `(vec4(1.0) - (${e}))`; // D3DTA_COMPLEMENT
      return isAlpha ? `(${e}).a` : `(${e}).rgb`;
    };
    const opExpr = (op, a1, a2, texA, isAlpha) => {
      switch (op) {
        case 2: return a1; // SELECTARG1
        case 3: return a2; // SELECTARG2
        case 4: return `(${a1} * ${a2})`; // MODULATE
        case 5: return `clamp(${a1} * ${a2} * 2.0, 0.0, 1.0)`; // MODULATE2X
        case 6: return `clamp(${a1} * ${a2} * 4.0, 0.0, 1.0)`; // MODULATE4X
        case 7: return `clamp(${a1} + ${a2}, 0.0, 1.0)`; // ADD
        case 8: return `clamp(${a1} + ${a2} - 0.5, 0.0, 1.0)`; // ADDSIGNED
        case 9: return `clamp((${a1} + ${a2} - 0.5) * 2.0, 0.0, 1.0)`; // ADDSIGNED2X
        case 10: return `max(${a1} - ${a2}, 0.0)`; // SUBTRACT
        case 12: return `mix(${a2}, ${a1}, v_color0.a)`; // BLENDDIFFUSEALPHA
        case 13: return `mix(${a2}, ${a1}, ${texA})`; // BLENDTEXTUREALPHA
        case 14: return `mix(${a2}, ${a1}, u_tfactor.a)`; // BLENDFACTORALPHA
        case 16: return `mix(${a2}, ${a1}, cur.a)`; // BLENDCURRENTALPHA
        default: return isAlpha ? 'cur.a' : `(${a1} * ${a2})`;
      }
    };
    const samplerDecls = [];
    const body = ['  vec4 cur = v_color0;'];
    const samplers = [];
    for (const st of ffpCfg.stages) {
      if (st.hasTex) {
        samplerDecls.push(`uniform sampler2D u_samp${st.i};`);
        samplers.push([st.i, '2D']);
        body.push(`  vec4 t${st.i} = texture(u_samp${st.i}, v_tex${st.tci}.xy);`);
      }
      const c1 = argExpr(st.ca1, st, false), c2 = argExpr(st.ca2, st, false);
      const texA = st.hasTex ? `t${st.i}.a` : '1.0';
      body.push(`  vec3 c_${st.i} = ${opExpr(st.cop, c1, c2, texA, false)};`);
      if (st.aop !== 1) {
        const a1 = argExpr(st.aa1, st, true), a2 = argExpr(st.aa2, st, true);
        body.push(`  float a_${st.i} = ${opExpr(st.aop, a1, a2, texA, true)};`);
        body.push(`  cur = vec4(c_${st.i}, a_${st.i});`);
      } else {
        body.push(`  cur.rgb = c_${st.i};`);
      }
    }
    if (alphaTest) body.push('  if (cur.a < u_alphaRef) discard;');
    body.push('  fragColor = cur;');
    const glsl = `#version 300 es
precision highp float;
${samplerDecls.join('\n')}
uniform float u_alphaRef;
uniform vec4 u_tfactor;
in vec4 v_color0; in vec4 v_color1;
in vec4 v_tex0; in vec4 v_tex1; in vec4 v_tex2; in vec4 v_tex3;
in vec4 v_tex4; in vec4 v_tex5; in vec4 v_tex6; in vec4 v_tex7;
out vec4 fragColor;
void main() {
${body.join('\n')}
}`;
    return { glsl, samplers };
  }

  // Kick off background GPU shader compilation as soon as CreateVertexShader/CreatePixelShader runs
  // (avoids synchronous 1+ second shader-compile stalls on the first rendered frame of a track!)
  precompileShader(kind, obj) {
    if (!obj || !obj.tokens) return;
    const key = kind + obj.id;
    let info = this.compiledShaders.get(key);
    if (!info) {
      info = compileDx9ShaderToGlsl(obj.tokens);
      this.compiledShaders.set(key, info);
    }
    if (!info || !info.glsl) return;
    const gl = this.gl;
    const type = kind === 'v' ? gl.VERTEX_SHADER : gl.FRAGMENT_SHADER;
    this._getOrCompileShaderAsync(type, info.glsl);
  }

  _getOrCompileShaderAsync(type, src) {
    const cacheKey = `${type}:${src}`;
    const existing = this._glShaderCache.get(cacheKey);
    if (existing) return existing;
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    this._glShaderCache.set(cacheKey, sh);
    return sh;
  }

  _compileShaderStage(type, src) {
    const gl = this.gl;
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      this.stats.shaderErrors++;
      if (this.stats.shaderErrors <= 10) {
        console.warn('[WebGL2] Shader compile error:', gl.getShaderInfoLog(sh), '\n', src.slice(0, 800));
      }
      gl.deleteShader(sh);
      return null;
    }
    return sh;
  }

  _getProgram(dev, isRhw, isBgraColor) {
    const st = this._st;
    const vsPtr = dev.vsPtr;
    const psPtr = dev.psPtr;
    const alphaTest = dev.renderStates[15] !== 0 ? 1 : 0; // D3DRS_ALPHATESTENABLE
    const bgraBit = isBgraColor ? 1 : 0;
    // Ultra-fast 1-entry hit cache for programmable shaders (zero allocations!)
    if (vsPtr && psPtr && st.lastVsPtr === vsPtr && st.lastPsPtr === psPtr && st.lastAlphaTest === alphaTest && st.lastBgra === bgraBit) {
      return st.lastRec;
    }
    const com = this.runtime.com;
    const vsObj = vsPtr ? com.get(vsPtr) : null;
    const psObj = psPtr ? com.get(psPtr) : null;
    let intKey = -1;
    let key = '';
    if (vsObj && psObj) {
      intKey = (vsObj.id << 14) | (psObj.id << 2) | (alphaTest << 1) | bgraBit;
      const cached = this.progIntCache.get(intKey);
      if (cached !== undefined) {
        st.lastVsPtr = vsPtr; st.lastPsPtr = psPtr; st.lastAlphaTest = alphaTest; st.lastBgra = bgraBit; st.lastRec = cached;
        return cached;
      }
      key = `${vsObj.id}_${psObj.id}_${alphaTest}_${bgraBit}`;
    } else {
      const ffpCfg = psObj ? null : this._getFfpTssConfig(dev);
      key = `${vsObj ? vsObj.id : (isRhw ? 'ffpR' : 'ffp3')}_${psObj ? psObj.id : ('ffp_' + ffpCfg.key)}_${alphaTest}_${bgraBit}`;
      if (this.programs.has(key)) return this.programs.get(key);
      this._pendingFfpCfg = ffpCfg;
    }
    if (this.programs.has(key)) {
      const rec = this.programs.get(key);
      if (intKey >= 0) {
        this.progIntCache.set(intKey, rec);
        st.lastVsPtr = vsPtr; st.lastPsPtr = psPtr; st.lastAlphaTest = alphaTest; st.lastBgra = bgraBit; st.lastRec = rec;
      }
      return rec;
    }
    const ffpCfg = psObj ? null : (this._pendingFfpCfg || this._getFfpTssConfig(dev));

    const gl = this.gl;
    let vsSrc, psSrc, samplers = [];
    let vcCount = 0, pcCount = 0;

    if (vsObj) {
      let info = this.compiledShaders.get('v' + vsObj.id);
      if (!info) { info = compileDx9ShaderToGlsl(vsObj.tokens); this.compiledShaders.set('v' + vsObj.id, info); }
      vsSrc = info ? info.glsl : this._getFfpVsSource(isRhw, isBgraColor);
      vcCount = info ? (info.constCount || 0) : 0;
      if (isBgraColor && info) {
        // Swizzle D3DCOLOR attribute at location 2 (BGRA -> RGBA)
        vsSrc = vsSrc.replace(/v_in_(\d+)/g, (m, n) => {
          const entry = info.inputs.find(([rn]) => rn === Number(n));
          return (entry && entry[1].loc === 2) ? `${m}.bgra` : m;
        });
        // Restore layout declaration name
        vsSrc = vsSrc.replace(/in vec4 (v_in_\d+)\.bgra;/g, 'in vec4 $1;');
      }
    } else {
      vsSrc = this._getFfpVsSource(isRhw, isBgraColor);
    }

    if (psObj) {
      let info = this.compiledShaders.get('p' + psObj.id);
      if (!info) { info = compileDx9ShaderToGlsl(psObj.tokens); this.compiledShaders.set('p' + psObj.id, info); }
      if (info) {
        psSrc = info.glsl;
        samplers = info.samplers;
        pcCount = info.constCount || 0;
        if (alphaTest) {
          psSrc = psSrc.replace('out vec4 fragColor;', 'uniform float u_alphaRef;\nout vec4 fragColor;')
            .replace('fragColor = ', 'if ((oC0).a < u_alphaRef) discard;\n  fragColor = ');
        }
      } else {
        const fb = this._getFfpPsSource(this._getFfpTssConfig(dev), alphaTest);
        psSrc = fb.glsl; samplers = fb.samplers;
      }
    } else {
      const ffp = this._getFfpPsSource(ffpCfg, alphaTest);
      psSrc = ffp.glsl;
      samplers = ffp.samplers;
    }

    // Reuse cached / asynchronously precompiled WebGLShader objects (zero synchronous COMPILE_STATUS stall!)
    let vs = this._getOrCompileShaderAsync(gl.VERTEX_SHADER, vsSrc);
    let ps = this._getOrCompileShaderAsync(gl.FRAGMENT_SHADER, psSrc);

    let prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, ps);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      // Slow fallback path: check which stage failed and fall back to FFP cleanly
      if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
        this.stats.shaderErrors++;
        if (this.stats.shaderErrors <= 10) console.warn('[WebGL2] VS compile error:', gl.getShaderInfoLog(vs));
        vs = this._compileShaderStage(gl.VERTEX_SHADER, this._getFfpVsSource(isRhw, isBgraColor));
        vcCount = 0;
      }
      if (!gl.getShaderParameter(ps, gl.COMPILE_STATUS)) {
        this.stats.shaderErrors++;
        if (this.stats.shaderErrors <= 10) console.warn('[WebGL2] PS compile error:', gl.getShaderInfoLog(ps));
        const fb = this._getFfpPsSource(ffpCfg || this._getFfpTssConfig(dev), alphaTest);
        ps = this._compileShaderStage(gl.FRAGMENT_SHADER, fb.glsl);
        samplers = fb.samplers;
        pcCount = 0;
      }
      gl.deleteProgram(prog);
      prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, ps);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        console.warn('[WebGL2] Link error:', gl.getProgramInfoLog(prog));
        this.programs.set(key, null);
        return null;
      }
    }
    const boundSamplers = [];
    gl.useProgram(prog);
    this._st.prog = prog;
    for (const [sn, kind] of samplers) {
      const loc = gl.getUniformLocation(prog, `u_samp${sn}`);
      if (loc !== null) {
        // Bind sampler unit ONCE at link time (never per draw!)
        gl.uniform1i(loc, sn);
        boundSamplers.push({ sn, kind });
      }
    }
    const rec = {
      prog,
      vcCount,
      pcCount,
      uVc: vcCount > 0 ? gl.getUniformLocation(prog, 'u_vc') : null,
      uPc: pcCount > 0 ? gl.getUniformLocation(prog, 'u_pc') : null,
      uVbc: gl.getUniformLocation(prog, 'u_vbc'),
      uPbc: gl.getUniformLocation(prog, 'u_pbc'),
      uVic: gl.getUniformLocation(prog, 'u_vic'),
      uTfactor: gl.getUniformLocation(prog, 'u_tfactor'),
      uWvp: gl.getUniformLocation(prog, 'u_wvp'),
      uScreen: gl.getUniformLocation(prog, 'u_screenSize'),
      uAlphaRef: gl.getUniformLocation(prog, 'u_alphaRef'),
      samplers: boundSamplers,
      lastVsConstVer: -1,
      lastPsConstVer: -1,
      lastVsConstBVer: -1,
      lastVsConstIVer: -1,
      lastPsConstBVer: -1,
      lastTfactor: -1,
      lastAlphaRef: -1,
      lastScreenW: -1,
      lastScreenH: -1,
    };
    this.programs.set(key, rec);
    if (intKey >= 0) {
      this.progIntCache.set(intKey, rec);
      st.lastVsPtr = vsPtr; st.lastPsPtr = psPtr; st.lastAlphaTest = alphaTest; st.lastBgra = bgraBit; st.lastRec = rec;
    }
    this.stats.compiledPrograms++;
    return rec;
  }

  _applyStateAndProgram(dev, isRhw, isBgraColor) {
    const gl = this.gl;
    const st = this._st;
    const rt = this._bindRenderTarget(dev);
    const vpU32 = dev.viewportU32;
    const vx = vpU32[0], vTop = vpU32[1], vw = vpU32[2], vh = vpU32[3];
    const vy = Math.max(0, rt.height - vTop - vh);
    if (st.vpX !== vx || st.vpY !== vy || st.vpW !== vw || st.vpH !== vh) {
      gl.viewport(vx, vy, vw, vh);
      st.vpX = vx; st.vpY = vy; st.vpW = vw; st.vpH = vh;
    }

    const rs = dev.renderStates;
    // Depth
    const zEn = rs[7] !== 0 ? 1 : 0;
    if (st.depthTest !== zEn) {
      if (zEn) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
      st.depthTest = zEn;
    }
    if (zEn) {
      const df = d3dCmpToGL(gl, rs[23] || 4);
      if (st.depthFunc !== df) { gl.depthFunc(df); st.depthFunc = df; }
    }
    const zWrite = rs[14] !== 0 ? 1 : 0;
    if (st.depthMask !== zWrite) { gl.depthMask(zWrite !== 0); st.depthMask = zWrite; }

    // Cull
    const cull = rs[22] || 3;
    if (cull === 1) {
      if (st.cullEnabled !== 0) { gl.disable(gl.CULL_FACE); st.cullEnabled = 0; }
    } else {
      if (st.cullEnabled !== 1) { gl.enable(gl.CULL_FACE); st.cullEnabled = 1; }
      const cf = cull === 2 ? gl.FRONT : gl.BACK;
      if (st.cullFace !== cf) { gl.cullFace(cf); st.cullFace = cf; }
    }

    // Alpha blend
    const blEn = rs[27] !== 0 ? 1 : 0;
    if (st.blendEnabled !== blEn) {
      if (blEn) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
      st.blendEnabled = blEn;
    }
    if (blEn) {
      const sb = d3dBlendToGL(gl, rs[19] || 5);
      const db = d3dBlendToGL(gl, rs[20] || 6);
      if (st.srcBlend !== sb || st.dstBlend !== db) {
        gl.blendFunc(sb, db);
        st.srcBlend = sb; st.dstBlend = db;
      }
    }

    // Scissor
    const scEn = rs[174] !== 0 ? 1 : 0;
    if (st.scissorEnabled !== scEn) {
      if (scEn) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
      st.scissorEnabled = scEn;
    }
    if (scEn) {
      const sc = dev.scissorRect;
      const sx = sc.l, sy = Math.max(0, rt.height - sc.b);
      const sw = Math.max(0, sc.r - sc.l), sh = Math.max(0, sc.b - sc.t);
      if (st.scX !== sx || st.scY !== sy || st.scW !== sw || st.scH !== sh) {
        gl.scissor(sx, sy, sw, sh);
        st.scX = sx; st.scY = sy; st.scW = sw; st.scH = sh;
      }
    }

    // Color write mask
    const cw = rs[168] & 0xF;
    if (st.colorMask !== cw) {
      gl.colorMask((cw & 1) !== 0, (cw & 2) !== 0, (cw & 4) !== 0, (cw & 8) !== 0);
      st.colorMask = cw;
    }

    const rec = this._getProgram(dev, isRhw, isBgraColor);
    if (!rec) return null;
    if (st.prog !== rec.prog) {
      gl.useProgram(rec.prog);
      st.prog = rec.prog;
    }

    // Tightly-sized, version-gated shader uniform uploads (cuts ~5.5MB/f -> ~0.3MB/f!)
    if (rec.uVc) {
      const v = dev.vsConstVer;
      if (rec.lastVsConstVer !== v) {
        gl.uniform4fv(rec.uVc, this._getVsConstView(dev, rec.vcCount));
        rec.lastVsConstVer = v;
      }
    }
    if (rec.uPc) {
      const v = dev.psConstVer;
      if (rec.lastPsConstVer !== v) {
        gl.uniform4fv(rec.uPc, this._getPsConstView(dev, rec.pcCount));
        rec.lastPsConstVer = v;
      }
    }
    if (rec.uVbc && rec.lastVsConstBVer !== dev.vsConstBVer) {
      gl.uniform1iv(rec.uVbc, dev.vsConstB);
      rec.lastVsConstBVer = dev.vsConstBVer;
    }
    if (rec.uPbc && rec.lastPsConstBVer !== dev.psConstBVer) {
      gl.uniform1iv(rec.uPbc, dev.psConstB);
      rec.lastPsConstBVer = dev.psConstBVer;
    }
    if (rec.uVic && dev.vsConstI && rec.lastVsConstIVer !== dev.vsConstIVer) {
      gl.uniform4iv(rec.uVic, dev.vsConstI);
      rec.lastVsConstIVer = dev.vsConstIVer;
    }
    if (rec.uTfactor) {
      const tf = rs[60] >>> 0;
      if (rec.lastTfactor !== tf) {
        gl.uniform4f(rec.uTfactor, ((tf >>> 16) & 0xFF) / 255, ((tf >>> 8) & 0xFF) / 255, (tf & 0xFF) / 255, ((tf >>> 24) & 0xFF) / 255);
        rec.lastTfactor = tf;
      }
    }
    if (rec.uScreen && (rec.lastScreenW !== rt.width || rec.lastScreenH !== rt.height)) {
      gl.uniform2f(rec.uScreen, rt.width, rt.height);
      rec.lastScreenW = rt.width; rec.lastScreenH = rt.height;
    }
    if (rec.uAlphaRef) {
      const ar = rs[24] & 0xFF;
      if (rec.lastAlphaRef !== ar) {
        gl.uniform1f(rec.uAlphaRef, ar / 255.0);
        rec.lastAlphaRef = ar;
      }
    }
    if (rec.uWvp) {
      const mask = dev.transformSetMask;
      const w = (mask & 4) ? dev._matWorld : IDENTITY_MAT4;
      const v = (mask & 1) ? dev._matView : IDENTITY_MAT4;
      const p = (mask & 2) ? dev._matProj : IDENTITY_MAT4;
      gl.uniformMatrix4fv(rec.uWvp, false, mulMat4(mulMat4(w, v), p));
    }

    // Bind textures (shadowed per unit; wrap params shadowed per texture object!)
    const com = this.runtime.com;
    const ss = dev.samplerStates;
    const devTex = dev.textures;
    const samplers = rec.samplers;
    for (let i = 0; i < samplers.length; i++) {
      const s = samplers[i];
      const sn = s.sn;
      const texPtr = devTex[sn];
      const texObj = texPtr ? com.get(texPtr) : null;
      if (s.kind === 'CUBE') {
        if (texObj && texObj._iface === 'IDirect3DCubeTexture9') {
          if (texObj.dirty || !texObj.glTex) this.uploadCubeTexture(texObj);
          this._bindTexCube(sn, texObj.glTex);
        } else {
          this._bindTexCube(sn, this.whiteCube);
        }
      } else {
        if (texObj && texObj._iface === 'IDirect3DTexture9') {
          if (texObj.dirty || !texObj.glTex) this.uploadTexture(texObj);
          this._bindTex2D(sn, texObj.glTex);
          const addrU = ss[(sn << 4) | 1] || 1;
          const addrV = ss[(sn << 4) | 2] || 1;
          if (texObj._wrapS !== addrU) {
            this._setActiveTex(sn);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, d3dAddressToGL(gl, addrU));
            texObj._wrapS = addrU;
          }
          if (texObj._wrapT !== addrV) {
            this._setActiveTex(sn);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, d3dAddressToGL(gl, addrV));
            texObj._wrapT = addrV;
          }
        } else {
          this._bindTex2D(sn, this.whiteTex);
        }
      }
    }
    return rec;
  }

  _bindVertexLayout(dev, baseVertex = 0, upBuf = null, upStride = 0) {
    const gl = this.gl;
    const com = this.runtime.com;
    const st = this._st;
    let elements = null;
    let fvfStride = 0;
    const vdeclPtr = dev.vdeclPtr;
    const fvf = dev.fvf;
    let isSingleStream0 = true;
    if (vdeclPtr) {
      const decl = com.get(vdeclPtr);
      if (decl) {
        elements = decl.elements;
        if (decl._singleStream0 === undefined) {
          decl._singleStream0 = elements.every((e) => e.stream === 0);
        }
        isSingleStream0 = decl._singleStream0;
      }
    } else if (fvf) {
      let parsed = this._fvfCache.get(fvf);
      if (!parsed) { parsed = parseFvfElements(fvf); this._fvfCache.set(fvf, parsed); }
      elements = parsed.elements;
      fvfStride = parsed.stride;
      isSingleStream0 = true;
    }
    if (!elements) { st.vlIsRhw = false; st.vlIsBgra = false; return; }

    const streamsU32 = dev.streamsU32;
    const memU32 = this.runtime.mem.u32;
    // Fast check: upload any dirty referenced VB (including in-WASM fast Lock dirtyFlag), and skip redundant vertexAttribPointer calls
    if (!upBuf) {
      const vb0Ptr = streamsU32[0];
      const off0 = streamsU32[1];
      const str0 = streamsU32[2];
      if (vb0Ptr) {
        const vb0 = com.get(vb0Ptr);
        if (vb0 && (vb0.dirty || !vb0.glBuf || memU32[(vb0Ptr + 16) >> 2] !== 0)) this.uploadVertexBuffer(vb0);
      }
      if (isSingleStream0) {
        if (st.vlValid && st.vlVdecl === vdeclPtr && st.vlFvf === fvf && st.vlVb0 === vb0Ptr && st.vlOff0 === off0 && st.vlStr0 === str0 && st.vlBase === baseVertex) {
          return;
        }
        st.vlValid = true;
        st.vlVdecl = vdeclPtr; st.vlFvf = fvf; st.vlVb0 = vb0Ptr; st.vlOff0 = off0; st.vlStr0 = str0; st.vlBase = baseVertex;
      } else {
        st.vlValid = false;
      }
    } else {
      st.vlValid = false;
    }

    let isRhw = false;
    let isBgraColor = false;
    let enabledMask = 0;

    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const loc = usageToAttrLoc(el.usage, el.usageIndex);
      if (el.isRhw) isRhw = true;
      if (el.type === 4 && loc === 2) isBgraColor = true;

      let glBuf = null, stride = 0, baseOff = 0;
      if (upBuf) {
        glBuf = upBuf;
        stride = upStride || fvfStride;
        baseOff = el.offset;
      } else {
        const so = (el.stream & 15) * 3;
        const vbPtr = streamsU32[so];
        if (!vbPtr) continue;
        const vb = com.get(vbPtr);
        if (!vb) continue;
        if (vb.dirty || !vb.glBuf || memU32[(vbPtr + 16) >> 2] !== 0) this.uploadVertexBuffer(vb);
        glBuf = vb.glBuf;
        stride = streamsU32[so + 2] || fvfStride;
        baseOff = streamsU32[so + 1] + baseVertex * stride + el.offset;
      }

      this._bindArrayBuf(glBuf);
      const bit = 1 << loc;
      if ((st.enabledAttrMask & bit) === 0) {
        gl.enableVertexAttribArray(loc);
        st.enabledAttrMask |= bit;
      }
      enabledMask |= bit;

      switch (el.type) {
        case 0: gl.vertexAttribPointer(loc, 1, gl.FLOAT, false, stride, baseOff); break;
        case 1: gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, stride, baseOff); break;
        case 2: gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, stride, baseOff); break;
        case 3: gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, stride, baseOff); break;
        case 4: gl.vertexAttribPointer(loc, 4, gl.UNSIGNED_BYTE, true, stride, baseOff); break; // D3DCOLOR
        case 5: gl.vertexAttribPointer(loc, 4, gl.UNSIGNED_BYTE, false, stride, baseOff); break; // UBYTE4
        case 6: gl.vertexAttribPointer(loc, 2, gl.SHORT, false, stride, baseOff); break;
        case 7: gl.vertexAttribPointer(loc, 4, gl.SHORT, false, stride, baseOff); break;
        case 8: gl.vertexAttribPointer(loc, 4, gl.UNSIGNED_BYTE, true, stride, baseOff); break;
        case 9: gl.vertexAttribPointer(loc, 2, gl.SHORT, true, stride, baseOff); break;
        case 10: gl.vertexAttribPointer(loc, 4, gl.SHORT, true, stride, baseOff); break;
        case 11: gl.vertexAttribPointer(loc, 2, gl.UNSIGNED_SHORT, true, stride, baseOff); break;
        case 12: gl.vertexAttribPointer(loc, 4, gl.UNSIGNED_SHORT, true, stride, baseOff); break;
        case 15: gl.vertexAttribPointer(loc, 2, gl.HALF_FLOAT, false, stride, baseOff); break;
        case 16: gl.vertexAttribPointer(loc, 4, gl.HALF_FLOAT, false, stride, baseOff); break;
        default: gl.vertexAttribPointer(loc, 4, gl.FLOAT, false, stride, baseOff); break;
      }
    }

    // Disable only attributes that were previously enabled and are no longer needed
    const toDisable = st.enabledAttrMask & ~enabledMask;
    if (toDisable !== 0) {
      for (let i = 0; i < 16; i++) {
        if (toDisable & (1 << i)) gl.disableVertexAttribArray(i);
      }
      st.enabledAttrMask = enabledMask;
    }
    st.vlIsRhw = isRhw;
    st.vlIsBgra = isBgraColor;
  }

  _setPrim(primType, primCount) {
    const gl = this.gl;
    switch (primType) {
      case 1: this._primMode = gl.POINTS; this._primCount = primCount; break;
      case 2: this._primMode = gl.LINES; this._primCount = primCount * 2; break;
      case 3: this._primMode = gl.LINE_STRIP; this._primCount = primCount + 1; break;
      case 4: this._primMode = gl.TRIANGLES; this._primCount = primCount * 3; break;
      case 5: this._primMode = gl.TRIANGLE_STRIP; this._primCount = primCount + 2; break;
      case 6: this._primMode = gl.TRIANGLE_FAN; this._primCount = primCount + 2; break;
      default: this._primMode = gl.TRIANGLES; this._primCount = primCount * 3; break;
    }
  }

  drawPrimitive(dev, primType, startVertex, primCount) {
    if (primCount <= 0) return;
    this._bindVertexLayout(dev, 0);
    if (!this._applyStateAndProgram(dev, this._st.vlIsRhw, this._st.vlIsBgra)) return;
    this._setPrim(primType, primCount);
    this.gl.drawArrays(this._primMode, startVertex, this._primCount);
    this.stats.drawsThisFrame++;
  }

  drawIndexedPrimitive(dev, primType, baseVertex, minIdx, numVerts, startIdx, primCount) {
    if (primCount <= 0 || !dev.ibPtr) return;
    const gl = this.gl;
    const ib = this.runtime.com.get(dev.ibPtr);
    if (!ib) return;
    if (ib.dirty || !ib.glBuf) this.uploadIndexBuffer(ib);
    this._bindVertexLayout(dev, baseVertex);
    if (!this._applyStateAndProgram(dev, this._st.vlIsRhw, this._st.vlIsBgra)) return;
    this._bindElemBuf(ib.glBuf);
    const is32 = ib.format === 102; // D3DFMT_INDEX32
    this._setPrim(primType, primCount);
    gl.drawElements(this._primMode, this._primCount, is32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, startIdx * (is32 ? 4 : 2));
    this.stats.drawsThisFrame++;
  }

  drawPrimitiveUP(dev, primType, primCount, dataPtr, stride) {
    if (primCount <= 0 || !dataPtr) return;
    const gl = this.gl;
    this._setPrim(primType, primCount);
    const byteLen = this._primCount * stride;
    this._bindArrayBuf(this.dynVb);
    gl.bufferData(gl.ARRAY_BUFFER, this.runtime.mem.u8.subarray(dataPtr, dataPtr + byteLen), gl.STREAM_DRAW);
    this._bindVertexLayout(dev, 0, this.dynVb, stride);
    if (!this._applyStateAndProgram(dev, this._st.vlIsRhw, this._st.vlIsBgra)) return;
    gl.drawArrays(this._primMode, 0, this._primCount);
    this.stats.drawsThisFrame++;
  }

  drawIndexedPrimitiveUP(dev, primType, minIdx, numVerts, primCount, idxPtr, idxFmt, vtxPtr, stride) {
    if (primCount <= 0 || !idxPtr || !vtxPtr) return;
    const gl = this.gl;
    this._setPrim(primType, primCount);
    const is32 = idxFmt === 102;
    this._bindArrayBuf(this.dynVb);
    gl.bufferData(gl.ARRAY_BUFFER, this.runtime.mem.u8.subarray(vtxPtr, vtxPtr + (minIdx + numVerts) * stride), gl.STREAM_DRAW);
    this._bindElemBuf(this.dynIb);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.runtime.mem.u8.subarray(idxPtr, idxPtr + this._primCount * (is32 ? 4 : 2)), gl.STREAM_DRAW);
    this._bindVertexLayout(dev, 0, this.dynVb, stride);
    if (!this._applyStateAndProgram(dev, this._st.vlIsRhw, this._st.vlIsBgra)) return;
    gl.drawElements(this._primMode, this._primCount, is32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, 0);
    this.stats.drawsThisFrame++;
  }

  present(dev) {
    const gl = this.gl;
    const st = this._st;
    if (this.backFbo) {
      if (dev && (this.canvas.width !== dev.width || this.canvas.height !== dev.height)) {
        this.canvas.width = dev.width;
        this.canvas.height = dev.height;
      }
      if (st.scissorEnabled !== 0) { gl.disable(gl.SCISSOR_TEST); st.scissorEnabled = 0; }
      if (st.colorMask !== 0xF) { gl.colorMask(true, true, true, true); st.colorMask = 0xF; }
      // Discard MSAA depth/stencil attachment on Apple Silicon TBDR before resolve (saves ~16MB/frame!)
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.backFbo.fbo);
      gl.invalidateFramebuffer(gl.FRAMEBUFFER, this._invDepth);
      let readFbo = this.backFbo.fbo;
      if (this.backFbo.isMultisample) {
        const res = this._ensureResolveFbo(this.backFbo.width, this.backFbo.height);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.backFbo.fbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, res.fbo);
        gl.blitFramebuffer(
          0, 0, this.backFbo.width, this.backFbo.height,
          0, 0, res.width, res.height,
          gl.COLOR_BUFFER_BIT, gl.NEAREST,
        );
        readFbo = res.fbo;
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      gl.blitFramebuffer(
        0, 0, this.backFbo.width, this.backFbo.height,
        0, 0, this.canvas.width, this.canvas.height,
        gl.COLOR_BUFFER_BIT, gl.NEAREST,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      st.fbo = null;
      st.fboIsBack = false;
      // Kick Metal/ANGLE command buffer submission immediately (non-blocking) for lower GPU present latency
      gl.flush();
    }
    this.stats.drawsThisFrame = 0;
  }
}
