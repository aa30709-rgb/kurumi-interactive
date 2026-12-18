/**
 * 獨立 Live2D Character Engine（不綁定特定角色或遊戲邏輯）
 * - 嚴格使用 Live2D Cubism SDK for Web (live2dcubismcore.min.js) + PixiJS + pixi-live2d-display
 * - 不使用任何靜態 PNG 圖片冒充 Live2D
 */
export class Live2DManager {
  constructor(canvasEl) {
    this.canvas = canvasEl;
    this.app = null;
    this.model = null;
    this.loadedModelPath = null;
    this.quality = 'high';
    this.mouthOpenTarget = 0;
    this.mouthFormTarget = null;
    this.paramOverrides = {};
    this.availableExpressions = [];
    this.hasParamMouthOpenY = false;
    this.hasParamMouthForm = false;
    this._resizeHandler = null;
  }

  _getResolutionForQuality(quality) {
    const dpr = window.devicePixelRatio || 1;
    if (quality === 'low') return 1;
    if (quality === 'medium') return Math.min(dpr, 1.5);
    return Math.min(dpr, 2);
  }

  setQuality(quality = 'high') {
    this.quality = quality;
    if (this.app && this.app.renderer) {
      this.app.renderer.resolution = this._getResolutionForQuality(quality);
      if (this.canvas?.parentElement) {
        this.app.resize();
      }
      if (this._resizeHandler) this._resizeHandler();
    }
  }

