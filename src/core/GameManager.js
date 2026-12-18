import { SettingsManager } from '../settings/SettingsManager.js';
import { ModelChecker } from '../live2d/ModelChecker.js';
import { Live2DManager } from '../live2d/Live2DManager.js';
import { NanoLive2DEngine } from '../live2d/NanoLive2DEngine.js';
import { VideoCharacterManager } from '../video/VideoCharacterManager.js';
import { CharacterManager } from '../live2d/CharacterManager.js';
import { AudioAnalyzer } from '../audio/AudioAnalyzer.js';
import { LipSyncManager } from '../animation/LipSyncManager.js';
import { ExpressionManager } from '../animation/ExpressionManager.js';
import { EmotionManager } from '../emotion/EmotionManager.js';
import { VoiceService } from '../audio/VoiceService.js';
import { DialogueManager } from '../dialogue/DialogueManager.js';

export class GameManager {
  constructor() {
    this.settingsMgr = new SettingsManager();
    this.modelChecker = new ModelChecker();
    this.live2d = new Live2DManager(document.getElementById('live2d-canvas'));
    this.nanoLive2d = new NanoLive2DEngine(document.getElementById('nano-live2d-canvas'));
    this.videoChar = new VideoCharacterManager(document.querySelector('.live2d-stage'));
    this.audioAnalyzer = new AudioAnalyzer();
    // 統一嘴型輸出介面：同時驅動 NanoLive2D WebGL2 與官方 Cubism Live2D
    this.mouthSink = {
      setMouthOpen: (openVal, formVal) => {
        this.nanoLive2d.setMouthOpen(openVal, formVal);
        this.live2d.setMouthOpen(openVal, formVal);
      },
    };
    this.lipSync = new LipSyncManager(this.audioAnalyzer, this.mouthSink);
    this.expressions = new ExpressionManager(this.live2d);
    this.emotion = new EmotionManager();
    this.character = new CharacterManager({
      live2dManager: this.live2d,
      nanoLive2dManager: this.nanoLive2d,
      videoManager: this.videoChar,
      modelChecker: this.modelChecker,
      expressionManager: this.expressions,
      emotionManager: this.emotion,
      lipSyncManager: this.lipSync,
    });
    this._callTimerId = null;
    this._callSeconds = 0;
    this.voice = new VoiceService(this.audioAnalyzer, this.lipSync);
    this.dialogue = new DialogueManager({
      characterManager: this.character,
      emotionManager: this.emotion,
      voiceService: this.voice,
      settingsManager: this.settingsMgr,
    });

    this.currentScreen = 'title';
    this.subtitlesVisible = true;
    this.hasPlayedGreeting = false;
    this.toastTimer = null;
  }

  async init() {
    // 立即綁定按鈕事件（避免手機網路載入 JSON 期間點擊無反應）
    this.isInitialized = false;
    this.bindEvents();

    const cfg = await this.settingsMgr.load();
    await this.character.init(cfg);
    await this.dialogue.loadDatabase();

    this.applySettingsToRuntime(cfg);
    this.renderOptions();
    this.renderExpressionButtons();
    this.renderEmotionPanel(this.emotion.getState());
    this.emotion.subscribe((st) => this.renderEmotionPanel(st));
    this.isInitialized = true;

    // 先行檢查 Live2D / NanoLive2D 狀態，但不阻塞標題畫面顯示
    this.refreshLive2DStatus().catch((e) => console.error(e));
  }

  applySettingsToRuntime(cfg) {
    const volume = cfg.audio?.volume ?? 0.9;
    this.voice.setVolume(volume);
    this.character.applySettings(cfg);

    // 同步快速工具列音量滑桿
    const quickVol = document.getElementById('quick-volume');
    if (quickVol) quickVol.value = String(Math.round(volume * 100));

    // 字幕顯示與字體大小
    const subs = cfg.subtitles || {};
    const fontSize = Math.max(16, Math.min(34, Number(subs.fontSize) || 22));
    document.documentElement.style.setProperty('--subtitle-tc-size', `${fontSize}px`);
    document.documentElement.style.setProperty('--subtitle-jp-size', `${Math.max(13, Math.round(fontSize * 0.72))}px`);

    const jpEl = document.getElementById('subtitle-jp');
    const tcEl = document.getElementById('subtitle-tc');
    if (jpEl) jpEl.classList.toggle('hidden', subs.showJapanese === false);
    if (tcEl) tcEl.classList.toggle('hidden', subs.showChinese === false);

    this.populateSettingsForm(cfg);
  }

