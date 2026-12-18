/**
 * DialogueManager — 嚴格對話狀態機（13 步驟防重疊流程）
 * 狀態：'IDLE' | 'GENERATING' | 'PLAYING'
 *
 * 互動流程：
 * 1. 玩家點擊選項 -> 若非 IDLE 直接攔截
 * 2. 鎖定所有互動選項按鈕（狀態切為 GENERATING）
 * 3. 依 EmotionManager 當前情緒與好感度加權挑選該選項的 3 句回覆之一
 * 4. 更新好感度、互動次數與下一個情緒狀態（背景持久化）
 * 5. Live2D 立即切換至該句對應表情
 * 6. 顯示日文原文（上）與繁體中文翻譯（下）字幕，並保留至下一輪對話
 * 7. 若啟用自動播放語音：呼叫 VoiceService 合成／讀取快取 WAV
 * 8. 音訊開始播放 -> 狀態切為 PLAYING，Web Audio API 驅動即時 LipSync
 * 9. 音訊播放結束（或手動停止／異常）-> 立即閉嘴（ParamMouthOpenY = 0）
 * 10. 角色切回待機表情（returnToIdle）
 * 11. 狀態恢復 IDLE，解鎖所有互動選項按鈕
 */
export class DialogueManager {
  constructor({ characterManager, emotionManager, voiceService, settingsManager }) {
    this.character = characterManager;
    this.emotion = emotionManager;
    this.voice = voiceService;
    this.settings = settingsManager;

    this.database = null;
    this.state = 'IDLE'; // 'IDLE' | 'GENERATING' | 'PLAYING'
    this.currentLine = null;
    this.lastResponseByOption = new Map();
    this.activeTurnToken = 0;

    // UI 事件回呼
    this.onStateChange = null; // (state, locked, meta) => void
    this.onSubtitleChange = null; // ({ jp, tc, expression, characterName }) => void
    this.onNotice = null; // ({ type: 'info'|'warn'|'error', message }) => void

    // 綁定 VoiceService 狀態與播放完成事件
    this.voice.onStateChange = (vState) => {
      if (vState === 'playing' && this.state === 'GENERATING') {
        this._setState('PLAYING');
      } else if (vState === 'generating' && this.state === 'IDLE') {
        this._setState('GENERATING');
      }
    };

    this.voice.onPlaybackFinished = async (reason) => {
      await this._finishTurn(reason);
    };
  }

