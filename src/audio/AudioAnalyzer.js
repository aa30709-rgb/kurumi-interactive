/**
 * Web Audio API 實時音量振幅分析器
 * 供 LipSyncManager 平滑驅動 Live2D ParamMouthOpenY（非固定頻率機械開合）
 */
export class AudioAnalyzer {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.sourceMap = new WeakMap();
    this.timeData = null;
  }

  ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AudioCtx();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.4;
      this.analyser.connect(this.ctx.destination);
      this.timeData = new Float32Array(this.analyser.fftSize);
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume();
    }
  }

  attachAudioElement(audioEl) {
    this.ensureContext();
    if (!this.sourceMap.has(audioEl)) {
      const src = this.ctx.createMediaElementSource(audioEl);
      src.connect(this.analyser);
      this.sourceMap.set(audioEl, src);
    }
  }

  getRMS() {
    if (!this.analyser || !this.timeData) return 0;
    this.analyser.getFloatTimeDomainData(this.timeData);
    let sumSq = 0;
    for (let i = 0; i < this.timeData.length; i++) {
      const v = this.timeData[i];
      sumSq += v * v;
    }
    return Math.sqrt(sumSq / this.timeData.length);
  }
}
