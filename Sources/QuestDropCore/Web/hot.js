'use strict';
(function (root) {
  const key = 'questdrop:web-update-state';
  function safeStorage() { try { return root.sessionStorage; } catch { return null; } }
  function consume(storage = safeStorage(), now = Date.now()) {
    try {
      const raw = storage.getItem(key);
      if (!raw) return null;
      storage.removeItem(key);
      const saved = JSON.parse(raw);
      if (saved && typeof saved === 'object' && Number.isFinite(saved.savedAt)
          && now - saved.savedAt >= 0 && now - saved.savedAt < 120_000) return saved;
    } catch { /* A page without storage still plays normally. */ }
    return null;
  }

  class Updater {
    constructor({version, capture, busy, notice, storage = safeStorage(),
      reload = () => root.location.reload(), fetcher = root.fetch.bind(root)}) {
      Object.assign(this, {version, capture, busy, notice, storage, reload, fetcher});
      this.pending = null;
      this.reloading = false;
      this.running = false;
      this.stopped = false;
      this.timer = null;
    }

    async check() {
      if (this.running || this.reloading || this.stopped || !this.version) return;
      this.running = true;
      const controller = new AbortController();
      const timeout = root.setTimeout(() => controller.abort(), 4000);
      try {
        const response = await this.fetcher('/api/web-version', {credentials: 'same-origin', cache: 'no-store', signal: controller.signal});
        if (!response.ok) return;
        const data = await response.json();
        if (typeof data.version !== 'string' || !/^[a-f0-9]{64}$/.test(data.version)) return;
        if (data.version === this.version) {
          this.pending = null; this.notice(false); return;
        }
        this.pending = data.version;
        if (this.busy()) this.notice(true);
        else this.apply();
      } catch { /* Updating must never interrupt playback on a network error. */ }
      finally { root.clearTimeout(timeout); this.running = false; }
    }

    apply() {
      if (!this.pending || this.reloading || this.stopped) return;
      try {
        const state = {...this.capture(), savedAt: Date.now()};
        this.storage.setItem(key, JSON.stringify(state));
      } catch {
        this.notice(true, 'Не удалось сохранить позицию. Обновление отложено, видео продолжает воспроизводиться.');
        return;
      }
      this.reloading = true;
      this.reload();
    }

    start() {
      const poll = async () => {
        await this.check();
        if (!this.stopped && !this.reloading) this.timer = root.setTimeout(poll, 1500);
      };
      void poll();
    }
    stop() { this.stopped = true; root.clearTimeout(this.timer); }
  }
  root.QuestDropHot = {Updater, consume};
})(globalThis);
