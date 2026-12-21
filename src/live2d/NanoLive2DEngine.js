/**
 * NanoLive2DEngine — 零 SDK 開源 WebGL2 網格變形＋硬體 Stencil 裁切角色引擎
 * 靈感源自 Return7-T/nano-live2d-studio：
 * - 直接載入 40 層審查通過的透明 RGBA 圖層（assets/live2d/kurumi_layers/manifest.json）
 * - 使用 WebGL2 4x4 曲面網格變形（頭髮波浪擺動、呼吸、轉頭透視）
 * - 使用 WebGL2 硬體 Stencil Buffer 裁切左右眼瞳孔（紅眼＋金色時鐘眼絕不溢出眼眶）
 * - 內建自然呼吸、自然眨眼、滑鼠視線追蹤、頭髮彈簧物理、8 種情緒表情、Web Audio 即時對嘴
 */

const VS_SRC = `#version 300 es
precision highp float;
in vec2 a_pos;
in vec2 a_uv;
uniform vec2 u_resolution;
out vec2 v_uv;
void main() {
  vec2 zeroToOne = a_pos / u_resolution;
  vec2 clip = zeroToOne * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = a_uv;
}
`;

const FS_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_tex;
uniform float u_alpha;
uniform float u_alphaTest;
out vec4 outColor;
void main() {
  vec4 c = texture(u_tex, v_uv);
  if (c.a < u_alphaTest) discard;
  outColor = vec4(c.rgb, c.a * u_alpha);
}
`;

const EXPRESSION_PRESETS = {
  Normal:    { browY: 0,    browTilt: 0,     eyeOpenBias: 1.0,  eyeSmile: 0,    cheek: 0.0,  headTilt: 0.0,   headPitch: 0.0 },
  Smile:     { browY: -3,   browTilt: 0.04,  eyeOpenBias: 0.92, eyeSmile: 0.35, cheek: 0.25, headTilt: 0.035, headPitch: -0.02 },
  Happy:     { browY: -6,   browTilt: 0.06,  eyeOpenBias: 0.78, eyeSmile: 0.65, cheek: 0.50, headTilt: 0.055, headPitch: -0.03 },
  Shy:       { browY: 2,    browTilt: -0.07, eyeOpenBias: 0.88, eyeSmile: 0.15, cheek: 0.95, headTilt: -0.06, headPitch: 0.05 },
  Teasing:   { browY: -2,   browTilt: -0.03, eyeOpenBias: 0.74, eyeSmile: 0.25, cheek: 0.18, headTilt: 0.07,  headPitch: 0.04 },
  Angry:     { browY: 7,    browTilt: 0.16,  eyeOpenBias: 0.84, eyeSmile: 0.0,  cheek: 0.12, headTilt: -0.03, headPitch: 0.06 },
  Surprised: { browY: -10,  browTilt: -0.02, eyeOpenBias: 1.12, eyeSmile: 0.0,  cheek: 0.20, headTilt: 0.0,   headPitch: -0.05 },
  Serious:   { browY: 4,    browTilt: 0.08,  eyeOpenBias: 0.86, eyeSmile: 0.0,  cheek: 0.0,  headTilt: 0.0,   headPitch: 0.03 },
};

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

export class NanoLive2DEngine {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.gl = null;
    this.program = null;
    this.manifest = null;
    this.layers = new Map(); // id -> { meta, tex }
    this.layerOrder = [];
    this.ready = false;
    this.running = false;
    this.rafId = null;
    this.quality = 'high';

    // Real-time parameters
    this.mouthOpenTarget = 0;
    this.mouthOpen = 0;
    this.mouthFormTarget = 0;
    this.mouthForm = 0;

    this.targetExpr = { ...EXPRESSION_PRESETS.Normal };
    this.curExpr = { ...EXPRESSION_PRESETS.Normal };
    this.currentExpressionId = 'Normal';

    // Pointer gaze (-1..1)
    this.pointerX = 0;
    this.pointerY = 0;
    this.gazeX = 0;
    this.gazeY = 0;

    // Blink state machine
    this.blinkTimer = 2.6;
    this.blinkPhase = -1; // -1 = open, 0..1 = blinking
    this.blinkDuration = 0.16;

    // Spring-damper physics for hair sway
    this.hairSwayX = 0;
    this.hairVelX = 0;
    this.hairSwayY = 0;
    this.hairVelY = 0;
    this.prevHeadX = 0;
    this.prevHeadY = 0;

    this.time = 0;
    this._lastTs = 0;
    this._onPointerMove = null;
    this._resizeObserver = null;
    this._onResize = null;
  }

  _getDpr() {
    const dpr = window.devicePixelRatio || 1;
    if (this.quality === 'low') return 1;
    if (this.quality === 'medium') return Math.min(dpr, 1.5);
    return Math.min(dpr, 2);
  }

  setQuality(quality = 'high') {
    this.quality = quality;
    this.resize();
  }

  setMouthOpen(openValue, formValue = null) {
    this.mouthOpenTarget = clamp(Number(openValue) || 0, 0, 1);
    if (formValue !== null && formValue !== undefined) {
      this.mouthFormTarget = clamp(Number(formValue) || 0, -1, 1);
    } else {
      this.mouthFormTarget = 0;
    }
    if (this.mouthOpenTarget === 0) {
      // Immediate crisp closure when audio stops
      this.mouthOpen = 0;
    }
  }

  async applyExpression(expressionId) {
    const key = EXPRESSION_PRESETS[expressionId] ? expressionId : 'Normal';
    this.currentExpressionId = key;
    this.targetExpr = { ...EXPRESSION_PRESETS[key] };
    return { applied: true, mode: 'nano-live2d', expressionId: key };
  }

  async load(manifestUrl = './assets/live2d/kurumi_layers/manifest.json') {
    const bust = `v=${Date.now()}`;
    const sep = manifestUrl.includes('?') ? '&' : '?';
    const res = await fetch(`${manifestUrl}${sep}${bust}`, { cache: 'no-store' });
    if (!res.ok) {
      return { ok: false, reason: 'MANIFEST_NOT_FOUND', message: `找不到 NanoLive2D 圖層清單 (${manifestUrl})` };
    }
    this.manifest = await res.json();

    if (!this.gl) {
      const ok = this._initWebGL2();
      if (!ok) {
        return { ok: false, reason: 'NO_WEBGL2', message: '瀏覽器不支援 WebGL2' };
      }
    }

    // Load all 40 transparent RGBA textures in parallel
    const entries = await Promise.all(
      this.manifest.layers.map(async (meta) => {
        const img = await this._loadImage(`./${meta.file.replace(/^\/+/, '')}?${bust}`);
        const tex = this._createTexture(img);
        return { meta, tex };
      })
    );

    this.layers.clear();
    this.layerOrder = [];
    for (const item of entries) {
      this.layers.set(item.meta.id, item);
      this.layerOrder.push(item.meta.id);
    }

    this.ready = true;
    this._bindEvents();
    this.resize();
    this.start();

    return {
      ok: true,
      mode: 'nano-live2d',
      layerCount: this.layerOrder.length,
      hasParamMouthOpenY: true,
      hasParamMouthForm: true,
      expressions: Object.keys(EXPRESSION_PRESETS),
    };
  }

  _initWebGL2() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: false,
      stencil: true,
      depth: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) return false;
    this.gl = gl;

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.error('NanoLive2D shader error:', gl.getShaderInfoLog(s));
        return null;
      }
      return s;
    };

    const vs = compile(gl.VERTEX_SHADER, VS_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FS_SRC);
    if (!vs || !fs) return false;

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('NanoLive2D link error:', gl.getProgramInfoLog(prog));
      return false;
    }
    this.program = prog;
    this.locPos = gl.getAttribLocation(prog, 'a_pos');
    this.locUv = gl.getAttribLocation(prog, 'a_uv');
    this.locRes = gl.getUniformLocation(prog, 'u_resolution');
    this.locTex = gl.getUniformLocation(prog, 'u_tex');
    this.locAlpha = gl.getUniformLocation(prog, 'u_alpha');
    this.locAlphaTest = gl.getUniformLocation(prog, 'u_alphaTest');

    this.vao = gl.createVertexArray();
    this.posBuf = gl.createBuffer();
    this.uvBuf = gl.createBuffer();
    this.idxBuf = gl.createBuffer();

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.enableVertexAttribArray(this.locPos);
    gl.vertexAttribPointer(this.locPos, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
    gl.enableVertexAttribArray(this.locUv);
    gl.vertexAttribPointer(this.locUv, 2, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.bindVertexArray(null);

    // Prebuild 8x8 grid UV & index buffer (9x9 = 81 vertices, 64 quads = 128 smooth triangles)
    const N = 8;
    const uvs = [];
    const indices = [];
    for (let j = 0; j <= N; j++) {
      for (let i = 0; i <= N; i++) {
        uvs.push(i / N, j / N);
      }
    }
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const a = j * (N + 1) + i;
        const b = a + 1;
        const c = a + (N + 1);
        const d = c + 1;
        indices.push(a, b, c, b, d, c);
      }
    }
    this.gridN = N;
    this.gridIndicesCount = indices.length;
    this.posArray = new Float32Array((N + 1) * (N + 1) * 2);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvs), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.idxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);

    return true;
  }

  _loadImage(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => resolve(img);
      img.onerror = (e) => reject(new Error(`Failed to load layer ${url}: ${e}`));
      img.src = url;
    });
  }

  _createTexture(img) {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    return tex;
  }

  _bindEvents() {
    if (!this._onPointerMove) {
      this._onPointerMove = (e) => {
        const w = window.innerWidth || 1;
        const h = window.innerHeight || 1;
        this.pointerX = clamp((e.clientX / w - 0.5) * 2, -1, 1);
        this.pointerY = clamp((e.clientY / h - 0.5) * 2, -1, 1);
      };
      window.addEventListener('pointermove', this._onPointerMove, { passive: true });
    }
    if (!this._onResize) {
      this._onResize = () => this.resize();
      window.addEventListener('resize', this._onResize);
    }
    const parent = this.canvas?.parentElement;
    if (parent && typeof ResizeObserver !== 'undefined' && !this._resizeObserver) {
      this._resizeObserver = new ResizeObserver(() => this.resize());
      this._resizeObserver.observe(parent);
    }
  }

  resize() {
    if (!this.canvas || !this.gl) return;
    const parent = this.canvas.parentElement;
    const rect = parent ? parent.getBoundingClientRect() : null;
    const cssW = rect && rect.width > 20 ? Math.floor(rect.width) : window.innerWidth;
    const cssH = rect && rect.height > 20 ? Math.floor(rect.height) : Math.floor(window.innerHeight * 0.72);
    const dpr = this._getDpr();
    const targetW = Math.max(2, Math.floor(cssW * dpr));
    const targetH = Math.max(2, Math.floor(cssH * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.canvas.style.width = `${cssW}px`;
      this.canvas.style.height = `${cssH}px`;
    }
    this.gl.viewport(0, 0, targetW, targetH);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this._lastTs = performance.now();
    const loop = (ts) => {
      if (!this.running) return;
      const dt = Math.min(0.05, Math.max(0.001, (ts - this._lastTs) / 1000));
      this._lastTs = ts;
      this._step(dt);
      this._render();
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop() {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _step(dt) {
    this.time += dt;

    // Smoothly interpolate expression parameters
    const expRate = 1 - Math.exp(-7.5 * dt);
    for (const k of Object.keys(this.curExpr)) {
      this.curExpr[k] = lerp(this.curExpr[k], this.targetExpr[k], expRate);
    }

    // Smooth gaze tracking
    const gazeRate = 1 - Math.exp(-6.0 * dt);
    this.gazeX = lerp(this.gazeX, this.pointerX, gazeRate);
    this.gazeY = lerp(this.gazeY, this.pointerY, gazeRate);

    // Smooth mouth open (immediate 0 handled in setMouthOpen)
    const mouthRate = 1 - Math.exp(-26.0 * dt);
    this.mouthOpen = this.mouthOpenTarget === 0 ? 0 : lerp(this.mouthOpen, this.mouthOpenTarget, mouthRate);
    this.mouthForm = lerp(this.mouthForm, this.mouthFormTarget, 1 - Math.exp(-12.0 * dt));

    // Natural blinking state machine
    if (this.blinkPhase < 0) {
      this.blinkTimer -= dt;
      if (this.blinkTimer <= 0) {
        this.blinkPhase = 0;
        this.blinkDuration = 0.14 + Math.random() * 0.05;
        this.blinkTimer = 2.6 + Math.random() * 3.4;
      }
    } else {
      this.blinkPhase += dt / this.blinkDuration;
      if (this.blinkPhase >= 1) {
        this.blinkPhase = -1;
      }
    }

    // Head sway + spring-damper secondary physics for hair
    const t = this.time;
    const headX = Math.sin(t * 0.9) * 0.45 + this.gazeX * 0.65;
    const headY = Math.sin(t * 1.35 + 0.6) * 0.35 + this.gazeY * 0.45;
    const dvx = (headX - this.prevHeadX) / dt;
    const dvy = (headY - this.prevHeadY) / dt;
    this.prevHeadX = headX;
    this.prevHeadY = headY;

    // Spring-damper integration
    const kSpring = 36.0;
    const damping = 5.2;
    this.hairVelX += (-kSpring * this.hairSwayX - damping * this.hairVelX - dvx * 1.4) * dt;
    this.hairSwayX = clamp(this.hairSwayX + this.hairVelX * dt, -1.5, 1.5);
    this.hairVelY += (-kSpring * this.hairSwayY - damping * this.hairVelY - dvy * 1.2) * dt;
    this.hairSwayY = clamp(this.hairSwayY + this.hairVelY * dt, -1.5, 1.5);
  }

  _getBlinkFactor() {
    if (this.blinkPhase < 0) return 1.0;
    // Smooth close-then-open curve
    return Math.abs(Math.cos(this.blinkPhase * Math.PI));
  }

  _drawLayer(id, transformFn, alpha = 1.0, alphaTest = 0.0) {
    const item = this.layers.get(id);
    if (!item || alpha <= 0.004) return;
    const gl = this.gl;
    const { x, y, w, h } = item.meta;
    const N = this.gridN;
    const arr = this.posArray;
    let ptr = 0;

    for (let j = 0; j <= N; j++) {
      const v = j / N;
      const py = y + v * h;
      for (let i = 0; i <= N; i++) {
        const u = i / N;
        const px = x + u * w;
        const [sx, sy] = transformFn(px, py, u, v);
        arr[ptr++] = sx;
        arr[ptr++] = sy;
      }
    }

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf);
    gl.bufferData(gl.ARRAY_BUFFER, arr, gl.DYNAMIC_DRAW);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, item.tex);
    gl.uniform1i(this.locTex, 0);
    gl.uniform1f(this.locAlpha, alpha);
    gl.uniform1f(this.locAlphaTest, alphaTest);

    gl.drawElements(gl.TRIANGLES, this.gridIndicesCount, gl.UNSIGNED_SHORT, 0);
    gl.bindVertexArray(null);
  }

  _render() {
    if (!this.ready || !this.gl || !this.manifest) return;
    const gl = this.gl;
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const mw = this.manifest.canvasWidth;
    const mh = this.manifest.canvasHeight;
    const anc = this.manifest.anchors;

    gl.clearColor(0, 0, 0, 0);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.uniform2f(this.locRes, cw, ch);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    // Fit Kurumi bust cleanly in center stage (focusing upper torso + face nicely above dialogue box)
    const scale = (ch * 1.18) / mh;
    const offsetX = cw * 0.5 - mw * 0.5 * scale;
    const offsetY = ch * 0.03;

    const t = this.time;
    const breath = Math.sin(t * 1.65); // ~3.8s cycle
    const bodySwayX = Math.sin(t * 0.7) * 5.0 + this.gazeX * 7.0;
    const bodyBreathY = breath * 5.5;
    const bodyScaleY = 1.0 + breath * 0.006;

    const headRotZ = Math.sin(t * 0.85) * 0.022 + this.curExpr.headTilt + this.gazeX * 0.022;
    // Anchor head displacement tightly to body sway/breath so chin NEVER detaches from neck/choker!
    const headShiftX = bodySwayX * 0.85 + Math.sin(t * 0.9) * 3.5 + this.gazeX * 7.5;
    const headShiftY = bodyBreathY + clamp(this.curExpr.headPitch * 10.0 + this.gazeY * 6.0, -7.0, 10.0);
    const cosH = Math.cos(headRotZ);
    const sinH = Math.sin(headRotZ);
    const [npx, npy] = anc.neckPivot;
    const [bpx, bpy] = anc.bodyPivot;

    const toScreen = (x, y) => [offsetX + x * scale, offsetY + y * scale];

    // Body transform (subtle breathing expansion + gentle sway)
    const bodyTf = (px, py) => {
      const dx = px - bpx;
      const dy = py - bpy;
      const x = bpx + dx + bodySwayX * clamp(1 - (py / mh) * 0.6, 0.2, 1.0);
      const y = bpy + dy * bodyScaleY + bodyBreathY;
      return toScreen(x, y);
    };

    // Head rigid + subtle perspective transform around neckPivot
    const headRaw = (px, py, extraX = 0, extraY = 0) => {
      const dx = px - npx;
      const dy = py - npy;
      const rx = dx * cosH - dy * sinH;
      const ry = dx * sinH + dy * cosH;
      return [npx + rx + headShiftX + extraX, npy + ry + headShiftY + extraY];
    };
    const headTf = (px, py) => {
      const [hx, hy] = headRaw(px, py);
      return toScreen(hx, hy);
    };

    // Twin-tails / back hair: single unbroken mesh anchored at twinTailPivot (global Y phase, ZERO tearing!)
    // Keep top region behind red ribbons locked (py <= pivot[1] + 150) so zero ribbon edge detaches!
    const backHairTf = (px, py) => {
      const isLeft = px > mw * 0.5;
      const pivot = isLeft ? anc.twinTailLPivot : anc.twinTailRPivot;
      const relY = clamp((py - (pivot[1] + 140)) / (mh * 0.48), 0, 1.5);
      const bend = Math.pow(relY, 1.75);
      const waveX = (Math.sin(t * 1.45 + (isLeft ? 0.8 : 0.0) - relY * 1.6) * 12.0 + this.hairSwayX * 22.0) * bend;
      const waveY = (Math.cos(t * 1.2 + relY) * 3.5 + this.hairSwayY * 8.0) * bend;
      const [hx, hy] = headRaw(px, py, waveX, waveY);
      return toScreen(hx, hy);
    };

    // Front & side hair: subtle spring-damper inertia on tips
    const frontHairTf = (px, py, u, v) => {
      const tipWeight = Math.pow(v, 1.8);
      const swayX = (Math.sin(t * 1.8 + u * 2.0) * 3.5 + this.hairSwayX * 11.0) * tipWeight;
      const swayY = (this.hairSwayY * 4.5) * tipWeight;
      const [hx, hy] = headRaw(px, py, swayX, swayY);
      return toScreen(hx, hy);
    };

    // Eye opening factor (blink * expression bias)
    const blink = this._getBlinkFactor();
    const eyeOpen = clamp(blink * this.curExpr.eyeOpenBias, 0.0, 1.15);
    const [erx, ery] = anc.eyeRCenter;
    const [elx, ely] = anc.eyeLCenter;
    const pupilDx = this.gazeX * 9.0;
    const pupilDy = this.gazeY * 6.0;

    const makeEyeWhiteTf = (cx, cy) => (px, py) => {
      const sy = Math.max(0.03, eyeOpen);
      const y = cy + (py - cy) * sy;
      const [hx, hy] = headRaw(px, y);
      return toScreen(hx, hy);
    };

    const makeIrisTf = (cx, cy) => (px, py) => {
      const [hx, hy] = headRaw(px + pupilDx, py + pupilDy);
      return toScreen(hx, hy);
    };

    const makeLashTf = (cx, cy) => (px, py, u, v) => {
      // As eye closes (eyeOpen -> 0), upper lash smoothly drops toward eye center & flattens slightly
      const closeT = clamp(1 - eyeOpen, 0, 1);
      const smileArc = this.curExpr.eyeSmile * Math.sin(u * Math.PI) * -9.0;
      const dropY = closeT * 24.0 + smileArc;
      const [hx, hy] = headRaw(px, py + dropY);
      return toScreen(hx, hy);
    };

    const makeBrowTf = (isLeft) => (px, py, u) => {
      const tilt = this.curExpr.browTilt * (isLeft ? -1 : 1) * (u - 0.5) * 36.0;
      const [hx, hy] = headRaw(px, py + this.curExpr.browY + tilt);
      return toScreen(hx, hy);
    };

    // Mouth transforms (Web Audio real-time lip-sync!)
    const [mx, my] = anc.mouthCenter;
    const mOpen = this.mouthOpen;
    const isSpeaking = mOpen >= 0.04;
    const closedAlpha = isSpeaking ? clamp(1 - (mOpen - 0.04) / 0.14, 0, 1) : 1.0;
    const openAlpha = isSpeaking ? clamp((mOpen - 0.03) / 0.12, 0, 1) : 0.0;
    const mouthScaleY = 0.25 + mOpen * 0.95;
    const mouthScaleX = 0.92 + mOpen * 0.16 + this.mouthForm * 0.15;

    const mouthOpenTf = (px, py) => {
      const x = mx + (px - mx) * mouthScaleX;
      const y = my + (py - my) * mouthScaleY;
      const [hx, hy] = headRaw(x, y);
      return toScreen(hx, hy);
    };
    const mouthUpperTf = (px, py) => {
      const [hx, hy] = headRaw(px, py - mOpen * 5.0);
      return toScreen(hx, hy);
    };
    const mouthLowerTf = (px, py) => {
      const [hx, hy] = headRaw(px, py + mOpen * 11.0);
      return toScreen(hx, hy);
    };

    // --- 1. BACK HAIR (single unbroken full-length twin-tail mesh behind shoulders & dress, ZERO tearing!) ---
    this._drawLayer('Back_Hair', backHairTf, 1.0);

    // --- 2. BODY (underneath costume) ---
    this._drawLayer('Body', bodyTf, 1.0);
    this._drawLayer('Shoulder', bodyTf, 1.0);
    this._drawLayer('Neck', bodyTf, 1.0);
    this._drawLayer('Arms_R', bodyTf, 1.0);
    this._drawLayer('Arms_L', bodyTf, 1.0);

    // --- 3. COSTUME (on top of body/neck) ---
    this._drawLayer('Dress_Base', bodyTf, 1.0);
    this._drawLayer('Lace', bodyTf, 1.0);
    this._drawLayer('Ribbons', bodyTf, 1.0);
    this._drawLayer('Costume_Decorations', bodyTf, 1.0);
    this._drawLayer('Collar', bodyTf, 1.0);

    // --- 4. FACE ---
    this._drawLayer('Face_Base', headTf, 1.0);
    this._drawLayer('Chin', headTf, 1.0);
    this._drawLayer('Face_Shadow', headTf, 1.0);
    if (this.curExpr.cheek > 0.01) {
      this._drawLayer('Cheek', headTf, this.curExpr.cheek);
    }

    // --- 5. MOUTH (Web Audio Lip-Sync: clean anime Mouth_Inside + Teeth directly over Face_Base, zero dotted cover rings!) ---
    if (openAlpha > 0.01) {
      this._drawLayer('Mouth_Inside', mouthOpenTf, openAlpha);
      this._drawLayer('Teeth', mouthOpenTf, openAlpha);
    }
    if (closedAlpha > 0.01) {
      this._drawLayer('Mouth_Closed', headTf, closedAlpha);
    }

    // --- 6. EYES with WebGL2 Hardware Stencil Clipping ---
    gl.enable(gl.STENCIL_TEST);

    // Right Eye (Viewer's Left — Red Eye)
    gl.stencilMask(0xFF);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    gl.stencilFunc(gl.ALWAYS, 1, 0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    this._drawLayer('Eye_White_R', makeEyeWhiteTf(erx, ery), eyeOpen > 0.06 ? 1.0 : 0.0, 0.2);

    gl.stencilFunc(gl.EQUAL, 1, 0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    if (eyeOpen > 0.06) {
      this._drawLayer('Iris_R', makeIrisTf(erx, ery), 1.0);
      this._drawLayer('Pupil_R', makeIrisTf(erx, ery), 1.0);
    }

    // Left Eye (Viewer's Right — Golden Clock Eye)
    gl.stencilMask(0xFF);
    gl.clear(gl.STENCIL_BUFFER_BIT);
    gl.stencilFunc(gl.ALWAYS, 2, 0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE);
    this._drawLayer('Eye_White_L', makeEyeWhiteTf(elx, ely), eyeOpen > 0.06 ? 1.0 : 0.0, 0.2);

    gl.stencilFunc(gl.EQUAL, 2, 0xFF);
    gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
    if (eyeOpen > 0.06) {
      this._drawLayer('Clock_Eye_Base', makeIrisTf(elx, ely), 1.0);
      this._drawLayer('Clock_Markings', makeIrisTf(elx, ely), 1.0);
      this._drawLayer('Clock_Pupil', makeIrisTf(elx, ely), 1.0);
    }

    gl.disable(gl.STENCIL_TEST);

    // Eyelids, Eyelashes & Eyebrows (drawn cleanly on top of clipped sclera/irises)
    this._drawLayer('Eyelid_R', makeLashTf(erx, ery), 1.0);
    this._drawLayer('Eyelid_L', makeLashTf(elx, ely), 1.0);
    this._drawLayer('Eyelashes_R', makeLashTf(erx, ery), 1.0);
    this._drawLayer('Eyelashes_L', makeLashTf(elx, ely), 1.0);
    this._drawLayer('Eyebrow_R', makeBrowTf(false), 1.0);
    this._drawLayer('Eyebrow_L', makeBrowTf(true), 1.0);

    // --- 7. FRONT HAIR, SIDE HAIR & HEADDRESS ---
    this._drawLayer('Side_Hair_R', frontHairTf, 1.0);
    this._drawLayer('Side_Hair_L', frontHairTf, 1.0);
    this._drawLayer('Front_Hair', frontHairTf, 1.0);
    this._drawLayer('Hair_Accessories', headTf, 1.0);
  }
}