  async ensureCubismCore(coreSdkPath) {
    if (window.Live2DCubismCore) return true;
    return await new Promise((resolve) => {
      const existing = document.querySelector(`script[data-cubism-core="true"]`);
      if (existing) existing.remove();
      const s = document.createElement('script');
      s.dataset.cubismCore = 'true';
      s.src = './' + coreSdkPath.replace(/^\/+/, '');
      s.onload = () => resolve(Boolean(window.Live2DCubismCore));
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
  }

  async loadModel(modelJsonRelPath, coreSdkPath) {
    const coreOk = await this.ensureCubismCore(coreSdkPath);
    if (!coreOk) {
      return {
        ok: false,
        reason: 'MISSING_CUBISM_CORE',
        message: `缺少官方 Live2D Cubism Core (${coreSdkPath})`,
      };
    }

    if (!window.PIXI || !window.PIXI.live2d || !window.PIXI.live2d.Live2DModel) {
      return {
        ok: false,
        reason: 'MISSING_PIXI_LIVE2D',
        message: 'PixiJS 或 pixi-live2d-display 尚未載入（請確認網路或本機依賴）',
      };
    }

    if (typeof window.PIXI.live2d.Live2DModel.registerTicker === 'function' && window.PIXI.Ticker) {
      window.PIXI.live2d.Live2DModel.registerTicker(window.PIXI.Ticker);
    }

    const parent = this.canvas.parentElement;
    const rect = parent ? parent.getBoundingClientRect() : null;
    const initW = rect && rect.width > 20 ? Math.floor(rect.width) : window.innerWidth;
    const initH = rect && rect.height > 20 ? Math.floor(rect.height) : Math.floor(window.innerHeight * 0.68);

    if (!this.app) {
      this.app = new window.PIXI.Application({
        view: this.canvas,
        width: initW,
        height: initH,
        autoStart: true,
        transparent: true,
        backgroundAlpha: 0,
        antialias: this.quality !== 'low',
        resolution: this._getResolutionForQuality(this.quality),
        autoDensity: true,
      });
    }

    if (this.model) {
      this.app.stage.removeChild(this.model);
      this.model.destroy();
      this.model = null;
    }

    if (this._resizeHandler) {
      window.removeEventListener('resize', this._resizeHandler);
      this._resizeHandler = null;
    }

    const url = './' + modelJsonRelPath.replace(/^\/+/, '');
    const model = await window.PIXI.live2d.Live2DModel.from(url, {
      autoInteract: true,
    });
    this.model = model;
    this.loadedModelPath = modelJsonRelPath;

    // 置中並依舞台高度縮放，確保臉部與上半身完整呈現且不被底部對話框遮擋
    const fitModel = () => {
      if (!this.model || !this.app) return;
      const p = this.canvas.parentElement;
      const r = p ? p.getBoundingClientRect() : null;
      const w = r && r.width > 20 ? Math.floor(r.width) : this.app.screen.width || window.innerWidth;
      const h = r && r.height > 20 ? Math.floor(r.height) : this.app.screen.height || Math.floor(window.innerHeight * 0.68);
      if (w > 20 && h > 20) {
        this.app.renderer.resize(w, h);
      }
      const origW = this.model.internalModel?.originalWidth || this.model.width || 1000;
      const origH = this.model.internalModel?.originalHeight || this.model.height || 1000;
      // 若為全身模型，稍微放大聚焦上半身與臉部
      const zoomFactor = origH / origW > 1.5 ? 1.45 : 0.92;
      const scale = (h * zoomFactor) / origH;
      this.model.scale.set(scale);
      this.model.anchor.set(0.5, 0.5);
      this.model.x = w * 0.5;
      this.model.y = origH / origW > 1.5 ? h * 0.78 : h * 0.54;
    };
    fitModel();
    this._resizeHandler = fitModel;
    window.addEventListener('resize', fitModel);
    if (parent && typeof ResizeObserver !== 'undefined') {
      if (this._resizeObserver) this._resizeObserver.disconnect();
      this._resizeObserver = new ResizeObserver(() => fitModel());
      this._resizeObserver.observe(parent);
    }

    this.app.stage.addChild(model);

    // 偵測模型支援的表情與嘴型參數
    const coreModel = model.internalModel?.coreModel;
    const paramIds = coreModel?._model?.parameters?.ids || [];
    this.hasParamMouthOpenY = paramIds.includes('ParamMouthOpenY');
    this.hasParamMouthForm = paramIds.includes('ParamMouthForm');

    const expMgr = model.internalModel?.motionManager?.expressionManager;
    this.availableExpressions = (expMgr?.definitions || []).map((d) => d.Name || d.File || '');

    // 每幀在 Cubism 更新後套用嘴型同步與表情參數
    const origUpdate = model.internalModel.update.bind(model.internalModel);
    model.internalModel.update = (dt, now) => {
      origUpdate(dt, now);
      if (!coreModel) return;
      if (this.hasParamMouthOpenY) {
        coreModel.setParameterValueById('ParamMouthOpenY', this.mouthOpenTarget);
      }
      if (this.hasParamMouthForm && this.mouthFormTarget !== null) {
        coreModel.setParameterValueById('ParamMouthForm', this.mouthFormTarget);
      }
      for (const [pid, val] of Object.entries(this.paramOverrides)) {
        try {
          coreModel.setParameterValueById(pid, val);
        } catch (_) {}
      }
    };

    return {
      ok: true,
      modelPath: modelJsonRelPath,
      hasParamMouthOpenY: this.hasParamMouthOpenY,
      hasParamMouthForm: this.hasParamMouthForm,
      expressions: this.availableExpressions,
    };
  }

  resize() {
    if (this._resizeHandler) {
      this._resizeHandler();
    }
  }

  setMouthOpen(openY, mouthForm = null) {
    this.mouthOpenTarget = Math.max(0, Math.min(1, Number(openY) || 0));
    this.mouthFormTarget = mouthForm;
  }

  async applyExpression(expressionId, preferredNames = [], fallbackParams = {}) {
    if (!this.model) {
      return { applied: false, mode: 'no_model', expressionId };
    }
    const lowerMap = new Map(this.availableExpressions.map((n) => [n.toLowerCase(), n]));
    for (const cand of [expressionId, ...preferredNames]) {
      const hit = lowerMap.get(cand.toLowerCase());
      if (hit) {
        this.paramOverrides = {};
        await this.model.expression(hit);
        return { applied: true, mode: 'expression_file', matched: hit, expressionId };
      }
    }
    // 模型若無對應 .exp3.json，退回使用 Cubism 臉部參數控制（仍為原生 Live2D 參數，非貼圖疊加）
    this.paramOverrides = { ...fallbackParams };
    return { applied: true, mode: 'cubism_params', expressionId, params: fallbackParams };
  }
}
