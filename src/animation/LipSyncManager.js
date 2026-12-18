/**
 * Live2D 嘴型同步管理器
 * - 依據 Web Audio API 實時 RMS 音量平滑更新 ParamMouthOpenY
 * - 語音停止時立即歸零閉嘴，絕不在停止後張嘴
 */
export class LipSyncManager {
  constructor(audioAnalyzer, live2dManager, options = {}) {
    this.analyzer = audioAnalyzer;
    this.live2d = live2dManager;
    this.sensitivity = options.sensitivity ?? 1.8;
    this.smoothing = options.smoothing ?? 0.25;
    this.enableMouthForm = options.enableMouthForm ?? true;
    this.active = false;
    this.currentOpen = 0;
    this.rafId = null;
    this.onLevelCallback = null;
  }

  setOptions({ sensitivity, smoothing, enableMouthForm }) {
    if (sensitivity !== undefined) this.sensitivity = sensitivity;
    if (smoothing !== undefined) this.smoothing = smoothing;
    if (enableMouthForm !== undefined) this.enableMouthForm = enableMouthForm;
  }

  onLevel(cb) {
    this.onLevelCallback = cb;
  }

  start() {
    if (this.active) return;
    this.active = true;
    const tick = () => {
      if (!this.active) return;
      const rms = this.analyzer.getRMS();
      // 噪音門檻，避免底噪導致靜音時微張嘴
      const gated = rms < 0.012 ? 0 : Math.min(1, (rms - 0.012) * 6.5 * this.sensitivity);
      this.currentOpen = this.currentOpen + (gated - this.currentOpen) * (1 - this.smoothing);
      if (this.currentOpen < 0.015) this.currentOpen = 0;

      this.live2d.setMouthOpen(this.currentOpen, this.enableMouthForm ? Math.min(0.4, this.currentOpen * 0.35) : null);
      if (this.onLevelCallback) this.onLevelCallback(this.currentOpen, rms);

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stopImmediate() {
    this.active = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.currentOpen = 0;
    this.live2d.setMouthOpen(0, null);
    if (this.onLevelCallback) this.onLevelCallback(0, 0);
  }
}
