/**
 * EmotionManager — 時崎狂三好感度與情緒狀態管理器
 * - 好感度（Affection）：0 ~ 100
 * - 互動次數（interactionCount）
 * - 當前情緒（Normal / Happy / Shy / Teasing / Angry）
 * - 自動持久化於 localStorage，並依情緒與好感度加權影響下一次對話回覆與表情
 * - 介面設計原則：數值僅在「角色資訊／設定」面板中檢視，不在主互動畫面雜亂顯示
 */

const STORAGE_KEY = 'kurumi_interactive_emotion_v1';

export const VALID_MOODS = ['Normal', 'Happy', 'Shy', 'Teasing', 'Angry'];

export const MOOD_META = {
  Normal: { label: '平靜優雅', badgeClass: 'mood-normal', idleExpression: 'Normal' },
  Happy: { label: '心情愉悅', badgeClass: 'mood-happy', idleExpression: 'Smile' },
  Shy: { label: '微赧害羞', badgeClass: 'mood-shy', idleExpression: 'Normal' },
  Teasing: { label: '腹黑捉弄', badgeClass: 'mood-teasing', idleExpression: 'Smile' },
  Angry: { label: '略微不悅', badgeClass: 'mood-angry', idleExpression: 'Normal' },
};

export class EmotionManager {
  constructor() {
    this.state = this._load();
    this.listeners = new Set();
  }

  _defaultState() {
    return {
      affection: 20,
      interactionCount: 0,
      currentMood: 'Normal',
      lastInteractionAt: null,
    };
  }

  _load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return this._defaultState();
      const parsed = JSON.parse(raw);
      return {
        affection: this._clampAffection(parsed.affection ?? 20),
        interactionCount: Math.max(0, Number(parsed.interactionCount) || 0),
        currentMood: VALID_MOODS.includes(parsed.currentMood) ? parsed.currentMood : 'Normal',
        lastInteractionAt: parsed.lastInteractionAt || null,
      };
    } catch (_) {
      return this._defaultState();
    }
  }

  _save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch (_) {}
  }

  _clampAffection(v) {
    const n = Number(v);
    if (Number.isNaN(n)) return 20;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  _emit() {
    const snapshot = this.getState();
    for (const cb of this.listeners) {
      try {
        cb(snapshot);
      } catch (_) {}
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getAffectionTier(affection = this.state.affection) {
    if (affection >= 85) return '刻骨銘心';
    if (affection >= 65) return '深度信賴';
    if (affection >= 45) return '心動曖昧';
    if (affection >= 25) return '漸生興趣';
    return '初次相識';
  }

  getState() {
    const meta = MOOD_META[this.state.currentMood] || MOOD_META.Normal;
    return {
      ...this.state,
      moodLabel: meta.label,
      moodBadgeClass: meta.badgeClass,
      idleExpression: meta.idleExpression,
      affectionTier: this.getAffectionTier(this.state.affection),
    };
  }

  /**
   * 依據當前情緒、好感度與上一句 ID 進行加權隨機挑選回覆
   */
  pickWeightedResponse(responses, lastResponseId = null) {
    if (!Array.isArray(responses) || responses.length === 0) return null;
    if (responses.length === 1) return responses[0];

    const mood = this.state.currentMood;
    const affection = this.state.affection;

    const weighted = responses.map((resp) => {
      let w = Math.max(0.1, Number(resp.weight) || 1.0);
      if (Array.isArray(resp.preferredMoods) && resp.preferredMoods.includes(mood)) {
        w *= 2.2;
      }
      if (affection >= 60 && (resp.affectionDelta || 0) >= 4) {
        w *= 1.25;
      }
      if (lastResponseId && resp.id === lastResponseId) {
        w *= 0.25;
      }
      return { resp, w };
    });

    const total = weighted.reduce((acc, item) => acc + item.w, 0);
    let r = Math.random() * total;
    for (const item of weighted) {
      r -= item.w;
      if (r <= 0) return item.resp;
    }
    return weighted[weighted.length - 1].resp;
  }

  applyInteraction({ affectionDelta = 0, nextMood = null } = {}) {
    this.state.affection = this._clampAffection(this.state.affection + Number(affectionDelta || 0));
    this.state.interactionCount += 1;
    if (nextMood && VALID_MOODS.includes(nextMood)) {
      this.state.currentMood = nextMood;
    }
    this.state.lastInteractionAt = new Date().toISOString();
    this._save();
    this._emit();
    return this.getState();
  }

  setMood(mood) {
    if (!VALID_MOODS.includes(mood)) return this.getState();
    this.state.currentMood = mood;
    this._save();
    this._emit();
    return this.getState();
  }

  reset() {
    this.state = this._defaultState();
    this._save();
    this._emit();
    return this.getState();
  }
}
