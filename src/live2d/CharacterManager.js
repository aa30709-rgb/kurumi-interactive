/**
 * CharacterManager — 角色協調層
 * 負責統整 Live2DManager、ModelChecker、ExpressionManager、EmotionManager 與 LipSyncManager，
 * 讓 GameManager 與 DialogueManager 不直接耦合底層 Cubism 細節。
 */
export class CharacterManager {
  constructor({ live2dManager, nanoLive2dManager = null, videoManager = null, modelChecker, expressionManager, emotionManager, lipSyncManager }) {
    this.live2d = live2dManager;
    this.nanoLive2d = nanoLive2dManager;
    this.video = videoManager;
    this.modelChecker = modelChecker;
    this.expressions = expressionManager;
    this.emotion = emotionManager;
    this.lipSync = lipSyncManager;
    this.renderMode = 'nano-live2d'; // 'nano-live2d' | 'video' | 'live2d'
    this.lastReport = null;
    this.isModelReady = false;
  }

  async init(settings) {
    await this.expressions.loadConfig();
    this.applySettings(settings);
  }

  _syncStageVisibility() {
    const nanoCanvas = this.nanoLive2d?.canvas;
    const cubismCanvas = this.live2d?.canvas;
    if (nanoCanvas) nanoCanvas.classList.toggle('hidden', this.renderMode !== 'nano-live2d');
    if (cubismCanvas) cubismCanvas.classList.toggle('hidden', this.renderMode !== 'live2d');
    if (this.video) {
      this.video.setEnabled(this.renderMode === 'video');
    }
    if (this.nanoLive2d && this.renderMode !== 'nano-live2d') {
      this.nanoLive2d.stop();
    }
  }

  applySettings(settings) {
    const l2d = settings?.live2d || {};
    this.renderMode = l2d.renderMode || 'nano-live2d';
    this.live2d.setQuality(l2d.quality || 'high');
    if (this.nanoLive2d) {
      this.nanoLive2d.setQuality(l2d.quality || 'high');
    }
    this.lipSync.setOptions({
      sensitivity: l2d.lipSyncSensitivity ?? 1.8,
      smoothing: l2d.lipSyncSmoothing ?? 0.25,
      enableMouthForm: l2d.enableMouthForm ?? true,
    });
    this._syncStageVisibility();
  }

  async inspectAndLoad() {
    this._syncStageVisibility();

    if (this.renderMode === 'nano-live2d' && this.nanoLive2d) {
      const loadRes = this.nanoLive2d.ready
        ? (this.nanoLive2d.start(), this.nanoLive2d.resize(), { ok: true, mode: 'nano-live2d', layerCount: this.nanoLive2d.layerOrder.length, expressions: Object.keys(this.expressions.config || {}) })
        : await this.nanoLive2d.load('./assets/live2d/kurumi_layers/manifest.json');
      this.isModelReady = Boolean(loadRes.ok);
      if (this.isModelReady) {
        await this.returnToIdle();
      }
      return {
        report: { valid: this.isModelReady, mode: 'nano-live2d', selectedModelJson: 'NanoLive2D WebGL2 40-Layer Kurumi' },
        loadRes,
        ready: this.isModelReady,
      };
    }

    if (this.renderMode === 'video' && this.video) {
      this.video.setEnabled(true);
      const vrep = await this.video.inspect();
      await this.video.activateInitial();
      this.isModelReady = true;
      return { report: { valid: true, mode: 'video', ...vrep }, loadRes: { ok: true, mode: 'video' }, ready: true };
    }

    if (this.video) this.video.setEnabled(false);
    const report = await this.modelChecker.inspect();
    this.lastReport = report;

    if (report.valid && report.selectedModelJson) {
      const loadRes = await this.live2d.loadModel(report.selectedModelJson, report.coreSdkPath);
      this.isModelReady = Boolean(loadRes.ok);
      if (this.isModelReady) {
        await this.returnToIdle();
      }
      return { report, loadRes, ready: this.isModelReady };
    }

    this.isModelReady = false;
    return {
      report,
      loadRes: { ok: false, reason: 'ASSETS_INCOMPLETE', message: 'Live2D SDK 或模型檔案尚未齊全' },
      ready: false,
    };
  }

  resize() {
    if (this.renderMode === 'nano-live2d' && this.nanoLive2d) {
      this.nanoLive2d.resize();
    } else if (this.renderMode === 'live2d') {
      this.live2d.resize();
    }
  }

  getExpressions() {
    return this.expressions.getList();
  }

  async setExpression(expressionId, lineId = null) {
    if (this.renderMode === 'nano-live2d' && this.nanoLive2d) {
      return await this.nanoLive2d.applyExpression(expressionId);
    }
    if (this.renderMode === 'video' && this.video) {
      if (lineId) {
        return await this.video.playLineVideo(lineId, expressionId);
      }
      return await this.video.playState(expressionId);
    }
    return await this.expressions.apply(expressionId);
  }

  /**
   * 語音播放結束或停止時：立即閉嘴並切回待機狀態
   */
  async returnToIdle() {
    this.lipSync.stopImmediate();
    if (this.renderMode === 'nano-live2d' && this.nanoLive2d) {
      const state = this.emotion.getState();
      return await this.nanoLive2d.applyExpression(state.idleExpression || 'Normal');
    }
    if (this.renderMode === 'video' && this.video) {
      return await this.video.playState('idle');
    }
    const state = this.emotion.getState();
    const idleExp = state.idleExpression || 'Normal';
    return await this.expressions.apply(idleExp);
  }
}