  async loadDatabase() {
    const res = await fetch('./data/dialogue.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`無法載入對話資料庫 (HTTP ${res.status})`);
    this.database = await res.json();
    return this.database;
  }

  getCharacter() {
    return this.database?.character || { name: '時崎狂三', jpName: '時崎 狂三', title: '精靈〈夢魘〉' };
  }

  getGreeting() {
    return this.database?.greeting || null;
  }

  getOptions() {
    return this.database?.options || [];
  }

  isLocked() {
    return this.state !== 'IDLE';
  }

  _setState(nextState, meta = {}) {
    this.state = nextState;
    if (this.onStateChange) {
      this.onStateChange(this.state, this.isLocked(), meta);
    }
  }

  _emitSubtitle(line) {
    this.currentLine = line;
    if (this.onSubtitleChange) {
      this.onSubtitleChange({
        jp: line.jp,
        tc: line.tc,
        expression: line.expression || 'Normal',
        characterName: this.getCharacter().name,
      });
    }
  }

  _notify(type, message) {
    if (this.onNotice) this.onNotice({ type, message });
  }

  async _finishTurn(reason = 'ended') {
    await this.character.returnToIdle();
    this._setState('IDLE', { reason });
  }

  /**
   * 進入主畫面時播放開場問候（ふふっ、お待ちしておりましたわ。）
   */
  async playGreeting() {
    const greeting = this.getGreeting();
    if (!greeting || this.isLocked()) return;

    this.activeTurnToken += 1;
    const token = this.activeTurnToken;
    this._setState('GENERATING', { kind: 'greeting' });

    await this.character.setExpression(greeting.expression || 'Smile', 'greeting');
    this._emitSubtitle(greeting);

    const cfg = this.settings.get();
    const autoPlay = cfg?.audio?.autoPlay ?? true;

    if (!autoPlay) {
      setTimeout(() => {
        if (this.activeTurnToken === token && this.state !== 'IDLE') {
          this._setState('IDLE', { reason: 'autoplay_off' });
        }
      }, 280);
      return;
    }

    const res = await this.voice.speak({
      text: greeting.jp,
      useCache: cfg?.gptSovits?.enableCache ?? true,
      offlineMode: cfg?.gptSovits?.offlineMode !== false,
      offlineWav: greeting.offlineWav || greeting.fallbackWav || './assets/audio/voices/greeting.wav',
      fallbackWav: greeting.fallbackWav || './assets/audio/fallback/greeting_test.wav',
    });

    if (res?.aborted || this.activeTurnToken !== token) return;

    if (res.usedFallback) {
      this._notify('warn', 'GPT-SoVITS 尚未連線，已使用本機開場語音備援播放');
    } else if (!res.ok) {
      if (res.autoplayBlocked) {
        this._notify('info', '瀏覽器阻擋了自動播放，您可點擊右上角「重播」按鈕收聽語音');
      } else {
        this._notify('error', `語音生成失敗：${res.error || '未知錯誤'}`);
      }
      if (this.state !== 'IDLE') {
        await this._finishTurn('speak_failed');
      }
    }
  }

  /**
   * 玩家點擊 10 個互動選項之一
   */
  async selectOption(optionId) {
    if (this.isLocked()) return { ignored: true };
    const option = this.getOptions().find((o) => o.id === optionId);
    if (!option) return { ignored: true, error: '找不到指定選項' };

    this.activeTurnToken += 1;
    const token = this.activeTurnToken;
    this._setState('GENERATING', { kind: 'option', optionId });

    // 情緒加權挑選回覆
    const prevRespId = this.lastResponseByOption.get(optionId) || null;
    const chosen = this.emotion.pickWeightedResponse(option.responses, prevRespId);
    if (!chosen) {
      await this._finishTurn('no_response');
      return { ok: false };
    }
    this.lastResponseByOption.set(optionId, chosen.id);

    // 套用好感度與情緒變化（靜默儲存，不在主畫面彈出雜亂數值）
    this.emotion.applyInteraction({
      affectionDelta: chosen.affectionDelta ?? 0,
      nextMood: chosen.nextMood ?? null,
    });

    // 切換角色表情／對嘴影片並立即更新雙語字幕
    await this.character.setExpression(chosen.expression || 'Normal', chosen.id);
    this._emitSubtitle(chosen);

    const cfg = this.settings.get();
    const autoPlay = cfg?.audio?.autoPlay ?? true;

    if (!autoPlay) {
      setTimeout(() => {
        if (this.activeTurnToken === token && this.state !== 'IDLE') {
          this._setState('IDLE', { reason: 'autoplay_off' });
        }
      }, 280);
      return { ok: true, response: chosen, silent: true };
    }

    const res = await this.voice.speak({
      text: chosen.jp,
      useCache: cfg?.gptSovits?.enableCache ?? true,
      offlineMode: cfg?.gptSovits?.offlineMode !== false,
      offlineWav: chosen.offlineWav || chosen.fallbackWav || null,
      fallbackWav: chosen.fallbackWav || null,
    });

    if (res?.aborted || this.activeTurnToken !== token) return { ok: false, aborted: true, response: chosen };

    if (res.usedFallback) {
      this._notify('warn', 'GPT-SoVITS 無法連線，已啟用本機測試音訊備援（字幕仍正常更新）');
    } else if (!res.ok) {
      this._notify('error', `語音合成失敗：${res.error || '請檢查 GPT-SoVITS API 設定'}`);
      if (this.state !== 'IDLE') {
        await this._finishTurn('speak_failed');
      }
    } else if (!res.offline && res.cached) {
      this._notify('info', `已命中本機語音快取（${res.latencyMs}ms）`);
    }

    return { ok: true, response: chosen, voice: res };
  }

  /**
   * 重播當前台詞（若尚未合成過則即時合成播放）
   */
  async replayCurrent() {
    if (this.isLocked() || !this.currentLine) return false;

    this.activeTurnToken += 1;
    const token = this.activeTurnToken;
    this._setState('GENERATING', { kind: 'replay' });

    await this.character.setExpression(this.currentLine.expression || 'Normal', this.currentLine.id || 'greeting');

    const cfg = this.settings.get();
    const res = await this.voice.speak({
      text: this.currentLine.jp,
      useCache: cfg?.gptSovits?.enableCache ?? true,
      offlineMode: cfg?.gptSovits?.offlineMode !== false,
      offlineWav: this.currentLine.offlineWav || this.currentLine.fallbackWav || null,
      fallbackWav: this.currentLine.fallbackWav || null,
    });

    if (res?.aborted || this.activeTurnToken !== token) return false;

    if (!res.ok && !res.usedFallback) {
      this._notify('error', `重播失敗：${res.error || '無法連線至語音伺服器'}`);
      if (this.state !== 'IDLE') {
        await this._finishTurn('replay_failed');
      }
      return false;
    }
    return true;
  }

  /**
   * 立即停止播放：關閉嘴型、切回待機並解鎖按鈕
   */
  stopCurrent() {
    this.activeTurnToken += 1;
    this.voice.stop();
    if (this.state !== 'IDLE') {
      this._finishTurn('manual_stop');
    }
  }
}
