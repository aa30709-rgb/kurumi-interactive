/**
 * VideoCharacterManager — 雙 <video> 無縫交叉淡入淡出影片角色引擎（Flow / Veo 視訊通話模式）
 * - 支援 idle.mp4 待機循環 + 對應 8 表情之短循環影片（smile/happy/shy/teasing/angry/surprised/serious）
 * - 影片全程靜音，由 VoiceService 同步播放 31 句離線狂三日文 WAV
 * - 語音播完後自動平滑切回 idle.mp4
 * - 若尚未放入對應 .mp4，會自動顯示基準視訊首幀（kurumi_videocall_keyframe.png）並提示缺少哪些影片
 */
export class VideoCharacterManager {
  constructor(stageEl) {
    this.stageEl = stageEl;
    this.container = null;
    this.videoA = null;
    this.videoB = null;
    this.fallbackImg = null;
    this.activeSlot = 'A';
    this.currentUrl = null;
    this.availableVideos = {}; // key (lowercase expression or 'idle') -> url
    this.lineVideos = {};      // lineId (e.g. 'greeting', 'opt_01_r1') -> lip-synced mp4 url
    this.keyframeUrl = null;
    this.enabled = false;
  }

  initDom() {
    if (this.container) return;
    this.container = document.getElementById('video-stage-layer');
    this.videoA = document.getElementById('char-video-a');
    this.videoB = document.getElementById('char-video-b');
    this.fallbackImg = document.getElementById('char-video-keyframe');

    for (const v of [this.videoA, this.videoB]) {
      if (!v) continue;
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.autoplay = true;
    }
  }

  async inspect() {
    try {
      const res = await fetch('/api/video/inspect', { cache: 'no-store' });
      if (res.ok) {
        const report = await res.json();
        this.availableVideos = Object.fromEntries(
          Object.entries(report.videos || {}).map(([k, v]) => [k, './' + String(v).replace(/^\.?\/+/, '')])
        );
        this.lineVideos = Object.fromEntries(
          Object.entries(report.lineVideos || {}).map(([k, v]) => [k, './' + String(v).replace(/^\.?\/+/, '')])
        );
        this.keyframeUrl = report.keyframeExists ? './' + report.keyframePath.replace(/^\.?\/+/, '') : null;
        return report;
      }
    } catch (_) {}

    // 靜態網頁部署模式（GitHub Pages / Vercel / Cloudflare）
    this.availableVideos = {
      idle: './assets/video/idle.mp4',
      smile: './assets/video/smile.mp4',
      shy: './assets/video/shy.mp4',
      teasing: './assets/video/teasing.mp4',
    };
    this.lineVideos = {};
    this.keyframeUrl = './assets/video/kurumi_videocall_keyframe.png';
    return { videos: this.availableVideos, lineVideos: {}, keyframeExists: true };
  }

  setEnabled(flag) {
    this.initDom();
    this.enabled = Boolean(flag);
    if (this.container) {
      this.container.classList.toggle('active', this.enabled);
    }
    if (!this.enabled) {
      this.pauseAll();
    }
  }

  pauseAll() {
    if (this.videoA) this.videoA.pause();
    if (this.videoB) this.videoB.pause();
  }

  async activateInitial() {
    this.initDom();
    await this.inspect();
    if (this.fallbackImg && this.keyframeUrl) {
      this.fallbackImg.src = this.keyframeUrl;
      this.fallbackImg.classList.add('visible');
    }
    await this.playState('idle');
  }

  _resolveVideoUrl(stateName) {
    const key = (stateName || 'idle').toLowerCase();
    if (this.availableVideos[key]) return this.availableVideos[key];
    // 8 表情對應至 4 支純淨 720p Flow 情緒影片
    const map = {
      normal: 'idle',
      smile: 'smile',
      happy: 'smile',
      shy: 'shy',
      surprised: 'shy',
      teasing: 'teasing',
      serious: 'teasing',
      angry: 'teasing',
    };
    const mapped = map[key];
    if (mapped && this.availableVideos[mapped]) return this.availableVideos[mapped];
    if (this.availableVideos.idle) return this.availableVideos.idle;
    return null;
  }

  async playLineVideo(lineId, fallbackExpression = 'idle') {
    const lid = (lineId || '').toLowerCase();
    if (lid && this.lineVideos[lid]) {
      return await this._crossfadeTo(this.lineVideos[lid], false, lid);
    }
    return await this.playState(fallbackExpression);
  }

  async playState(stateName = 'idle') {
    if (!this.enabled) return { ok: false, reason: 'DISABLED' };
    this.initDom();
    const url = this._resolveVideoUrl(stateName);
    return await this._crossfadeTo(url, true, stateName);
  }

  async _crossfadeTo(url, shouldLoop, stateName) {
    if (!this.enabled) return { ok: false, reason: 'DISABLED' };
    this.initDom();

    if (!url) {
      if (this.fallbackImg && this.keyframeUrl) {
        this.fallbackImg.src = this.keyframeUrl;
        this.fallbackImg.classList.add('visible');
      }
      return { ok: true, mode: 'keyframe_only', state: stateName };
    }

    if (this.currentUrl === url && shouldLoop) {
      const cur = this.activeSlot === 'A' ? this.videoA : this.videoB;
      if (cur && cur.paused) cur.play().catch(() => {});
      return { ok: true, mode: 'video_already_playing', state: stateName, url };
    }

    const nextSlot = this.activeSlot === 'A' ? 'B' : 'A';
    const nextVid = nextSlot === 'A' ? this.videoA : this.videoB;
    const prevVid = this.activeSlot === 'A' ? this.videoA : this.videoB;
    if (!nextVid) return { ok: false, reason: 'NO_VIDEO_ELEMENT' };

    this.currentUrl = url;
    nextVid.loop = shouldLoop;
    nextVid.src = url;
    nextVid.currentTime = 0;

    try {
      await nextVid.play();
    } catch (_) {}

    nextVid.classList.add('visible');
    if (prevVid) {
      prevVid.classList.remove('visible');
      setTimeout(() => {
        if (this.activeSlot === nextSlot && prevVid !== nextVid) {
          prevVid.pause();
        }
      }, 320);
    }
    this.activeSlot = nextSlot;
    return { ok: true, mode: shouldLoop ? 'video_loop' : 'video_lipsync', state: stateName, url };
  }
}
