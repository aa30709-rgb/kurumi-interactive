export class ExpressionManager {
  constructor(live2dManager) {
    this.live2d = live2dManager;
    this.config = null;
    this.current = 'Normal';
  }

  async loadConfig() {
    const res = await fetch('./data/expressions.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`無法載入表情設定 (HTTP ${res.status})`);
    const data = await res.json();
    this.config = data.expressions || {};
    return this.config;
  }

  getList() {
    if (!this.config) return [];
    return Object.entries(this.config).map(([id, def]) => ({ id, label: def.label }));
  }

  async apply(expressionId) {
    if (!this.config || !this.config[expressionId]) {
      return { applied: false, mode: 'unknown', expressionId };
    }
    this.current = expressionId;
    const def = this.config[expressionId];
    return await this.live2d.applyExpression(expressionId, def.preferredNames || [], def.fallbackParams || {});
  }
}
