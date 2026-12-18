export class ModelChecker {
  async inspect() {
    const res = await fetch('/api/live2d/inspect', { cache: 'no-store' });
    if (!res.ok) throw new Error(`Live2D 檢查失敗 (HTTP ${res.status})`);
    return await res.json();
  }
}
