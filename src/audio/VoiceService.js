/**
 * 獨立 VoiceService：管理 GPT-SoVITS API 連線、合成、快取、防重疊鎖定、播放與備援 WAV
 * - 內建 AbortController 與單調遞增 _speakSeq，確保中途中止（停止／返回主選單）絕不殘留延遲播放
 */
export class VoiceService {
  constructor(audioAnalyzer, lipSyncManager) {
    this.analyzer = audioAnalyzer;
    this.lipSync = lipSyncManager;
    this.audio = new Audio();
    this.audio.crossOrigin = 'anonymous';
    this.isBusy = false;
    this.lastAudioUrl = null;
    this.logs = [];
    this.onStateChange = null;
    this.onPlaybackFinished = null;

    this._speakSeq = 0;
    this._abortController = null;

    this.audio.addEventListener('play', () => {
      this.analyzer.attachAudioElement(this.audio);
      this.lipSync.start();
      this._emit('playing');
    });

    this.audio.addEventListener('pause', () => {
      this.lipSync.stopImmediate();
      if (!this.audio.ended && this.audio.currentTime > 0 && this.isBusy) {
        this._emit('paused');
      }
    });

    this.audio.addEventListener('ended', () => {
      this.lipSync.stopImmediate();
      this.isBusy = false;
      this._emit('idle');
      if (this.onPlaybackFinished) this.onPlaybackFinished('ended');
    });

    this.audio.addEventListener('error', () => {
      this.lipSync.stopImmediate();
      const wasBusy = this.isBusy;
      this.isBusy = false;
      this._emit('error');
      if (wasBusy && this.onPlaybackFinished) this.onPlaybackFinished('error');
    });
  }

  _emit(state) {
    if (this.onStateChange) this.onStateChange(state, this.isBusy);
  }

  _log(entry) {
    this.logs.unshift({ time: new Date().toLocaleTimeString(), ...entry });
    if (this.logs.length > 40) this.logs.pop();
  }

  setVolume(vol) {
    this.audio.volume = Math.max(0, Math.min(1, Number(vol)));
  }