  showScreen(screenName) {
    this.currentScreen = screenName;
    const titleEl = document.getElementById('screen-title');
    const gameEl = document.getElementById('screen-game');
    titleEl.classList.toggle('active', screenName === 'title');
    gameEl.classList.toggle('active', screenName === 'game');

    if (screenName === 'game') {
      requestAnimationFrame(() => this.character.resize());
      this._startCallTimer();
      if (!this.hasPlayedGreeting) {
        this.hasPlayedGreeting = true;
        this.dialogue.playGreeting();
      }
    } else {
      this._stopCallTimer();
      this.dialogue.stopCurrent();
    }
  }

  _startCallTimer() {
    this._stopCallTimer();
    this._callSeconds = 0;
    const el = document.getElementById('videocall-timer');
    const fmt = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    if (el) el.textContent = fmt(0);
    this._callTimerId = setInterval(() => {
      this._callSeconds += 1;
      if (el) el.textContent = fmt(this._callSeconds);
    }, 1000);
  }

  _stopCallTimer() {
    if (this._callTimerId) {
      clearInterval(this._callTimerId);
      this._callTimerId = null;
    }
  }

  showToast(message, type = 'info') {
    const el = document.getElementById('toast-banner');
    if (!el) return;
    el.textContent = message;
    el.className = `toast-banner visible toast-${type}`;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      el.classList.remove('visible');
    }, 3600);
  }

  renderOptions() {
    const grid = document.getElementById('options-grid');
    if (!grid) return;
    grid.innerHTML = '';

    const options = this.dialogue.getOptions();
    options.forEach((opt, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'option-btn';
      btn.dataset.optionId = opt.id;
      btn.innerHTML = `<span class="opt-index">${String(idx + 1).padStart(2, '0')}</span><span class="opt-label">${opt.label}</span>`;
      btn.addEventListener('click', () => {
        if (this.dialogue.isLocked()) return;
        this.dialogue.selectOption(opt.id);
      });
      grid.appendChild(btn);
    });
  }

  renderExpressionButtons() {
    const wrap = document.getElementById('modal-expression-buttons');
    if (!wrap) return;
    wrap.innerHTML = '';

    for (const exp of this.character.getExpressions()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn-gothic btn-sm';
      btn.textContent = `${exp.id}・${exp.label}`;
      btn.addEventListener('click', async () => {
        const res = await this.character.setExpression(exp.id);
        const modeText =
          res.mode === 'expression_file'
            ? `已套用 Live2D 表情檔 (${res.matched})`
            : res.mode === 'cubism_params'
              ? '已套用 Cubism 臉部參數'
              : '尚未載入 Live2D 模型（已記錄目標表情）';
        this.showToast(`表情 [${exp.label}]：${modeText}`, 'info');
      });
      wrap.appendChild(btn);
    }
  }

  renderEmotionPanel(st) {
    const bar = document.getElementById('char-affection-bar');
    const val = document.getElementById('char-affection-val');
    const tier = document.getElementById('char-affection-tier');
    const count = document.getElementById('char-interaction-count');
    const mood = document.getElementById('char-current-mood');

    if (bar) bar.style.width = `${st.affection}%`;
    if (val) val.textContent = `${st.affection} / 100`;
    if (tier) tier.textContent = st.affectionTier;
    if (count) count.textContent = `${st.interactionCount} 次`;
    if (mood) {
      mood.textContent = `${st.currentMood}・${st.moodLabel}`;
      mood.className = `mood-badge ${st.moodBadgeClass}`;
    }
  }

  populateSettingsForm(cfg) {
    const gs = cfg.gptSovits || {};
    const l2d = cfg.live2d || {};
    const audio = cfg.audio || {};
    const subs = cfg.subtitles || {};

    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v;
    };
    const setChk = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(v);
    };
    const setTxt = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = v;
    };

    setChk('set-offline-mode', gs.offlineMode !== false);
    setVal('set-api-url', gs.apiUrl || '');
    setVal('set-volume', Math.round((audio.volume ?? 0.9) * 100));
    setTxt('set-volume-val', `${Math.round((audio.volume ?? 0.9) * 100)}%`);
    setVal('set-font-size', subs.fontSize ?? 22);
    setTxt('set-font-size-val', `${subs.fontSize ?? 22}px`);
    setChk('set-show-jp', subs.showJapanese !== false);
    setChk('set-show-tc', subs.showChinese !== false);
    setChk('set-auto-play', audio.autoPlay !== false);
    setVal('set-render-mode', l2d.renderMode || 'video');
    setVal('set-l2d-quality', l2d.quality || 'high');
    setVal('set-lipsync-sens', l2d.lipSyncSensitivity ?? 1.8);
    setTxt('set-lipsync-sens-val', Number(l2d.lipSyncSensitivity ?? 1.8).toFixed(1));
    setVal('set-model-dir', l2d.modelDir || 'assets/live2d/kurumi');
    setVal('set-model-json', l2d.modelJson || '');
  }

  collectSettingsFromForm() {
    const base = structuredClone(this.settingsMgr.get());
    base.gptSovits.offlineMode = document.getElementById('set-offline-mode')?.checked ?? true;
    base.gptSovits.apiUrl = document.getElementById('set-api-url').value.trim();
    base.audio.volume = Number(document.getElementById('set-volume').value) / 100;
    base.audio.autoPlay = document.getElementById('set-auto-play').checked;
    base.subtitles.fontSize = Number(document.getElementById('set-font-size').value);
    base.subtitles.showJapanese = document.getElementById('set-show-jp').checked;
    base.subtitles.showChinese = document.getElementById('set-show-tc').checked;
    base.live2d.renderMode = document.getElementById('set-render-mode')?.value || 'video';
    base.live2d.quality = document.getElementById('set-l2d-quality').value;
    base.live2d.lipSyncSensitivity = Number(document.getElementById('set-lipsync-sens').value);
    base.live2d.modelDir = document.getElementById('set-model-dir').value.trim() || 'assets/live2d/kurumi';
    base.live2d.modelJson = document.getElementById('set-model-json').value.trim();
    return base;
  }

  openModal(tabName = 'settings') {
    const modal = document.getElementById('settings-modal');
    if (!modal) return;
    modal.classList.add('open');
    this.switchModalTab(tabName);
  }

  closeModal() {
    const modal = document.getElementById('settings-modal');
    if (modal) modal.classList.remove('open');
  }

  switchModalTab(tabName) {
    document.querySelectorAll('.modal-tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tabName);
    });
    document.querySelectorAll('.modal-tab-pane').forEach((p) => {
      p.classList.toggle('active', p.id === `tab-${tabName}`);
    });
  }

  bindEvents() {
    // Title Screen 按鈕
    document.getElementById('btn-start-game').addEventListener('click', () => {
      // 在使用者手勢事件中同步解鎖手機瀏覽器 Web Audio，確保語音與對嘴正常播放
      try { this.audioAnalyzer.ensureContext(); } catch (_) {}
      if (!this.isInitialized) {
        this.showToast('資源載入中，請稍候 1 秒…', 'info');
        return;
      }
      this.showScreen('game');
    });
    document.getElementById('btn-title-settings').addEventListener('click', () => {
      this.openModal('settings');
    });

    // 右上角快速控制列
    document.getElementById('quick-volume').addEventListener('input', async (e) => {
      const vol = Number(e.target.value) / 100;
      this.voice.setVolume(vol);
      const setVol = document.getElementById('set-volume');
      const setVolVal = document.getElementById('set-volume-val');
      if (setVol) setVol.value = e.target.value;
      if (setVolVal) setVolVal.textContent = `${e.target.value}%`;
    });
    document.getElementById('quick-volume').addEventListener('change', async (e) => {
      const cfg = structuredClone(this.settingsMgr.get());
      cfg.audio.volume = Number(e.target.value) / 100;
      await this.settingsMgr.save(cfg);
    });

    document.getElementById('btn-quick-subtitle').addEventListener('click', (e) => {
      this.subtitlesVisible = !this.subtitlesVisible;
      document.getElementById('dialogue-box').classList.toggle('subtitles-hidden', !this.subtitlesVisible);
      e.currentTarget.classList.toggle('active-toggle', this.subtitlesVisible);
    });

    document.getElementById('btn-quick-replay').addEventListener('click', () => {
      this.dialogue.replayCurrent();
    });

    document.getElementById('btn-quick-stop').addEventListener('click', () => {
      this.dialogue.stopCurrent();
      this.showToast('已停止播放並關閉嘴型同步', 'info');
    });

    document.getElementById('btn-quick-info').addEventListener('click', () => {
      this.openModal('character');
    });

    document.getElementById('btn-quick-settings').addEventListener('click', () => {
      this.openModal('settings');
    });

    document.getElementById('btn-quick-title').addEventListener('click', () => {
      this.showScreen('title');
    });

    // Live2D 缺失覆蓋層上的快捷按鈕
    document.getElementById('btn-overlay-recheck').addEventListener('click', () => {
      this.refreshLive2DStatus(true);
    });
    document.getElementById('btn-overlay-setup').addEventListener('click', () => {
      this.openModal('settings');
    });

    // DialogueManager 狀態機事件 -> 鎖定/解鎖按鈕與字幕更新
    const statusPill = document.getElementById('voice-status-pill');
    const btnReplay = document.getElementById('btn-quick-replay');
    const btnStop = document.getElementById('btn-quick-stop');

    this.dialogue.onStateChange = (state, locked) => {
      document.querySelectorAll('.option-btn').forEach((b) => {
        b.disabled = locked;
      });
      if (btnReplay) btnReplay.disabled = locked;
      if (btnStop) btnStop.disabled = !locked;

      if (statusPill) {
        if (state === 'GENERATING') {
          statusPill.textContent = '語音生成中…';
          statusPill.className = 'voice-pill state-generating';
        } else if (state === 'PLAYING') {
          statusPill.textContent = '語音播放中';
          statusPill.className = 'voice-pill state-playing';
        } else {
          statusPill.textContent = '待命中';
          statusPill.className = 'voice-pill state-idle';
        }
      }
    };

    this.dialogue.onSubtitleChange = ({ jp, tc, characterName }) => {
      const nameEl = document.getElementById('dialogue-speaker');
      const jpEl = document.getElementById('subtitle-jp');
      const tcEl = document.getElementById('subtitle-tc');
      if (nameEl) nameEl.textContent = characterName;
      if (jpEl) jpEl.textContent = jp;
      if (tcEl) tcEl.textContent = tc;
    };

    this.dialogue.onNotice = ({ type, message }) => {
      this.showToast(message, type);
    };

    // LipSync 即時參數監控（顯示於 Live2D 未匯入覆蓋層，方便驗證 Web Audio API LipSync）
    const mouthBar = document.getElementById('overlay-mouth-bar');
    const mouthVal = document.getElementById('overlay-mouth-val');
    this.lipSync.onLevel((openY, rms) => {
      if (mouthBar) mouthBar.style.width = `${Math.round(openY * 100)}%`;
      if (mouthVal) mouthVal.textContent = `ParamMouthOpenY: ${openY.toFixed(3)} | RMS: ${rms.toFixed(4)}`;
    });

    // Modal 開關與分頁切換
    document.getElementById('btn-modal-close').addEventListener('click', () => this.closeModal());
    document.getElementById('settings-modal').addEventListener('click', (e) => {
      if (e.target.id === 'settings-modal') this.closeModal();
    });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.closeModal();
    });

    document.querySelectorAll('.modal-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => this.switchModalTab(btn.dataset.tab));
    });

    // 設定表單即時數值顯示
    document.getElementById('set-volume').addEventListener('input', (e) => {
      document.getElementById('set-volume-val').textContent = `${e.target.value}%`;
    });
    document.getElementById('set-font-size').addEventListener('input', (e) => {
      document.getElementById('set-font-size-val').textContent = `${e.target.value}px`;
    });
    document.getElementById('set-lipsync-sens').addEventListener('input', (e) => {
      document.getElementById('set-lipsync-sens-val').textContent = Number(e.target.value).toFixed(1);
    });

    // 儲存設定
    document.getElementById('btn-save-settings').addEventListener('click', async () => {
      try {
        const nextCfg = this.collectSettingsFromForm();
        await this.settingsMgr.save(nextCfg);
        this.applySettingsToRuntime(nextCfg);
        await this.refreshLive2DStatus(false);
        this.showToast('設定已儲存並立即套用', 'info');
      } catch (err) {
        this.showToast(`儲存設定失敗：${err.message}`, 'error');
      }
    });

    // 測試 GPT-SoVITS API 連線
    document.getElementById('btn-test-api').addEventListener('click', async () => {
      const statusEl = document.getElementById('set-api-status');
      const nextCfg = this.collectSettingsFromForm();
      await this.settingsMgr.save(nextCfg);
      statusEl.textContent = '連線測試中…';
      statusEl.className = 'inline-status status-warn';
      const res = await this.voice.testConnection(nextCfg.gptSovits);
      if (res.ok) {
        statusEl.textContent = `連線成功｜Gradio ${res.gradioVersion}（${res.latencyMs}ms）`;
        statusEl.className = 'inline-status status-ok';
      } else {
        statusEl.textContent = `連線失敗：${res.error}`;
        statusEl.className = 'inline-status status-err';
      }
    });

    // 清除語音快取
    document.getElementById('btn-clear-cache').addEventListener('click', async () => {
      const res = await this.voice.clearCache();
      this.showToast(`已清除本機語音快取（共移除 ${res.removed || 0} 個 WAV 檔）`, 'info');
    });

    // 重新檢查 Live2D 模型
    document.getElementById('btn-modal-recheck-l2d').addEventListener('click', async () => {
      const nextCfg = this.collectSettingsFromForm();
      await this.settingsMgr.save(nextCfg);
      await this.refreshLive2DStatus(true);
    });

    // 重置好感度與互動紀錄
    document.getElementById('btn-reset-emotion').addEventListener('click', () => {
      if (window.confirm('確定要重置時崎狂三的好感度、情緒狀態與互動次數嗎？')) {
        this.emotion.reset();
        this.showToast('已重置角色好感度與情緒紀錄', 'info');
      }
    });
  }

  async refreshLive2DStatus(notify = false) {
    const { report, loadRes, ready } = await this.character.inspectAndLoad();
    const overlay = document.getElementById('l2d-missing-overlay');
    const missingList = document.getElementById('l2d-missing-list');
    const modalSummary = document.getElementById('modal-l2d-summary');

    if (ready) {
      if (overlay) overlay.classList.add('hidden');
      if (modalSummary) {
        modalSummary.textContent = `✅ 已載入 Live2D 模型：${report.selectedModelJson}（表情數：${loadRes.expressions?.length || 0}）`;
        modalSummary.className = 'inline-status status-ok';
      }
      if (notify) this.showToast(`Live2D 模型載入成功：${report.selectedModelJson}`, 'info');
    } else {
      if (overlay) overlay.classList.remove('hidden');
      const missing = report.missingFiles?.length
        ? report.missingFiles
        : [loadRes?.message || 'Live2D SDK 或模型檔案尚未就緒'];
      if (missingList) {
        missingList.innerHTML = missing.map((m) => `<li>${m}</li>`).join('');
      }
      if (modalSummary) {
        modalSummary.textContent = `⚠ Live2D 尚未就緒（缺少 ${missing.length} 項必要檔案）`;
        modalSummary.className = 'inline-status status-warn';
      }
      if (notify) this.showToast(`Live2D 素材仍缺少 ${missing.length} 項必要檔案`, 'warn');
    }
  }
}

const bootKurumiGame = () => {
  const gm = new GameManager();
  window.__kurumiGame = gm;
  gm.init().catch((e) => {
    console.error('GameManager init error:', e);
    gm.showToast(`初始化錯誤：${e?.message || e}`, 'error');
  });
};

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', bootKurumiGame);
} else {
  bootKurumiGame();
}
