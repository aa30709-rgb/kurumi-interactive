const STATIC_STORAGE_KEY = 'kurumi_interactive_settings_v1';

export class SettingsManager {
  constructor() {
    this.settings = null;
  }

  async load() {
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (res.ok) {
        this.settings = await res.json();
        return this.settings;
      }
    } catch (_) {}

    // 靜態網頁部署模式（Vercel / Cloudflare / GitHub Pages）：改讀 data/settings.json 並合併 localStorage
    const res = await fetch('./data/settings.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`無法載入設定檔 (HTTP ${res.status})`);
    const base = await res.json();
    try {
      const saved = localStorage.getItem(STATIC_STORAGE_KEY);
      this.settings = saved ? { ...base, ...JSON.parse(saved) } : base;
    } catch (_) {
      this.settings = base;
    }
    return this.settings;
  }

  async save(nextSettings) {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(nextSettings),
      });
      if (res.ok) {
        this.settings = nextSettings;
        return this.settings;
      }
    } catch (_) {}

    // 靜態網頁部署模式：直接儲存於瀏覽器 localStorage
    localStorage.setItem(STATIC_STORAGE_KEY, JSON.stringify(nextSettings));
    this.settings = nextSettings;
    return this.settings;
  }

  get() {
    return this.settings;
  }
}