  async testConnection(apiConfig = {}) {
    const res = await fetch('/api/voice/health', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(apiConfig),
    });
    const data = await res.json();
    this._log({ action: 'health', ...data });
    return data;
  }

  async clearCache() {
    const res = await fetch('/api/voice/cache', { method: 'DELETE' });
    const data = await res.json();
    this._log({ action: 'clear_cache', ...data });
    return data;
  }

  stop() {
    const wasBusy = this.isBusy;
    this._speakSeq += 1;
    if (this._abortController) {
      this._abortController.abort();
      this._abortController = null;
    }
    this.audio.pause();
    this.audio.currentTime = 0;
    this.lipSync.stopImmediate();
    this.isBusy = false;
    this._emit('idle');
    if (wasBusy && this.onPlaybackFinished) {
      this.onPlaybackFinished('stopped');
    }
  }

  pause() {
    if (!this.audio.paused) {
      this.audio.pause();
    }
  }

  async _safePlay(url, seq) {
    if (seq !== this._speakSeq) {
      return { played: false, aborted: true };
    }
    this.lastAudioUrl = url;
    this.audio.src = url;
    try {
      await this.audio.play();
      if (seq !== this._speakSeq) {
        this.audio.pause();
        this.audio.currentTime = 0;
        this.lipSync.stopImmediate();
        return { played: false, aborted: true };
      }
      return { played: true };
    } catch (playErr) {
      if (seq !== this._speakSeq) {
        return { played: false, aborted: true };
      }
      this.lipSync.stopImmediate();
      this.isBusy = false;
      this._emit('idle');
      if (this.onPlaybackFinished) this.onPlaybackFinished('autoplay_blocked');
      return {
        played: false,
        autoplayBlocked: playErr?.name === 'NotAllowedError',
        error: String(playErr),
      };
    }
  }

  async replay() {
    if (!this.lastAudioUrl || this.isBusy) return { ok: false, reason: 'NO_AUDIO_OR_BUSY' };
    const seq = ++this._speakSeq;
    this.isBusy = true;
    this._emit('playing');
    this.audio.currentTime = 0;
    try {
      await this.audio.play();
      if (seq !== this._speakSeq) {
        this.audio.pause();
        this.audio.currentTime = 0;
        this.lipSync.stopImmediate();
        return { ok: false, aborted: true };
      }
      return { ok: true };
    } catch (err) {
      if (seq !== this._speakSeq) {
        return { ok: false, aborted: true };
      }
      this.lipSync.stopImmediate();
      this.isBusy = false;
      this._emit('idle');
      if (this.onPlaybackFinished) this.onPlaybackFinished('error');
      return { ok: false, error: String(err) };
    }
  }

  async speak({ text, langKey, refKey, gptKey, useCache = true, fallbackWav = null, offlineMode = false, offlineWav = null }) {
    if (this.isBusy) {
      return { ok: false, busy: true, error: '語音播放／生成中，禁止重複觸發' };
    }

    const seq = ++this._speakSeq;

    // 離線語音模式：直接播放預先下載的本機 WAV，零延遲、無需開啟 Colab
    if (offlineMode) {
      const rawUrl = offlineWav || fallbackWav;
      const localUrl = rawUrl ? './' + rawUrl.replace(/^\.?\/+/, '') : null;
      if (!localUrl) {
        return { ok: false, error: '離線模式找不到對應本機語音檔' };
      }
      this.isBusy = true;
      this._emit('playing');
      const playRes = await this._safePlay(localUrl, seq);
      if (playRes.aborted) {
        return { ok: false, aborted: true };
      }
      this._log({ action: 'offline_play', text, audioUrl: localUrl, ok: playRes.played });
      return {
        ok: playRes.played,
        offline: true,
        cached: true,
        audioUrl: localUrl,
        latencyMs: 0,
        autoplayBlocked: playRes.autoplayBlocked || false,
        error: playRes.error || null,
      };
    }

    const controller = new AbortController();
    this._abortController = controller;
    this.isBusy = true;
    this._emit('generating');

    try {
      const res = await fetch('/api/voice/synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, langKey, refKey, gptKey, useCache, fallbackWav }),
        signal: controller.signal,
      });

      if (seq !== this._speakSeq) {
        return { ok: false, aborted: true };
      }

      const data = await res.json();

      if (this._abortController === controller) {
        this._abortController = null;
      }

      if (seq !== this._speakSeq) {
        return { ok: false, aborted: true };
      }

      this._log({ action: 'synthesize', text, ...data });

      if (data.ok && data.audioUrl) {
        const playRes = await this._safePlay(data.audioUrl, seq);
        if (playRes.aborted) return { ok: false, aborted: true };
        if (!playRes.played) {
          return { ...data, ok: false, autoplayBlocked: playRes.autoplayBlocked, error: playRes.error };
        }
        return data;
      }

      // 若 GPT-SoVITS 未啟動且允許本機測試 WAV 備援
      const fallbackUrl = data.fallbackAvailable ? data.fallbackUrl : fallbackWav;
      if (fallbackUrl) {
        const playRes = await this._safePlay(fallbackUrl, seq);
        if (playRes.aborted) return { ok: false, aborted: true };
        if (!playRes.played) {
          return {
            ...data,
            ok: false,
            usedFallback: false,
            autoplayBlocked: playRes.autoplayBlocked,
            error: playRes.error,
          };
        }
        return { ...data, usedFallback: true, audioUrl: fallbackUrl };
      }

      if (seq !== this._speakSeq) {
        return { ok: false, aborted: true };
      }

      this.isBusy = false;
      this._emit('error');
      if (this.onPlaybackFinished) this.onPlaybackFinished('error');
      return data;
    } catch (err) {
      if (this._abortController === controller) {
        this._abortController = null;
      }
      if (err?.name === 'AbortError' || seq !== this._speakSeq) {
        return { ok: false, aborted: true };
      }
      this.lipSync.stopImmediate();
      this.isBusy = false;
      this._emit('error');
      if (this.onPlaybackFinished) this.onPlaybackFinished('error');
      const errObj = { ok: false, error: String(err) };
      this._log({ action: 'synthesize_exception', text, ...errObj });
      return errObj;
    }
  }
}
